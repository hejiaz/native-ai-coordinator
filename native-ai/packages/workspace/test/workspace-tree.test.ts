import assert from 'node:assert/strict';
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { listWorkspaceTree } from '../src/workspace-tree.ts';

test('lists primary and additional roots without exposing absolute paths or following symlinks', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workspace-tree-'));
  const primary = join(directory, 'primary');
  const additional = join(directory, 'additional');
  await mkdir(join(primary, 'src'), { recursive: true });
  await mkdir(additional, { recursive: true });
  await writeFile(join(primary, 'src', 'index.ts'), 'export {}');
  await writeFile(join(additional, 'notes.md'), '# Notes');
  await symlink(additional, join(primary, 'linked'));

  const tree = await listWorkspaceTree(primary, [additional]);

  assert.deepEqual(tree.roots.map(({ rootId, label }) => ({ rootId, label })), [
    { rootId: 'primary', label: 'Workspace' },
    { rootId: 'additional:1', label: 'Additional root 1' },
  ]);
  assert.deepEqual(tree.roots[0]?.entries, [
    { relativePath: 'src', kind: 'directory' },
    { relativePath: 'src/index.ts', kind: 'file' },
  ]);
  assert.deepEqual(tree.roots[1]?.entries, [
    { relativePath: 'notes.md', kind: 'file' },
  ]);
  assert.equal(tree.roots[0]?.omissions.skippedSymlinks, 1);
  assert.equal(JSON.stringify(tree).includes(directory), false);
});
