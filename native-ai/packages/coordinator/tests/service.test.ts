import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { NativeTurnNotSentError } from '@native-ai/endpoint';

import {
  CoordinatorService,
  RouterTurnLostError,
  type CoordinatorRouter,
  type EndpointResolutionContext,
  type EndpointResolver,
} from '../src/index.ts';

import {
  TARGET,
  targets,
  sendDecision,
  FakeClock, ManualClock,
  FakeEndpoint,
  finishDecision,
  policy,
  SequentialIds,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

test('offline vertical slice survives an unknown send without duplicate submission', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-service-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const userDataDir = join(root, 'user-data');
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const endpoint = new FakeEndpoint();
  const operationLog: string[] = [];
  endpoint.operationLog = operationLog;
  endpoint.throwAfterFirstSend = true;
  const resolutionContexts: EndpointResolutionContext[] = [];
  const resolver: EndpointResolver = { resolve: async (_target, context) => {
    resolutionContexts.push(context);
    return endpoint;
  } };
  const clock = new FakeClock();
  const router: CoordinatorRouter = {
    decide: async (input) => {
      operationLog.push(`route:${input.instructions.at(-1)!.text}`);
      return input.outcomeContext.length === 0
        ? sendDecision({
            kind: 'create_assignment', targetId: TARGET.targetId, objective: 'produce the answer',
            artifactIds: [],
          }, input)
        : finishDecision();
    },
  };

  let database = await openCoordinatorDatabase({ userDataDir });
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  let service = new CoordinatorService({ database, endpointResolver: resolver, router, clock, ids: new SequentialIds(), instanceId: 'controller-a' });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  assert.deepEqual(await database.listGrants('workspace-1'), [],
    'the workspace record alone names the accounts that take part in it');
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Create a result', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 4 });
  assert.equal(endpoint.submissions, 1);
  assert.equal((await database.listAttempts(task.taskId))[0].state.delivery, 'unknown');
  assert.equal((await database.listAssignments(task.taskId)).length, 1, 'duplicate parallel route is deduplicated');
  const firstAttemptId = (await database.listAttempts(task.taskId))[0]!.attemptId;
  await database.enqueue({
    queueItemId: 'duplicate-send-after-marker', taskId: task.taskId, kind: 'send', urgency: 100,
    availableAt: '2026-09-19T00:00:00.000Z', leaseOwner: null, leaseExpiresAt: null, state: 'ready',
    payload: { attemptId: firstAttemptId }, createdAt: '2026-09-19T00:00:00.000Z',
    updatedAt: '2026-09-19T00:00:00.000Z',
  });
  await service.runUntilIdle({ maxOperations: 1 });
  assert.equal(endpoint.submissions, 1, 'a stale send item cannot bypass the durable send marker');
  const secondTask = await service.createTask({ workspaceId: 'workspace-1', goal: 'Second task', agentFolder: '.' });
  await service.addInstruction(secondTask.taskId, 'urgent second instruction', 1);
  operationLog.length = 0;
  database.close();

  database = await openCoordinatorDatabase({ userDataDir });
  service = new CoordinatorService({ database, endpointResolver: resolver, router, clock, ids: new SequentialIds(), instanceId: 'controller-b' });
  await service.start();
  const recovery = await service.runUntilIdle();

  assert.ok(operationLog.indexOf('collect') >= 0);
  // Recovery reads the turn left open before any new routing; another task may be planned before the turn's result is
  // collected, but its own task only after.
  assert.ok(
    operationLog.indexOf('observe') >= 0 &&
      operationLog.indexOf('observe') < operationLog.indexOf('route:urgent second instruction'),
    `recovery reads the open turn before new routing: ${operationLog.join(', ')}`,
  );
  assert.ok(
    operationLog.indexOf('collect') < operationLog.indexOf('route:Create a result'),
    `the turn's own task is planned again only once its result is collected: ${operationLog.join(', ')}`,
  );
  assert.equal(
    endpoint.submittedAttemptIds.filter((attemptId) => attemptId === firstAttemptId).length,
    1,
    'recovery must observe the original exact attempt, never resend',
  );
  assert.equal(recovery.pending, 0, JSON.stringify({
    task: await database.readTask(task.taskId),
    attempts: await database.listAttempts(task.taskId),
    outcomes: await database.listOutcomes(task.taskId),
  }));
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.equal((await database.listArtifacts(task.taskId)).length, 1);
  assert.equal((await database.listOutcomes(task.taskId)).length, 1);
  const firstTaskSessionIds = new Set((await database.listAttempts(task.taskId)).map(({ sessionId }) => sessionId));
  assert.deepEqual(
    (await service.taskView(task.taskId)).sessions.map(({ sessionId }) => sessionId).sort(),
    [...firstTaskSessionIds].sort(),
    'a task view must not expose unrelated sessions from another task in the same workspace',
  );
  assert.ok(resolutionContexts.length > 0);
  assert.ok(resolutionContexts.every((context) =>
    context.workspaceId === 'workspace-1' && context.workspaceRoot === workspaceDir));
  const resolvedSessionIds = new Set(resolutionContexts.flatMap(({ sessionId }) => sessionId ? [sessionId] : []));
  assert.ok([...firstTaskSessionIds].every((sessionId) => resolvedSessionIds.has(sessionId)),
    'a session-scoped endpoint resolution names the exact coordinator session it serves');
  for (const sessionId of resolvedSessionIds) assert.ok(await database.readSession(sessionId), sessionId);
  database.close();
});

