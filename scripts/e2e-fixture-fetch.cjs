// This preload is used only by e2e-local.mjs. All test traffic stays local.
const { randomUUID } = require('node:crypto');
const originalFetch = globalThis.fetch;
globalThis.fetch = async function (input, init) {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === 'api.example.test' && url.pathname === '/sql') {
    const connection = new Headers(init?.headers).get('Neon-Connection-String');
    if (connection !== process.env.DATABASE_URL || !connection?.includes('@wecertify-fixture.example.test/')) {
      throw new Error('Unexpected database connection in smoke fixture');
    }
    return originalFetch(process.env.WECERTIFY_FIXTURE_SQL_URL, init);
  }
  if (url.hostname === 'gmail.googleapis.com') {
    const headers = new Headers(init?.headers);
    if (headers.get('authorization') !== 'Bearer local-e2e-access-token') {
      throw new Error('Unexpected Gmail credential in smoke fixture');
    }
    const mime = Buffer.from(init.body).toString();
    if (mime.includes('Subject: E2E lost Gmail response')) {
      throw new TypeError('Simulated connection reset after submission', { cause: { code: 'ECONNRESET' } });
    }
    if (mime.includes('Subject: E2E project quota')) {
      return Response.json({ error: { errors: [{ reason: 'dailyLimitExceeded' }] } }, { status: 403 });
    }
    return Response.json({ id: randomUUID() });
  }
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return originalFetch(input, init);
  throw new Error(`External request blocked during smoke test: ${url.hostname}`);
};
