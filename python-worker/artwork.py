"""Bounded, origin-restricted downloads for frozen certificate assets."""
import hashlib
import hmac
import os
import re
from datetime import datetime, timezone
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

ARTWORK_LIMIT = 10 * 1024 * 1024
FONT_LIMIT = 12 * 1024 * 1024
KEY = re.compile(r'designs/(?:[0-9a-f-]{36}|[0-9a-f]{24})/[0-9a-f]{32}\.(?:png|jpg|webp)\Z')
FONT = re.compile(r'https://fonts\.gstatic\.com/s/[\w./%-]+\Z', re.ASCII)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError('Asset redirects are not allowed')


def _key(url, bases):
    if not isinstance(url, str) or len(url) > 512:
        raise ValueError('Invalid artwork URL')
    parsed = urlsplit(url)
    if (parsed.scheme != 'https' or not parsed.hostname or parsed.username is not None
            or parsed.password is not None or parsed.query or parsed.fragment):
        raise ValueError('Invalid artwork URL')
    for base in bases:
        if not base:
            continue
        base = base.rstrip('/')
        origin = urlsplit(base)
        if (origin.scheme != 'https' or not origin.hostname or origin.username is not None
                or origin.password is not None or origin.query or origin.fragment):
            continue
        if url.startswith(base + '/'):
            key = url[len(base) + 1:]
            if KEY.fullmatch(key):
                return key
    raise ValueError('Artwork does not match the configured R2 origin')


def _sign(key, account, bucket, access, secret, now=None):
    if not re.fullmatch(r'[a-zA-Z0-9-]+', account) or not re.fullmatch(r'[a-zA-Z0-9._-]+', bucket):
        raise ValueError('Invalid R2 configuration')
    now = now or datetime.now(timezone.utc)
    stamp = now.strftime('%Y%m%dT%H%M%SZ')
    day = stamp[:8]
    scope = day + '/auto/s3/aws4_request'
    host = account + '.r2.cloudflarestorage.com'
    uri = '/' + quote(bucket, safe='-_.~') + '/' + quote(key, safe='/-_.~')
    params = {'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Content-Sha256': 'UNSIGNED-PAYLOAD',
              'X-Amz-Credential': access + '/' + scope, 'X-Amz-Date': stamp,
              'X-Amz-Expires': '120', 'X-Amz-SignedHeaders': 'host'}
    query = '&'.join(quote(k, safe='-_.~') + '=' + quote(v, safe='-_.~') for k, v in sorted(params.items()))
    canonical = '\n'.join(('GET', uri, query, 'host:' + host + '\n', 'host', 'UNSIGNED-PAYLOAD'))
    to_sign = '\n'.join(('AWS4-HMAC-SHA256', stamp, scope, hashlib.sha256(canonical.encode()).hexdigest()))
    signing = ('AWS4' + secret).encode()
    for part in (day, 'auto', 's3', 'aws4_request'):
        signing = hmac.new(signing, part.encode(), hashlib.sha256).digest()
    signature = hmac.new(signing, to_sign.encode(), hashlib.sha256).hexdigest()
    return 'https://' + host + uri + '?' + query + '&X-Amz-Signature=' + signature


def fetch(url):
    if isinstance(url, str) and FONT.fullmatch(url):
        target, limit = url, FONT_LIMIT
    else:
        bases = (os.environ.get('R2_PUBLIC_BASE_URL'), os.environ.get('R2_PREVIOUS_PUBLIC_BASE_URL'))
        if not bases[0]:
            raise ValueError('R2 public base URL is required')
        key = _key(url, bases)
        credentials = tuple(os.environ.get(name) for name in (
            'R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'))
        if any(credentials) and not all(credentials):
            raise ValueError('Incomplete R2 read credentials')
        target = _sign(key, *credentials) if all(credentials) else bases[0].rstrip('/') + '/' + key
        limit = ARTWORK_LIMIT
    return _download(target, limit)


def legacy_font(family, weight, italic):
    spec = family + (':ital,wght@1,' if italic else ':wght@') + str(weight)
    url = 'https://fonts.googleapis.com/css2?family=' + quote(spec, safe='') + '&display=swap'
    css = _download(url, 1_000_000).decode()
    candidates = []
    for face in re.findall(r'@font-face\s*\{([^}]+)\}', css):
        match = re.search(r'url\(([^)]+)\)', face)
        weights = re.search(r'font-weight:\s*([^;]+)', face)
        style = re.search(r'font-style:\s*([^;]+)', face)
        if not match or not FONT.fullmatch(match[1]) or not weights:
            continue
        numbers = {'normal': [400], 'bold': [700]}.get(weights[1].strip())
        if numbers is None:
            numbers = [int(n) for n in weights[1].split() if n.isdecimal()]
        slanted = bool(style and style[1].strip() in ('italic', 'oblique'))
        if numbers and min(numbers) <= weight <= max(numbers) and slanted == italic:
            candidates.append((0 if 'unicode-range' not in face else
                               1 if 'U+0000-00FF' in face else 2, match[1]))
    if candidates:
        return fetch(min(candidates, key=lambda item: item[0])[1])
    raise ValueError('Legacy font unavailable')


def _download(target, limit):
    try:
        req = Request(target, headers={'User-Agent': 'WeCertify-Worker/1.0'})
        with build_opener(NoRedirect()).open(req, timeout=20) as response:
            length = response.headers.get('Content-Length')
            if length is not None and (not length.isdecimal() or int(length) > limit):
                raise ValueError('Asset exceeds byte limit')
            result = bytearray()
            while True:
                chunk = response.read(min(65536, limit + 1 - len(result)))
                if not chunk:
                    break
                result.extend(chunk)
                if len(result) > limit:
                    raise ValueError('Asset exceeds byte limit')
            if not result or (length is not None and len(result) != int(length)):
                raise ValueError('Incomplete asset download')
            return bytes(result)
    except ValueError:
        raise
    except Exception:
        # Network exceptions may contain a signed URL.
        raise ValueError('Asset download failed') from None
