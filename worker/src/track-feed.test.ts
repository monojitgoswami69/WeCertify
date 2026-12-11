import { once } from 'node:events';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import { WebSocket } from 'ws';
import { expect, it, vi } from 'vitest';
import { issueTrackToken } from '../../src/lib/track-token.js';
import { attachTrackFeed } from './track-feed.js';

it('shares a terminal snapshot between viewers and closes both connections', async () => {
  const batchId = randomUUID();
  const key = 'a'.repeat(64);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const query = vi.fn(async () => {
    await hold;
    return { rows: [{ batchId, status: 'completed', totalItems: 1, counts: { accepted: 1 } }] };
  });
  const server = createServer();
  const stop = attachTrackFeed(server, { query } as unknown as pg.Pool, key);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/track/${batchId}?token=${issueTrackToken(batchId, key)}`;
    const clients = [new WebSocket(url), new WebSocket(url)];
    const messages = clients.map(client => once(client, 'message'));
    const closures = clients.map(client => once(client, 'close'));
    await Promise.all(clients.map(client => once(client, 'open')));
    release();
    for (const [data] of await Promise.all(messages)) expect(JSON.parse(data.toString())).toMatchObject({ batchId, counts: { accepted: 1 } });
    for (const [code] of await Promise.all(closures)) expect(code).toBe(1000);
    expect(query).toHaveBeenCalledTimes(1);
  } finally {
    release();
    stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