test('closing a session asks its transport to release the native surface best-effort, by the exact session', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-close-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const userDataDir = join(root, 'user-data');
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const endpoint = new FakeEndpoint();
  endpoint.uniqueCreateLocators = true;
  const released: Array<string | undefined> = [];
  let releaseFailure: string | undefined;
  let resolvesAfterClose = false;
  let closed = false;
  const resolver: EndpointResolver = {
    resolve: async () => {
      resolvesAfterClose ||= closed;
      return endpoint;
    },
    releaseSession: async (target, context) => {
      assert.equal(target.targetId, TARGET.targetId);
      released.push(context.sessionId);
      if (releaseFailure) throw new Error(releaseFailure);
    },
  };
  const router: CoordinatorRouter = {
    decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'produce the answer',
          artifactIds: [],
        }, input)
      : finishDecision(),
  };
  let database = await openCoordinatorDatabase({ userDataDir });
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  // One clock across restarts, so a release a controller left waiting comes due for the next one.
  const clock = new FakeClock();
  const open = (instanceId: string, endpointResolver: EndpointResolver) => new CoordinatorService({
    database, endpointResolver, router, clock, ids: new SequentialIds(), instanceId,
  });
  let service = open('controller-a', resolver);
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const tasks = [];
  for (const goal of ['First result', 'Second result', 'Third result']) {
    tasks.push(await service.createTask({ agentFolder: '.', workspaceId: 'workspace-1', goal }));
    await service.runUntilIdle();
  }
  const sessionOf = async (taskId: string) => {
    const [sessionId] = new Set((await database.listAttempts(taskId)).map((attempt) => attempt.sessionId));
    return (await database.readSession(sessionId!))!;
  };
  const [first, second, third] = await Promise.all(tasks.map(({ taskId }) => sessionOf(taskId)));
  assert.equal(new Set([first!.sessionId, second!.sessionId, third!.sessionId]).size, 3);

  closed = true;
  releaseFailure = 'bridge unavailable';
  assert.equal((await service.closeSession(first!.sessionId, first!.updatedAt)).state, 'closed',
    'a failed release never fails the durable close');
  await service.runUntilIdle({ maxOperations: 1 });
  assert.deepEqual(released, [first!.sessionId], 'the close is released once it commits');
  database.close();

  releaseFailure = undefined;
  database = await openCoordinatorDatabase({ userDataDir });
  service = open('controller-b', resolver);
  await service.start();
  assert.equal((await service.closeSession(second!.sessionId, second!.updatedAt)).state, 'closed');
  await service.runUntilIdle();
  assert.deepEqual(released.slice(1).sort(), [first!.sessionId, second!.sessionId].sort(),
    'a restarted controller releases each exact session, the refused one again');

  service = open('controller-c', { resolve: resolver.resolve });
  await service.start();
  assert.equal((await service.closeSession(third!.sessionId, third!.updatedAt)).state, 'closed');
  await service.runUntilIdle();
  assert.equal(released.length, 3, 'a transport that holds nothing per session is not asked');
  assert.equal(resolvesAfterClose, false, 'closing never resolves an adapter');
  database.close();
});

test('an uncertain live send is observed through the cached adapter until it completes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-live-observe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.throwAfterFirstSend = true;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'observe live', artifactIds: [],
        }, input)
      : finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'live-observe',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'observe live', agentFolder: '.' });
  await service.runUntilIdle();
  assert.equal(endpoint.submissions, 1, 'a send that may have reached the product is observed, never resent');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

test('the reply an observation names is kept by the turn, and its collect reads that reply', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-observed-reply-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  // The send names no reply; the observation that reads the turn completed names it.
  endpoint.submitAsRunning = true;
  const observe = endpoint.observe.bind(endpoint);
  endpoint.observe = async (locator, turn) => ({ ...await observe(locator, turn), nativeTurnId: 'r1' });
  const collected: Array<string | undefined> = [];
  const collect = endpoint.collect.bind(endpoint);
  endpoint.collect = async (locator, turn) => {
    collected.push(turn.nativeTurnId);
    return collect(locator, turn);
  };
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'name the reply', artifactIds: [],
        }, input)
      : finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'observed-reply',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'name the reply', agentFolder: '.' });
  await service.runUntilIdle();

  assert.equal((await database.listAttempts(task.taskId))[0]?.nativeTurnId, 'r1');
  assert.deepEqual(collected, ['r1']);
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

test('a new instruction makes an in-flight router result stale before dispatch', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-router-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  let release!: () => void;
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const router: CoordinatorRouter = {
    decide: async (routed) => {
      calls++;
      if (calls === 1) { entered(); await blocked; }
      return calls === 1
        ? sendDecision({
            kind: 'create_assignment', targetId: TARGET.targetId, objective: 'stale work', artifactIds: [],
          }, routed)
        : finishDecision({ answer: 'new instruction handled' });
    },
  };
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router,
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'router-race',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'old instruction', agentFolder: '.' });
  const routing = service.runUntilIdle({ maxOperations: 1 });
  await enteredPromise;
  await service.addInstruction(task.taskId, 'new instruction', 1);
  release();
  await routing;
  assert.equal((await database.listAssignments(task.taskId)).length, 0, 'stale router action must not dispatch');
  await service.runUntilIdle();
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.equal(endpoint.submissions, 0);
});

test('an instruction added while its task\'s turn runs is planned once that turn ends', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-instruction-while-running-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;
  // Each planner turn, by the newest instruction it was shown.
  const planned: string[] = [];
  const router: CoordinatorRouter = {
    decide: async (input) => {
      planned.push(input.instructions.at(-1)!.text);
      return planned.length === 1
        ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'long work', artifactIds: [],
        }, input)
        : finishDecision({ answer: 'the later instruction is answered' });
    },
  };
  const clock = new ManualClock();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router, clock, ids: new SequentialIds(),
    instanceId: 'instruction-while-running',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'first', agentFolder: '.' });
  await service.runUntilIdle();
  assert.equal((await database.listAssignments(task.taskId))[0]?.state, 'running', 'the first step is under way');

  await service.addInstruction(task.taskId, 'later', 1);
  await service.runUntilIdle();
  assert.deepEqual(planned, ['first'], 'the planner is not asked while the step it sent is under way');
  const instructionEvent = (await database.listEvents(task.taskId)).find(({ type, payload }) =>
    type === 'instruction' && (payload as { revision?: number }).revision === 2);
  assert.ok(instructionEvent);
  assert.equal(instructionEvent.handledAt, undefined, 'a route that waited never showed its planner the instruction');

  endpoint.observeAsRunning = false;
  for (let round = 0; round < 20; round++) {
    const { nextWakeAt } = await service.runUntilIdle();
    if (!nextWakeAt) break;
    if (Date.parse(nextWakeAt) > Date.parse(clock.now())) clock.advanceTo(nextWakeAt);
  }
  assert.deepEqual((await database.listOutcomes(task.taskId)).map(({ disposition }) => disposition), ['superseded']);
  assert.deepEqual(planned, ['first', 'later'], 'the turn\'s end asks the planner, once, about the instruction it has not seen');
  assert.notEqual((await database.listEvents(task.taskId)).find(({ eventId }) => eventId === instructionEvent.eventId)
    ?.handledAt, undefined, 'and that turn, which the instruction reached in TASK, handles its event');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

