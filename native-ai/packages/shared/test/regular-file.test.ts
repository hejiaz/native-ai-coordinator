import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { readOwnerOnlyFile, sha256, sha256File } from '../src/index.ts';
import { makeFifo, settledOn } from './fifo-support.ts';

test('a file hash refuses a link and a FIFO without waiting on a writer', async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, 'target.txt'), 'bytes');
  await symlink(join(root, 'target.txt'), join(root, 'link.txt'));
  const fifo = makeFifo(join(root, 'fifo'));
  assert.equal(await sha256File(join(root, 'target.txt')), sha256('bytes'));
  await assert.rejects(sha256File(join(root, 'link.txt')));
  assert.equal(await settledOn(fifo, sha256File(fifo)), 'refused');
});

test('an owner-only read refuses a FIFO without waiting on a writer', async (t) => {
  const fifo = makeFifo(join(await fixture(t), 'fifo'), 0o600);
  assert.equal(await settledOn(fifo, readOwnerOnlyFile(fifo)), 'refused');
});

async function fixture(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-regular-file-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
