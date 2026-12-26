import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
const read = (path) => readFile(new URL('../' + path, import.meta.url), 'utf8');

test('the README and the security guide name the same key files, in one sequence that never uses a deleted file', async () => {
  const readme = await read('README.md'), security = await read('docs/security.md');
  const keygen = readme.match(/ keygen --private (\S+) --public (\S+)/), files = new Set([keygen[1], keygen[2]]);
  // Follow the guide's "encrypt the key keygen wrote" steps from the files keygen created.
  const steps = security.match(/```sh\n(umask 077\nopenssl pkcs8 [\s\S]*?)```/)[1].trim().split('\n');
  for (const line of steps) {
    for (const [, path] of line.matchAll(/ (?:-in|--key) (\S+)/g)) assert.ok(files.has(path), `${line}: ${path} does not exist at this step`);
    if (line.startsWith('openssl ')) files.add(line.match(/ -out (\S+)/)[1]);
    if (line.startsWith('shred -u ')) assert.ok(files.delete(line.slice('shred -u '.length)), line);
    const move = line.match(/^mv (\S+) (\S+)$/); if (move) { assert.ok(files.delete(move[1]), line); files.add(move[2]); }
  }
  for (const [, path] of readme.matchAll(/ pack .*--key (\S+)/g)) assert.ok(files.has(path), `README pack --key ${path} does not exist after the guide's steps`);
  assert.match(security, /shell history/, 'the guide warns against typing the passphrase variable on a command line');
});
