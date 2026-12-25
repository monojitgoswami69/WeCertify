"""Isolated experiment. No production endpoint or secret is read from the environment."""
import hashlib

DB = 'postgresql://candidate@db/wecertify_worker_test'
MOCK = 'http://mock:8080'
KEY = hashlib.sha256(b'wecertify-disposable-python-only').hexdigest()


def request(path, payload=None, *, binary=False):
    import http.client
    import json

    conn = http.client.HTTPConnection('mock', 8080, timeout=60)
    try:
        conn.request('GET' if payload is None else 'POST', path,
                     None if payload is None else json.dumps(payload).encode())
        response = conn.getresponse()
        if response.status != 200:
            raise RuntimeError(f'Fixture returned {response.status}')
        body = response.read(10 * 1024**2 + 1)
        if len(body) > 10 * 1024**2:
            raise ValueError('Fixture exceeded size limit')
        return body if binary else json.loads(body)
    finally:
        conn.close()


def fetch(url):
    if url not in ('https://mock.invalid/art/0.png', 'https://mock.invalid/art/1.png'):
        raise ValueError('Only isolated fixture artwork is reachable')
    return request(url.removeprefix('https://mock.invalid'), binary=True)
