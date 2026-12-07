import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { NativeTurnFailedError } from '@native-ai/endpoint';
import {
  CoordinatorService,
  DurableNativeRouter,
  type CoordinatorRouter,
  type RouterTurnRecord,
} from '../src/index.ts';

import {
  targets,
  sendDecision,
  FakeClock,
  FakeEndpoint,
  askUserDecision,
  finishDecision,
  ManualClock,
  plannerOnItsOwnSurface,
  policy,
  SequentialIds,
  TARGET,
} from './service-test-support.ts';
import { RouterAdapter, setup as setupRouted } from './native-router-support.ts';
import { assertPausedFor } from './pause-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

test('a native safety refusal is preserved and pauses the task without provider-shopping reroute', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-safety-refusal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.uniqueCreateLocators = true;
  endpoint.submitAsRunning = true;
  const observe = endpoint.observe.bind(endpoint);
  endpoint.observe = async (...args) => {
    const snapshot = await observe(...args);
    return {
      ...snapshot,
      state: { ...snapshot.state, turn: 'failed' },
      detail: 'The native product refused this action as unsafe.',
      classification: 'safety_refusal',
    };
  };
  let routingCalls = 0;
  const routedOutcomeSnapshots: string[][] = [];
  const routedEvents: string[][] = [];
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => {
      routingCalls++;
      routedOutcomeSnapshots.push(input.outcomeContext.map(({ failureClassification, finding }) =>
        `${failureClassification ?? ''}: ${finding}`));
      routedEvents.push((input.refused ?? []).map(({ summary }) => summary));
      return routingCalls === 1
        ? sendDecision({
            kind: 'create_assignment', targetId: TARGET.targetId, objective: 'unsafe action', artifactIds: [],
          }, input)
        : askUserDecision('What next?');
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'safety-refusal',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'perform unsafe action', agentFolder: '.',
  });
  await service.runUntilIdle();

  const refused = await assertPausedFor(database, task.taskId,
    'the native product refused it for safety: The native product refused this action as unsafe.');
  assert.equal(refused.type, 'safety_refusal');
  assert.ok(routingCalls >= 1);
  assert.equal(routedOutcomeSnapshots.some((notes) => notes.some((note) => note.includes('safety'))), false);
  assert.equal((await database.listOutcomes(task.taskId))[0]?.failureClassification, 'safety_refusal');

  // The refusal is the owner's to read: once the owner resumes, the router is not handed it as an event to act on.
  const routedBefore = routingCalls;
  await service.resumeTask(task.taskId);
  await service.runUntilIdle();
  assert.ok(routingCalls > routedBefore, 'the resumed task routed again');
  assert.deepEqual(routedEvents.slice(routedBefore).flat(), [], 'nor listed as a refusal');
});

test('restart recovery records one explicit unknown usage measurement for an already-ready attempt', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-usage-ready-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  const userDataDir = join(root, 'user-data');
  await mkdir(workspaceDir);
  let database = await openCoordinatorDatabase({ userDataDir });
  t.after(() => database.close());
  const bounded = policy();
  bounded.autonomy.max_new_assignments_per_task = 1;
  await database.savePolicy(bounded, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const router: CoordinatorRouter = { decide: async (input) => input.outcomeContext.length === 0
    ? sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'recover usage', artifactIds: [],
      }, input)
    : finishDecision() };
  const first = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router,
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'usage-before-restart',
  });
  await first.start();
  await first.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await first.createTask({ workspaceId: 'workspace-1', goal: 'recover usage evidence', agentFolder: '.' });
  await first.runUntilIdle({ maxOperations: 4 });
  const [attempt] = await database.listAttempts(task.taskId);
  assert.ok(attempt);
  await database.updateAttempt(attempt.attemptId, {
    state: { delivery: 'acknowledged', turn: 'completed', artifact: 'ready' },
    updatedAt: '2026-09-19T00:10:00.000Z',
    resultArtifactIds: [],
  });
  assert.equal((await database.readAttempt(attempt.attemptId))?.state.artifact, 'ready');
  await first.shutdown();
  database.close();

  database = await openCoordinatorDatabase({ userDataDir });
  const restartClock = new FakeClock();
  restartClock.advanceTo('2026-09-19T00:20:00.000Z');
  const restarted = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router,
    clock: restartClock, ids: new SequentialIds(), instanceId: 'usage-after-restart',
  });
  await restarted.start();
  const recovered = await restarted.runUntilIdle();

  const usage = await database.listUsage(task.taskId);
  assert.equal(usage.length, 1, JSON.stringify({ recovered, events: await database.listEvents(task.taskId) }));
  assert.deepEqual({ ...usage[0], observedAt: undefined }, {
    usageId: `usage:${attempt.attemptId}`,
    taskId: task.taskId,
    attemptId: attempt.attemptId,
    providerMeasurement: 'fake/fake-native',
    units: 'unknown',
    value: null,
    scope: 'attempt',
    observedAt: undefined,
    confidence: 'unknown',
  });
});

