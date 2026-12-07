import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  NativeTurnFailedError, NativeUsageLimitError, manifestQuotaPoolId, validateResourceObservation,
} from '@native-ai/endpoint';

import { CoordinatorService, DurableNativeRouter, type CoordinatorRouter } from '../src/index.ts';
import type { RouterInput } from '@native-ai/routing';
import {
  TARGET, SEARCH, policyWithSearch, sendDecision, FakeClock, FakeEndpoint, finishDecision, policy, SequentialIds, targets,
} from './service-test-support.ts';
import {
  input, nativeRouter, RouterAdapter, routerContext, setup, TARGET as PLANNER,
  targets as routerTargets,
} from './native-router-support.ts';
import { persistSubscriptionResourceObservation } from '../src/routing/resource-observer.ts';
import type { DerivedTarget } from '@native-ai/policy';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

const ENDED = 'the provider ended the reply without an answer';

/** Runs one task whose worker turn reads as `fail` makes it read, routing it once and then finishing. */
async function runEndedTurn(t: TestContext, fail: (endpoint: FakeEndpoint) => void, inputs: RouterInput[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-turn-failed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const endpoint = new FakeEndpoint();
  const operationLog: string[] = [];
  endpoint.operationLog = operationLog;
  fail(endpoint);
  const router: CoordinatorRouter = {
    decide: async (input) => {
      operationLog.push('route');
      inputs.push(input);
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
  const clock = new FakeClock();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router, clock,
    ids: new SequentialIds(), instanceId: 'controller',
  });
  const blocked: string[] = [];
  service.subscribe((event) => { if (event.type === 'routing_blocked') blocked.push(event.detail ?? ''); });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Create a result', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 20 });
  return { database, task, operationLog, service, clock, blocked };
}

// A sent turn whose page shows its reply ended without an answer will not complete: it ends failed at once, before any
// turn limit, its session is freed, and it is never sent again.
for (const [operation, fail] of [
  ['observe', (endpoint: FakeEndpoint) => {
    endpoint.submitAsRunning = true;
    endpoint.observe = async () => { throw new NativeTurnFailedError(`observe unknown: ${ENDED}`); };
  }],
  ['collect', (endpoint: FakeEndpoint) => {
    endpoint.collectFailures = [new NativeTurnFailedError(`collect unknown: ${ENDED}`)];
  }],
] as const) {
  test(`a worker turn whose ${operation} reads its reply ended without an answer fails at once, frees its session, ` +
    'is never resent, and goes back to the router', async (t) => {
    const { database, task, operationLog } = await runEndedTurn(t, fail);
    const [attempt] = await database.listAttempts(task.taskId);
    assert.equal(attempt?.state.turn, 'failed');
    assert.notEqual(attempt?.state.delivery, 'failed', 'the turn was sent');
    assert.match(attempt?.ambiguityReason ?? '', /the provider ended the reply without an answer/);
    assert.doesNotMatch(attempt?.ambiguityReason ?? '', /limit/, 'it ends before any turn limit');
    assert.equal((await database.turnLeaseUsage()).all, 0, 'the ended turn holds no native-turn capacity');
    assert.equal(await database.readActiveTurn(attempt!.sessionId), null);
    assert.equal(operationLog.filter((step) => step === 'submit').length, 1, 'the ended turn is never resent');
    assert.deepEqual(operationLog.filter((step) => step === 'submit' || step === 'route').slice(0, 3),
      ['route', 'submit', 'route'], 'the router hears of it at once');
    const events = await database.listEvents(task.taskId);
    assert.ok(!events.some(({ type }) => type === 'reconciliation_required'),
      'a turn the page shows ended is not a delivery the owner must reconcile');
  });
}

// A send whose answer was lost leaves its delivery unknown. A page that shows the turn's reply ended shows it was sent
// too, so the failed turn keeps no uncertain delivery.
test('a worker turn left uncertain by its send whose page reads its reply ended without an answer ends as sent',
  async (t) => {
  const { database, task, operationLog } = await runEndedTurn(t, (endpoint) => {
    endpoint.throwAfterFirstSend = true;
    endpoint.observe = async () => { throw new NativeTurnFailedError(`observe unknown: ${ENDED}`); };
  });
  const [attempt] = await database.listAttempts(task.taskId);
  assert.deepEqual([attempt?.state.delivery, attempt?.state.turn], ['acknowledged', 'failed']);
  assert.equal(operationLog.filter((step) => step === 'submit').length, 1, 'the failed turn is never resent');
});

// A planner's reply can end without an answer as a worker's can, as a GLM page was seen to show: a router turn that
// reads so ends failed at once too, frees its chat, and is never sent again.
for (const operation of ['observe', 'collect'] as const) {
  test(`a router turn whose ${operation} reads its reply ended without an answer fails at once, frees its chat, and ` +
    'is never resent', async (t) => {
    const { database } = await setup(t);
    const adapter = new RouterAdapter();
    const ended = new NativeTurnFailedError(`${operation} unknown: ${ENDED}`);
    if (operation === 'observe') {
      const submit = adapter.submit.bind(adapter);
      adapter.submit = async (locator, turn) => ({
        ...await submit(locator, turn),
        state: { delivery: 'acknowledged' as const, turn: 'running' as const, artifact: 'not_expected' as const },
      });
      adapter.observe = async () => { throw ended; };
    } else {
      adapter.collect = async () => { throw ended; };
    }
    const router = nativeRouter({ database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller' });

    await assert.rejects(() => router.decide(input(), routerContext()), /the provider ended the reply without an answer/);
    const attempt = await database.readRouterTurn('route');
    assert.deepEqual([attempt?.state.delivery, attempt?.state.turn], ['acknowledged', 'failed']);
    assert.equal((await database.turnLeaseUsage()).all, 0, 'the ended turn holds no native-turn capacity');
    assert.equal(await database.readActiveTurn(attempt!.sessionId), null, 'its chat takes the next turn');
    assert.equal(adapter.submissions, 1, 'the ended turn is never resent');
  });
}

// Seen 2026-12-04: a free-tier Grok account's limit notice. Its pool has no usage left for now, so the turn's failure
// records that as the account's reported exhaustion, for a bounded time since the notice names no reset. Here the
// limited option is the planner's own too, so the task waits for the block to lapse instead of planning, as it waits
// on any router's reset, and the next plan offers the option again.
test('a worker turn that ends on the provider\'s usage limit blocks its account\'s pool for a bounded time, and the ' +
  'option is offered again once the block lapses', async (t) => {
  const limit = 'the provider reports the account\'s usage limit reached: the reply shows the provider\'s usage-limit ' +
    'notice and says "Free tier limit reached"';
  const inputs: RouterInput[] = [];
  const { database, task, service, clock, blocked } = await runEndedTurn(t, (endpoint) => {
    endpoint.submitAsRunning = true;
    endpoint.observe = async () => { throw new NativeUsageLimitError(`observe unknown: ${limit}`); };
  }, inputs);
  const [attempt] = await database.listAttempts(task.taskId);
  assert.equal(attempt?.state.turn, 'failed');
  assert.match(attempt?.ambiguityReason ?? '', /usage limit reached/);
  const { records } = await database.readSubscriptionResourceSnapshot();
  assert.equal(records.length, 1, 'the limit is recorded once, as the account\'s pool reading');
  const [record] = records;
  assert.deepEqual({
    providerId: record!.providerId, accountBindingId: record!.accountBindingId, quotaPoolId: record!.quotaPoolId,
    ordinaryUsageAllowed: record!.ordinaryUsageAllowed, state: record!.state, windows: record!.windows,
    source: record!.source, confidence: record!.confidence,
  }, {
    providerId: TARGET.key.providerId, accountBindingId: TARGET.key.accountBindingId,
    quotaPoolId: manifestQuotaPoolId(TARGET.key.providerId, TARGET.key.nativeModeId),
    ordinaryUsageAllowed: false, state: 'fresh', windows: [], source: 'provider_usage_ui', confidence: 'reported',
  });
  assert.equal(Date.parse(record!.expiresAt!) - Date.parse(record!.observedAt), 30 * 60_000,
    'the notice names no reset, so the block lapses after the bounded default');
  assert.equal(inputs.length, 1, 'no plan is asked of a planner whose only option has no usage left');
  assert.deepEqual(blocked, [`Every router target is out of usage until ${record!.expiresAt}.`]);
  assert.equal(await database.nextQueueWakeAt(), record!.expiresAt, 'the lapse wakes the task');

  clock.advanceTo(record!.expiresAt!);
  await service.runUntilIdle({ maxOperations: 20 });
  const next = inputs[1];
  assert.ok(next, 'the task plans again once the block lapses');
  assert.ok(next.eligible.some(({ targetId }) => targetId === TARGET.targetId), 'the option is offered again');
  assert.ok(!next.unavailable?.some(({ targetId }) => targetId === TARGET.targetId));
});

// Seen 2026-12-05: Kimi, the planner, turned a planner turn away with its capacity notice. The planner is out of usage:
// the task pauses at once for the owner to choose another planner, the planner is never asked again on its own, and
// its chat, whose last brief never reached it, is given up. The next planner plans as if nothing happened: its brief
// names no refusal and no limit, and what the limited run was to plan on is still to be planned on.
const LIMIT = 'the provider reports the account\'s usage limit reached: the page shows the provider\'s usage-limit ' +
  'notice and says "Too many people are chatting"';

/**
 * A routed task whose first planner turn ends as `end` throws, on the fake planner; `second` adds DeepSeek Search as a
 * planner on an account of its own, and `lapse` moves the clock on that far once a hold is recorded, as a wake that
 * comes long after it was due. Every later turn plans to finish.
 */
async function runLimitedPlanner(t: TestContext, end: (context: {
  database: Awaited<ReturnType<typeof setup>>['database']; clock: FakeClock;
}) => Promise<Error>, { second = false, lapse = 0 } = {}) {
  const { database } = await setup(t, false);
  if (second) {
    await database.savePolicy(policyWithSearch(), 1, '2026-09-19T00:00:00.000Z');
    const [entry] = routerTargets() as [DerivedTarget];
    const { surfaceId, key: { providerId, accountBindingId, nativeModeId, modelId } } = SEARCH;
    offerTargets(database, [entry, { entry: { ...entry.entry, surfaceId, providerId, accountBindingId, nativeModeId, modelId } }]);
    const workspace = (await database.readWorkspace('workspace'))!;
    await database.putWorkspace({ ...workspace, accountParticipation: [...workspace.accountParticipation,
      { accountBindingId, accountGroupId: 'deepseek' }] }, '2026-09-19T00:00:00.000Z');
  }
  const adapter = new RouterAdapter();
  const clock = new FakeClock();
  const briefs: string[] = [];
  const submit = adapter.submit.bind(adapter);
  adapter.submit = async (locator, turn) => {
    briefs.push(turn.request.objective);
    const handle = await submit(locator, turn);
    return briefs.length === 1 ? { ...handle, state: { ...handle.state, turn: 'running' as const } } : handle;
  };
  const observe = adapter.observe.bind(adapter);
  adapter.observe = async (locator, turn) => {
    if (briefs.length === 1) throw await end({ database, clock });
    return observe(locator, turn);
  };
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => adapter },
    router: new DurableNativeRouter({ database, instanceId: 'router-limited', now: () => clock.now() }),
    clock, instanceId: 'controller-limited',
  });
  const blocked: string[] = [];
  service.subscribe((event) => {
    if (event.type === 'routing_blocked') blocked.push(event.detail ?? '');
    if (event.type === 'subscription_resource_observed' && lapse) {
      clock.advanceTo(new Date(Date.parse(clock.now()) + lapse).toISOString());
    }
  });
  await service.start();
  const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 40 });
  return { database, adapter, clock, service, task, briefs, blocked };
}

