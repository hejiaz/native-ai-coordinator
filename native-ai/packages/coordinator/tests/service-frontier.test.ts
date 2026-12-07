import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { validatePolicy } from '@native-ai/policy';
import type { AttemptSnapshot } from '@native-ai/endpoint';
import type { PlannerDecision } from '@native-ai/routing';
import { CoordinatorService, RouterTurnPendingError, type CoordinatorRouter } from '../src/index.ts';
import {
  askUserDecision,
  FakeClock,
  FakeEndpoint,
  SequentialIds,
  TARGET,
  targets,
  optionTo,
  policy,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

test('one frontier\'s steps complete independently, and the planner is asked again only once none is under way', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-frontier-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const configured = JSON.parse(JSON.stringify(policy()));
  configured.autonomy.max_parallel_native_turns = 3;
  configured.autonomy.max_new_assignments_per_task = 3;
  configured.planning_defaults.max_concurrent_workers = 2;
  configured.providers['fake-b'] = { accounts: { 'fake-account-b': structuredClone(configured.providers.fake.accounts['fake-account']) } };
  await database.savePolicy(validatePolicy(configured), 0);
  const configuredCatalog = targets();
  const secondTarget = {
    targetId: 'opaque-surface:second#provider_default',
    surfaceId: 'opaque-surface:second',
    key: {
      providerId: 'fake-b', accountBindingId: 'fake-account-b', nativeModeId: 'work',
      modelId: 'model', effortId: 'provider_default',
    },
  };
  const firstEntry = configuredCatalog[0]!.entry;
  configuredCatalog.push({ entry: {
    ...structuredClone(firstEntry), surfaceId: secondTarget.surfaceId,
    providerId: secondTarget.key.providerId, accountBindingId: secondTarget.key.accountBindingId,
  } });
  offerTargets(database, configuredCatalog);

  let plannerCalls = 0;
  const outcomesSeen: number[] = [];
  const decision: PlannerDecision = { kind: 'send', steps: [
    { to: 'fake/work/model', instruction: 'Try construction A.' },
    { to: 'fake-b/work/model', instruction: 'Try construction B independently.' },
  ] };
  const router: CoordinatorRouter = { decide: async (input) => {
    plannerCalls++;
    outcomesSeen.push(input.outcomeContext?.length ?? 0);
    return input.outcomeContext?.length === 0
      ? decision
      : askUserDecision('Both independent results are ready.');
  } };
  class StaggeredEndpoint extends FakeEndpoint {
    override readonly target = secondTarget;
    override readonly capacityPoolId = 'fake-capacity-b';
    heldAttemptId?: string;
    releaseHeldAttempt = false;

    override async identify() {
      return {
        observed: { accountAlias: 'Fake B', nativeModeId: 'work', modelId: 'model', effortId: 'provider_default' },
        nativeLocator: this.identityLocator,
        evidence: 'control_observed' as const,
      };
    }

    override async submit(locator: string, turn: Parameters<FakeEndpoint['submit']>[1]) {
      const result = await super.submit(locator, turn);
      this.heldAttemptId = turn.attemptId;
      return result;
    }

    override async observe(locator: string, turn: Parameters<FakeEndpoint['observe']>[1]): Promise<AttemptSnapshot> {
      if (turn.attemptId === this.heldAttemptId && !this.releaseHeldAttempt) {
        return {
          attemptId: turn.attemptId,
          state: { delivery: 'acknowledged', turn: 'running', artifact: 'pending' },
          attemptStartedAtMs: Date.now(),
        };
      }
      return super.observe(locator, turn);
    }
  }
  const firstEndpoint = new FakeEndpoint();
  firstEndpoint.createLocator = 'fake-session-a';
  firstEndpoint.identityLocator = 'fake-session-a';
  firstEndpoint.submitAsRunning = true;
  const secondEndpoint = new StaggeredEndpoint();
  secondEndpoint.createLocator = 'fake-session-b';
  secondEndpoint.identityLocator = 'fake-session-b';
  secondEndpoint.submitAsRunning = true;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async (target) => target.targetId === secondTarget.targetId
      ? secondEndpoint : firstEndpoint }, router,
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'frontier-controller',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }, { accountBindingId: 'fake-account-b', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'compare two constructions', agentFolder: '.',
  });

  // The first step's result routes the task while its peer still runs: the harness waits, and asks no planner turn.
  for (let operation = 0; operation < 20; operation++) await service.runUntilIdle({ maxOperations: 1 });

  const firstStageAttempts = await database.listAttempts(task.taskId);
  const firstStageOutcomes = await database.listOutcomes(task.taskId);
  const firstStageEvents = await database.listEvents(task.taskId);
  assert.equal(firstStageOutcomes.length, 1, 'the first step has its result');
  assert.equal(plannerCalls, 1, `no planner turn while a step is under way; events=${JSON.stringify(
    firstStageEvents.map(({ type }) => type))}`);
  const assignments = await database.listAssignments(task.taskId);
  assert.deepEqual(assignments.map(({ objective }) => objective).sort(), [
    'Try construction A.', 'Try construction B independently.',
  ]);
  assert.equal(firstEndpoint.submissions + secondEndpoint.submissions, 2,
    'each frontier action is submitted exactly once');
  assert.deepEqual(assignments.map(({ planning }) => planning?.actionId).sort(), [
    'step-1', 'step-2',
  ]);
  assert.equal(firstStageAttempts.length, 2);
  assert.equal(firstStageAttempts.filter(({ state }) => state.turn === 'completed').length, 1);
  assert.equal(firstStageAttempts.filter(({ state }) => state.turn === 'running').length, 1);
  assert.equal(assignments.filter(({ state }) => state === 'running').length, 1,
    'the assignment lifecycle must reflect its independently running native turn');

  const runRecords = (await database.listRoutingRuns(task.taskId)).filter(({ state }) => state === 'completed');
  const parent = runRecords.find((run) => run?.payload.decision !== undefined);
  assert.deepEqual(parent?.payload.decision, decision, 'the parent run records the planner\'s decision as it made it');
  const executedActions = runRecords.flatMap((run) => {
    const action = run?.payload.action;
    return action && typeof action === 'object'
      ? [action as Record<string, unknown>]
      : [];
  });
  assert.deepEqual(
    executedActions.sort((left, right) => String(left.actionId).localeCompare(String(right.actionId))),
    parent?.payload.actions,
    'each child routing run retains its exact canonical action from the parent decision',
  );
  assert.ok(executedActions.every((action) =>
    runRecords.some((run) => run?.payload.action === action &&
      run.payload.parentDecisionId === parent?.routingRunId)),
  'each executed action remains attributable to its originating planner decision');

  secondEndpoint.releaseHeldAttempt = true;
  for (let operation = 0; operation < 20 && plannerCalls < 2; operation++) {
    await service.runUntilIdle({ maxOperations: 1 });
  }
  const attempts = await database.listAttempts(task.taskId);
  const outcomes = await database.listOutcomes(task.taskId);
  const artifacts = await database.listArtifacts(task.taskId);
  assert.equal(plannerCalls, 2);
  assert.deepEqual(outcomesSeen, [0, 2], 'the planner is asked again with both results');
  assert.equal(attempts.filter(({ state }) => state.turn === 'completed').length, 2);
  assert.equal(outcomes.length, 2);
  assert.deepEqual(artifacts.map(({ artifactId }) => artifactId).sort(),
    attempts.map(({ attemptId }) => `artifact:${attemptId}:reply`).sort(), 'each step\'s reply is its file');
});

