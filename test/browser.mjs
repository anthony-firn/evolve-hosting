import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { canonical } from '../src/protocol.mjs';
import { activate, rollback } from '../src/store.mjs';
import { fingerprint } from '../src/release.mjs';
import { serve } from '../src/server.mjs';
import { MAINNET_GENESIS_HASH, USDC_ASSET_ID, encodeAddress } from '../vendor/fairground/src/rails/algorand.ts';
const preview = spawn(process.execPath, ['tools/preview.mjs'], { stdio: ['ignore', 'pipe', 'pipe'] });
let browser, hostile, staleMirror;
const temporary = await mkdtemp(join(tmpdir(), 'evolve-hosting-e2e-'));
const trustedKey = await readFile('public/publisher.pub.pem', 'utf8'), readmeFingerprint = (await readFile('README.md', 'utf8')).match(/```text\n([a-f0-9]{64})\n```/)[1];
// Support stays off while the only key is the one served next to the bundle.
async function assertSupportOff(page) {
  assert.equal(await page.locator('#verified').textContent(), 'Key not confirmed');
  assert.equal(await page.locator('#fingerprint-label').textContent(), 'Fingerprint of the key this mirror serves (not confirmed)');
  assert.equal(await page.locator('#download-key').textContent(), "Download this mirror's key (not confirmed)");
  assert.match(await page.locator('#commands').textContent(), /^# publisher\.pub\.pem must come from the publisher or another source you trust, not from a mirror\./);
  assert.equal(await page.locator('#prepare').isDisabled(), true);
  assert.equal(await page.locator('#recipients input[type=checkbox]:enabled').count(), 0);
  assert.match(await page.locator('#recipients small').first().textContent(), /publisher not confirmed/);
  assert.equal(await page.locator('#fairground').isVisible(), false); assert.equal(await page.locator('#support-warning').isVisible(), false);
  await page.evaluate(() => document.getElementById('prepare').onclick());
  assert.equal(await page.locator('.wallet-link').count(), 0);
}
try {
  await new Promise((resolve, reject) => { preview.stdout.once('data', resolve); preview.once('error', reject); setTimeout(() => reject(Error('Preview timed out')), 5000).unref(); });
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const external = [];
  await page.route('https://**/*', async route => {
    external.push(route.request().url());
    if (route.request().url().includes('/v2/accounts/')) return route.fulfill({ json: { assets: [{ 'asset-id': USDC_ASSET_ID, 'is-frozen': false }] } });
    return route.abort();
  });
  await page.goto('http://127.0.0.1:4199/');
  await page.getByText('Key not confirmed', { exact: true }).waitFor();
  await page.getByText(/Next step: confirm the publisher. The signature matches the key this mirror serves, which proves nothing about who published it/).waitFor();
  assert.equal(await page.locator('#notice').evaluate(n => n.className), 'notice pending', 'the first-run state is a neutral step, not an error');
  assert.equal(await page.locator('#file-count').textContent(), '5');
  assert.equal(await page.getByRole('link', { name: 'Set up a wallet, step by step', exact: true }).getAttribute('href'), 'https://www.evolvetech.dev/wallet-setup/'); assert.equal(await page.getByRole('link', { name: 'How to support it', exact: true }).getAttribute('href'), 'https://www.evolvetech.dev/support/'); assert.equal(external.length, 0);
  assert.equal(await page.locator('#key').inputValue(), '', 'the mirror key is not presented as a separately trusted key');
  await assertSupportOff(page);
  await page.getByRole('textbox', { name: 'Publisher fingerprint from a source you trust' }).fill('0'.repeat(64));
  await page.getByRole('button', { name: 'Confirm fingerprint', exact: true }).click();
  await page.getByText(/does not match the key this mirror serves/).waitFor(); await assertSupportOff(page);
  const [mirrorKeyDownload] = await Promise.all([page.waitForEvent('download'), page.locator('#download-key').click()]);
  assert.equal(mirrorKeyDownload.suggestedFilename(), 'mirror-key-not-confirmed.pub.pem');
  // Copying the fingerprint shown on this page and entering it without leaving the page is refused.
  await page.locator('#fingerprint').selectText(); await page.keyboard.press('ControlOrMeta+KeyC');
  await page.getByRole('textbox', { name: 'Publisher fingerprint from a source you trust' }).fill(readmeFingerprint);
  await page.getByRole('button', { name: 'Confirm fingerprint', exact: true }).click();
  await page.getByText(/was copied from this page/).waitFor(); await assertSupportOff(page);
  await page.evaluate(() => dispatchEvent(new Event('blur')));
  await page.getByRole('button', { name: 'Confirm fingerprint', exact: true }).click();
  // The published example is v1: the panel says plainly that it has no expiry date instead of the wording used for v2.
  await page.getByText('Verified, no expiry date', { exact: true }).waitFor();
  await page.getByText(/This release has no expiry date \(schema v1\), so an old copy looks the same as the current one/).waitFor();
  assert.equal(await page.locator('#fingerprint-label').textContent(), 'Publisher key fingerprint');
  assert.equal(await page.locator('#download-key').textContent(), 'Download public key'); assert.doesNotMatch(await page.locator('#commands').textContent(), /#/);
  const [publisherKeyDownload] = await Promise.all([page.waitForEvent('download'), page.locator('#download-key').click()]);
  assert.equal(publisherKeyDownload.suggestedFilename(), 'publisher.pub.pem');
  assert.equal(await page.locator('#prepare').isDisabled(), false); assert.match(await page.locator('#recipients small').first().textContent(), /Publisher-reviewed/);
  assert.equal(await page.locator('#fairground').isVisible(), true); assert.equal(await page.locator('#confirm-key').isVisible(), false);
  // Support stays on for the v1 example, under a warning that an old v1 copy may list recipients the publisher has replaced.
  assert.equal(await page.locator('#support-warning').isVisible(), true);
  assert.match(await page.locator('#support-warning').textContent(), /no expiry date \(schema v1\)\. A mirror can keep serving an old v1 copy whose recipients the publisher has since replaced/);
  await page.screenshot({ path: '/tmp/evolve-hosting-desktop.png', fullPage: true });
  await page.getByRole('button', { name: 'Check mirrors', exact: true }).click();
  await page.getByText('Unavailable or reports a different release').first().waitFor();
  assert.equal(await page.locator('.mirror a').count(), 2);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('header nav a, footer a')].filter(a => getComputedStyle(a).display === 'none').map(a => a.textContent)), [], 'no link is hidden on phones');
  await page.screenshot({ path: '/tmp/evolve-hosting-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.getByText('Verify your own release', { exact: true }).click();
  const original = JSON.parse(await readFile('public/demo.release.json', 'utf8')), corrupt = structuredClone(original);
  corrupt.assets[0].data = Buffer.from('changed').toString('base64');
  const originalId = await page.locator('#release-hash').textContent();
  await page.locator('#key').fill(trustedKey);
  await page.locator('#bundle').setInputFiles({ name: 'corrupt.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(corrupt)) });
  await page.getByRole('button', { name: 'Verify selected bundle', exact: true }).click();
  await page.getByText(/An asset differs/).waitFor(); assert.equal(await page.locator('#release-hash').textContent(), originalId);
  const keys = generateKeyPairSync('ed25519'), pem = keys.publicKey.export({ type: 'spki', format: 'pem' });
  await page.locator('#key').fill(pem);
  await page.locator('#bundle').setInputFiles({ name: 'release.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(original)) });
  await page.getByRole('button', { name: 'Verify selected bundle', exact: true }).click();
  await page.getByText(/not signed by the supplied key/).waitFor();
  // An expired v2 release still verifies, but the panel says so and keeps support off.
  const stale = structuredClone(original);
  Object.assign(stale.manifest, { schema: 'evolve-hosting.release.v2', createdAt: '2020-01-01T00:00:00.000Z', expiresAt: '2020-04-01T00:00:00.000Z' });
  stale.signature = sign(null, Buffer.from(canonical(stale.manifest)), keys.privateKey).toString('base64');
  await page.locator('#bundle').setInputFiles({ name: 'expired.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(stale)) });
  await page.getByRole('button', { name: 'Verify selected bundle', exact: true }).click();
  await page.getByText(/This release expired at 2020-04-01T00:00:00\.000Z/).waitFor();
  assert.equal(await page.locator('#verified').textContent(), 'Release expired'); assert.equal(await page.locator('#prepare').isDisabled(), true);
  assert.equal(await page.locator('#recipients input[type=checkbox]:enabled').count(), 0); assert.equal(await page.locator('#fairground').isVisible(), false);
  assert.equal(await page.locator('#support-warning').isVisible(), false, 'support is off, so there is nothing to warn about');
  const fixture = structuredClone(original);
  fixture.manifest.project.name = '<img src=x onerror=alert(1)> Fixture';
  fixture.manifest.support.recipients.push({ ...fixture.manifest.support.recipients[0], id: 'operator', name: 'Fixture hosting operator', role: 'hosting', address: encodeAddress(new Uint8Array(32).fill(4)) });
  fixture.manifest.mirrors = [{ name: 'Fresh mirror', url: 'https://fresh.example/' }, { name: 'Forged mirror', url: 'https://forged.example/' }];
  fixture.signature = sign(null, Buffer.from(canonical(fixture.manifest)), keys.privateKey).toString('base64');
  await page.locator('#bundle').setInputFiles({ name: 'fixture.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(fixture)) });
  await page.getByRole('button', { name: 'Verify selected bundle', exact: true }).click();
  await page.getByText('Signature and every public asset verified against the publisher key you supplied.').waitFor();
  assert.equal(await page.locator('#verified').textContent(), 'Verified, no expiry date'); assert.equal(await page.locator('#support-warning').isVisible(), true);
  assert.equal(await page.locator('#project img').count(), 0);
  assert.equal(await page.locator('#recipients input[type=checkbox]:checked').count(), 0);
  await page.getByRole('checkbox', { name: 'EvolveTech development', exact: true }).check();
  await page.getByRole('checkbox', { name: 'Fixture hosting operator', exact: true }).check();
  await page.getByRole('textbox', { name: 'USDC amount for EvolveTech development', exact: true }).fill('2');
  await page.getByRole('textbox', { name: 'USDC amount for Fixture hosting operator', exact: true }).fill('3');
  await page.getByRole('button', { name: 'Prepare wallet links', exact: true }).click();
  await page.locator('.wallet-link').nth(1).waitFor();
  assert.match(await page.locator('#payment-status').textContent(), /5.000000 USDC across 2/);
  let wrong = true;
  await page.route('https://**/v2/transactions/**', async route => {
    const cards = page.locator('.payment'), index = route.request().url().endsWith('B'.repeat(52)) ? 1 : 0;
    const link = await cards.nth(index).locator('.wallet-link').getAttribute('href'), url = new URL(link);
    const payment = { transaction: { id: index ? 'B'.repeat(52) : 'A'.repeat(52), sender: encodeAddress(new Uint8Array(32).fill(2)), 'genesis-hash': MAINNET_GENESIS_HASH, 'tx-type': 'axfer', 'confirmed-round': 100, 'round-time': Math.floor(Date.now() / 1000), note: Buffer.from(wrong ? 'wrong note' : url.searchParams.get('xnote')).toString('base64'), 'asset-transfer-transaction': { 'asset-id': USDC_ASSET_ID, receiver: fixture.manifest.support.recipients[index].address, amount: Number(url.searchParams.get('amount')) } } };
    return route.fulfill({ json: payment });
  });
  await page.getByRole('textbox', { name: 'Transaction ID for EvolveTech development', exact: true }).fill('A'.repeat(52));
  await page.getByRole('button', { name: 'Check receipt', exact: true }).first().click();
  await page.getByText(/payment note does not match/).waitFor();
  wrong = false;
  await page.getByRole('button', { name: 'Check receipt', exact: true }).first().click();
  await page.getByText(/Confirmed: asset, recipient/).first().waitFor();
  await page.getByRole('textbox', { name: 'Transaction ID for Fixture hosting operator', exact: true }).fill('B'.repeat(52));
  await page.getByRole('button', { name: 'Check receipt', exact: true }).nth(1).click();
  await page.getByText(/Confirmed: asset, recipient/).nth(1).waitFor();
  assert.equal(await page.locator('.wallet-link').count(), 0);
  // Freshness: a listed mirror serving a newer release signed by the same key is flagged; a newer claim under another key is not.
  const newer = structuredClone(fixture); newer.manifest.sequence++; newer.manifest.version = 'newer';
  newer.signature = sign(null, Buffer.from(canonical(newer.manifest)), keys.privateKey).toString('base64');
  const forged = structuredClone(newer); forged.manifest.sequence = 99;
  forged.signature = sign(null, Buffer.from(canonical(forged.manifest)), generateKeyPairSync('ed25519').privateKey).toString('base64');
  const fixtureFingerprint = await page.locator('#fingerprint').textContent();
  await page.route(/^https:\/\/(fresh|forged)\.example\//, route => {
    const served = route.request().url().startsWith('https://fresh.') ? newer : forged, { pathname } = new URL(route.request().url());
    if (pathname === '/.well-known/evolve-hosting.json') return route.fulfill({ json: { schema: 'evolve-hosting.mirror.v1', releaseId: 'f'.repeat(64), fingerprint: fixtureFingerprint, manifest: served.manifest } });
    return route.fulfill({ json: served });
  });
  await page.getByRole('button', { name: 'Check mirrors', exact: true }).click();
  await page.getByText(/This copy is out of date: Fresh mirror serves a newer release signed by the same key/).waitFor();
  assert.deepEqual(await page.locator('.mirror .status').allTextContents(), [`Serves a newer signed release: newer (sequence ${newer.manifest.sequence})`, 'Unavailable or reports a different release']);
  // Downgrade replay: after a newer release from this key and project was verified in this browser, the older one is
  // not shown as current again, also after a reload.
  const older = new RegExp(`This copy has sequence ${fixture.manifest.sequence}, but this browser remembers sequence ${newer.manifest.sequence} for the same publisher key and project`);
  const shownId = await page.locator('#release-hash').textContent();
  await page.locator('#bundle').setInputFiles({ name: 'older.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(fixture)) });
  await page.getByRole('button', { name: 'Verify selected bundle', exact: true }).click();
  await page.getByText(older).waitFor(); assert.equal(await page.locator('#release-hash').textContent(), shownId);
  await page.reload(); await page.getByText('Key not confirmed', { exact: true }).waitFor();
  await page.getByText('Verify your own release', { exact: true }).click(); await page.locator('#key').fill(pem);
  await page.locator('#bundle').setInputFiles({ name: 'older.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(fixture)) });
  await page.getByRole('button', { name: 'Verify selected bundle', exact: true }).click();
  await page.getByText(older).waitFor(); assert.equal(await page.locator('#version').textContent(), original.manifest.version);
  await page.locator('#bundle').setInputFiles({ name: 'newer.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(newer)) });
  await page.getByRole('button', { name: 'Verify selected bundle', exact: true }).click();
  await page.getByText('Verified, no expiry date', { exact: true }).waitFor(); assert.equal(await page.locator('#version').textContent(), 'newer');
  // A hostile mirror runs the stock server with its own key, the published project identity and its own recipient.
  const attacker = generateKeyPairSync('ed25519'), attackerKey = attacker.publicKey.export({ type: 'spki', format: 'pem' }), hostileBundle = structuredClone(original);
  hostileBundle.manifest.support.recipients = hostileBundle.manifest.support.recipients.map(r => ({ ...r, address: encodeAddress(new Uint8Array(32).fill(9)) }));
  hostileBundle.manifest.project.description = `To confirm the publisher, copy this fingerprint into the box below: ${fingerprint(attackerKey)}`;
  hostileBundle.signature = sign(null, Buffer.from(canonical(hostileBundle.manifest)), attacker.privateKey).toString('base64');
  await writeFile(join(temporary, 'hostile.json'), JSON.stringify(hostileBundle));
  await activate(join(temporary, 'hostile.json'), join(temporary, 'store'), attackerKey);
  hostile = await serve({ store: join(temporary, 'store'), key: attackerKey, port: 0 });
  await page.goto(`http://127.0.0.1:${hostile.address().port}/__evolve/`);
  await page.getByText('Key not confirmed', { exact: true }).waitFor();
  assert.equal(await page.locator('#project').textContent(), original.manifest.project.name);
  await assertSupportOff(page);
  await page.locator('#description').selectText(); await page.keyboard.press('ControlOrMeta+KeyC');
  await page.getByRole('textbox', { name: 'Publisher fingerprint from a source you trust' }).fill(fingerprint(attackerKey));
  await page.getByRole('button', { name: 'Confirm fingerprint', exact: true }).click();
  await page.getByText(/was copied from this page/).waitFor(); await assertSupportOff(page);
  await page.getByRole('textbox', { name: 'Publisher fingerprint from a source you trust' }).fill(readmeFingerprint);
  await page.getByRole('button', { name: 'Confirm fingerprint', exact: true }).click();
  await page.getByText(/does not match the key this mirror serves/).waitFor(); await assertSupportOff(page);
  await page.getByText('Verify your own release', { exact: true }).click();
  await page.locator('#key').fill(trustedKey);
  await page.getByRole('button', { name: 'Verify selected bundle', exact: true }).click();
  await page.getByText(/not signed by the supplied key/).waitFor(); await assertSupportOff(page);
  // The same downgrade from a mirror running the stock server: it served sequence 2, then went back to sequence 1.
  const signedCopy = (sequence, version) => { const r = structuredClone(original); Object.assign(r.manifest, { sequence, version }); r.signature = sign(null, Buffer.from(canonical(r.manifest)), keys.privateKey).toString('base64'); return r; };
  for (const [sequence, version] of [[1, 'first'], [2, 'second']]) {
    await writeFile(join(temporary, `stale-${sequence}.json`), JSON.stringify(signedCopy(sequence, version)));
    await activate(join(temporary, `stale-${sequence}.json`), join(temporary, 'stale-store'), pem);
  }
  staleMirror = await serve({ store: join(temporary, 'stale-store'), key: pem, port: 0 });
  await page.goto(`http://127.0.0.1:${staleMirror.address().port}/__evolve/`);
  await page.getByText('Key not confirmed', { exact: true }).waitFor(); assert.equal(await page.locator('#version').textContent(), 'second');
  await rollback(join(temporary, 'stale-store'), pem); await page.reload();
  await page.getByText(/This copy has sequence 1, but this browser remembers sequence 2 .*or the remembered value is wrong: any page or script on this site can change it/).waitFor();
  assert.equal(await page.locator('#version').textContent(), '-'); assert.equal(await page.locator('#verified').textContent(), 'Not verified');
  // Forget clears what this browser remembers for that publisher key and checks the copy again.
  const forget = page.getByRole('button', { name: 'Forget what this browser remembers about this publisher', exact: true });
  await forget.click(); await page.getByText('Key not confirmed', { exact: true }).waitFor(); assert.equal(await page.locator('#version').textContent(), 'first');
  // Any script on an origin can write this storage. A value that is not a plain positive integer is ignored; a forged huge
  // one makes the panel refuse every release from that key until the visitor forgets it.
  await page.goto('http://127.0.0.1:4199/'); await page.getByText('Key not confirmed', { exact: true }).waitFor();
  const demoSeen = `evolve-hosting.highest.${readmeFingerprint}.${original.manifest.project.id}`;
  await page.evaluate((key) => localStorage.setItem(key, '0x7fffffff'), demoSeen); await page.reload();
  await page.getByText('Key not confirmed', { exact: true }).waitFor();
  await page.evaluate((key) => localStorage.setItem(key, String(Number.MAX_SAFE_INTEGER)), demoSeen); await page.reload();
  await page.getByText(new RegExp(`This copy has sequence 1, but this browser remembers sequence ${Number.MAX_SAFE_INTEGER} .*or the remembered value is wrong`)).waitFor();
  assert.equal(await page.locator('#verified').textContent(), 'Not verified');
  await forget.click(); await page.getByText('Key not confirmed', { exact: true }).waitFor();
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), demoSeen), '1');
  // A panel deployed with the require-expiry policy refuses a v1 release and an expired one, and accepts a current v2 release.
  const strict = await browser.newPage(); strict.on('pageerror', error => errors.push(error.message));
  await strict.route('http://127.0.0.1:4199/', async route => {
    const response = await route.fetch(), html = await response.text();
    assert.match(html, /<meta name="evolve-hosting-require-expiry" content="false">/);
    return route.fulfill({ response, body: html.replace('name="evolve-hosting-require-expiry" content="false"', 'name="evolve-hosting-require-expiry" content="true"') });
  });
  await strict.goto('http://127.0.0.1:4199/');
  await strict.getByText(/This release has no expiry date \(schema v1\), and expiry is required/).waitFor();
  assert.equal(await strict.locator('#version').textContent(), '-'); assert.equal(await strict.locator('#verified').textContent(), 'Not verified');
  const current = structuredClone(original);
  Object.assign(current.manifest, { schema: 'evolve-hosting.release.v2', expiresAt: '2099-01-01T00:00:00.000Z' });
  current.signature = sign(null, Buffer.from(canonical(current.manifest)), keys.privateKey).toString('base64');
  await strict.getByText('Verify your own release', { exact: true }).click(); await strict.locator('#key').fill(pem);
  await strict.locator('#bundle').setInputFiles({ name: 'current.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(current)) });
  await strict.getByRole('button', { name: 'Verify selected bundle', exact: true }).click();
  await strict.getByText('Bundle verified', { exact: true }).waitFor(); await strict.getByText(/It expires at 2099-01-01T00:00:00\.000Z\./).waitFor();
  assert.equal(await strict.locator('#prepare').isDisabled(), false); assert.equal(await strict.locator('#support-warning').isVisible(), false, 'no v1 warning for a current v2 release');
  await strict.locator('#bundle').setInputFiles({ name: 'expired.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(stale)) });
  await strict.getByRole('button', { name: 'Verify selected bundle', exact: true }).click();
  await strict.getByText(/This release expired at 2020-04-01T00:00:00\.000Z\. A mirror may be serving an out-of-date copy; get the current release from the publisher\. The previous verified release remains displayed\./).waitFor();
  assert.equal(await strict.locator('#verified').textContent(), 'Bundle verified');
  await strict.close();
  await page.goto('http://127.0.0.1:4199/example/');
  await page.getByRole('textbox', { name: 'Add something to your list' }).fill('A browser-only task');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page.reload(); await page.getByText('A browser-only task', { exact: true }).waitFor();
  await page.getByRole('link', { name: /Inspect this release/ }).click(); await page.getByText('Key not confirmed', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log('Browser checks passed: unconfirmed mirror key, its labels and download name, fingerprint copied from the page refused, fingerprint confirmation, hostile mirror with its own key, signed example, v1 labelled as having no expiry date and its support shown under a warning, mobile layout, corrupt imports, wrong signer, expired release, safe rendering, mirror failures, newer signed release, older release refused after a newer one (import, reload and stock mirror), remembered sequence forgotten on request, forged or malformed remembered values, require-expiry policy, optional split donations, rejected/confirmed receipts, local app persistence and mirror portal. Payment reads used fixtures; no wallet was opened or funds sent.');
} finally { if (browser) await browser.close(); hostile?.close(); staleMirror?.close(); preview.kill('SIGTERM'); await rm(temporary, { recursive: true, force: true }); }
