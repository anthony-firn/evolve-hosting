import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { closeSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { fixture } from './helpers.mjs';
import { doctor, pinnedFetch } from '../src/doctor.mjs';
import { verifyBundle } from '../src/release.mjs';
import { canonical } from '../src/protocol.mjs';
import { mirrorMetadata, serve } from '../src/server.mjs';
const publicDNS = async () => [{ address: '203.0.113.10', family: 4 }];
const cliPath = new URL('../bin/evolve-hosting.mjs', import.meta.url).pathname;
const cli = (args, options = {}) => {
  const result = spawnSync(process.execPath, [cliPath, ...args, '--json'], { encoding: 'utf8', ...options });
  let parsed = null; try { parsed = JSON.parse(result.stdout); } catch {}
  return { ...result, parsed };
};

test('CLI returns machine-readable success and safe errors without printing key material', async t => {
  const f = await fixture(t);
  const result = cli(['verify', '--bundle', f.bundle, '--key', f.publicPath]);
  assert.equal(result.status, 0); assert.equal(result.parsed.releaseId, f.release.id); assert.equal(result.parsed.ok, true);
  for (const args of [['unknown'], ['verify'], ['verify', '--bad-secret-option', 'private-token'], ['verify', '--bundle', f.bundle, '--key', 'private-token'], ['serve', '--key', f.publicPath, '--store', f.store, '--port', 'NaN']]) {
    const error = cli(args); assert.equal(error.status, 1); assert.equal(error.parsed.ok, false);
    assert.ok(!error.stdout.includes('private-token')); assert.ok(!error.stdout.includes('PRIVATE KEY')); assert.equal(error.stderr, '');
  }
});

test('doctor is offline by default and explicitly labels mirror metadata claims', async t => {
  const f = await fixture(t);
  f.config.mirrors = [{ name: 'Fixture', url: 'https://mirror.example/' }];
  const next = await f.next();
  let calls = 0;
  const request = async () => { calls++; return Response.json({ schema: 'evolve-hosting.mirror.v1', releaseId: 'wrong', fingerprint: f.release.fingerprint }); };
  const offline = await doctor({ bundle: next, key: f.key, fetch: request, lookup: publicDNS }); assert.equal(calls, 0); assert.equal(offline.ok, true); assert.equal(offline.paymentsTested, false);
  const online = await doctor({ bundle: next, key: f.key, checkMirrors: true, fetch: request, lookup: publicDNS }); assert.equal(calls, 1); assert.equal(online.ok, false);
  assert.equal(online.checks[1].code, 'mirror');
  const unavailable = await doctor({ bundle: next, key: f.key, checkMirrors: true, fetch: async () => { throw Error('private failure detail'); }, lookup: publicDNS });
  assert.equal(unavailable.ok, false); assert.ok(!JSON.stringify(unavailable).includes('private failure detail'));
});

test('doctor never contacts non-public mirror addresses, including through DNS', async t => {
  const f = await fixture(t);
  const urls = ['http://127.0.0.1:9999/', 'http://localhost:9999/', 'https://[::1]/', 'https://10.1.2.3/', 'https://169.254.169.254/', 'https://[fe80::1]/', 'https://[::ffff:192.168.1.1]/', 'https://internal.example/',
    'https://[64:ff9b::a00:1]/', 'https://[64:ff9b:1::a00:1]/', 'https://[2002:a00:1::]/', 'https://[::10.0.0.1]/', 'https://[::ffff:0:10.0.0.1]/', 'https://[fec0::1]/', 'https://[ff02::1]/',
    'https://192.0.0.1/', 'https://198.18.0.1/', 'https://224.0.0.1/', 'https://240.0.0.1/', 'https://255.255.255.255/'];
  const lookup = async (host, options) => host === 'internal.example' ? [{ address: '203.0.113.10', family: 4 }, { address: '192.168.4.20', family: 4 }] : dnsLookup(host, options);
  let calls = 0, localCalls = 0, sequence = 2;
  for (let i = 0; i < urls.length; i += 12) {
    f.config.mirrors = urls.slice(i, i + 12).map((url, j) => ({ name: `Internal ${i + j}`, url }));
    const next = await f.next(sequence++);
    const result = await doctor({ bundle: next, key: f.key, checkMirrors: true, lookup, fetch: async () => { calls++; throw Error('contacted'); } });
    assert.equal(result.ok, false);
    result.checks.slice(1).forEach((check, j) => assert.match(check.message, /not contacted/, urls[i + j]));
    await doctor({ bundle: next, key: f.key, checkMirrors: true, allowLocal: true, lookup, fetch: async () => { localCalls++; throw Error('contacted'); } });
  }
  assert.equal(calls, 0); assert.equal(localCalls, urls.length, 'an operator can still check its own local mirrors by opting in');
  f.config.mirrors = [{ name: 'Public IPv6', url: 'https://[2001:db8::1]/' }];
  await doctor({ bundle: await f.next(sequence), key: f.key, checkMirrors: true, fetch: async () => { calls++; throw Error('contacted'); } });
  assert.equal(calls, 1, 'public addresses are still checked');
});

test('doctor reports a listed mirror serving a newer release signed by the same key, and ignores newer claims under another key', async t => {
  const f = await fixture(t);
  f.config.mirrors = [{ name: 'Fresh', url: 'https://fresh.example/' }, { name: 'Forged', url: 'https://forged.example/' }];
  const current = await f.next(2), newerPath = await f.next(3), newerBytes = await readFile(newerPath), newer = verifyBundle(newerBytes, f.key);
  const forged = structuredClone(newer.envelope); forged.manifest.sequence = 9;
  forged.signature = sign(null, Buffer.from(canonical(forged.manifest)), generateKeyPairSync('ed25519').privateKey).toString('base64');
  const routes = {
    'https://fresh.example/.well-known/evolve-hosting.json': () => Response.json(mirrorMetadata(newer)),
    'https://fresh.example/__evolve/release.json': () => new Response(newerBytes),
    'https://forged.example/.well-known/evolve-hosting.json': () => Response.json({ ...mirrorMetadata(newer), manifest: forged.manifest }),
    'https://forged.example/__evolve/release.json': () => Response.json(forged),
  };
  const request = async (url) => routes[String(url)]();
  const stale = await doctor({ bundle: current, key: f.key, checkMirrors: true, fetch: request, lookup: publicDNS });
  assert.equal(stale.ok, false);
  assert.equal(stale.checks[1].newerSequence, 3); assert.match(stale.checks[1].message, /newer release signed by this key/);
  assert.equal(stale.checks[2].ok, false); assert.equal(stale.checks[2].newerSequence, undefined);
  const latest = await doctor({ bundle: newerPath, key: f.key, checkMirrors: true, fetch: request, lookup: publicDNS });
  assert.equal(latest.checks[1].ok, true); assert.equal(latest.checks[1].newerSequence, undefined);
});

test('doctor connects to the address it checked and never resolves the mirror name again (DNS rebinding)', async t => {
  const f = await fixture(t);
  f.config.mirrors = [{ name: 'Rebinding', url: 'https://rebind.example/' }];
  let answers = 0; const contacted = [];
  // A rebinding name server: a public answer for the check, loopback for any later lookup.
  const rebinding = async () => answers++ ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '203.0.113.10', family: 4 }];
  await doctor({ bundle: await f.next(2), key: f.key, checkMirrors: true, lookup: rebinding, fetch: async (url, options) => { contacted.push(options.address); throw Error('stop'); } });
  assert.equal(answers, 1); assert.deepEqual(contacted, ['203.0.113.10']);
  // The default request connects to the checked address, not to what the system resolver returns for the name.
  let metadata = mirrorMetadata(f.release); const seen = [];
  const server = createServer((req, res) => { seen.push(req.headers.host); res.writeHead(req.url === '/moved' ? 302 : 200, { Location: '/' }); res.end(JSON.stringify(metadata)); });
  try { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.2', resolve); }); }
  catch { return t.skip('needs the loopback address 127.0.0.2'); }
  t.after(() => server.close());
  const { port } = server.address(), at = { address: '127.0.0.2', family: 4 };
  const response = await pinnedFetch(new URL(`http://name.invalid:${port}/.well-known/evolve-hosting.json`), at);
  assert.equal(response.ok, true); await response.body.cancel();
  assert.equal((await pinnedFetch(new URL(`http://name.invalid:${port}/moved`), at)).ok, false, 'redirects are not followed');
  f.config.mirrors = [{ name: 'Local', url: `http://localhost:${port}/` }];
  const bundle = await f.next(3); metadata = mirrorMetadata(verifyBundle(await readFile(bundle), f.key));
  const result = await doctor({ bundle, key: f.key, checkMirrors: true, allowLocal: true, lookup: async () => [at] });
  assert.equal(result.checks[1].ok, true, result.checks[1].message);
  assert.deepEqual(seen, [`name.invalid:${port}`, `name.invalid:${port}`, `localhost:${port}`]);
});

