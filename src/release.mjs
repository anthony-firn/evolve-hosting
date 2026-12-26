import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFile, lstat, realpath, writeFile, mkdir, unlink } from 'node:fs/promises';
import { closeSync, fstatSync, readdirSync, readFileSync, readlinkSync, readSync } from 'node:fs';
import { Socket } from 'node:net';
import { resolve, dirname, join } from 'node:path';
import { canonical, HostingError, LIMITS, parseEnvelope, requireThat, safePath, validateManifest } from './protocol.mjs';
import { isAlgorandAddress } from '../vendor/fairground/src/rails/algorand.ts';
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export function publicKey(pem) {
  requireThat((typeof pem === 'string' || Buffer.isBuffer(pem)) && /^-----BEGIN PUBLIC KEY-----\s+[A-Za-z0-9+/=\s]+-----END PUBLIC KEY-----\s*$/.test(pem.toString()), 'E_KEY', 'Supply only a public Ed25519 SPKI PEM key. Private keys are never accepted as trust-key inputs.');
  let key; try { key = createPublicKey(pem); } catch { throw new HostingError('E_KEY', 'Could not read public key.'); }
  requireThat(key.asymmetricKeyType === 'ed25519', 'E_KEY', 'An Ed25519 public key is required.'); return key;
}
export const fingerprint = (pem) => sha256(publicKey(pem).export({ type: 'spki', format: 'der' }));
export async function readBounded(path, maximum = LIMITS.bundle) {
  const info = await lstat(path);
  requireThat(info.isFile() && !info.isSymbolicLink() && info.size <= maximum, 'E_LIMIT', 'Input must be a bounded regular file.');
  const bytes = await readFile(path);
  requireThat(bytes.length <= maximum, 'E_LIMIT', 'Input exceeds size limit.'); return bytes;
}
export async function readJSON(path, maximum = LIMITS.bundle) {
  const bytes = await readBounded(path, maximum);
  try { return JSON.parse(bytes.toString('utf8')); } catch { throw new HostingError('E_JSON', 'Could not parse JSON input.'); }
}
export function verifyBundle(input, trustedPublicKey) {
  const bytes = typeof input === 'string' ? Buffer.from(input) : Buffer.isBuffer(input) ? input : Buffer.from(JSON.stringify(input));
  requireThat(bytes.length <= LIMITS.bundle, 'E_LIMIT', 'Bundle exceeds size limit.');
  let envelope; try { envelope = JSON.parse(bytes.toString('utf8')); } catch { throw new HostingError('E_JSON', 'Could not parse bundle.'); }
  parseEnvelope(envelope);
  const message = Buffer.from(canonical(envelope.manifest));
  requireThat(verify(null, message, publicKey(trustedPublicKey), Buffer.from(envelope.signature, 'base64')), 'E_SIGNATURE', 'Release was not signed by the trusted key.');
  for (const r of envelope.manifest.support.recipients) requireThat(isAlgorandAddress(r.address), 'E_ADDRESS', 'A reviewed recipient address has an invalid checksum.');
  const files = new Map();
  for (let i = 0; i < envelope.assets.length; i++) {
    const asset = envelope.assets[i], expected = envelope.manifest.files[i], data = Buffer.from(asset.data, 'base64');
    requireThat(data.toString('base64') === asset.data && data.length === expected.size && sha256(data) === expected.sha256, 'E_INTEGRITY', 'Asset size or hash does not match the signed manifest.');
    files.set(asset.path, data);
  }
  return { id: sha256(message), fingerprint: fingerprint(trustedPublicKey), manifest: envelope.manifest, envelope, files, bytes };
}
export async function generateKeys(privatePath, publicPath) {
  requireThat(resolve(privatePath) !== resolve(publicPath), 'E_PATH', 'Key paths must differ.');
  const { privateKey, publicKey: key } = generateKeyPairSync('ed25519');
  await writeFile(privatePath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 });
  const pem = key.export({ type: 'spki', format: 'pem' });
  // Refuse existing files rather than replacing an established trust root.
  try { await writeFile(publicPath, pem, { flag: 'wx', mode: 0o644 }); }
  catch (error) { await unlink(privatePath); throw error; }
  return { fingerprint: fingerprint(pem), publicKey: pem };
}
const PASSPHRASE = 'EVOLVE_HOSTING_KEY_PASSPHRASE', PASSPHRASE_FD = 'EVOLVE_HOSTING_KEY_PASSPHRASE_FD';
function prompt(question) {
  return new Promise((resolve, reject) => {
    const input = process.stdin, typed = [];
    const finish = (error) => { input.off('data', onData); input.setRawMode(false); input.pause(); process.stderr.write('\n'); error ? reject(error) : resolve(Buffer.from(typed.join(''))); };
    const onData = (data) => {
      for (const ch of data.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return finish();
        if (ch === '\u0003' || ch === '\u0004') return finish(new HostingError('E_KEY_LOCKED', 'Passphrase entry was cancelled.'));
        if (ch === '\u007f' || ch === '\b') typed.pop(); else typed.push(ch);
      }
    };
    process.stderr.write(question); input.setRawMode(true); input.resume(); input.on('data', onData);
  });
}
// A pipe never reaches end of file while its write end is open in this process, and Node holds both ends of its own
// internal pipes. So a pipe is refused unless this descriptor is read-only and no descriptor here can write to the pipe.
// A second read end, as in 3<&0 when stdin is a pipe, is fine. This needs Linux's /proc; where it cannot be read, the
// pipe is refused.
function unsafePipe(fd) {
  // The access mode in /proc/self/fdinfo/N: 0 read-only, 1 write-only, 2 read-write.
  const access = (n) => Number.parseInt(/^flags:\s+([0-7]+)$/m.exec(readFileSync(`/proc/self/fdinfo/${n}`, 'utf8'))[1], 8) & 3;
  // A descriptor that closes while the list is checked, such as the listing's own, is skipped.
  const gone = (error) => { if (error?.code !== 'ENOENT') throw error; return false; };
  try {
    const pipe = readlinkSync(`/proc/self/fd/${fd}`);
    if (access(fd) !== 0) return true;
    return readdirSync('/proc/self/fd').map(Number).some((n) => { try { return n !== fd && readlinkSync(`/proc/self/fd/${n}`) === pipe && access(n) !== 0; } catch (error) { return gone(error); } });
  } catch { throw new HostingError('E_KEY_LOCKED', `Could not check file descriptor ${fd} through /proc/self/fd, so it was not read. Pass the passphrase in a regular file (for example 3<passphrase-file), in ${PASSPHRASE} or at the prompt.`); }
}
const READ_TIMEOUT_MS = 30_000;
// Reads up to 1025 bytes (one more than allowed, to detect an overlong passphrase), then closes the descriptor. A pipe or
// socket is read without blocking, so a writer that never closes its end cannot hang the command. The buffer is cleared
// on every failure.
async function readDescriptor(n, info) {
  const buffer = Buffer.alloc(1025); let length = 0;
  const fail = (message) => { buffer.fill(0); return new HostingError('E_KEY_LOCKED', message); };
  const unreadable = `Could not read the passphrase from file descriptor ${n}.`;
  if (info.isFile()) {
    let read;
    try { while (length < buffer.length && (read = readSync(n, buffer, length, buffer.length - length, null)) > 0) length += read; }
    catch { throw fail(unreadable); }
    try { closeSync(n); } catch { throw fail(`Could not close file descriptor ${n} after reading the passphrase.`); }
    return { buffer, length };
  }
  await new Promise((resolve, reject) => {
    let socket = null, timer = null, done = false;
    const finish = (message) => { if (done) return; done = true; clearTimeout(timer); socket?.destroy(); message ? reject(fail(message)) : resolve(); };
    try { socket = new Socket({ fd: n, readable: true, writable: false }); } catch { return finish(unreadable); }
    timer = setTimeout(() => finish(`File descriptor ${n} did not reach end of input within ${READ_TIMEOUT_MS / 1000} seconds. Close the writing end after writing the passphrase.`), READ_TIMEOUT_MS);
    socket.on('data', (chunk) => {
      const count = Math.min(chunk.length, buffer.length - length); chunk.copy(buffer, length, 0, count); length += count; chunk.fill(0);
      if (length === buffer.length) finish();
    });
    socket.once('end', () => finish()); socket.once('error', () => finish(unreadable));
  });
  return { buffer, length };
}
// Never a command-line argument: an inherited file descriptor named in EVOLVE_HOSTING_KEY_PASSPHRASE_FD, then
// EVOLVE_HOSTING_KEY_PASSPHRASE (set for this process only, for example by a secrets tool), then a terminal prompt.
async function passphrase() {
  const fd = process.env[PASSPHRASE_FD], value = process.env[PASSPHRASE];
  delete process.env[PASSPHRASE_FD]; delete process.env[PASSPHRASE];
  if (fd !== undefined) {
    const n = Number(fd);
    requireThat(/^\d{1,4}$/.test(fd) && n > 2, 'E_KEY_LOCKED', `${PASSPHRASE_FD} must name an inherited file descriptor other than stdin, stdout or stderr (3 or higher).`);
    // A number that was not inherited may be one of Node's own descriptors (event queue, internal pipe). Never read or close those.
    let info = null; try { info = fstatSync(n); } catch {}
    requireThat(info && (info.isFIFO() || info.isFile() || info.isSocket()) && !(info.isFIFO() && unsafePipe(n)), 'E_KEY_LOCKED', `File descriptor ${n} is not an inherited pipe, file or socket. Open it for this command (for example 3<passphrase-file) before naming it in ${PASSPHRASE_FD}.`);
    const read = await readDescriptor(n, info), buffer = read.buffer; let length = read.length;
    if (length === buffer.length) { buffer.fill(0); throw new HostingError('E_KEY_LOCKED', 'The passphrase is longer than 1024 bytes.'); }
    if (buffer[length - 1] === 0x0a) length -= buffer[length - 2] === 0x0d ? 2 : 1;
    return buffer.subarray(0, length);
  }
  if (value !== undefined) {
    requireThat(!value.startsWith('evk:'), 'E_KEY_LOCKED', `${PASSPHRASE} holds an unresolved evk: reference, not a passphrase. Run the command through the tool that resolves it.`);
    return Buffer.from(value);
  }
  requireThat(process.stdin.isTTY, 'E_KEY_LOCKED', `The signing key is encrypted. Run in a terminal to type its passphrase, or supply it through ${PASSPHRASE_FD} or ${PASSPHRASE}. A passphrase is never accepted as an argument.`);
  return prompt('Signing key passphrase: ');
}
/** Loads the Ed25519 signing key from a file holding exactly one PEM block. Whether it is encrypted is decided by parsing it,
 * not by its label. An encrypted PKCS#8 key is decrypted in memory only. A plaintext key that other users can access is refused. */
