import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
const workflow = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');

test('CI installs dependencies without lifecycle scripts and does not keep the checkout token', () => {
  const installs = workflow.match(/\bnpm (?:ci|install|i)\b.*$/gm) ?? [];
  assert.ok(installs.length > 0);
  for (const line of installs) assert.match(line, /--ignore-scripts/, line);
  const checkouts = workflow.split(/\n\s*- /).filter((step) => step.includes('actions/checkout@'));
  assert.ok(checkouts.length > 0);
  for (const step of checkouts) assert.match(step, /\n\s+persist-credentials: false\s*(\n|$)/);
});
