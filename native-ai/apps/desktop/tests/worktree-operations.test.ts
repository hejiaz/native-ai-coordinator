import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

import { CoordinatorDatabase } from '@native-ai/coordinator';
import { sha256, type NativeSessionRecord, type WorktreeRecord } from '@native-ai/shared';

import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import {
  createAssignmentWorktree,
  integrateAssignmentWorktree,
  removeAssignmentWorktree,
  worktreesRevision,
} from '../main/coordinator/worktree-operations.ts';
import { assignmentAuthority, taskAuthority } from './canonical-fixtures.ts';

const git = promisify(execFile);
const AT = '2026-09-19T00:00:00.000Z';

test('desktop worktree operations preserve assignment identity through create, integration, and cleanup', async (t) => {
  const { database, userDataDir, repository, baseline } = await queuedWorktreeAssignment(t, 'native-ai-product-worktree-');

  // Fail-closed optimistic-concurrency guard: create must reject a stale/mismatched
  // expectedRevision (no worktrees exist yet, so the current revision is 0) and leave
  // no worktree behind, before the matching revision (0) is allowed through.
  await assert.rejects(
    () => createAssignmentWorktree({
      database, userDataDir, workspaceId: 'workspace:one', assignmentId: 'assignment:one',
      worktreeId: 'worktree:one', baseline, expectedRevision: 1,
    }),
    /worktree revision conflict: expected 1, current 0/,
  );
  assert.deepEqual(await database.listWorktrees('workspace:one'), []);

  // The workspace's worktree folder is made owner-only before a worktree is created in it.
  const parent = join(userDataDir, 'worktrees', sha256('workspace:one').slice(0, 24));
  await mkdir(parent, { recursive: true });
  await chmod(parent, 0o755);
  const created = await createAssignmentWorktree({
    database, userDataDir, workspaceId: 'workspace:one', assignmentId: 'assignment:one',
    worktreeId: 'worktree:one', baseline, expectedRevision: 0,
  });
  assert.equal(dirname(created.worktree.rootPath), parent);
  assert.equal((await stat(parent)).mode & 0o777, 0o700);
  assert.equal(created.worktree.baselineCommit, baseline);
  assert.equal(created.worktree.assignmentId, 'assignment:one');
  await writeFile(join(created.worktree.rootPath, 'result.txt'), 'result\n');
  await runGit(created.worktree.rootPath, ['add', '--', 'result.txt']);
  await runGit(created.worktree.rootPath, ['commit', '--quiet', '-m', 'result']);
  const resultCommit = await runGit(created.worktree.rootPath, ['rev-parse', 'HEAD']);

  // A stale expectedRevision must block integration before it mutates worktree state:
  // the worktree stays 'active' and the guard fires with the matching revision alone.
  await assert.rejects(
    () => integrateAssignmentWorktree({
      database, workspaceId: 'workspace:one', worktreeId: 'worktree:one', resultCommit,
      expectedRevision: created.revision + 1,
    }),
    /worktree revision conflict/,
  );
  assert.equal((await database.listWorktrees('workspace:one'))[0]?.state, 'active');

  const integrated = await integrateAssignmentWorktree({
    database, workspaceId: 'workspace:one', worktreeId: 'worktree:one', resultCommit,
    expectedRevision: created.revision,
  });
  assert.equal(integrated.worktree.state, 'integrated');
  assert.equal(await readFile(join(repository, 'result.txt'), 'utf8'), 'result\n');

  // Removal is equally fail-closed: a mismatched expectedRevision is rejected and the
  // integrated worktree is preserved, before the matching revision permits cleanup.
  await assert.rejects(
    () => removeAssignmentWorktree({
      database, userDataDir, workspaceId: 'workspace:one', worktreeId: 'worktree:one',
      expectedRevision: integrated.revision + 1,
    }),
    /worktree revision conflict/,
  );
  assert.equal((await database.listWorktrees('workspace:one'))[0]?.state, 'integrated');

  const removed = await removeAssignmentWorktree({
    database, userDataDir, workspaceId: 'workspace:one', worktreeId: 'worktree:one',
    expectedRevision: integrated.revision,
  });
  assert.equal(removed.worktree.state, 'removed');
  await assert.rejects(() => stat(created.worktree.rootPath), { code: 'ENOENT' });
  assert.equal((await database.listWorktrees('workspace:one'))[0]?.resultCommit, resultCommit);
});