test('v2 releases carry a signed expiry: verify warns and doctor fails once it has passed', async t => {
  const f = await fixture(t);
  f.config.schema = 'evolve-hosting.release.v2'; f.config.expiresAt = '2099-01-01T00:00:00.000Z';
  const current = await f.next(2);
  const fresh = cli(['doctor', '--bundle', current, '--key', f.publicPath]), checked = cli(['verify', '--bundle', current, '--key', f.publicPath]);
  assert.equal(fresh.status, 0); assert.deepEqual(fresh.parsed.checks[1], { code: 'expiry', ok: true, expiresAt: '2099-01-01T00:00:00.000Z', message: 'Release is current until 2099-01-01T00:00:00.000Z.' });
  assert.equal(checked.parsed.expired, false); assert.equal(checked.parsed.warning, undefined);
  f.config.expiresAt = '2020-01-01T00:00:00.000Z';
  await assert.rejects(f.next(3), { code: 'E_SCHEMA' }, 'a release cannot be packed already expired');
  // An old signed release that a stale mirror keeps serving: still a valid signature, now past its expiry.
  const manifest = { ...verifyBundle(await readFile(current), f.key).manifest, createdAt: '2020-01-01T00:00:00.000Z', expiresAt: '2020-04-01T00:00:00.000Z' };
  const old = join(f.root, 'expired.json'), signature = sign(null, Buffer.from(canonical(manifest)), createPrivateKey(await readFile(f.keyPath))).toString('base64');
  await writeFile(old, JSON.stringify({ ...JSON.parse(await readFile(current, 'utf8')), manifest, signature }));
  const warned = cli(['verify', '--bundle', old, '--key', f.publicPath]), failed = cli(['doctor', '--bundle', old, '--key', f.publicPath]);
  assert.equal(warned.status, 0); assert.equal(warned.parsed.expired, true); assert.match(warned.parsed.warning, /expired/);
  assert.equal(failed.status, 1); assert.equal(failed.parsed.ok, false); assert.equal(failed.parsed.checks[1].code, 'expiry'); assert.equal(failed.parsed.checks[1].ok, false);
});

