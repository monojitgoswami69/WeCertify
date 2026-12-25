"""Worker health, sizing and signed progress endpoints."""
import asyncio
import hashlib
import hmac
import json
import os
import re
import time
import uuid

import psycopg
from aiohttp import web
from psycopg.rows import dict_row

from settings import DB, KEY, MODE, fetch
from renderer import Renderer


def authorize(request):
    if not KEY or not hmac.compare_digest(request.headers.get('Authorization', '').encode(), ('Bearer ' + KEY).encode()):
        raise web.HTTPUnauthorized()


def snapshot(sql, args=()):
    with psycopg.connect(DB, row_factory=dict_row) as db:
        return db.execute(sql, args).fetchone()


async def health(request):
    return web.Response(text='ok')


async def internal(request):
    authorize(request)
    try:
        state = await asyncio.to_thread(snapshot, """
        select exists(select from mail_batches where status in ('running','cancelling')
            and lease_expires_at>now()) as leased,
        (select min(created_at) from mail_batches where status='queued') as oldest_batch,
        (select min(created_at) from platform_notices where status='queued') as oldest_notice,
        (select count(*) from mail_batches where status in ('paused_auth','paused_rate_limit')) as paused""")
    except psycopg.Error:
        return web.json_response({'healthy': False, 'mode': MODE}, status=503)
    notices = bool(os.getenv('MAILTRAP_API_TOKEN') and os.getenv('MAILTRAP_FROM_EMAIL') and
                   (os.getenv('MAILTRAP_SANDBOX') != 'true' or
                    re.fullmatch(r'[1-9]\d*', os.getenv('MAILTRAP_INBOX_ID', ''))))
    return web.json_response(dict(state, healthy=True, mode=MODE, dispatchEnabled=MODE != 'paused',
                                  noticesConfigured=notices or MODE in ('lab', 'probe')),
                             dumps=lambda value: json.dumps(value, default=str))


def measure(event, user):
    row = snapshot('select issued_design from events where id=%s and user_id=%s', (event, user))
    if not row or not row['issued_design']:
        return None
    design = row['issued_design']
    layout = design['layoutConfig']
    fields = {box['field']: 'Sample Recipient' for box in layout.get('boxes', []) if box.get('field') and box.get('kind') != 'static'}
    renderer = Renderer(design, fetch, 'patch')
    try:
        files = renderer.render(str(uuid.uuid4()), fields, True, True)
        png, pdf = len(files['png']), len(files['pdf'])
        limit = 24 * 1024**2
        if png + pdf <= limit:
            option = 'both'
        elif max(png, pdf) <= limit:
            option = 'either'
        elif pdf <= limit:
            option = 'pdf-only'
        elif png <= limit:
            option = 'png-only'
        else:
            option = 'none'
        return dict(option=option, pngBytes=png, pdfBytes=pdf, combinedBytes=png+pdf,
                    limitBytes=limit, exportScale=renderer.sx, hasQr=bool(layout.get('qrZones')))
    finally:
        renderer.close()


async def sizing(request):
    authorize(request)
    try:
        data = await request.json()
        args = uuid.UUID(data['eventId']), uuid.UUID(data['userId'])
    except (ValueError, KeyError, AttributeError, TypeError):
        raise web.HTTPBadRequest()
    engine = request.app[ENGINE]
    cache = request.app[MEASUREMENTS]
    if args in cache:
        return web.json_response(cache[args])
    pending = request.app[MEASURING]
    if args not in pending:
        if engine.active or engine.probing:
            raise web.HTTPServiceUnavailable(headers={'X-WeCertify-Render-Busy': '1', 'Retry-After': '5'})
        engine.probing = True

        async def run_measurement():
            try:
                report = await asyncio.to_thread(measure, *args)
                if report is not None:
                    if len(cache) >= 128:
                        del cache[next(iter(cache))]
                    cache[args] = report
                return report
            finally:
                pending.pop(args, None)
                engine.probing = False

        pending[args] = asyncio.create_task(run_measurement())
    result = await asyncio.shield(pending[args])
    if result is None:
        raise web.HTTPNotFound()
    return web.json_response(result)


async def progress(bid):
    return await asyncio.to_thread(snapshot, """
          select b.id as "batchId",b.status,b.total_items as "totalItems",b.started_at as "startedAt",
                 b.completed_at as "completedAt",coalesce((select json_object_agg(status,n) from
                 (select status,count(*) n from mail_batch_items where batch_id=b.id group by status) c),'{}'::json) counts
          from mail_batches b where b.id=%s""", (bid,))


async def track(request):
    try:
        bid = str(uuid.UUID(request.match_info['batch']))
        token = request.query['token']
        if not re.fullmatch(r'\d{10}\.[a-f0-9]{64}', token):
            raise ValueError()
        exp, sig = token.split('.')
        expiry = int(exp)
    except (ValueError, KeyError):
        raise web.HTTPUnauthorized()
    if not KEY:
        raise web.HTTPUnauthorized()
    expected = hmac.new(bytes.fromhex(KEY), f'track:v1:{bid}:{expiry}'.encode(), hashlib.sha256).hexdigest()
    if not time.time() < expiry <= time.time()+305 or not hmac.compare_digest(expected.encode(), sig.encode()):
        raise web.HTTPUnauthorized()
    ws = web.WebSocketResponse(max_msg_size=1024, compress=False)
    await ws.prepare(request)
    while not ws.closed and time.time() < expiry:
        feeds = request.app[FEEDS]
        if bid not in feeds:
            task = asyncio.create_task(progress(bid))
            feeds[bid] = task
            asyncio.get_running_loop().call_later(1, feeds.pop, bid, None)
        row = await asyncio.shield(feeds[bid])
        await ws.send_str(json.dumps(row or {'error': 'Batch not found.'}, default=str))
        if not row or row['status'] in ('completed', 'cancelled', 'failed'):
            break
        await asyncio.sleep(1)
    await ws.close(code=1008 if time.time() >= expiry else 1000)
    return ws


MEASUREMENTS = web.AppKey('measurements', dict)
MEASURING = web.AppKey('measuring', dict)
FEEDS = web.AppKey('feeds', dict)
ENGINE = web.AppKey('engine', object)


def application(engine):
    app = web.Application(client_max_size=2048)
    app[MEASUREMENTS] = {}
    app[MEASURING] = {}
    app[FEEDS] = {}
    app[ENGINE] = engine
    app.add_routes([web.get('/health', health)])
    if not DB or MODE == 'probe':
        return app
    app.add_routes([web.get('/internal/health', internal),
                    web.post('/internal/mail-format', sizing), web.get('/track/{batch}', track)])
    return app
