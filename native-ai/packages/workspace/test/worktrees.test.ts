import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

import { WorktreeManager } from '../src/worktrees.ts';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return result.stdout.trim();
}

async function repository(): Promise<{ root: string; repo: string; baseline: string }> {
  const root = await fs.mkdtemp(join(tmpdir(), 'native-ai-worktrees-'));
  const repo = join(root, 'repo');
  await fs.mkdir(repo);
  await git(repo, ['init', '--quiet']);
  await git(repo, ['config', 'user.name', 'Native AI Tests']);
  await git(repo, ['config', 'user.email', 'native-ai-tests@example.invalid']);
  await fs.writeFile(join(repo, 'base.txt'), 'base\n');
  await git(repo, ['add', '--', 'base.txt']);
  await git(repo, ['commit', '--quiet', '-m', 'base']);
  return { root, repo, baseline: await git(repo, ['rev-parse', 'HEAD']) };
}

async function commitFile(worktree: string, file: string, contents: string): Promise<string> {
  await fs.writeFile(join(worktree, file), contents);
  await git(worktree, ['add', '--', file]);
  await git(worktree, ['commit', '--quiet', '-m', `add ${file}`]);
  return git(worktree, ['rev-parse', 'HEAD']);
}

test('worktree creation is opt-in, baseline-pinned, and refuses tracked or staged dirt', async (t) => {
  const fixture = await repository();
  t.after(() => fs.rm(fixture.root, { recursive: true, force: true }));
  const manager = new WorktreeManager(fixture.repo);
  const worktreePath = join(fixture.root, 'worker');

  await assert.rejects(
    () => manager.create({
      purpose: 'ordinary_research' as 'overlapping_version_controlled_edits',
      worktreeId: 'worker', baseline: fixture.baseline, worktreePath,
    }),
    /overlapping version-controlled edits/,
  );
  await assert.rejects(
    () => manager.create({
      purpose: 'overlapping_version_controlled_edits', worktreeId: 'worker', baseline: '', worktreePath,
    }),
    /baseline/,
  );

  await fs.writeFile(join(fixture.repo, 'base.txt'), 'dirty\n');
  await assert.rejects(
    () => manager.create({
      purpose: 'overlapping_version_controlled_edits', worktreeId: 'worker',
      baseline: fixture.baseline, worktreePath,
    }),
    /tracked or staged changes/,
  );
  await fs.writeFile(join(fixture.repo, 'base.txt'), 'base\n');

  const created = await manager.create({
    purpose: 'overlapping_version_controlled_edits',
    worktreeId: 'worker',
    baseline: fixture.baseline,
    worktreePath,
  });
  assert.equal(created.baselineCommit, fixture.baseline);
  assert.equal(created.worktreePath, await fs.realpath(worktreePath));
  assert.equal(await git(worktreePath, ['rev-parse', 'HEAD']), fixture.baseline);
});

test('integration requires clean source and target state and cleanup refuses unpublished work', async (t) => {
  const fixture = await repository();
  t.after(() => fs.rm(fixture.root, { recursive: true, force: true }));
  const manager = new WorktreeManager(fixture.repo);
  const worktreePath = join(fixture.root, 'worker');
  const created = await manager.create({
    purpose: 'overlapping_version_controlled_edits',
    worktreeId: 'worker',
    baseline: fixture.baseline,
    worktreePath,
  });

  await fs.writeFile(join(worktreePath, 'base.txt'), 'dirty source\n');
  await assert.rejects(
    () => manager.integrate({
      worktreePath,
      baselineCommit: created.baselineCommit,
      resultCommit: fixture.baseline,
    }),
    /uncommitted or untracked work/,
  );
  await fs.writeFile(join(worktreePath, 'base.txt'), 'base\n');

  await fs.writeFile(join(worktreePath, 'untracked.txt'), 'draft\n');
  await assert.rejects(
    () => manager.cleanup({ worktreePath, publishedCommit: fixture.baseline, activeSessionIds: [] }),
    /uncommitted or untracked work/,
  );
  await fs.rm(join(worktreePath, 'untracked.txt'));

  const resultCommit = await commitFile(worktreePath, 'result.txt', 'result\n');
  await assert.rejects(
    () => manager.cleanup({ worktreePath, publishedCommit: resultCommit, activeSessionIds: [] }),
    /not published in the target repository/,
  );

  await fs.writeFile(join(fixture.repo, 'base.txt'), 'dirty target\n');
  await assert.rejects(
    () => manager.integrate({
      worktreePath,
      baselineCommit: created.baselineCommit,
      resultCommit,
    }),
    /tracked or staged changes/,
  );
  await fs.writeFile(join(fixture.repo, 'base.txt'), 'base\n');

  const integrated = await manager.integrate({
    worktreePath,
    baselineCommit: created.baselineCommit,
    resultCommit,
  });
  assert.equal(integrated.resultCommit, resultCommit);
  assert.equal(await fs.readFile(join(fixture.repo, 'result.txt'), 'utf8'), 'result\n');

  await assert.rejects(
    () => manager.cleanup({
      worktreePath,
      publishedCommit: resultCommit,
      activeSessionIds: ['native-session-continuing'],
    }),
    /continuing native sessions/,
  );
  assert.equal(await fs.stat(worktreePath).then(() => true, () => false), true);

  await manager.cleanup({ worktreePath, publishedCommit: resultCommit, activeSessionIds: [] });
  assert.equal(await fs.stat(worktreePath).then(() => true, () => false), false);
});