test('Remove discards an unmerged working copy once its session is closed, and never while a session works in it',
  async (t) => {
    const { database, userDataDir, repository, baseline } = await queuedWorktreeAssignment(t, 'native-ai-discard-');
    const created = await createAssignmentWorktree({
      database, userDataDir, workspaceId: 'workspace:one', assignmentId: 'assignment:one',
      worktreeId: 'worktree:one', baseline, expectedRevision: 0,
    });
    const checkout = created.worktree.rootPath;
    // Work never merged: a commit, an edit and a new file.
    await writeFile(join(checkout, 'result.txt'), 'result\n');
    await runGit(checkout, ['add', '--', 'result.txt']);
    await runGit(checkout, ['commit', '--quiet', '-m', 'result']);
    await writeFile(join(checkout, 'base.txt'), 'edited\n');
    await writeFile(join(checkout, 'draft.txt'), 'draft\n');
    assert.ok((await runGit(repository, ['worktree', 'list', '--porcelain'])).includes(checkout));
    await database.putSession('workspace:one', workerSession('session:one'));
    const assignment = (await database.readAssignment('assignment:one'))!;
    await database.putAssignment({ ...assignment, sessionId: 'session:one', state: 'running', updatedAt: AT });

    await assert.rejects(removeWorktree(database, 'worktree:one', userDataDir), /continuing native sessions/);
    assert.equal((await database.listWorktrees('workspace:one'))[0]?.state, 'active', 'it can still be merged');
    assert.equal(await readFile(join(checkout, 'draft.txt'), 'utf8'), 'draft\n');

    const open = (await database.readSession('session:one'))!;
    await database.closeSession('session:one', open.updatedAt, '2026-09-19T00:01:00.000Z');
    const removed = await removeWorktree(database, 'worktree:one', userDataDir);
    assert.equal(removed.worktree.state, 'removed');
    await assert.rejects(() => stat(checkout), { code: 'ENOENT' });
    assert.equal((await runGit(repository, ['worktree', 'list', '--porcelain'])).includes(checkout), false,
      'its Git entry goes with it');
    assert.equal(await runGit(repository, ['rev-parse', 'HEAD']), baseline, 'nothing was merged');
    assert.equal(await runGit(repository, ['status', '--porcelain']), '');
  });

test('Remove discards a copy whose folder is already gone, with or without its Git entry, but neither a copy being '
  + 'merged nor the repository a record names', async (t) => {
  const { database, userDataDir, repository, baseline } = await queuedWorktreeAssignment(t, 'native-ai-discard-gone-');
  const created = await createAssignmentWorktree({
    database, userDataDir, workspaceId: 'workspace:one', assignmentId: 'assignment:one',
    worktreeId: 'worktree:one', baseline, expectedRevision: 0,
  });
  const checkout = created.worktree.rootPath;
  await database.putWorktree({ ...created.worktree, state: 'integrating', updatedAt: AT });
  assert.equal((await removeWorktree(database, 'worktree:one', userDataDir)).worktree.state, 'integrating',
    'Remove leaves a copy being merged to its merge');
  assert.equal((await stat(checkout)).isDirectory(), true);

  await database.putWorktree({ ...created.worktree, state: 'cleanup_blocked', updatedAt: AT });
  await rm(checkout, { recursive: true, force: true });
  assert.ok((await runGit(repository, ['worktree', 'list', '--porcelain'])).includes(checkout), 'its entry stays');
  assert.equal((await removeWorktree(database, 'worktree:one', userDataDir)).worktree.state, 'removed');
  assert.equal((await runGit(repository, ['worktree', 'list', '--porcelain'])).includes(checkout), false);

  // Git already pruned the entry of a copy whose folder went: nothing of it is left, so Remove finishes.
  const assignment = (await database.readAssignment('assignment:one'))!;
  await database.putAssignment({
    ...assignment, assignmentId: 'assignment:three', deliveryFingerprint: 'fingerprint:three', worktreeId: undefined,
  });
  const pruned = await createAssignmentWorktree({
    database, userDataDir, workspaceId: 'workspace:one', assignmentId: 'assignment:three', worktreeId: 'worktree:three',
    baseline, expectedRevision: worktreesRevision(await database.listWorktrees('workspace:one')),
  });
  await rm(pruned.worktree.rootPath, { recursive: true, force: true });
  await runGit(repository, ['worktree', 'prune']);
  assert.equal((await removeWorktree(database, 'worktree:three', userDataDir)).worktree.state, 'removed');

  // A record naming the repository itself is refused, and the repository is left as it was.
  await database.putAssignment({
    ...assignment, assignmentId: 'assignment:two', deliveryFingerprint: 'fingerprint:two', worktreeId: undefined,
  });
  await database.putWorktree({
    ...created.worktree, worktreeId: 'worktree:two', assignmentId: 'assignment:two', rootPath: repository,
    state: 'active',
  });
  await assert.rejects(removeWorktree(database, 'worktree:two', userDataDir));
  assert.equal(await readFile(join(repository, 'base.txt'), 'utf8'), 'base\n');
  assert.equal((await database.listWorktrees('workspace:one')).find(({ worktreeId }) =>
    worktreeId === 'worktree:two')?.state, 'active');
});

