import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { chromium, firefox, webkit } from 'playwright';

const base = `http://127.0.0.1:${Number(process.argv[2])}`;
assert.equal(new URL(process.env.DATABASE_URL).hostname, 'wecertify-fixture.example.test');
const engine = { chromium, firefox, webkit }[process.argv[3]];
assert(engine, 'Choose chromium, firefox or webkit.');
const browser = await engine.launch();
async function isolatedContext() {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.route(/^https?:/, route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  return context;
}

try {
  const context = await isolatedContext();
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  await page.goto(`${base}/login`);
  await page.getByLabel('Email', { exact: true }).fill(process.env.ADMIN_EMAIL);
  await page.getByLabel('Password', { exact: true }).fill(process.env.AUTH_PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('switch', { name: /Certificate issuance/ }).click();
  await page.locator('[role="switch"][aria-checked="true"]').waitFor();
  await page.goto(`${base}/editor`);
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 800; canvas.height = 600;
    const ctx = canvas.getContext('2d'); ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 800, 600);
    return canvas.toDataURL().split(',')[1];
  });
  await page.locator('input[type=file][accept^="image/png"]').first().setInputFiles({ name: 'sample.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await page.getByRole('button', { name: 'Draft a CSV manually' }).click();
  await page.keyboard.press('Shift+Tab');
  assert(await page.getByRole('dialog').evaluate(node => node.contains(document.activeElement)));
  await page.getByLabel('Column 1 header').fill('Reference');
  await page.getByLabel('Row 1 Reference').fill('Private reference');
  await page.getByLabel('Row 1 Email').fill('sample@example.test');
  await page.getByRole('button', { name: 'Add column' }).click();
  await page.getByLabel('Column 3 header').fill('Attendee');
  await page.getByLabel('Row 1 Attendee').fill('Sample Recipient');
  await page.getByRole('button', { name: /Use this roster/ }).click();
  await page.getByRole('button', { name: /Add QR Code/ }).click();
  await page.getByRole('button', { name: 'Place QR in center' }).click();
  const review = page.getByRole('button', { name: 'Review batch', exact: true });
  assert(await review.isDisabled());
  await page.getByLabel('Public recipient name').selectOption('Attendee');
  await review.click();
  const registered = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/certificates/register'));
  await page.getByRole('button', { name: 'Issue 1 certificate', exact: true }).click();
  const result = await registered;
  assert.equal(result.status(), 200);
  const { ids: [id], eventId } = await result.json();
  if (engine === chromium) {
    await page.evaluate(() => {
      window.showSaveFilePicker = async () => ({ createWritable: async () => new WritableStream({
        write() { window.fixtureDiskFailure = true; throw new Error('Fixture disk write failed'); },
      }) });
    });
  } else await page.evaluate(() => { delete window.showSaveFilePicker; });
  await page.getByRole('switch', { name: 'PDF', exact: true }).click();
  const [archive] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: /Generate 1 Certificates \(ZIP\)/ }).click()]);
  const zip = await readFile(await archive.path());
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  const central = zip.indexOf(Buffer.from([0x50,0x4b,0x01,0x02]));
  assert(central >= 0);
  assert.match(zip.subarray(central + 46, central + 46 + zip.readUInt16LE(central + 28)).toString(), /^pdf\/.+\.pdf$/);
  assert(zip.includes(Buffer.from('%PDF-')));
  if (engine === chromium) assert(await page.evaluate(() => window.fixtureDiskFailure));
  await page.getByText('All certificates generated!', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'View issued event' }).click();
  await page.getByText('Sample Recipient', { exact: true }).first().waitFor();
  await page.getByRole('button', { name: /Email delivery/ }).first().click();
  await page.getByRole('button', { name: /Send remaining emails \(1\)/ }).waitFor();

  const viewer = await (await isolatedContext()).newPage();
  await viewer.goto(`${base}/verify/${id}`);
  await viewer.getByText('Sample Recipient', { exact: true }).first().waitFor();
  const publicText = await viewer.locator('body').innerText();
  assert(!publicText.includes('Private reference') && !publicText.includes('sample@example.test'));
  await viewer.getByRole('button', { name: /Download certificate/i }).click();
  const [download] = await Promise.all([viewer.waitForEvent('download'), viewer.getByText('Download as PDF', { exact: true }).click()]);
  assert.equal((await readFile(await download.path())).subarray(0,5).toString(), '%PDF-');

  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Hide public details' }).click();
  await page.getByRole('button', { name: 'Show public details' }).waitFor();
  await viewer.reload();
  await viewer.getByText('Name withheld by issuer', { exact: true }).first().waitFor();
  assert(await viewer.getByRole('button', { name: /Download certificate/i }).isHidden());

  const named = await context.request.post(`${base}/api/certificates/register`, {
    headers: { 'X-Certify-Request': '1' },
    data: { eventId: randomUUID(), eventName: 'Font fixture', certificates: [{ recipientName: 'Élodie', rowData: { Name: 'Élodie' } }],
      design: { imageData: `data:image/png;base64,${png}`, width: 800, height: 600, layoutConfig: {
        boxes: [{ field: 'Name', x: 50, y: 100, w: 450, h: 80, fontFamily: 'Fixture Sans', fontWeight: 700 }],
        qrZones: [{ x: 550, y: 350, size: 180 }],
      } } },
  });
  assert.equal(named.status(), 200);
  const namedId = (await named.json()).ids[0];
  const fontUrl = 'https://fonts.gstatic.com/s/wecertifyfixture/v1/fixture.woff2';
  await viewer.route(fontUrl, route => route.fulfill({ body: 'different font', headers: { 'Access-Control-Allow-Origin': '*' } }));
  await viewer.goto(`${base}/verify/${namedId}`);
  await viewer.getByText('Élodie', { exact: true }).first().waitFor();
  await viewer.getByRole('alert').filter({ hasText: 'Could not load the saved certificate font' }).waitFor();
  assert(await viewer.getByRole('button', { name: /Download certificate/i }).isHidden());
  const fontBytes = await readFile(new URL('../src/app/fonts/inter-latin.woff2', import.meta.url));
  await viewer.route(fontUrl, route => route.fulfill({ body: fontBytes, headers: { 'Access-Control-Allow-Origin': '*' } }));
  await viewer.reload();
  await viewer.getByRole('button', { name: /Download certificate/i }).click();
  const [namedPdf] = await Promise.all([viewer.waitForEvent('download'), viewer.getByText('Download as PDF', { exact: true }).click()]);
  assert.equal((await readFile(await namedPdf.path())).subarray(0, 5).toString(), '%PDF-');

  await page.setViewportSize({ width:390, height:844 });
  await page.goto(`${base}/editor`);
  await page.getByRole('button', { name:'Proceed Anyway' }).click();
  assert.equal(await page.getByRole('link', { name:/previous issuance attempt/ }).getAttribute('href'), `/dashboard?eventId=${eventId}`);
  await page.getByRole('button', { name:'Show canvas' }).click();
  assert(await page.locator('aside').isHidden());
  const headers = { 'X-Certify-Request': '1' };
  const email = 'second-organizer@example.test';
  assert((await context.request.post(`${base}/api/admin/access`, { headers, data: { email } })).ok());
  assert((await context.request.put(`${base}/api/admin/access`, { headers, data: { email, canIssueCertificates: true } })).ok());
  assert((await context.request.post(`${base}/api/auth/google`, { headers, data: { accessToken: 'local-browser-signin' } })).ok());
  const refreshed = page.waitForResponse(response => response.url().endsWith('/api/workspace-draft') && response.request().method() === 'GET');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  assert.equal((await (await refreshed).json()).draft, null);
  assert.equal(await page.getByRole('link', { name: /previous issuance attempt/ }).count(), 0);
  console.log(`${process.argv[3]}: verified QR-only issuance, ZIP membership, PDF download, pinned/missing fonts, name withholding, mobile recovery and account switching.`);
} finally { await browser.close(); }
