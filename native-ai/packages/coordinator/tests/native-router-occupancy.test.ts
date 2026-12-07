import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';

import type { NativeSessionRecord, ResolvedTarget, TaskRecord } from '@native-ai/shared';
import type { DerivedTarget } from '@native-ai/policy';
import type { RouterInput } from '@native-ai/routing';
import { CoordinatorService, DurableNativeRouter, type CoordinatorDatabase, type EndpointResolver } from '../src/index.ts';
import { AdapterOperationError } from '@native-ai/endpoint';
import { ResourceBusyError } from '../src/database.ts';
import { buildRoutingEligibilityContext } from '../src/routing/eligibility-context.ts';
import { writeTask } from './database-test-support.ts';
import { RouterAdapter, TARGET, policy, reserveRouterTurn, routerTurn, setup, targets } from './native-router-support.ts';
import { ManualClock } from './service-test-support.ts';
import { offerTargets, SIGNED_OUT, signedOut } from './target-support.ts';

test('an attach-only router conversation serves one task at a time and is released when that task finishes', async (t) => {
  const { database } = await setup(t, false, false);
  const adapter = new RouterAdapter();
  const released: Array<string | undefined> = [];
  const endpointResolver: EndpointResolver = {
    resolve: async () => adapter,
    releaseSession: async (_target, context) => { released.push(context.sessionId); },
  };
  const router = new DurableNativeRouter({ database, instanceId: 'native-router' });
  const service = new CoordinatorService({ database, endpointResolver, router, instanceId: 'coordinator' });
  await service.start();
  const first = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await service.runUntilIdle();
  assert.equal((await database.readTask(first.taskId))?.state, 'completed');
  const second = await service.createTask({ workspaceId: 'workspace', goal: 'route me too', agentFolder: '.' });
  await service.runUntilIdle();

  assert.equal((await database.readTask(second.taskId))?.state, 'completed');
  assert.equal(adapter.createCalls, 0);
  assert.equal(adapter.submissions, 2);
  const routers = (await database.listSessions('workspace')).filter(({ purpose }) => purpose === 'router');
  assert.deepEqual(routers.map(({ routerTaskId, state }) => [routerTaskId, state]).sort(), [
    [first.taskId, 'closed'], [second.taskId, 'ready'],
  ].sort(), 'each task has its own router session; the finished task released the one conversation to the next');
  const firstRouter = routers.find(({ routerTaskId }) => routerTaskId === first.taskId)!;
  assert.deepEqual(released, [firstRouter.sessionId], 'the superseded router chat\'s surface is released once');
});

test('a task\'s chats keep their surfaces held between its routes and steps, and let them go once, as the task ends',
  async (t) => {
    const { database } = await setup(t, false);
    const adapter = new RouterAdapter();
    // Each create makes a conversation of its own, so the worker's chat is not the planner's.
    adapter.create = async () => {
      adapter.createCalls++;
      adapter.identityLocator = `thread:${adapter.createCalls}`;
      return { locator: adapter.identityLocator };
    };
    // The planner's first route dispatches one step; the route that step's outcome wakes finishes the task.
    const replies = [
      { kind: 'send', steps: [{ to: 'fake/work/model', instruction: 'Answer directly.' }] },
      { kind: 'finish' },
    ];
    adapter.collect = async (locator?: string) => {
      if (locator === 'thread:1') return { provenance: 'native_write' as const, reply: JSON.stringify(replies.shift()) };
      // Collection attributes the step's reply; no model-written form is needed.
      return { provenance: 'native_write' as const, reply: 'The answer.' };
    };
    const released: string[] = [];
    const endpointResolver: EndpointResolver = {
      resolve: async () => adapter,
      releaseHold: async (_target, context) => { released.push(context.sessionId!); },
    };
    const router = new DurableNativeRouter({ database, instanceId: 'native-router' });
    const service = new CoordinatorService({ database, endpointResolver, router, instanceId: 'coordinator' });
    await service.start();
    const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
    await service.runUntilIdle();

    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    const routerTurns = (await Promise.all((await database.listRoutingRuns(task.taskId))
      .map(({ routingRunId }) => database.readRouterTurn(routingRunId)))).filter((turn) => turn !== null);
    assert.equal(routerTurns.length, 2, 'the task routed twice');
    assert.equal(new Set(routerTurns.map(({ sessionId }) => sessionId)).size, 1, 'both routes went to one chat');
    const [worker] = await database.listAttempts(task.taskId);
    // Every release the coordinator decides is a queue item of its own.
    const queued = new DatabaseSync(database.databasePath, { readOnly: true });
    t.after(() => queued.close());
    const releases = queued.prepare(
      "SELECT json_extract(payload_json, '$.sessionId') AS sessionId FROM queue_items WHERE kind='release_surface'",
    ).all().map(({ sessionId }) => String(sessionId));
    assert.deepEqual(releases.sort(), [worker!.sessionId, routerTurns[0]!.sessionId].sort(),
      'the worker\'s chat and the planner\'s are each let go once, as the task ends, never between its routes');
    assert.deepEqual(released.sort(), releases, 'each queued release reaches the surface once');
  });

/**
 * The setup's task routed in its router chats `router:a` and `router:b`, written straight to storage, and the sessions
 * whose surface releases storage queues (with `state`, those in that state only).
 */
async function plannerChats(database: Awaited<ReturnType<typeof setup>>['database']) {
  const at = (second: number) => `2026-09-19T00:01:${String(second).padStart(2, '0')}.000Z`;
  const chat = (id: string): NativeSessionRecord => ({
    ...holderSession(TARGET, { purpose: 'router', routerTaskId: 'task' }), sessionId: `router:${id}`,
    workspaceBindingIds: ['workspace'], nativeLocator: `thread:${id}`,
  });
  await database.putSession('workspace', chat('a'));
  await database.putSession('workspace', chat('b'));
  const releases = (state?: string) => {
    const raw = new DatabaseSync(database.databasePath, { readOnly: true });
    try {
      return raw.prepare(`SELECT json_extract(payload_json, '$.sessionId') AS sessionId FROM queue_items
        WHERE kind='release_surface' AND (?1 IS NULL OR state=?1) ORDER BY created_at, queue_item_id`).all(state ?? null)
        .map(({ sessionId }) => String(sessionId));
    } finally {
      raw.close();
    }
  };
  const route = async (run: string, turnId: string, chatId: string, second: number, capacityPoolId = 'fake') => {
    if (run !== 'route') {
      await database.beginRouting({
        routingRunId: run, taskId: 'task', inputRevision: 1, policyRevision: 1, payload: {}, at: at(second),
      });
    }
    await reserveRouterTurn(database, routerTurn(turnId, `router:${chatId}`, at(second), {
      routingRunId: run, capacityPoolId,
    }), chat(chatId));
  };
  // A turn leaves its lease as it settles; a send the page refused settles it without a reply.
  const settle = (turnId: string, second: number) => database.updateAttempt(turnId, {
    state: { delivery: 'failed', turn: 'failed', artifact: 'not_expected' }, updatedAt: at(second),
  });
  const setState = async (state: TaskRecord['state'], second: number) => {
    const { pauseReason: _reason, ...task } = (await database.readTask('task'))!;
    const reason = state === 'paused' ? { pauseReason: 'test' } : {};
    const stop = state === 'stopped' ? { stoppedAt: at(second), queuedStepsCancelled: 0 } : {};
    await writeTask(database, { ...task, state, ...reason, ...stop, updatedAt: at(second) });
  };
  return { at, releases, route, settle, setState };
}

