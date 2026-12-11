import type http from 'node:http';
import type pg from 'pg';
import { WebSocket, WebSocketServer } from 'ws';
import { isValidCertificateId } from '../../src/lib/verification.js';
import { trackTokenExpiry } from '../../src/lib/track-token.js';

export function attachTrackFeed(server: http.Server, pool: pg.Pool, key: string) {
  const ws = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  const subscribers = new Map<string, Set<WebSocket>>();

  async function publish(id: string, clients: Set<WebSocket>) {
    try {
      const { rows: [batch] } = await pool.query(`SELECT b.id AS "batchId", b.status, b.total_items AS "totalItems",
        b.started_at AS "startedAt", b.completed_at AS "completedAt", coalesce((SELECT json_object_agg(status,n) FROM
          (SELECT status,count(*)::int n FROM mail_batch_items WHERE batch_id=b.id GROUP BY status) c),'{}'::json) counts
        FROM mail_batches b WHERE b.id=$1`, [id]);
      const terminal = !batch || ['completed','cancelled','failed'].includes(batch.status);
      if (terminal && subscribers.get(id) === clients) subscribers.delete(id);
      const text = JSON.stringify(batch ?? { error: 'Batch not found.' });
      for (const client of clients) {
        if (client.readyState !== WebSocket.OPEN) continue;
        if (client.bufferedAmount > 8192) { client.terminate(); continue; }
        client.send(text);
        if (terminal) client.close(1000);
      }
      if (!terminal && clients.size) setTimeout(() => { if (clients.size) void publish(id, clients); }, 1000).unref();
    } catch {
      if (subscribers.get(id) === clients) subscribers.delete(id);
      for (const client of clients) client.close(1011);
    }
  }
  server.on('upgrade', (request, socket, head) => {
    let url: URL;
    try { url = new URL(request.url ?? '/', 'http://localhost'); } catch { socket.destroy(); return; }
    const id = url.pathname.match(/^\/track\/([^/]+)$/)?.[1]?.toLowerCase();
    const expiry = id && isValidCertificateId(id) ? trackTokenExpiry(id, url.searchParams.get('token') ?? '', key) : null;
    if (!id || !expiry) { socket.destroy(); return; }
    ws.handleUpgrade(request, socket, head, client => {
      const group = subscribers.get(id);
      const clients = group ?? new Set<WebSocket>();
      clients.add(client);
      const timer = setTimeout(() => client.close(1008, 'Renew session'), expiry - Date.now()).unref();
      client.on('error', () => client.terminate());
      client.once('close', () => {
        clearTimeout(timer);
        clients.delete(client);
        if (!clients.size && subscribers.get(id) === clients) subscribers.delete(id);
      });
      if (!group) { subscribers.set(id, clients); void publish(id, clients); }
    });
  });
  return () => { for (const client of ws.clients) client.terminate(); ws.close(); };
}
