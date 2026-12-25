"""Standalone local substitutes for storage, OAuth, Gmail, notices and test setup."""
import base64
import hashlib
import io
import json
import random
import threading
import time
import uuid
from email import policy
from email.parser import BytesHeaderParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs

import psycopg
from psycopg.types.json import Jsonb
from PIL import Image, ImageDraw

from delivery import encrypt_handoff
from lab import KEY

OWNER = 'postgresql://postgres@db/wecertify_worker_test'
ORIGIN = 'https://issuer.example.test'
art = {}
expected = {}
accepted = set()
faults = {}
lock = threading.Lock()
metrics = {}


def initialize():
    with psycopg.connect(OWNER) as db:
        if db.execute("select to_regclass('public.mail_batches')").fetchone()[0]:
            return
        for entry in json.loads(Path('/schema/meta/_journal.json').read_text())['entries']:
            db.execute(Path('/schema', entry['tag'] + '.sql').read_text())
        db.execute(Path('/worker-role.sql').read_text())
        db.execute('create role candidate login in role certify_worker')


def artwork(kind, seed):
    image = Image.new('RGB', (4000, 4000), '#fffaf1')
    draw = ImageDraw.Draw(image)
    draw.rectangle((50, 50, 3950, 3950), outline=['#574cff', '#107e56'][seed], width=22)
    if kind in ('heavy', 'overlay', 'inline'):
        noise = random.Random(seed).randbytes(4000 * 850 * 3)
        image.paste(Image.frombytes('RGB', (4000, 850), noise))
    elif kind != 'flat':
        raise ValueError(kind)
    data = io.BytesIO()
    image.save(data, 'PNG')
    assert len(data.getvalue()) <= 10 * 1024**2
    return data.getvalue()


def seed(kinds, count, fault):
    if not 1 <= len(kinds) <= 2 or not 1 <= count <= 100:
        raise ValueError('bad test size')
    expected.clear()
    accepted.clear()
    art.clear()
    faults.clear()
    metrics.clear()
    metrics.update(refreshes=0, validated=0, duplicates=0, notices=0, errors=0, submissions=0)
    with psycopg.connect(OWNER) as db:
        db.execute('truncate users, platform_access, platform_notices cascade')
        for idx, kind in enumerate(kinds):
            uid, eid, bid, hid = [uuid.uuid4() for _ in range(4)]
            sender = f'issuer{idx}@example.test'
            path = f'/art/{idx}.png'
            art[path] = artwork(kind, idx)
            design = dict(imageData='https://mock.invalid' + path, width=4000, height=4000,
                          verificationOrigin=ORIGIN, layoutConfig=dict(
                boxes=[dict(id='name', field='Name', x=500, y=2050, w=3000, h=320, fontSize=172,
                            fontFamily='sans-serif', fontColor='#111827', hAlign='center', vAlign='middle'),
                       dict(id='title', kind='static', staticText='Certificate of Achievement',
                            x=500, y=1400, w=3000, h=220, fontSize=130, fontFamily='serif',
                            fontColor='#413971', hAlign='center', vAlign='middle')],
                qrZones=[dict(id='qr', x=3000, y=3000, size=600, style=dict(quietZone=True))]))
            if kind == 'inline':
                design['imageData'] = 'data:image/png;base64,' + base64.b64encode(art[path]).decode()
            if kind == 'overlay':
                overlay = Image.new('RGBA', (4000, 2000), (73, 47, 232, 100))
                mark = io.BytesIO()
                overlay.save(mark, 'PNG')
                design['layoutConfig']['images'] = [dict(id='logo', x=120, y=2600, w=2400, h=1200,
                    src='data:image/png;base64,' + base64.b64encode(mark.getvalue()).decode())]
            prefs = Jsonb(dict(subject='Award for {{Name}}', bodyPlain='Hello {{Name}}',
                               bodyHtml='<p>Hello {{Name}}</p>', attachPng=True, attachPdf=True))
            db.execute('insert into users(id,email,name) values (%s,%s,%s)', (uid, sender, 'Organizer'))
            db.execute('insert into platform_access(email,can_issue_certificates) values (%s,true)', (sender,))
            db.execute('insert into events(id,user_id,name,issued_design,mail_preferences) values (%s,%s,%s,%s,%s)',
                       (eid, uid, 'Lab', Jsonb(design), prefs))
            db.execute("""insert into mail_batches(id,user_id,event_id,sender_email,sender_name,mail_preferences,
                       total_items,verification_origin,authorization_id) values (%s,%s,%s,%s,'Organizer',%s,%s,%s,%s)""",
                       (bid, uid, eid, sender, prefs, count, ORIGIN, hid))
            grant = encrypt_handoff(sender, str(hid), str(uid), str(bid), KEY)
            db.execute("""insert into mail_batch_oauth_handoffs(id,batch_id,user_id,state_hash,redirect_uri,
                       encrypted_refresh_token,callback_received_at,expires_at)
                       values (%s,%s,%s,%s,'http://mock:8080',%s,now(),now()+interval '7 days')""",
                       (hid, bid, uid, str(hid), grant))
            for i in range(count):
                cid = uuid.uuid4()
                name = f'Participant {idx} - {i}' if i % 2 == 0 else f'A {idx}{i}'
                target = f'person{idx}-{i}@example.test'
                expected[target] = (sender, name, str(cid))
                if idx == i == 0 and fault:
                    faults[target] = fault
                fields = Jsonb({'Name': name})
                db.execute("""insert into certificates(id,user_id,event_id,token_hash,recipient_name,recipient_email,
                    render_fields,row_data,mail_status) values (%s,%s,%s,%s,%s,%s,%s,%s,'pending')""",
                           (cid, uid, eid, hashlib.sha256(str(cid).encode()).hexdigest(), name, target, fields, fields))
                db.execute('insert into mail_batch_items(batch_id,certificate_id,user_id,recipient_order) values (%s,%s,%s,%s)',
                           (bid, cid, uid, i))
            db.execute("update mail_batches set status='queued' where id=%s", (bid,))
    return {'input_bytes': [len(b) for b in art.values()], 'recipients': len(expected)}


