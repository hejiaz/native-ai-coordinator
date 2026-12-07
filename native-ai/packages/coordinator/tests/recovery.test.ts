import type { RouterInput } from '@native-ai/routing';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';

import { CoordinatorService, DurableNativeRouter } from '../src/index.ts';
import { RouterAdapter, setup } from './native-router-support.ts';
import {
  FakeClock, FakeEndpoint, ManualClock, SequentialIds, TARGET, targets, sendDecision, finishDecision, policy,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

const FAR = '2999-01-01T00:00:00.000Z';

/**
 * One controller whose planner sends each task's goal to one worker turn and finishes on its result; `options` makes
 * the controller that replaces it. `planned` records each time a planner is asked: the task's goal, and the delivery
 * of the turn of the task last passed to `watch` at that moment.
 */
async function workerScenario(t: TestContext, name: string, clock: FakeClock | ManualClock = new FakeClock()) {
  const root = await mkdtemp(join(tmpdir(), `native-ai-${name}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const planned: Array<{ goal: string; watchedDelivery?: string }> = [];
  let watched: string | undefined;
  const options = {
    database, endpointResolver: { resolve: async () => endpoint }, clock, ids: new SequentialIds(),
    router: { decide: async (input: RouterInput) => {
      planned.push({
        goal: input.instructions[0]!.text,
        watchedDelivery: watched && (await database.listAttempts(watched))[0]?.state.delivery,
      });
      return input.outcomeContext.length === 0
        ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'one turn', artifactIds: [],
        }, input)
        : finishDecision();
    } },
  };
  const service = new CoordinatorService({ ...options, instanceId: `${name}:first` });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  return { database, endpoint, clock, service, options, planned, watch: (taskId: string) => { watched = taskId; } };
}

/** Runs `service` `rounds` times, each time until nothing is due, moving `clock` on to the next wake between them. */
async function drain(service: CoordinatorService, clock: ManualClock, rounds = 20) {
  for (let round = 0; round < rounds; round++) {
    const { nextWakeAt } = await service.runUntilIdle({ maxOperations: 40 });
    if (!nextWakeAt) return;
    if (Date.parse(nextWakeAt) > Date.parse(clock.now())) clock.advanceTo(nextWakeAt);
  }
}

// After a restart the first read of each turn left open runs before new work, but a turn that read still shows running
// has nothing left to recover: it is only polled, and must not hold back every other task for as long as it runs.
test('a turn still running after a restart holds back no other task', async (t) => {
  const { database, endpoint, options, service, planned } =
    await workerScenario(t, 'running-restart', new ManualClock());
  const clock = options.clock as ManualClock;
  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;
  endpoint.uniqueCreateLocators = true;
  const running = await service.createTask({ workspaceId: 'workspace-1', goal: 'a long turn', agentFolder: '.' });
  while (!(await database.listAttempts(running.taskId))[0]?.submittedAt) await service.runUntilIdle({ maxOperations: 1 });

  const restarted = new CoordinatorService({ ...options, instanceId: 'running-restart:restarted' });
  await restarted.start();
  await restarted.createTask({ workspaceId: 'workspace-1', goal: 'next task', agentFolder: '.' });
  await drain(restarted, clock);

  assert.deepEqual(planned.filter(({ goal }) => goal === 'next task').length, 1, 'the next task is planned');
  const [turn] = await database.listAttempts(running.taskId);
  assert.equal(turn?.state.turn, 'running', 'while the long turn still runs');
  assert.equal(endpoint.submittedAttemptIds.filter((attemptId) => attemptId === turn?.attemptId).length, 1,
    'and is only read, never resent');
});

// A task's planner is not asked while work it sent is under way, so after a restart a turn whose send was never
// confirmed is read before its own task is planned again, and the planner never plans around work that may already
// have reached the product; other tasks are planned meanwhile.
test('after a restart a task is planned again only once its own unconfirmed turn is read, and other tasks meanwhile',
  async (t) => {
  const { database, endpoint, options, service, planned, watch } =
    await workerScenario(t, 'unconfirmed-restart', new ManualClock());
  const clock = options.clock as ManualClock;
  endpoint.uniqueCreateLocators = true;
  // The page takes the send but its answer is lost, so the turn's delivery is unknown.
  endpoint.throwAfterFirstSend = true;
  const unconfirmed = await service.createTask({ workspaceId: 'workspace-1', goal: 'a lost answer', agentFolder: '.' });
  watch(unconfirmed.taskId);
  while ((await database.listAttempts(unconfirmed.taskId))[0]?.state.delivery !== 'unknown') {
    await service.runUntilIdle({ maxOperations: 1 });
  }
  // Another route of the task is queued before the restart, as a new event would queue one.
  const at = clock.now();
  await database.enqueue({
    queueItemId: 'route:pending', taskId: unconfirmed.taskId, kind: 'route', urgency: 70, availableAt: at,
    leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: { reason: 'pending' }, createdAt: at, updatedAt: at,
  });
  planned.length = 0;

  const restarted = new CoordinatorService({ ...options, instanceId: 'unconfirmed-restart:restarted' });
  await restarted.start();
  // The page does not answer the first read after the restart, so the turn stays unconfirmed until its retry.
  const observe = endpoint.observe.bind(endpoint);
  let unanswered = 1;
  endpoint.observe = async (...args) => {
    if (unanswered-- > 0) throw new Error('the page did not answer');
    return observe(...args);
  };
  await restarted.createTask({ workspaceId: 'workspace-1', goal: 'next task', agentFolder: '.' });
  await drain(restarted, clock);

  assert.equal(planned.find(({ goal }) => goal === 'next task')?.watchedDelivery, 'unknown',
    'the next task is planned while the other task\'s send is still unconfirmed');
  assert.deepEqual(
    planned.filter(({ goal }) => goal === 'a lost answer').map(({ watchedDelivery }) => watchedDelivery),
    ['acknowledged'], 'the task is planned again once, on its result, after the read confirmed its send',
  );
  const [turn] = await database.listAttempts(unconfirmed.taskId);
  assert.equal(endpoint.submittedAttemptIds.filter((attemptId) => attemptId === turn?.attemptId).length, 1,
    'and the turn is never resent');
});

test('start releases a queue item leased by an instance that is gone, before its lease would expire', async (t) => {
  const { database, clock, service, options } = await workerScenario(t, 'gone-lease');
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'route after a crash', agentFolder: '.' });
  assert.equal((await database.claimNextQueue('gone-instance', clock.now(), FAR))?.kind, 'route');
  await service.shutdown();

  const restarted = new CoordinatorService({ ...options, instanceId: 'gone-lease:restarted' });
  await restarted.start();
  await restarted.runUntilIdle();
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

test('resuming a task releases its items leased by an instance that is gone', async (t) => {
  const { database, endpoint, clock, service } = await workerScenario(t, 'gone-lease-resume');
  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'resume after a lost read', agentFolder: '.',
  });
  while (!(await database.listAttempts(task.taskId))[0]?.submittedAt) await service.runUntilIdle({ maxOperations: 1 });
  await service.pauseTask(task.taskId);
  const read = await database.claimNextQueue('gone-instance', clock.after(60_000), FAR);
  assert.equal(read?.payload.attemptId, (await database.listAttempts(task.taskId))[0]?.attemptId);

  endpoint.observeAsRunning = false;
  await service.resumeTask(task.taskId);
  await service.runUntilIdle();
  assert.equal((await database.listAttempts(task.taskId))[0]?.state.turn, 'completed', 'the turn is read again');
  assert.equal(endpoint.submissions, 1, 'and never resent');
});

test('resuming a task recovers that task alone', async (t) => {
  const { database, endpoint, clock, service } = await workerScenario(t, 'resume-own-task');
  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;
  const watched = await service.createTask({
    workspaceId: 'workspace-1', goal: 'a turn left running', agentFolder: '.',
  });
  while (!(await database.listAttempts(watched.taskId))[0]?.submittedAt) {
    await service.runUntilIdle({ maxOperations: 1 });
  }
  await service.pauseTask(watched.taskId);
  const resumed = await service.createTask({ workspaceId: 'workspace-1', goal: 'not yet routed', agentFolder: '.' });
  await service.pauseTask(resumed.taskId);
  // The paused task's running turn is watched later.
  for (let item; (item = await database.claimNextQueue('test', clock.now(), FAR));) {
    await database.requeue(item.queueItemId, FAR, clock.now());
  }

  await service.resumeTask(resumed.taskId);
  const next = await database.claimNextQueue('test', clock.now(), FAR);
  assert.deepEqual([next?.taskId, next?.kind], [resumed.taskId, 'route']);
  assert.equal(await database.claimNextQueue('test', clock.now(), FAR), null, 'the other task\'s watch is unchanged');
});

/** A native router over one database; `service` makes each controller that shares it. */
async function routerScenario(t: TestContext) {
  const { database, workspaceRoot } = await setup(t, false);
  const adapter = new RouterAdapter();
  const endpointResolver = { resolve: async () => adapter };
  const service = (instanceId: string) => new CoordinatorService({
    database, endpointResolver, instanceId, router: new DurableNativeRouter({ database, instanceId }),
  });
  /** The router's reply asks the user, so the task stays open, waiting on the answer, once its run ends. */
  const askTheUser = () => {
    adapter.collect = async () => ({ provenance: 'native_write' as const, reply: JSON.stringify({
      kind: 'ask', question: 'Which audience?',
    }) });
  };
  /** Whether the task waits on the user's answer, routed once by one router turn, and never failed an operation. */
  const routedOnce = async (taskId: string) => {
    assert.equal((await database.readTask(taskId))?.state, 'paused', 'the task waits on the user\'s answer');
    assert.deepEqual((await database.listRoutingRuns(taskId)).map(({ state }) => state), ['completed']);
    assert.equal(adapter.submissions, 1, 'one router turn');
    assert.deepEqual((await database.listEvents(taskId)).filter(({ type }) => type === 'operation_failed'), []);
  };
  const userDataDir = join(workspaceRoot, '..', 'user-data');
  return { database, adapter, service, askTheUser, routedOnce, userDataDir };
}

test('a routing run waiting for its router chat to open keeps waiting across a restart, then routes', async (t) => {
  const { database, adapter, service } = await routerScenario(t);
  const first = service('before-restart');
  await first.start();
  const task = await first.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await first.runUntilIdle({ maxOperations: 1 });
  await first.shutdown();

  const restarted = service('after-restart');
  await restarted.start();
  await restarted.runUntilIdle();
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.deepEqual((await database.listRoutingRuns(task.taskId)).map(({ state }) => state), ['completed'],
    'the run its open was queued for is the one that routes');
  assert.equal(adapter.submissions, 1);
});

test('start wakes a routing run whose router turn settled before the controller stopped', async (t) => {
  const { database, adapter, service } = await routerScenario(t);
  const first = service('before-restart');
  await first.start();
  const task = await first.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  // The route, its chat's open, the send and the collect: the turn settles, and the run is not read yet.
  await first.runUntilIdle({ maxOperations: 4 });
  const [run] = await database.listRoutingRuns(task.taskId);
  assert.equal((await database.readRouterTurn(run!.routingRunId))?.state.turn, 'completed');
  await first.shutdown();

  const restarted = service('after-restart');
  await restarted.start();
  await restarted.runUntilIdle();
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.deepEqual((await database.listRoutingRuns(task.taskId)).map(({ state }) => state), ['completed']);
  assert.equal(adapter.submissions, 1, 'the settled reply is read, never asked for again');
});

test('recovery wakes a settled routing run alone and drops the task\'s other pending route', async (t) => {
  const { database, service, askTheUser, routedOnce } = await routerScenario(t);
  const first = service('before-restart');
  await first.start();
  const task = await first.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  askTheUser();
  await first.runUntilIdle({ maxOperations: 4 });
  const [run] = await database.listRoutingRuns(task.taskId);
  assert.equal((await database.readRouterTurn(run!.routingRunId))?.state.turn, 'completed');
  // Another route for the task was queued while its router turn was in flight.
  const at = new Date().toISOString();
  await database.enqueue({
    queueItemId: 'route:another', taskId: task.taskId, kind: 'route', urgency: 50, availableAt: at, leaseOwner: null,
    leaseExpiresAt: null, state: 'ready', payload: { reason: 'another' }, createdAt: at, updatedAt: at,
  });
  await first.shutdown();

  const restarted = service('after-restart');
  await restarted.start();
  await restarted.runUntilIdle();
  await routedOnce(task.taskId);
});

test('a wake left leased by a controller that stopped after its run ended routes nothing again', async (t) => {
  const { database, service, askTheUser, routedOnce } = await routerScenario(t);
  const first = service('before-restart');
  await first.start();
  const task = await first.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  askTheUser();
  // The controller stops after the woken run ended and before it marked the wake done, so the wake stays leased.
  const finish = database.finishQueue.bind(database);
  database.finishQueue = async (queueItemId, ...rest) => {
    if (!queueItemId.startsWith('route:settled:')) await finish(queueItemId, ...rest);
  };
  await first.runUntilIdle();
  database.finishQueue = finish;
  await first.shutdown();
  await routedOnce(task.taskId);

  const restarted = service('after-restart');
  await restarted.start();
  await restarted.runUntilIdle();
  await routedOnce(task.taskId);
});

test('a router turn written again after its wake ran wakes its run no second time', async (t) => {
  const { database, adapter, service, askTheUser, routedOnce, userDataDir } = await routerScenario(t);
  const controller = service('controller');
  await controller.start();
  const task = await controller.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  askTheUser();
  // The route, its chat's open and the send: the reply is not collected yet.
  await controller.runUntilIdle({ maxOperations: 3 });
  const [run] = await database.listRoutingRuns(task.taskId);
  const { sessionId } = (await database.readRouterTurn(run!.routingRunId))!;
  // A cancel of the chat's turn is queued before the turn settles, and processed only after its wake ran.
  const at = new Date().toISOString();
  assert.equal((await database.requestSessionCancellation(sessionId, at)).status, 'queued');
  const cancel = await database.claimNextQueue('slow-instance', at, FAR);
  assert.equal(cancel?.kind, 'cancel');
  await controller.runUntilIdle();
  await routedOnce(task.taskId);

  await database.requeue(cancel.queueItemId, at, at);
  await controller.runUntilIdle();
  assert.equal(adapter.cancellations, 1, 'the cancel wrote the settled turn again');
  await routedOnce(task.taskId);
  const inspect = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'), { readOnly: true });
  t.after(() => inspect.close());
  const wakes = inspect.prepare(`
    SELECT queue_item_id AS id FROM queue_items
    WHERE kind='route' AND json_extract(payload_json, '$.reason')='router_turn_settled'
  `).all().map(({ id }) => id);
  assert.deepEqual(wakes, [`route:settled:${run!.routingRunId}`], 'one wake for the one settlement');
});

test('recovery fails a routing run that stopped before it asked for its router turn, and routes afresh', async (t) => {
  const { database } = await setup(t);
  await database.recover('2026-09-19T00:01:00.000Z', 'recovering-instance');

  const [run] = await database.listRoutingRuns('task');
  assert.equal(run?.state, 'failed');
  assert.match(String(run?.payload.error), /before it asked for its router turn/);
  const next = await database.claimNextQueue('recovering-instance', '2026-09-19T00:01:00.000Z', FAR);
  assert.deepEqual([next?.kind, next?.payload.reason], ['route', 'router_restart'], 'its task routes again first');
});