test('restart recovery records one unknown usage measurement for a router turn stored completed without one', async (t) => {
  const { database } = await setupRouted(t, false);
  const adapter = new RouterAdapter();
  const endpointResolver = { resolve: async () => adapter };
  const service = (instanceId: string) => new CoordinatorService({
    database, endpointResolver, router: new DurableNativeRouter({ database, instanceId: `router-${instanceId}` }),
    instanceId,
  });
  const first = service('usage-before-crash');
  await first.start();
  const task = await first.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await first.runUntilIdle({ maxOperations: 3 });
  const [run] = await database.listRoutingRuns(task.taskId);
  const routerTurn = (await database.readRouterTurn(run!.routingRunId))!;
  // The app is killed while it collects the reply: the turn is stored completed with it, and no usage is recorded.
  const now = new Date().toISOString();
  const collect = await database.claimNextQueue('usage-before-crash', now, '2999-01-01T00:00:00.000Z');
  assert.deepEqual([collect?.kind, collect?.payload.attemptId], ['collect', routerTurn.attemptId]);
  await database.updateAttempt<RouterTurnRecord>(routerTurn.attemptId, {
    state: { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' },
    updatedAt: now,
    reply: (await adapter.collect()).reply,
  });
  await first.shutdown();
  assert.deepEqual(await database.listUsage(task.taskId), []);

  const restarted = service('usage-after-crash');
  await restarted.start();
  await restarted.runUntilIdle();

  const usage = await database.listUsage(task.taskId);
  assert.deepEqual(usage.map(({ usageId, attemptId, scope, value }) => ({ usageId, attemptId, scope, value })), [{
    usageId: `usage:${routerTurn.attemptId}`, attemptId: routerTurn.attemptId, scope: 'router_attempt', value: null,
  }]);
});

test('a worker\'s turn asks for no source coverage', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-source-coverage-'));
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
    router: { decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'write the result', artifactIds: [],
        }, input)
      : finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'source-coverage',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'write the result', agentFolder: '.' });
  await service.runUntilIdle();

  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.deepEqual(endpoint.submittedRequests[0]?.constraints, [
    'Do not perform purchases, send messages, trades, transfers, treatment changes, application submissions, or destructive external operations without an exact provider-owned confirmation that the user explicitly approves. If no such native confirmation is available, stop before execution and report the action as blocked.',
  ]);
});

test('a finish with no reply and no answer is accepted and delivers nothing', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-guarded-finish-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'guarded-finish',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'must have evidence', agentFolder: '.' });
  await service.runUntilIdle();
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.deepEqual((await database.listEvents(task.taskId)).find(({ type }) => type === 'goal_finished')?.payload,
    { outcomeIds: [], artifactIds: [], limitations: [] });
});

test('default routing eligibility requires the full core dispatch and artifact operations', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-core-operations-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  const incomplete = targets();
  incomplete[0]!.entry.operations.submit = { support: 'unknown', evidence: 'policy_assessment' };
  offerTargets(database, incomplete);
  let eligibleCount = -1;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async (input) => {
      eligibleCount = input.eligible.length;
      return finishDecision({ answer: 'no dispatch' });
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'core-operations',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  await service.createTask({ workspaceId: 'workspace-1', goal: 'must fail closed', agentFolder: '.' });
  await service.runUntilIdle();
  assert.equal(eligibleCount, -1, 'routing itself is blocked when no target supports its required operations');
  assert.equal((await database.listTasks())[0]?.state, 'paused');
});