test('Stop suppresses a prepared queued send and records cancellation separately', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-stop-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const router: CoordinatorRouter = { decide: async (routed) => sendDecision({
    kind: 'create_assignment', targetId: TARGET.targetId, objective: 'must not send', artifactIds: [],
  }, routed) };
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router,
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'stop-race',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'prepare only', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 3 });
  assert.equal((await database.listAttempts(task.taskId)).length, 1);
  await service.stopTask(task.taskId);
  await service.runUntilIdle();
  assert.equal(endpoint.submissions, 0);
  assert.equal(endpoint.cancellations, 0, 'a prepared unsent attempt is cancelled locally without a native call');
  const attempt = (await database.listAttempts(task.taskId))[0];
  assert.equal(attempt.cancellation?.status, 'acknowledged');
  assert.equal((await database.listAssignments(task.taskId))[0].state, 'cancelled');
  assert.equal((await database.readTask(task.taskId))?.state, 'stopped');
});

test('a newer instruction and Stop terminalize queued assignments that never reached reservation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-unbound-assignment-suppression-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async (routed) => sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'queued only',
      artifactIds: [],
    }, routed) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'unbound-suppression',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const supersededTask = await service.createTask({ workspaceId: 'workspace-1', goal: 'old', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 2 });
  const [superseded] = await database.listAssignments(supersededTask.taskId);
  assert.equal(superseded?.sessionId, null);
  await service.addInstruction(supersededTask.taskId, 'new', 1);
  assert.equal((await database.readAssignment(superseded!.assignmentId))?.state, 'cancelled');
  await service.stopTask(supersededTask.taskId);
  await service.runUntilIdle();

  const stoppedTask = await service.createTask({ workspaceId: 'workspace-1', goal: 'stop', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 2 });
  const [stopped] = await database.listAssignments(stoppedTask.taskId);
  assert.equal(stopped?.sessionId, null);
  await service.stopTask(stoppedTask.taskId);
  assert.equal((await database.readAssignment(stopped!.assignmentId))?.state, 'cancelled');
});

// A paused task's turn whose send never began reached no product, so the pause releases its slot; Resume admits the
// same step again through the one lease rule, and it is sent once (owner, 2026-11-23).
test('Pause releases a prepared send, and Resume sends the same step once', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-pause-resume-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    // The planner sends the step until it replied, then finishes: any later step would be its own decision.
    router: { decide: async (routed) => routed.outcomeContext.some(({ status }) => status === 'candidate_ready')
      ? finishDecision() : sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'preserved send',
        artifactIds: [],
      }, routed) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'pause-resume',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'pause', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 3 });
  await service.pauseTask(task.taskId);
  await service.runUntilIdle();
  assert.equal(endpoint.submissions, 0);
  assert.equal((await database.listAttempts(task.taskId))[0]?.state.delivery, 'failed', 'the pause released it');
  assert.equal((await database.turnLeaseUsage()).all, 0);

  const queuedBeforeResume = await database.pendingQueueCount();
  await service.resumeTask(task.taskId);
  // The step's own open is the recovery: resume brings it forward rather than queueing a second send or a fresh route.
  assert.equal(await database.pendingQueueCount(), queuedBeforeResume);
  await service.runUntilIdle();
  assert.equal(endpoint.submissions, 1);
  assert.equal((await database.listAssignments(task.taskId)).length, 1, 'the same step, sent once');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

test('Stop records cancellation acknowledgment separately and preserves a late native result', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-stop-late-result-'));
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
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'late result', artifactIds: [],
    }, routed) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'stop-late-result',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'stop while running', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 4 });
  assert.equal(endpoint.submissions, 1, 'the native turn must be running before Stop');
  assert.ok((await database.listAttempts(task.taskId))[0]?.sendStartedAt);
  await service.stopTask(task.taskId);
  await service.runUntilIdle();
  const [attempt] = await database.listAttempts(task.taskId);
  assert.equal(endpoint.cancellations, 1);
  assert.equal(attempt.cancellation?.status, 'acknowledged');
  assert.equal(attempt.state.turn, 'completed');
  assert.equal((await database.listAssignments(task.taskId))[0]?.state, 'candidate_ready');
  const [lateOutcome] = await database.listOutcomes(task.taskId);
  assert.equal(lateOutcome?.disposition, 'late');
  assert.equal((await database.readTask(task.taskId))?.state, 'stopped');
});

for (const cancelled of ['unsupported', 'unknown'] as const) {
  test(`Stop of a turn the product ${cancelled === 'unsupported' ? 'cannot cancel' : 'leaves unknown'} stops waiting on it and frees its session`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-stop-uncancelled-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    await database.savePolicy(policy(), 0);
    offerTargets(database, targets());
    const endpoint = new FakeEndpoint();
    endpoint.submitAsRunning = true;
    const observe = endpoint.observe.bind(endpoint);
    let stopped = false;
    endpoint.observe = async (locator, turnId) => {
      const snapshot = await observe(locator, turnId);
      return { ...snapshot, state: { ...snapshot.state, turn: stopped && cancelled === 'unknown' ? 'unknown' : 'running' } };
    };
    endpoint.cancel = async () => cancelled === 'unsupported'
      ? { status: 'unsupported', detail: 'cancel is not supported by this surface profile' }
      : { status: 'requested', detail: 'native cancellation control was requested' };
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => endpoint },
      router: { decide: async (routed) => sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'uncancelled', artifactIds: [],
      }, routed) },
      clock: new FakeClock(), ids: new SequentialIds(), instanceId: `stop-${cancelled}`,
    });
    await service.start();
    await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
    const task = await service.createTask({
      workspaceId: 'workspace-1', goal: 'stop an uncancellable turn', agentFolder: '.',
    });
    await service.runUntilIdle({ maxOperations: 4 });
    assert.equal(endpoint.submissions, 1, 'the native turn must be running before Stop');
    stopped = true;
    await service.stopTask(task.taskId);
    await service.runUntilIdle({ maxOperations: 40 });

    const [attempt] = await database.listAttempts(task.taskId);
    assert.equal(attempt?.state.turn, 'failed', 'the coordinator stops waiting on a turn nothing will resume');
    assert.equal(attempt?.cancellation?.status, cancelled === 'unsupported' ? 'unsupported' : 'requested');
    assert.match(attempt?.ambiguityReason ?? '', /task stopped/);
    const [session] = await database.listSessions('workspace-1');
    assert.equal(await database.readActiveTurn(session!.sessionId), null);
    assert.equal(session?.state, 'ready');
    assert.equal((await service.closeSession(session!.sessionId, session!.updatedAt)).state, 'closed',
      'the owner can then detach the session');
    assert.equal((await database.readTask(task.taskId))?.state, 'stopped');
  });
}

