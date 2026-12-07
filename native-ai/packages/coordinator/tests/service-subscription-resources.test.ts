import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  defineAdapterCapabilities,
  manifestQuotaPoolId,
  type CollectResult,
  type SubscriptionResourceObservation,
} from '@native-ai/endpoint';
import { CoordinatorService } from '../src/index.ts';
import type { RouterInput } from '@native-ai/routing';
import { taskPlanningPreferencesFromPolicy } from '@native-ai/policy';
import type { ResolvedTarget } from '@native-ai/shared';
import {
  askUserDecision,
  sendDecision,
  FakeClock,
  FakeEndpoint,
  finishDecision,
  ManualClock,
  SequentialIds,
  TARGET,
  targets,
  policy,
} from './service-test-support.ts';
import { asTargets, offerTargets, openCoordinatorDatabase } from './target-support.ts';

class ResourceEndpoint extends FakeEndpoint {
  resourceObservations = 0;
  windowResetsAt: string | null = null;
  resourceObservationImpact: 'out_of_band' | 'requires_idle_control_surface' = 'out_of_band';
  override capabilities() {
    return defineAdapterCapabilities({ subscription_resources: {
      support: 'supported', evidence: 'maintainer_experiment',
    } });
  }
  async observeResources() {
    this.resourceObservations++;
    const value: SubscriptionResourceObservation = {
      providerId: this.target.key.providerId,
      accountBindingId: this.target.key.accountBindingId,
      quotaPoolId: manifestQuotaPoolId(this.target.key.providerId, this.target.key.nativeModeId),
      state: 'fresh',
      ordinaryUsageAllowed: true,
      planLabel: 'test subscription',
      windows: [{ windowId: 'primary', usedPercent: 25, resetsAt: this.windowResetsAt }],
      source: 'native_control_protocol',
      confidence: 'reported',
      interactionImpact: this.resourceObservationImpact,
      observedAt: '2026-09-19T00:01:00.000Z',
      expiresAt: '2026-09-19T00:06:00.000Z',
    };
    return { status: 'supported' as const, value };
  }
}

class CompletionResourceEndpoint extends FakeEndpoint {
  override capabilities() {
    return defineAdapterCapabilities({ subscription_resources: {
      support: 'supported', evidence: 'maintainer_experiment',
    } });
  }

  override async collect(locator: string, turn: Parameters<FakeEndpoint['collect']>[1]): Promise<CollectResult> {
    const result = await super.collect(locator, turn);
    return {
      ...result,
      subscriptionResource: {
        providerId: TARGET.key.providerId,
        accountBindingId: TARGET.key.accountBindingId,
        quotaPoolId: 'fake/work',
        state: 'fresh',
        ordinaryUsageAllowed: true,
        planLabel: 'completion metadata',
        windows: [{ windowId: 'primary', usedPercent: 40, resetsAt: null }],
        source: 'completion_metadata',
        confidence: 'reported',
        interactionImpact: 'out_of_band',
        observedAt: '2026-09-19T00:01:00.000Z',
        expiresAt: '2026-09-19T00:06:00.000Z',
      },
    };
  }
}

test('resource refresh fails closed when catalog support is unknown', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-resource-unknown-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new ResourceEndpoint();
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async () => askUserDecision('unused') },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'resource-unknown-controller',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: TARGET.key.accountBindingId, accountGroupId: 'account' }],
  });

  await assert.rejects(service.refreshSubscriptionResource('workspace-1', TARGET.targetId, 0), /not supported/);
  assert.equal(endpoint.resourceObservations, 0);
});