test('storage releases a chat\'s surface only as the chat stops being held: never while its task has not ended, once '
  + 'as the task ends, and as a turn that held it past the end settles', async (t) => {
  const { database } = await setup(t);
  const { at, releases, route, settle, setState } = await plannerChats(database);

  await route('route', 'r1', 'a', 1);
  await settle('r1', 2);
  assert.deepEqual(releases(), [], 'a turn that settles while its task runs keeps its chat held');
  await setState('paused', 3);
  assert.deepEqual(releases(), [], 'a paused task keeps its chat held');
  await setState('active', 4);
  await database.finishRouting('route', 'completed', {}, at(4));
  await route('route-2', 'r2', 'b', 5);
  assert.deepEqual(releases(), [], 'a route in another chat leaves the chat it left held while the task runs');

  await setState('stopped', 6);
  assert.deepEqual(releases(), ['router:a'], 'the stop lets go the chat no turn holds');
  await settle('r2', 7);
  assert.deepEqual(releases(), ['router:a', 'router:b'], 'a turn that held its chat past the stop lets it go as it settles');
});

// A task that has not ended holds its chats' surfaces. A deletion that removed it with its chats and its queue would
// leave their tabs held in the browser, with no record left to release them.
test('a workspace whose task runs or is paused is not deleted: the task is stopped first, which lets its chats go',
  async (t) => {
    const { database } = await setup(t);
    const { releases, route, settle, setState } = await plannerChats(database);
    await route('route', 'r1', 'a', 1);
    await settle('r1', 2);
    assert.deepEqual(releases(), [], 'the planner\'s chat is held between its routes');

    for (const [state, second] of [['active', 3], ['paused', 4]] as const) {
      if (state === 'paused') await setState(state, second);
      const preview = await database.previewWorkspaceDeletion('workspace');
      assert.deepEqual(preview.blockers, [`1 task is ${state}; stop it first`]);
      await assert.rejects(database.deleteWorkspaceRecords('workspace', preview.fingerprint),
        /workspace deletion is blocked: 1 task is/);
      assert.equal((await database.readTask('task'))?.state, state);
      assert.ok(await database.readSession('router:a'), 'the planner\'s chat is kept');
      assert.ok(await database.readTurn('r1'), 'the planner\'s turn is kept');
    }
    assert.deepEqual(releases(), [], 'the paused task holds the planner\'s chat');

    await setState('stopped', 5);
    assert.deepEqual(releases(), ['router:a', 'router:b'], 'the stop lets the task\'s chats go');
    assert.deepEqual((await database.previewWorkspaceDeletion('workspace')).blockers, [], 'a stopped task blocks nothing');
  });

// The deletion refused, the Stop it asks for is what lets a running task's held chat go: the stop queues the chat's
// release, which outlasts the stop's own sweep of the task's queue.
test('a running task\'s Stop, which its workspace\'s deletion asks for first, lets its planner\'s held chat go',
  async (t) => {
    const { database } = await setup(t);
    const { at, releases, route, settle } = await plannerChats(database);
    await route('route', 'r1', 'a', 1);
    await settle('r1', 2);
    assert.deepEqual(releases(), [], 'the planner\'s chat is held between its routes');
    assert.deepEqual((await database.previewWorkspaceDeletion('workspace')).blockers, ['1 task is active; stop it first']);

    const task = (await database.readTask('task'))!;
    assert.equal(await database.stopTask({ ...task, state: 'stopped', updatedAt: at(3) }), true);
    assert.equal((await database.readTask('task'))?.state, 'stopped');
    assert.deepEqual(releases('ready'), ['router:a', 'router:b'],
      'the stop queues the chats\' releases, still to reach the browser');
  });

// The stop's release reaches the browser after the stop, and later still while the extension is unreachable, its retry
// waiting. What it needs is the chat's session, its target and its conversation, which one task's deletion keeps; the
// task is nothing to it.
test('a task deleted while its stop\'s release waits to reach the browser still lets its planner\'s chat go',
  async (t) => {
    const { database } = await setup(t);
    const { at, releases, route, settle } = await plannerChats(database);
    await route('route', 'r1', 'a', 1);
    await settle('r1', 2);
    const task = (await database.readTask('task'))!;
    assert.equal(await database.stopTask({ ...task, state: 'stopped', updatedAt: at(3) }), true);

    let reachable = false;
    const released: Array<[string, string | undefined]> = [];
    const endpointResolver: EndpointResolver = {
      resolve: async () => new RouterAdapter(),
      releaseHold: async (target, context) => {
        if (!reachable) throw new Error('native bridge is unreachable');
        released.push([target.targetId, context.sessionId]);
      },
    };
    const clock = new ManualClock();
    const router = new DurableNativeRouter({ database, instanceId: 'native-router', now: () => clock.now() });
    const service = new CoordinatorService({ database, endpointResolver, router, clock, instanceId: 'coordinator' });
    await service.start();
    await service.runUntilIdle();
    assert.deepEqual([released, releases('ready')], [[], ['router:a', 'router:b']],
      'the releases wait to be tried again');

    const preview = await database.previewWorkspaceDeletion('workspace', 'task');
    assert.deepEqual(preview.blockers, []);
    await database.deleteWorkspaceRecords('workspace', preview.fingerprint, 'task');
    assert.equal(await database.readTask('task'), null);
    assert.ok(await database.readSession('router:a'), 'the chat\'s session outlives its task');
    assert.deepEqual(releases('ready'), ['router:a', 'router:b'], 'and so do the releases that need it');

    reachable = true;
    clock.advanceTo((await database.nextQueueWakeAt())!);
    await service.runUntilIdle();
    assert.deepEqual(released, [[TARGET.targetId, 'router:a'], [TARGET.targetId, 'router:b']],
      'the releases reach the chats\' surfaces');
    assert.deepEqual(releases('ready'), []);
  });

