// This preload is used only by e2e-local.mjs. All test traffic stays local.
const { randomUUID } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const originalFetch = globalThis.fetch;
globalThis.fetch = async function (input, init) {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const fontFile = 'https://fonts.gstatic.com/s/wecertifyfixture/v1/fixture.woff2';
  if (url.origin === 'https://fonts.googleapis.com' && url.searchParams.get('family') === 'Fixture Sans:wght@700') {
    return new Response(`@font-face {font-family:'Fixture Sans';font-style:normal;font-weight:700;src:url(${fontFile});}`);
  }
  if (url.href === fontFile) return new Response(await readFile(join(__dirname, '../src/app/fonts/inter-latin.woff2')));
  const identity = { sub: 'local-browser-organizer', email: 'second-organizer@example.test', email_verified: true, name: 'Second Organizer' };
  if (url.origin === 'https://oauth2.googleapis.com' && url.pathname === '/tokeninfo' && url.searchParams.get('access_token') === 'local-browser-signin') {
    return Response.json({ ...identity, aud: process.env.GOOGLE_CLIENT_ID });
  }
  if (url.origin === 'https://www.googleapis.com' && url.pathname === '/oauth2/v3/userinfo' && new Headers(init?.headers).get('authorization') === 'Bearer local-browser-signin') {
    return Response.json(identity);
  }
  if (url.hostname === 'api.example.test' && url.pathname === '/sql') {
    const connection = new URL(new Headers(init?.headers).get('Neon-Connection-String'));
    connection.searchParams.delete('application_name');
    if (connection.href !== process.env.DATABASE_URL || connection.hostname !== 'wecertify-fixture.example.test') {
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
