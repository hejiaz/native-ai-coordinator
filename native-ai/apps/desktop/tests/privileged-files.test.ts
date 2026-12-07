import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { InternalExportPlan, InternalFileAuthority } from '../main/coordinator/internal-contracts.ts';
import { executeExport, readFilePreview } from '../main/privileged/files.ts';

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-files-source-'));
  const destination = await mkdtemp(join(tmpdir(), 'native-ai-files-destination-'));
  t.after(() => Promise.all([
    rm(root, { recursive: true, force: true }),
    rm(destination, { recursive: true, force: true }),
  ]));
  return { root, destination };
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function exportPlan(files: InternalFileAuthority[]): InternalExportPlan {
  return {
    workspaceId: 'workspace:1',
    revision: 1,
    files,
    manifest: {
      schemaVersion: 1, workspaceId: 'workspace:1', taskIds: ['task:a', 'task:b'], sessionIds: [],
      artifacts: files.map(({ artifactId, relativePath, revisionHash, worktreeId, baseCommit }) => ({
        artifactId, relativePath, revisionHash, ...(worktreeId ? { worktreeId, baseCommit } : {}),
      })),
    },
    excludedSensitiveEntries: [],
  };
}

test('export copies one file attached to several tasks once and lists every artifact', async (t) => {
  const { root, destination } = await fixture(t);
  await writeFile(join(root, 'notes.md'), '# notes\n');
  const shared = {
    workspaceId: 'workspace:1', workspaceRoot: root, absolutePath: join(root, 'notes.md'),
    relativePath: 'notes.md', revisionHash: sha256('# notes\n'),
  };
  const plan = exportPlan([
    { ...shared, artifactId: 'artifact:task-a' },
    { ...shared, artifactId: 'artifact:task-b' },
  ]);

  const name = await executeExport(plan, destination);

  assert.deepEqual(await readdir(join(destination, name, 'files')), ['notes.md']);
  assert.equal(await readFile(join(destination, name, 'files', 'notes.md'), 'utf8'), '# notes\n');
  const manifest = JSON.parse(await readFile(join(destination, name, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.artifacts.map(({ artifactId }: { artifactId: string }) => artifactId),
    ['artifact:task-a', 'artifact:task-b']);
});

test('export keeps a worktree copy apart from the workspace-root file at the same relative path', async (t) => {
  const { root, destination } = await fixture(t);
  const worktree = join(root, '.worktree');
  await mkdir(worktree);
  await writeFile(join(root, 'result.md'), 'root\n');
  await writeFile(join(worktree, 'result.md'), 'worktree\n');
  const plan = exportPlan([
    {
      workspaceId: 'workspace:1', artifactId: 'artifact:root', workspaceRoot: root,
      absolutePath: join(root, 'result.md'), relativePath: 'result.md', revisionHash: sha256('root\n'),
    },
    {
      workspaceId: 'workspace:1', artifactId: 'artifact:worktree', workspaceRoot: worktree,
      absolutePath: join(worktree, 'result.md'), relativePath: 'result.md', revisionHash: sha256('worktree\n'),
      worktreeId: 'worktree:1', baseCommit: 'a'.repeat(40),
    },
  ]);

  const name = await executeExport(plan, destination);

  assert.equal(await readFile(join(destination, name, 'files', 'result.md'), 'utf8'), 'root\n');
  assert.equal(
    await readFile(join(destination, name, 'worktrees', encodeURIComponent('worktree:1'), 'result.md'), 'utf8'),
    'worktree\n',
  );
});

test('export rejects two revisions of one checkout path with a clear error and leaves nothing behind', async (t) => {
  const { root, destination } = await fixture(t);
  await writeFile(join(root, 'notes.md'), 'current\n');
  const shared = {
    workspaceId: 'workspace:1', workspaceRoot: root, absolutePath: join(root, 'notes.md'), relativePath: 'notes.md',
  };
  const plan = exportPlan([
    { ...shared, artifactId: 'artifact:current', revisionHash: sha256('current\n') },
    { ...shared, artifactId: 'artifact:older', revisionHash: sha256('older\n') },
  ]);

  await assert.rejects(executeExport(plan, destination), /conflicting revisions for notes\.md/);
  assert.deepEqual(await readdir(destination), []);
});

test('a large text preview keeps every character, a multi-byte one past 1 MiB included', async (t) => {
  const { root } = await fixture(t);
  const path = join(root, 'large.md');
  // 1 MiB - 1 ASCII bytes, then a 3-byte character that straddles 1 MiB.
  await writeFile(path, `${'a'.repeat(1024 * 1024 - 1)}中tail`);

  const preview = await readFilePreview(path, 'artifact:large', 3);

  assert.equal(preview.mediaType, 'markdown');
  assert.equal(preview.content, `${'a'.repeat(1024 * 1024 - 1)}中tail`);
});

test('text preview still rejects genuinely invalid UTF-8', async (t) => {
  const { root } = await fixture(t);
  const largePath = join(root, 'invalid-large.txt');
  await writeFile(largePath, Buffer.concat([Buffer.from([0xff]), Buffer.alloc(1024 * 1024, 0x61)]));
  const wholePath = join(root, 'invalid.txt');
  await writeFile(wholePath, Buffer.from([0x61, 0xe4, 0xb8]));

  assert.equal((await readFilePreview(largePath, 'artifact:invalid-large', 1)).mediaType, 'unsupported');
  assert.equal((await readFilePreview(wholePath, 'artifact:invalid', 1)).mediaType, 'unsupported');
});