def check_qr(image, cid):
    import zxingcpp
    code = zxingcpp.read_barcode(image)
    if not code or code.text != ORIGIN + '/verify/' + cid:
        raise ValueError('QR mismatch')


def inspect(message, auth):
    import pypdfium2
    head, body = message.split(b'\r\n\r\n', 1)
    headers = BytesHeaderParser(policy=policy.default).parsebytes(head + b'\r\n\r\n')
    target = headers['To'].addresses[0].addr_spec
    sender, name, cid = expected[target]
    if headers['From'].addresses[0].addr_spec != sender or auth != 'Bearer token-' + sender:
        raise ValueError('wrong sender')
    if str(headers['Subject']) != 'Award for ' + name:
        raise ValueError('wrong merge')
    files = []
    for part in body.split(b'--' + headers.get_boundary().encode()):
        if b'content-disposition: attachment' in part[:1024].lower():
            files.append(base64.b64decode(part.split(b'\r\n\r\n', 1)[1]))
    if len(files) != 2 or sum(map(len, files)) > 24 * 1024**2:
        raise ValueError('bad attachments')
    png = next(p for p in files if p.startswith(b'\x89PNG'))
    pdf = next(p for p in files if p.startswith(b'%PDF'))
    with Image.open(io.BytesIO(png)) as image:
        assert image.size == (4000, 4000)
        check_qr(image.crop((2940, 2940, 3660, 3660)), cid)
        if image.crop((500, 2050, 3500, 2370)).convert('L').getextrema()[0] > 150:
            raise ValueError('empty name')
    with pypdfium2.PdfDocument(pdf) as doc:
        page = doc[0]
        w, h = page.get_size()
        assert abs(w - 5333.3333) < 1 and abs(h - w) < 1
        bitmap = page.render(scale=.75, crop=(3920, 453, 453, 3920))
        check_qr(bitmap.to_pil(), cid)
        bitmap.close()
        page.close()
    metrics['validated'] += 1
    return target


def result():
    with psycopg.connect(OWNER) as db:
        rows = db.execute("""select b.sender_email,b.status,i.status,c.mail_status,count(*)
            from mail_batches b join mail_batch_items i on i.batch_id=b.id
            join certificates c on c.id=i.certificate_id group by 1,2,3,4 order by 1,2,3""").fetchall()
        grants = db.execute('select count(*) from mail_batch_oauth_handoffs where encrypted_refresh_token is not null').fetchone()[0]
        pending = db.execute("select count(*) from platform_notices where status='queued'").fetchone()[0]
        overlap = db.execute('select max(started_at)<min(completed_at) from mail_batches').fetchone()[0]
    return dict(metrics, rows=rows, accepted=len(accepted), grants=grants, pending_notices=pending, overlap=overlap)


class Mock(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, value, status=200):
        raw = value if isinstance(value, bytes) else json.dumps(value).encode()
        self.send_response(status)
        self.send_header('Content-Length', str(len(raw)))
        self.send_header('Content-Type', 'image/png' if isinstance(value, bytes) else 'application/json')
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path == '/health':
            self.reply({})
        elif self.path == '/results':
            self.reply(result())
        elif self.path in art:
            self.reply(art[self.path])
        else:
            self.reply({}, 404)

    def do_POST(self):
        size = int(self.headers['Content-Length'])
        if size > 35 * 1024**2:
            return self.reply({}, 413)
        body = self.rfile.read(size)
        if self.path == '/seed':
            return self.reply(seed(**json.loads(body)))
        if self.path == '/token':
            grant = parse_qs(body.decode())['refresh_token'][0]
            metrics['refreshes'] += 1
            return self.reply(dict(access_token='token-' + grant, expires_in=3600, token_type='Bearer'))
        if self.path == '/notice':
            assert json.loads(body)['to'].endswith('@example.test')
            metrics['notices'] += 1
            return self.reply({'ok': True})
        if not self.path.startswith('/upload/gmail/v1/users/me/messages/send'):
            return self.reply({}, 404)
        # PDFium is single-threaded. Validate each request before acknowledging it.
        with lock:
            metrics['submissions'] += 1
            try:
                target = inspect(body, self.headers['Authorization'])
            except Exception as exc:
                metrics['errors'] += 1
                print('Invalid attachment:', type(exc).__name__, str(exc)[:120])
                return self.reply({'error': {'message': 'invalid message'}}, 400)
            action = faults.pop(target, None)
            if action == 'retry':
                return self.reply({'error': {'message': 'temporary'}}, 429)
            if target in accepted:
                metrics['duplicates'] += 1
            accepted.add(target)
            if action == 'drop':
                self.close_connection = True
                return
        time.sleep(.15)
        self.reply({'id': 'mock-' + target})


if __name__ == '__main__':
    initialize()
    ThreadingHTTPServer(('0.0.0.0', 8080), Mock).serve_forever()