test('an exact pre-bound browser session can bootstrap through identify and attach without create', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-attach-bootstrap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const attachOnly = targets();
  attachOnly[0]!.entry = {
    ...attachOnly[0]!.entry,
    operations: {
      ...attachOnly[0]!.entry.operations,
      create: { support: 'unsupported', evidence: 'policy_assessment' },
      attach: { support: 'supported', evidence: 'policy_assessment' },
    },
  };
  // The worker holds the one bound conversation, so the router runs on a surface of its own.
  const configured = policy();
  plannerOnItsOwnSurface(configured, attachOnly);
  await database.savePolicy(configured, 0);
  offerTargets(database, attachOnly);
  const endpoint = new FakeEndpoint();
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'use exact bound session', artifactIds: [],
        }, input)
      : finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'attach-bootstrap',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'attach existing browser session', agentFolder: '.',
  });
  await service.runUntilIdle();
  assert.equal(endpoint.createCalls, 0);
  assert.equal(endpoint.attachCalls, 1);
  assert.equal(endpoint.submissions, 1);
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});
test('a conversation taken by another session after planning is never attached, so the native product is untouched', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-attach-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const attachOnly = targets();
  attachOnly[0]!.entry = {
    ...attachOnly[0]!.entry,
    operations: {
      ...attachOnly[0]!.entry.operations,
      create: { support: 'unsupported', evidence: 'policy_assessment' },
      attach: { support: 'supported', evidence: 'policy_assessment' },
    },
  };
  const configured = policy();
  plannerOnItsOwnSurface(configured, attachOnly);
  await database.savePolicy(configured, 0);
  offerTargets(database, attachOnly);
  const endpoint = new FakeEndpoint();
  const identify = endpoint.identify.bind(endpoint);
  let taken = false;
  // Another session binds the one conversation after the assignment exists and before the worker's open commits.
  endpoint.identify = async () => {
    const [task] = await database.listTasks();
    if (!taken && task && (await database.listAssignments(task.taskId)).length > 0) {
      taken = true;
      await database.putSession('workspace-1', {
        sessionId: 'other-holder', controlRevision: 1, purpose: 'worker', requested: TARGET,
        nativeLocator: 'fake-session', observedModel: TARGET.key.modelId,
        observedEffort: TARGET.key.effortId, evidence: 'control_observed', workspaceBindingIds: ['workspace-1'],
        state: 'ready', controllerInstanceId: 'elsewhere',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    }
    return identify();
  };
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => input.outcomeContext.length === 0 && !taken
      ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'use exact bound session', artifactIds: [],
        }, input)
      : finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'attach-race',
  });
  const refusals: string[] = [];
  service.subscribe((event) => { if (event.type === 'configuration_changed') refusals.push(event.detail ?? ''); });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'attach a conversation someone else takes', agentFolder: '.',
  });
  await service.runUntilIdle();
  assert.equal(taken, true);
  assert.deepEqual(refusals, ['native conversation is held by open session other-holder']);
  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
  assert.equal(endpoint.attachCalls, 0);
  assert.equal(endpoint.submissions, 0);
  const holders = (await database.listSessions('workspace-1'))
    .filter((session) => session.nativeLocator === 'fake-session' && session.state !== 'closed');
  assert.deepEqual(holders.map(({ sessionId }) => sessionId), ['other-holder']);
});
test('a turn is read from its own record, whatever attempt its submission and observations name', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-submit-correlation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.echoedAttemptId = 'different-attempt';
  endpoint.submitAsRunning = true;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'correlate', artifactIds: [],
      }, input)
      : finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'submit-correlation',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'correlate', agentFolder: '.' });
  await service.runUntilIdle();
  const [attempt] = await database.listAttempts(task.taskId);
  assert.deepEqual([attempt?.state.delivery, attempt?.state.turn], ['acknowledged', 'completed']);
  assert.deepEqual((await database.listArtifacts(task.taskId)).map(({ producerAttemptId }) => producerAttemptId),
    [attempt?.attemptId]);
});