// A release needs its session, and a workspace's deletion removes the workspace's sessions.
test('a workspace\'s deletion takes its sessions\' waiting releases with them, leaving none naming a session that is gone',
  async (t) => {
    const { database } = await setup(t);
    const { at, releases, route, settle } = await plannerChats(database);
    await route('route', 'r1', 'a', 1);
    await settle('r1', 2);
    const task = (await database.readTask('task'))!;
    assert.equal(await database.stopTask({ ...task, state: 'stopped', updatedAt: at(3) }), true);
    assert.deepEqual(releases('ready'), ['router:a', 'router:b']);

    const preview = await database.previewWorkspaceDeletion('workspace');
    assert.deepEqual(preview.blockers, []);
    await database.deleteWorkspaceRecords('workspace', preview.fingerprint);
    assert.equal(await database.readSession('router:a'), null);
    assert.deepEqual(releases(), [], 'the releases go with the sessions they need');
  });

// A chat recorded to open and never opened holds nothing once its task has stopped: nothing was made, no turn holds it,
// and the task it serves has ended (SURFACE_HELD). Nothing opens it after the stop, so nothing is left to wait for.
test('a workspace whose stopped task\'s planner chat was never opened is deleted with that chat', async (t) => {
  const { database } = await setup(t, false);
  const adapter = new RouterAdapter();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => adapter }, instanceId: 'coordinator',
    router: new DurableNativeRouter({ database, instanceId: 'native-router' }),
  });
  await service.start();
  const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 1 });
  await service.stopTask(task.taskId);
  await service.runUntilIdle();
  const [chat] = await database.listSessions('workspace');
  assert.deepEqual([chat?.state, chat?.nativeLocator, adapter.createCalls], ['disconnected', null, 0],
    'the stopped task\'s chat was recorded to open, and never opened');

  const preview = await database.previewWorkspaceDeletion('workspace');
  assert.deepEqual(preview.blockers, []);
  assert.equal(preview.counts.sessions, 1);
  await database.deleteWorkspaceRecords('workspace', preview.fingerprint);
  assert.equal(await database.readWorkspace('workspace'), null);
  assert.equal(await database.readSession(chat!.sessionId), null);
});

test('a follow-up to a finished task continues its own router chat on the attach-only conversation', async (t) => {
  const { database } = await setup(t, false, false);
  const adapter = new RouterAdapter();
  const endpointResolver = { resolve: async () => adapter };
  const router = new DurableNativeRouter({ database, instanceId: 'native-router' });
  const service = new CoordinatorService({ database, endpointResolver, router, instanceId: 'coordinator' });
  await service.start();
  const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await service.runUntilIdle();
  const finished = (await database.readTask(task.taskId))!;
  assert.equal(finished.state, 'completed');

  await service.addInstruction(task.taskId, 'one more thing', finished.instructionRevision);
  await service.runUntilIdle();

  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  const routers = (await database.listSessions('workspace')).filter(({ purpose }) => purpose === 'router');
  assert.deepEqual(routers.map(({ routerTaskId, state }) => [routerTaskId, state]), [[task.taskId, 'ready']]);
  assert.equal(adapter.submissions, 2);
  assert.equal((await database.latestRouterTurn(task.taskId, routers[0]!.sessionId))?.briefing?.mode, 'delta');
});

test('while another session holds the only router conversation the task waits unspent, then routes once it is free', async (t) => {
  const { database } = await setup(t, false, false);
  const at = '2026-09-19T00:00:01.000Z';
  await database.putSession('workspace', {
    sessionId: 'worker-session:holder', controlRevision: 1, purpose: 'worker', requested: TARGET,
    nativeLocator: 'router-session', observedModel: TARGET.key.modelId,
    observedEffort: TARGET.key.effortId, evidence: 'control_observed', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
  });
  const adapter = new RouterAdapter();
  const endpointResolver = { resolve: async () => adapter };
  const clock = new ManualClock();
  const router = new DurableNativeRouter({ database, instanceId: 'native-router', now: () => clock.now() });
  const service = new CoordinatorService({ database, endpointResolver, router, clock, instanceId: 'coordinator' });
  const blocked: string[] = [];
  service.subscribe((event) => { if (event.type === 'routing_blocked') blocked.push(event.detail ?? ''); });
  await service.start();
  const created = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await service.runUntilIdle();

  const waiting = (await database.readTask(created.taskId))!;
  assert.equal(waiting.state, 'active');
  assert.equal(waiting.remainingTurnBudget, created.remainingTurnBudget);
  assert.equal(adapter.submissions, 0);
  assert.deepEqual(blocked, ['The planner\'s conversation is in use by another session.']);
  const [run] = await database.listRoutingRuns(created.taskId);
  assert.equal(run?.payload.wait, 'every router conversation is in use');
  const wakeAt = (await database.nextQueueWakeAt())!;
  assert.ok(Date.parse(wakeAt) > Date.parse(clock.now()));

  await database.closeSession('worker-session:holder', at, clock.now());
  clock.advanceTo(wakeAt);
  await service.runUntilIdle();

  assert.equal((await database.readTask(created.taskId))?.state, 'completed');
  assert.equal(adapter.submissions, 1);
});

/** Runs `then` once, when the first open_session item is claimed: after routing chose the chat, before its open. */
function beforeFirstOpen(database: CoordinatorDatabase, then: () => Promise<unknown>): void {
  const claim = database.claimNextQueue.bind(database);
  let done = false;
  database.claimNextQueue = async (...args) => {
    const item = await claim(...args);
    if (item?.kind === 'open_session' && !done) {
      done = true;
      await then();
    }
    return item;
  };
}

/** The task's open_refused payloads, and its routing runs' failures and waits. */
async function afterRefusedOpen(database: CoordinatorDatabase, taskId: string) {
  const runs = await database.listRoutingRuns(taskId);
  return {
    refused: (await database.listEvents(taskId)).filter(({ type }) => type === 'open_refused')
      .map(({ payload }) => payload),
    failed: runs.filter(({ state }) => state === 'failed').map(({ payload }) => payload.error),
    waits: runs.filter(({ state }) => state === 'completed').map(({ payload }) => payload.wait),
  };
}

