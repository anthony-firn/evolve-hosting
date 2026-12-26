import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, writeFile, symlink, mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { generateKeyPairSync, createPrivateKey, sign } from 'node:crypto';
import { fixture } from './helpers.mjs';
import { pack, verifyBundle, generateKeys, fingerprint } from '../src/release.mjs';
import { canonical, safePath, validateManifest, LIMITS } from '../src/protocol.mjs';

test('portable release verifies with the separately supplied Ed25519 trust key', async t => {
  const f = await fixture(t), result = verifyBundle(await readFile(f.bundle), f.key);
  assert.equal(result.id, f.release.id); assert.equal(result.fingerprint, fingerprint(f.key));
  assert.equal(result.files.get('index.html').toString(), '<h1>First release</h1>');
  assert.equal((await stat(f.keyPath)).mode & 0o777, 0o600);
  const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
  assert.throws(() => verifyBundle(result.envelope, other), { code: 'E_SIGNATURE' });
});

test('modified metadata, assets, duplicate assets and extra fields are rejected', async t => {
  const f = await fixture(t);
  const change = callback => { const value = structuredClone(f.release.envelope); callback(value); return value; };
  for (const value of [
    change(v => v.manifest.project.name = 'Forged'),
    change(v => v.assets[0].data = Buffer.from('modified').toString('base64')),
    change(v => v.assets.push(v.assets[0])),
    change(v => v.surprise = 'ignored?'),
    change(v => v.signature = 'not-base64'),
  ]) assert.throws(() => verifyBundle(value, f.key));
});

test('signed manifests still enforce paths, sizes, counts and strict schemas', async t => {
  const f = await fixture(t);
  for (const path of ['../index.html', '/index.html', 'assets/../index.html', '.env', 'assets/.env.json', 'node_modules/package.js', 'private/export.json', 'x\\y.js', 'a//b.js', 'a%2fb.js', 'server.sh']) assert.throws(() => safePath(path), { code: 'E_PATH' });
  for (const modify of [
    m => m.files[0].path = 'Index.html',
    m => m.files[0].size = LIMITS.file + 1,
    m => m.files.push({ ...m.files[0], path: 'INDEX.html' }),
    m => m.files = Array.from({ length: LIMITS.files + 1 }, () => m.files[0]),
    m => m.sequence = 0,
    m => m.mirrors = [{ name: 'Credentials in URL', url: 'https://user:secret@example.org/' }],
    m => m.support.recipients[0].reviewed = false,
    m => m.mirrors = [{ name: 'Overlong URL', url: 'https://example.org/' + 'x'.repeat(2048) + '/' }],
    m => m.mirrors = [{ name: 'Wrong URL type', url: ['https://example.org/'] }],
    m => m.backends = [{ name: 'API', purpose: 'Wrong scheme', url: 'javascript:alert(1)' }],
    m => m.expiresAt = '2099-01-01T00:00:00.000Z',
    m => m.schema = 'evolve-hosting.release.v2',
    m => { m.schema = 'evolve-hosting.release.v2'; m.expiresAt = m.createdAt; },
    m => { m.schema = 'evolve-hosting.release.v2'; m.expiresAt = '2099-01-01'; },
  ]) {
    const envelope = structuredClone(f.release.envelope); modify(envelope.manifest);
    envelope.signature = sign(null, Buffer.from(canonical(envelope.manifest)), createPrivateKey(await readFile(f.keyPath))).toString('base64');
    assert.throws(() => verifyBundle(envelope, f.key));
  }
});

test('timestamps must name a real instant in exactly the form toISOString writes, the same in every engine', async t => {
  const f = await fixture(t), v2 = { ...structuredClone(f.release.manifest), schema: 'evolve-hosting.release.v2', expiresAt: '2099-01-01T00:00:00.000Z' };
  assert.equal(validateManifest(structuredClone(v2)).expiresAt, '2099-01-01T00:00:00.000Z');
  // V8 rolls these over to another day; other engines refuse them.
  for (const [field, value] of [['createdAt', '2026-02-30T00:00:00.000Z'], ['createdAt', '2026-06-31T12:00:00.000Z'], ['createdAt', '2026-12-31T24:00:00.000Z'],
    ['expiresAt', '2099-02-30T00:00:00.000Z'], ['expiresAt', '2099-12-31T24:00:00.000Z'], ['expiresAt', '2099-12-31T23:59:60.000Z']]) {
    assert.throws(() => validateManifest({ ...structuredClone(v2), [field]: value }), { code: 'E_SCHEMA' }, `${field} ${value}`);
  }
});

test('packing refuses symlinks, hidden files and private key material', async t => {
  const f = await fixture(t);
  await symlink(f.keyPath, join(f.root, 'app/leak.txt'));
  for (const name of ['leak.txt', '.env']) {
    f.config.include = ['index.html', name]; await writeFile(f.configPath, JSON.stringify(f.config));
    await assert.rejects(pack(f.configPath, f.keyPath, join(f.root, name + '.json')));
  }
  await mkdir(join(f.root, 'outside')); await writeFile(join(f.root, 'outside/private.txt'), await readFile(f.keyPath));
  await symlink(join(f.root, 'outside'), join(f.root, 'app/linked'));
  f.config.include = ['index.html', 'linked/private.txt']; await writeFile(f.configPath, JSON.stringify(f.config));
  await assert.rejects(pack(f.configPath, f.keyPath, join(f.root, 'symlink.json')), { code: 'E_PATH' });
  await writeFile(join(f.root, 'app/leaked.txt'), await readFile(f.keyPath));
  f.config.include = ['index.html', 'leaked.txt']; await writeFile(f.configPath, JSON.stringify(f.config));
  await assert.rejects(pack(f.configPath, f.keyPath, join(f.root, 'private.json')), { code: 'E_PRIVATE' });
});

test('key generation and release output never overwrite existing files', async t => {
  const f = await fixture(t), initial = await readFile(f.keyPath, 'utf8');
  await assert.rejects(generateKeys(f.keyPath, f.publicPath), { code: 'EEXIST' });
  assert.equal(await readFile(f.keyPath, 'utf8'), initial);
  const secondPrivate = join(f.root, 'new.key.pem');
  await assert.rejects(generateKeys(secondPrivate, f.publicPath), { code: 'EEXIST' });
  await assert.rejects(readFile(secondPrivate), { code: 'ENOENT' });
  await assert.rejects(pack(f.configPath, f.keyPath, f.bundle), { code: 'EEXIST' });
});

test('a private signing key cannot be used as a trust input or exposed by an operator', async t => {
  const f = await fixture(t), privateKey = await readFile(f.keyPath);
  assert.throws(() => verifyBundle(f.release.envelope, privateKey), { code: 'E_KEY' });
  const { activate } = await import('../src/store.mjs');
  const { serve } = await import('../src/server.mjs');
  const { exportStatic } = await import('../src/export.mjs');
  await activate(f.bundle, f.store, f.key);
  await assert.rejects(serve({ store: f.store, key: privateKey, port: 0 }), { code: 'E_KEY' });
  await assert.rejects(exportStatic(f.bundle, privateKey, join(f.root, 'private-key-export')), { code: 'E_KEY' });
});