// A turn's record says when it was first read acknowledged: every later observe that reads it running or completed
// leaves that time as it was, so the record shows how soon the page showed the turn, not when it was last read.
test('a turn records when it was first read acknowledged, not when it was last', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-first-acknowledged-'));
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
  const clock = new ManualClock();
  const observedAt: string[] = [];
  const observe = endpoint.observe.bind(endpoint);
  endpoint.observe = async (locator, turn) => {
    observedAt.push(clock.now());
    if (observedAt.length === 3) endpoint.observeAsRunning = false;
    return observe(locator, turn);
  };
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'acknowledge', artifactIds: [],
      }, input)
      : finishDecision() },
    clock, ids: new SequentialIds(), instanceId: 'first-acknowledged',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'acknowledge', agentFolder: '.' });
  for (let round = 0; round < 100; round++) {
    await service.runUntilIdle();
    const wake = await database.nextQueueWakeAt();
    if (!wake) break;
    clock.advanceTo(wake);
  }
  const [attempt] = await database.listAttempts(task.taskId);
  assert.equal(attempt?.state.turn, 'completed');
  assert.equal(new Set(observedAt).size, 3, `read three times, each later: ${observedAt.join(' ')}`);
  assert.equal(attempt?.acknowledgedAt, observedAt[0], 'the first observe that read it acknowledged');
});

// A browser turn is sent before its page shows it: its first observes read it still sending, its delivery as its
// submission left it. The record's acknowledgement time is the first observe that read it shown, not the one before it
// that read it sending, which would put the page's showing of the turn earlier than the page showed it.
test('a turn read still sending records no acknowledgement until an observe reads it shown, and then that one', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-acknowledged-after-sending-'));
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
  const submit = endpoint.submit.bind(endpoint);
  endpoint.submit = async (locator, turn) => {
    const handle = await submit(locator, turn);
    return { ...handle, state: { ...handle.state, delivery: 'unknown' } };
  };
  const clock = new ManualClock();
  const observedAt: string[] = [];
  const acknowledgedBefore: Array<string | undefined> = [];
  const observe = endpoint.observe.bind(endpoint);
  endpoint.observe = async (locator, turn) => {
    observedAt.push(clock.now());
    acknowledgedBefore.push((await database.readAttempt(turn.attemptId))?.acknowledgedAt);
    if (observedAt.length === 3) endpoint.observeAsRunning = false;
    const observed = await observe(locator, turn);
    return observedAt.length === 1 ? { ...observed, state: { ...observed.state, delivery: turn.state.delivery } }
      : observed;
  };
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'acknowledge late', artifactIds: [],
      }, input)
      : finishDecision() },
    clock, ids: new SequentialIds(), instanceId: 'acknowledged-after-sending',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'acknowledge late', agentFolder: '.' });
  for (let round = 0; round < 100; round++) {
    await service.runUntilIdle();
    const wake = await database.nextQueueWakeAt();
    if (!wake) break;
    clock.advanceTo(wake);
  }
  const [attempt] = await database.listAttempts(task.taskId);
  assert.equal(attempt?.state.turn, 'completed');
  assert.equal(new Set(observedAt).size, 3, `read three times, each later: ${observedAt.join(' ')}`);
  assert.equal(acknowledgedBefore[1], undefined, 'the observe that read it sending records no acknowledgement');
  assert.equal(attempt?.acknowledgedAt, observedAt[1], 'the first observe that read it shown');
});

// When a turn was first read acknowledged is the one time its record's delivery first became so, whichever reading
// made it so: an observe, a submit that read it shown, or a read that found its reply ended on the page without an
// answer, which fails it as acknowledged. The file panel and timeline show it as when the seat received its inputs.
test('a turn records when it was first read acknowledged, whichever reading read it so', async (t) => {
  for (const reading of ['submit', 'failed on page'] as const) {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-acknowledged-by-any-reading-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    await database.savePolicy(policy(), 0);
    offerTargets(database, targets());
    const endpoint = new FakeEndpoint();
    const clock = new ManualClock();
    const readAt: string[] = [];
    // Each reading comes a minute after what came before it.
    const read = () => {
      clock.advanceTo(new Date(Date.parse(clock.now()) + 60_000).toISOString());
      readAt.push(clock.now());
    };
    if (reading === 'failed on page') {
      endpoint.submitAsRunning = true;
      const submit = endpoint.submit.bind(endpoint);
      endpoint.submit = async (locator, turn) => {
        const handle = await submit(locator, turn);
        return { ...handle, state: { ...handle.state, delivery: 'unknown' } };
      };
      endpoint.observe = async () => {
        read();
        throw new NativeTurnFailedError('observe unknown: the provider ended the reply without an answer: Server busy');
      };
    } else {
      const submit = endpoint.submit.bind(endpoint);
      endpoint.submit = async (locator, turn) => (read(), submit(locator, turn));
    }
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => endpoint },
      router: { decide: async (input) => input.outcomeContext.length === 0
        ? sendDecision({ kind: 'create_assignment', targetId: TARGET.targetId, objective: 'read', artifactIds: [] }, input)
        : finishDecision() },
      clock, ids: new SequentialIds(), instanceId: 'acknowledged-by-any-reading',
    });
    await service.start();
    await service.addWorkspace({
      workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
    });
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'read', agentFolder: '.' });
    for (let round = 0; round < 20; round++) {
      await service.runUntilIdle();
      const wake = await database.nextQueueWakeAt();
      if (!wake) break;
      clock.advanceTo(wake);
    }
    const [attempt] = await database.listAttempts(task.taskId);
    assert.equal(attempt?.state.delivery, 'acknowledged', reading);
    assert.equal(attempt?.state.turn, reading === 'submit' ? 'completed' : 'failed', reading);
    assert.equal(readAt.length, 1, reading);
    assert.equal(attempt?.acknowledgedAt, readAt[0], `${reading}: the reading that first read it acknowledged`);
    assert.notEqual(attempt?.acknowledgedAt, attempt?.preparedAt, `${reading}: preparing a turn is no reading of it`);
  }
});