test('--require-expiry: verify refuses and doctor fails a release with no expiry date (v1) or an expired one', async t => {
  const f = await fixture(t), v2 = { schema: 'evolve-hosting.release.v2' };
  // Downgrade replay: a stale or hostile mirror keeps serving an old v1 release that the same key signed years ago.
  const oldV1 = await f.signed('old-v1.json', m => { m.createdAt = '2020-01-01T00:00:00.000Z'; });
  const current = await f.signed('current-v2.json', m => Object.assign(m, v2, { expiresAt: '2099-01-01T00:00:00.000Z' }));
  const expiredV2 = await f.signed('expired-v2.json', m => Object.assign(m, v2, { createdAt: '2020-01-01T00:00:00.000Z', expiresAt: '2020-04-01T00:00:00.000Z' }));
  const run = (command, bundle, ...flags) => cli([command, '--bundle', bundle, '--key', f.publicPath, ...flags]);
  assert.equal(run('verify', oldV1).status, 0, 'without the policy an old v1 release still verifies; this is the gap the flag closes');
  // verify says plainly that a v1 release has no expiry date, in its JSON and in its plain output.
  assert.match(run('verify', oldV1).parsed.expiry, /^none\. This release has no expiry date \(schema v1\)/);
  const plain = spawnSync(process.execPath, [cliPath, 'verify', '--bundle', oldV1, '--key', f.publicPath], { encoding: 'utf8' });
  assert.equal(plain.status, 0); assert.match(plain.stdout, /^expiry: none\. This release has no expiry date \(schema v1\), so an old copy verifies the same as the current one/m);
  assert.equal(run('verify', current).parsed.expiry, undefined);
  assert.equal(run('doctor', oldV1).status, 0);
  for (const [bundle, code] of [[oldV1, 'E_NO_EXPIRY'], [expiredV2, 'E_EXPIRED']]) {
    const refused = run('verify', bundle, '--require-expiry');
    assert.equal(refused.status, 1); assert.equal(refused.parsed.ok, false); assert.equal(refused.parsed.error.code, code);
  }
  const failed = run('doctor', oldV1, '--require-expiry');
  assert.equal(failed.status, 1); assert.equal(failed.parsed.ok, false);
  assert.equal(failed.parsed.checks[1].code, 'expiry'); assert.equal(failed.parsed.checks[1].ok, false); assert.match(failed.parsed.checks[1].message, /no expiry date/);
  assert.equal(run('doctor', expiredV2, '--require-expiry').status, 1);
  const accepted = run('verify', current, '--require-expiry'), checked = run('doctor', current, '--require-expiry');
  assert.equal(accepted.status, 0, accepted.stdout); assert.equal(accepted.parsed.expired, false);
  assert.equal(checked.status, 0, checked.stdout); assert.equal(checked.parsed.checks[1].ok, true);
});