test('Remove on a merged copy changed since its merge keeps it and marks it cleanup-blocked, and the discard asked '
  + 'about then takes it away', async (t) => {
  const { database, userDataDir, repository, baseline } = await queuedWorktreeAssignment(t, 'native-ai-merged-dirty-');
  const created = await createAssignmentWorktree({
    database, userDataDir, workspaceId: 'workspace:one', assignmentId: 'assignment:one',
    worktreeId: 'worktree:one', baseline, expectedRevision: 0,
  });
  const checkout = created.worktree.rootPath;
  await writeFile(join(checkout, 'result.txt'), 'result\n');
  await runGit(checkout, ['add', '--', 'result.txt']);
  await runGit(checkout, ['commit', '--quiet', '-m', 'result']);
  const resultCommit = await runGit(checkout, ['rev-parse', 'HEAD']);
  await integrateAssignmentWorktree({
    database, workspaceId: 'workspace:one', worktreeId: 'worktree:one', resultCommit,
    expectedRevision: created.revision,
  });
  // Work done after the merge: Git isolation removes a merged copy without asking, so this Remove must not lose it.
  await writeFile(join(checkout, 'after-merge.txt'), 'draft\n');

  await assert.rejects(removeWorktree(database, 'worktree:one', userDataDir), /uncommitted or untracked work/);
  assert.equal(await readFile(join(checkout, 'after-merge.txt'), 'utf8'), 'draft\n');
  assert.equal((await database.listWorktrees('workspace:one'))[0]?.state, 'cleanup_blocked');

  assert.equal((await removeWorktree(database, 'worktree:one', userDataDir)).worktree.state, 'removed');
  await assert.rejects(() => stat(checkout), { code: 'ENOENT' });
  assert.equal((await runGit(repository, ['worktree', 'list', '--porcelain'])).includes(checkout), false);
  assert.equal(await readFile(join(repository, 'result.txt'), 'utf8'), 'result\n', 'the merged result stays');
});

test('Discard deletes a copy its repository no longer knows, or whose repository is gone, itself, so its task can '
  + 'be deleted, but never while its session works in it', async (t) => {
  const fixture = await queuedWorktreeAssignment(t, 'native-ai-discard-orphan-');
  const { database, userDataDir, repository } = fixture;
  const kept = await addCopy(fixture, 'one');
  const forgotten = await addCopy(fixture, 'two');
  await writeFile(join(kept.rootPath, 'draft.txt'), 'draft\n');
  await writeFile(join(forgotten.rootPath, 'draft.txt'), 'draft\n');

  // Git forgets a checkout whose folder stays, so `git worktree remove` cannot take it.
  await rm(join(repository, '.git', 'worktrees', basename(forgotten.rootPath)), { recursive: true });
  assert.equal((await runGit(repository, ['worktree', 'list', '--porcelain'])).includes(forgotten.rootPath), false);
  assert.equal((await removeWorktree(database, 'worktree:two', userDataDir)).worktree.state, 'removed');
  await assert.rejects(() => stat(forgotten.rootPath), { code: 'ENOENT' });

  // The repository folder is deleted while a session still works in the other copy.
  await database.putSession('workspace:one', workerSession('session:one'));
  const assignment = (await database.readAssignment('assignment:one'))!;
  await database.putAssignment({ ...assignment, sessionId: 'session:one', state: 'running', updatedAt: AT });
  await rm(repository, { recursive: true, force: true });
  await assert.rejects(removeWorktree(database, 'worktree:one', userDataDir), /continuing native sessions/);
  assert.equal(await readFile(join(kept.rootPath, 'draft.txt'), 'utf8'), 'draft\n');
  assert.equal(await copyState(database, 'worktree:one'), 'active');

  const open = (await database.readSession('session:one'))!;
  await database.closeSession('session:one', open.updatedAt, '2026-09-19T00:01:00.000Z');
  assert.equal((await removeWorktree(database, 'worktree:one', userDataDir)).worktree.state, 'removed');
  await assert.rejects(() => stat(kept.rootPath), { code: 'ENOENT' });
  const preview = await database.previewWorkspaceDeletion('workspace:one', 'task:one');
  assert.deepEqual(preview.blockers.filter((blocker) => blocker.includes('working cop')), []);
});

