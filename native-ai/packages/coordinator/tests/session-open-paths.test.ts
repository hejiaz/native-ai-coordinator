import type { RouterInput } from '@native-ai/routing';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AdapterOperationError, NativeSetupBlockedError } from '@native-ai/endpoint';
import { PENDING_NATIVE_LOCATOR, type NativeSessionRecord } from '@native-ai/shared';
import {
  CoordinatorService, DurableNativeRouter, ResourceBusyError, RouterTurnPendingError,
} from '../src/index.ts';
import {
  RouterAdapter, TARGET as ROUTER_TARGET, beginSendOf, input, nativeRouter, reserveRouterTurn, routedService,
  routerContext, routerTurn, setup,
} from './native-router-support.ts';
import { appendInstruction, leaseSend } from './send-authority-support.ts';
import {
  FakeClock, FakeEndpoint, SequentialIds, TARGET, targets, sendDecision, finishDecision, policy,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

const PREPARED = { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' };

test('a routing run opens its router chat through the queued open_session path, which reserves its turn', async (t) => {
  const { database } = await setup(t);
  const adapter = new RouterAdapter();
  let resolves = 0;
  const router = nativeRouter({
    database, instanceId: 'controller', endpointResolver: { resolve: async () => { resolves++; return adapter; } },
  });
  const context = routerContext();

  await assert.rejects(() => router.router.decide(input(), context), RouterTurnPendingError);
  const queued = await database.pendingQueueCount();
  await assert.rejects(() => router.router.decide(input(), context), RouterTurnPendingError);
  assert.equal(await database.pendingQueueCount(), queued, 'deciding again keeps the one open the run queued');
  assert.equal(resolves, 0, 'deciding resolves no endpoint and opens nothing');
  assert.equal(await database.readRouterTurn('route'), null, 'the turn is reserved once its chat is open');
  const [chat] = (await database.listSessions('workspace')).filter(({ purpose }) => purpose === 'router');
  assert.deepEqual([chat?.routerTaskId, chat?.state, chat?.nativeLocator], ['task', 'disconnected', null]);

  assert.deepEqual(await router.settle(1), ['open_session']);
  const turn = await database.readRouterTurn('route');
  assert.equal(turn?.sessionId, chat?.sessionId);
  assert.deepEqual(turn?.state, PREPARED);
  assert.equal((await database.readActiveTurn(chat!.sessionId))?.attemptId, turn?.attemptId,
    'the reserved turn holds its chat from the same commit');
  assert.deepEqual([adapter.createCalls, adapter.submissions], [1, 0]);
  assert.equal((await router.decide(input(), context)).kind, 'finish');

  const at = '2026-09-19T00:01:00.000Z';
  await database.finishRouting('route', 'completed', {}, at);
  await database.beginRouting({
    routingRunId: 'route-2', taskId: 'task', inputRevision: 1, policyRevision: 1, payload: {}, at,
  });
  assert.equal((await router.decide(input(), { ...context, routingRunId: 'route-2' })).kind, 'finish');
  assert.equal((await database.readRouterTurn('route-2'))?.sessionId, chat?.sessionId, 'the next run continues it');
  assert.deepEqual([adapter.createCalls, adapter.submissions], [1, 2]);
});

test('a created worker chat still waiting for its first turn takes that turn after a restart', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-provisional-worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  const userDataDir = join(root, 'user-data');
  await mkdir(workspaceDir);
  let database = await openCoordinatorDatabase({ userDataDir });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.createLocator = PENDING_NATIVE_LOCATOR;
  endpoint.identityLocator = null;
  endpoint.submittedBoundLocator = 'native-thread:one';
  const clock = new FakeClock();
  const router = { decide: async (routed: RouterInput) => routed.outcomeContext.length === 0
    ? sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'first', artifactIds: [],
    }, routed)
    : finishDecision() };
  const service = (instanceId: string) => new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router, clock, ids: new SequentialIds(), instanceId,
  });
  const first = service('before-restart');
  await first.start();
  await first.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  // The chat is created, then its first send waits for capacity when the controller stops.
  database.reserveDispatch = async () => { throw new ResourceBusyError('no native-turn capacity is available'); };
  const task = await first.createTask({ workspaceId: 'workspace-1', goal: 'first turn', agentFolder: '.' });
  await first.runUntilIdle({ maxOperations: 3 });
  const [chat] = await database.listSessions('workspace-1');
  assert.deepEqual([chat?.state, chat?.nativeLocator], ['ready', PENDING_NATIVE_LOCATOR]);
  await first.shutdown();
  database.close();

  database = await openCoordinatorDatabase({ userDataDir });
  const restarted = service('after-restart');
  await restarted.start();
  await restarted.runUntilIdle();

  assert.deepEqual([endpoint.createCalls, endpoint.attachCalls, endpoint.submissions], [1, 0, 1]);
  assert.equal((await database.listSessions('workspace-1')).length, 1);
  assert.equal((await database.listSessions('workspace-1'))[0]?.nativeLocator, 'native-thread:one');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

