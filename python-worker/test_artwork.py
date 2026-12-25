import io
import os
import re
import unittest
from datetime import datetime, timezone
from unittest.mock import patch

from artwork import ARTWORK_LIMIT, _key, _sign, fetch
from pdf_writer import _document

BASE = 'https://assets.example.org/bucket'
PREVIOUS = 'https://old.example.org'
KEY = 'designs/' + 'a' * 24 + '/' + 'b' * 32 + '.png'
ENV = {'R2_PUBLIC_BASE_URL': BASE, 'R2_PREVIOUS_PUBLIC_BASE_URL': PREVIOUS}


class Response(io.BytesIO):
    def __init__(self, data, length=None):
        super().__init__(data)
        self.headers = {} if length is None else {'Content-Length': str(length)}


class ArtworkTests(unittest.TestCase):
    def test_key_requires_exact_configured_base_and_path(self):
        self.assertEqual(_key(BASE + '/' + KEY, (BASE, PREVIOUS)), KEY)
        self.assertEqual(_key(PREVIOUS + '/' + KEY, (BASE, PREVIOUS)), KEY)
        for url in (BASE + '/' + KEY + '?x=1', BASE + '/' + KEY + '#fragment',
                    BASE + '/../../' + KEY, BASE + '.evil/' + KEY,
                    'https://user@assets.example.org/bucket/' + KEY,
                    'http://assets.example.org/bucket/' + KEY,
                    BASE + '/' + KEY.replace('.png', '-preview.webp')):
            with self.subTest(url=url), self.assertRaises(ValueError):
                _key(url, (BASE, PREVIOUS))

    @patch.dict(os.environ, ENV, clear=True)
    @patch('artwork.build_opener')
    def test_download_uses_current_base_for_historic_key(self, opener):
        opener.return_value.open.return_value = Response(b'abc', 3)
        self.assertEqual(fetch(PREVIOUS + '/' + KEY), b'abc')
        self.assertEqual(opener.return_value.open.call_args.args[0].full_url, BASE + '/' + KEY)

    @patch.dict(os.environ, ENV, clear=True)
    @patch('artwork.build_opener')
    def test_bounds_and_incomplete_download(self, opener):
        for response in (Response(b'abc', ARTWORK_LIMIT + 1), Response(b'abc', 4), Response(b'')):
            opener.return_value.open.return_value = response
            with self.assertRaises(ValueError):
                fetch(BASE + '/' + KEY)

    @patch.dict(os.environ, ENV, clear=True)
    @patch('artwork.build_opener')
    def test_only_gstatic_font_or_r2(self, opener):
        for url in ('https://fonts.gstatic.com.evil/s/a', 'https://fonts.gstatic.com/s/a?x=1',
                    'https://localhost/a', 'file:///etc/passwd'):
            with self.assertRaises(ValueError):
                fetch(url)
        opener.assert_not_called()
        opener.return_value.open.return_value = Response(b'font')
        self.assertEqual(fetch('https://fonts.gstatic.com/s/example/v1/font.ttf'), b'font')

    def test_private_signature(self):
        url = _sign(KEY, 'account', 'bucket', 'access', 'test-secret',
                    datetime(2025, 1, 2, 3, 4, 5, tzinfo=timezone.utc))
        self.assertTrue(url.startswith('https://account.r2.cloudflarestorage.com/bucket/' + KEY + '?'))
        self.assertIn('X-Amz-Date=20250102T030405Z', url)
        self.assertRegex(url, r'&X-Amz-Signature=[a-f0-9]{64}$')
        self.assertNotIn('test-secret', url)
        self.assertNotEqual(url, _sign(KEY, 'account', 'bucket', 'access', 'different',
                                      datetime(2025, 1, 2, 3, 4, 5, tzinfo=timezone.utc)))

    @patch.dict(os.environ, {**ENV, 'R2_ACCESS_KEY_ID': 'access'}, clear=True)
    def test_partial_private_configuration_fails(self):
        with self.assertRaises(ValueError):
            fetch(BASE + '/' + KEY)

    def test_pdf_offsets_and_single_trailer(self):
        pdf = _document(1, 1, 10, 10, b'compressed', alpha=b'mask')
        self.assertEqual(pdf.count(b'\nendobj\n'), 6)
        self.assertEqual(pdf.count(b'trailer\n'), 1)
        xref = int(re.search(rb'startxref\n(\d+)', pdf).group(1))
        self.assertTrue(pdf[xref:].startswith(b'xref\n'))
        entries = pdf[xref:].splitlines()[3:9]
        for index, entry in enumerate(entries, 1):
            offset = int(entry[:10])
            self.assertTrue(pdf[offset:].startswith(f'{index} 0 obj'.encode()))


if __name__ == '__main__':
    unittest.main()