// The owner's cancel of a sent step on an active task whose product cannot cancel it ends the wait: the step ends
// cancelled, its planner plans again, and the session is free to detach. The product may still finish there.
test('a cancel of a running step the product cannot cancel ends the step cancelled and frees its session',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-cancel-uncancellable-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    await database.savePolicy(policy(), 0);
    offerTargets(database, targets());
    const endpoint = new FakeEndpoint();
    endpoint.submitAsRunning = true;
    endpoint.observeAsRunning = true;
    endpoint.cancel = async () => ({ status: 'unsupported', detail: 'cancel is not supported by this surface profile' });
    const decisions: number[] = [];
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => endpoint },
      router: { decide: async (routed) => {
        decisions.push(routed.outcomeContext.length);
        return decisions.length === 1 ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'uncancellable', artifactIds: [],
        }, routed) : finishDecision();
      } },
      clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'cancel-uncancellable',
    });
    await service.start();
    await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'cancel one step', agentFolder: '.' });
    await service.runUntilIdle({ maxOperations: 4 });
    const [running] = await database.listAttempts(task.taskId);
    assert.equal(running?.state.turn, 'running', 'the native turn must be running before the cancel');
    assert.equal((await service.requestSessionCancellation(running!.sessionId, running!.attemptId)).status, 'queued');
    await service.runUntilIdle({ maxOperations: 40 });

    const attempt = await database.readTurn(running!.attemptId);
    assert.equal(attempt?.state.turn, 'failed', 'the coordinator stops waiting on a turn the product cannot cancel');
    assert.equal(attempt?.cancellation?.status, 'unsupported');
    // Seen 2026-12-04: the note read "the product could not cancel it", which reads as Cancel failing. The step is
    // cancelled here; only the provider's own turn goes on.
    assert.equal(attempt?.ambiguityReason, 'cancelled here; cancel is not supported by this surface profile');
    assert.equal((await database.listAssignments(task.taskId))[0]?.state, 'cancelled');
    assert.deepEqual(decisions, [0, 1], 'its planner plans again, told of the cancelled step');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'the task goes on by its planner');
    const [session] = await database.listSessions('workspace-1');
    assert.equal(await database.readActiveTurn(session!.sessionId), null);
    assert.equal((await service.closeSession(session!.sessionId, session!.updatedAt)).state, 'closed',
      'the owner can then detach the session');
    assert.equal(endpoint.submissions, 1, 'the step is never sent again');
  });

for (const failing of ['reconcile', 'cancel', 'active'] as const) {
  test(failing === 'active'
    ? 'an active task whose reads cannot reach the product blocks the step and routes, the turn never resent'
    : `a stopped task whose ${failing} cannot reach the product stops waiting on its turn and frees its session`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-stop-unreachable-'));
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
    const observe = endpoint.observe.bind(endpoint);
    let stopped = false;
    endpoint.observe = async (locator, turnId) => {
      if (stopped) throw new Error('native bridge invocation timed out');
      const snapshot = await observe(locator, turnId);
      return { ...snapshot, state: { ...snapshot.state, turn: 'running' } };
    };
    endpoint.cancel = async () => {
      if (failing === 'cancel') throw new Error('native bridge invocation timed out');
      return { status: 'requested', detail: 'native cancellation control was requested' };
    };
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => endpoint },
      router: { decide: async (routed) => sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'unreachable', artifactIds: [],
      }, routed) },
      clock, ids: new SequentialIds(), instanceId: `stop-unreachable-${failing}`,
    });
    await service.start();
    await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
    const task = await service.createTask({
      workspaceId: 'workspace-1', goal: 'stop an unreachable turn', agentFolder: '.',
    });
    await service.runUntilIdle({ maxOperations: 4 });
    assert.equal(endpoint.submissions, 1, 'the native turn must be running before Stop');
    stopped = true;
    if (failing === 'active') {
      for (let round = 0; round < 5; round++) {
        clock.advanceTo(clock.after(60_000)); // Let the next poll and its one retry come due.
        await service.runUntilIdle({ maxOperations: 40 });
      }
      const [attempt] = await database.listAttempts(task.taskId);
      assert.equal(attempt?.state.turn, 'failed', 'a turn whose reply cannot be read ends');
      assert.match(attempt?.ambiguityReason ?? '', /^the provider took the turn, but its reply could not be read/);
      assert.equal((await database.listAssignments(task.taskId))[0]?.state, 'blocked', 'its step is blocked');
      assert.equal(endpoint.submittedAttemptIds.filter((id) => id === attempt?.attemptId).length, 1, 'never resent');
      assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) =>
        type === 'reconciliation_required' || type === 'operation_failed'), [], 'nothing pauses for it');
      return;
    }
    await service.stopTask(task.taskId);
    await service.runUntilIdle({ maxOperations: 40 });

    const [attempt] = await database.listAttempts(task.taskId);
    assert.equal(attempt?.state.turn, 'failed', 'a stopped task never resumes to read the turn again');
    assert.match(attempt?.ambiguityReason ?? '', failing === 'cancel'
      ? /task stopped with the native turn unresolved; the product could not cancel it: native bridge invocation timed out/
      : /task stopped with the native turn unresolved; native bridge invocation timed out/);
    const [session] = await database.listSessions('workspace-1');
    assert.equal(await database.readActiveTurn(session!.sessionId), null);
    assert.equal(session?.state, 'ready');
    assert.equal((await database.readTask(task.taskId))?.state, 'stopped');
  });
}

