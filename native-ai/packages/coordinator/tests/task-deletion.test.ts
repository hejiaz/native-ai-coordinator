import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { TaskRecord, WorktreeRecord } from '@native-ai/shared';

import { CoordinatorDatabase } from '../src/index.ts';
import { assignmentAuthority, taskAuthority } from './canonical-fixtures.ts';

const at = '2026-09-19T00:00:00.000Z';

async function withTasks(t: test.TestContext, states: Record<string, TaskRecord['state']>) {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-delete-task-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/tmp/delete-task', additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [],
  }, at);
  for (const [taskId, state] of Object.entries(states)) {
    await database.createTask(
      {
        ...taskAuthority(1), taskId, workspaceId: 'workspace', goal: taskId, instructionRevision: 1, policyRevision: 0,
        state, remainingTurnBudget: 1, createdAt: at, updatedAt: at,
        ...(state === 'paused' ? { pauseReason: 'you paused it' } : {}),
        ...(state === 'stopped' ? { stoppedAt: at, queuedStepsCancelled: 0 } : {}),
      },
      { instructionId: `instruction:${taskId}`, taskId, revision: 1, text: taskId, createdAt: at },
      {
        eventId: `event:${taskId}`, taskId, source: 'user', correlationId: taskId, type: 'instruction', payload: {},
        receivedAt: at,
      },
      {
        queueItemId: `queue:${taskId}`, taskId, kind: 'route', urgency: 1, availableAt: at, leaseOwner: null,
        leaseExpiresAt: null, state: 'ready', payload: {}, createdAt: at, updatedAt: at,
      },
    );
  }
  return { database, userDataDir };
}

test("a task's records are previewed and deleted alone: the other task and the workspace stay", async (t) => {
  const { database, userDataDir } = await withTasks(t, { 'task:done': 'completed', 'task:other': 'active' });
  const preview = await database.previewWorkspaceDeletion('workspace', 'task:done');
  assert.deepEqual(preview.blockers, []);
  assert.equal(preview.counts.tasks, 1);
  assert.equal(preview.counts.instructions, 1);
  assert.equal(preview.counts.events, 1);
  assert.equal(preview.counts.workspace, undefined, 'the workspace is not the task\'s to delete');
  assert.equal(preview.counts.sessions, undefined, 'sessions are not the task\'s to delete');

  await database.deleteWorkspaceRecords('workspace', preview.fingerprint, 'task:done');
  assert.equal(await database.readTask('task:done'), null);
  assert.equal((await database.readTask('task:other'))?.state, 'active');
  assert.ok(await database.readWorkspace('workspace'));
  const inspect = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'), { readOnly: true });
  t.after(() => inspect.close());
  assert.deepEqual(inspect.prepare('PRAGMA foreign_key_check').all(), []);
  const events = inspect.prepare("SELECT count(*) AS n FROM events WHERE task_id='task:other'").get();
  assert.equal((events as { n: number }).n, 1);
});

test('a running or paused task is not deleted, alone or with its workspace: it is stopped first', async (t) => {
  const { database } = await withTasks(t, { 'task:active': 'active', 'task:paused': 'paused' });
  for (const [taskId, state] of [['task:active', 'active'], ['task:paused', 'paused']] as const) {
    const preview = await database.previewWorkspaceDeletion('workspace', taskId);
    assert.deepEqual(preview.blockers, [`the task is ${state}; stop it first`]);
    await assert.rejects(database.deleteWorkspaceRecords('workspace', preview.fingerprint, taskId),
      /deletion is blocked: the task is/);
    assert.ok(await database.readTask(taskId));
  }
  // Deleting the workspace deletes each of its tasks, so each is stopped first too.
  const preview = await database.previewWorkspaceDeletion('workspace');
  assert.deepEqual(preview.blockers, ['2 tasks are active or paused; stop them first']);
  await assert.rejects(database.deleteWorkspaceRecords('workspace', preview.fingerprint),
    /deletion is blocked: 2 tasks are active or paused/);
  assert.ok(await database.readWorkspace('workspace'));
  await assert.rejects(database.previewWorkspaceDeletion('workspace', 'task:missing'), /unknown task/);
});

test("a working copy still on disk blocks deleting its task and its workspace until it is removed", async (t) => {
  const { database } = await withTasks(t, { 'task:done': 'completed' });
  const worktree = (n: string, state: WorktreeRecord['state']): WorktreeRecord => ({
    worktreeId: `worktree:${n}`, workspaceId: 'workspace', assignmentId: `assignment:${n}`,
    rootPath: `/tmp/delete-task-worktree-${n}`, baselineCommit: 'a'.repeat(40), state, createdAt: at, updatedAt: at,
  });
  for (const n of ['one', 'two']) {
    await database.putAssignment({
      ...assignmentAuthority('worktree'), assignmentId: `assignment:${n}`, taskId: 'task:done', sessionId: null,
      objective: `edit file ${n}`, deliveryFingerprint: `fingerprint:${n}`, instructionRevision: 1,
      state: 'queued', createdAt: at, updatedAt: at,
    });
  }
  // Each state but removed leaves the checkout and its Git entry on disk.
  for (const state of ['active', 'integrating', 'integrated', 'cleanup_blocked'] as const) {
    await database.putWorktree(worktree('one', state));
    for (const taskId of [undefined, 'task:done']) {
      const preview = await database.previewWorkspaceDeletion('workspace', taskId);
      assert.deepEqual(preview.blockers, ['1 working copy still exists; merge or discard it first'],
        `${state}: ${taskId ?? 'the workspace'}`);
      await assert.rejects(database.deleteWorkspaceRecords('workspace', preview.fingerprint, taskId),
        /deletion is blocked: 1 working copy still exists/);
    }
  }
  await database.putWorktree(worktree('two', 'active'));
  assert.deepEqual((await database.previewWorkspaceDeletion('workspace', 'task:done')).blockers,
    ['2 working copies still exist; merge or discard them first']);

  await database.putWorktree(worktree('one', 'removed'));
  await database.putWorktree(worktree('two', 'removed'));
  const preview = await database.previewWorkspaceDeletion('workspace', 'task:done');
  assert.deepEqual(preview.blockers, []);
  assert.equal(preview.counts.worktrees, 2);
  await database.deleteWorkspaceRecords('workspace', preview.fingerprint, 'task:done');
  assert.deepEqual(await database.listWorktrees('workspace'), []);
  assert.ok(await database.readWorkspace('workspace'));
});
