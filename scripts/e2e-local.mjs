// Runs the production build against a fresh, in-memory Postgres database.
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const pg = await PGlite.create();
const oidTypes = [16, 17, 20, 21, 23, 25, 26, 114, 700, 701, 1000, 1007, 1009, 1015, 1016, 1043,
  1082, 1083, 1114, 1184, 1186, 1231, 1700, 2950, 2951, 3802, 3807];
const options = { rowMode: 'array', parsers: Object.fromEntries(oidTypes.map((oid) => [oid, (value) => value])) };
async function execute(connection, { query, params }) {
  const { rows, fields, affectedRows } = await connection.query(query, params, options);
  return { rows, fields, rowCount: rows.length || affectedRows || 0, rowAsArray: true };
}

const sqlServer = createServer(async (request, response) => {
  response.setHeader('Content-Type', 'application/json');
  try {
    const input = await new Response(request).json();
    const result = input.queries ? { results: await pg.transaction(async (tx) => {
      const results = [];
      for (const query of input.queries) results.push(await execute(tx, query));
      return results;
    }) } : await execute(pg, input);
    response.end(JSON.stringify(result));
  } catch (error) {
    response.statusCode = 400;
    response.end(JSON.stringify({ message: error.message, code: error.code }));
  }
});

let app;
try {
  await migrate(drizzle(pg), { migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)) });
  sqlServer.listen(0, '127.0.0.1');
  await once(sqlServer, 'listening');

  const portProbe = createServer();
  portProbe.listen(0, '127.0.0.1');
  await once(portProbe, 'listening');
  const { port } = portProbe.address();
  await new Promise((resolve, reject) => portProbe.close((error) => error ? reject(error) : resolve()));

  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
    LANG: process.env.LANG,
    PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
    AUTH_PASSWORD: randomBytes(24).toString('hex'),
    NODE_ENV: 'production',
    __NEXT_PROCESSED_ENV: 'true',
    NEXT_TELEMETRY_DISABLED: '1',
    NEXT_PUBLIC_APP_URL: `http://127.0.0.1:${port}`,
    DATABASE_URL: 'postgresql://fixture:fixture@wecertify-fixture.example.test/wecertify',
    JWT_SECRET: randomBytes(32).toString('hex'),
    GMAIL_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    GOOGLE_CLIENT_ID: 'fixture.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'local-test-only',
    ADMIN_EMAIL: 'smoke-root-local@example.test',
    CERTIFY_SMOKE_ADMIN_EMAIL: 'smoke-root-local@example.test',
    WECERTIFY_FIXTURE_SQL_URL: `http://127.0.0.1:${sqlServer.address().port}/sql`,
  };
  const run = (args) => spawn(process.execPath, ['--require', './scripts/e2e-fixture-fetch.cjs', ...args], {
    cwd: root, env, stdio: 'inherit',
  });
  if (process.argv.includes('--restore')) {
    const { verifyRestore } = await import('./e2e-restore.mjs');
    await verifyRestore(pg, root);
  } else {
  app = run(['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)]);
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 100 && !ready; attempt++) {
    if (app.exitCode !== null) break;
    ready = await fetch(base + '/api/health', { signal: AbortSignal.timeout(1_000) }).then((r) => r.ok, () => false);
    if (!ready) await delay(100);
  }
  if (!ready) throw new Error('The test production server did not become ready. Run npm run build first.');
  const smoke = process.argv.includes('--browser')
    ? run(['scripts/e2e-browser.mjs', String(port), process.argv[3] || 'chromium'])
    : run(['scripts/e2e-smoke.mjs', String(port)]);
  const [code] = await once(smoke, 'exit');
  process.exitCode = code ?? 1;
  }
} finally {
  if (app && app.exitCode === null && app.signalCode === null) {
    app.kill();
    await once(app, 'exit');
  }
  if (sqlServer.listening) await new Promise((resolve) => sqlServer.close(resolve));
  await pg.close();
}