// The stopped-turn wait ends only an unresolved turn: a turn whose page showed it ended keeps that page's reason, which
// "task stopped with the native turn unresolved" would replace with a claim the record disproves.
test('a stopped task whose cancel cannot reach the product keeps the reason of a turn its page showed ended', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-stop-ended-'));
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
  const observe = endpoint.observe.bind(endpoint);
  const ended = 'the page shows the reply ended without an answer';
  let stopping = false;
  let reading!: () => void;
  const inFlight = new Promise<void>((resolve) => { reading = resolve; });
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => { answer = resolve; });
  // Stop is pressed while a read is in flight; that read finds the turn ended on its page.
  endpoint.observe = async (locator, turn) => {
    const snapshot = await observe(locator, turn);
    if (!stopping) return { ...snapshot, state: { ...snapshot.state, turn: 'running' } };
    reading();
    await answered;
    return { ...snapshot, state: { ...snapshot.state, turn: 'failed' }, detail: ended };
  };
  endpoint.cancel = async () => { throw new Error('native bridge invocation timed out'); };
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'ends as it is stopped', artifactIds: [],
    }, routed) },
    clock, ids: new SequentialIds(), instanceId: 'stop-ended',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'stop a turn that ends meanwhile', agentFolder: '.',
  });
  await service.runUntilIdle({ maxOperations: 4 });
  assert.equal(endpoint.submissions, 1, 'the native turn must be running before Stop');
  stopping = true;
  clock.advanceTo(clock.after(60_000)); // Let the next poll come due.
  const draining = service.runUntilIdle({ maxOperations: 40 });
  await Promise.race([inFlight, draining.then(() => assert.fail('no read of the turn began'))]);
  await service.stopTask(task.taskId);
  answer();
  await draining;
  await service.runUntilIdle({ maxOperations: 40 });

  const [attempt] = await database.listAttempts(task.taskId);
  assert.equal(attempt?.state.turn, 'failed');
  assert.equal(attempt?.ambiguityReason, ended, 'the failed cancel leaves the reason the page gave');
  assert.equal((await database.readTask(task.taskId))?.state, 'stopped');
});

test('exact-session reopen and cancellation are public durable lifecycle operations', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-session-lifecycle-'));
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
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'cancel exact turn',
      artifactIds: [],
    }, routed) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'session-lifecycle',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'manage one native session', agentFolder: '.',
  });
  await service.runUntilIdle({ maxOperations: 4 });
  const [session] = await database.listSessions('workspace-1');
  const [attempt] = await database.listAttempts(task.taskId);
  assert.ok(session && attempt && (await database.readActiveTurn(session.sessionId))?.attemptId === attempt.attemptId);
  await assert.rejects(() => service.replaceSession(
    task.taskId, session.sessionId, 'Start over.', ['artifact:any'], task.instructionRevision,
  ), /must be cancelled or allowed to finish before replacement/, 'a session its turn holds is not replaced');

  const reopened = await service.reopenSession(session.sessionId);
  assert.equal(reopened.status, 'supported');
  assert.equal(endpoint.reopenCalls, 1);

  const cancellation = await service.requestSessionCancellation(session.sessionId);
  assert.deepEqual(cancellation, { status: 'queued', attemptId: attempt.attemptId, taskId: task.taskId });
  assert.equal((await database.readAttempt(attempt.attemptId))?.cancellation?.status, 'requested');
  assert.equal(endpoint.cancellations, 0, 'native cancellation must occur only after its durable queue commit');
  assert.equal((await service.requestSessionCancellation(session.sessionId)).status, 'already_requested');

  await service.runUntilIdle();
  assert.equal(endpoint.cancellations, 1);
  assert.equal((await database.readAttempt(attempt.attemptId))?.cancellation?.status, 'acknowledged');
  await database.enqueue({
    queueItemId: 'duplicate-session-cancel', taskId: task.taskId, kind: 'cancel', urgency: 100,
    availableAt: '2026-09-19T00:00:00.000Z', leaseOwner: null, leaseExpiresAt: null,
    state: 'ready', payload: { attemptId: attempt.attemptId },
    createdAt: '2026-09-19T00:00:00.000Z', updatedAt: '2026-09-19T00:00:00.000Z',
  });
  await service.runUntilIdle();
  assert.equal(endpoint.cancellations, 1, 'terminal cancellation evidence must make replay observe-only');
});

test('a queued send is rejected if task authority changes after preparation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-stale-send-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'becomes stale',
      artifactIds: [],
    }, routed) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'stale-send',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'prepare only', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 3 });
  await service.addInstruction(task.taskId, 'replace the queued instruction', 1);

  let attempt = (await database.listAttempts(task.taskId))[0];
  for (let i = 0; i < 20 && attempt.state.turn !== 'failed'; i++) {
    await service.runUntilIdle({ maxOperations: 1 });
    attempt = (await database.listAttempts(task.taskId))[0];
  }

  assert.equal(endpoint.submissions, 0);
  assert.equal(attempt.state.turn, 'failed');
  assert.match(attempt.ambiguityReason ?? '', /stale/);
});

test('a task sends only the turns its autonomous budget allows, then pauses instead of evading exhaustion', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-budget-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const limited = policy();
  limited.autonomy.max_autonomous_native_turns_per_task = 1;
  await database.savePolicy(limited, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'work', artifactIds: [],
    }, routed) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'budget',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'bounded', agentFolder: '.' });
  const events: string[] = [];
  service.subscribe((event) => events.push(event.type));
  await service.runUntilIdle();
  // A routing run that sends no provider turn spends nothing, so the one turn goes to the worker.
  const after = (await database.readTask(task.taskId))!;
  assert.deepEqual([after.state, after.remainingTurnBudget], ['paused', 0]);
  assert.equal((await database.listAttempts(task.taskId)).length, 1);
  assert.equal(endpoint.submissions, 1);
  assert.ok(events.includes('budget_exhausted'));
});

// A turn the provider took whose reply stays unreadable past the retries never pauses its task: its step is blocked
// and its task routes again, its planner told the provider took the turn and that it was not sent again. That holds
// whether its page acknowledged it or its client took it, and whether its reads answer unknown or fail.
for (const delivery of ['acknowledged', 'submitted'] as const) {
  for (const read of ['unknown', 'throws'] as const) {
    test(`a ${delivery} worker turn whose reads stay ${read} past the retries blocks its step and routes, never paused`,
      async (t) => {
        await heldWorkerTurn(t, delivery, read);
      });
  }
}

