import os
import argparse
import asyncio
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import resource
import signal
import threading
import time
import uuid

from aiohttp import web
import psycopg

from delivery import (decrypt_handoff, encrypt_handoff, DeliveryError, merge_mail_subject,
                      refresh_access, replace_template_variables, send_message, stage_message)
from settings import (APP_ORIGIN, DB, GOOGLE_CLIENT_ID, HANDOFF, HEARTBEAT, KEY, LEASE, MEMORY_WARNING,
                      MOCK, MODE, POLL_SECONDS, PORT, PREVIOUS, UPLOAD_SLOTS, WORKER_ID, fetch, request)
from delivery import refresh_live_access, send_live_message, send_live_notice
from queue_store import Queue, QueueAuthorizationError
from renderer import Renderer

CGROUP = Path('/sys/fs/cgroup')
q = Queue(DB)
stop = threading.Event()
worker_id = WORKER_ID or 'wecertify-' + str(uuid.uuid4())


def memory():
    def mib(*names):
        for name in names:
            try:
                return round(int((CGROUP / name).read_text()) / 1048576, 1)
            except (OSError, ValueError):
                pass
    events = CGROUP / 'memory.events'
    return dict(current=mib('memory.current', 'memory/memory.usage_in_bytes'),
                peak=mib('memory.peak', 'memory/memory.max_usage_in_bytes'),
                rss_peak=round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1),
                oom_kill=int(dict(s.split() for s in events.read_text().splitlines())['oom_kill'])
                         if events.exists() else None)


def notice():
    with psycopg.connect(DB) as db:
        row = db.execute("""with picked as (select id from platform_notices where status='queued'
            and next_attempt_at <= now() order by created_at,id for update skip locked limit 1)
            update platform_notices n set attempt_count=attempt_count+1, next_attempt_at=now()+interval '2 minutes'
            from picked where picked.id=n.id returning n.id,n.to_email,n.subject,n.body,n.attempt_count""").fetchone()
    if not row:
        return False
    nid, to, subject, body, attempt = row
    text, _, report = body.partition('---REPORT---')
    try:
        if MODE == 'live':
            send_live_notice(recipient_email=to, subject=subject, text=text, report=report or None)
            ok = True
        else:
            ok = request('/notice', dict(to=to, subject=subject, text=text, report=report)).get('ok')
    except (OSError, RuntimeError, DeliveryError, ValueError):
        ok = False
    with psycopg.connect(DB) as db:
        if ok:
            db.execute("""update platform_notices set status='sent',sent_at=now(),body='',last_error=null,
                         updated_at=now() where id=%s and attempt_count=%s and status='queued'""", (nid, attempt))
        else:
            delay = [15, 60, 300, 900, 3600, 21600][min(attempt-1, 5)]
            db.execute("""update platform_notices set next_attempt_at=now()+%s*interval '1 second',
                          last_error='Notice delivery failed' where id=%s and attempt_count=%s""", (delay, nid, attempt))
    return True


class Session:
    def __init__(self, batch):
        self.lease = batch['id'], batch['lease_token']
        self.context = tuple(str(batch[k]) for k in ('handoff_id', 'user_id', 'id')) + (HANDOFF or KEY,)
        self.sender = batch['sender_email']
        self.grant = decrypt_handoff(batch['encrypted_refresh_token'], *self.context, PREVIOUS)
        self.expiry = 0
        self.deadline = batch['handoff_expires_at']

    def token(self):
        if time.monotonic() >= self.expiry:
            if datetime.now(timezone.utc) >= self.deadline:
                raise DeliveryError('Expired grant')
            for retry in range(3):
                try:
                    if MODE == 'live':
                        data = refresh_live_access(self.grant, client_id=GOOGLE_CLIENT_ID,
                            client_secret=os.environ['GOOGLE_CLIENT_SECRET'], expected_email=self.sender)
                    else:
                        data = refresh_access(self.grant, token_url=MOCK + '/token')
                    break
                except DeliveryError as exc:
                    if not exc.temporary or retry == 2:
                        raise
                    time.sleep(2**retry)
            rotated = data['refresh_token'] != self.grant
            self.grant = data['refresh_token']
            expires = datetime.now(timezone.utc) + timedelta(seconds=data['expires_in'])
            if not q.record_authorized(*self.lease, expires, self.context[0],
                                       encrypt_handoff(self.grant, *self.context) if rotated else None):
                raise DeliveryError('Lease lost')
            self.expiry = time.monotonic() + max(0, data['expires_in'] - 60)
            self.access = data['access_token']
        return self.access


