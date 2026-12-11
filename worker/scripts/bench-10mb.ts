/**
 * One issuer, 50 recipients, a real PNG filled up to the 10 MB upload cap,
 * PDF and PNG both attached, four send slots. The 24 MB attachment limit stays on.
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
import { MAX_MAIL_ATTACHMENT_BYTES } from '../../src/lib/mail-staging.js';
import { computeExportScale } from '../../src/lib/export-scale.js';

const RECIPIENTS = 50;
const SLOTS = 4;
const HANDOFF_KEY = 'ab'.repeat(32);
const GMAIL_SERVER_MEDIAN_MS = 708;
const GMAIL_SERVER_SIGMA = Math.log(2.5) / 1.64485;
const UPLINK_BYTES_PER_SEC = 8 * 1024 * 1024;
const UPLINK_RTT_MS = 40;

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

async function encodeBlockedPng(edge: number, cell: number): Promise<Buffer> {
  const canvas = createCanvas(edge, edge);
  const ctx = canvas.getContext('2d');
  for (let y = 0; y < edge; y += cell) {
    for (let x = 0; x < edge; x += cell) {
      const n = (x * 13 + y * 17 + cell * 3) & 255;
      ctx.fillStyle = `rgb(${n},${(n * 3) & 255},${(n * 5) & 255})`;
      ctx.fillRect(x, y, cell, cell);
    }
  }
  const png = await canvas.encode('png');
  canvas.width = 1;
  canvas.height = 1;
  return png;
}

async function templateAtCap(): Promise<{ png: Buffer; edge: number; cell: number }> {
  const cap = MAX_TEMPLATE_BYTES - 1;
  let best: { png: Buffer; edge: number; cell: number } | null = null;
  for (const edge of [4000, 3600, 3200, 2800, 2400, 2000]) {
    if (edge * edge > MAX_BACKGROUND_TEMPLATE_PIXELS) continue;
    for (const cell of [2, 3, 4, 6, 8, 12, 16, 24, 32]) {
      const png = await encodeBlockedPng(edge, cell);
      writeSync(1, `candidate edge=${edge} cell=${cell} bytes=${png.length}\n`);
      if (png.length <= cap && (!best || png.length > best.png.length)) best = { png, edge, cell };
      if (png.length <= cap) break;
    }
    if (best && best.png.length > cap * 0.85) break;
  }
  if (!best) throw new Error('Could not build a PNG under the upload cap.');
  return best;
}

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = mulberry32(20261211);
function normal() {
  const u = Math.max(random(), 1e-12);
  const v = random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  const fromFile = process.env.TEMPLATE_PNG;
  const built = fromFile
    ? {
        png: readFileSync(fromFile),
        edge: Number(process.env.TEMPLATE_EDGE),
        cell: 1,
      }
    : await templateAtCap();
  const imageData = `data:image/png;base64,${built.png.toString('base64')}`;
  const templateBytes = built.png.length;
  built.png = Buffer.alloc(0);
  if (global.gc) global.gc();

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
  configureNeonEndpoint(`http://127.0.0.1:${(proxy.address() as { port: number }).port}/sql`);

  const { certificates, events, platformAccess, users } = await import('../../src/db/schema.js');
  const { db } = await import('../../src/lib/db.js');
  const { generateCertificateId, hashToken } = await import('../../src/lib/verification.js');
  const { completeBatchOAuthCallback, enqueueMailBatch, startBatchOAuthAuthorization } = await import('../../src/lib/mail-batches.js');
  const { createWorkerDbPool } = await import('../src/db.js');
  const { loadWorkerEnv } = await import('../src/env.js');
  const { createWorkerLogger } = await import('../src/logger.js');
  const { processSingleQueuedBatch } = await import('../src/processor.js');
  const { WorkerRenderContext } = await import('../src/renderer.js');

  const edge = built.edge;
  const design = {
    imageData,
    width: edge,
    height: edge,
    verificationOrigin: 'https://wecertify.tech',
    issuedBy: 'Ten MB Issuer',
    layoutConfig: {
      boxes: [
        { id: 'name', x: edge * 0.08, y: edge * 0.38, w: edge * 0.84, h: edge * 0.08, field: 'Name', fontSize: Math.round(edge * 0.03), fontColor: '#111827', fontFamily: 'serif', hAlign: 'center' as const, vAlign: 'middle' as const },
        { id: 'event', x: edge * 0.08, y: edge * 0.48, w: edge * 0.84, h: edge * 0.05, field: 'Event', fontSize: Math.round(edge * 0.018), fontColor: '#44403c', fontFamily: 'serif', hAlign: 'center' as const, vAlign: 'middle' as const },
      ],
      qrZones: [{ id: 'qr', x: edge * 0.78, y: edge * 0.78, size: Math.round(edge * 0.14) }],
    },
  };
  const probeLogger = createWorkerLogger('bench-10mb-probe');
  process.env.WORKER_BENCH_IGNORE_SIZE_LIMIT = '1';
  const probe = await WorkerRenderContext.create(design, probeLogger);
  const sampleId = generateCertificateId();
  const rendered = await probe.render({
    certificateId: sampleId,
    recipientName: 'Participant 1',
    renderFields: { Name: 'Participant 1', Event: 'Studio Workshop' },
    formats: { attachPdf: true, attachPng: true },
    fallbackOrigin: 'https://wecertify.tech',
  });
  const pngBytes = rendered.pngBuffer?.byteLength ?? 0;
  const pdfBytes = rendered.pdfBuffer?.byteLength ?? 0;
  rendered.pngBuffer = undefined;
  rendered.pdfBuffer = undefined;
  probe.dispose();
  delete process.env.WORKER_BENCH_IGNORE_SIZE_LIMIT;
  if (global.gc) global.gc();

  const runId = Date.now();
  const email = `tenmb-${runId}@example.test`;
  await db.insert(platformAccess).values({
    email, role: 'user', canIssueCertificates: true, mailsPerMinute: 55, mailsPerSecond: 8,
  });
  const [user] = await db.insert(users).values({ email, name: 'Ten MB Issuer', role: 'user' }).returning({ id: users.id });
  const [event] = await db.insert(events).values({
    userId: user.id,
    name: 'Ten MB',
    issuedDesign: design,
    mailPreferences: {
      subject: 'Your certificate, {{Name}}',
      bodyPlain: 'Hello {{Name}}, your certificate is attached.',
      bodyHtml: '',
      attachPdf: true,
      attachJpg: false,
      attachPng: true,
    },
  }).returning({ id: events.id });
  const issuer = {
    userId: user.id, email, name: 'Ten MB Issuer', issuedByName: 'Ten MB Issuer',
    picture: null, role: 'user' as const, platformRole: 'user' as const, canIssueCertificates: true as const,
  };
  const certIds: string[] = [];
  await db.insert(certificates).values(Array.from({ length: RECIPIENTS }, (_, index) => {
    const id = generateCertificateId();
    certIds.push(id);
    const name = `Participant ${index + 1}`;
    return {
      id, userId: user.id, eventId: event.id, tokenHash: hashToken(id),
      eventName: 'Ten MB', recordFingerprint: `tenmb-${runId}-${index}`,
      recipientName: name, recipientEmail: `tenmb-${index}@example.test`, status: 'issued' as const,
      renderFields: { Name: name, Event: 'Studio Workshop' },
      rowData: { Name: name }, mailStatus: 'pending' as const,
    };
  }));
  const queued = await enqueueMailBatch({ user: issuer, eventId: event.id, certificateIds: certIds });
  const auth = await startBatchOAuthAuthorization({ user: issuer, batchId: queued.batch.id, origin: 'http://127.0.0.1:3000' });
  const state = new URL(auth.authUrl).searchParams.get('state');
  if (!state) throw new Error('Authorization URL did not include state.');

  const stub = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      void (async () => {
        const body = Buffer.concat(chunks);
        const url = req.url ?? '';
        if (url.startsWith('/oauth/token')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token: email, refresh_token: email, expires_in: 3600,
            scope: 'https://www.googleapis.com/auth/gmail.send', token_type: 'Bearer',
          }));
          return;
        }
        if (url.startsWith('/oauth/userinfo')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ email, email_verified: true }));
          return;
        }
        const think = Math.max(40, Math.min(8_000, Math.exp(Math.log(GMAIL_SERVER_MEDIAN_MS) + GMAIL_SERVER_SIGMA * normal())));
        const transfer = UPLINK_RTT_MS + (body.length / UPLINK_BYTES_PER_SEC) * 1000;
        await sleep(think + transfer);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: `msg-${body.length}` }));
      })().catch(() => { res.writeHead(500); res.end(); });
    });
  });
  stub.listen(0, '127.0.0.1');
  await once(stub, 'listening');
  const simBase = `http://127.0.0.1:${(stub.address() as { port: number }).port}`;
  process.env.NODE_ENV = 'test';
  process.env.WORKER_OAUTH_TOKEN_URL = `${simBase}/oauth/token`;
  process.env.WORKER_OAUTH_USERINFO_URL = `${simBase}/oauth/userinfo`;
  await completeBatchOAuthCallback({ user: issuer, state, code: email, bindingCookie: auth.bindingCookie });
  const worker = createWorkerDbPool(roleUrl.href);
  const rssSamples: number[] = [];
  const cgroupSamples: number[] = [];
  const sampler = setInterval(() => {
    rssSamples.push(process.memoryUsage().rss);
    const current = cgroupBytes('/sys/fs/cgroup/memory.current');
    if (current !== null) cgroupSamples.push(current);
  }, 200);
  const started = Date.now();
  const env = loadWorkerEnv({
    ...process.env,
    NODE_ENV: 'test',
    WORKER_DATABASE_URL: roleUrl.href,
    GOOGLE_CLIENT_ID: 'bench-google-client',
    GOOGLE_CLIENT_SECRET: 'bench-google-secret',
    WECERTIFY_WORKER_API_KEY: HANDOFF_KEY,
    WORKER_ID: 'bench-10mb',
    WORKER_SEND_CONCURRENCY: String(SLOTS),
    WORKER_LEASE_SECONDS: '180',
    WORKER_HEARTBEAT_SECONDS: '20',
    WORKER_GMAIL_API_BASE: simBase,
    WORKER_OAUTH_TOKEN_URL: `${simBase}/oauth/token`,
    WORKER_OAUTH_USERINFO_URL: `${simBase}/oauth/userinfo`,
  });
  await processSingleQueuedBatch({
    pool: worker.pool, db: worker.db, env,
    logger: createWorkerLogger(env.resolvedWorkerId),
    shutdownSignal: new AbortController().signal,
  });
  const elapsedMs = Date.now() - started;
  clearInterval(sampler);
  rssSamples.push(process.memoryUsage().rss);
  const lastCgroup = cgroupBytes('/sys/fs/cgroup/memory.current');
  if (lastCgroup !== null) cgroupSamples.push(lastCgroup);
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
  const counts = await owner.query(`select status, count(*)::int as n from mail_batch_items where batch_id = $1 group by status`, [queued.batch.id]);
  const limit = cgroupBytes('/sys/fs/cgroup/memory.max');
  const combined = pngBytes + pdfBytes;
  writeSync(1, `${JSON.stringify({
    summary: {
      template: {
        edge, cell: built.cell, pixels: edge * edge, pngBytes: templateBytes,
        exportScale: computeExportScale(edge, edge),
        exportEdge: Math.floor(edge * computeExportScale(edge, edge)),
      },
      generated: {
        pngBytes, pdfBytes, combinedBytes: combined,
        under24Mb: combined <= MAX_MAIL_ATTACHMENT_BYTES,
        spareBytes: MAX_MAIL_ATTACHMENT_BYTES - combined,
      },
      recipients: RECIPIENTS,
      slots: SLOTS,
      elapsedSec: Math.round(elapsedMs / 100) / 10,
      certsPerMinute: Math.round((RECIPIENTS / (elapsedMs / 60_000)) * 10) / 10,
      peakRssMb: Math.round(Math.max(...rssSamples) / 1048576),
      averageRssMb: Math.round(mean(rssSamples) / 1048576),
      peakCgroupMb: Math.round(Math.max(...cgroupSamples, 0) / 1048576),
      averageCgroupMb: Math.round(mean(cgroupSamples) / 1048576),
      cgroupLimitMb: limit && limit < 1_000_000_000_000 ? Math.round(limit / 1048576) : null,
      itemCounts: Object.fromEntries(counts.rows.map((row) => [row.status, row.n])),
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