test('a queued frontier action goes on across a usage reading that leaves its target usable', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-stale-frontier-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const decision: PlannerDecision = { kind: 'send', steps: [{ to: 'fake/work/model', instruction: 'Do the work.' }] };
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => decision }, clock: new FakeClock(), ids: new SequentialIds(),
    instanceId: 'stale-frontier-controller',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Do one thing', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 1 });
  assert.deepEqual(await database.listAssignments(task.taskId), [], 'the frontier is queued, not yet acted on');
  await database.saveSubscriptionResource({
    resourceId: 'resource:changed', providerId: 'fake', accountBindingId: 'fake-account',
    quotaScopeId: 'fake-account', quotaPoolId: 'fake/work', revision: 1,
    state: 'fresh', ordinaryUsageAllowed: true, planLabel: null, windows: [],
    source: 'local_ledger', confidence: 'derived', interactionImpact: 'out_of_band',
    observedAt: '2026-09-19T00:01:00.000Z', expiresAt: '2026-09-19T00:06:00.000Z',
  }, 0);
  await service.runUntilIdle({ maxOperations: 1 });
  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ objective }) => objective), ['Do the work.']);
  assert.equal((await database.listRoutingRuns(task.taskId)).some(({ state }) => state === 'stale'), false);
});

// A replay is keyed on the step's identity, the decision and action its assignment records, never on its words.
test('a step replayed after it made its assignment sends nothing again, refuses nothing, and records the assignment',
  async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-duplicate-frontier-'));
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
  const decision: PlannerDecision = { kind: 'send', steps: [{ to: 'fake/work/model', instruction: 'Do the work.' }] };
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async () => decision }, clock: new FakeClock(), ids: new SequentialIds(),
    instanceId: 'duplicate-frontier',
  });
  const rejected: string[] = [];
  service.subscribe(({ type, detail }) => { if (type === 'routing_rejected') rejected.push(detail ?? ''); });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Do one thing', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 1 });
  // The queued action arrives twice, as a replay of the same frontier would.
  const [planned] = database['database'].prepare(
    "SELECT payload_json FROM queue_items WHERE kind='route' AND state='ready'",
  ).all();
  const at = '2026-09-19T00:01:00.000Z';
  await database.enqueue({
    queueItemId: 'replayed-action', taskId: task.taskId, kind: 'route', urgency: 85, availableAt: at,
    leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: JSON.parse(String(planned!.payload_json)),
    createdAt: at, updatedAt: at,
  });
  await service.runUntilIdle({ maxOperations: 6 });

  const assignments = await database.listAssignments(task.taskId);
  assert.deepEqual(assignments.map(({ objective }) => objective), ['Do the work.']);
  assert.equal((await database.readTask(task.taskId))?.state, 'active', 'a replay needs nothing of the owner');
  assert.deepEqual(rejected, [], 'a replay is no refused decision');
  assert.deepEqual((await database.listRoutingRuns(task.taskId)).flatMap(({ state, payload }) =>
    payload.alreadySent === undefined ? [] : [[state, payload.alreadySent]]),
  [['completed', assignments[0]!.assignmentId]], 'the replay run names the assignment its step made');
});

