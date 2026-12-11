import { createHash } from 'node:crypto';
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import type pg from 'pg';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const BATCH_ID = /^\/track\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

interface TrackSnapshot {
  batchId: string;
  status: string;
  statusReason: string | null;
  totalItems: number;
  counts: Record<string, number>;
  startedAt: string | null;
  completedAt: string | null;
}

function sendText(socket: Duplex, text: string): void {
  const payload = Buffer.from(text);
  const head = payload.length < 126
    ? Buffer.from([0x81, payload.length])
    : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
  socket.write(Buffer.concat([head, payload]));
}

async function snapshot(pool: pg.Pool, batchId: string): Promise<TrackSnapshot | null> {
  const batch = await pool.query<{
    status: string;
    status_reason: string | null;
    total_items: number;
    started_at: Date | null;
    completed_at: Date | null;
  }>(
    `SELECT status, status_reason, total_items, started_at, completed_at FROM mail_batches WHERE id = $1`,
    [batchId]
  );
  const row = batch.rows[0];
  if (!row) return null;
  const counts = await pool.query<{ status: string; count: string }>(
    `SELECT status, count(*)::int AS count FROM mail_batch_items WHERE batch_id = $1 GROUP BY status`,
    [batchId]
  );
  return {
    batchId,
    status: row.status,
    statusReason: row.status_reason,
    totalItems: row.total_items,
    counts: Object.fromEntries(counts.rows.map((item) => [item.status, Number(item.count)])),
    startedAt: row.started_at ? new Date(row.started_at).toISOString() : null,
    completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
  };
}

export function attachTrackFeed(server: http.Server, pool: pg.Pool): void {
  server.on('upgrade', (request, socket) => {
    const batchId = request.url?.split('?')[0]?.match(BATCH_ID)?.[1];
    const key = request.headers['sec-websocket-key'];
    if (!batchId || typeof key !== 'string') {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      socket.end();
    };
    const push = async () => {
      if (closed) return;
      try {
        const view = await snapshot(pool, batchId);
        if (!view) {
          sendText(socket, JSON.stringify({ error: 'Batch not found' }));
          close();
          return;
        }
        sendText(socket, JSON.stringify(view));
      } catch {
        close();
      }
    };
    const timer = setInterval(() => void push(), 1000);
    socket.on('close', close);
    socket.on('error', close);
    void push();
  });
}