test('Discard deletes a copy itself only inside the app\'s own folder for copies, and one Git knows goes through Git '
  + 'alone', async (t) => {
  const fixture = await queuedWorktreeAssignment(t, 'native-ai-discard-contained-');
  const { database, userDataDir, repository } = fixture;
  const locked = await addCopy(fixture, 'one');

  // Git refuses to remove a locked checkout without a second force; nothing deletes it around Git.
  await runGit(repository, ['worktree', 'lock', '--', locked.rootPath]);
  await assert.rejects(removeWorktree(database, 'worktree:one', userDataDir), /locked/);
  assert.equal((await stat(locked.rootPath)).isDirectory(), true);
  assert.ok((await runGit(repository, ['worktree', 'list', '--porcelain'])).includes(locked.rootPath));
  assert.equal(await copyState(database, 'worktree:one'), 'active');

  // With the repository gone, a record naming a folder outside the app's own for copies is refused, and nothing is
  // deleted: one elsewhere, one through a link inside it, one elsewhere under app data, and that folder itself.
  const outside = join(dirname(userDataDir), 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'keep.txt'), 'keep\n');
  const appData = join(userDataDir, 'kept');
  await mkdir(appData);
  await writeFile(join(appData, 'keep.txt'), 'keep\n');
  const copies = dirname(locked.rootPath);
  const link = join(copies, 'link');
  await symlink(outside, link);
  await rm(repository, { recursive: true, force: true });
  for (const [n, rootPath] of [['two', outside], ['three', link], ['four', appData], ['five', copies]] as const) {
    await queueAssignment(database, n);
    await database.putWorktree({ ...locked, worktreeId: `worktree:${n}`, assignmentId: `assignment:${n}`, rootPath });
    await assert.rejects(removeWorktree(database, `worktree:${n}`, userDataDir), /outside the app's own folder/);
    assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'keep\n');
    assert.equal(await readFile(join(appData, 'keep.txt'), 'utf8'), 'keep\n');
    assert.equal(await readFile(join(locked.rootPath, 'base.txt'), 'utf8'), 'base\n');
    assert.equal(await copyState(database, `worktree:${n}`), 'active');
  }
  assert.equal((await lstat(link)).isSymbolicLink(), true);

  // The locked copy, its repository gone, lies in the app's own folder, which deletes it.
  assert.equal((await removeWorktree(database, 'worktree:one', userDataDir)).worktree.state, 'removed');
  await assert.rejects(() => stat(locked.rootPath), { code: 'ENOENT' });
});

