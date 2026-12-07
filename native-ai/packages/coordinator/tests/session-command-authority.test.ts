import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { CoordinatorService, RevisionConflictError } from '../src/index.ts';
import { writeTask } from './database-test-support.ts';
import { openSendAuthority } from './send-authority-support.ts';
import {
  TARGET, policy, targets, sendDecision, FakeClock, finishDecision, SequentialIds, FakeEndpoint,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

const CHANGED_AT = '2026-09-19T00:00:20.000Z';

/** A finished task whose one worker session is free for an Ask. */
async function finishedTask(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-session-command-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Finish the task', artifactIds: [],
        }, input)
      : finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'session-command',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const created = await service.createTask({
    workspaceId: 'workspace-1', goal: 'Finish then explain', agentFolder: '.',
  });
  await service.runUntilIdle();
  const task = await database.readTask(created.taskId);
  const [session] = await database.listSessions('workspace-1');
  assert.ok(task && session);
  return { database, service, task, session };
}

test('an Ask naming a session revision the session no longer has is refused as it is recorded', async (t) => {
  const { database, service, task, session } = await finishedTask(t);

  await assert.rejects(
    () => service.sendSessionInput({
      taskId: task.taskId, sessionId: session.sessionId, content: 'What supports the result?', mode: 'ask',
      expectedSessionRevision: session.controlRevision + 1,
    }),
    (error) => error instanceof RevisionConflictError && /exact assigned session authority/.test(error.message),
  );
  assert.deepEqual(await database.listSessionInputs(task.taskId), []);
});

test('an Ask on a stopped task is refused as it is recorded', async (t) => {
  const { database, service, task, session } = await finishedTask(t);
  await writeTask(database, {
    ...task, state: 'stopped', updatedAt: CHANGED_AT, stoppedAt: CHANGED_AT, queuedStepsCancelled: 0,
  });

  await assert.rejects(
    () => service.sendSessionInput({
      taskId: task.taskId, sessionId: session.sessionId, content: 'What supports the result?', mode: 'ask',
      expectedSessionRevision: session.controlRevision,
    }),
    (error) => error instanceof RevisionConflictError && /exact assigned session authority/.test(error.message),
  );
  assert.deepEqual(await database.listSessionInputs(task.taskId), []);
});

/** The fake account's target claiming no next turn, as a chat that takes one turn (Gemini Deep Research) claims. */
function oneTurnTargets() {
  return targets().map(({ entry }) => ({ entry: { ...entry, operations: {
    ...entry.operations, activate_idle_turn: { ...entry.operations.activate_idle_turn, support: 'unknown' as const },
  } } }));
}

test('an Ask or a queued input into a session whose target takes no next turn is refused as it is recorded',
  async (t) => {
    const { database, service, task, session } = await finishedTask(t);
    offerTargets(database, oneTurnTargets());

    for (const mode of ['ask', 'queue'] as const) {
      await assert.rejects(
        () => service.sendSessionInput({
          taskId: task.taskId, sessionId: session.sessionId, content: 'What supports the result?', mode,
          expectedSessionRevision: session.controlRevision,
        }),
        /the exact session takes no next turn/, mode,
      );
    }
    assert.deepEqual(await database.listSessionInputs(task.taskId), []);

    offerTargets(database, targets());
    await service.sendSessionInput({
      taskId: task.taskId, sessionId: session.sessionId, content: 'What supports the result?', mode: 'ask',
      expectedSessionRevision: session.controlRevision,
    });
    assert.equal((await database.listSessionInputs(task.taskId)).length, 1);
  });

test('a cancellation naming a turn other than the one holding its session is refused', async (t) => {
  const { database, running } = await openSendAuthority(t);
  const attempt = await running('a');

  await assert.rejects(
    () => database.requestSessionCancellation('session-a', CHANGED_AT, 'attempt-earlier'),
    (error) => error instanceof RevisionConflictError && /turn holding the session changed/.test(error.message),
  );
  assert.equal((await database.readAttempt(attempt.attemptId))?.cancellation, undefined);

  const queued = await database.requestSessionCancellation('session-a', CHANGED_AT, attempt.attemptId);
  assert.equal(queued.status, 'queued');
});
