"""Run only inside the isolated Compose project, with no worker polling."""
import hashlib
import hmac
import time
import unittest
import uuid

from aiohttp.test_utils import AioHTTPTestCase
import psycopg

from delivery import decrypt_handoff, refresh_access
from lab import DB, KEY, request, fetch
from main import Engine, LEASE, q
from renderer import Renderer, _image
from service import application


def prepare():
    request('/seed', dict(kinds=['flat'], count=2, fault=None))
    batch = q.claim_batch('test', LEASE)
    return batch, (batch['id'], batch['lease_token'])


class Integrity(unittest.TestCase):
    def test_cached_png_matches_fresh_canvas_and_falls_back_on_size(self):
        import io
        import random
        from PIL import Image, ImageChops

        with Image.new('RGB', (2400, 1500), 'white') as art, io.BytesIO() as buf:
            art.paste(Image.frombytes('RGB', (2400, 900), random.Random(2).randbytes(2400 * 900 * 3)))
            art.save(buf, 'PNG')
            source = buf.getvalue()
        design = dict(imageData='https://art.example.test/background.png', layoutConfig=dict(
            boxes=[dict(field='Name', x=0, y=901, w=2000, h=240, fontSize=100)],
            qrZones=[dict(x=2000, y=1100, size=380)]))
        renderer = Renderer(design, lambda _: source, 'patch')
        self.addCleanup(renderer.close)
        for i, name in enumerate(['First', 'Second', 'Third', 'Fallback']):
            if i == 3:
                renderer._png_limit = 1
            files = renderer.render(str(uuid.uuid4()), {'Name': name}, True, True)
            with Image.open(io.BytesIO(files['png'])) as decoded:
                self.assertIsNone(ImageChops.difference(decoded, renderer.canvas).getbbox())
            self.assertEqual(renderer._png_prefix is not None, i in (1, 2))
            self.assertIn(b'/DCTDecode', files['pdf'])
        self.assertEqual(renderer._png_limit, 0)

    def test_only_bundled_svg_emblems_are_accepted(self):
        from pathlib import Path
        from unittest.mock import patch
        presets = list(Path('emblems').glob('*.png'))
        self.assertEqual(len(presets), 5)
        for preset in presets:
            with patch('renderer.hashlib.sha256') as digest:
                digest.return_value.hexdigest.return_value = preset.stem
                with _image('data:image/svg+xml;utf8,preset', fetch, 8000000) as icon:
                    self.assertEqual(icon.size, (256, 256))
        with self.assertRaises(ValueError):
            _image('data:image/svg+xml;utf8,<svg/>', fetch, 8000000)

    def test_no_live_endpoint(self):
        with self.assertRaises(ValueError):
            refresh_access('fixture', token_url='https://oauth2.googleapis.com/token')
        with self.assertRaises(ValueError):
            fetch('https://example.org/other.png')

    def test_grant_binding(self):
        batch, lease = prepare()
        with self.assertRaises(ValueError):
            decrypt_handoff(batch['encrypted_refresh_token'], batch['handoff_id'], uuid.uuid4(), lease[0], KEY)

    def test_interrupted_render_and_unknown_submission(self):
        _, lease = prepare()
        self.assertTrue(q.heartbeat(*lease, LEASE))
        item = q.claim_item(*lease, LEASE)
        self.assertTrue(q.start_send(*lease, item['id'], item['certificate']['recipient_email']))
        self.assertTrue(q.claim_item(*lease, LEASE))
        with psycopg.connect(DB) as conn:
            conn.execute("update mail_batches set lease_expires_at=now()-interval '1 second' where id=%s", (lease[0],))
        self.assertEqual(q.recover(), 1)
        self.assertEqual(q.summary(lease[0]), {'unknown': 1, 'queued': 1})
        self.assertFalse(q.heartbeat(*lease, LEASE))
        self.assertIsNone(q.claim_batch('another', LEASE))
        self.assertFalse(request('/results')['grants'])

    def test_cancel_and_stale_address(self):
        _, lease = prepare()
        item = q.claim_item(*lease, LEASE)
        self.assertIsNone(q.start_send(*lease, item['id'], 'stale@example.test'))
        self.assertTrue(q.cancel(*lease))
        self.assertEqual(q.summary(lease[0]), {'cancelled': 2})

    def test_patch_restoration(self):
        batch, _ = prepare()
        cid = str(uuid.uuid4())
        outputs = []
        for mode in ('full', 'patch'):
            renderer = Renderer(batch['design'], fetch, mode)
            try:
                renderer.render(str(uuid.uuid4()), {'Name': 'A very long recipient display name'}, True, False)
                outputs.append(renderer.render(cid, {'Name': 'X'}, True, False)['png'])
            finally:
                renderer.close()
        self.assertEqual(outputs[0], outputs[1])


class Services(AioHTTPTestCase):
    async def get_application(self):
        self.engine = Engine('full')
        return application(self.engine)

    async def test_health_sizing_and_tracking(self):
        batch, lease = prepare()
        auth = {'Authorization': 'Bearer ' + KEY}
        self.assertEqual((await self.client.get('/health')).status, 200)
        self.assertEqual((await self.client.get('/internal/health')).status, 401)
        self.assertEqual((await self.client.get('/internal/health', headers=auth)).status, 200)
        self.engine.active = 1
        body = {'eventId': str(batch['event_id']), 'userId': str(batch['user_id'])}
        res = await self.client.post('/internal/mail-format', headers=auth, json=body)
        self.assertEqual(res.status, 503)
        self.assertEqual(res.headers['X-WeCertify-Render-Busy'], '1')
        self.assertTrue(q.cancel(*lease))
        self.engine.active = 0
        res = await self.client.post('/internal/mail-format', headers=auth, json=body)
        self.assertEqual((await res.json())['option'], 'both')
        self.engine.active = 1
        cached = await self.client.post('/internal/mail-format', headers=auth, json=body)
        self.assertEqual((await cached.json())['option'], 'both')
        other = dict(body, userId=str(uuid.uuid4()))
        self.assertEqual((await self.client.post('/internal/mail-format', headers=auth, json=other)).status, 503)
        path = '/track/' + str(lease[0])
        self.assertEqual((await self.client.get(path)).status, 401)
        expiry = int(time.time()) + 60
        sig = hmac.new(bytes.fromhex(KEY), f'track:v1:{lease[0]}:{expiry}'.encode(), hashlib.sha256).hexdigest()
        async with self.client.ws_connect(f'{path}?token={expiry}.{sig}') as ws:
            self.assertEqual((await ws.receive_json())['counts'], {'cancelled': 2})