async function heldWorkerTurn(t: TestContext, delivery: 'acknowledged' | 'submitted', read: 'unknown' | 'throws') {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-worker-unknown-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.submitAsRunning = true;
  const observe = endpoint.observe.bind(endpoint);
  const shown = 'no reply or busy control seen 0 s after submit (0 replies on the page); page hidden';
  endpoint.observe = async (locator, turnId) => {
    if (read === 'throws') throw new Error(`observe failed: ${shown}`);
    const snapshot = await observe(locator, turnId);
    return { ...snapshot, state: { ...snapshot.state, delivery, turn: 'unknown' }, detail: shown };
  };
  // The turn's record holds what its submit and readings proved of its delivery.
  const submit = endpoint.submit.bind(endpoint);
  endpoint.submit = async (locator, turn) => {
    const handle = await submit(locator, turn);
    return { ...handle, state: { ...handle.state, delivery } };
  };
  const briefs: Parameters<CoordinatorRouter['decide']>[0][] = [];
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => {
      briefs.push(structuredClone(routed));
      return routed.outcomeContext.length > 0 ? finishDecision() : sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'unknown', artifactIds: [],
      }, routed);
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'worker-unknown',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'unknown turn', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 40 });

  const events = (await database.listEvents(task.taskId)).map(({ type }) => type);
  assert.deepEqual(events.filter((type) => ['reconciliation_required', 'operation_failed', 'routing_blocked']
    .includes(type)), [], 'the task never pauses');
  assert.ok(events.includes('worker_blocked'), 'the step is routed to the planner');
  assert.equal(endpoint.submissions, 1, 'a turn the provider took is never sent again');
  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
  const finding = (await database.listOutcomes(task.taskId))[0]?.conciseFinding ?? '';
  assert.match(finding, /^the provider took the turn, but its reply could not be read after 2 reads \(last page: /);
  assert.ok(finding.includes(shown), finding);
  assert.ok(finding.endsWith('); it was not sent again'), finding);
  assert.equal(briefs.length, 2, 'the planner is asked again, with the step blocked');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
}

test('a paused task keeps watching its in-flight turn slowly and frees the pool once the page shows it ended', async (t) => {
  // A paused task's uncertain turn would otherwise hold the account's capacity pool until the owner pressed Stop,
  // so every other task would wait. It is watched about once a minute and never resent. The owner pauses the task
  // as its turn is sent; an unreadable turn never pauses a task itself.
  for (const failure of ['unknown', 'error', 'resume'] as const) {
    const root = await mkdtemp(join(tmpdir(), `native-ai-held-turn-${failure}-`));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    await database.savePolicy(policy(), 0);
    offerTargets(database, targets());
    const endpoint = new FakeEndpoint();
    endpoint.submitAsRunning = true;
    const observe = endpoint.observe.bind(endpoint);
    let ended = false;
    let reads = 0;
    endpoint.observe = async (locator, turnId) => {
      reads++;
      const snapshot = await observe(locator, turnId);
      if (ended) return { ...snapshot, state: { ...snapshot.state, turn: 'completed' } };
      if (failure === 'error') throw new Error('page did not answer');
      return { ...snapshot, state: { ...snapshot.state, turn: 'unknown' }, detail: 'nothing on the page' };
    };
    let pause = async () => {};
    const submit = endpoint.submit.bind(endpoint);
    endpoint.submit = async (locator, turn) => {
      const handle = await submit(locator, turn);
      await pause();
      return handle;
    };
    const clock = new ManualClock();
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => endpoint },
      router: { decide: async (routed) => sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'held', artifactIds: [],
      }, routed) },
      clock, ids: new SequentialIds(), instanceId: `held-turn-${failure}`,
    });
    await service.start();
    await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'held turn', agentFolder: '.' });
    pause = async () => { await service.pauseTask(task.taskId); };
    for (let round = 0; round < 6; round++) {
      await service.runUntilIdle({ maxOperations: 40 });
      clock.advanceTo(clock.after(20_000));
    }
    assert.equal((await database.readTask(task.taskId))?.state, 'paused', `${failure}: the task pauses for the owner`);
    assert.equal((await database.turnLeaseUsage()).all, 1, `${failure}: the uncertain turn still holds its pool`);
    const before = reads;
    clock.advanceTo(clock.after(61_000));
    await service.runUntilIdle({ maxOperations: 40 });
    assert.ok(reads > before, `${failure}: the paused task still watches its turn`);
    if (failure === 'resume') {
      const pending = await database.pendingQueueCount();
      await service.resumeTask(task.taskId);
      assert.equal(await database.pendingQueueCount(), pending, 'resume brings the queued watch forward, never a second one');
      continue;
    }

    ended = true;
    clock.advanceTo(clock.after(61_000));
    await service.runUntilIdle({ maxOperations: 40 });
    assert.equal((await database.turnLeaseUsage()).all, 0, `${failure}: a turn the page shows ended frees its pool`);
    assert.deepEqual((await database.listAttempts(task.taskId)).map(({ state }) => state.turn), ['completed']);
    assert.equal((await database.readTask(task.taskId))?.state, 'paused', `${failure}: resuming stays the owner's call`);
    assert.ok((await database.listEvents(task.taskId)).filter((event) =>
      event.type === 'reconciliation_required' || event.type === 'operation_failed').length <= 1,
    `${failure}: a slow watch tells the owner once, not every minute`);
  }
});

/**
 * A task whose one turn is sent and then always reads as running, under the owner's 30-minute turn-time limit, on a
 * manual clock. Records when each read of the page happened and what the owner was told.
 */
async function overdueTurn(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-overdue-turn-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const limited = policy();
  await database.savePolicy({ ...limited, autonomy: { ...limited.autonomy, max_native_turn_minutes: 30 } }, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.submitAsRunning = true;
  const observe = endpoint.observe.bind(endpoint);
  const readsAt: string[] = [];
  const shown = 'sent; no reply or busy control seen';
  let ended = false;
  endpoint.observe = async (locator, turnId) => {
    readsAt.push(clock.now());
    const snapshot = await observe(locator, turnId);
    return ended ? snapshot : { ...snapshot, state: { ...snapshot.state, turn: 'running' }, detail: shown };
  };
  const clock = new ManualClock();
  let plannerCalls = 0;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    // The planner sends the one step, then finishes once that step is blocked.
    router: { decide: async (routed) => (plannerCalls += 1) > 1 ? finishDecision() : sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'overdue', artifactIds: [],
    }, routed) },
    clock, ids: new SequentialIds(), instanceId: 'overdue-turn',
  });
  const notices: string[] = [];
  service.subscribe((event) => { if (event.type === 'reconciliation_required') notices.push(event.detail ?? ''); });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'overdue turn', agentFolder: '.' });
  return { database, endpoint, readsAt, clock, service, notices, task, plannerCalls: () => plannerCalls,
    /** The page shows the turn ended, its reply drawn. */
    end: () => { ended = true; } };
}

