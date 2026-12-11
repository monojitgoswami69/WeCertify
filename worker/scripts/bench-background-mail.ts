/**
 * Local throughput and memory bench for the background mail worker.
 *
 * Uses the real enqueue, PKCE handoff, lease, renderer, quota, and Gmail
 * upload path. Gmail and Google OAuth are a localhost stub. No live Gmail
 * calls. Requires WORKER_TEST_DATABASE_URL on a disposable loopback database
 * named wecertify_worker_test, plus the SQL proxy and restricted role URLs
 * used by the integration runner.
 */
import { createCanvas } from '@napi-rs/canvas';
import crypto from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import { readFileSync, writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import path from 'node:path';

function configureNeonEndpoint(endpoint: string) {
  for (const pkg of [path.join(process.cwd(), 'package.json'), path.join(process.cwd(), '../package.json')]) {
    try {
      const { neonConfig } = createRequire(pkg)('@neondatabase/serverless') as {
        neonConfig: { fetchEndpoint: string };
      };
      neonConfig.fetchEndpoint = endpoint;
    } catch {
      // This package tree does not ship the Neon client.
    }
  }
}

const RECIPIENTS = Number(process.env.BENCH_RECIPIENTS ?? 800);
if (!Number.isSafeInteger(RECIPIENTS) || RECIPIENTS < 1 || RECIPIENTS > 2000) throw new Error('BENCH_RECIPIENTS must be between 1 and 2000.');
const TEMPLATE_W = 2000;
const TEMPLATE_H = 1414;
const HANDOFF_KEY = 'ab'.repeat(32);

// messages.send median from looot's public catalog (11 runs, 30 days, small
// raw messages — the only published figure for this method). Google does not
// publish a p95. Sigma is chosen so the p95 is about 2.5× the median.
const GMAIL_SERVER_MEDIAN_MS = 708;
const GMAIL_SERVER_SIGMA = Math.log(2.5) / 1.64485;
// Extra time the measured MIME body would spend on a 64 Mbps uplink.
// Localhost hides that transfer, so the stub adds it after reading the body.
const UPLINK_BYTES_PER_SEC = 8 * 1024 * 1024;
const UPLINK_RTT_MS = 40;

const ownerUrl = process.env.WORKER_TEST_DATABASE_URL;
const BENCH_CONCURRENCY = Number(process.env.BENCH_CONCURRENCY ?? '1');
if (!ownerUrl) throw new Error('Set WORKER_TEST_DATABASE_URL to a disposable database.');
if (!['127.0.0.1', 'localhost', '[::1]', 'postgres'].includes(new URL(ownerUrl).hostname)) {
  throw new Error('The bench only accepts loopback or the local docker hostname "postgres".');
}
if (new URL(ownerUrl).pathname !== '/wecertify_worker_test') {
  throw new Error('The disposable database must be named wecertify_worker_test.');
}
if (![1, 2, 4].includes(BENCH_CONCURRENCY)) {
  throw new Error('BENCH_CONCURRENCY must be 1, 2, or 4.');
}

function cgroupBytes(path: string): number | null {
  try {
    const value = Number(readFileSync(path, 'utf8'));
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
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

const random = mulberry32(20261210);
function normal() {
  const u = Math.max(random(), 1e-12);
  const v = random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function serverThinkMs() {
  const ms = Math.exp(Math.log(GMAIL_SERVER_MEDIAN_MS) + GMAIL_SERVER_SIGMA * normal());
  return Math.max(40, Math.min(8_000, ms));
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(sorted: number[], p: number) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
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
      const input = JSON.parse(Buffer.concat(bodyChunks).toString('utf8')) as { query?: string; params?: unknown[]; queries?: Array<{ query: string; params?: unknown[] }> };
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
  await migrate(drizzle(owner), {
    migrationsFolder: path.join(process.cwd(), '../drizzle'),
  });
  await owner.query(await readFile(path.join(process.cwd(), 'sql/create-worker-role.sql'), 'utf8'));
  await owner.query(`TRUNCATE mail_batch_oauth_handoffs, mail_batch_items, mail_batches, certificates, registration_batches, events, workspace_drafts, template_versions, templates, google_credentials, platform_access, users RESTART IDENTITY CASCADE`);
  await owner.query(`CREATE ROLE ${role} LOGIN PASSWORD '${rolePassword}' IN ROLE certify_worker`);
  const roleUrl = new URL(ownerUrl!);
  roleUrl.username = role;
  roleUrl.password = rolePassword;

  process.env.DATABASE_URL = ownerUrl;
  process.env.ENABLE_BACKGROUND_MAIL_WORKER = 'true';
  process.env.WECERTIFY_WORKER_API_KEY = HANDOFF_KEY;
  process.env.GOOGLE_CLIENT_ID = 'bench-google-client';
  process.env.GOOGLE_CLIENT_SECRET = 'bench-google-secret';
  process.env.NEXT_PUBLIC_APP_URL = 'https://wecertify.tech';
  configureNeonEndpoint(`http://127.0.0.1:${proxyPort}/sql`);

  const {
    certificates,
    events,
    platformAccess,
    users,
  } = await import('../../src/db/schema.js');
  const { db } = await import('../../src/lib/db.js');
  const { generateCertificateId, hashToken } = await import('../../src/lib/verification.js');
  const {
    completeBatchOAuthCallback,
    enqueueMailBatch,
    startBatchOAuthAuthorization,
  } = await import('../../src/lib/mail-batches.js');
  const { createWorkerDbPool } = await import('../src/db.js');
  const { loadWorkerEnv } = await import('../src/env.js');
  const { createWorkerLogger } = await import('../src/logger.js');
  const { processSingleQueuedBatch } = await import('../src/processor.js');

  const canvas = createCanvas(TEMPLATE_W, TEMPLATE_H);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#f7f4ee';
  ctx.fillRect(0, 0, TEMPLATE_W, TEMPLATE_H);
  ctx.strokeStyle = '#1f2937';
  ctx.lineWidth = 8;
  ctx.strokeRect(48, 48, TEMPLATE_W - 96, TEMPLATE_H - 96);
  ctx.fillStyle = '#1c1917';
  ctx.font = '64px serif';
  ctx.fillText('Certificate of completion', 140, 220);
  const png = await canvas.encode('png');
  const imageData = `data:image/png;base64,${png.toString('base64')}`;

  const runId = Date.now();
  const email = `bench-${runId}@example.test`;
  await db.insert(platformAccess).values({
    email,
    role: 'user',
    canIssueCertificates: true,
    mailsPerMinute: 55,
    mailsPerSecond: 8,
  });
  const [user] = await db.insert(users).values({
    email,
    name: 'Bench Issuer',
    role: 'user',
  }).returning({ id: users.id });

  const [event] = await db.insert(events).values({
    userId: user.id,
    name: `Bench ${runId}`,
    issuedDesign: {
      imageData,
      width: TEMPLATE_W,
      height: TEMPLATE_H,
      verificationOrigin: 'https://wecertify.tech',
      issuedBy: 'Bench Issuer',
      layoutConfig: {
        boxes: [
          { id: 'name', x: 160, y: 520, w: 1680, h: 120, field: 'Name', fontSize: 72, fontColor: '#111827', fontFamily: 'serif', hAlign: 'center', vAlign: 'middle' },
          { id: 'event', x: 160, y: 700, w: 1680, h: 80, field: 'Event', fontSize: 36, fontColor: '#44403c', fontFamily: 'serif', hAlign: 'center', vAlign: 'middle' },
          { id: 'date', x: 160, y: 820, w: 900, h: 60, field: 'Date', fontSize: 28, fontColor: '#44403c', fontFamily: 'serif', hAlign: 'left', vAlign: 'middle' },
          { id: 'line', x: 160, y: 360, w: 1680, h: 50, field: '', kind: 'static', staticText: 'This certifies that', fontSize: 28, fontColor: '#57534e', fontFamily: 'serif', hAlign: 'center', vAlign: 'middle' },
        ],
        qrZones: [{ id: 'qr', x: 1680, y: 1080, size: 220 }],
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
    name: 'Bench Issuer',
    issuedByName: 'Bench Issuer',
    picture: null,
    role: 'user' as const,
    platformRole: 'user' as const,
    canIssueCertificates: true as const,
  };

  const certIds: string[] = [];
  for (let offset = 0; offset < RECIPIENTS; offset += 100) {
    const rows = Array.from({ length: Math.min(100, RECIPIENTS - offset) }, (_, index) => {
      const n = offset + index + 1;
      const id = generateCertificateId();
      certIds.push(id);
      const name = `Participant ${n}`;
      return {
        id,
        userId: user.id,
        eventId: event.id,
        tokenHash: hashToken(id),
        eventName: `Bench ${runId}`,
        recordFingerprint: `bench-${runId}-${n}`,
        recipientName: name,
        recipientEmail: `participant${n}@example.test`,
        status: 'issued' as const,
        renderFields: { Name: name, Event: 'Studio Workshop', Date: '10 December 2026' },
        rowData: { Name: name, Email: `participant${n}@example.test`, Event: 'Studio Workshop', Date: '10 December 2026' },
        mailStatus: 'pending' as const,
      };
    });
    await db.insert(certificates).values(rows);
  }

  const queued = await enqueueMailBatch({
    user: issuer,
    eventId: event.id,
    certificateIds: certIds,
  });
  const auth = await startBatchOAuthAuthorization({
    user: issuer,
    batchId: queued.batch.id,
    origin: 'http://127.0.0.1:3000',
  });
  const state = new URL(auth.authUrl).searchParams.get('state');
  if (!state) throw new Error('Authorization URL did not include state.');

  const gmail = {
    calls: 0,
    statuses: {} as Record<string, number>,
    thinkMs: [] as number[],
    transferMs: [] as number[],
    bodyBytes: [] as number[],
    hung: 0,
  };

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
            access_token: 'bench-access-token',
            refresh_token: 'bench-refresh-token',
            expires_in: 3600,
            scope: 'https://www.googleapis.com/auth/gmail.send',
            token_type: 'Bearer',
          }));
          return;
        }
        if (url.startsWith('/oauth/userinfo')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ email, email_verified: true }));
          return;
        }
        if (!url.includes('/messages/send')) {
          res.writeHead(404);
          res.end();
          return;
        }

        gmail.calls += 1;
        const call = gmail.calls;
        const think = serverThinkMs();
        const transfer = UPLINK_RTT_MS + (body.length / UPLINK_BYTES_PER_SEC) * 1000;
        gmail.thinkMs.push(think);
        gmail.transferMs.push(transfer);
        gmail.bodyBytes.push(body.length);
        const outcome = call % 400 === 2 ? 'hang'
          : call % 200 === 1 ? '400'
            : call % 67 === 0 ? '500'
              : call % 80 === 3 ? '429'
                : '200';
        gmail.statuses[outcome] = (gmail.statuses[outcome] ?? 0) + 1;
        if (outcome === 'hang') {
          gmail.hung += 1;
          req.on('aborted', () => res.destroy());
          return;
        }
        await sleep(think + transfer);
        if (outcome === '500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 500, message: 'backend error' } }));
          return;
        }
        if (outcome === '400') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 400, message: 'invalid recipient' } }));
          return;
        }
        if (outcome === '429') {
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '2' });
          res.end(JSON.stringify({ error: { code: 429, message: 'rate limit', errors: [{ reason: 'userRateLimitExceeded' }] } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: `msg-${call.toString(16)}` }));
      })().catch((error) => {
        res.writeHead(500);
        res.end(String(error));
      });
    });
  });
  stub.listen(0, '127.0.0.1');
  await once(stub, 'listening');
  const stubPort = (stub.address() as { port: number }).port;
  const simBase = `http://127.0.0.1:${stubPort}`;
  process.env.NODE_ENV = 'test';
  process.env.WORKER_OAUTH_TOKEN_URL = `${simBase}/oauth/token`;
  process.env.WORKER_OAUTH_USERINFO_URL = `${simBase}/oauth/userinfo`;
  await completeBatchOAuthCallback({ user: issuer, state, code: 'bench-code', bindingCookie: auth.bindingCookie });

  const worker = createWorkerDbPool(roleUrl.href);
  const env = loadWorkerEnv({
    ...process.env,
    NODE_ENV: 'test',
    WORKER_DATABASE_URL: roleUrl.href,
    GOOGLE_CLIENT_ID: 'bench-google-client',
    GOOGLE_CLIENT_SECRET: 'bench-google-secret',
    WECERTIFY_WORKER_API_KEY: HANDOFF_KEY,
    WORKER_ID: 'bench-worker',
    WORKER_SEND_CONCURRENCY: String(BENCH_CONCURRENCY),
    WORKER_LEASE_SECONDS: '90',
    WORKER_HEARTBEAT_SECONDS: '20',
    WORKER_POLL_INTERVAL_MS: '250',
    WORKER_GMAIL_API_BASE: simBase,
    WORKER_OAUTH_TOKEN_URL: `${simBase}/oauth/token`,
    WORKER_OAUTH_USERINFO_URL: `${simBase}/oauth/userinfo`,
  });
  const logger = createWorkerLogger(env.resolvedWorkerId);
  let peakRss = process.memoryUsage().rss;
  let peakCgroup = cgroupBytes('/sys/fs/cgroup/memory.current') ?? cgroupBytes('/sys/fs/cgroup/memory/memory.usage_in_bytes') ?? 0;
  const sampler = setInterval(() => {
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
    const current = cgroupBytes('/sys/fs/cgroup/memory.current') ?? cgroupBytes('/sys/fs/cgroup/memory/memory.usage_in_bytes');
    if (current !== null) peakCgroup = Math.max(peakCgroup, current);
  }, 200);
  const progress = setInterval(() => {
    writeSync(1, `${JSON.stringify({
      progress: true,
      gmailCalls: gmail.calls,
      statuses: gmail.statuses,
      rssMb: Math.round(process.memoryUsage().rss / 1048576),
      peakRssMb: Math.round(peakRss / 1048576),
      peakCgroupMb: Math.round(peakCgroup / 1048576),
    })}\n`);
  }, 20_000);

  const started = Date.now();
  let elapsedMs = 0;
  try {
    await processSingleQueuedBatch({
      pool: worker.pool,
      db: worker.db,
      env,
      logger,
      shutdownSignal: new AbortController().signal,
      fetchImpl: ((input: string | URL | Request, init?: RequestInit) => fetch(input, init)) as typeof fetch,
    });
  } finally {
    elapsedMs = Date.now() - started;
    clearInterval(sampler);
    clearInterval(progress);
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
    const current = cgroupBytes('/sys/fs/cgroup/memory.current') ?? cgroupBytes('/sys/fs/cgroup/memory/memory.usage_in_bytes');
    if (current !== null) peakCgroup = Math.max(peakCgroup, current);
  }
  const counts = await owner.query(
    `select status, count(*)::int as n from mail_batch_items where batch_id = $1 group by status`,
    [queued.batch.id]
  );
  const batchRow = await owner.query(
    `select status, status_reason, peak_memory_mb from mail_batches where id = $1`,
    [queued.batch.id]
  );
  const think = [...gmail.thinkMs].sort((a, b) => a - b);
  const bodies = [...gmail.bodyBytes].sort((a, b) => a - b);
  const added = gmail.thinkMs.map((value, index) => value + gmail.transferMs[index]).sort((a, b) => a - b);

  const summary = {
    recipients: RECIPIENTS,
    template: { width: TEMPLATE_W, height: TEMPLATE_H, pngBytes: png.byteLength },
    attachments: 'pdf+png',
    concurrency: BENCH_CONCURRENCY,
    certsPerMinute: Math.round((RECIPIENTS / (elapsedMs / 60_000)) * 10) / 10,
    peakCgroupMb: peakCgroup > 0 ? Math.round(peakCgroup / 1048576) : null,
    cgroupLimitMb: (() => {
      const limit = cgroupBytes('/sys/fs/cgroup/memory.max') ?? cgroupBytes('/sys/fs/cgroup/memory/memory.limit_in_bytes');
      if (limit === null || limit > 1_000_000_000_000) return null;
      return Math.round(limit / 1048576);
    })(),
    quota: { perMinute: 55, perSecond: 8 },
    elapsedSec: Math.round(elapsedMs / 100) / 10,
    perCertSec: Math.round((elapsedMs / RECIPIENTS) / 10) / 100,
    peakRssMb: Math.round(peakRss / 1048576),
    workerRecordedPeakMb: batchRow.rows[0]?.peak_memory_mb ?? null,
    batchStatus: batchRow.rows[0]?.status ?? null,
    batchReason: batchRow.rows[0]?.status_reason ?? null,
    itemCounts: Object.fromEntries(counts.rows.map((row) => [row.status, row.n])),
    gmailCalls: gmail.calls,
    gmailOutcomes: gmail.statuses,
    stubThinkMs: { p50: Math.round(percentile(think, 50)), p95: Math.round(percentile(think, 95)) },
    stubAddedMs: { p50: Math.round(percentile(added, 50)), p95: Math.round(percentile(added, 95)) },
    mimeBytes: { p50: percentile(bodies, 50), p95: percentile(bodies, 95) },
    uplink: { mbps: 64, rttMs: UPLINK_RTT_MS },
  };
  writeSync(1, `${JSON.stringify({ summary })}\n`);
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