test('independent integrations are serialized and both committed results are preserved', async (t) => {
  const fixture = await repository();
  t.after(() => fs.rm(fixture.root, { recursive: true, force: true }));
  const managerA = new WorktreeManager(fixture.repo);
  const managerB = new WorktreeManager(fixture.repo);
  const pathA = join(fixture.root, 'worker-a');
  const pathB = join(fixture.root, 'worker-b');
  const a = await managerA.create({
    purpose: 'overlapping_version_controlled_edits',
    worktreeId: 'worker-a',
    baseline: fixture.baseline,
    worktreePath: pathA,
  });
  const b = await managerB.create({
    purpose: 'overlapping_version_controlled_edits',
    worktreeId: 'worker-b',
    baseline: fixture.baseline,
    worktreePath: pathB,
  });
  const commitA = await commitFile(pathA, 'a.txt', 'a\n');
  const commitB = await commitFile(pathB, 'b.txt', 'b\n');

  await Promise.all([
    managerA.integrate({ worktreePath: pathA, baselineCommit: a.baselineCommit, resultCommit: commitA }),
    managerB.integrate({ worktreePath: pathB, baselineCommit: b.baselineCommit, resultCommit: commitB }),
  ]);

  assert.equal(await fs.readFile(join(fixture.repo, 'a.txt'), 'utf8'), 'a\n');
  assert.equal(await fs.readFile(join(fixture.repo, 'b.txt'), 'utf8'), 'b\n');
  await managerA.cleanup({ worktreePath: pathA, publishedCommit: commitA, activeSessionIds: [] });
  await managerB.cleanup({ worktreePath: pathB, publishedCommit: commitB, activeSessionIds: [] });
});

test('a hook that never returns fails its integration and frees the repository for the next', { timeout: 30_000 },
  async (t) => {
    const fixture = await repository();
    t.after(() => fs.rm(fixture.root, { recursive: true, force: true }));
    const manager = new WorktreeManager(fixture.repo, { gitTimeoutMs: 1_000 });
    const hook = join(fixture.repo, '.git', 'hooks', 'pre-merge-commit');
    await fs.writeFile(hook, '#!/bin/sh\nsleep 60\n', { mode: 0o755 });
    const worktrees = await Promise.all(['worker-a', 'worker-b'].map(async (worktreeId) => {
      const worktreePath = join(fixture.root, worktreeId);
      const { baselineCommit } = await manager.create({
        purpose: 'overlapping_version_controlled_edits', worktreeId, baseline: fixture.baseline, worktreePath,
      });
      return { worktreePath, baselineCommit, resultCommit: await commitFile(worktreePath, `${worktreeId}.txt`, 'x\n') };
    }));
    const hung = await Promise.race([
      manager.integrate(worktrees[0]!).then(() => 'integrated', (error: Error) => error.message),
      new Promise((resolve) => setTimeout(resolve, 10_000, 'still waiting on the hook')),
    ]);
    assert.match(String(hung), /did not finish/);
    await fs.rm(hook);
    const next = await manager.integrate(worktrees[1]!);
    assert.equal(await fs.readFile(join(fixture.repo, 'worker-b.txt'), 'utf8'), 'x\n');
    assert.equal(next.targetCommit, await git(fixture.repo, ['rev-parse', 'HEAD']));
  });

test('a conflicting integration restores the clean target and leaves the worktree intact', async (t) => {
  const fixture = await repository();
  t.after(() => fs.rm(fixture.root, { recursive: true, force: true }));
  const manager = new WorktreeManager(fixture.repo);
  const worktreePath = join(fixture.root, 'worker');
  const created = await manager.create({
    purpose: 'overlapping_version_controlled_edits',
    worktreeId: 'worker',
    baseline: fixture.baseline,
    worktreePath,
  });
  const resultCommit = await commitFile(worktreePath, 'base.txt', 'worker version\n');
  await fs.writeFile(join(fixture.repo, 'base.txt'), 'target version\n');
  await git(fixture.repo, ['add', '--', 'base.txt']);
  await git(fixture.repo, ['commit', '--quiet', '-m', 'target version']);

  await assert.rejects(
    () => manager.integrate({
      worktreePath,
      baselineCommit: created.baselineCommit,
      resultCommit,
    }),
    /integration failed/,
  );
  assert.equal(await fs.readFile(join(fixture.repo, 'base.txt'), 'utf8'), 'target version\n');
  assert.equal(await git(fixture.repo, ['status', '--porcelain=v1']), '');
  assert.equal(await fs.stat(worktreePath).then(() => true, () => false), true);
});

test('integration rejects a real result commit that does not descend from the declared baseline', async (t) => {
  const fixture = await repository();
  t.after(() => fs.rm(fixture.root, { recursive: true, force: true }));
  const manager = new WorktreeManager(fixture.repo);
  const worktreePath = join(fixture.root, 'worker');
  await manager.create({
    purpose: 'overlapping_version_controlled_edits',
    worktreeId: 'worker',
    baseline: fixture.baseline,
    worktreePath,
  });
  const resultCommit = await commitFile(worktreePath, 'result.txt', 'result\n');
  await fs.writeFile(join(fixture.repo, 'target.txt'), 'target\n');
  await git(fixture.repo, ['add', '--', 'target.txt']);
  await git(fixture.repo, ['commit', '--quiet', '-m', 'new declared baseline']);
  const unrelatedBaseline = await git(fixture.repo, ['rev-parse', 'HEAD']);

  await assert.rejects(
    () => manager.integrate({ worktreePath, baselineCommit: unrelatedBaseline, resultCommit }),
    /does not descend from the explicit baseline/,
  );
  assert.equal(await git(fixture.repo, ['rev-parse', 'HEAD']), unrelatedBaseline);
  assert.equal(await git(fixture.repo, ['status', '--porcelain=v1']), '');
});