test('a router chat whose conversation another session takes before its open starts waits for it unspent, then routes',
  async (t) => {
    const { database } = await setup(t, false, false);
    const at = '2026-09-19T00:00:01.000Z';
    // Routing found the conversation free; another session takes it before the router chat's open starts.
    beforeFirstOpen(database, () => database.putSession('workspace', {
      sessionId: 'worker-session:holder', controlRevision: 1, purpose: 'worker', requested: TARGET,
      nativeLocator: 'router-session', observedModel: TARGET.key.modelId,
      observedEffort: TARGET.key.effortId, evidence: 'control_observed', workspaceBindingIds: ['workspace'],
      state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
    }));
    const adapter = new RouterAdapter();
    const clock = new ManualClock();
    const router = new DurableNativeRouter({ database, instanceId: 'native-router', now: () => clock.now() });
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => adapter }, router, clock, instanceId: 'coordinator',
    });
    const blocked: string[] = [];
    service.subscribe((event) => { if (event.type === 'routing_blocked') blocked.push(event.detail ?? ''); });
    await service.start();
    const created = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
    await service.runUntilIdle();

    const waiting = (await database.readTask(created.taskId))!;
    assert.deepEqual([waiting.state, waiting.pauseReason], ['active', undefined], 'the refused open pauses nothing');
    assert.equal(waiting.remainingTurnBudget, created.remainingTurnBudget);
    assert.deepEqual([adapter.attachCalls, adapter.submissions], [0, 0]);
    const held = 'native conversation is held by open session worker-session:holder';
    assert.deepEqual(await afterRefusedOpen(database, created.taskId),
      { refused: [{ reason: held }], failed: [held], waits: ['every router conversation is in use'] },
      'the task routed again, and that routing waits on the conversation');
    assert.deepEqual(blocked, ['The planner\'s conversation is in use by another session.']);
    const wakeAt = (await database.nextQueueWakeAt())!;
    assert.ok(Date.parse(wakeAt) > Date.parse(clock.now()));

    await database.closeSession('worker-session:holder', at, clock.now());
    clock.advanceTo(wakeAt);
    await service.runUntilIdle();

    assert.equal((await database.readTask(created.taskId))?.state, 'completed');
    assert.equal(adapter.submissions, 1);
  });

test('a router chat whose open its start refuses for usage below the reserve waits for the known reset, then routes',
  async (t) => {
    const { database } = await setup(t, false);
    const resetAt = '2026-09-19T02:00:00.000Z';
    // Routing found the planner's allowance above the reserve; it is read at 5% left before the router chat opens.
    beforeFirstOpen(database, () => database.saveSubscriptionResource({
      resourceId: 'resource:work', providerId: 'fake', accountBindingId: 'fake-account',
      quotaScopeId: 'fake-account', quotaPoolId: 'fake/work', revision: 1,
      state: 'fresh', ordinaryUsageAllowed: true, planLabel: 'Test',
      windows: [{ windowId: 'five-hour', usedPercent: 95, resetsAt: resetAt }],
      source: 'local_ledger', confidence: 'derived', interactionImpact: 'out_of_band',
      observedAt: '2026-09-19T00:01:00.000Z', expiresAt: '2026-09-19T06:00:00.000Z',
    }, 0));
    const adapter = new RouterAdapter();
    const clock = new ManualClock();
    const router = new DurableNativeRouter({ database, instanceId: 'native-router', now: () => clock.now() });
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => adapter }, router, clock, instanceId: 'coordinator',
    });
    const blocked: string[] = [];
    service.subscribe((event) => { if (event.type === 'routing_blocked') blocked.push(event.detail ?? ''); });
    await service.start();
    const created = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
    await service.runUntilIdle();

    const waiting = (await database.readTask(created.taskId))!;
    assert.deepEqual([waiting.state, waiting.pauseReason], ['active', undefined], 'the refused open pauses nothing');
    assert.equal(waiting.remainingTurnBudget, created.remainingTurnBudget);
    assert.deepEqual([adapter.createCalls, adapter.submissions], [0, 0], 'no chat opens on a planner out of usage');
    const belowReserve = 'native target has no usage to spend: 5% left, below the 10% reserve';
    assert.deepEqual(await afterRefusedOpen(database, created.taskId),
      { refused: [{ reason: belowReserve }], failed: [belowReserve], waits: ['every router target is out of usage'] },
      'the task routed again, and that routing waits on the usage reset');
    assert.deepEqual(blocked, [`Every router target is out of usage until ${resetAt}.`]);
    assert.equal(await database.nextQueueWakeAt(), resetAt, 'the reset wakes the task');

    clock.advanceTo(resetAt);
    await service.runUntilIdle();

    assert.equal((await database.readTask(created.taskId))?.state, 'completed');
    assert.deepEqual([adapter.createCalls, adapter.submissions], [1, 1]);
  });

test('while the only router conversation stays held for minutes the task checks back ever more slowly, up to 30 s',
  async (t) => {
    const { database } = await setup(t, false, false);
    await database.putSession('workspace', {
      sessionId: 'worker-session:holder', controlRevision: 1, purpose: 'worker', requested: TARGET,
      nativeLocator: 'router-session', observedModel: TARGET.key.modelId,
      observedEffort: TARGET.key.effortId, evidence: 'control_observed', workspaceBindingIds: ['workspace'],
      state: 'ready', controllerInstanceId: 'controller', updatedAt: '2026-09-19T00:00:01.000Z',
    });
    const clock = new ManualClock();
    const router = new DurableNativeRouter({ database, instanceId: 'native-router', now: () => clock.now() });
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => new RouterAdapter() }, router, clock,
      instanceId: 'coordinator',
    });
    await service.start();
    const created = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
    let drained = await service.runUntilIdle();
    const started = Date.parse(clock.now());
    while (Date.parse(drained.nextWakeAt!) - started < 5 * 60_000) {
      clock.advanceTo(drained.nextWakeAt!);
      drained = await service.runUntilIdle();
    }

    const checks = (await database.listRoutingRuns(created.taskId)).map(({ createdAt }) => Date.parse(createdAt));
    assert.deepEqual(checks.slice(1).map((at, index) => (at - checks[index]!) / 1_000),
      [1, 2, 4, 8, 16, ...Array<number>(8).fill(30)], 'fourteen checks in five minutes, not one a second');
  });