/** Asserts `taskId` paused at once on its planner's limit, the planner asked once and its chat given up. */
async function assertPausedForAnotherPlanner(
  { database, adapter, task, blocked }: Awaited<ReturnType<typeof runLimitedPlanner>>,
) {
  assert.equal((await database.readTask(task.taskId))?.state, 'paused', 'the task pauses at once');
  assert.equal(adapter.submissions, 1, 'the planner is not asked again');
  const events = await database.listEvents(task.taskId);
  assert.ok(!events.some(({ type }) => type === 'router_decision_rejected'), 'no decision was refused');
  assert.equal(events.find(({ type }) => type === 'instruction')?.handledAt, undefined,
    'what the limited run was to plan on is still to be planned on');
  assert.equal(blocked.length, 1);
  assert.match(blocked[0]!, /planner .*usage limit/i);
  assert.match(blocked[0]!, /choose another planner/i);
  const [first] = await database.listRoutingRuns(task.taskId);
  const limited = await database.readRouterTurn(first!.routingRunId);
  assert.equal((await database.readSession(limited!.sessionId))?.state, 'closed', 'its chat is given up');
}

test('a planner turn that ends on the provider\'s usage limit pauses the task at once for another planner, and the ' +
  'next plan\'s brief names nothing of it', async (t) => {
  const run = await runLimitedPlanner(t, async () => new NativeUsageLimitError(`observe unknown: ${LIMIT}`));
  await assertPausedForAnotherPlanner(run);
  const { database, service, clock, task, briefs, adapter } = run;

  const [record] = (await database.readSubscriptionResourceSnapshot()).records;
  clock.advanceTo(record!.expiresAt!);
  await service.resumeTask(task.taskId);
  await service.runUntilIdle({ maxOperations: 40 });
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.equal(briefs.length, 2);
  assert.doesNotMatch(briefs[1]!, /refused|usage limit|Too many people/i, 'the next brief names nothing of it');
  assert.equal(adapter.createCalls, 2, 'the next plan is asked in a new chat');
});

