import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { NativeTurnNotCompletedError } from '@native-ai/endpoint';

import {
  CoordinatorService,
  type CoordinatorRouter,
} from '../src/index.ts';
import {
  TARGET, policy, targets, sendDecision, FakeClock, finishDecision, askUserDecision, SequentialIds, FakeEndpoint,
  prepareSessionInputTurn,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

test('Ask uses an attributable exact-session turn without changing task instructions or completion', async (t) => {
  await assertAskAnswered(t, false);
});

test('an Ask whose collect finds the turn unfinished is observed again and answered, never resent', async (t) => {
  await assertAskAnswered(t, true);
});

async function assertAskAnswered(t: TestContext, unfinishedFirst: boolean): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-side-question-'));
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
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Finish the task',
          artifactIds: [],
        }, input)
      : finishDecision() },
    clock, ids: new SequentialIds(), instanceId: 'side-question',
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
  assert.equal(task.state, 'completed');
  const outcomesBefore = await database.listOutcomes(task.taskId);

  const afterAsk = await service.sendSessionInput({
    taskId: task.taskId,
    sessionId: session.sessionId,
    content: 'What evidence supports the result?',
    mode: 'ask',
    expectedSessionRevision: session.controlRevision,
  });
  assert.equal(afterAsk.instructionRevision, task.instructionRevision);
  assert.equal((await database.listInstructions(task.taskId)).length, 1);
  const submissionsBefore = endpoint.submissions;
  if (unfinishedFirst) {
    endpoint.collectFailures = [new NativeTurnNotCompletedError('the turn has not completed on the page')];
  }
  let run = await service.runUntilIdle();
  while (run.nextWakeAt && endpoint.collectFailures.length === 0 &&
    (await database.listSessionInputs(task.taskId))[0]?.state !== 'answered') {
    clock.advanceTo(run.nextWakeAt);
    run = await service.runUntilIdle();
  }
  assert.equal(endpoint.submissions, submissionsBefore + 1, 'the question is sent exactly once');

  const [question] = await database.listSessionInputs(task.taskId);
  assert.equal(question?.state, 'answered');
  assert.equal(question?.answer, 'Answer: What evidence supports the result?');
  assert.equal((await database.readTurn(question!.inputId))?.request.requestKind, 'session_input');
  const taskAfterAsk = await database.readTask(task.taskId);
  assert.equal(taskAfterAsk?.state, 'completed');
  assert.equal(taskAfterAsk?.remainingTurnBudget, task.remainingTurnBudget - 1);
  assert.equal((await database.listOutcomes(task.taskId)).length, outcomesBefore.length);
}

test('an Ask whose session passed to another controller is refused where its send begins', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-side-question-stale-session-'));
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
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Finish the task', artifactIds: [],
        }, input)
      : finishDecision() },
    clock, ids: new SequentialIds(), instanceId: 'side-question-stale-session',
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

  await service.sendSessionInput({
    taskId: task.taskId,
    sessionId: session.sessionId,
    content: 'What evidence supports the result?',
    mode: 'ask',
    expectedSessionRevision: session.controlRevision,
  });
  const [question] = await database.listSessionInputs(task.taskId);
  assert.ok(question);
  const changedSession = await database.recordSessionController(
    session.sessionId,
    session.updatedAt,
    'replacement-controller',
    clock.now(),
  );
  assert.equal(changedSession.controlRevision, session.controlRevision + 1);
  const queued = await database.claimNextQueue(
    'side-question-stale-session-worker',
    clock.now(),
    clock.after(30_000),
  );
  assert.equal(queued?.kind, 'ask');

  // Its revision and session authority are checked once, where its send begins.
  assert.deepEqual(
    await prepareSessionInputTurn(database, question.inputId, queued!.queueItemId, clock.now()),
    { status: 'prepared' },
  );
  await service.runUntilIdle({ maxOperations: 5 });
  assert.equal(endpoint.submissions, 1);
  const refused = await database.readSessionInput(question.inputId);
  assert.deepEqual([refused?.state, refused?.detail],
    ['cancelled', 'its session is under another controller than the one the input was given to']);
});