test('explicit resource refresh is exact, durable, and never submits an inference turn', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-resource-service-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  const snapshot = targets();
  snapshot[0]!.entry = {
    ...snapshot[0]!.entry,
    operations: {
      ...snapshot[0]!.entry.operations,
      subscription_resources: { support: 'supported', evidence: 'maintainer_experiment' },
    },
  };
  offerTargets(database, snapshot);
  const endpoint = new ResourceEndpoint();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async () => askUserDecision('unused') },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'resource-controller',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: TARGET.key.accountBindingId, accountGroupId: 'account' }],
  });

  const result = await service.refreshSubscriptionResource('workspace-1', TARGET.targetId, 0);

  assert.equal(result.status, 'supported');
  assert.equal(result.snapshotRevision, 1);
  assert.equal(endpoint.resourceObservations, 1);
  assert.equal(endpoint.submissions, 0);
  const read = await database.readSubscriptionResourceSnapshot();
  assert.equal(read.revision, 1);
  assert.equal(read.records[0]?.windows[0]?.usedPercent, 25);
});

test('a resource reading that needs an idle control surface waits while a turn holds a session there', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-resource-idle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  const snapshot = targets();
  snapshot[0]!.entry.operations.subscription_resources = { support: 'supported', evidence: 'maintainer_experiment' };
  offerTargets(database, snapshot);
  const endpoint = new ResourceEndpoint();
  endpoint.resourceObservationImpact = 'requires_idle_control_surface';
  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'hold the session', artifactIds: [],
      }, input)
      : finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'resource-idle-controller',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: TARGET.key.accountBindingId, accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'hold the session', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 20 });
  const [held] = await database.listAttempts(task.taskId);
  assert.equal((await database.readActiveTurn(held!.sessionId))?.attemptId, held!.attemptId);

  assert.deepEqual(await service.refreshSubscriptionResource('workspace-1', TARGET.targetId, 0), {
    status: 'unknown', detail: 'subscription resource observation requires an idle control surface',
  });
  assert.equal(endpoint.resourceObservations, 0);
  assert.equal((await database.readSubscriptionResourceSnapshot()).revision, 0);

  endpoint.observeAsRunning = false;
  await service.runUntilIdle({ maxOperations: 20 });
  assert.equal(await database.readActiveTurn(held!.sessionId), null);
  assert.equal((await service.refreshSubscriptionResource('workspace-1', TARGET.targetId, 0)).status, 'supported');
  assert.equal(endpoint.resourceObservations, 1);
});

test('planning receives the exact effective resource snapshot', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-resource-routing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  await database.saveSubscriptionResource({
    resourceId: 'resource:test', providerId: 'fake', accountBindingId: 'fake-account',
    quotaPoolId: 'fake/work', quotaScopeId: 'fake-account', revision: 1,
    state: 'fresh', ordinaryUsageAllowed: true, planLabel: 'test',
    windows: [{ windowId: 'primary', usedPercent: 30, resetsAt: null }],
    source: 'native_control_protocol', confidence: 'reported', interactionImpact: 'out_of_band',
    observedAt: '2026-09-19T00:00:00.000Z', expiresAt: '2026-09-19T00:00:30.000Z',
  }, 0);
  let received: RouterInput | undefined;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async (input) => {
      received = input;
      return askUserDecision('Done?');
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'resource-routing-controller',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: TARGET.key.accountBindingId, accountGroupId: 'account' }],
  });
  await service.createTask({ workspaceId: 'workspace-1', goal: 'Route with resource evidence', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 1 });

  assert.deepEqual(received?.targetContextById?.[TARGET.targetId]?.allowance, {
    state: 'stale', remainingPercent: 70,
    binding: { windowId: 'primary', kind: 'other', resetsAt: null },
  });
});

test('resource metadata returned with ordinary completion is persisted without another inference turn', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-resource-completion-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new CompletionResourceEndpoint();
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'complete ordinary work',
          artifactIds: [],
        }, input)
      : finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'completion-resource-controller',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: TARGET.key.accountBindingId, accountGroupId: 'account' }],
  });
  await service.createTask({ workspaceId: 'workspace-1', goal: 'Observe completion metadata', agentFolder: '.' });

  await service.runUntilIdle();

  assert.equal(endpoint.submissions, 1, 'resource observation must not create a separate inference turn');
  const resources = await database.readSubscriptionResourceSnapshot();
  assert.equal(resources.revision, 1);
  assert.deepEqual(resources.records.map(({ state, source, interactionImpact }) => ({
    state, source, interactionImpact,
  })), [{ state: 'fresh', source: 'completion_metadata', interactionImpact: 'out_of_band' }]);
});

