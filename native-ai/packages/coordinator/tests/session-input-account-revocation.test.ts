import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { CoordinatorDatabase, CoordinatorService } from '../src/index.ts';
import {
  TARGET, policy, targets, sendDecision, FakeClock, askUserDecision, SequentialIds, FakeEndpoint,
  prepareSessionInputTurn,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

async function startedAskTurn(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-input-revocation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const clock = new FakeClock();
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Prepare context', artifactIds: [],
        }, input)
      : askUserDecision('Confirm the next task step.') },
    clock, ids: new SequentialIds(), instanceId: 'input-revocation',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const created = await service.createTask({ workspaceId: 'workspace-1', goal: 'Prepare context', agentFolder: '.' });
  await service.runUntilIdle();
  const task = await database.readTask(created.taskId);
  const [session] = await database.listSessions('workspace-1');
  assert.ok(task && session);
  await service.sendSessionInput({
    taskId: task.taskId,
    sessionId: session.sessionId,
    content: 'Summarize what you found.',
    mode: 'ask',
    expectedSessionRevision: session.controlRevision,
  });
  const queued = await database.claimNextQueue('input-revocation-worker', clock.now(), clock.after(30_000));
  const [input] = await database.listSessionInputs(task.taskId);
  assert.ok(queued && input);
  assert.equal((await prepareSessionInputTurn(database, input.inputId, queued.queueItemId, clock.now())).status, 'prepared');
  return { database, clock, taskId: task.taskId, sessionId: session.sessionId, inputId: input.inputId };
}

async function assertInputCancellationQueued(
  database: CoordinatorDatabase,
  clock: FakeClock,
  taskId: string,
  inputId: string,
): Promise<void> {
  const [input] = await database.listSessionInputs(taskId);
  assert.equal(input?.cancellation?.status, 'requested');
  const cancel = await database.claimNextQueue('input-revocation-check', clock.now(), clock.after(30_000));
  assert.equal(cancel?.kind, 'cancel');
  assert.deepEqual(cancel?.payload, { attemptId: inputId });
}

test('removing workspace participation cancels an in-flight Ask on the removed account', async (t) => {
  const { database, clock, taskId, sessionId, inputId } = await startedAskTurn(t);
  const current = await database.readWorkspaceParticipation('workspace-1');

  const changed = await database.setWorkspaceAccountParticipationAndRequestCancellations(
    'workspace-1', [], current.revision, clock.now(),
  );

  assert.deepEqual(changed.accountParticipation, []);
  assert.deepEqual(changed.cancellationResults, [{ sessionId, status: 'queued' }]);
  await assertInputCancellationQueued(database, clock, taskId, inputId);
});

test('disconnect account revocation cancels an in-flight Ask on that account', async (t) => {
  const { database, clock, taskId, sessionId, inputId } = await startedAskTurn(t);

  const changed = await database.revokeAccountWorkspaceAuthorityAndRequestCancellations('fake-account', clock.now());

  assert.deepEqual(changed.cancellationResults, [{ sessionId, status: 'queued' }]);
  await assertInputCancellationQueued(database, clock, taskId, inputId);
});