test('Remove, Merge and a copy\'s first session never overlap on one copy, and another copy goes on meanwhile',
  async (t) => {
    const fixture = await queuedWorktreeAssignment(t, 'native-ai-copy-held-');
    const { database, userDataDir, repository, baseline } = fixture;
    const merged = await addCopy(fixture, 'one');
    await addCopy(fixture, 'two');
    const resultCommit = await commitResult(merged.rootPath);

    // The merge stops in a Git hook until the test lets it finish.
    const hooks = join(dirname(userDataDir), 'hooks');
    const [started, release] = [join(hooks, 'started'), join(hooks, 'release')];
    await mkdir(hooks);
    await writeFile(join(hooks, 'pre-merge-commit'), [
      '#!/bin/sh', `: > '${started}'`, 'i=0',
      `while [ ! -e '${release}' ] && [ "$i" -lt 1500 ]; do sleep 0.02; i=$((i + 1)); done`, '',
    ].join('\n'), { mode: 0o755 });
    await runGit(repository, ['config', 'core.hooksPath', hooks]);
    t.after(() => writeFile(release, '').catch(() => undefined));
    const merging = integrate(database, 'worktree:one', resultCommit);
    merging.catch(() => undefined);
    await waitForFile(started);

    // Remove leaves the copy being merged alone and says so, and a second Merge is refused.
    assert.equal((await removeWorktree(database, 'worktree:one', userDataDir)).worktree.state, 'integrating');
    assert.equal((await stat(merged.rootPath)).isDirectory(), true);
    await assert.rejects(integrate(database, 'worktree:one', resultCommit), /already being merged/);
    // Another copy is not held up by this one's merge.
    assert.equal((await removeWorktree(database, 'worktree:two', userDataDir)).worktree.state, 'removed');
    await writeFile(release, '');
    assert.equal((await merging).worktree.state, 'integrated');
    await runGit(repository, ['config', '--unset', 'core.hooksPath']);

    // While its first session opens, a copy is neither merged nor removed.
    await addCopy(fixture, 'three');
    await database.putSession('workspace:one', {
      ...workerSession('session:three'), nativeLocator: null, state: 'disconnected',
      worktreeId: 'worktree:three', worktreeBaseCommit: baseline,
    });
    const assignment = (await database.readAssignment('assignment:three'))!;
    await database.putAssignment({ ...assignment, sessionId: 'session:three', updatedAt: AT });
    await assert.rejects(integrate(database, 'worktree:three', baseline), /first session is opening/);
    await assert.rejects(removeWorktree(database, 'worktree:three', userDataDir), /continuing native sessions/);
    assert.equal(await copyState(database, 'worktree:three'), 'active');
    assert.equal(await runGit(repository, ['rev-list', '--count', 'HEAD']), '3', 'only the first copy was merged');

    // Started together on one copy, one of Merge and Remove goes on and the other leaves the copy to it.
    const raced = await addCopy(fixture, 'four');
    const racedCommit = await commitResult(raced.rootPath);
    const revision = worktreesRevision(await database.listWorktrees('workspace:one'));
    const [merge, remove] = await Promise.allSettled([
      integrateAssignmentWorktree({
        database, workspaceId: 'workspace:one', worktreeId: 'worktree:four', resultCommit: racedCommit,
        expectedRevision: revision,
      }),
      removeAssignmentWorktree({
        database, userDataDir, workspaceId: 'workspace:one', worktreeId: 'worktree:four', expectedRevision: revision,
      }),
    ]);
    const removeOutcome = remove.status === 'fulfilled' ? remove.value.worktree.state : String(remove.reason);
    if (merge.status === 'fulfilled') {
      assert.equal(removeOutcome, 'integrating', 'Remove left the copy to its merge');
      assert.equal(await copyState(database, 'worktree:four'), 'integrated');
      assert.equal((await stat(raced.rootPath)).isDirectory(), true);
    } else {
      assert.match(String(merge.reason), /being removed/);
      assert.equal(removeOutcome, 'removed');
      assert.equal(await copyState(database, 'worktree:four'), 'removed');
      await assert.rejects(() => stat(raced.rootPath), { code: 'ENOENT' });
    }

    // A copy a Remove holds is refused by Merge and by another Remove, and after a restart only Remove takes it.
    const held = await addCopy(fixture, 'five');
    await database.putWorktree({ ...held, state: 'removing', updatedAt: AT });
    await assert.rejects(integrate(database, 'worktree:five', baseline), /being removed/);
    assert.equal((await removeWorktree(database, 'worktree:five', userDataDir)).worktree.state, 'removing');
    assert.equal((await stat(held.rootPath)).isDirectory(), true);
    const reopened = await fixture.reopen(async () => {
      const runtime = await createDesktopCoordinatorRuntime(userDataDir);
      await runtime.close();
    });
    assert.equal(await copyState(reopened, 'worktree:five'), 'cleanup_blocked');
    assert.equal((await removeWorktree(reopened, 'worktree:five', userDataDir)).worktree.state, 'removed');
    await assert.rejects(() => stat(held.rootPath), { code: 'ENOENT' });
  });

test('a Remove or a Merge that finds its copy taken by the other after reading it leaves the copy to that one',
  async (t) => {
    const fixture = await queuedWorktreeAssignment(t, 'native-ai-copy-taken-');
    const { database, userDataDir, baseline } = fixture;
    const merging = await addCopy(fixture, 'one');
    const removing = await addCopy(fixture, 'two');
    const revision = worktreesRevision(await database.listWorktrees('workspace:one'));

    // A Merge takes the copy just after Remove read it as in use: Remove returns it as the merge has it, on disk.
    const removed = await removeAssignmentWorktree({
      database: takenAfterRead(database, { ...merging, state: 'integrating', updatedAt: AT }),
      userDataDir, workspaceId: 'workspace:one', worktreeId: 'worktree:one', expectedRevision: revision,
    });
    assert.equal(removed.worktree.state, 'integrating');
    assert.equal(await copyState(database, 'worktree:one'), 'integrating');
    assert.equal(await readFile(join(merging.rootPath, 'base.txt'), 'utf8'), 'base\n');

    // A Remove takes the other copy just after Merge read it as in use: Merge is refused and leaves it to the Remove.
    await assert.rejects(integrateAssignmentWorktree({
      database: takenAfterRead(database, { ...removing, state: 'removing', updatedAt: AT }),
      workspaceId: 'workspace:one', worktreeId: 'worktree:two', resultCommit: baseline,
      expectedRevision: worktreesRevision(await database.listWorktrees('workspace:one')),
    }), /being removed/);
    assert.equal(await copyState(database, 'worktree:two'), 'removing');
  });