async function stalePreplanService(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-resource-preplan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  const snapshot = targets();
  snapshot[0]!.entry = {
    ...snapshot[0]!.entry,
    operations: {
      ...snapshot[0]!.entry.operations,
      subscription_resources: { support: 'supported', evidence: 'maintainer_experiment' },
    },
  };
  offerTargets(database, snapshot);
  await database.saveSubscriptionResource({
    resourceId: 'resource:stale', providerId: 'fake', accountBindingId: 'fake-account',
    quotaPoolId: 'fake/work', quotaScopeId: 'fake-account', revision: 1,
    state: 'stale', ordinaryUsageAllowed: null, planLabel: null, windows: [],
    source: 'native_control_protocol', confidence: 'reported', interactionImpact: 'out_of_band',
    observedAt: '2026-09-18T00:00:00.000Z', expiresAt: '2026-09-18T00:05:00.000Z',
  }, 0);
  const planner = { calls: 0 };
  const endpoint = new ResourceEndpoint();
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async () => {
      planner.calls++;
      return askUserDecision('Continue?');
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'preplan-refresh-controller',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: TARGET.key.accountBindingId, accountGroupId: 'account' }],
  });
  return { service, endpoint, planner };
}

test('stale out-of-band resource evidence refreshes before spending a planner turn', async (t) => {
  const { service, endpoint, planner } = await stalePreplanService(t);
  await service.createTask({ workspaceId: 'workspace-1', goal: 'Refresh before planning', agentFolder: '.' });

  await service.runUntilIdle({ maxOperations: 1 });
  assert.equal(endpoint.resourceObservations, 1);
  assert.equal(planner.calls, 0);
  await service.runUntilIdle({ maxOperations: 1 });
  assert.equal(planner.calls, 1);
});

/** Reports usage for the pool of the exact target it was resolved for. */
class SurfaceResourceEndpoint extends ResourceEndpoint {
  override readonly target: ResolvedTarget;
  override readonly capacityPoolId: string;
  constructor(target: ResolvedTarget, capacityPoolId: string, observed: string[]) {
    super();
    this.target = target;
    this.capacityPoolId = capacityPoolId;
    this.observed = observed;
  }
  private readonly observed: string[];
  override async observeResources() {
    const result = await super.observeResources();
    this.observed.push(this.capacityPoolId);
    return result;
  }
}