test('activate, export, rollback and serve take --require-expiry: no expiry date (v1) is refused, --allow-expired still applies', async t => {
  const f = await fixture(t), v2 = { schema: 'evolve-hosting.release.v2' };
  const current = await f.signed('current-v2.json', m => Object.assign(m, v2, { sequence: 2, expiresAt: '2099-01-01T00:00:00.000Z' }));
  const expiredV2 = await f.signed('expired-v2.json', m => Object.assign(m, v2, { sequence: 3, createdAt: '2020-01-01T00:00:00.000Z', expiresAt: '2020-04-01T00:00:00.000Z' }));
  const refused = (args, code = 'E_NO_EXPIRY') => { const r = cli([...args, '--require-expiry']); assert.equal(r.status, 1, args[0]); assert.equal(r.parsed.error.code, code, args[0]); };
  // f.bundle is the fixture's v1 release.
  refused(['activate', '--bundle', f.bundle, '--key', f.publicPath, '--store', f.store]);
  refused(['export', '--bundle', f.bundle, '--key', f.publicPath, '--out', join(f.root, 'v1-site')]);
  await assert.rejects(readFile(join(f.root, 'v1-site/index.html')), { code: 'ENOENT' });
  // Activated without the flag, the v1 release is not served under it.
  assert.equal(cli(['activate', '--bundle', f.bundle, '--key', f.publicPath, '--store', f.store]).status, 0);
  const served = cli(['serve', '--key', f.publicPath, '--store', f.store, '--port', '0', '--require-expiry'], { timeout: 10_000 });
  assert.equal(served.signal, null, 'serve exits instead of serving'); assert.equal(served.status, 1); assert.equal(served.parsed.error.code, 'E_NO_EXPIRY');
  // A current v2 release is accepted; rolling back from it to the v1 release is refused.
  const activated = cli(['activate', '--bundle', current, '--key', f.publicPath, '--store', f.store, '--require-expiry']);
  assert.equal(activated.status, 0, activated.stdout);
  assert.equal(cli(['export', '--bundle', current, '--key', f.publicPath, '--out', join(f.root, 'v2-site'), '--require-expiry']).status, 0);
  const server = await serve({ store: f.store, key: f.key, port: 0, requireExpiry: true }); t.after(() => server.close());
  assert.equal(await (await fetch(`http://127.0.0.1:${server.address().port}`)).text(), '<h1>First release</h1>');
  refused(['rollback', '--key', f.publicPath, '--store', f.store]);
  // An expired v2 release is refused, and --allow-expired lets it through with a warning, also under --require-expiry.
  refused(['activate', '--bundle', expiredV2, '--key', f.publicPath, '--store', f.store], 'E_EXPIRED');
  const allowed = cli(['activate', '--bundle', expiredV2, '--key', f.publicPath, '--store', f.store, '--require-expiry', '--allow-expired']);
  assert.equal(allowed.status, 0, allowed.stdout); assert.match(allowed.parsed.warning, /expired/);
});