test('a created chat whose first turn may have reached the product is closed as that turn ends', async (t) => {
  const { database } = await setup(t);
  const at = '2026-09-19T00:00:01.000Z';
  const chat: NativeSessionRecord = {
    sessionId: 'router-session:pending', controlRevision: 1, purpose: 'router', routerTaskId: 'task',
    requested: ROUTER_TARGET, nativeLocator: PENDING_NATIVE_LOCATOR, observedModel: null,
    observedEffort: null, evidence: 'unknown', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
  };
  await database.putSession('workspace', chat);
  await reserveRouterTurn(database, routerTurn('router-attempt:first', chat.sessionId, at), chat);
  await beginSendOf(database, 'router-attempt:first', at);
  await database.updateAttempt('router-attempt:first', {
    state: { delivery: 'acknowledged', turn: 'failed', artifact: 'not_expected' }, updatedAt: at,
    ambiguityReason: 'the page reported the turn failed',
  });

  const closed = await database.readSession(chat.sessionId);
  assert.equal(closed?.state, 'closed', 'its conversation was never named, so another turn could open a second one');
  await database.finishRouting('route', 'failed', {}, at);
  await database.beginRouting({
    routingRunId: 'route-2', taskId: 'task', inputRevision: 1, policyRevision: 1, payload: {}, at,
  });
  await assert.rejects(
    () => reserveRouterTurn(
      database, { ...routerTurn('router-attempt:second', chat.sessionId, at), routingRunId: 'route-2' }, closed!,
    ),
    /session is closed/,
  );
  assert.equal(await database.readRouterTurn('route-2'), null);
});

// A setup fault routes again rather than pausing (owner, 2026-11-23): the planner's chat is opened again, never paused.
test('a router chat whose identify failed after its create is opened again and the task completes, never paused',
  async (t) => {
    const { database } = await setup(t, false);
    // A browser create opens a new-chat page, which names no conversation yet; the identify after it times out.
    const adapter = new RouterAdapter();
    adapter.create = async () => { adapter.createCalls++; return { locator: PENDING_NATIVE_LOCATOR }; };
    adapter.submittedBoundLocator = 'router-thread:one';
    const identify = adapter.identify.bind(adapter);
    let timeouts = 1;
    adapter.identify = async () => {
      if (timeouts > 0) {
        timeouts--;
        throw new AdapterOperationError('discover unknown: native bridge invocation timed out');
      }
      return { ...await identify(), nativeLocator: null };
    };
    const { service, drain } = routedService(database, { resolve: async () => adapter });
    await service.start();
    const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
    await drain();

    assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'the route asks again and is answered');
    assert.ok(!(await database.listEvents(task.taskId)).some(({ type }) => type === 'operation_failed'),
      'the task never paused');
    const named = (await database.listSessions('workspace')).filter(({ nativeLocator }) => nativeLocator !== null);
    assert.deepEqual(named.map(({ nativeLocator }) => nativeLocator), ['router-thread:one'],
      'one chat is named, and it takes the turn');
    assert.deepEqual([adapter.createCalls, adapter.submissions], [2, 1],
      'the open is made again once, and the brief sent once');
  });