test('while another turn holds the router\'s capacity pool the task waits unspent, then routes once it is free', async (t) => {
  const { database } = await setup(t, false, false);
  const reserve = database.reserveRouterTurn.bind(database);
  let busy = 3;
  database.reserveRouterTurn = async (...args) => {
    if (busy > 0) { busy--; throw new ResourceBusyError('capacity pool fake is exhausted for the router'); }
    return reserve(...args);
  };
  const adapter = new RouterAdapter();
  const endpointResolver = { resolve: async () => adapter };
  const clock = new ManualClock();
  const router = new DurableNativeRouter({ database, instanceId: 'native-router', now: () => clock.now() });
  const service = new CoordinatorService({ database, endpointResolver, router, clock, instanceId: 'coordinator' });
  await service.start();
  const created = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  for (let wait = 0; wait < 3; wait++) {
    await service.runUntilIdle();
    const waiting = (await database.readTask(created.taskId))!;
    assert.equal(waiting.state, 'active');
    assert.equal(waiting.remainingTurnBudget, created.remainingTurnBudget, 'a turn that never started spends nothing');
    clock.advanceTo((await database.nextQueueWakeAt())!);
  }
  await service.runUntilIdle();

  const finished = (await database.readTask(created.taskId))!;
  assert.equal(finished.state, 'completed');
  assert.equal(finished.remainingTurnBudget, created.remainingTurnBudget - 1);
  assert.equal(adapter.submissions, 1);
});

test('two tasks on one account wait for a router turn that runs for minutes, unspent and without asking', async (t) => {
  for (const cap of [1, 2]) {
    await t.test(`at most ${cap} native turns`, async (t) => {
      const { database } = await setup(t, false);
      const capped = policy();
      capped.autonomy.max_parallel_native_turns = cap;
      await database.savePolicy(capped, 1, '2026-09-19T00:00:00.000Z');
      // Each task's router chat is its own conversation; the first task's router turn runs until `ended`.
      const adapter = new RouterAdapter();
      let chats = 0;
      let ended = false;
      adapter.create = async () => { adapter.createCalls++; return { locator: `router-session-${++chats}` }; };
      const identify = adapter.identify.bind(adapter);
      Object.assign(adapter, {
        identify: async (locator?: string) => ({ ...await identify(), nativeLocator: locator ?? null }),
      });
      const running = { delivery: 'acknowledged', turn: 'running', artifact: 'not_expected' } as const;
      adapter.submit = async (_locator, { attemptId }) => {
        adapter.submissions++;
        return { attemptId, state: running, attemptStartedAtMs: 1 };
      };
      const observe = adapter.observe.bind(adapter);
      adapter.observe = async (locator, turn) => ended || adapter.submissions > 1
        ? observe(locator, turn) : { attemptId: turn.attemptId, state: running, attemptStartedAtMs: 1 };
      const clock = new ManualClock();
      const service = new CoordinatorService({
        database, endpointResolver: { resolve: async () => adapter },
        router: new DurableNativeRouter({ database, instanceId: 'native-router', now: () => clock.now() }),
        clock, instanceId: 'coordinator',
      });
      const asked: string[] = [];
      service.subscribe(({ type }) => {
        if (type === 'routing_blocked' || type === 'routing_rejected') asked.push(type);
      });
      await service.start();
      const first = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
      await service.runUntilIdle();
      const second = await service.createTask({ workspaceId: 'workspace', goal: 'route me too', agentFolder: '.' });
      let drained = await service.runUntilIdle();
      const started = Date.parse(clock.now());
      while (Date.parse(drained.nextWakeAt!) - started < 5 * 60_000) {
        clock.advanceTo(drained.nextWakeAt!);
        drained = await service.runUntilIdle();
      }

      const waiting = (await database.readTask(second.taskId))!;
      assert.equal(waiting.state, 'active', 'the owner is not asked about capacity');
      assert.equal(waiting.remainingTurnBudget, second.remainingTurnBudget, 'waiting spends no turn');
      assert.equal(adapter.submissions, 1, 'the second router waits for the first');
      // At one turn the route waits for the cap; at two its open waits for the router's pool, in one routing run.
      assert.deepEqual((await database.listRoutingRuns(second.taskId)).map(({ state }) => state),
        cap === 1 ? [] : ['running'], 'no routing run is added per wait');
      assert.deepEqual(asked, []);

      ended = true;
      for (let round = 0; round < 20 && drained.nextWakeAt; round++) {
        clock.advanceTo(drained.nextWakeAt);
        drained = await service.runUntilIdle();
      }
      assert.equal((await database.readTask(first.taskId))?.state, 'completed');
      assert.equal((await database.readTask(second.taskId))?.state, 'completed');
    });
  }
});

test('a long wait on the router\'s pool keeps one routing run waiting on its open, and the task routes', async (t) => {
  const { database } = await setup(t, false, false);
  const reserve = database.reserveRouterTurn.bind(database);
  let held = true;
  database.reserveRouterTurn = async (...args) => {
    if (held) throw new ResourceBusyError('capacity pool fake is exhausted for the router');
    return reserve(...args);
  };
  const adapter = new RouterAdapter();
  const endpointResolver = { resolve: async () => adapter };
  const clock = new ManualClock();
  const router = new DurableNativeRouter({ database, instanceId: 'native-router', now: () => clock.now() });
  const service = new CoordinatorService({ database, endpointResolver, router, clock, instanceId: 'coordinator' });
  const busy: string[] = [];
  service.subscribe((event) => { if (event.type === 'resource_busy') busy.push(event.detail ?? ''); });
  await service.start();
  const created = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  const gaps: number[] = [];
  for (let wait = 0; wait < 400; wait++) {
    await service.runUntilIdle();
    const wake = (await database.nextQueueWakeAt())!;
    gaps.push(Date.parse(wake) - Date.parse(clock.now()));
    clock.advanceTo(wake);
  }
  assert.equal((await database.readTask(created.taskId))?.state, 'active');
  assert.deepEqual(gaps.slice(0, 4), [1_000, 2_000, 4_000, 5_000],
    'the open checks its pool less often the longer it waits, as a route waiting for capacity does');
  assert.deepEqual([...new Set(gaps.slice(3))], [5_000], 'never less often than every five seconds');
  assert.deepEqual((await database.listRoutingRuns(created.taskId)).map(({ state }) => state), ['running'],
    'the wait is one routing run, waiting on its router turn');
  assert.equal(busy.length, 1, 'the wait is reported once');
  assert.equal(adapter.attachCalls, 1, 'the chat opened once and waits for its turn');

  held = false;
  await service.runUntilIdle();
  const finished = (await database.readTask(created.taskId))!;
  assert.equal(finished.state, 'completed');
  assert.equal(finished.remainingTurnBudget, created.remainingTurnBudget - 1);
  assert.equal(adapter.submissions, 1);
});