test('an encrypted signing key takes its passphrase from an inherited descriptor or the environment, never an argument', async t => {
  const f = await fixture(t), passphrase = 'throwaway test passphrase', encrypted = join(f.root, 'encrypted.key.pem'), passFile = join(f.root, 'passphrase.txt');
  await writeFile(encrypted, createPrivateKey(await readFile(f.keyPath)).export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }), { mode: 0o644 });
  await writeFile(passFile, passphrase + '\n', { mode: 0o600 });
  const { EVOLVE_HOSTING_KEY_PASSPHRASE, EVOLVE_HOSTING_KEY_PASSPHRASE_FD, ...clean } = process.env;
  const packWith = (out, env = {}, options = {}) => cli(['pack', '--config', f.configPath, '--key', encrypted, '--out', join(f.root, out)], { env: { ...clean, ...env }, ...options });
  const refused = (result, code) => {
    assert.equal(result.status, 1); assert.equal(result.parsed.error.code, code); assert.equal(result.stderr, '');
    assert.ok(!result.stdout.includes(passphrase) && !result.stdout.includes('PRIVATE KEY')); return result.parsed.error.message;
  };
  assert.match(refused(packWith('locked.json'), 'E_KEY_LOCKED'), /EVOLVE_HOSTING_KEY_PASSPHRASE_FD or EVOLVE_HOSTING_KEY_PASSPHRASE/);
  refused(packWith('wrong.json', { EVOLVE_HOSTING_KEY_PASSPHRASE: 'not the passphrase' }), 'E_KEY');
  refused(packWith('reference.json', { EVOLVE_HOSTING_KEY_PASSPHRASE: 'evk:hosting/publisher' }), 'E_KEY_LOCKED');
  refused(cli(['pack', '--config', f.configPath, '--key', encrypted, '--out', join(f.root, 'argument.json'), '--passphrase', passphrase]), 'E_ARGS');
  await assert.rejects(readFile(join(f.root, 'wrong.json')), { code: 'ENOENT' });
  const fromEnv = packWith('env.json', { EVOLVE_HOSTING_KEY_PASSPHRASE: passphrase });
  assert.equal(fromEnv.status, 0, fromEnv.stdout); assert.equal(fromEnv.parsed.fingerprint, f.release.fingerprint); assert.equal(fromEnv.parsed.warning, undefined);
  const fd = openSync(passFile, 'r'); t.after(() => { try { closeSync(fd); } catch {} });
  const fromFd = packWith('fd.json', { EVOLVE_HOSTING_KEY_PASSPHRASE_FD: '3' }, { stdio: ['ignore', 'pipe', 'pipe', fd] });
  assert.equal(fromFd.status, 0, fromFd.stdout); assert.equal(fromFd.parsed.fingerprint, f.release.fingerprint);
  assert.equal(cli(['verify', '--bundle', join(f.root, 'fd.json'), '--key', f.publicPath]).status, 0);
  // Existing unencrypted keys keep working at 0600, with a warning, and are refused when other users can read them.
  const plain = cli(['pack', '--config', f.configPath, '--key', f.keyPath, '--out', join(f.root, 'plain.json')], { env: clean });
  assert.equal(plain.status, 0); assert.match(plain.parsed.warning, /unencrypted/);
  await chmod(f.keyPath, 0o644);
  assert.match(refused(cli(['pack', '--config', f.configPath, '--key', f.keyPath, '--out', join(f.root, 'readable.json')], { env: clean }), 'E_KEY_MODE'), /mode 0644\). Run chmod 600/);
  await assert.rejects(readFile(join(f.root, 'readable.json')), { code: 'ENOENT' });
});