export async function signingKey(path) {
  const pem = await readBounded(path, 16_000);
  const count = (marker) => { let n = 0; for (let i = pem.indexOf(marker); i !== -1; i = pem.indexOf(marker, i + 1)) n++; return n; };
  if (count('-----BEGIN ') !== 1 || count('-----END ') !== 1) { pem.fill(0); throw new HostingError('E_KEY', 'The signing key file must hold exactly one PEM block.'); }
  let key = null;
  try { key = createPrivateKey(pem); }
  catch (error) {
    // An encrypted key read without a passphrase: ERR_MISSING_PASSPHRASE, or an interrupted read with OpenSSL 3.
    if (!['ERR_MISSING_PASSPHRASE', 'ERR_OSSL_CRYPTO_INTERRUPTED_OR_CANCELLED'].includes(error?.code)) { pem.fill(0); throw new HostingError('E_KEY', 'Could not read signing key.'); }
  }
  const encrypted = key === null;
  if (!encrypted && process.platform !== 'win32') {
    const mode = (await lstat(path)).mode & 0o777;
    if (mode & 0o077) { pem.fill(0); throw new HostingError('E_KEY_MODE', `Refusing an unencrypted signing key that other users can access (mode ${mode.toString(8).padStart(4, '0')}). Run chmod 600 on it, or better, encrypt it (see "Signing key" in docs/security.md).`); }
  }
  if (encrypted) {
    let secret = null;
    try {
      secret = await passphrase();
      // A key encrypted with an empty passphrase opens for anyone who can read the file, yet it would skip the mode check.
      requireThat(secret.length > 0, 'E_KEY_LOCKED', 'The passphrase is empty. A key encrypted with an empty passphrase is as open as an unencrypted one; encrypt it again with a real passphrase (see "Signing key" in docs/security.md).');
      key = createPrivateKey({ key: pem, format: 'pem', passphrase: secret });
    }
    catch (error) { throw error instanceof HostingError ? error : new HostingError('E_KEY', 'Could not decrypt the signing key. Check the passphrase.'); }
    finally { secret?.fill(0); pem.fill(0); }
  } else pem.fill(0);
  requireThat(key.asymmetricKeyType === 'ed25519', 'E_KEY', 'An Ed25519 signing key is required.');
  return { key, encrypted };
}
export async function pack(configFile, privatePath, output) {
  const config = await readJSON(configFile, 100_000);
  const { root, include, ...metadata } = config;
  requireThat(typeof root === 'string' && Array.isArray(include) && include.length <= LIMITS.files, 'E_CONFIG', 'Declare a root and an explicit public-file include list.');
  const base = resolve(dirname(configFile), root);
  requireThat(!(await lstat(base)).isSymbolicLink(), 'E_PATH', 'The asset root must not be a symlink.');
  const realBase = await realpath(base), assets = [], files = [];
  for (const path of [...include].sort()) {
    safePath(path);
    let candidate = realBase;
    for (const part of path.split('/')) {
      candidate = join(candidate, part);
      requireThat(!(await lstat(candidate)).isSymbolicLink(), 'E_PATH', 'Asset paths cannot contain symlinks.');
    }
    const data = await readBounded(candidate, LIMITS.file);
    requireThat(!/-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/.test(data.toString('utf8')), 'E_PRIVATE', 'Private key material cannot enter a release.');
    files.push({ path, size: data.length, sha256: sha256(data) }); assets.push({ path, data: data.toString('base64') });
  }
  const manifest = validateManifest({ ...metadata, createdAt: new Date().toISOString(), files });
  const { key, encrypted } = await signingKey(privatePath);
  const envelope = { schema: 'evolve-hosting.bundle.v1', manifest, signature: sign(null, Buffer.from(canonical(manifest)), key).toString('base64'), assets };
  const verified = verifyBundle(envelope, createPublicKey(key).export({ type: 'spki', format: 'pem' }));
  await mkdir(dirname(resolve(output)), { recursive: true });
  await writeFile(output, JSON.stringify(envelope) + '\n', { flag: 'wx', mode: 0o644 });
  return { ...verified, encryptedKey: encrypted };
}
