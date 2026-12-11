/**
 * Two issuers send at the same time inside one process.
 * Each template is a 16-megapixel JPEG padded to the upload limit.
 * Both PDF and PNG are attached. Gmail is a local stub.
 */
import { createCanvas } from '@napi-rs/canvas';
import crypto from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import { readFileSync, writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { MAX_BACKGROUND_TEMPLATE_PIXELS, MAX_TEMPLATE_BYTES } from '../../src/lib/image-validation.js';

const RECIPIENTS = 100;
const ISSUERS = 2;
const SLOTS = 4;
const TEMPLATE_EDGE = 4000;
const HANDOFF_KEY = 'ab'.repeat(32);

const ownerUrl = process.env.WORKER_TEST_DATABASE_URL;
if (!ownerUrl) throw new Error('Set WORKER_TEST_DATABASE_URL.');
if (!['127.0.0.1', 'localhost', '[::1]', 'postgres'].includes(new URL(ownerUrl).hostname)) {
  throw new Error('The bench only accepts loopback or the docker hostname "postgres".');
}
if (new URL(ownerUrl).pathname !== '/wecertify_worker_test') {
  throw new Error('The disposable database must be named wecertify_worker_test.');
}

function configureNeonEndpoint(endpoint: string) {
  for (const pkg of [path.join(process.cwd(), 'package.json'), path.join(process.cwd(), '../package.json')]) {
    try {
      const { neonConfig } = createRequire(pkg)('@neondatabase/serverless') as { neonConfig: { fetchEndpoint: string } };
      neonConfig.fetchEndpoint = endpoint;
    } catch {
      // This package tree does not ship the Neon client.
    }
  }
}

function cgroupBytes(file: string): number | null {
  try {
    const value = Number(readFileSync(file, 'utf8'));
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function padJpeg(jpeg: Buffer, target: number): Buffer {
  if (jpeg.length > target) throw new Error(`JPEG is ${jpeg.length} bytes, over the ${target} byte limit.`);
  if (jpeg[jpeg.length - 2] !== 0xff || jpeg[jpeg.length - 1] !== 0xd9) {
    throw new Error('Encoded image is not a JPEG.');
  }
  const parts: Buffer[] = [jpeg.subarray(0, jpeg.length - 2)];
  let need = target - jpeg.length;
  while (need > 4) {
    const payload = Math.min(65533, need - 4);
    const segment = Buffer.alloc(4 + payload);
    segment[0] = 0xff;
    segment[1] = 0xfe;
    segment.writeUInt16BE(payload + 2, 2);
    parts.push(segment);
    need -= segment.length;
  }
  parts.push(jpeg.subarray(jpeg.length - 2));
  return Buffer.concat(parts);
}

async function maxTemplate(hue: number): Promise<{ imageData: string; bytes: number; width: number; height: number }> {
  if (TEMPLATE_EDGE * TEMPLATE_EDGE > MAX_BACKGROUND_TEMPLATE_PIXELS) {
    throw new Error('Template edge exceeds the background pixel budget.');
  }
  const canvas = createCanvas(TEMPLATE_EDGE, TEMPLATE_EDGE);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = `hsl(${hue}, 28%, 92%)`;
  ctx.fillRect(0, 0, TEMPLATE_EDGE, TEMPLATE_EDGE);
  for (let band = 0; band < 40; band += 1) {
    ctx.fillStyle = `hsl(${(hue + band * 7) % 360}, 42%, ${30 + (band % 5) * 8}%)`;
    ctx.fillRect(80, 80 + band * 96, TEMPLATE_EDGE - 160, 70);
  }
  ctx.strokeStyle = '#1c1917';
  ctx.lineWidth = 18;
  ctx.strokeRect(48, 48, TEMPLATE_EDGE - 96, TEMPLATE_EDGE - 96);
  let jpeg = await canvas.encode('jpeg', 92);
  let quality = 92;
  while (jpeg.length > MAX_TEMPLATE_BYTES - 64 * 1024 && quality > 40) {
    quality -= 4;
    jpeg = await canvas.encode('jpeg', quality);
  }
  canvas.width = 1;
  canvas.height = 1;
  const target = MAX_TEMPLATE_BYTES - 1;
  const padded = padJpeg(jpeg, target);
  return {
    imageData: `data:image/jpeg;base64,${padded.toString('base64')}`,
    bytes: padded.length,
    width: TEMPLATE_EDGE,
    height: TEMPLATE_EDGE,
  };
}

async function execute(client: pg.PoolClient, input: { query: string; params?: unknown[] }) {
  const { rows, fields, rowCount } = await client.query({
    text: input.query,
    values: input.params,
    rowMode: 'array',
    types: { getTypeParser: () => (value: unknown) => value },
  });
  return { rows, fields, rowCount, rowAsArray: true };
}

async function main() {
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 4 });
  const proxy = http.createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    const client = await owner.connect();
    try {
      const bodyChunks: Buffer[] = [];
      for await (const chunk of request) bodyChunks.push(Buffer.from(chunk));
      const input = JSON.parse(Buffer.concat(bodyChunks).toString('utf8')) as {
        query?: string;
        params?: unknown[];
        queries?: Array<{ query: string; params?: unknown[] }>;
      };
      if (input.queries) {
        await client.query('BEGIN');
        const results = [];
        for (const query of input.queries) results.push(await execute(client, query));
        await client.query('COMMIT');
        response.end(JSON.stringify({ results }));
      } else {
        response.end(JSON.stringify(await execute(client, { query: input.query ?? '', params: input.params })));
      }
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      response.statusCode = 400;
      response.end(JSON.stringify({ message: error instanceof Error ? error.message : 'query failed' }));
    } finally {
      client.release();
    }
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const proxyPort = (proxy.address() as { port: number }).port;

  const role = `bench_${crypto.randomBytes(4).toString('hex')}`;
  const rolePassword = crypto.randomBytes(18).toString('hex');
  await migrate(drizzle(owner), { migrationsFolder: path.join(process.cwd(), '../drizzle') });
  await owner.query(await readFile(path.join(process.cwd(), 'sql/create-worker-role.sql'), 'utf8'));
  await owner.query(`TRUNCATE mail_batch_oauth_handoffs, mail_batch_items, mail_batches, certificates, registration_batches, events, workspace_drafts, template_versions, templates, google_credentials, platform_access, users RESTART IDENTITY CASCADE`);
  await owner.query(`CREATE ROLE ${role} LOGIN PASSWORD '${rolePassword}' IN ROLE certify_worker`);
  const roleUrl = new URL(ownerUrl!);
  roleUrl.username = role;
  roleUrl.password = rolePassword;
  roleUrl.searchParams.set('sslmode', 'disable');

  process.env.DATABASE_URL = ownerUrl;
  process.env.ENABLE_BACKGROUND_MAIL_WORKER = 'true';
  process.env.WECERTIFY_WORKER_API_KEY = HANDOFF_KEY;
  process.env.GOOGLE_CLIENT_ID = 'bench-google-client';
  process.env.GOOGLE_CLIENT_SECRET = 'bench-google-secret';
  process.env.NEXT_PUBLIC_APP_URL = 'https://wecertify.tech';
  configureNeonEndpoint(`http://127.0.0.1:${proxyPort}/sql`);

  const { certificates, events, platformAccess, users } = await import('../../src/db/schema.js');
  const { db } = await import('../../src/lib/db.js');
  const { generateCertificateId, hashToken } = await import('../../src/lib/verification.js');
  const { completeBatchOAuthCallback, enqueueMailBatch, startBatchOAuthAuthorization } = await import('../../src/lib/mail-batches.js');
  const { createWorkerDbPool } = await import('../src/db.js');
  const { loadWorkerEnv } = await import('../src/env.js');
  const { createWorkerLogger } = await import('../src/logger.js');
  const { processSingleQueuedBatch } = await import('../src/processor.js');

  const templates = [await maxTemplate(24), await maxTemplate(200)];
  if (global.gc) global.gc();

  const runId = Date.now();
  const issuers: Array<{ email: string; batchId: string }> = [];
  const authorizations: Parameters<typeof completeBatchOAuthCallback>[0][] = [];
  for (let issuerIndex = 0; issuerIndex < ISSUERS; issuerIndex += 1) {
    const template = templates[issuerIndex];
    const email = `issuer-${issuerIndex}-${runId}@example.test`;
    await db.insert(platformAccess).values({
      email,
      role: 'user',
      canIssueCertificates: true,
      mailsPerMinute: 55,
      mailsPerSecond: 8,
    });
    const [user] = await db.insert(users).values({ email, name: `Issuer ${issuerIndex + 1}`, role: 'user' }).returning({ id: users.id });
    const [event] = await db.insert(events).values({
      userId: user.id,
      name: `Max template ${issuerIndex + 1}`,
      issuedDesign: {
        imageData: template.imageData,
        width: template.width,
        height: template.height,
        verificationOrigin: 'https://wecertify.tech',
        issuedBy: `Issuer ${issuerIndex + 1}`,
        layoutConfig: {
          boxes: [
            { id: 'name', x: 280, y: 1500, w: 3440, h: 220, field: 'Name', fontSize: 120, fontColor: '#111827', fontFamily: 'serif', hAlign: 'center', vAlign: 'middle' },
            { id: 'event', x: 280, y: 1800, w: 3440, h: 140, field: 'Event', fontSize: 64, fontColor: '#44403c', fontFamily: 'serif', hAlign: 'center', vAlign: 'middle' },
            { id: 'line', x: 280, y: 1280, w: 3440, h: 80, field: '', kind: 'static', staticText: 'This certifies that', fontSize: 48, fontColor: '#57534e', fontFamily: 'serif', hAlign: 'center', vAlign: 'middle' },
          ],
          qrZones: [{ id: 'qr', x: 3300, y: 3300, size: 520 }],
        },
      },
      mailPreferences: {
        subject: 'Your certificate, {{Name}}',
        bodyPlain: 'Hello {{Name}}, your certificate for {{Event}} is attached.',
        bodyHtml: '',
        attachPdf: true,
        attachJpg: false,
        attachPng: true,
      },
    }).returning({ id: events.id });

    const issuer = {
      userId: user.id,
      email,
      name: `Issuer ${issuerIndex + 1}`,
      issuedByName: `Issuer ${issuerIndex + 1}`,
      picture: null,
      role: 'user' as const,
      platformRole: 'user' as const,
      canIssueCertificates: true as const,
    };
    const certIds: string[] = [];
    const rows = Array.from({ length: RECIPIENTS }, (_, index) => {
      const n = index + 1;
      const id = generateCertificateId();
      certIds.push(id);
      const name = `Participant ${n}`;
      return {
        id,
        userId: user.id,
        eventId: event.id,
        tokenHash: hashToken(id),
        eventName: `Max template ${issuerIndex + 1}`,
        recordFingerprint: `max-${runId}-${issuerIndex}-${n}`,
        recipientName: name,
        recipientEmail: `person-${issuerIndex}-${n}@example.test`,
        status: 'issued' as const,
        renderFields: { Name: name, Event: 'Studio Workshop' },
        rowData: { Name: name, Email: `person-${issuerIndex}-${n}@example.test` },
        mailStatus: 'pending' as const,
      };
    });
    await db.insert(certificates).values(rows);
    const queued = await enqueueMailBatch({ user: issuer, eventId: event.id, certificateIds: certIds });
    const auth = await startBatchOAuthAuthorization({ user: issuer, batchId: queued.batch.id, origin: 'http://127.0.0.1:3000' });
    const state = new URL(auth.authUrl).searchParams.get('state');
    if (!state) throw new Error('Authorization URL did not include state.');
    authorizations.push({
      user: issuer,
      state,
      code: email,
      bindingCookie: auth.bindingCookie,
    });
    issuers.push({ email, batchId: queued.batch.id });
  }
  templates.length = 0;
  if (global.gc) global.gc();

  const stub = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = req.url ?? '';
      if (url.startsWith('/oauth/token')) {
        const grant = new URLSearchParams(body.toString('utf8'));
        const code = grant.get('code') ?? grant.get('refresh_token') ?? '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          access_token: code,
          refresh_token: code,
          expires_in: 3600,
          scope: 'https://www.googleapis.com/auth/gmail.send',
          token_type: 'Bearer',
        }));
        return;
      }
      if (url.startsWith('/oauth/userinfo')) {
        const token = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ email: token, email_verified: true }));
        return;
      }
      if (!url.includes('/messages/send')) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: `msg-${crypto.randomBytes(4).toString('hex')}` }));
    });
  });
  stub.listen(0, '127.0.0.1');
  await once(stub, 'listening');
  const simBase = `http://127.0.0.1:${(stub.address() as { port: number }).port}`;
  process.env.NODE_ENV = 'test';
  process.env.WORKER_OAUTH_TOKEN_URL = `${simBase}/oauth/token`;
  process.env.WORKER_OAUTH_USERINFO_URL = `${simBase}/oauth/userinfo`;
  for (const authorization of authorizations) await completeBatchOAuthCallback(authorization);

  const worker = createWorkerDbPool(roleUrl.href);
  let peakRss = process.memoryUsage().rss;
  let peakCgroup = cgroupBytes('/sys/fs/cgroup/memory.current') ?? 0;
  const sampler = setInterval(() => {
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
    const current = cgroupBytes('/sys/fs/cgroup/memory.current');
    if (current !== null) peakCgroup = Math.max(peakCgroup, current);
  }, 200);

  const started = Date.now();
  const results = await Promise.all(issuers.map(async (issuer, index) => {
    const env = loadWorkerEnv({
      ...process.env,
      NODE_ENV: 'test',
      WORKER_DATABASE_URL: roleUrl.href,
      GOOGLE_CLIENT_ID: 'bench-google-client',
      GOOGLE_CLIENT_SECRET: 'bench-google-secret',
      WECERTIFY_WORKER_API_KEY: HANDOFF_KEY,
      WORKER_ID: `bench-issuer-${index}`,
      WORKER_SEND_CONCURRENCY: String(SLOTS),
      WORKER_LEASE_SECONDS: '120',
      WORKER_HEARTBEAT_SECONDS: '20',
      WORKER_GMAIL_API_BASE: simBase,
      WORKER_OAUTH_TOKEN_URL: `${simBase}/oauth/token`,
      WORKER_OAUTH_USERINFO_URL: `${simBase}/oauth/userinfo`,
    });
    await processSingleQueuedBatch({
      pool: worker.pool,
      db: worker.db,
      env,
      logger: createWorkerLogger(env.resolvedWorkerId),
      shutdownSignal: new AbortController().signal,
    });
    return issuer.batchId;
  }));
  const elapsedMs = Date.now() - started;
  clearInterval(sampler);
  peakRss = Math.max(peakRss, process.memoryUsage().rss);
  const current = cgroupBytes('/sys/fs/cgroup/memory.current');
  if (current !== null) peakCgroup = Math.max(peakCgroup, current);

  const counts = await owner.query(
    `select batch_id, status, count(*)::int as n from mail_batch_items where batch_id = any($1::uuid[]) group by batch_id, status order by batch_id, status`,
    [results]
  );
  const batches = await owner.query(
    `select id, status, status_reason, peak_memory_mb from mail_batches where id = any($1::uuid[])`,
    [results]
  );
  const limit = cgroupBytes('/sys/fs/cgroup/memory.max');
  writeSync(1, `${JSON.stringify({
    summary: {
      issuers: ISSUERS,
      recipientsEach: RECIPIENTS,
      slotsEach: SLOTS,
      attachments: 'pdf+png',
      template: {
        width: TEMPLATE_EDGE,
        height: TEMPLATE_EDGE,
        pixels: TEMPLATE_EDGE * TEMPLATE_EDGE,
        fileBytesEach: MAX_TEMPLATE_BYTES - 1,
      },
      elapsedSec: Math.round(elapsedMs / 100) / 10,
      peakRssMb: Math.round(peakRss / 1048576),
      peakCgroupMb: Math.round(peakCgroup / 1048576),
      cgroupLimitMb: limit && limit < 1_000_000_000_000 ? Math.round(limit / 1048576) : null,
      batches: batches.rows,
      itemCounts: counts.rows,
    },
  })}\n`);

  await worker.pool.end();
  stub.close();
  proxy.close();
  await owner.query(`DROP ROLE ${role}`);
  await owner.end();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