// A planner chat whose create keeps making nothing is tried within the one retry ceiling and then given up like a lost
// chat; a new chat failing the same way leaves the planner unreachable, which only the owner can mend (owner,
// 2026-11-23). Nothing was sent, so nothing is spent.
test('a router chat whose create keeps making nothing is retried, replaced once, then waits for its owner, unspent',
  async (t) => {
    const { database } = await setup(t, false);
    const adapter = new RouterAdapter();
    adapter.create = async () => {
      adapter.createCalls++;
      throw new AdapterOperationError('open_session unknown: page not rendered', { madeNothing: true });
    };
    const endpointResolver = { resolve: async () => adapter };
    const clock = new ManualClock();
    const router = new DurableNativeRouter({ database, instanceId: 'native-router', now: () => clock.now() });
    const service = new CoordinatorService({ database, endpointResolver, router, clock, instanceId: 'coordinator' });
    await service.start();
    const created = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
    for (let round = 0; round < 20; round++) {
      await service.runUntilIdle();
      const wake = await database.nextQueueWakeAt();
      if (!wake) break;
      clock.advanceTo(wake);
    }

    const task = (await database.readTask(created.taskId))!;
    const routers = (await database.listSessions('workspace')).filter(({ purpose }) => purpose === 'router');
    assert.equal(adapter.createCalls, 4, 'each chat is opened within the one retry ceiling');
    assert.equal(routers.length, 2, 'the spent chat is replaced once');
    assert.equal(task.state, 'paused');
    assert.ok((await database.listEvents(created.taskId)).some(({ type }) => type === 'routing_blocked'),
      'the pause says routing is blocked');
    assert.ok(!(await database.listEvents(created.taskId)).some(({ type }) => type === 'operation_failed'));
    assert.equal(task.remainingTurnBudget, created.remainingTurnBudget, 'the chats that made nothing spent no turn');
    assert.equal(adapter.submissions, 0);
    const [run] = await database.listRoutingRuns(created.taskId);
    assert.match(String(run?.payload.error), /page not rendered/, 'the run ends with why its chat never opened');
  });

function browserTarget(name: string): ResolvedTarget {
  return { targetId: `fake/work/${name}#provider_default`, surfaceId: `fake/work/${name}`, key: TARGET.key };
}

/** The create-capable TARGET plus attach-only conversations, each a target of its own. */
function catalogWithConversations(...names: string[]): DerivedTarget[] {
  const [attachOnly] = targets(false);
  return [...targets(), ...names.map((name) => ({
    ...attachOnly!, entry: { ...structuredClone(attachOnly!.entry), surfaceId: browserTarget(name).surfaceId },
  }))];
}

function holderSession(target: ResolvedTarget, owner: { purpose: 'worker' } | { purpose: 'router'; routerTaskId: string }) {
  return {
    sessionId: `session:${target.surfaceId}:${owner.purpose}`, controlRevision: 1, ...owner, requested: target,
    nativeLocator: `thread:${target.surfaceId}`, observedModel: TARGET.key.modelId,
    observedEffort: TARGET.key.effortId, evidence: 'control_observed' as const, workspaceBindingIds: ['elsewhere'],
    state: 'ready' as const, controllerInstanceId: 'controller',
    updatedAt: '2026-09-19T00:00:01.000Z',
  } satisfies NativeSessionRecord;
}

async function occupancy(
  t: TestContext, offered: DerivedTarget[], holders: NativeSessionRecord[], constraints?: TaskRecord['constraints'],
  sessions: NativeSessionRecord[] = [], ownSessionIds: string[] = [],
) {
  const { database } = await setup(t);
  const task = (await database.readTask('task'))!;
  return buildRoutingEligibilityContext({
    task: constraints ? { ...task, constraints } : task, policy: policy(), targets: offered,
    workspace: (await database.readWorkspace('workspace'))!, sessions, ownSessionIds, conversationHolders: holders,
    resourceRecords: [], now: '2026-09-19T00:01:00.000Z',
  });
}

const targetIds = (targets: readonly ResolvedTarget[]) => targets.map(({ targetId }) => targetId).sort();

test('a conversation another session holds is offered to neither router nor new work, and the brief says why', async (t) => {
  const held = browserTarget('held');
  const free = browserTarget('free');
  const context = await occupancy(t, catalogWithConversations('held', 'free'), [
    holderSession(held, { purpose: 'worker' }), holderSession(TARGET, { purpose: 'worker' }),
  ]);

  assert.deepEqual(targetIds(context.routerEligible), targetIds([TARGET, free]),
    'a create-capable target opens a conversation of its own, so a holder never blocks it');
  assert.deepEqual(targetIds(context.eligibleWorkerTargets), targetIds([TARGET, free]));
  assert.deepEqual(context.occupied, [{
    targetId: held.targetId, key: held.key, reason: 'its one native conversation is in use by another session', until: null,
  }]);
  assert.equal(context.routerShortfall, null);
});

test('this task\'s own router chat keeps its conversation for routing but takes it out of new work', async (t) => {
  const own = browserTarget('own');
  const context = await occupancy(t, catalogWithConversations('own'), [
    holderSession(own, { purpose: 'router', routerTaskId: 'task' }),
  ]);
  assert.deepEqual(targetIds(context.routerEligible), targetIds([TARGET, own]));
  assert.deepEqual(targetIds(context.eligibleWorkerTargets), targetIds([TARGET]));
  assert.deepEqual(context.occupied, []);

  const other = await occupancy(t, catalogWithConversations('own'), [
    holderSession(own, { purpose: 'router', routerTaskId: 'task:other' }),
  ]);
  assert.deepEqual(targetIds(other.routerEligible), targetIds([TARGET]));
  assert.deepEqual(targetIds(other.occupied.map(({ targetId }) => ({ targetId } as ResolvedTarget))), [own.targetId]);
});

test('a task pinned to its workers never lets its router take the last conversation those workers could use', async (t) => {
  const pinned = { pinSurfaces: ['work'] };
  const only = await occupancy(t, catalogWithConversations('one'), [], pinned);
  assert.deepEqual(targetIds(only.routerEligible), targetIds([TARGET, browserTarget('one')]),
    'the create-capable pinned worker leaves the work somewhere to go');
  const reserved = await occupancy(t, catalogWithConversations('one').slice(1), [], pinned);
  assert.deepEqual(reserved.routerEligible, []);
  assert.equal(reserved.routerShortfall?.kind, 'reserved_for_pinned_work');
  assert.deepEqual(targetIds(reserved.eligibleWorkerTargets), [browserTarget('one').targetId]);

  const two = catalogWithConversations('one', 'two').slice(1);
  const spare = await occupancy(t, two, [], pinned);
  assert.deepEqual(targetIds(spare.routerEligible), targetIds([browserTarget('one'), browserTarget('two')]));
  const busy = await occupancy(t, two, [holderSession(browserTarget('two'), { purpose: 'worker' })], pinned);
  assert.deepEqual(busy.routerEligible, [], 'the spare conversation is held, so the last free one stays with the work');
  assert.equal(busy.routerShortfall?.kind, 'conversation_in_use');
  assert.equal((await occupancy(t, two, [], undefined)).routerShortfall, null);
});

