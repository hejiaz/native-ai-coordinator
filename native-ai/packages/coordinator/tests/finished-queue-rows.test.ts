import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { CoordinatorDatabase } from '../src/index.ts';
import { taskAuthority } from './canonical-fixtures.ts';

const at = '2026-09-19T00:00:00.000Z';

test('start-up drops the finished queue rows of finished tasks and surface releases, and keeps those still in use', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-finished-queue-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/tmp/finished-queue', additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [],
  }, at);
  for (const [taskId, state] of [['task:completed', 'completed'], ['task:stopped', 'stopped'], ['task:active', 'active']] as const) {
    await database.createTask(
      {
        ...taskAuthority(1),
        taskId, workspaceId: 'workspace', goal: taskId, instructionRevision: 1,
        policyRevision: 0, state, remainingTurnBudget: 1, createdAt: at, updatedAt: at,
        ...state === 'stopped' && { stoppedAt: at, queuedStepsCancelled: 0 },
      },
      { instructionId: `${taskId}:instruction`, taskId, revision: 1, text: taskId, createdAt: at },
      { eventId: `${taskId}:event`, taskId, source: 'user', correlationId: `${taskId}:event`, type: 'instruction', payload: {}, receivedAt: at },
      {
        queueItemId: `${taskId}:route`, taskId, kind: 'route', urgency: 1, availableAt: at,
        leaseOwner: null, leaseExpiresAt: null, state: 'done', payload: {}, createdAt: at, updatedAt: at,
      },
    );
  }
  await database.enqueue({
    queueItemId: 'release:session:1', taskId: null, kind: 'release_surface', urgency: 1, availableAt: at,
    leaseOwner: null, leaseExpiresAt: null, state: 'done', payload: { sessionId: 'session' }, createdAt: at, updatedAt: at,
  });

  // A stopped task whose turn has not ended may still revive its finished open (releaseUnsentTurnsSync).
  const raw = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'), { enableForeignKeyConstraints: false });
  raw.prepare(`
    INSERT INTO attempts(attempt_id, payload_json) VALUES ('turn:open', json_object(
      'attemptId', 'turn:open', 'request', json_object('requestKind', 'session_input'), 'taskId', 'task:stopped',
      'sessionId', 'session', 'capacityPoolId', 'pool',
      'state', json_object('delivery', 'submitted', 'turn', 'running', 'artifact', 'not_expected'),
      'preparedAt', ?1, 'updatedAt', ?1))
  `).run(at);
  raw.close();
  await database.recover('2026-09-19T00:01:00.000Z', 'instance:next');

  const inspect = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'), { readOnly: true });
  t.after(() => inspect.close());
  const left = (inspect.prepare('SELECT queue_item_id FROM queue_items ORDER BY queue_item_id').all() as
    Array<{ queue_item_id: string }>).map(({ queue_item_id: id }) => id);
  assert.deepEqual(left.filter((id) => !id.startsWith('recovery:')), ['task:active:route', 'task:stopped:route'],
    'an active task, and a finished one whose turn has not ended, keep their finished rows: they mark work that ran');
});

// A release's id counts the session's earlier releases; dropping finished ones at start-up must not let it repeat one.
test('a surface release queued after start-up dropped earlier ones takes a fresh id', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-release-id-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  for (const [n, state] of [[1, 'done'], [2, 'ready']] as const) {
    await database.enqueue({
      queueItemId: `release:session:${n}`, taskId: null, kind: 'release_surface', urgency: 1, availableAt: at,
      leaseOwner: null, leaseExpiresAt: null, state, payload: { sessionId: 'session' }, createdAt: at, updatedAt: at,
    });
  }
  await database.recover('2026-09-19T00:01:00.000Z', 'instance:next');
  const leased = await database.claimNextQueue('instance:next', '2026-09-19T00:01:00.000Z', '2026-09-19T00:02:00.000Z');
  assert.equal(leased?.queueItemId, 'release:session:2');
  await database.finishQueue('release:session:2', 'done', '2026-09-19T00:01:01.000Z');

  await database.releaseUnheldSurface('session', '2026-09-19T00:01:02.000Z');

  const inspect = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'), { readOnly: true });
  t.after(() => inspect.close());
  assert.deepEqual(
    inspect.prepare(`SELECT queue_item_id AS id FROM queue_items WHERE state='ready'`).all().map(({ id }) => id),
    ['release:session:3'],
  );
});
