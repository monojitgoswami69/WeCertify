import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

const fixture = new URL(process.env.WORKER_TEST_DATABASE_URL ?? 'http://unset');
if (!['localhost', '127.0.0.1', '[::1]'].includes(fixture.hostname) || fixture.pathname !== '/wecertify_worker_test') {
  throw new Error('Set WORKER_TEST_DATABASE_URL to a disposable loopback database named wecertify_worker_test.');
}
const pool = new pg.Pool({ connectionString: fixture.href });
const role = `wecertify_test_${randomBytes(6).toString('hex')}`;
const password = randomBytes(24).toString('hex');

async function execute(client, { query, params }) {
  const { rows, fields, rowCount } = await client.query({
    text: query, values: params, rowMode: 'array', types: { getTypeParser: () => value => value },
  });
  return { rows, fields, rowCount, rowAsArray: true };
}

const server = createServer(async (request, response) => {
  response.setHeader('Content-Type', 'application/json');
  const client = await pool.connect();
  try {
    const input = await new Response(request).json();
    if (input.queries) {
      await client.query('BEGIN');
      const results = [];
      for (const query of input.queries) results.push(await execute(client, query));
      await client.query('COMMIT');
      response.end(JSON.stringify({ results }));
    } else {
      response.end(JSON.stringify(await execute(client, input)));
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    response.statusCode = 400;
    response.end(JSON.stringify({ message: error.message, code: error.code }));
  } finally {
    client.release();
  }
});

let roleCreated = false;
try {
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL('../../drizzle/', import.meta.url)) });
  await pool.query(await readFile(new URL('../sql/create-worker-role.sql', import.meta.url), 'utf8'));
  await pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}' IN ROLE certify_worker`);
  roleCreated = true;
  const workerUrl = new URL(fixture);
  workerUrl.username = role;
  workerUrl.password = password;

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const test = spawn(process.execPath, ['node_modules/vitest/vitest.mjs', 'run'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    stdio: 'inherit',
    env: {
      PATH: process.env.PATH,
      WORKER_TEST_DATABASE_URL: fixture.href,
      WORKER_TEST_DATABASE_HTTP_URL: `http://127.0.0.1:${server.address().port}/sql`,
      WORKER_TEST_ROLE_DATABASE_URL: workerUrl.href,
    },
  });
  const [code] = await once(test, 'exit');
  process.exitCode = code ?? 1;
} finally {
  if (server.listening) await new Promise(resolve => server.close(resolve));
  if (roleCreated) await pool.query(`DROP ROLE ${role}`);
  await pool.end();
}
