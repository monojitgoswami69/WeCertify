import { createHmac, timingSafeEqual } from 'node:crypto';

const TTL_SECONDS = 300;

function signature(batchId: string, expiry: number, key: string) {
  return createHmac('sha256', Buffer.from(key, 'hex')).update(`track:v1:${batchId}:${expiry}`).digest('hex');
}

export function issueTrackToken(batchId: string, key: string) {
  const expiry = Math.floor(Date.now() / 1000) + TTL_SECONDS;
  return `${expiry}.${signature(batchId, expiry, key)}`;
}

export function trackTokenExpiry(batchId: string, token: string, key: string): number | null {
  const match = /^(\d{10})\.([a-f0-9]{64})$/.exec(token);
  if (!match) return null;
  const expiry = Number(match[1]);
  const now = Math.floor(Date.now() / 1000);
  if (expiry <= now || expiry > now + TTL_SECONDS + 5) return null;
  return timingSafeEqual(Buffer.from(match[2], 'hex'), Buffer.from(signature(batchId, expiry, key), 'hex')) ? expiry * 1000 : null;
}