test('an empty passphrase is refused from every source, so a key encrypted with one is not used as a protected key', async t => {
  // Such a key parses as encrypted, which skips the mode check, but anyone who can read the file can open it.
  const f = await fixture(t), emptyKey = join(f.root, 'empty-passphrase.key.pem'), emptyFile = join(f.root, 'empty-passphrase.txt');
  await writeFile(emptyKey, createPrivateKey(await readFile(f.keyPath)).export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: '' }), { mode: 0o644 });
  await writeFile(emptyFile, '\n', { mode: 0o600 });
  const { EVOLVE_HOSTING_KEY_PASSPHRASE, EVOLVE_HOSTING_KEY_PASSPHRASE_FD, ...clean } = process.env;
  const fd = openSync(emptyFile, 'r'); t.after(() => { try { closeSync(fd); } catch {} });
  for (const [source, env, options] of [['env', { EVOLVE_HOSTING_KEY_PASSPHRASE: '' }, {}], ['fd', { EVOLVE_HOSTING_KEY_PASSPHRASE_FD: '3' }, { stdio: ['ignore', 'pipe', 'pipe', fd] }]]) {
    const result = cli(['pack', '--config', f.configPath, '--key', emptyKey, '--out', join(f.root, `${source}.json`)], { env: { ...clean, ...env }, ...options });
    assert.equal(result.status, 1, `${source}: ${result.stdout}`); assert.equal(result.parsed.error.code, 'E_KEY_LOCKED', source);
    assert.match(result.parsed.error.message, /passphrase is empty/, source);
    await assert.rejects(readFile(join(f.root, `${source}.json`)), { code: 'ENOENT' });
  }
});

test('the passphrase descriptor must be an inherited pipe, file or socket: never stdin, stdout, stderr or one of Node\'s own', async t => {
  const f = await fixture(t), passphrase = 'throwaway test passphrase', encrypted = join(f.root, 'encrypted.key.pem');
  await writeFile(encrypted, createPrivateKey(await readFile(f.keyPath)).export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }), { mode: 0o600 });
  const { EVOLVE_HOSTING_KEY_PASSPHRASE, EVOLVE_HOSTING_KEY_PASSPHRASE_FD, ...clean } = process.env;
  const args = (out) => ['pack', '--config', f.configPath, '--key', encrypted, '--out', join(f.root, out)];
  const refused = (fd) => {
    // A crash (signal) or a hang (killed at the timeout) fails here before any output is parsed.
    const result = cli(args(`fd-${fd}.json`), { env: { ...clean, EVOLVE_HOSTING_KEY_PASSPHRASE_FD: fd }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
    assert.equal(result.signal, null, `descriptor ${fd} must not crash or hang`); assert.equal(result.status, 1, `descriptor ${fd}`);
    assert.equal(result.parsed.error.code, 'E_KEY_LOCKED', `descriptor ${fd}`); assert.ok(!result.stdout.includes(passphrase)); return result.parsed.error.message;
  };
  for (const fd of ['0', '1', '2', '01', '002']) assert.match(refused(fd), /other than stdin, stdout or stderr/, fd);
  // Not inherited: these numbers are free or held by Node itself (event queue, io_uring, internal pipes). Reading one
  // used to hang, and closing one afterwards aborted the process with a core dump.
  for (let fd = 3; fd <= 12; fd++) assert.match(refused(String(fd)), /is not an inherited pipe, file or socket/, String(fd));
  // An inherited socket works, and is closed only after the passphrase was read from it.
  const child = spawn(process.execPath, [cliPath, ...args('socket.json'), '--json'], { env: { ...clean, EVOLVE_HOSTING_KEY_PASSPHRASE_FD: '3' }, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  let stdout = ''; child.stdout.on('data', (data) => { stdout += data; }); child.stdio[3].end(passphrase + '\n');
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stdout); assert.equal(JSON.parse(stdout).fingerprint, f.release.fingerprint);
});

async function encryptedFixture(t) {
  const f = await fixture(t), passphrase = 'throwaway test passphrase', encrypted = join(f.root, 'encrypted.key.pem');
  await writeFile(encrypted, createPrivateKey(await readFile(f.keyPath)).export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }), { mode: 0o600 });
  const { EVOLVE_HOSTING_KEY_PASSPHRASE, EVOLVE_HOSTING_KEY_PASSPHRASE_FD, ...clean } = process.env;
  return { f, passphrase, clean, args: (out) => [cliPath, 'pack', '--config', f.configPath, '--key', encrypted, '--out', join(f.root, out), '--json'] };
}