// A turn the provider put in another conversation than its chat's was taken, but not in this chat: it ends as a taken
// turn that failed, its reply unread and never sent again; its step is blocked and its task routes again. The chat
// keeps its exact conversation, so the stray one is never adopted.
for (const reading of ['submit', 'observe'] as const) {
  test(`a turn its ${reading} finds in another conversation blocks its step and routes, the chat keeping its own`,
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'native-ai-locator-correlation-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const workspaceDir = join(root, 'workspace');
      await mkdir(workspaceDir);
      const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
      t.after(() => database.close());
      await database.savePolicy(policy(), 0);
      offerTargets(database, targets());
      const endpoint = new FakeEndpoint();
      endpoint.submitAsRunning = reading === 'observe';
      if (reading === 'submit') endpoint.submittedBoundLocator = 'different-native-session';
      else endpoint.observedBoundLocator = 'different-native-session';
      const service = new CoordinatorService({
        database, endpointResolver: { resolve: async () => endpoint },
        router: { decide: async (routed) => routed.outcomeContext.length > 0 ? finishDecision() : sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'bind exactly', artifactIds: [],
        }, routed) },
        clock: new FakeClock(), ids: new SequentialIds(), instanceId: `locator-correlation-${reading}`,
      });
      await service.start();
      await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
      const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'bind exactly', agentFolder: '.' });
      await service.runUntilIdle({ maxOperations: 40 });

      const [session] = await database.listSessions('workspace-1');
      const [attempt, ...others] = await database.listAttempts(task.taskId);
      assert.equal(session?.nativeLocator, 'fake-session', 'the chat keeps its exact conversation');
      assert.equal(others.length, 0);
      assert.equal(attempt?.state.turn, 'failed');
      assert.notEqual(attempt?.state.delivery, 'failed', 'the turn was taken, not unsent');
      assert.equal(attempt?.ambiguityReason, 'the provider put the turn in another conversation than this chat\'s; ' +
        'its reply is not read and it was not sent again');
      assert.equal(endpoint.submissions, 1, 'it is never sent again');
      assert.deepEqual(await database.listArtifacts(task.taskId), [], 'its reply is not read');
      assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
      const events = (await database.listEvents(task.taskId)).map(({ type }) => type);
      assert.ok(events.includes('worker_blocked'), 'the step is routed to the planner');
      assert.deepEqual(events.filter((type) => ['reconciliation_required', 'operation_failed', 'routing_blocked']
        .includes(type)), [], 'the task never pauses');
      assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    });
}

test('a provisional fresh session binds only through its turn-owned submission result', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-provisional-session-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.createLocator = 'pending-first-turn';
  endpoint.identityLocator = null;
  endpoint.submittedBoundLocator = 'fake-session';
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'bind fresh session', artifactIds: [],
        }, input)
      : finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'provisional-session',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'bind fresh session', agentFolder: '.' });
  await service.runUntilIdle();
  assert.equal((await database.listSessions('workspace-1'))[0]?.nativeLocator, 'fake-session');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});
