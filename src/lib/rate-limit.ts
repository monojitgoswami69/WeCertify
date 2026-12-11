/**
 * Minimal in-memory fixed-window rate limiter, keyed by IP.
 *
 * Each running instance has its own window. Use a shared store for quotas
 * that must hold across instances, as the mail submission quota does.
 */

import { env } from './env';
import { createHmac } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from './db';

interface WindowState {
  count: number;
  resetAt: number;
}

const globalForRateLimit = globalThis as unknown as {
  certifyRateLimitMap?: Map<string, WindowState>;
};

const windows: Map<string, WindowState> =
  globalForRateLimit.certifyRateLimitMap ?? new Map<string, WindowState>();
globalForRateLimit.certifyRateLimitMap = windows;

const MAX_RATE_LIMIT_ENTRIES = 10_000;

// Periodic sweep so the map doesn't grow without bound under adversarial IPs.
let lastSweep = 0;
function sweep(now: number) {
  if (now - lastSweep < 60_000 && windows.size < MAX_RATE_LIMIT_ENTRIES) return;
  lastSweep = now;
  for (const [key, state] of windows) {
    if (state.resetAt <= now) windows.delete(key);
  }
  while (windows.size >= MAX_RATE_LIMIT_ENTRIES) {
    const oldest = windows.keys().next().value;
    if (oldest === undefined) break;
    windows.delete(oldest);
  }
}

export function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  sweep(now);

  const state = windows.get(key);
  if (!state || state.resetAt <= now) {
    windows.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }

  if (state.count >= limit) {
    return { allowed: false, retryAfterSec: Math.ceil((state.resetAt - now) / 1000) };
  }

  state.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

let nextCleanup = 0;

/** Keep inexpensive local rejection ahead of the shared admission counter. */
export async function checkFleetRateLimit(key: string, limit: number, windowMs: number) {
  const local = checkRateLimit(key, limit, windowMs);
  if (!local.allowed || !env.DATABASE_URL) return { ...local, unavailable: false };
  const bucket = createHmac('sha256', env.JWT_SECRET || 'development').update(`rate:v1:${key}`).digest('hex');
  try {
    if (Date.now() >= nextCleanup) {
      nextCleanup = Date.now() + 60_000;
      await db.execute(sql`delete from request_windows where key in
        (select key from request_windows where expires_at <= now() order by expires_at limit 512 for update skip locked)`);
    }
    const {rows:[row]} = await db.execute<{ used:number; wait:number }>(sql`
      insert into request_windows(key, used, expires_at) values (${bucket},1,now()+${windowMs}::int*interval '1 millisecond')
      on conflict(key) do update set
        used=case when request_windows.expires_at<=now() then 1 else least(${limit+1},request_windows.used+1) end,
        expires_at=case when request_windows.expires_at<=now() then excluded.expires_at else request_windows.expires_at end
      returning used,greatest(1,ceil(extract(epoch from expires_at-now())))::int as wait`);
    return { allowed: row.used <= limit, retryAfterSec: Number(row.wait), unavailable: false };
  } catch { return { allowed: false, retryAfterSec: 5, unavailable: true }; }
}

/**
 * How many proxies in front of the app append trustworthy entries to
 * X-Forwarded-For. 0 = directly exposed (header fully client-controlled);
 * 1 = one trusted proxy (nginx/managed platform) appends the real client IP
 * as the LAST entry.
 *
 * X-Forwarded-For is `client, proxy1, proxy2, ...` — every hop APPENDS. The
 * client controls the beginning of the list, so only entries added by our own
 * trusted proxies (counting from the END) may be used for rate limiting.
 * Taking the first entry would let anyone bypass every IP rate limit
 * (including login brute-force) by rotating a spoofed header value.
 */
function trustedProxyCount(): number {
  return env.TRUSTED_PROXY_COUNT;
}

export function getClientIp(request: Pick<Request, 'headers'>): string {
  const proxyCount = trustedProxyCount();
  const fwd = request.headers.get('x-forwarded-for');
  if (fwd && proxyCount > 0) {
    const hops = fwd.split(',').map((h) => h.trim()).filter(Boolean);
    // The hop `proxyCount` positions from the end was appended by our
    // outermost trusted proxy and is the address it received the request
    // from. Anything before it was supplied by untrusted parties.
    const trustedIndex = hops.length - proxyCount;
    if (trustedIndex >= 0) return hops[trustedIndex];
    // Fewer hops than expected: fall through to the platform-supplied header.
  }
  if (proxyCount > 0) {
    const realIp = request.headers.get('x-real-ip');
    if (realIp) return realIp.trim();
    return 'unknown-proxy';
  }
  // Directly exposed (no proxy): the socket address is not visible to route
  // handlers, and XFF/X-Real-IP are client-spoofable, so bucket everyone
  // together rather than trusting attacker-chosen keys.
  return 'direct';
}