test('the desktop starts with its repository\'s folder and a working copy\'s folder gone, so Remove can discard the copy '
  + 'and the workspace be deleted', async (t) => {
  const fixture = await queuedWorktreeAssignment(t, 'native-ai-startup-folders-gone-');
  const { userDataDir, repository } = fixture;
  const copy = await addCopy(fixture, 'one');
  // A Remove was cut short once the copy's folder had gone, and the repository's folder went later.
  await fixture.database.putWorktree({ ...copy, state: 'removing', updatedAt: AT });
  await rm(copy.rootPath, { recursive: true, force: true });
  await rm(repository, { recursive: true, force: true });

  const reopened = await fixture.reopen(async () => {
    const runtime = await createDesktopCoordinatorRuntime(userDataDir);
    try {
      const listed = await runtime.internal({ kind: 'list_jobs', workspaceId: 'workspace:one' });
      assert.equal(listed.worktrees[0]?.state, 'cleanup_blocked');
      const removed = await runtime.internal({
        kind: 'remove_worktree', workspaceId: 'workspace:one', worktreeId: 'worktree:one',
        expectedRevision: listed.worktreeRevision,
      });
      assert.equal(removed.worktree.state, 'removed');
    } finally {
      await runtime.close();
    }
  });
  // Its task is stopped first, as every task a deletion removes is.
  const task = (await reopened.readTask('task:one'))!;
  await reopened.stopTask({ ...task, state: 'stopped', updatedAt: AT });
  assert.deepEqual((await reopened.previewWorkspaceDeletion('workspace:one')).blockers, []);
});

test('startup recovers a worktree left integrating by a prior process so integration can be retried', async (t) => {
  for (const mergedBeforeInterruption of [false, true]) {
    const fixture = await queuedWorktreeAssignment(t, 'native-ai-worktree-interrupted-');
    const { userDataDir, repository, baseline } = fixture;
    const created = await createAssignmentWorktree({
      database: fixture.database, userDataDir, workspaceId: 'workspace:one', assignmentId: 'assignment:one',
      worktreeId: 'worktree:one', baseline, expectedRevision: 0,
    });
    await writeFile(join(created.worktree.rootPath, 'result.txt'), 'result\n');
    await runGit(created.worktree.rootPath, ['add', '--', 'result.txt']);
    await runGit(created.worktree.rootPath, ['commit', '--quiet', '-m', 'result']);
    const resultCommit = await runGit(created.worktree.rootPath, ['rev-parse', 'HEAD']);
    // The prior process persisted 'integrating' and died before, or right after, the merge completed.
    if (mergedBeforeInterruption) await runGit(repository, ['merge', '--no-ff', '--no-edit', '--', resultCommit]);
    await fixture.database.putWorktree({ ...created.worktree, state: 'integrating', updatedAt: AT });

    const database = await fixture.reopen(async () => {
      const runtime = await createDesktopCoordinatorRuntime(userDataDir);
      await runtime.close();
    });

    const [recovered] = await database.listWorktrees('workspace:one');
    assert.equal(recovered?.state, 'active');
    const integrated = await integrateAssignmentWorktree({
      database, workspaceId: 'workspace:one', worktreeId: 'worktree:one', resultCommit,
      expectedRevision: worktreesRevision([recovered!]),
    });
    assert.equal(integrated.worktree.state, 'integrated');
    assert.equal(integrated.worktree.resultCommit, resultCommit);
    assert.equal(await readFile(join(repository, 'result.txt'), 'utf8'), 'result\n');
  }
});