// Seen live 2026-12-01: a Gemini Deep research turn ran past the 120-minute limit and paused the owner's task, which
// then stopped. The owner's rule: a stall never ends in a pause; the step is blocked and its task routes again. The page
// may still be working, so the turn keeps its pool until a read shows it ended, and its late reply is not taken.
test('a worker turn past the owner\'s limit blocks its step once, never resent, and its task goes back to its planner',
  async (t) => {
    const { database, endpoint, clock, service, notices, task, plannerCalls, end } = await overdueTurn(t);
    const runFor = async (minutes: number) => {
      for (let elapsed = 0; elapsed < minutes * 60_000; elapsed += 30_000) {
        await service.runUntilIdle({ maxOperations: 40 });
        clock.advanceTo(clock.after(30_000));
      }
    };
    await runFor(29);
    const [first] = await database.listAttempts(task.taskId);
    assert.equal((await database.listAttempts(task.taskId)).length, 1, 'a running turn within the limit is left alone');
    await runFor(3);
    assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'the task went on, and here finished');
    const limit = 'the native turn has run over the 30-minute limit since it was sent; page: sent; no reply or busy control seen';
    const blocked = (await database.listOutcomes(task.taskId)).filter(({ attemptId }) => attemptId === first!.attemptId);
    assert.deepEqual(blocked.map(({ reportedStatus, conciseFinding }) => [reportedStatus, conciseFinding]),
      [['blocked', limit]], 'its step is blocked once, saying what the page showed');
    assert.equal((await database.readAttempt(first!.attemptId))?.state.turn, 'running',
      'the turn keeps its pool while its page may still be working');
    assert.equal(plannerCalls(), 2, 'the planner was asked about the blocked step');
    assert.equal(endpoint.submittedRequests.filter(({ attemptId }) => attemptId === first!.attemptId).length, 1,
      'the turn is never resent');
    assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'reconciliation_required'),
      [], 'nothing paused the task');
    assert.deepEqual(notices, []);

    end();
    await runFor(2);
    assert.equal((await database.readAttempt(first!.attemptId))?.state.turn, 'failed',
      'once its page shows it ended, the turn frees its pool');
    assert.equal((await database.listOutcomes(task.taskId)).filter(({ attemptId }) => attemptId === first!.attemptId)
      .length, 1, 'its late reply makes no second outcome');
  });

test('a sent worker turn is left alone until exactly the owner\'s limit since it was sent, then blocks its step',
  async (t) => {
    for (const [fromLimitMs, blocks] of [[-1, false], [0, true]] as const) {
      const { database, readsAt, clock, service, task } = await overdueTurn(t);
      await service.runUntilIdle({ maxOperations: 40 });
      const [first] = await database.listAttempts(task.taskId);
      const at = new Date(Date.parse(first!.sendStartedAt!) + 30 * 60_000 + fromLimitMs).toISOString();
      clock.advanceTo(at);
      await service.runUntilIdle({ maxOperations: 40 });

      assert.equal(readsAt.includes(at), true, 'the page was read running at that instant');
      assert.equal((await database.listOutcomes(task.taskId)).some(({ attemptId }) => attemptId === first!.attemptId),
        blocks, `${fromLimitMs} ms from the limit, the step ${blocks ? 'is blocked' : 'is left alone'}`);
      assert.equal((await database.readTask(task.taskId))?.state, blocks ? 'completed' : 'active',
        'a blocked step goes back to the planner, which here finishes');
    }
  });

// A paused task's held turn is read once a minute for as long as it runs, which may be for good; reading it after a
// restart must not keep any other task from being routed.
test('a paused task\'s held turn, read again after a restart, does not hold back other tasks', async (t) => {
  for (const failure of ['unknown', 'error'] as const) {
    const root = await mkdtemp(join(tmpdir(), `native-ai-held-restart-${failure}-`));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    const fourTurns = policy();
    fourTurns.autonomy.max_parallel_native_turns = 4;
    await database.savePolicy(fourTurns, 0);
    offerTargets(database, targets());
    const endpoint = new FakeEndpoint();
    endpoint.submitAsRunning = true;
    endpoint.uniqueCreateLocators = true;
    const observe = endpoint.observe.bind(endpoint);
    endpoint.observe = async (locator, turnId) => {
      const snapshot = await observe(locator, turnId);
      if (failure === 'error') throw new Error('page did not answer');
      return { ...snapshot, state: { ...snapshot.state, turn: 'unknown' }, detail: 'nothing on the page' };
    };
    const routed: string[] = [];
    const router: CoordinatorRouter = { decide: async (input) => {
      routed.push(input.instructions[0]!.text);
      return sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'held', artifactIds: [],
      }, input);
    } };
    const clock = new ManualClock();
    const ids = new SequentialIds();
    const open = (instanceId: string) => new CoordinatorService({
      database, endpointResolver: { resolve: async () => endpoint }, router, clock, ids, instanceId,
    });
    const before = open(`before-${failure}`);
    await before.start();
    await before.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
    const held = await before.createTask({ workspaceId: 'workspace-1', goal: 'held turn', agentFolder: '.' });
    for (let round = 0; round < 6; round++) {
      await before.runUntilIdle({ maxOperations: 40 });
      clock.advanceTo(clock.after(20_000));
    }
    assert.equal((await database.readTask(held.taskId))?.state, 'paused', `${failure}: the task pauses for the owner`);

    const after = open(`after-${failure}`);
    await after.start();
    for (let round = 0; round < 3; round++) {
      await after.runUntilIdle({ maxOperations: 40 });
      clock.advanceTo(clock.after(61_000));
    }
    const next = await after.createTask({ workspaceId: 'workspace-1', goal: 'next task', agentFolder: '.' });
    await after.runUntilIdle({ maxOperations: 40 });
    assert.deepEqual(routed.filter((goal) => goal === 'next task'), ['next task'], `${failure}: the next task is routed`);
    assert.equal((await database.readTask(next.taskId))?.state, 'active');
    // The held turn keeps its pool's one worker slot, so the next task's worker waits for it rather than starting.
    assert.equal((await database.turnLeaseUsage()).all, 1, `${failure}: the held turn still holds its pool`);
  }
});