// What the owner does next: another planner, while the first is still on its limit. It plans in a chat of its own, on
// a brief as full as a new task's, naming no refusal.
test('a planner the owner chooses while the limited one is still held plans the task in a new chat, as if nothing ' +
  'happened', async (t) => {
  const run = await runLimitedPlanner(t, async () => new NativeUsageLimitError(`observe unknown: ${LIMIT}`),
    { second: true });
  await assertPausedForAnotherPlanner(run);
  const { database, service, task, briefs } = run;

  const paused = (await database.readTask(task.taskId))!;
  await service.updateTaskPlanningPreferences(task.taskId, {
    ...paused.planningPreferences, planner: SEARCH.key,
  }, paused.planningPreferenceRevision);
  await service.resumeTask(task.taskId);
  await service.runUntilIdle({ maxOperations: 40 });
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  const planners = await Promise.all((await database.listRoutingRuns(task.taskId)).map(async ({ routingRunId }) => {
    const turn = await database.readRouterTurn(routingRunId);
    return turn && (await database.readSession(turn.sessionId))?.requested.key.accountBindingId;
  }));
  assert.deepEqual(planners.filter(Boolean), ['fake-account', SEARCH.key.accountBindingId]);
  assert.equal(briefs.length, 2);
  assert.doesNotMatch(briefs[1]!, /refused|Too many people/i, 'the next brief names no refusal');
});

