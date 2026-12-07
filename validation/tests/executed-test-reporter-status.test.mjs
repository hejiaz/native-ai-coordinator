import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import executedTestReporter from '../lib/executed-test-reporter.mjs';

test('executed-test reporter never promotes skipped or todo tests to passed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'executed-test-reporter-status-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'example.test.mjs');
  await writeFile(file, 'test source\n');

  async function* events() {
    yield { type: 'test:pass', data: { file, name: 'skipped test', skip: true, todo: false } };
    yield { type: 'test:pass', data: { file, name: 'todo test', skip: false, todo: true } };
  }

  const results = [];
  for await (const line of executedTestReporter(events())) results.push(JSON.parse(line));

  assert.deepEqual(results.map(({ name, status }) => ({ name, status })), [
    { name: 'skipped test', status: 'skipped' },
    { name: 'todo test', status: 'todo' },
  ]);
});