test('a create that named a conversation is never repeated, when a fault after it blocks its step', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-made-create-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const retrying = policy();
  retrying.autonomy.max_retries_per_attempt = 2;
  await database.savePolicy(retrying, 0);
  offerTargets(database, targets());
  // The create returns the conversation it made; the identify after it fails, having itself pressed nothing.
  const endpoint = new FakeEndpoint();
  endpoint.identify = async () => {
    throw new AdapterOperationError('discover unknown: the page did not answer', { madeNothing: true });
  };
  let routes = 0;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, clock: new FakeClock(), ids: new SequentialIds(),
    instanceId: 'made-create',
    router: { decide: async (routed) => routes++ === 0 ? sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'open once', artifactIds: [],
    }, routed) : finishDecision() },
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'open', agentFolder: '.' });
  await service.runUntilIdle();
  assert.ok(!(await database.listEvents(task.taskId)).some(({ type }) => type === 'operation_failed'),
    'the fault after the create pauses nothing');

  assert.equal(endpoint.createCalls, 1, 'the conversation it made is never made again');
  assert.equal(routes, 2, 'the refused open routes its task again, where its planner decides what follows');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  const [chat] = await database.listSessions('workspace-1');
  assert.equal(chat?.state, 'closed', 'its outcome is unknown, so it is closed rather than created again');
});

// A create its page refused in a way no other try changes (a pinned model it no longer offers) made nothing, and is no
// fault of the harness: it is not retried, its step is blocked naming why, and its task routes again rather than
// pausing (owner, 2026-11-23). The page names the stage in the bridge's checked failure field, which the endpoint reads
// into NativeSetupBlockedError.
test('a create refused as unsupported is not retried and leaves its chat never created', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-refused-create-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const retrying = policy();
  retrying.autonomy.max_retries_per_attempt = 2;
  await database.savePolicy(retrying, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.create = async () => {
    endpoint.createCalls++;
    throw new NativeSetupBlockedError('open_session unsupported, stopped at model_gone: model x is not supported');
  };
  let routes = 0;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, clock: new FakeClock(), ids: new SequentialIds(),
    instanceId: 'refused-create',
    router: { decide: async (routed) => routes++ === 0 ? sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'open once', artifactIds: [],
    }, routed) : finishDecision() },
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'open', agentFolder: '.' });
  await service.runUntilIdle();

  assert.equal(endpoint.createCalls, 1, 'a refusal that retrying cannot change is not retried');
  assert.equal(routes, 2, 'the step is blocked and its task routes again');
  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
  assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'open_refused')
    .map(({ payload }) => (payload as { reason?: unknown }).reason),
  ['open_session unsupported, stopped at model_gone: model x is not supported'], 'naming why');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'and never pauses');
  const [chat] = await database.listSessions('workspace-1');
  assert.deepEqual([chat?.state, chat?.nativeLocator], ['disconnected', null], 'nothing was made or left pending');
});

test('a worker chat whose first turn was sent before its conversation was named is not offered to continue',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-unnamed-worker-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    await database.savePolicy(policy(), 0);
    offerTargets(database, targets());
    // The page never reports the conversation the first turn minted.
    const endpoint = new FakeEndpoint();
    endpoint.createLocator = PENDING_NATIVE_LOCATOR;
    endpoint.identityLocator = null;
    const offered: string[][] = [];
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => endpoint }, clock: new FakeClock(), ids: new SequentialIds(),
      instanceId: 'unnamed-worker',
      router: { decide: async (routed) => {
        if (routed.outcomeContext.length === 0) {
          return sendDecision({
            kind: 'create_assignment', targetId: TARGET.targetId, objective: 'first', artifactIds: [],
          }, routed);
        }
        offered.push(routed.activeSessions.map(({ sessionId }) => sessionId));
        return finishDecision();
      } },
    });
    await service.start();
    await service.addWorkspace({
      workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
    });
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'one turn', agentFolder: '.' });
    await service.runUntilIdle();

    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    assert.deepEqual(offered, [[]]);
    const [chat] = await database.listSessions('workspace-1');
    assert.deepEqual([chat?.state, chat?.nativeLocator], ['closed', PENDING_NATIVE_LOCATOR]);
  });

test('a router chat is never created once its routing run ended while the open resolved its endpoint', async (t) => {
  const { database } = await setup(t);
  const adapter = new RouterAdapter();
  const router = nativeRouter({ database, instanceId: 'controller', endpointResolver: { resolve: async () => {
    await database.finishRouting('route', 'stale', { reason: 'superseded' }, '2026-09-19T00:00:01.000Z');
    return adapter;
  } } });
  await assert.rejects(() => router.router.decide(input(), routerContext()), RouterTurnPendingError);

  assert.deepEqual(await router.settle(), ['open_session']);
  assert.equal(adapter.createCalls, 0);
  assert.equal(await database.readRouterTurn('route'), null);
  assert.equal((await database.readTask('task'))?.state, 'active', 'an open its run no longer wants pauses nothing');
});