// The limit is the planner turn's own ending, whenever its run reads it: a wake that comes after the account's bounded
// hold lapsed (the app restarted long after, say) still pauses for another planner, never asks the planner again.
test('a planner turn that ended on its usage limit pauses the task for another planner even when its run wakes ' +
  'after the hold lapsed', async (t) => {
  const run = await runLimitedPlanner(t, async () => new NativeUsageLimitError(`observe unknown: ${LIMIT}`),
    { lapse: 31 * 60_000 });
  const [record] = (await run.database.readSubscriptionResourceSnapshot()).records;
  assert.ok(Date.parse(record!.expiresAt!) < Date.parse(run.clock.now()), 'the hold lapsed before the run woke');
  await assertPausedForAnotherPlanner(run);
});

// A planner turn that ended for any other reason is the planner's to answer again, even while its account is held by
// a limit something else read: it is not a limit of this turn, so the task does not pause, and the planner is asked
// again only once the hold lapses.
test('a planner turn that ended for another reason while its account is held is asked again once the hold lapses, ' +
  'never paused as out of usage', async (t) => {
  const run = await runLimitedPlanner(t, async ({ database, clock }) => {
    const { providerId, accountBindingId, nativeModeId } = PLANNER.key;
    const observedAt = clock.now();
    await persistSubscriptionResourceObservation(database, validateResourceObservation({
      providerId, accountBindingId, quotaPoolId: manifestQuotaPoolId(providerId, nativeModeId),
      state: 'fresh', ordinaryUsageAllowed: false, planLabel: null, windows: [],
      source: 'provider_usage_ui', confidence: 'reported', interactionImpact: 'out_of_band',
      observedAt, expiresAt: new Date(Date.parse(observedAt) + 30 * 60_000).toISOString(),
    }), await database.subscriptionResourceRevision());
    return new NativeTurnFailedError(`observe unknown: ${ENDED}`);
  });
  const { database, task, adapter, blocked, clock, service } = run;
  assert.notEqual((await database.readTask(task.taskId))?.state, 'paused', 'the task does not pause');
  assert.ok(!blocked.some((detail) => /choose another planner/i.test(detail)));
  assert.equal(adapter.submissions, 1, 'the held planner is not asked again at once');

  const [record] = (await database.readSubscriptionResourceSnapshot()).records;
  clock.advanceTo(record!.expiresAt!);
  await service.runUntilIdle({ maxOperations: 40 });
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.equal(adapter.submissions, 2, 'asked again once the hold lapsed');
});
