import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { fixture } from './helpers.mjs';
import { activate, rollback, loadActive, stateAt } from '../src/store.mjs';
import { serve } from '../src/server.mjs';

test('failed activation leaves active state and the served app intact', async t => {
  const f = await fixture(t); await activate(f.bundle, f.store, f.key);
  const before = await stateAt(f.store), value = structuredClone(f.release.envelope);
  value.assets[0].data = Buffer.from('corrupted').toString('base64');
  const bad = join(f.root, 'bad.json'); await writeFile(bad, JSON.stringify(value));
  await assert.rejects(activate(bad, f.store, f.key)); assert.deepEqual(await stateAt(f.store), before);
  assert.equal((await loadActive(f.store, f.key)).files.get('index.html').toString(), '<h1>First release</h1>');
});

test('higher-sequence updates hot-load; explicit rollback retains a downgrade barrier', async t => {
  const f = await fixture(t); await activate(f.bundle, f.store, f.key);
  const server = await serve({ store: f.store, key: f.key, port: 0 }); t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.equal(await (await fetch(origin)).text(), '<h1>First release</h1>');
  const next = await f.next(); await activate(next, f.store, f.key);
  assert.equal(await (await fetch(origin)).text(), '<h1>Second release</h1>');
  await rollback(f.store, f.key);
  assert.equal(await (await fetch(origin)).text(), '<h1>First release</h1>');
  assert.equal((await stateAt(f.store)).highWater, 2);
  await assert.rejects(activate(next, f.store, f.key), { code: 'E_DOWNGRADE' });
  const third = await f.next(3); await activate(third, f.store, f.key);
  assert.equal((await loadActive(f.store, f.key)).manifest.sequence, 3);
});

test('stores pin project and trust key; concurrent writers cannot silently replace state', async t => {
  const f = await fixture(t); await activate(f.bundle, f.store, f.key);
  const next = await f.next();
  const results = await Promise.allSettled([activate(next, f.store, f.key), activate(next, f.store, f.key)]);
  assert.ok(results.some(r => r.status === 'fulfilled'));
  for (const result of results) if (result.status === 'rejected') assert.equal(result.reason.code, 'E_BUSY');
  const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
  await assert.rejects(loadActive(f.store, other), { code: 'E_TRUST' });
  f.config.project.id = 'other-project'; const third = await f.next(3);
  await assert.rejects(activate(third, f.store, f.key), { code: 'E_PROJECT' });
});

test('mirror serves verified memory, exposes no state files, rejects writes and fails closed on invalid activation state', async t => {
  const f = await fixture(t); await activate(f.bundle, f.store, f.key);
  const server = await serve({ store: f.store, key: f.key, port: 0 }); t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const path of ['/active.json', '/publisher.key.pem', '/.env', '/__evolve/../../state/active.json', '/%2fetc%2fpasswd']) assert.equal((await fetch(origin + path)).status, 404);
  assert.equal((await fetch(origin, { method: 'POST', body: 'untrusted' })).status, 405);
  const response = await fetch(origin), csp = response.headers.get('Content-Security-Policy');
  assert.match(csp, /object-src 'none'/); assert.match(csp, /require-trusted-types-for 'script'/); assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  const metadata = await (await fetch(origin + '/.well-known/evolve-hosting.json')).json(); assert.equal(metadata.releaseId, f.release.id);
  const state = await stateAt(f.store); state.fingerprint = 'wrong'; await writeFile(join(f.store, 'active.json'), JSON.stringify(state));
  assert.equal((await fetch(origin)).status, 503);
});

test('a broken active release is not re-read and re-verified on every request', async t => {
  const f = await fixture(t); await activate(f.bundle, f.store, f.key);
  const server = await serve({ store: f.store, key: f.key, port: 0, retryMs: 800 }); t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  await activate(await f.next(), f.store, f.key);
  const file = join(f.store, 'releases', (await stateAt(f.store)).current + '.json'), good = await readFile(file);
  await writeFile(file, 'corrupted');
  assert.equal((await fetch(origin)).status, 503);
  await writeFile(file, good);
  assert.equal((await fetch(origin)).status, 503, 'the recent failure is reused instead of verifying the store again');
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.equal(await (await fetch(origin)).text(), '<h1>Second release</h1>');
});