test('two steps in the same words to one option in one decision are two steps, and both are sent', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-same-words-frontier-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.uniqueCreateLocators = true;
  let decides = 0;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => ++decides === 1
      ? { kind: 'send', steps: [
          { to: optionTo(routed, TARGET.targetId), instruction: 'Give one independent estimate.' },
          { to: optionTo(routed, TARGET.targetId), instruction: 'Give one independent estimate.' },
        ] }
      : askUserDecision('Do the estimates agree?') },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'same-words-frontier',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Estimate twice', agentFolder: '.' });
  await service.runUntilIdle();

  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ planning }) => planning.actionId),
    ['step-1', 'step-2']);
  assert.equal((await database.listAttempts(task.taskId)).length, 2, 'each step was sent');
  assert.equal(decides, 2, 'the planner is asked again once both are done');
});

// How many new assignments a task may still make is decided where each is recorded (the action executor), counting
// every assignment actually made: a decision with more new chats than the policy leaves room for makes what fits, and
// the step past the cap pauses the task for its owner, who alone can raise it, instead of the planner being asked again.
test('a decision with more new chats than the task may still open makes the first and pauses the task at the next',
  async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-assignment-cap-frontier-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const capped = policy();
  capped.autonomy.max_new_assignments_per_task = 1;
  await database.savePolicy(capped, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  let decides = 0;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => ++decides === 1
      ? { kind: 'send', steps: [
          { to: optionTo(routed, TARGET.targetId), instruction: 'Give one estimate.' },
          { to: optionTo(routed, TARGET.targetId), instruction: 'Give a second, independent estimate.' },
        ] }
      : askUserDecision('Is one estimate enough?') },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'assignment-cap-frontier',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Estimate twice', agentFolder: '.' });
  await service.runUntilIdle();

  const made = async () => (await database.listAssignments(task.taskId)).map(({ planning }) => planning.actionId);
  assert.deepEqual(await made(), ['step-1']);
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  assert.deepEqual((await database.listEvents(task.taskId)).flatMap(({ type, payload }) =>
    type === 'assignment_budget_exhausted' ? [(payload as { detail?: unknown }).detail] : []),
  ['the task has made as many assignments as the policy allows']);
  assert.equal(decides, 1, 'the planner is not asked again');

  await service.resumeTask(task.taskId);
  await service.runUntilIdle();
  assert.equal(endpoint.submissions, 1, 'once the owner resumes the task, the step that fits is sent');
  assert.deepEqual(await made(), ['step-1'], 'the step past the cap is not made');
});