test('a pipe passed as 3<&0 is read: a second read end of an inherited pipe is not one of Node\'s own', async t => {
  const { f, passphrase, clean, args } = await encryptedFixture(t);
  // stdin is a pipe from printf and descriptor 3 is a second read end of it. The pipe's write end is in printf, not here.
  const dup = spawnSync('sh', ['-c', 'printf "%s\\n" "$TEST_PASSPHRASE" | "$0" "$@" 3<&0', process.execPath, ...args('dup.json')],
    { encoding: 'utf8', env: { ...clean, TEST_PASSPHRASE: passphrase, EVOLVE_HOSTING_KEY_PASSPHRASE_FD: '3' }, timeout: 20_000 });
  assert.equal(dup.status, 0, dup.stdout); assert.equal(JSON.parse(dup.stdout).fingerprint, f.release.fingerprint);
});

test('a passphrase descriptor whose writer never closes it times out after 30 seconds instead of hanging', async t => {
  const { f, clean, args } = await encryptedFixture(t);
  // The writer sends part of a passphrase and keeps its end open.
  const started = Date.now(), child = spawn(process.execPath, args('stalled.json'), { env: { ...clean, EVOLVE_HOSTING_KEY_PASSPHRASE_FD: '3' }, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  const kill = setTimeout(() => child.kill('SIGKILL'), 45_000); t.after(() => { clearTimeout(kill); child.kill('SIGKILL'); child.stdio[3].destroy(); });
  let stdout = ''; child.stdout.on('data', (data) => { stdout += data; }); child.stdio[3].write('throwaway');
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null, 'the command must exit on its own'); assert.equal(code, 1, stdout);
  const { error } = JSON.parse(stdout);
  assert.equal(error.code, 'E_KEY_LOCKED'); assert.match(error.message, /did not reach end of input within 30 seconds/);
  assert.ok(Date.now() - started >= 29_000, 'the timeout is not shorter than documented');
  await assert.rejects(readFile(join(f.root, 'stalled.json')), { code: 'ENOENT' });
});

test('a signing key is treated as encrypted only if it parses as encrypted, and its file holds exactly one PEM block', async t => {
  const f = await fixture(t), passphrase = 'throwaway test passphrase', plain = await readFile(f.keyPath, 'utf8');
  const encrypted = createPrivateKey(plain).export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase });
  const { EVOLVE_HOSTING_KEY_PASSPHRASE, EVOLVE_HOSTING_KEY_PASSPHRASE_FD, ...clean } = process.env;
  const packWith = async (name, content) => {
    const path = join(f.root, name); await writeFile(path, content); await chmod(path, 0o644);
    return cli(['pack', '--config', f.configPath, '--key', path, '--out', join(f.root, name + '.json')], { env: { ...clean, EVOLVE_HOSTING_KEY_PASSPHRASE: passphrase } });
  };
  // A plaintext key that only carries the ENCRYPTED label, readable by other users. The label used to skip the mode check.
  const relabelled = await packWith('relabelled.key.pem', plain.replaceAll('PRIVATE KEY', 'ENCRYPTED PRIVATE KEY'));
  assert.equal(relabelled.status, 1, relabelled.stdout); assert.equal(relabelled.parsed.error.code, 'E_KEY_MODE');
  for (const [name, content] of [['two-blocks.key.pem', plain + encrypted], ['label-in-text.key.pem', plain + '# -----BEGIN ENCRYPTED PRIVATE KEY-----\n']]) {
    const result = await packWith(name, content);
    assert.equal(result.status, 1, name); assert.equal(result.parsed.error.code, 'E_KEY', name); assert.match(result.parsed.error.message, /exactly one PEM block/, name);
    await assert.rejects(readFile(join(f.root, name + '.json')), { code: 'ENOENT' });
  }
  // A key that is really encrypted needs no particular mode, whatever its label says.
  const genuine = await packWith('encrypted-relabelled.key.pem', encrypted.replaceAll('ENCRYPTED PRIVATE KEY', 'PRIVATE KEY'));
  assert.equal(genuine.status, 0, genuine.stdout); assert.equal(genuine.parsed.warning, undefined);
});

