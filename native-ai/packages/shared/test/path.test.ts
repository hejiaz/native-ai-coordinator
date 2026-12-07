import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { canonicalDirectory, canonicalExecutable, isWithinRealPath, resolveContained } from '../src/index.ts';

async function fixture(t: TestContext): Promise<string> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'shared-path-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  return base;
}

test('real-path containment keeps missing tail segments in order and follows existing links', async (t) => {
  const base = await fixture(t);
  const root = join(base, 'r');
  await mkdir(join(root, 'b'), { recursive: true });
  await mkdir(join(base, 'outside'));
  await symlink(join(base, 'outside'), join(root, 'link'));

  // `x/b` is missing below the root; reordering its segments would resolve it to the existing `r/b`.
  assert.equal(await isWithinRealPath(join(root, 'b'), join(root, 'x', 'b')), false);
  assert.equal(await isWithinRealPath(join(root, 'b'), join(root, 'b', 'new', 'deeper')), true);
  assert.equal(await isWithinRealPath(root, join(root, 'b')), true);
  // A link inside the root that points outside it is followed, even below it where nothing exists yet.
  assert.equal(await isWithinRealPath(root, join(root, 'link', 'missing')), false);
  assert.equal(await isWithinRealPath(join(base, 'outside'), join(root, 'link', 'missing')), true);
});

test('a contained path resolves below the real root, and to the root itself only when allowed', async (t) => {
  const base = await fixture(t);
  await mkdir(join(base, 'real', 'docs'), { recursive: true });
  await mkdir(join(base, 'outside'));
  await symlink(join(base, 'real'), join(base, 'root'));
  await symlink(join(base, 'real', 'docs'), join(base, 'real', 'alias'));
  await symlink(base, join(base, 'real', 'up'));

  const root = join(base, 'root');
  assert.equal(await resolveContained(root, 'alias/new.md'), join(base, 'real', 'docs', 'new.md'));
  assert.equal(await resolveContained(root, join(root, 'docs')), join(base, 'real', 'docs'));
  assert.equal(await resolveContained(root, 'up/outside/new.md'), undefined);
  assert.equal(await resolveContained(root, ''), undefined);
  assert.equal(await resolveContained(root, '', { allowRoot: true }), join(base, 'real'));
});

test('a canonical directory is the real path of a directory, and anything else is refused by name', async (t) => {
  const base = await fixture(t);
  await mkdir(join(base, 'dir'));
  await symlink(join(base, 'dir'), join(base, 'link'));
  await writeFile(join(base, 'file'), '');
  assert.equal(await canonicalDirectory(join(base, 'link'), 'export destination'), join(base, 'dir'));
  await assert.rejects(canonicalDirectory(join(base, 'file'), 'export destination'), {
    message: 'export destination is not a directory',
  });
});

test('a canonical executable is the real path of an executable file, and anything else is refused', async (t) => {
  const base = await fixture(t);
  await writeFile(join(base, 'tool'), '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(join(base, 'plain'), '', { mode: 0o644 });
  await chmod(join(base, 'plain'), 0o644);
  await symlink(join(base, 'tool'), join(base, 'link'));
  await mkdir(join(base, 'dir'));
  assert.equal(await canonicalExecutable(join(base, 'link'), 'client'), join(base, 'tool'));
  for (const [path, message] of [
    ['relative/tool', 'client path must be absolute'],
    [join(base, 'dir'), 'client is not a regular file'],
    [join(base, 'plain'), 'client is not executable'],
  ]) await assert.rejects(canonicalExecutable(path!, 'client'), { message }, path);
});
