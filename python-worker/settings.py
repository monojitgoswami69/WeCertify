import os
import re

def integer(name, default, minimum, maximum):
    value = int(os.getenv(name) or default)
    if not minimum <= value <= maximum:
        raise ValueError(f'{name} must be between {minimum} and {maximum}')
    return value


UPLOAD_SLOTS = integer('WORKER_SEND_CONCURRENCY', 4, 1, 4)
LEASE = integer('WORKER_LEASE_SECONDS', 60, 30, 600)
HEARTBEAT = integer('WORKER_HEARTBEAT_SECONDS', 20, 5, min(120, LEASE - 1))
POLL_SECONDS = integer('WORKER_POLL_INTERVAL_MS', 2500, 200, 60000) / 1000
MEMORY_WARNING = integer('WORKER_MEMORY_SOFT_LIMIT_MB', 420, 128, 1048576)
WORKER_ID = os.getenv('WORKER_ID')
APP_ORIGIN = os.getenv('NEXT_PUBLIC_APP_URL')
MODE = os.getenv('WORKER_MODE', 'paused')
PORT = int(os.getenv('PORT') or os.getenv('WORKER_PORT') or 8081)
GOOGLE_CLIENT_ID = os.getenv('GOOGLE_CLIENT_ID') or os.getenv('NEXT_PUBLIC_GOOGLE_CLIENT_ID')
if not 0 <= PORT <= 65535:
    raise ValueError('Invalid worker port')
if (os.getenv('GOOGLE_CLIENT_ID') and os.getenv('NEXT_PUBLIC_GOOGLE_CLIENT_ID')
        and os.environ['GOOGLE_CLIENT_ID'] != os.environ['NEXT_PUBLIC_GOOGLE_CLIENT_ID']):
    raise ValueError('Google client IDs must match')
HANDOFF = PREVIOUS = None
MOCK = request = None
if MODE == 'lab':
    from lab import DB, KEY, MOCK, fetch, request
elif MODE == 'probe':
    from probe import DB, KEY, MOCK, fetch, request
elif MODE in ('live', 'paused'):
    from artwork import fetch
    DB = os.getenv('WORKER_DATABASE_URL')
    KEY = os.getenv('WECERTIFY_WORKER_API_KEY')
    HANDOFF = os.getenv('WECERTIFY_HANDOFF_KEY') or KEY
    PREVIOUS = os.getenv('WECERTIFY_PREVIOUS_HANDOFF_KEY') or None
    if DB or KEY or MODE == 'live':
        from psycopg.conninfo import conninfo_to_dict
        if not DB or conninfo_to_dict(DB).get('sslmode') not in ('require','verify-ca','verify-full'):
            raise ValueError('Worker database requires TLS')
        if conninfo_to_dict(DB).get('sslmode') == 'verify-full' and 'sslrootcert' not in conninfo_to_dict(DB):
            from psycopg.conninfo import make_conninfo
            DB = make_conninfo(DB, sslrootcert='/etc/ssl/certs/ca-certificates.crt')
        if not all(re.fullmatch('[0-9a-fA-F]{64}', k or '') for k in (KEY, HANDOFF, PREVIOUS or KEY)):
            raise ValueError('Invalid worker key')
    if MODE == 'live' and (os.getenv('ENABLE_LIVE_MAIL') != 'true' or not all(
            value and value.strip() for value in (GOOGLE_CLIENT_ID, *(os.getenv(k) for k in
                ('GOOGLE_CLIENT_SECRET', 'MAILTRAP_API_TOKEN', 'MAILTRAP_FROM_EMAIL', 'R2_PUBLIC_BASE_URL'))))):
        raise ValueError('Live delivery is disabled or missing credentials')
    if MODE == 'live' and os.getenv('MAILTRAP_SANDBOX') == 'true' and not re.fullmatch(
            r'[1-9]\d*', os.getenv('MAILTRAP_INBOX_ID', '').strip()):
        raise ValueError('Mailtrap sandbox inbox is not configured')
    if MODE == 'live':
        r2 = [os.getenv(k) for k in ('R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY')]
        if any(r2) and not all(r2):
            raise ValueError('Incomplete R2 read credentials')
else:
    raise ValueError('Invalid worker mode')