class Engine:
    def __init__(self, mode):
        self.mode = mode
        self.lock = threading.Lock()
        self.rendering = self.max_renders = self.active = self.max_active = 0
        self.probing = False
        self.completed = 0
        self.warned = False

    def stage(self, batch, cert, renderer):
        prefs = batch['mail_preferences']
        values = {**(cert['row_data'] or {}), **cert['render_fields'],
                  'Name': cert['recipient_name'], 'Email': cert['recipient_email']}
        with self.lock:
            self.rendering += 1
            self.max_renders = max(self.max_renders, self.rendering)
        try:
            files = renderer.render(str(cert['id']), cert['render_fields'], prefs.get('attachPng', False), prefs['attachPdf'])
        finally:
            with self.lock:
                self.rendering -= 1
        return stage_message(sender_name=batch['sender_name'], sender_email=batch['sender_email'],
            recipient_email=cert['recipient_email'], subject=merge_mail_subject(prefs['subject'], values),
            text=replace_template_variables(prefs['bodyPlain'], values),
            html=replace_template_variables(prefs.get('bodyHtml'), values, html=True),
            attachments=[((cert['recipient_name'] or 'certificate')[:120] + '.' + ext, data) for ext, data in files.items()])

    def upload(self, staged, token, key, attempt, item):
        with staged:
            try:
                result = (send_live_message(staged, token) if MODE == 'live'
                          else send_message(staged, token, gmail_base_url=MOCK))
            except DeliveryError as exc:
                if exc.uncertain:
                    q.finish_item(*key, attempt, 'unknown', 'response_lost',
                                  'Check Gmail Sent before retrying this message.')
                elif exc.status == 401 or exc.reason == 'scope_denied':
                    q.retry_item(*key, attempt, 0, 'reauthorize', preserve_attempt=True)
                    return 'auth', 'Authorize Gmail again.', 0
                elif exc.temporary or exc.project_quota:
                    number = item['attempt_count'] + 1
                    delay = exc.retry_after or (86400 if exc.project_quota else min(300, 3 * 2**min(number, 7)))
                    pause = number >= item['max_attempts']
                    q.retry_item(*key, attempt, delay, 'gmail_rate_limited', preserve_attempt=pause)
                    if pause:
                        return 'quota', 'Gmail retry limit reached. Check quota before resuming.', delay
                    if exc.project_quota or delay > 45:
                        return 'defer', 'Waiting for Gmail quota or rate limit to reset.', delay
                    return 'defer', 'Temporary Gmail throttle.', delay
                else:
                    q.finish_item(*key, attempt, 'failed', 'rejected', 'Gmail rejected the message.')
            else:
                q.finish_item(*key, attempt, 'accepted', gmail_id=result.get('id'))
        with self.lock:
            self.completed += 1
            if not self.warned and memory()['rss_peak'] >= MEMORY_WARNING:
                self.warned = True
                print(json.dumps(dict(memory_warning_mb=MEMORY_WARNING, **memory())))
            if self.completed in (1, 2) or self.completed % 10 == 0:
                print(json.dumps(dict(processed=self.completed, **memory())))

    def process(self, batch, renderer, session, lost):
        lease = batch['id'], batch['lease_token']
        pending = set()
        pauses = []

        def collect(block=False):
            if block and pending:
                wait(pending, return_when=FIRST_COMPLETED)
            for future in tuple(pending):
                if future.done():
                    pending.remove(future)
                    outcome = future.result()
                    if outcome:
                        pauses.append(outcome)

        def interrupted():
            collect()
            return pauses or stop.is_set() or lost.is_set()

        with ThreadPoolExecutor(max_workers=UPLOAD_SLOTS, thread_name_prefix='gmail') as pool:
            while not interrupted():
                if len(pending) >= UPLOAD_SLOTS:
                    collect(block=True)
                    continue
                item = q.claim_item(*lease, LEASE)
                if not item:
                    break
                key = (*lease, item['id'])
                cert = item['certificate']
                if (not cert['recipient_email'] or cert['render_fields'] is None
                        or cert['status'] not in ('issued', 'static')):
                    q.skip_item(*key, 'ineligible')
                    continue
                resend = item.get('resend_version')
                if (resend and (cert['mail_status'] != 'accepted' or cert['mail_attempt_id'] != resend)
                        or not resend and cert['mail_status'] not in ('pending', 'failed')):
                    q.skip_item(*key, 'delivery_blocked', 'Delivery status changed or requires reconciliation.')
                    continue
                try:
                    staged = self.stage(batch, cert, renderer)
                except (DeliveryError, ValueError, OSError, TypeError, KeyError, OverflowError) as exc:
                    q.fail_render(*key, 'render_error', type(exc).__name__)
                    continue
                try:
                    while not interrupted():
                        if q.batch_status(*lease) != 'running':
                            pauses.append(('auth', 'Worker interrupted.', 0))
                            break
                        token = session.token()
                        slot = q.reserve_slot(batch['sender_email'])
                        if slot['allowed']:
                            break
                        if slot['retry_after'] is None:
                            pauses.append(('auth', 'Issuance disabled.', 0))
                            break
                        if slot['retry_after'] > 45:
                            pauses.append(('defer', 'Waiting for the sender rate limit to reset.', slot['retry_after']))
                            break
                        stop.wait(min(2, slot['retry_after']))
                    if interrupted():
                        break
                    attempt = q.start_send(*key, cert['recipient_email'])
                    if not attempt:
                        q.skip_item(*key, 'no_longer_eligible')
                        continue
                    pending.add(pool.submit(self.upload, staged, token, key, attempt, item))
                    staged = None  # The upload now owns the file.
                except QueueAuthorizationError:
                    pauses.append(('auth', 'Authorization expired or revoked.', 0))
                except DeliveryError as exc:
                    pauses.append(('defer', 'Temporary authorization outage.', 30) if exc.temporary
                                  else ('auth', 'Authorize Gmail again.', 0))
                finally:
                    if staged is not None:
                        staged.close()

        # A terminal transition must never race an outstanding submission.
        collect()
        if lost.is_set():
            return
        if stop.is_set():
            pauses.append(('auth', 'Worker interrupted.', 0))
        if not pauses:
            return q.settle(*lease)
        priority = {'defer': 0, 'auth': 1, 'quota': 2}
        kind, reason, delay = max(pauses, key=lambda x: (priority[x[0]], x[2] or 0))
        if kind == 'quota':
            return q.pause_rate_limit(*lease, reason, delay)
        if kind == 'defer':
            return q.defer(*lease, reason, delay)
        return q.pause_auth(*lease, reason)

    def run_batch(self, batch):
        lease = batch['id'], batch['lease_token']
        lost = threading.Event()
        done = threading.Event()

        def renew():
            while not done.wait(HEARTBEAT):
                try:
                    if q.heartbeat(*lease, LEASE):
                        continue
                except psycopg.Error:
                    pass
                lost.set()
                return

        heartbeat = threading.Thread(target=renew, daemon=True)
        heartbeat.start()
        try:
            try:
                session = Session(batch)
            except ValueError:
                return q.pause_auth(*lease, 'Invalid grant. Authorize again.')
            session.token()
            try:
                if not batch['design'].get('verificationOrigin'):
                    batch['design']['verificationOrigin'] = batch.get('verification_origin') or APP_ORIGIN
                renderer = Renderer(batch['design'], fetch, self.mode)
            except (KeyError, ValueError, OSError, RuntimeError, TypeError, AttributeError):
                return q.fail_batch(*lease, 'Unsupported or unreadable locked artwork.')
            try:
                with q.batch_connection():
                    self.process(batch, renderer, session, lost)
            finally:
                renderer.close()
        except DeliveryError as exc:
            if exc.temporary:
                return q.defer(*lease, 'Temporary authorization outage.', 30)
            q.pause_auth(*lease, 'Refresh unavailable or authorization required.')
        finally:
            done.set()
            heartbeat.join()