test('a router chat is never created once a policy is saved while the open resolved its endpoint', async (t) => {
  const { database } = await setup(t);
  const adapter = new RouterAdapter();
  const router = nativeRouter({ database, instanceId: 'controller', endpointResolver: { resolve: async () => {
    await database.savePolicy((await database.readPolicy())!.policy, 1, '2026-09-19T00:00:01.000Z');
    return adapter;
  } } });
  await assert.rejects(() => router.router.decide(input(), routerContext()), RouterTurnPendingError);

  assert.deepEqual(await router.settle(), ['open_session']);
  assert.equal(adapter.createCalls, 0);
  assert.equal(await database.readRouterTurn('route'), null);
  const run = await database.readRoutingRun('route');
  // The routing run says it in its own words: a step's "decided, not sent" is for the planner's brief, never reached here.
  assert.deepEqual([run?.state, run?.payload.error], ['failed', 'the policy changed before the planner was asked']);
});

// A routing run whose policy is no longer the current one routes its task again, which pauses for the owner's explicit
// resume. A run whose planner's chat is refused at its open for that reason routes its task again too, so the task is
// never left active with nothing under way.
test('a router chat refused for a policy saved while it opened leaves its task waiting for the owner\'s resume',
  async (t) => {
    const { database } = await setup(t, false);
    const adapter = new RouterAdapter();
    const briefs: string[] = [];
    const submit = adapter.submit.bind(adapter);
    adapter.submit = async (locator, turn) => (briefs.push(turn.request.objective), submit(locator, turn));
    let saved = false;
    const { service, drain } = routedService(database, { resolve: async () => {
      if (!saved) {
        saved = true;
        const current = (await database.readPolicy())!;
        await database.savePolicy(current.policy, current.revision);
      }
      return adapter;
    } });
    await service.start();
    const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
    await drain();

    assert.equal(adapter.createCalls, 0, 'the planner\'s chat was refused before it opened');
    assert.equal((await database.readTask(task.taskId))?.state, 'paused', 'the new policy waits for the owner');
    assert.ok((await database.listEvents(task.taskId)).some(({ type }) => type === 'configuration_changed'));

    await service.resumeTask(task.taskId);
    await drain();

    assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'after the resume the planner is asked');
    assert.equal(briefs.length, 1);
    assert.doesNotMatch(briefs[0]!, /REFUSED|refused before it opened/,
      'the planner is told nothing of a chat its run never asked it in');
  });

// The same holds when the planner's chat fails in a pause of its task: a create a fault of the harness made nothing,
// after a policy was saved while it ran, is followed by the stale run's route, not the fault's pause, and that route
// pauses the task for the owner's resume, so the task is never left active with nothing queued.
test('a router chat whose create made nothing after a policy was saved leaves its task waiting for the owner\'s resume',
  async (t) => {
    const { database } = await setup(t, false);
    const adapter = new RouterAdapter();
    const create = adapter.create.bind(adapter);
    let saved = false;
    adapter.create = async () => {
      if (saved) return create();
      saved = true;
      adapter.createCalls++;
      const current = (await database.readPolicy())!;
      await database.savePolicy(current.policy, current.revision);
      throw new AdapterOperationError('the new-chat page did not load', { madeNothing: true });
    };
    const { service, drain } = routedService(database, { resolve: async () => adapter });
    await service.start();
    const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
    await drain();

    assert.ok(saved);
    const paused = await database.readTask(task.taskId);
    assert.deepEqual([paused?.state, paused?.pauseReason], ['paused', 'the policy changed; explicit resume is required'],
      'the new policy, not the fault, waits for the owner');

    await service.resumeTask(task.taskId);
    await drain();

    assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'after the resume the planner is asked');
    assert.equal(adapter.submissions, 1);
  });