test('a workspace worker session is offered to continue only when its target is eligible for this task', async (t) => {
  // Offering a ChatGPT-pinned refresh a Claude Code session would have the guard refuse the router's
  // continue_session on it, spending a router turn.
  const inWorkspace = (target: ResolvedTarget) => ({
    ...holderSession(target, { purpose: 'worker' }), workspaceBindingIds: ['workspace'],
  });
  const context = await occupancy(t, catalogWithConversations('free'), [], undefined, [
    inWorkspace(browserTarget('free')), inWorkspace(browserTarget('uncatalogued')),
  ]);
  assert.deepEqual(context.activeWorkerSessions.map(({ requested }) => requested.targetId),
    [browserTarget('free').targetId]);
});

test('a task continues only its own chats, unless the session is pinned or its target has no other conversation', async (t) => {
  // One chat serving unrelated tasks would mix their context, and its long history would fail later continues.
  // A create-capable target opens a fresh chat for a new task instead.
  const inWorkspace = (target: ResolvedTarget, sessionId: string) => ({
    ...holderSession(target, { purpose: 'worker' }), sessionId, workspaceBindingIds: ['workspace'],
  });
  const sessions = [
    inWorkspace(TARGET, 'session:own'), inWorkspace(TARGET, 'session:other-task'),
    inWorkspace(browserTarget('only'), 'session:attach-only'),
  ];
  const offered = async (constraints?: TaskRecord['constraints']) => (await occupancy(
    t, catalogWithConversations('only'), [], constraints, sessions, ['session:own'],
  )).activeWorkerSessions.map(({ sessionId }) => sessionId).sort();
  assert.deepEqual(await offered(), ['session:attach-only', 'session:own']);
  assert.deepEqual(await offered({ pinSessionIds: ['session:other-task'] }), ['session:other-task'],
    'a session the user pinned is theirs to reuse');
});

test('a router shortfall says why the chosen planner is not eligible', async (t) => {
  const stale = await occupancy(t, signedOut(catalogWithConversations('one')), []);
  assert.deepEqual(stale.routerEligible, []);
  assert.deepEqual(stale.routerShortfall, {
    kind: 'no_eligible_router',
    detail: 'The planner fake/work/model/provider_default is unavailable: its account is not available now: ' +
      `${SIGNED_OUT}.`,
  });
  assert.equal((await occupancy(t, catalogWithConversations('one'), [])).routerShortfall, null);
});

test('the router brief lists a held conversation as unavailable and never offers it for new work', async (t) => {
  const { database, workspaceRoot } = await setup(t, false);
  const held = browserTarget('held');
  offerTargets(database, catalogWithConversations('held'));
  await database.putWorkspace({
    workspaceId: 'elsewhere', rootPath: join(workspaceRoot, 'elsewhere'), additionalRootPaths: [],
    displayName: 'Elsewhere', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  }, '2026-09-19T00:00:00.000Z');
  await database.putSession('elsewhere', holderSession(held, { purpose: 'worker' }));
  let seen: RouterInput | undefined;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new RouterAdapter() }, instanceId: 'coordinator',
    router: { decide: async (routerInput) => {
      seen = routerInput;
      return { version: 1, kind: 'finish', answer: 'done', artifactIds: [], limitations: [] };
    } },
  });
  await service.start();
  await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await service.runUntilIdle();

  assert.deepEqual(targetIds(seen!.eligible), [TARGET.targetId]);
  assert.deepEqual(seen!.unavailable, [{
    targetId: held.targetId, key: held.key, reason: 'its one native conversation is in use by another session', until: null,
  }]);
});

test('storage gives an exact conversation to a new session only by releasing a finished task\'s idle router chat', async (t) => {
  const { database } = await setup(t);
  const at = '2026-09-19T00:00:02.000Z';
  const open = async (sessionId: string) => {
    const opening = { ...holderSession(TARGET, { purpose: 'worker' }), sessionId, workspaceBindingIds: ['workspace'],
      nativeLocator: null, state: 'disconnected' as const };
    await database.putSession('workspace', opening);
    return database.completeSessionOpen({ ...opening, nativeLocator: 'thread:shared',
      state: 'ready', updatedAt: at });
  };
  const holder = (owner: string): NativeSessionRecord => ({
    ...holderSession(TARGET, { purpose: 'router', routerTaskId: owner }), sessionId: `router:${owner}`,
    workspaceBindingIds: ['workspace'], nativeLocator: 'thread:shared',
  });

  await database.putSession('workspace', holder('task'));
  await assert.rejects(() => open('worker:1'), /native conversation is held by open session router:task/,
    'an active task keeps its router chat');
  assert.deepEqual((await database.listNativeConversationHolders()).map(({ sessionId }) => sessionId), ['router:task']);

  assert.equal(await database.stopTask({ ...(await database.readTask('task'))!, updatedAt: at }), true);
  assert.deepEqual(await database.listNativeConversationHolders(), [], 'a finished task\'s idle router chat holds nothing');
  await open('worker:2');
  assert.equal((await database.readSession('router:task'))?.state, 'closed');
  assert.equal((await database.readSession('worker:2'))?.nativeLocator, 'thread:shared');
  await assert.rejects(() => open('worker:3'), /held by open session worker:2/, 'a worker session is never reclaimed');
});