test('static export verifies before writing and never replaces an existing directory', async t => {
  const { exportStatic } = await import('../src/export.mjs');
  const f = await fixture(t), output = join(f.root, 'static');
  await exportStatic(f.bundle, f.key, output);
  assert.equal(await readFile(join(output, 'index.html'), 'utf8'), '<h1>First release</h1>');
  const metadata = JSON.parse(await readFile(join(output, '.well-known/evolve-hosting.json'), 'utf8'));
  assert.equal(metadata.releaseId, f.release.id);
  assert.ok((await readFile(join(output, '__evolve/app.js'))).length > 0);
  assert.match(await readFile(join(output, '__evolve/index.html'), 'utf8'), /href="\.\.\/" id="open-example"/);
  assert.match(await readFile(join(output, '_headers'), 'utf8'), /Content-Security-Policy: .*require-trusted-types-for 'script'/);
  await assert.rejects(exportStatic(f.bundle, f.key, output), { code: 'E_EXISTS' });
  const bad = join(f.root, 'bad.json'), corrupt = structuredClone(f.release.envelope); corrupt.signature = 'A'.repeat(86) + '==';
  await writeFile(bad, JSON.stringify(corrupt));
  await assert.rejects(exportStatic(bad, f.key, join(f.root, 'never-published')));
  await assert.rejects(readFile(join(f.root, 'never-published/index.html')), { code: 'ENOENT' });
});

test('activate, export and serve refuse an expired release unless allowExpired, which warns', async t => {
  const { exportStatic } = await import('../src/export.mjs');
  const f = await fixture(t), v2 = { schema: 'evolve-hosting.release.v2', createdAt: '2020-01-01T00:00:00.000Z', expiresAt: '2020-04-01T00:00:00.000Z' };
  const expiredPath = await f.signed('expired.json', m => Object.assign(m, v2));
  await assert.rejects(activate(expiredPath, f.store, f.key), { code: 'E_EXPIRED', message: /expired at 2020-04-01T00:00:00\.000Z.*--allow-expired/ });
  assert.equal(await stateAt(f.store), null);
  await assert.rejects(exportStatic(expiredPath, f.key, join(f.root, 'refused')), { code: 'E_EXPIRED' });
  await assert.rejects(readFile(join(f.root, 'refused/index.html')), { code: 'ENOENT' });
  const exported = await exportStatic(expiredPath, f.key, join(f.root, 'allowed'), { allowExpired: true });
  assert.match(exported.warning, /expired/); assert.equal(await readFile(join(f.root, 'allowed/index.html'), 'utf8'), '<h1>First release</h1>');
  assert.match((await activate(expiredPath, f.store, f.key, { allowExpired: true })).warning, /--allow-expired/);
  await assert.rejects(serve({ store: f.store, key: f.key, port: 0 }), { code: 'E_EXPIRED' });
  const server = await serve({ store: f.store, key: f.key, port: 0, allowExpired: true }); t.after(() => server.close());
  assert.equal(await (await fetch(`http://127.0.0.1:${server.address().port}`)).text(), '<h1>First release</h1>');
  // A current release still replaces an expired one without the override.
  assert.equal((await activate(await f.next(2), f.store, f.key)).warning, undefined);
});

test('rollback refuses an expired previous release unless allowExpired, which warns, as activate does', async t => {
  const f = await fixture(t);
  const expiredPath = await f.signed('expired.json', m => Object.assign(m, { schema: 'evolve-hosting.release.v2', createdAt: '2020-01-01T00:00:00.000Z', expiresAt: '2020-04-01T00:00:00.000Z' }));
  await activate(expiredPath, f.store, f.key, { allowExpired: true }); await activate(await f.next(2), f.store, f.key);
  const before = await stateAt(f.store);
  await assert.rejects(rollback(f.store, f.key), { code: 'E_EXPIRED', message: /expired at 2020-04-01T00:00:00\.000Z.*--allow-expired/ });
  assert.deepEqual(await stateAt(f.store), before, 'the refused rollback changed nothing');
  const result = await rollback(f.store, f.key, { allowExpired: true });
  assert.match(result.warning, /--allow-expired/); assert.equal((await stateAt(f.store)).current, before.previous);
});

test('a mirror stops serving its release once the release expires', async t => {
  const f = await fixture(t), expiresAt = new Date(Date.now() + 2500).toISOString();
  await activate(await f.signed('soon.json', m => Object.assign(m, { schema: 'evolve-hosting.release.v2', expiresAt })), f.store, f.key);
  const server = await serve({ store: f.store, key: f.key, port: 0 }); t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.equal(await (await fetch(origin)).text(), '<h1>First release</h1>');
  await new Promise(resolve => setTimeout(resolve, Date.parse(expiresAt) - Date.now() + 100));
  const response = await fetch(origin); assert.equal(response.status, 503); assert.match(await response.text(), /has expired/);
});