// The live cap lets a queued router reach its send's policy check; its authorization remains pinned.
test('a queued router reaches stale-policy refusal after the owner raises the live cap', async (t) => {
  const { database } = await setup(t);
  const at = '2026-09-19T00:00:01.000Z';
  const chats = ['a', 'z'].map((suffix): NativeSessionRecord => ({
    sessionId: `router-session:${suffix}`, controlRevision: 1, purpose: 'router', routerTaskId: 'task',
    requested: ROUTER_TARGET, nativeLocator: `router-thread:${suffix}`, observedModel: ROUTER_TARGET.key.modelId,
    observedEffort: ROUTER_TARGET.key.effortId, evidence: 'control_observed', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
  }));
  for (const chat of chats) await database.putSession('workspace', chat);
  // An earlier turn holds the one native turn the run's policy allows, in another pool and chat.
  const earlier = routerTurn('router-attempt:earlier', chats[1]!.sessionId, '2026-09-19T00:00:00.000Z', {
    capacityPoolId: 'another-pool',
  });
  await reserveRouterTurn(database, earlier, chats[1]!);
  await leaseSend(database, 'router-attempt:earlier');
  await database.finishRouting('route', 'stale', {}, at);
  await database.beginRouting({
    routingRunId: 'route-2', taskId: 'task', inputRevision: 1, policyRevision: 1, payload: {}, at,
  });
  const adapter = new RouterAdapter();
  adapter.identityLocator = 'router-thread:a';
  const router = nativeRouter({
    database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller',
  });
  await assert.rejects(() => router.router.decide(input(), { ...routerContext(), routingRunId: 'route-2' }),
    RouterTurnPendingError);
  const current = (await database.readPolicy())!;
  const raised = structuredClone(current.policy);
  raised.autonomy.max_parallel_native_turns = 4;
  await database.savePolicy(raised, current.revision, at);

  await router.settle(1);
  assert.equal((await database.readRoutingRun('route-2'))?.policyRevision, 1, 'authorization remains pinned');
  await router.settle(1);
  assert.equal(adapter.submissions, 0, 'the stale router request is never submitted');
  assert.equal((await database.readRouterTurn('route-2'))?.state.turn, 'failed');
  assert.equal((await database.readActiveTurn(chats[1]!.sessionId))?.attemptId, earlier.attemptId);
});

test('a router chat opened while its task\'s instruction moved takes its turn, and the turn\'s send refuses it',
  async (t) => {
    const { database } = await setup(t);
    const adapter = new RouterAdapter();
    adapter.create = async () => {
      adapter.createCalls++;
      await appendInstruction(database, 2, '2026-09-19T00:00:01.000Z');
      return { locator: 'router-session' };
    };
    const router = nativeRouter({
      database, instanceId: 'controller', endpointResolver: { resolve: async () => adapter },
    });
    await assert.rejects(() => router.router.decide(input(), routerContext()), RouterTurnPendingError);

    assert.deepEqual(await router.settle(2), ['open_session', 'send']);
    const turn = await database.readRouterTurn('route');
    assert.deepEqual([turn?.state.delivery, turn?.ambiguityReason], ['failed', 'router authority changed before send']);
    assert.equal(adapter.submissions, 0);
    assert.equal(await database.readActiveTurn(turn!.sessionId), null, 'the refused turn holds no chat');
    const wake = await database.claimNextQueue('test', '2999-01-01T00:00:00.000Z', '2999-01-01T00:01:00.000Z');
    assert.equal(wake?.payload.reason, 'router_turn_settled', 'its run wakes to read the refusal');
  });

test('Stop ends a routing run still waiting for its router chat to open', async (t) => {
  const { database } = await setup(t, false);
  const adapter = new RouterAdapter();
  const endpointResolver = { resolve: async () => adapter };
  const service = new CoordinatorService({
    database, endpointResolver, instanceId: 'controller',
    router: new DurableNativeRouter({ database, instanceId: 'router' }),
  });
  await service.start();
  const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 1 });
  assert.deepEqual((await database.listRoutingRuns(task.taskId)).map(({ state }) => state), ['running']);

  await service.stopTask(task.taskId);
  await service.runUntilIdle();
  assert.deepEqual((await database.listRoutingRuns(task.taskId)).map(({ state }) => state), ['stale']);
  assert.equal(adapter.createCalls, 0, 'the stopped task\'s chat is never opened');
});