test('storage never releases a router chat that is mid-turn, and releases one no task owns', async (t) => {
  const { database } = await setup(t);
  const at = '2026-09-19T00:00:02.000Z';
  const locator = (id: string) => `thread:${id}`;
  const router = (id: string, fields: Partial<NativeSessionRecord>): NativeSessionRecord => ({
    ...holderSession(TARGET, { purpose: 'router', routerTaskId: 'task:gone' }), sessionId: `router:${id}`,
    workspaceBindingIds: ['workspace'], nativeLocator: locator(id), ...fields,
  });
  const open = async (id: string) => {
    const opening = { ...holderSession(TARGET, { purpose: 'worker' }), sessionId: `worker:${id}`,
      workspaceBindingIds: ['workspace'], nativeLocator: null, state: 'disconnected' as const };
    await database.putSession('workspace', opening);
    return database.completeSessionOpen({ ...opening, nativeLocator: locator(id),
      state: 'ready', updatedAt: at });
  };

  // A router turn holds each mid-turn chat: running, or with an outcome nobody knows yet.
  const raw = new DatabaseSync(database.databasePath);
  raw.exec('PRAGMA foreign_keys=OFF');
  for (const [id, turn] of [['running', 'running'], ['unknown', 'unknown']] as const) {
    await database.putSession('workspace', router(id, {}));
    raw.prepare(`
      INSERT INTO attempts(attempt_id, kind, task_id, routing_run_id, session_id, capacity_pool_id, delivery_state,
        turn_state, artifact_state, payload_json, prepared_at, updated_at)
      VALUES (?, 'router', 'task:gone', ?, ?, 'pool', 'acknowledged', ?, 'not_expected', '{}', ?, ?)
    `).run(`turn:${id}`, `run:${id}`, `router:${id}`, turn, at, at);
  }
  raw.close();
  for (const id of ['running', 'unknown']) {
    await assert.rejects(() => open(id), new RegExp(`held by open session router:${id}`),
      `a ${id} router chat keeps its conversation even though its task is gone`);
  }
  assert.deepEqual((await database.listNativeConversationHolders()).map(({ sessionId }) => sessionId),
    ['router:running', 'router:unknown']);

  const { routerTaskId: _taskId, ...unowned } = router('unowned', {});
  await database.putSession('workspace', unowned);
  await open('unowned');
  assert.equal((await database.readSession('router:unowned'))?.state, 'closed', 'a router chat no task owns is free');
});

test('storage refuses to reopen a closed session onto a conversation another open session holds', async (t) => {
  const { database } = await setup(t);
  const closed: NativeSessionRecord = {
    ...holderSession(TARGET, { purpose: 'worker' }), sessionId: 'worker:closed', workspaceBindingIds: ['workspace'],
    nativeLocator: 'thread:shared', state: 'closed',
  };
  await database.putSession('workspace', closed);
  await database.putSession('workspace', { ...closed, sessionId: 'worker:open', state: 'ready' });
  await assert.rejects(
    () => database.recordSessionReopen({ ...closed, state: 'ready', updatedAt: '2026-09-19T00:00:02.000Z' }, closed.updatedAt),
    /held by open session worker:open/,
  );
  assert.equal((await database.readSession('worker:closed'))?.state, 'closed');
});

test('a router-only conversation another session holds is reported as the reason no router can plan', async (t) => {
  const held = browserTarget('held');
  const context = await occupancy(t, catalogWithConversations('held'),
    [holderSession(held, { purpose: 'worker' })], { pinProviders: ['elsewhere'] });
  assert.deepEqual(targetIds(context.occupied.map(({ targetId }) => ({ targetId } as ResolvedTarget))), [held.targetId]);
  assert.equal(context.eligibleWorkerTargets.some(({ targetId }) => targetId === held.targetId), false);
});

test('a strict router pin that cannot serve pauses the task before it spends a turn, naming why the pin cannot serve', async (t) => {
  // A pinned router left out of the offered targets must not spend a turn, and the pause names the pin, not workspace
  // permissions.
  const { database } = await setup(t, false, false);
  const [offered] = targets();
  offerTargets(database, [offered!, { unavailable: SIGNED_OUT, entry: {
    ...offered!.entry, surfaceId: 'fake/work/pinned', modelId: 'pinned',
  } }]);
  const pinned = policy();
  pinned.providers.fake!.accounts['fake-account']!.modes.work!.models.pinned = { enabled: true, efforts: { provider_default: true } };
  pinned.router.planner = {
    providerId: 'fake', accountBindingId: 'fake-account', nativeModeId: 'work',
    modelId: 'pinned', effortId: 'provider_default',
  };
  await database.savePolicy(pinned, 1, '2026-09-19T00:00:00.000Z');
  const adapter = new RouterAdapter();
  const endpointResolver = { resolve: async () => adapter };
  const router = new DurableNativeRouter({ database, instanceId: 'native-router' });
  const service = new CoordinatorService({ database, endpointResolver, router, instanceId: 'coordinator' });
  const blocked: string[] = [];
  service.subscribe((event) => { if (event.type === 'routing_blocked') blocked.push(event.detail ?? ''); });
  await service.start();
  const created = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await service.runUntilIdle();

  const paused = (await database.readTask(created.taskId))!;
  assert.equal(paused.state, 'paused');
  assert.equal(paused.remainingTurnBudget, created.remainingTurnBudget, 'a route that sends no router turn spends none');
  assert.equal(adapter.submissions, 0);
  assert.deepEqual(blocked, ['The planner fake/work/pinned/provider_default is unavailable: its account is not ' +
    `available now: ${SIGNED_OUT}.`]);
  assert.deepEqual((await database.listEvents(created.taskId)).filter(({ type }) => type === 'routing_blocked')
    .map(({ payload }) => payload), [{ detail: blocked[0] }], 'the pause is recorded with why');
});

test('a target that cannot plan is no router, and a planner chosen there pauses its task saying so', async (t) => {
  const snapshot = catalogWithConversations('plain');
  delete snapshot[1]!.entry.planner;
  const context = await occupancy(t, snapshot, []);
  assert.deepEqual(targetIds(context.routerEligible), targetIds([TARGET]));
  assert.deepEqual(targetIds(context.eligibleWorkerTargets), targetIds([TARGET, browserTarget('plain')]),
    'it still takes work');
  const plain = snapshot.map(({ entry: { planner: _planner, ...entry }, ...target }) => ({ ...target, entry }));
  assert.deepEqual((await occupancy(t, plain, [])).routerShortfall, {
    kind: 'no_eligible_router',
    detail: 'The planner fake/work/model/provider_default is not a chat or official client that can plan.',
  }, 'nothing else plans in its place');

  const { database } = await setup(t, false, false);
  offerTargets(database, snapshot.slice(1));
  const blocked: string[] = [];
  const service = new CoordinatorService({ database, endpointResolver: { resolve: async () => new RouterAdapter() },
    router: new DurableNativeRouter({ database, instanceId: 'native-router' }),
    instanceId: 'coordinator' });
  service.subscribe((event) => { if (event.type === 'routing_blocked') blocked.push(event.detail ?? ''); });
  await service.start();
  const created = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await service.runUntilIdle();
  assert.equal((await database.readTask(created.taskId))?.remainingTurnBudget, created.remainingTurnBudget);
  assert.deepEqual(blocked, ['The planner fake/work/model/provider_default is not a chat or official client that can plan.']);
});