async function assertStopCancelsSessionInput(
  t: TestContext,
  mode: 'ask' | 'queue',
  stopBeforeNativeSettlement = false,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-side-question-stop-'));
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
    clock, ids: new SequentialIds(), instanceId: 'side-question-stop',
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
  assert.equal(task.state, 'paused');
  endpoint.submitAsRunning = true;
  endpoint.cancelStopsTurn = true;
  await service.sendSessionInput({
    taskId: task.taskId,
    sessionId: session.sessionId,
    content: 'Summarize what you found.',
    mode,
    expectedSessionRevision: session.controlRevision,
  });
  if (stopBeforeNativeSettlement) {
    const queued = await database.claimNextQueue('stop-race-worker', clock.now(), clock.after(30_000));
    assert.equal(queued?.kind, 'ask');
    const [queuedInput] = await database.listSessionInputs(task.taskId);
    assert.equal((await prepareSessionInputTurn(database, queuedInput!.inputId, queued!.queueItemId, clock.now())).status, 'prepared');
    await service.stopTask(task.taskId);
    const [stoppingInput] = await database.listSessionInputs(task.taskId);
    assert.equal(stoppingInput?.state, 'started');
    assert.equal(stoppingInput?.cancellation?.status, 'requested');
    return;
  }
  await service.runUntilIdle({ maxOperations: 2 });
  assert.equal((await database.listSessionInputs(task.taskId))[0]?.state, 'acknowledged');

  await service.stopTask(task.taskId);
  await service.runUntilIdle();
  const [input] = await database.listSessionInputs(task.taskId);
  assert.equal(input?.state, 'cancelled');
  assert.equal(input?.cancellation?.status, 'acknowledged');
  assert.equal(await database.readActiveTurn(session.sessionId), null);
  assert.equal(endpoint.cancellations, 1);
}

test('Stop cancels an in-flight ask input without converting it into task work', async (t) => {
  await assertStopCancelsSessionInput(t, 'ask');
});

test('Stop cancels an in-flight queue input without converting it into task work', async (t) => {
  await assertStopCancelsSessionInput(t, 'queue');
});

test('Stop does not claim an in-flight session input was cancelled before native acknowledgement', async (t) => {
  await assertStopCancelsSessionInput(t, 'queue', true);
});

test('a queued input waits for the busy exact session\'s turn to end and changes no instruction', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-explicit-queue-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.submitAsRunning = true;
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'long running work', artifactIds: [],
        }, input)
      : finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'explicit-queue',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'start work', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 4 });
  const [session] = await database.listSessions('workspace-1');

  await service.sendSessionInput({
    taskId: task.taskId,
    sessionId: session!.sessionId,
    content: 'Queue this after the current turn.',
    mode: 'queue',
    expectedSessionRevision: session!.controlRevision,
  });

  assert.equal((await database.listInstructions(task.taskId)).length, 1);
  assert.deepEqual((await database.listSessionInputs(task.taskId)).map(({ mode, state }) => ({ mode, state })), [
    { mode: 'queue', state: 'queued' },
  ]);
  await service.runUntilIdle();
  assert.deepEqual((await database.listSessionInputs(task.taskId)).map(({ mode, state }) => ({ mode, state })), [
    { mode: 'queue', state: 'answered' },
  ]);
  assert.equal(endpoint.submissions, 2, 'queued input is delivered once after the active turn ends');
  assert.equal((await database.listInstructions(task.taskId)).length, 1);
});

test('resume after a host interruption reconciles before dispatch and reattaches exact native identity', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-host-resume-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.submitAsRunning = true;
  const clock = new FakeClock();
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'long running work',
      artifactIds: [],
    }, routed) },
    clock, ids: new SequentialIds(), instanceId: 'host-resume',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  await service.createTask({ workspaceId: 'workspace-1', goal: 'survive sleep', agentFolder: '.' });
  const beforeSleep = await service.runUntilIdle({ maxOperations: 4 });
  assert.ok(beforeSleep.nextWakeAt);
  assert.equal(endpoint.attachCalls, 0);

  await service.pauseForInterruption();
  endpoint.identityAccountAlias = 'Fake Renamed';
  endpoint.identityNativeVersion = 'native-2';
  // The page the reattach opened was checked there; what the identify names of it is not compared again.
  endpoint.identityLocator = 'another-conversation';
  clock.advanceTo(beforeSleep.nextWakeAt!);
  await service.reconcileAfterInterruption();
  service.resumeDispatch();
  await service.runUntilIdle({ maxOperations: 2 });

  assert.equal(endpoint.attachCalls, 1, 'post-resume observation must reattach the exact native locator');
  assert.equal(endpoint.submissions, 1, 'post-resume reconciliation must never duplicate the native send');
  const [reattached] = await database.listSessions('workspace-1');
  assert.equal(reattached?.observedAccountAlias, 'Fake Renamed');
  assert.equal(reattached?.nativeVersion, 'native-2');
  assert.equal(reattached?.nativeLocator, 'fake-session');
});