test('polls that read a turn running never spend the retry its one later unknown observation may take', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-worker-running-unknown-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.submitAsRunning = true;
  const observe = endpoint.observe.bind(endpoint);
  const states: string[] = [];
  const clock = new FakeClock();
  endpoint.observe = async (locator, turnId) => {
    const snapshot = await observe(locator, turnId);
    // Five polls read it running, one reads nothing (a page between renders), then it completes.
    const turn = states.length < 5 ? 'running' : states.length === 5 ? 'unknown' : snapshot.state.turn;
    states.push(turn);
    return { ...snapshot, state: { ...snapshot.state, turn } };
  };
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'long', artifactIds: [],
    }, routed) },
    clock, ids: new SequentialIds(), instanceId: 'worker-running-unknown',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'long turn', agentFolder: '.' });
  for (let round = 0; round < 10; round++) {
    await service.runUntilIdle({ maxOperations: 80 });
    clock.advanceTo(clock.after(60_000)); // Let the backed-off poll come due.
  }

  assert.deepEqual(states.slice(0, 7), ['running', 'running', 'running', 'running', 'running', 'unknown', 'completed']);
  assert.deepEqual((await database.listEvents(task.taskId)).filter((event) => event.type === 'reconciliation_required'), []);
  assert.deepEqual((await database.listAttempts(task.taskId)).map(({ state }) => state.turn), ['completed']);
});

test('a lost router turn is routed again in a new chat rather than pausing the task', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-router-lost-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  let calls = 0;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => {
      calls++;
      if (calls === 1) throw new RouterTurnLostError('native router turn lost: session tab is gone; never resent');
      return finishDecision({ answer: 'recovered' });
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'router-lost',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'route after a lost turn', agentFolder: '.',
  });

  await service.runUntilIdle();
  assert.equal(calls, 2);
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'operation_failed'), []);
});

test('routing sends the original goal and every later instruction, oldest first, each by its revision', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-latest-instruction-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const seen: Array<Array<{ revision: number; text: string }>> = [];
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async (input) => {
      seen.push(input.instructions.map(({ revision, text }) => ({ revision, text })));
      return finishDecision({ answer: 'done' });
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'latest-instruction',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'original request', agentFolder: '.' });
  await service.addInstruction(task.taskId, 'replacement instruction', 1);
  await service.runUntilIdle();
  assert.deepEqual(seen, [[
    { revision: 1, text: 'original request' }, { revision: 2, text: 'replacement instruction' },
  ]]);
  assert.equal((await database.readTask(task.taskId))?.goal, 'original request');
  const answerEvent = (await database.listEvents(task.taskId)).find((event) => event.type === 'direct_answer');
  assert.deepEqual(answerEvent?.payload, {
    answer: 'done',
    attribution: 'native_answer',
  });
});

/** A task whose one step's turn `endpoint` fails; the planner sends one step and is logged in `operationLog`. */
async function unsentTurnTask(t: TestContext, endpoint: FakeEndpoint, operationLog: string[]) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-service-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  endpoint.operationLog = operationLog;
  const router: CoordinatorRouter = {
    decide: async (input) => {
      operationLog.push('route');
      return input.outcomeContext.length === 0
        ? sendDecision({
            kind: 'create_assignment', targetId: TARGET.targetId, objective: 'produce the answer',
            artifactIds: [],
          }, input)
        : finishDecision();
    },
  };
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router, clock: new FakeClock(),
    ids: new SequentialIds(), instanceId: 'controller',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Create a result', agentFolder: '.' });
  await service.runUntilIdle();
  return { database, task };
}

// A turn that made nothing is never resent: it ends unsent, and a successor in its session takes its request and its
// lease and is sent within the one retry ceiling. Once the tries are spent the step is blocked and the router decides
// again; the task never pauses for it (owner, 2026-11-23).
test('a worker turn the page provably never sent ends unsent, its successor is tried, then the router decides again', async (t) => {
  const endpoint = new FakeEndpoint();
  const operationLog: string[] = [];
  const submitted: string[] = [];
  endpoint.submit = async (_locator, { attemptId }) => {
    operationLog.push('submit');
    submitted.push(attemptId);
    throw new NativeTurnNotSentError('submit unknown: the turn was not sent: submit must resolve to one element (page shows 0)');
  };
  const { database, task } = await unsentTurnTask(t, endpoint, operationLog);

  const [unsent, successor, ...others] = await database.listAttempts(task.taskId);
  assert.equal(others.length, 0, 'one retry, by the test policy\'s ceiling');
  assert.deepEqual([unsent?.state.delivery, unsent?.state.turn], ['failed', 'failed']);
  assert.match(unsent?.ambiguityReason ?? '', /the turn was not sent/);
  assert.deepEqual([successor?.request.objective, successor?.sessionId], [unsent!.request.objective, unsent!.sessionId],
    'the successor takes the same request in the same chat');
  assert.deepEqual(submitted, [unsent!.attemptId, successor!.attemptId], 'each turn is sent once, never resent');
  assert.deepEqual([successor?.state.delivery, successor?.state.turn], ['failed', 'failed']);
  assert.equal(await database.readActiveTurn(unsent!.sessionId), null);
  assert.equal((await database.turnLeaseUsage()).all, 0, 'no spent turn holds a slot');
  const [step] = await database.listAssignments(task.taskId);
  assert.equal(step?.state, 'blocked');
  assert.deepEqual(operationLog.filter((step) => step === 'route'), ['route', 'route'],
    'the router decides again once the tries are spent');
  assert.notEqual((await database.readTask(task.taskId))?.state, 'paused');
});

test('a worker turn the page never showed as sent by its deadline ends unsent at once, with no delivery to reconcile', async (t) => {
  const endpoint = new FakeEndpoint();
  const operationLog: string[] = [];
  let observed = 0;
  endpoint.submitAsRunning = true;
  endpoint.observe = async () => {
    observed++;
    throw new NativeTurnNotSentError('observe unknown: the turn was not sent: this turn\'s message not seen 180 s after submit');
  };
  const { database, task } = await unsentTurnTask(t, endpoint, operationLog);

  const [unsent, successor, ...others] = await database.listAttempts(task.taskId);
  assert.equal(others.length, 0);
  assert.deepEqual([unsent?.state.delivery, unsent?.state.turn], ['failed', 'failed']);
  assert.match(unsent?.ambiguityReason ?? '', /the turn was not sent/);
  assert.equal(successor?.sessionId, unsent!.sessionId);
  assert.equal(observed, 2, 'each turn is read once: reading it again would only find the same');
  assert.deepEqual(operationLog.filter((step) => step === 'route'), ['route', 'route'],
    'the router decides again once the tries are spent');
  const events = await database.listEvents(task.taskId);
  assert.ok(!events.some(({ type }) => type === 'reconciliation_required'),
    'a turn the page never took is not a delivery the owner must reconcile');
  assert.ok(!events.some(({ type }) => type === 'operation_failed'), 'its task never pauses for it');
});
