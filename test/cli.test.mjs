import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { fixture } from './helpers.mjs';
import { doctor, pinnedFetch } from '../src/doctor.mjs';
import { verifyBundle } from '../src/release.mjs';
import { canonical } from '../src/protocol.mjs';
import { mirrorMetadata } from '../src/server.mjs';
const publicDNS = async () => [{ address: '203.0.113.10', family: 4 }];
const cli = args => {
  const result = spawnSync(process.execPath, [new URL('../bin/evolve-hosting.mjs', import.meta.url).pathname, ...args, '--json'], { encoding: 'utf8' });
  return { ...result, parsed: JSON.parse(result.stdout) };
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