test('create_worktree refuses to retrofit isolation onto a non-queued or already-sessioned assignment', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-worktree-guard-'));
  const userDataDir = join(root, 'data');
  const repository = join(root, 'repository');
  await mkdir(repository);
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(async () => {
    database.close();
    await rm(root, { recursive: true, force: true });
  });
  await database.putWorkspace({
    workspaceId: 'workspace:one', rootPath: repository, additionalRootPaths: [], displayName: 'Repository',
    accountParticipation: [],
  }, AT);
  await database.createTask({
    ...taskAuthority(2),
    taskId: 'task:one', workspaceId: 'workspace:one', goal: 'parallel edits', instructionRevision: 1,
    policyRevision: 0, state: 'active', remainingTurnBudget: 2, createdAt: AT, updatedAt: AT,
  }, {
    instructionId: 'instruction:one', taskId: 'task:one', revision: 1, text: 'parallel edits', createdAt: AT,
  }, {
    eventId: 'event:one', taskId: 'task:one', source: 'user', correlationId: 'event:one', type: 'instruction',
    payload: {}, receivedAt: AT,
  }, {
    queueItemId: 'route:one', taskId: 'task:one', kind: 'route', urgency: 1, availableAt: AT,
    leaseOwner: null, leaseExpiresAt: null, state: 'done', payload: {}, createdAt: AT, updatedAt: AT,
  });
  // `create_worktree` is a pre-open operation and cannot retrofit isolation onto running work: a
  // non-queued assignment, or a queued one that already owns a native session, must both be refused
  // before any worktree is created.
  await database.putAssignment({
    ...assignmentAuthority('worktree'),
    assignmentId: 'assignment:running', taskId: 'task:one', sessionId: null, objective: 'edit one file',
    deliveryFingerprint: 'fingerprint:running', instructionRevision: 1,
    state: 'running', createdAt: AT, updatedAt: AT,
  });
  await database.putSession('workspace:one', {
    sessionId: 'session:live', controlRevision: 1, purpose: 'worker',
    requested: {
      targetId: 'surface:work#high', surfaceId: 'surface:work',
      key: {
        providerId: 'openai', accountBindingId: 'account:openai', nativeModeId: 'work', modelId: 'gpt', effortId: 'high',
      },
    },
    nativeLocator: 'native:session:live', observedModel: null,
    observedEffort: null, evidence: 'unknown', workspaceBindingIds: ['workspace:one'],
    state: 'ready', controllerInstanceId: 'controller', updatedAt: AT,
  });
  await database.putAssignment({
    ...assignmentAuthority('worktree'),
    assignmentId: 'assignment:sessioned', taskId: 'task:one', sessionId: 'session:live', objective: 'edit one file',
    deliveryFingerprint: 'fingerprint:sessioned', instructionRevision: 1,
    state: 'queued', createdAt: AT, updatedAt: AT,
  });
  for (const assignmentId of ['assignment:running', 'assignment:sessioned']) {
    await assert.rejects(
      () => createAssignmentWorktree({
        database, userDataDir, workspaceId: 'workspace:one', assignmentId,
        worktreeId: `worktree:${assignmentId}`, baseline: 'HEAD', expectedRevision: 0,
      }),
      /worktree binding requires an exact queued assignment with no native session/,
    );
  }
  assert.deepEqual(await database.listWorktrees('workspace:one'), []);
});

async function queuedWorktreeAssignment(t: test.TestContext, prefix: string) {
  // Resolved, as the manager records a worktree's real path: macOS's temporary folder sits behind a symlink.
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const userDataDir = join(root, 'data');
  const repository = join(root, 'repository');
  await mkdir(repository);
  await runGit(repository, ['init', '--quiet']);
  await runGit(repository, ['config', 'user.name', 'Native AI Tests']);
  await runGit(repository, ['config', 'user.email', 'native-ai-tests@example.invalid']);
  await writeFile(join(repository, 'base.txt'), 'base\n');
  await runGit(repository, ['add', '--', 'base.txt']);
  await runGit(repository, ['commit', '--quiet', '-m', 'base']);
  const baseline = await runGit(repository, ['rev-parse', 'HEAD']);
  let database = await CoordinatorDatabase.open({ userDataDir });
  t.after(async () => {
    database.close();
    await rm(root, { recursive: true, force: true });
  });
  await database.putWorkspace({
    workspaceId: 'workspace:one', rootPath: repository, additionalRootPaths: [], displayName: 'Repository',
    accountParticipation: [],
  }, AT);
  await database.createTask({
    ...taskAuthority(2),
    taskId: 'task:one', workspaceId: 'workspace:one', goal: 'parallel edits', instructionRevision: 1,
    policyRevision: 0, state: 'active', remainingTurnBudget: 2, createdAt: AT, updatedAt: AT,
  }, {
    instructionId: 'instruction:one', taskId: 'task:one', revision: 1, text: 'parallel edits', createdAt: AT,
  }, {
    eventId: 'event:one', taskId: 'task:one', source: 'user', correlationId: 'event:one', type: 'instruction',
    payload: {}, receivedAt: AT,
  }, {
    queueItemId: 'route:one', taskId: 'task:one', kind: 'route', urgency: 1, availableAt: AT,
    leaseOwner: null, leaseExpiresAt: null, state: 'done', payload: {}, createdAt: AT, updatedAt: AT,
  });
  await database.putAssignment({
    ...assignmentAuthority('worktree'),
    assignmentId: 'assignment:one', taskId: 'task:one', sessionId: null, objective: 'edit one file',
    deliveryFingerprint: 'fingerprint:one', instructionRevision: 1,
    state: 'queued', createdAt: AT, updatedAt: AT,
  });
  return {
    userDataDir, repository, baseline,
    get database() { return database; },
    // Closes this handle while another runtime uses the store, then reopens it.
    async reopen(between: () => Promise<void>) {
      database.close();
      await between();
      database = await CoordinatorDatabase.open({ userDataDir });
      return database;
    },
  };
}

