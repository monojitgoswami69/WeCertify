"""Heroku smoke image only. All writes go to a fresh Unix-socket PostgreSQL cluster."""
import glob
import os
import pwd
import subprocess
import tempfile
import threading
from pathlib import Path
from http.server import ThreadingHTTPServer
from email import policy
from email.parser import BytesHeaderParser
import fixture as f
from lab import KEY

root = Path(tempfile.mkdtemp())
DB = f'host={root} user=candidate dbname=wecertify_worker_test'
f.OWNER = f'host={root} user=postgres dbname=wecertify_worker_test'


class Receiver(f.Mock):
    def do_POST(self):
        if not self.path.startswith('/upload/gmail/'):
            return super().do_POST()
        size = int(self.headers['Content-Length'])
        first = self.rfile.read(min(8192, size))
        headers = BytesHeaderParser(policy=policy.default).parsebytes(first.split(b'\r\n\r\n')[0])
        target = headers['To'].addresses[0].addr_spec
        sender, name, _ = f.expected[target]
        left = size - len(first)
        data = first
        marker = b'content-disposition: attachment'
        parts = 0
        while left:
            chunk = self.rfile.read(min(65536, left))
            if not chunk:
                return
            left -= len(chunk)
            data += chunk.lower()
            parts += data.lower().count(marker)
            data = data[-(len(marker)-1):]
        with f.lock:
            m = f.metrics
            m['submissions'] += 1
            if (parts != 2 or self.headers['Authorization'] != 'Bearer token-' + sender
                    or headers['From'].addresses[0].addr_spec != sender
                    or str(headers['Subject']) != 'Award for ' + name):
                m['errors'] += 1
                return self.reply({}, 400)
            m['validated'] += 1
            m['duplicates'] += int(target in f.accepted)
            m['bytes'] = m.get('bytes', 0) + size
            f.accepted.add(target)
        self.reply({'id': 'mock-' + target})


server = ThreadingHTTPServer(('127.0.0.1', 0), Receiver)
MOCK = 'http://127.0.0.1:' + str(server.server_port)
env = dict(os.environ)
try:
    pwd.getpwuid(os.getuid())
except KeyError:
    (root/'passwd').write_text(f'worker:x:{os.getuid()}:{os.getgid()}::{root}:/bin/sh\n')
    (root/'group').write_text(f'worker:x:{os.getgid()}:\n')
    env.update(LD_PRELOAD=glob.glob('/usr/lib/*/libnss_wrapper.so')[0],
               NSS_WRAPPER_PASSWD=str(root/'passwd'), NSS_WRAPPER_GROUP=str(root/'group'))


def command(*cmd):
    subprocess.run(cmd, check=True, env=env, stdout=subprocess.DEVNULL)


def request(path, payload=None):
    if path == '/seed':
        command('initdb', '-D', root/'pg', '-U', 'postgres', '--auth=trust', '--no-locale', '-E', 'UTF8')
        command('pg_ctl', '-D', root/'pg', '-l', root/'log', '-o',
                f"-h '' -k {root} -c shared_buffers=8MB -c max_connections=20 -c jit=off -c fsync=off", 'start')
        command('createdb', '-h', root, '-U', 'postgres', 'wecertify_worker_test')
        f.initialize()
        result = f.seed(**payload)
        for path, data in f.art.items():
            (root/Path(path).name).write_bytes(data)
        f.art.clear()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        return result
    if path == '/notice':
        assert payload['to'].endswith('@example.test')
        f.metrics['notices'] += 1
        return {'ok': True}
    if path == '/results':
        result = f.result()
        server.shutdown()
        command('pg_ctl', '-D', root/'pg', '-m', 'fast', 'stop')
        return result
    raise ValueError(path)


def fetch(url):
    if url not in ('https://mock.invalid/art/0.png', 'https://mock.invalid/art/1.png'):
        raise ValueError('Unexpected fixture URL')
    return (root/Path(url).name).read_bytes()