test('restart sends the same prepared first CLI-style attempt with a provisional locator exactly once', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-first-turn-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  const userDataDir = join(root, 'user-data');
  await mkdir(workspaceDir);
  let database = await openCoordinatorDatabase({ userDataDir });
  t.after(() => database.close());
  const sequential = policy();
  sequential.autonomy.max_parallel_native_turns = 1;
  await database.savePolicy(sequential, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.createLocator = 'pending-first-turn';
  endpoint.identityLocator = null;
  endpoint.submittedBoundLocator = 'native-thread:one';
  const clock = new FakeClock();
  const router: CoordinatorRouter = { decide: async (input) => input.outcomeContext.length === 0
    ? sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'first turn', artifactIds: [],
      }, input)
    : finishDecision() };
  const first = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router,
    clock, ids: new SequentialIds(), instanceId: 'before-first-turn-crash',
  });
  await first.start();
  await first.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await first.createTask({ workspaceId: 'workspace-1', goal: 'recover first turn', agentFolder: '.' });
  await first.runUntilIdle({ maxOperations: 3 });
  const [prepared] = await database.listAttempts(task.taskId);
  assert.equal(prepared?.state.delivery, 'prepared');
  assert.equal(prepared?.sendStartedAt, undefined);
  assert.equal((await database.listSessions('workspace-1'))[0]?.nativeLocator, 'pending-first-turn');
  await first.shutdown();
  database.close();

  database = await openCoordinatorDatabase({ userDataDir });
  const restarted = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router,
    clock, ids: new SequentialIds(), instanceId: 'after-first-turn-crash',
  });
  await restarted.start();
  await restarted.runUntilIdle();

  assert.equal(endpoint.submissions, 1, JSON.stringify({
    task: await database.readTask(task.taskId),
    attempts: await database.listAttempts(task.taskId),
    events: await database.listEvents(task.taskId),
  }));
  assert.equal((await database.listAttempts(task.taskId)).length, 1);
  assert.equal((await database.listSessions('workspace-1')).length, 1);
  assert.equal((await database.listSessions('workspace-1'))[0]?.nativeLocator, 'native-thread:one');
  assert.equal((await database.listSessions('workspace-1'))[0]?.controllerInstanceId, 'after-first-turn-crash');
});

test('restart recovers a submitted first turn whose provisional session never bound, without attaching or resending', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-first-turn-unknown-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  const userDataDir = join(root, 'user-data');
  await mkdir(workspaceDir);
  let database = await openCoordinatorDatabase({ userDataDir });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.createLocator = 'pending-first-turn';
  endpoint.identityLocator = null;
  endpoint.throwAfterFirstSend = true;
  const clock = new FakeClock();
  const router: CoordinatorRouter = { decide: async (input) => input.outcomeContext.length === 0
    ? sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'first turn', artifactIds: [],
      }, input)
    : finishDecision() };
  const first = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router,
    clock, ids: new SequentialIds(), instanceId: 'before-lost-ack',
  });
  await first.start();
  await first.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await first.createTask({
    workspaceId: 'workspace-1', goal: 'recover a lost first-turn ack', agentFolder: '.',
  });
  await first.runUntilIdle({ maxOperations: 4 });
  const [sent] = await database.listAttempts(task.taskId);
  assert.ok(sent?.sendStartedAt);
  assert.equal(sent?.state.delivery, 'unknown');
  assert.equal((await database.listSessions('workspace-1'))[0]?.nativeLocator, 'pending-first-turn');
  await first.shutdown();
  database.close();

  endpoint.observedBoundLocator = 'native-thread:one';
  endpoint.operationLog = [];
  database = await openCoordinatorDatabase({ userDataDir });
  const restarted = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router,
    clock, ids: new SequentialIds(), instanceId: 'after-lost-ack',
  });
  await restarted.start();
  await restarted.runUntilIdle();

  assert.equal(endpoint.submissions, 1, 'the accepted first turn is never resent');
  assert.equal(endpoint.attachCalls, 0, 'a provisional session has no conversation to attach');
  assert.ok(endpoint.operationLog.includes('observe'), 'the turn is read under the provisional locator, by its record');
  assert.equal((await database.listSessions('workspace-1'))[0]?.nativeLocator, 'native-thread:one');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed', JSON.stringify({
    attempts: await database.listAttempts(task.taskId), events: await database.listEvents(task.taskId),
  }));
});