test('the harness waits on every dependency under way, without a planner turn, and records each', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-frontier-wait-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const dependencyIds = ['attempt:first', 'approval:second'];
  let plannerCalls = 0;
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => { plannerCalls++; return askUserDecision('Unreachable'); } },
    clock: new FakeClock(),
    ids: new SequentialIds(),
    instanceId: 'frontier-wait-controller',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Wait exactly', agentFolder: '.' });
  for (const jobId of dependencyIds) {
    await database.putJob({
      version: 1,
      jobId,
      workspaceId: 'workspace-1',
      taskId: task.taskId,
      ownerInstanceId: 'frontier-wait-controller',
      executable: '/bin/true',
      args: [],
      cwd: workspaceDir,
      state: 'running',
      timeoutMs: 30_000,
      maxOutputBytesPerStream: 1_024,
      createdAt: '2026-09-19T00:00:00.000Z',
      startedAt: '2026-09-19T00:00:00.000Z',
      updatedAt: '2026-09-19T00:00:00.000Z',
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
    });
  }
  await service.runUntilIdle();

  const [run] = (await database.listRoutingRuns(task.taskId)).filter(({ state }) => state === 'completed');
  assert.equal(plannerCalls, 0, 'the planner is not asked while its work is under way');
  assert.deepEqual(run?.payload.waiting, [...dependencyIds].sort());
  const waitEvent = (await database.listEvents(task.taskId)).find(({ type }) =>
    type === 'waiting_on_dependencies');
  assert.ok(waitEvent?.payload && typeof waitEvent.payload === 'object' && !Array.isArray(waitEvent.payload));
  assert.deepEqual((waitEvent.payload as Record<string, unknown>).dependencyIds, [...dependencyIds].sort());
});