test('every stale out-of-band record the task could use refreshes before one planner turn', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-resource-preplan-all-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  const [base] = targets();
  const secondSurfaceId = 'opaque-surface:second-router';
  const twoModes = policy();
  twoModes.providers.fake!.accounts['fake-account']!.modes.work2 = structuredClone(twoModes.providers.fake!.accounts['fake-account']!.modes.work!);
  await database.savePolicy(twoModes, 1);
  const supported = { ...base!.entry, operations: {
    ...base!.entry.operations,
    subscription_resources: { support: 'supported' as const, evidence: 'maintainer_experiment' as const },
  } };
  offerTargets(database, asTargets([supported, { ...supported, nativeModeId: 'work2', surfaceId: secondSurfaceId }]));
  const stale = async (resourceId: string, quotaPoolId: string, revision: number) =>
    database.saveSubscriptionResource({
      resourceId, providerId: 'fake', accountBindingId: 'fake-account', quotaScopeId: 'fake-account', quotaPoolId,
      revision: 1, state: 'stale', ordinaryUsageAllowed: null, planLabel: null, windows: [],
      source: 'native_control_protocol', confidence: 'reported', interactionImpact: 'out_of_band',
      observedAt: '2026-09-18T00:00:00.000Z', expiresAt: '2026-09-18T00:05:00.000Z',
    }, 0, revision);
  await stale('resource:first', 'fake/work', 0);
  await stale('resource:second', 'fake/work2', 1);
  const observed: string[] = [];
  const planner = { calls: 0 };
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async (target) => new SurfaceResourceEndpoint(target,
      target.surfaceId === TARGET.surfaceId ? 'fake-capacity' : 'fake-capacity-2', observed) },
    router: { decide: async () => {
      planner.calls++;
      return askUserDecision('Continue?');
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'preplan-refresh-all',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  await service.createTask({
    workspaceId: 'workspace-1', goal: 'Refresh every stale record before planning', agentFolder: '.',
  });

  await service.runUntilIdle({ maxOperations: 1 });
  assert.deepEqual(observed.sort(), ['fake-capacity', 'fake-capacity-2']);
  assert.equal(planner.calls, 0);
  assert.deepEqual((await database.readSubscriptionResourceSnapshot()).records.map(({ state }) => state), ['fresh', 'fresh']);
  await service.runUntilIdle({ maxOperations: 1 });
  assert.equal(planner.calls, 1);
  assert.equal(observed.length, 2, 'the refreshed route plans without refreshing again');
});

test('a refresh whose window already reset per the local clock plans instead of refreshing again', async (t) => {
  const { service, endpoint, planner } = await stalePreplanService(t);
  // The product reports a reset time the local clock has already passed, so the fresh record reads as stale.
  endpoint.windowResetsAt = '2026-09-19T00:00:00.000Z';
  await service.createTask({ workspaceId: 'workspace-1', goal: 'Refresh once', agentFolder: '.' });

  await service.runUntilIdle({ maxOperations: 4 });
  assert.equal(endpoint.resourceObservations, 1);
  assert.equal(planner.calls, 1);
});

test('when every router target is below the reserve the task waits for the reset without spending a turn', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-router-reset-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const resetAt = '2026-09-19T02:00:00.000Z';
  await database.saveSubscriptionResource({
    resourceId: 'resource:tight', providerId: 'fake', accountBindingId: 'fake-account',
    quotaPoolId: 'fake/work', quotaScopeId: 'fake-account', revision: 1,
    state: 'fresh', ordinaryUsageAllowed: true, planLabel: null,
    windows: [{ windowId: 'five-hour', usedPercent: 95, resetsAt: resetAt }],
    source: 'native_control_protocol', confidence: 'reported', interactionImpact: 'out_of_band',
    observedAt: '2026-09-19T00:00:00.000Z', expiresAt: '2026-09-19T12:00:00.000Z',
  }, 0);
  let routerCalls = 0;
  const clock = new ManualClock();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => {
      routerCalls++;
      return askUserDecision('Proceed?');
    } },
    clock, ids: new SequentialIds(), instanceId: 'router-reset',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const created = await service.createTask({
    workspaceId: 'workspace-1', goal: 'Route after the router resets.', agentFolder: '.',
  });
  await service.runUntilIdle();

  const waiting = await database.readTask(created.taskId);
  assert.equal(routerCalls, 0, 'no router turn runs on a target with no usage to spend');
  assert.equal(waiting?.state, 'active', 'the task is not paused behind a question');
  assert.equal(waiting?.remainingTurnBudget, created.remainingTurnBudget, 'no turn of budget is spent');
  assert.deepEqual((await database.listRoutingRuns(created.taskId)).map(({ state, payload }) =>
    [state, payload.wait]), [['completed', 'every router target is out of usage']]);
  assert.equal(await database.nextQueueWakeAt(), resetAt, 'the reset wakes the task');
  clock.advanceTo(resetAt);
  await service.runUntilIdle();
  assert.equal(routerCalls, 1, 'the reset routes the task again');
});

