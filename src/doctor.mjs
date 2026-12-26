import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList } from 'node:net';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { verifyBundle, readBounded } from './release.mjs';
import { LIMITS, expired, publicURL } from './protocol.mjs';
// Mirror checks never contact non-public addresses: unspecified, loopback, private, shared (CGNAT), link-local,
// protocol-assignment, benchmarking, multicast and reserved IPv4; and in IPv6 the same plus unique-local,
// site-local, multicast and the forms that embed an IPv4 address (compatible, translated, NAT64, 6to4).
// IPv4-mapped IPv6 addresses are matched against the IPv4 rules by BlockList.
const internal = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]) internal.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 96], ['::ffff:0:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]]) internal.addSubnet(net, bits, 'ipv6');
// Connects to the address that passed the check instead of resolving the name again, so a DNS answer that changes
// between the check and the request (DNS rebinding) cannot send it elsewhere. HTTPS still verifies the certificate
// for the mirror's hostname. No connection reuse, and redirects are never followed.
export function pinnedFetch(url, { address, family, signal, headers }) {
  return new Promise((resolve, reject) => {
    const lookup = (host, options, done) => options.all ? done(null, [{ address, family }]) : done(null, address, family);
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { headers, signal, lookup, agent: false }, (response) => {
      if (response.statusCode < 200 || response.statusCode > 299) { response.destroy(); return resolve({ ok: false }); }
      resolve({ ok: true, body: Readable.toWeb(response) });
    });
    request.once('error', reject); request.end();
  });
}
async function bounded(request, url, maximum, { address, family }) {
  const response = await request(url, { address, family, redirect: 'error', signal: AbortSignal.timeout(5000), headers: { Accept: 'application/json' } });
  if (!response.ok) throw Error();
  const reader = response.body.getReader(); let length = 0; const chunks = [];
  try { while (true) { const { done, value } = await reader.read(); if (done) break; length += value.length; if (length > maximum) throw Error(); chunks.push(value); } }
  finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks);
}
export async function doctor({ bundle, key, checkMirrors = false, allowLocal = false, requireExpiry = false, fetch: request = pinnedFetch, lookup = dnsLookup }) {
  const release = verifyBundle(await readBounded(bundle), key);
  const checks = [{ code: 'release', ok: true, message: 'Signature, asset hashes, paths and limits verified against supplied trust key.' }];
  const { expiresAt } = release.manifest;
  if (expiresAt) checks.push(expired(release.manifest) ? { code: 'expiry', ok: false, expiresAt, message: `Release expired at ${expiresAt}. Mirrors can still serve it; get the current release from the publisher.` }
    : { code: 'expiry', ok: true, expiresAt, message: `Release is current until ${expiresAt}.` });
  else if (requireExpiry) checks.push({ code: 'expiry', ok: false, message: 'Release has no expiry date (schema v1), so an old copy never stops verifying. --require-expiry refuses it.' });
  if (checkMirrors) for (const mirror of release.manifest.mirrors) {
    try {
      const base = publicURL(mirror.url, { loopback: true });
      const addresses = await lookup(base.hostname.replace(/^\[|\]$/g, ''), { all: true, verbatim: true });
      if (!allowLocal && (!addresses.length || addresses.some((a) => internal.check(a.address, a.family === 6 ? 'ipv6' : 'ipv4')))) {
        checks.push({ code: 'mirror', name: mirror.name, ok: false, message: 'Mirror resolves to a loopback, private or link-local address; not contacted. Pass --allow-local to check it.' }); continue;
      }
      const pinned = { address: addresses[0].address, family: addresses[0].family };
      const metadata = JSON.parse((await bounded(request, new URL('.well-known/evolve-hosting.json', base), 256_000, pinned)).toString());
      const sameKey = metadata.schema === 'evolve-hosting.mirror.v1' && metadata.fingerprint === release.fingerprint;
      if (sameKey && metadata.releaseId !== release.id && metadata.manifest?.sequence > release.manifest.sequence) {
        // Freshness: only a release this same key signed for this project counts as newer.
        const newer = verifyBundle(await bounded(request, new URL('__evolve/release.json', base), LIMITS.bundle, pinned), key);
        if (newer.manifest.project.id !== release.manifest.project.id || newer.manifest.sequence <= release.manifest.sequence) throw Error();
        checks.push({ code: 'mirror', name: mirror.name, ok: false, newerSequence: newer.manifest.sequence, message: `Endpoint serves a newer release signed by this key (sequence ${newer.manifest.sequence}). This bundle is out of date.` });
        continue;
      }
      const ok = sameKey && metadata.releaseId === release.id;
      checks.push({ code: 'mirror', name: mirror.name, ok, message: ok ? 'Endpoint reports matching release; this is not remote HTML attestation.' : 'Endpoint reports a different release or trust key.' });
    } catch { checks.push({ code: 'mirror', name: mirror.name, ok: false, message: 'Mirror unavailable, redirected or returned invalid metadata.' }); }
  }
  return { schema: 'evolve-hosting.doctor.v1', ok: checks.every((c) => c.ok), releaseId: release.id, fingerprint: release.fingerprint, checks, backendDependencies: release.manifest.backends, paymentsTested: false };
}