// Seen live 2026-12-01: a Claude Research step was blocked while a Gemini Deep research step ran, and the planner was
// not asked until that turn ended (two hours later, at the turn limit). A blocked step goes back to the planner at once,
// whatever else is under way (the owner's rule: a failed step is re-routed, never left to stall the task).
for (const [answer, decision] of [['asks', askUserDecision('Asked.')], ['waits', { kind: 'wait' }]] as const)
test(`a blocked step is routed to the planner at once, while another step is still under way; it ${answer}`,
  async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-frontier-blocked-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  let plannerCalls = 0;
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => { plannerCalls++; return decision as PlannerDecision; } },
    clock: new FakeClock(),
    ids: new SequentialIds(),
    instanceId: 'frontier-blocked-controller',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Go on', agentFolder: '.' });
  await database.putJob({
    version: 1, jobId: 'attempt:running', workspaceId: 'workspace-1', taskId: task.taskId,
    ownerInstanceId: 'frontier-blocked-controller', executable: '/bin/true', args: [], cwd: workspaceDir,
    state: 'running', timeoutMs: 30_000, maxOutputBytesPerStream: 1_024, createdAt: '2026-09-19T00:00:00.000Z',
    startedAt: '2026-09-19T00:00:00.000Z', updatedAt: '2026-09-19T00:00:00.000Z', stdout: '', stderr: '',
    stdoutTruncated: false, stderrTruncated: false,
  });
  await database.appendEvent({
    eventId: 'blocked-step', taskId: task.taskId, source: 'native', correlationId: 'blocked-step',
    type: 'worker_blocked', payload: { outcomeId: 'outcome:blocked' }, receivedAt: '2026-09-19T00:00:01.000Z',
  });
  await service.runUntilIdle();

  assert.equal(plannerCalls, 1, 'the planner is asked about the blocked step');
  const waited = (await database.listEvents(task.taskId)).some(({ type }) => type === 'waiting_on_dependencies');
  assert.equal(waited, answer === 'waits', 'only its own answer waits for the step under way');
  assert.equal((await database.readTask(task.taskId))?.state, answer === 'waits' ? 'active' : 'paused');
  assert.equal((await database.listEvents(task.taskId)).find(({ eventId }) => eventId === 'blocked-step')?.handledAt
    !== undefined, true, 'the blocked step is answered, not asked about again');
});

test('a preference change between a frontier\'s commit and its actions leaves every action executed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-frontier-overtaken-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const configured = policy();
  configured.autonomy.max_parallel_native_turns = 3;
  await database.savePolicy(configured, 0);
  offerTargets(database, targets());
  const frontier: PlannerDecision = { kind: 'send', steps: ['a', 'b'].map((id) => ({
    to: 'fake/work/model', instruction: `Do part ${id}.`,
  })) };
  let turns = 0;
  const router: CoordinatorRouter = { decide: async (routed) => {
    turns++;
    if (turns === 1) return frontier;
    // The turn the preference change asks for is still open while the frontier's actions come up.
    if (turns === 2) throw new RouterTurnPendingError();
    return { kind: 'send', steps: [{ to: optionTo(routed, TARGET.targetId), instruction: 'Do part c.' }] };
  } };
  const endpoint = new FakeEndpoint();
  endpoint.uniqueCreateLocators = true;
  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router, clock: new FakeClock(),
    ids: new SequentialIds(), instanceId: 'frontier-overtaken',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Do two things', agentFolder: '.' });
  const at = '2026-09-19T00:00:00.000Z';
  await service.runUntilIdle({ maxOperations: 1 });
  assert.deepEqual(await database.listAssignments(task.taskId), [], 'the frontier is queued, not yet acted on');

  await service.updateTaskPlanningPreferences(task.taskId, {
    ...task.planningPreferences, maxConcurrentWorkers: task.planningPreferences.maxConcurrentWorkers + 1,
  }, task.planningPreferenceRevision);
  await service.runUntilIdle({ maxOperations: 6 });
  assert.equal(turns, 2);
  const [open] = (await database.listRoutingRuns(task.taskId)).filter(({ state }) => state === 'running');
  assert.ok(open, 'the preference change\'s run waits on its open turn');
  await database.enqueue({
    queueItemId: `route:settled:${open.routingRunId}`, taskId: task.taskId, kind: 'route', urgency: 90,
    availableAt: at, leaseOwner: null, leaseExpiresAt: null, state: 'ready',
    payload: { reason: 'router_turn_settled', routingRunId: open.routingRunId }, createdAt: at, updatedAt: at,
  });
  await service.runUntilIdle({ maxOperations: 30 });

  assert.equal(turns, 3);
  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ objective }) => objective).sort(),
    ['Do part a.', 'Do part b.', 'Do part c.']);
});
