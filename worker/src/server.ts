import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type pg from 'pg';
import type { WorkerLogger } from './logger.js';
import { measureEventMailFormat } from './measure-mail.js';
import { attachTrackFeed } from './track-feed.js';

function authorized(header: string | undefined, key: string): boolean {
  const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
  const provided = Buffer.from(token);
  const expected = Buffer.from(key);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function readJson(request: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

async function handleMailFormat(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  params: { pool: pg.Pool; logger: WorkerLogger }
): Promise<void> {
  const body = await readJson(request) as { eventId?: unknown; userId?: unknown };
  if (typeof body.eventId !== 'string' || typeof body.userId !== 'string') {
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
}): http.Server {
  const server = http.createServer((request, response) => {
    const path = request.url?.split('?')[0];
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
  attachTrackFeed(server, params.pool);
  server.listen(params.port, '0.0.0.0');
  return server;
}