/** Two router targets on separate surfaces; each call gets its own under-reserve window reset, or none. */
async function routeWithTwoRouterTargets(
  t: TestContext,
  secondResetsAt: string | null,
  unknownBehavior?: 'require_known',
) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-two-router-reset-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  const [base] = targets();
  const secondSurfaceId = 'opaque-surface:second-router';
  const twoModes = policy();
  twoModes.providers.fake!.accounts['fake-account']!.modes.work2 = structuredClone(twoModes.providers.fake!.accounts['fake-account']!.modes.work!);
  await database.savePolicy(twoModes, 1);
  offerTargets(database, asTargets([base!.entry, { ...base!.entry, nativeModeId: 'work2', surfaceId: secondSurfaceId }]));
  const firstResetsAt = '2026-09-19T01:00:00.000Z';
  const tight = (resourceId: string, quotaPoolId: string, resetsAt: string | null) =>
    database.saveSubscriptionResource({
      resourceId, providerId: 'fake', accountBindingId: 'fake-account', quotaScopeId: 'fake-account', quotaPoolId,
      revision: 1, state: 'fresh', ordinaryUsageAllowed: true, planLabel: null,
      windows: [{ windowId: 'five-hour', usedPercent: 95, resetsAt }],
      source: 'native_control_protocol', confidence: 'reported', interactionImpact: 'out_of_band',
      observedAt: '2026-09-19T00:00:00.000Z', expiresAt: '2026-09-19T12:00:00.000Z',
    }, 0);
  await tight('resource:first', 'fake/work', unknownBehavior ? null : firstResetsAt);
  if (secondResetsAt) await tight('resource:second', 'fake/work2', secondResetsAt);
  const blocked: string[] = [];
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => askUserDecision('Proceed?') },
    clock: new ManualClock(), ids: new SequentialIds(), instanceId: 'two-router-reset',
  });
  service.subscribe((event) => { if (event.type === 'routing_blocked') blocked.push(event.detail ?? ''); });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const preferences = taskPlanningPreferencesFromPolicy(policy());
  const created = await service.createTask({
    agentFolder: '.',
    workspaceId: 'workspace-1', goal: 'Route after a router resets.',
    planningPreferences: unknownBehavior
      ? { ...preferences, allowance: { ...preferences.allowance, unknownBehavior } }
      : preferences,
  });
  await service.runUntilIdle();
  const [run] = await database.listRoutingRuns(created.taskId);
  return { database, created, blocked, firstResetsAt, run };
}

test('the selected planner waits for its own reset regardless of the later quota reset of another mode', async (t) => {
  const { database, created, blocked, firstResetsAt, run } =
    await routeWithTwoRouterTargets(t, '2026-09-19T03:00:00.000Z');

  assert.equal(run?.payload.wait, 'every router target is out of usage');
  assert.equal((run?.payload.unavailable as unknown[]).length, 1);
  assert.equal(await database.nextQueueWakeAt(), firstResetsAt);
  assert.deepEqual(blocked, [`Every router target is out of usage until ${firstResetsAt}.`]);
  assert.equal((await database.readTask(created.taskId))?.remainingTurnBudget, created.remainingTurnBudget);
});

test('a selected planner with no known reset pauses even when another mode has a known reset', async (t) => {
  const { database, created, blocked, run } = await routeWithTwoRouterTargets(t, '2026-09-19T03:00:00.000Z', 'require_known');

  assert.notEqual(run?.payload.wait, 'every router target is out of usage');
  assert.equal(blocked.some((detail) => detail.startsWith('Every router target is out of usage')), false);
  const queued = await database.nextQueueWakeAt();
  assert.notEqual(queued, '2026-09-19T01:00:00.000Z', 'nothing wakes the task at the one known reset');
  const task = await database.readTask(created.taskId);
  assert.equal(task?.state, 'paused', 'the task waits for the user instead of routing to no target');
  assert.equal(task?.remainingTurnBudget, created.remainingTurnBudget, 'no turn of budget is spent');
});