/** Remove on the copy as the owner sees it now. */
async function removeWorktree(database: CoordinatorDatabase, worktreeId: string, userDataDir: string) {
  return removeAssignmentWorktree({
    database, userDataDir, workspaceId: 'workspace:one', worktreeId,
    expectedRevision: worktreesRevision(await database.listWorktrees('workspace:one')),
  });
}

/** Merge on the copy as the owner sees it now. */
async function integrate(database: CoordinatorDatabase, worktreeId: string, resultCommit: string) {
  return integrateAssignmentWorktree({
    database, workspaceId: 'workspace:one', worktreeId, resultCommit,
    expectedRevision: worktreesRevision(await database.listWorktrees('workspace:one')),
  });
}

/** Queues `assignment:<n>` in the fixture's task, with no session and no copy. */
async function queueAssignment(database: CoordinatorDatabase, n: string): Promise<void> {
  await database.putAssignment({
    ...assignmentAuthority('worktree'),
    assignmentId: `assignment:${n}`, taskId: 'task:one', sessionId: null, objective: 'edit one file',
    deliveryFingerprint: `fingerprint:${n}`, instructionRevision: 1,
    state: 'queued', createdAt: AT, updatedAt: AT,
  });
}

/** The working copy `worktree:<n>` of `assignment:<n>`, queued first unless it is the fixture's own. */
async function addCopy(fixture: Awaited<ReturnType<typeof queuedWorktreeAssignment>>, n: string) {
  const { database, userDataDir, baseline } = fixture;
  if (!(await database.readAssignment(`assignment:${n}`))) await queueAssignment(database, n);
  return (await createAssignmentWorktree({
    database, userDataDir, workspaceId: 'workspace:one', assignmentId: `assignment:${n}`, worktreeId: `worktree:${n}`,
    baseline, expectedRevision: worktreesRevision(await database.listWorktrees('workspace:one')),
  })).worktree;
}

/** `database`, where another operation moves `taken` from in use to its state just after the copies are first read. */
function takenAfterRead(database: CoordinatorDatabase, taken: WorktreeRecord): CoordinatorDatabase {
  let pending = true;
  return new Proxy(database, {
    get(target, property) {
      if (property === 'listWorktrees') {
        return async (workspaceId: string) => {
          const listed = await target.listWorktrees(workspaceId);
          if (pending) {
            pending = false;
            assert.equal(await target.moveWorktree('active', taken), true);
          }
          return listed;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function copyState(database: CoordinatorDatabase, worktreeId: string) {
  return (await database.listWorktrees('workspace:one')).find((copy) => copy.worktreeId === worktreeId)?.state;
}

/** Commits one new file in `checkout` and returns the commit. */
async function commitResult(checkout: string): Promise<string> {
  await writeFile(join(checkout, 'result.txt'), `${checkout}\n`);
  await runGit(checkout, ['add', '--', 'result.txt']);
  await runGit(checkout, ['commit', '--quiet', '-m', 'result']);
  return runGit(checkout, ['rev-parse', 'HEAD']);
}

async function waitForFile(path: string): Promise<void> {
  for (let waited = 0; waited < 10_000; waited += 20) {
    try { await stat(path); return; } catch { await new Promise((resolve) => setTimeout(resolve, 20)); }
  }
  throw new Error(`${path} did not appear`);
}

function workerSession(sessionId: string): NativeSessionRecord {
  return {
    sessionId, controlRevision: 1, purpose: 'worker',
    requested: {
      targetId: 'surface:work#high', surfaceId: 'surface:work',
      key: {
        providerId: 'openai', accountBindingId: 'account:openai', nativeModeId: 'work', modelId: 'gpt', effortId: 'high',
      },
    },
    nativeLocator: `native:${sessionId}`, observedModel: null, observedEffort: null, evidence: 'unknown',
    workspaceBindingIds: ['workspace:one'], state: 'ready', controllerInstanceId: 'controller', updatedAt: AT,
  };
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  return (await git('git', args, { cwd, encoding: 'utf8' })).stdout.trim();
}