async def run(args):
    if MODE == 'lab' and ((CGROUP/'memory.max').read_text().strip() != '536870912'
            or (CGROUP/'memory.swap.max').read_text().strip() != '0'):
        raise RuntimeError('Run under the lab Compose limits with 512 MiB and zero swap')
    if MODE != 'lab' and args.run:
        raise ValueError('Seeding is restricted to the lab')
    if MODE == 'probe':
        args.run = 'heavy,heavy'
    engine = Engine(args.mode)
    loop = asyncio.get_running_loop()
    for sig in [signal.SIGINT, signal.SIGTERM]:
        loop.add_signal_handler(sig, stop.set)
    from service import application
    server = web.AppRunner(application(engine), access_log=None, shutdown_timeout=3)
    await server.setup()
    if PORT:
        await web.TCPSite(server, '0.0.0.0', PORT).start()
    print(json.dumps(dict(worker=MODE, concurrency=1, upload_slots=UPLOAD_SLOTS, port=PORT)))
    try:
        if MODE != 'paused':
            await dispatch(args, engine, loop)
        if MODE == 'paused' or (MODE == 'probe' and not args.exit_after_probe):
            await asyncio.to_thread(stop.wait)
    finally:
        await server.cleanup()


async def dispatch(args, engine, loop):
    if args.run:
        print(json.dumps(await asyncio.to_thread(request, '/seed',
                         dict(kinds=args.run.split(','), count=args.count, fault=args.fault))))
    start = time.monotonic()
    task = None
    next_maintenance = 0
    with ThreadPoolExecutor(max_workers=1) as pool:
        while True:
            try:
                if task is not None and task.done():
                    finished, task = task, None
                    engine.active = 0
                    finished.result()
                if stop.is_set():
                    break
                if time.monotonic() >= next_maintenance:
                    await asyncio.to_thread(maintain)
                    next_maintenance = time.monotonic() + 30
                if not engine.probing and task is None:
                    engine.active = 1
                    try:
                        batch = await asyncio.to_thread(q.claim_batch, worker_id, LEASE)
                        if batch:
                            task = loop.run_in_executor(pool, engine.run_batch, batch)
                            engine.max_active = 1
                    finally:
                        engine.active = int(task is not None)
                for _ in range(8):
                    if not await asyncio.to_thread(notice):
                        break
                if task is None and args.run and not pending():
                    break
                await asyncio.sleep(.2 if args.run else POLL_SECONDS)
            except Exception as exc:
                if MODE != 'live':
                    raise
                print(json.dumps(dict(worker_error=type(exc).__name__)))
                await asyncio.sleep(3)
    if args.run and not stop.is_set():
        result = request('/results')
        print(json.dumps(dict(mode=args.mode, max_batches=engine.max_active, max_renders=engine.max_renders,
                              elapsed=round(time.monotonic()-start, 2), **result, **memory())))
        count = len(args.run.split(',')) * args.count
        assert not memory()['oom_kill']
        assert result['submissions'] == result['validated'] == count + int(args.fault == 'retry')
        assert result['accepted'] == count and not result['duplicates'] and not result['errors']
        assert not result['pending_notices'] and not result['grants']
        assert all(r[1] == 'completed' and r[2] == r[3] for r in result['rows'])
        assert sum(r[4] for r in result['rows'] if r[2] == 'unknown') == int(args.fault == 'drop')
        assert engine.max_active == 1 and engine.max_renders == 1
        if ',' in args.run and args.fault != 'retry':
            assert not result['overlap']


def pending():
    with psycopg.connect(DB) as db:
        return db.execute("select exists(select from mail_batches where status in ('queued','running','cancelling'))").fetchone()[0]


def maintain():
    q.recover()
    with psycopg.connect(DB) as db:
        db.execute('select public.prune_delivery_metadata()')


async def main(args):
    if args.rounds < 1 or (not args.run and args.rounds != 1):
        raise ValueError('Multiple rounds require a seeded test')
    for _ in range(args.rounds):
        if stop.is_set():
            break
        await run(args)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--run', help='Seed a disposable experiment, e.g. heavy,heavy')
    parser.add_argument('--count', type=int, default=10)
    parser.add_argument('--mode', choices=['full','patch'], default='patch')
    parser.add_argument('--fault', choices=['retry','drop'])
    parser.add_argument('--rounds', type=int, default=1)
    parser.add_argument('--exit-after-probe', action='store_true')
    asyncio.run(main(parser.parse_args()))
