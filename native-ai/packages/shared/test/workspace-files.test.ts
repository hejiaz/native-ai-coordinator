import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { folderTopText } from '../src/index.ts';

async function folder(t: TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'shared-workspace-files-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const HEADER = [
  '# The top of this task\'s folder',
  '',
  'What the folder holds at its top, a folder marked with a trailing /. A step is handed any file in the folder, inside ' +
    'a folder too, by naming its path in its inputs.',
  '',
];

// A chat planner is told what the user left in the folder by its top alone: a folder's contents are any file's to name,
// and are found by a step that reads the folder. Hidden entries (the app's own folder, .git) and links are left out.
test('the folder list names the entries at the folder\'s top, each folder with a trailing slash, by name', async (t) => {
  const root = await folder(t);
  await mkdir(join(root, 'data', 'deep'), { recursive: true });
  await writeFile(join(root, 'data', 'deep', 'far.md'), '# Far\n');
  await writeFile(join(root, 'README.md'), '# Questions\n');
  await writeFile(join(root, 'b.txt'), 'b\n');
  await mkdir(join(root, '.native-ai'));
  await writeFile(join(root, '.hidden.md'), 'hidden\n');
  await symlink(join(root, 'README.md'), join(root, 'link.md'));
  assert.equal(await folderTopText(root), [...HEADER, '- README.md', '- b.txt', '- data/', ''].join('\n'));
});

test('the folder list of a folder with nothing at its top says so', async (t) => {
  assert.equal(await folderTopText(await folder(t)), [...HEADER, 'The folder holds nothing at its top.', ''].join('\n'));
});

// The top of a folder can hold any number of entries, so the read stops at a bound and the list says there is more.
test('the folder list names at most 1,000 entries and says when the folder\'s top holds more', async (t) => {
  const root = await folder(t);
  await Promise.all(Array.from({ length: 1_001 }, (_, index) =>
    writeFile(join(root, `${String(index).padStart(4, '0')}.md`), '')));
  const lines = (await folderTopText(root)).split('\n');
  assert.equal(lines.filter((line) => line.startsWith('- ')).length, 1_000);
  assert.deepEqual(lines.slice(-3), ['', 'The folder\'s top holds more than this list names.', '']);
});

// In a synced folder a read of an online-only file downloads it, so the list opens and stats no file: a directory read
// gives each entry's name and kind. Watched through the module's own fs, so any open, read or stat fails here.
test('the folder list opens, reads and stats no file', async (t) => {
  const root = await folder(t);
  await mkdir(join(root, 'data'));
  await writeFile(join(root, 'data', 'inner.md'), '# Inner\n');
  await writeFile(join(root, 'top.md'), '# Top\n');
  const touched: unknown[] = [];
  for (const method of ['open', 'readFile', 'stat', 'lstat'] as const) {
    t.mock.method(fs, method, async (...args: unknown[]) => { touched.push(args[0]); throw new Error('touched'); });
  }
  assert.equal(await folderTopText(root), [...HEADER, '- data/', '- top.md', ''].join('\n'));
  assert.deepEqual(touched, []);
});
