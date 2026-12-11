import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type pg from 'pg';
import type { WorkerLogger } from './logger.js';
import { isValidCertificateId } from '../../src/lib/verification.js';
import { measureEventMailFormat } from './measure-mail.js';
import { attachTrackFeed } from './track-feed.js';
import { mailtrapConfigured } from '../../src/lib/platform-mail.js';

function authorized(header: string | undefined, key: string): boolean {
  const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
  const provided = Buffer.from(token);
  const expected = Buffer.from(key);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

async function readJson(request: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 2048) return null;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
}

async function handleMailFormat(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  params: { pool: pg.Pool; logger: WorkerLogger }
): Promise<void> {
  const body = await readJson(request) as { eventId?: unknown; userId?: unknown };
  if (!body || typeof body.eventId !== 'string' || typeof body.userId !== 'string' || !isValidCertificateId(body.eventId) || !isValidCertificateId(body.userId)) {
    response.writeHead(400, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ detail: 'eventId and userId are required.' }));
    return;
  }
  const measured = await measureEventMailFormat({
    pool: params.pool,
    eventId: body.eventId,
    userId: body.userId,
    logger: params.logger,
  });
  if (measured === undefined) {
    response.writeHead(503, { 'Content-Type': 'application/json', 'X-WeCertify-Render-Busy': '1', 'Retry-After': '5' });
    response.end(JSON.stringify({ detail: 'Worker is rendering another certificate.' }));
    return;
  }
  if (!measured) {
    response.writeHead(404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ detail: 'Issued design not found.' }));
    return;
  }
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(measured));
}

export function startWorkerServer(params: {
  port: number;
  handoffKey: string;
  pool: pg.Pool;
  logger: WorkerLogger;
  healthy?: () => boolean;
  workerId?: string;
}): http.Server {
  const server = http.createServer((request, response) => {
    const path = request.url?.split('?')[0];
    if (request.method === 'GET' && path === '/health') { response.writeHead(200); response.end('ok'); return; }
    if (request.method === 'GET' && path === '/internal/health' && authorized(request.headers.authorization, params.handoffKey)) {
      void params.pool.query(`SELECT
        exists(select from mail_batches where lease_owner=$1 and status in ('running','cancelling') and lease_expires_at>now()) as leased,
        (select min(created_at) from mail_batches where status='queued') as oldest_batch,
        (select min(created_at) from platform_notices where status='queued') as oldest_notice,
        (select count(*)::int from mail_batches where status in ('paused_auth','paused_rate_limit')) as paused`, [params.workerId ?? ''])
        .then(({rows:[state]}) => {
          const healthy = Boolean(params.healthy?.() || state.leased) && (!state.oldest_notice || mailtrapConfigured());
          response.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control':'no-store' });
          response.end(JSON.stringify({ healthy, ...state, noticesConfigured: mailtrapConfigured() }));
        }).catch(() => { response.writeHead(503); response.end(); });
      return;
    }
    if (request.method !== 'POST' || path !== '/internal/mail-format') {
      response.writeHead(404);
      response.end();
      return;
    }
    if (!authorized(request.headers.authorization, params.handoffKey)) {
      response.writeHead(401, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ detail: 'Unauthorized' }));
      return;
    }
    void handleMailFormat(request, response, params).catch((error) => {
      params.logger.error('Mail format measurement failed', {
        error: error instanceof Error ? error.name : 'unknown',
      });
      if (!response.headersSent) {
        response.writeHead(500, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ detail: 'Could not measure this certificate.' }));
      }
    });
  });
  const closeFeed = attachTrackFeed(server, params.pool, params.handoffKey);
  server.on('shutdown', closeFeed);
  server.listen(params.port, '0.0.0.0');
  return server;
}
