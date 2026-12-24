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
  await page.setViewportSize({ width: 390, height: 844 });
  for (const path of ['/', '/privacy', '/terms', '/mail-batches/callback?status=error']) {
    await page.goto(base + path);
    await page.getByRole('heading', { level: 1 }).first().waitFor();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), path);
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${base}/login`);
  await page.getByLabel('Email', { exact: true }).fill(process.env.ADMIN_EMAIL);
  await page.getByLabel('Password', { exact: true }).fill(process.env.AUTH_PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('switch', { name: /Certificate issuance/ }).click();
  await page.locator('[role="switch"][aria-checked="true"]').waitFor();
  await page.getByRole('button', { name: /Edit sending limits for/ }).first().click();
  await page.getByRole('dialog', { name: 'Edit sending limits' }).getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Overview', exact: true }).click();
  await page.getByRole('button', { name: 'Access management', exact: true }).click();
  await page.route('**/api/track-origin?*', route => route.fulfill({ json: { origin: base, token: 'fixture' } }));
  await page.routeWebSocket('**/track/**', socket => {
    socket.send(JSON.stringify({ status: 'completed', totalItems: 1, counts: { accepted: 1 } }));
  });
  await page.goto(`${base}/track/${randomUUID()}`);
  await page.getByText('1 / 1 accepted by Gmail').waitFor();
  let queues = [];
  await page.route('**/api/mail-batches/queue', route => {
    assert.equal(route.request().method(), 'GET');
    return route.fulfill({ json: { queues } });
  });
  await page.goto(`${base}/dashboard`);
  const account = page.getByRole('button', { name: /Account menu for/ });
  const profileMenu = page.locator('[role="menu"]');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await account.click();
  await profileMenu.waitFor();
  assert(await profileMenu.evaluate(node => parseFloat(getComputedStyle(node).borderRadius) >= 16));
  await profileMenu.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished)));
  await profileMenu.evaluate(node => {
    node.addEventListener('transitionrun', event => {
      if (node.inert && event.propertyName === 'opacity') window.fixtureMenuExit = true;
    });
  });
  await page.keyboard.press('Escape');
  await profileMenu.waitFor({ state: 'detached' });
  assert(await page.evaluate(() => window.fixtureMenuExit));
  await account.click();
  await page.keyboard.press('Escape');
  await account.click();
  await page.getByRole('menuitem', { name: 'Edit profile' }).click();
  const profile = page.getByRole('dialog', { name: 'Profile' });
  await profile.waitFor();
  assert(await profile.evaluate(node => parseFloat(getComputedStyle(node).borderRadius) >= 20));
  await page.keyboard.press('Escape');
  await page.locator('#profile-title').waitFor({ state: 'detached' });
  assert(await account.evaluate(node => node === document.activeElement));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await account.click();
  assert.equal(await profileMenu.evaluate(node => node.getAnimations().length), 0);
  await page.keyboard.press('Escape');
  await profileMenu.waitFor({ state: 'detached' });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const filter = page.getByRole('textbox', { name: 'Filter registered events' });
  const border = await filter.evaluate(node => getComputedStyle(node).borderColor);
  await filter.click();
  await filter.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished)));
  const focused = await filter.evaluate(node => {
    const style = getComputedStyle(node);
    return { outline: style.outlineStyle, shadow: style.boxShadow, border: style.borderColor };
  });
  assert.equal(focused.outline, 'none');
  assert.equal(focused.shadow, 'none');
  assert.notEqual(focused.border, border);
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  assert(await filter.evaluate(node => node === document.activeElement && getComputedStyle(node).outlineStyle === 'none'));
  const mailQueues = page.getByRole('button', { name: /Mail queues/i });
  const emptyQueues = page.getByText('No active mail queues.', { exact: true });
  await mailQueues.waitFor();
  assert.doesNotMatch(await mailQueues.innerText(), /\d/);
  assert(await emptyQueues.isHidden());
  await mailQueues.click();
  await emptyQueues.waitFor();
  await page.keyboard.press('Escape');
  await emptyQueues.waitFor({ state: 'hidden' });
  queues = [
    { id: randomUUID(), eventId: randomUUID(), eventName: 'Running queue fixture', status: 'running', statusReason: null, totalItems: 10 },
    { id: randomUUID(), eventId: randomUUID(), eventName: 'Paused queue fixture', status: 'paused_auth', statusReason: null, totalItems: 5 },
  ];
  await page.reload();
  await mailQueues.filter({ hasText: /^2$/ }).waitFor();
  await mailQueues.click();
  await page.getByText('Running queue fixture', { exact: true }).waitFor();
  await page.getByText('Paused queue fixture', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Authorize Gmail again' }).waitFor();
  const checkQueueWidth = async () => {
    const bounds = await page.getByRole('region', { name: 'Mail queues' }).boundingBox();
    assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390);
  };
  await page.setViewportSize({ width: 390, height: 844 });
  await checkQueueWidth();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('main').click({ position: { x: 5, y: 5 } });
  await page.getByText('Running queue fixture', { exact: true }).waitFor({ state: 'hidden' });
  const addCertificates = page.getByRole('button', { name: 'Add New Certificates' });
  await addCertificates.waitFor();
  assert.equal(await page.getByRole('button', { name: 'Canvas Studio' }).count(), 0);
  await addCertificates.click();
  await page.waitForURL(`${base}/editor`);
  await mailQueues.filter({ hasText: /^2$/ }).waitFor();
  await page.getByText('Running queue fixture', { exact: true }).waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Proceed Anyway' }).click();
  await mailQueues.click();
  await checkQueueWidth();
  await page.getByRole('button', { name: 'Authorize Gmail again' }).waitFor();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.keyboard.press('Escape');
  await page.getByText('Running queue fixture', { exact: true }).waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.unroute('**/api/mail-batches/queue');
  await page.getByRole('button', { name: 'Browse starter templates' }).click();
  const gallery = page.getByRole('dialog', { name: 'Starter template gallery' });
  const designs = gallery.locator('[data-design] canvas');
  assert.equal(await designs.count(), 10);
  for (const preview of await designs.all()) {
    await preview.scrollIntoViewIfNeeded();
    await page.waitForFunction(canvas => canvas.getContext('2d').getImageData(1, 1, 1, 1).data[3] > 0, await preview.elementHandle());
  }
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await designs.evaluateAll(nodes => nodes.every(node => node.getBoundingClientRect().right <= 390)));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: 'Close gallery' }).click();
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 800; canvas.height = 600;
    const ctx = canvas.getContext('2d'); ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 800, 600);
    return canvas.toDataURL().split(',')[1];
  });
  await page.locator('input[type=file][accept^="image/png"]').first().setInputFiles({ name: 'sample.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await page.getByRole('button', { name: 'Draft a CSV manually' }).click();
  await page.keyboard.press('Shift+Tab');
  assert(await page.getByRole('dialog', { name: 'Draft CSV' }).evaluate(node => node.contains(document.activeElement)));
  await page.getByLabel('Column 1 header').fill('Reference');
  await page.getByLabel('Row 1 Reference').fill('Private reference');
  await page.getByLabel('Row 1 Email').fill('sample@example.test');
  await page.getByRole('button', { name: 'Add column' }).click();
  await page.getByLabel('Column 3 header').fill('Attendee');
  await page.getByLabel('Row 1 Attendee').fill('Sample Recipient');
  await page.getByRole('button', { name: /Use this roster/ }).click();
  await page.getByRole('button', { name: /Add QR Code/ }).click();
  await page.getByRole('button', { name: 'Place QR in center' }).click();
  await page.locator('input[accept="image/png,image/jpeg,image/svg+xml"]').setInputFiles({
    name: 'invalid.txt', mimeType: 'text/plain', buffer: Buffer.from('invalid logo'),
  });
  await page.getByRole('alert').filter({ hasText: 'Logo must be' }).waitFor();
  const review = page.getByRole('button', { name: 'Review batch', exact: true });
  assert(await review.isDisabled());
  await page.getByLabel('Public recipient name').selectOption('Attendee');
  await review.click();
  const registered = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/certificates/register'));
  await page.getByRole('button', { name: 'Issue 1 certificate', exact: true }).click();
  const result = await registered;
  assert.equal(result.status(), 200);
  const { ids: [id], eventId } = await result.json();
  const unavailableGmail = route => {
    assert.equal(route.request().method(), 'GET');
    return route.fulfill({ json: { configured: false, account: null } });
  };
  await page.route('**/api/auth/google/tokens', unavailableGmail);
  const emailMode = page.getByRole('button', { name: 'Send via Email' });
  const authorize = page.getByRole('button', { name: 'Authorize Gmail sending' });
  const send = page.getByRole('button', { name: 'Send to 1 Recipients' });
  await emailMode.click();
  await page.getByRole('button', { name: 'HTML', exact: true }).click();
  await page.getByRole('button', { name: 'Plain Text', exact: true }).click();
  await page.getByText('Gmail sending is not configured. Contact your administrator.', { exact: true }).waitFor();
  assert.equal(await authorize.count(), 0);
  assert(await send.isDisabled());
  await page.getByTitle('Back to Editor').click();
  await page.unroute('**/api/auth/google/tokens', unavailableGmail);

  await page.route('https://accounts.google.com/gsi/client', route => route.fulfill({
    contentType: 'application/javascript',
    body: 'window.google = { accounts: { oauth2: { initCodeClient: ({callback}) => ({requestCode: () => callback({code: "fixture"})}) } } };',
  }));
  let attempts = 0;
  await page.route('**/api/auth/google/tokens', route => {
    if (route.request().method() === 'GET') return route.continue();
    assert.deepEqual(route.request().postDataJSON(), { code: 'fixture' });
    if (++attempts === 1) return route.fulfill({ status: 403, json: { detail: 'Allow Gmail sending when Google asks for permission.' } });
    return route.fulfill({ json: { email: process.env.ADMIN_EMAIL } });
  });
  await page.route('**/api/auth/google/tokens', route => route.fulfill({ status: 503 }), { times: 1 });
  await emailMode.click();
  await page.getByText(/Could not check your Gmail connection/).waitFor();
  assert.equal(await authorize.count(), 0);
  assert(await send.isDisabled());
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await authorize.click();
  await page.getByText('Allow Gmail sending when Google asks for permission.', { exact: true }).waitFor();
  assert(await send.isDisabled());
  await authorize.click();
  await page.getByText('Gmail authorized', { exact: true }).waitFor();
  assert(await send.isEnabled());
  await page.getByTitle('Back to Editor').click();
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
  await page.route('**/api/auth/google/tokens', unavailableGmail);
  await page.getByRole('button', { name: /Email delivery/ }).first().click();
  await page.getByText('Gmail sending is not configured. Contact your administrator.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Authorize Gmail sending', exact: true }).count(), 0);
  assert(await page.getByRole('button', { name: /Send remaining emails \(1\)/ }).isDisabled());

  const viewer = await (await isolatedContext()).newPage();
  await viewer.goto(`${base}/verify/${id}`);
  await viewer.getByText('Sample Recipient', { exact: true }).first().waitFor();
  const publicText = await viewer.locator('body').innerText();
  assert(!publicText.includes('Private reference') && !publicText.includes('sample@example.test'));
  await viewer.getByRole('button', { name: /Download certificate/i }).click();
  const [download] = await Promise.all([viewer.waitForEvent('download'), viewer.getByText('Download as PDF', { exact: true }).click()]);
  assert.equal((await readFile(await download.path())).subarray(0,5).toString(), '%PDF-');

  let submissions = 0;
  await page.route('**/api/send-email-v2', route => { submissions++; return route.abort(); });
  await page.getByRole('button', { name: 'Email certificate to Sample Recipient' }).click();
  const sendDialog = page.getByRole('dialog', { name: 'Send certificate?' });
  await sendDialog.waitFor();
  assert(await sendDialog.getByRole('button', { name: 'Cancel' }).evaluate(node => node === document.activeElement));
  await page.keyboard.press('Escape');
  await sendDialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Revoke', exact: true }).click();
  await page.getByRole('dialog', { name: 'Revoke certificate?' }).getByRole('button', { name: 'Cancel' }).click();
  assert.equal(submissions, 0);
  await page.getByRole('button', { name: 'Hide public details' }).click();
  await page.getByRole('dialog', { name: 'Hide public details?' }).getByRole('button', { name: 'Hide public details' }).click();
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
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${base}/editor`);
  await page.getByRole('button', { name: 'Browse starter templates' }).click();
  await gallery.getByRole('button', { name: 'Use Cloud Nine' }).click();
  await gallery.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Draft a CSV manually' }).click();
  await page.getByLabel('Row 1 Name').fill('Sample Recipient');
  await page.getByRole('button', { name: /Use this roster/ }).click();
  await page.getByPlaceholder('e.g. Annual Tech Symposium 2026').fill('Robotics Invitational');
  await review.click();
  const starterIssued = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/certificates/register'));
  await page.getByRole('button', { name: 'Issue 1 certificate', exact: true }).click();
  const issued = await starterIssued;
  assert.equal(issued.status(), 200);
  const locked = issued.request().postDataJSON().design.layoutConfig;
  assert.equal(locked.boxes.find(box => box.id === 'starter-event').staticText, 'Robotics Invitational');
  assert.equal(locked.boxes.find(box => box.id === 'starter-name').field, 'Name');
  assert(!JSON.stringify(locked.boxes).includes('Amara Chen'));
  assert(!JSON.stringify(locked.boxes).includes('Space Camp'));
  assert.equal(locked.qrZones.length, 1);
  console.log(`${process.argv[3]}: verified 10 starter previews, one-click starter issuance, mobile public pages, queue tracking, dialogs, QR-only issuance, Gmail setup and simulated consent, ZIP membership, PDF download, pinned/missing fonts, name withholding, mobile recovery and account switching.`);
} finally { await browser.close(); }