test('the CLI refuses an expired release for activate, export, rollback and serve unless --allow-expired, and warnings go to stderr', async t => {
  const f = await fixture(t);
  const expiredPath = await f.signed('expired.json', m => Object.assign(m, { schema: 'evolve-hosting.release.v2', createdAt: '2020-01-01T00:00:00.000Z', expiresAt: '2020-04-01T00:00:00.000Z' }));
  const warned = /^WARNING: This release expired at 2020-04-01T00:00:00\.000Z\./;
  for (const args of [['activate', '--bundle', expiredPath, '--key', f.publicPath, '--store', f.store], ['export', '--bundle', expiredPath, '--key', f.publicPath, '--out', join(f.root, 'site')]]) {
    const refused = cli(args);
    assert.equal(refused.status, 1, args[0]); assert.equal(refused.parsed.error.code, 'E_EXPIRED'); assert.match(refused.parsed.error.message, /--allow-expired/);
    const allowed = cli([...args, '--allow-expired']);
    assert.equal(allowed.status, 0, allowed.stdout); assert.match(allowed.parsed.warning, /expired/); assert.match(allowed.stderr, warned);
  }
  // The store now holds the expired release: serve refuses to start instead of serving it.
  const served = cli(['serve', '--key', f.publicPath, '--store', f.store, '--port', '0'], { timeout: 10_000 });
  assert.equal(served.signal, null, 'serve exits instead of serving'); assert.equal(served.status, 1); assert.equal(served.parsed.error.code, 'E_EXPIRED');
  // A current release replaces it; rolling back to the expired one is refused the same way.
  assert.equal(cli(['activate', '--bundle', await f.next(2), '--key', f.publicPath, '--store', f.store]).status, 0);
  const rollback = ['rollback', '--key', f.publicPath, '--store', f.store], refusedRollback = cli(rollback);
  assert.equal(refusedRollback.status, 1); assert.equal(refusedRollback.parsed.error.code, 'E_EXPIRED'); assert.match(refusedRollback.parsed.error.message, /--allow-expired/);
  const allowedRollback = cli([...rollback, '--allow-expired']);
  assert.equal(allowedRollback.status, 0, allowedRollback.stdout); assert.match(allowedRollback.stderr, warned);
  // verify keeps exit code 0 for a valid signature, with the warning on stderr as well as in its output.
  const verified = cli(['verify', '--bundle', expiredPath, '--key', f.publicPath]);
  assert.equal(verified.status, 0); assert.equal(verified.parsed.expired, true); assert.match(verified.parsed.warning, /expired at 2020-04-01/); assert.match(verified.stderr, warned);
});
