import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { RecordedTurn } from '@native-ai/endpoint';
import type { RouterInput } from '@native-ai/routing';

import { CoordinatorService } from '../src/index.ts';
import * as routerSupport from './native-router-support.ts';
import {
  FakeClock, FakeEndpoint, SequentialIds, TARGET, finishDecision, policy, sendDecision, targets,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

// Which session has an open turn and what execution capacity is in use are separate facts (owner, 2026-11-23). A paused
// task's turn whose send never began reached no product: pausing releases it, so its slot serves other tasks, and
// Resume admits its step again through the one lease rule. A turn whose send began keeps its lease and is read on.
//
// The shape is the one a recorded live run showed (2026-11-20): two native turns at once, one worker slot, a paused
// task's worker turn prepared and never sent, and another task's worker open waiting on that slot (31 waits).

/** Sends one step until a step replied, then finishes. */
function sendUntilReplied(input: RouterInput) {
  return input.outcomeContext.some(({ status }) => status === 'candidate_ready') ? finishDecision() : sendDecision({
    kind: 'create_assignment', targetId: TARGET.targetId, objective: `work for ${input.instructions[0]?.text}`, artifactIds: [],
  }, input);
}

async function coordinator(t: TestContext, options: { submitAsRunning?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-pause-capacity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const capped = policy();
  capped.autonomy.max_parallel_native_turns = 2;
  await database.savePolicy(capped, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.uniqueCreateLocators = true;
  endpoint.submitAsRunning = options.submitAsRunning ?? false;
  const submitted: string[] = [];
  const submit = endpoint.submit.bind(endpoint);
  endpoint.submit = async (locator: string, turn: RecordedTurn) => {
    submitted.push(turn.request.taskId);
    return submit(locator, turn);
  };
  const clock = new FakeClock();
  const ids = new SequentialIds();
  let started = 0;
  const start = async () => {
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => endpoint },
      router: { decide: async (input: RouterInput) => sendUntilReplied(input) },
      clock, ids, instanceId: `pause-capacity-${++started}`,
    });
    await service.start();
    return service;
  };
  const service = await start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  return { database, service, endpoint, submitted, restart: start };
}

/** Runs `service` one operation at a time until `taskId` holds a worker turn prepared and never sent. */
async function untilPrepared(
  service: CoordinatorService, database: Awaited<ReturnType<typeof coordinator>>['database'], taskId: string,
) {
  for (let step = 0; step < 20; step++) {
    const prepared = (await database.listAttempts(taskId)).find(({ state, sendStartedAt }) =>
      state.delivery === 'prepared' && !sendStartedAt);
    if (prepared) return prepared;
    await service.runUntilIdle({ maxOperations: 1 });
  }
  throw new Error('no worker turn was prepared');
}

test('pausing a task releases its never-sent worker turn, so another task\'s worker takes the slot', async (t) => {
  const { database, service, submitted } = await coordinator(t);
  const paused = await service.createTask({ workspaceId: 'workspace-1', goal: 'the paused task', agentFolder: '.' });
  const held = await untilPrepared(service, database, paused.taskId);
  assert.equal((await database.turnLeaseUsage()).all, 1, 'the prepared turn holds the one worker slot');

  await service.pauseTask(paused.taskId);

  assert.equal((await database.turnLeaseUsage()).all, 0, 'the pause releases the slot of a turn never sent');
  const released = (await database.listAttempts(paused.taskId)).find(({ attemptId }) => attemptId === held.attemptId);
  assert.deepEqual([released?.state.delivery, released?.state.turn], ['failed', 'failed']);
  assert.equal(released?.sendStartedAt, undefined, 'it never began its send, so it spent nothing');
  assert.equal((await database.readActiveTurn(held.sessionId)), null, 'its chat holds no turn');
  const [step] = await database.listAssignments(paused.taskId);
  assert.equal(step?.state, 'queued', 'the paused task\'s step still waits to be sent');
  assert.deepEqual(await database.listOutcomes(paused.taskId), [], 'a released turn is no result of its step');
  const pausedBudget = (await database.readTask(paused.taskId))!.remainingTurnBudget;

  const other = await service.createTask({ workspaceId: 'workspace-1', goal: 'another task', agentFolder: '.' });
  await service.runUntilIdle();

  assert.equal((await database.readTask(other.taskId))?.state, 'completed', 'the other task\'s worker took the slot');
  assert.deepEqual(submitted, [other.taskId], 'nothing of the paused task was sent while it was paused');
  assert.equal((await database.readTask(paused.taskId))?.state, 'paused');

  await service.resumeTask(paused.taskId);
  await service.runUntilIdle();

  assert.equal((await database.readTask(paused.taskId))?.state, 'completed', 'Resume admits the same step again');
  assert.deepEqual(submitted, [other.taskId, paused.taskId], 'the step is sent once, after Resume');
  const steps = await database.listAssignments(paused.taskId);
  assert.equal(steps.length, 1, 'the same step, not a new one');
  assert.equal(steps[0]?.assignmentId, step!.assignmentId);
  const turns = await database.listAttempts(paused.taskId);
  assert.equal(turns.length, 2, 'Resume reserves a new turn in place of the released one');
  assert.equal(turns[1]?.sessionId, held.sessionId, 'in the step\'s same chat');
  assert.equal((await database.readTask(paused.taskId))!.remainingTurnBudget, pausedBudget - 1,
    'only the turn that was sent spent the budget');
});

test('a paused task\'s released turn stays released across a restart, and Resume sends its step once', async (t) => {
  const { database, service, submitted, restart } = await coordinator(t);
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'pause then restart', agentFolder: '.' });
  await untilPrepared(service, database, task.taskId);
  await service.pauseTask(task.taskId);

  const restarted = await restart();
  await restarted.runUntilIdle();

  assert.deepEqual(await database.listOutcomes(task.taskId), [],
    'recovery records no outcome for a turn the pause released');
  assert.ok(!(await database.listEvents(task.taskId)).some(({ type }) => type === 'worker_blocked'),
    'and routes nothing to the planner');
  assert.equal((await database.turnLeaseUsage()).all, 0);
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');

  await restarted.resumeTask(task.taskId);
  await restarted.runUntilIdle();

  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.deepEqual(submitted, [task.taskId]);
});

test('pausing keeps the lease of a turn whose send began, and it is read on', async (t) => {
  const { database, service, endpoint } = await coordinator(t, { submitAsRunning: true });
  endpoint.observeAsRunning = true;
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'a running turn', agentFolder: '.' });
  for (let step = 0; step < 20 && !(await database.listAttempts(task.taskId))[0]?.sendStartedAt; step++) {
    await service.runUntilIdle({ maxOperations: 1 });
  }
  const [running] = await database.listAttempts(task.taskId);
  assert.ok(running?.sendStartedAt, 'its send began');

  await service.pauseTask(task.taskId);

  assert.equal((await database.turnLeaseUsage()).all, 1, 'a turn that may have reached the product keeps its slot');
  const [kept] = await database.listAttempts(task.taskId);
  assert.notEqual(kept?.state.delivery, 'failed', 'and is never ended by the pause');
  assert.equal((await database.readActiveTurn(running!.sessionId))?.attemptId, running!.attemptId);
});

// A submit that failed with no proof either way leaves its turn's delivery unknown: it may be on the product, so a pause
// keeps it and its lease, and it is reconciled, never ended as unsent.
test('pausing keeps a delivery-unknown turn and its lease', async (t) => {
  const { database, service, endpoint } = await coordinator(t);
  endpoint.submit = async () => {
    throw new Error('the page closed while the send was pressed');
  };
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'an unknown send', agentFolder: '.' });
  for (let step = 0; step < 20 && (await database.listAttempts(task.taskId))[0]?.state.delivery !== 'unknown'; step++) {
    await service.runUntilIdle({ maxOperations: 1 });
  }
  const [unknown] = await database.listAttempts(task.taskId);
  assert.equal(unknown?.state.delivery, 'unknown', 'its submit left its delivery unknown');

  await service.pauseTask(task.taskId);

  assert.equal((await database.turnLeaseUsage()).all, 1, 'a turn that may be on the product keeps its slot');
  const [kept] = await database.listAttempts(task.taskId);
  assert.deepEqual([kept?.state.delivery, kept?.state.turn], ['unknown', 'unknown'], 'and is never ended by the pause');
  assert.equal((await database.readActiveTurn(unknown!.sessionId))?.attemptId, unknown!.attemptId);
});

test('a new instruction and a pause release unsent turns by the same rule', async (t) => {
  const { database, service } = await coordinator(t);
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'instruct', agentFolder: '.' });
  await untilPrepared(service, database, task.taskId);
  await service.addInstruction(task.taskId, 'do something else', task.instructionRevision);
  assert.equal((await database.turnLeaseUsage()).all, 0, 'a new instruction releases the unsent turn');
  const [superseded] = await database.listAttempts(task.taskId);
  assert.deepEqual([superseded?.state.delivery, superseded?.state.turn], ['failed', 'failed']);
});

test('pausing releases a never-sent planner turn; Resume asks the planner once, in the same chat', async (t) => {
  const { database } = await routerSupport.setup(t, false);
  const adapter = new routerSupport.RouterAdapter();
  const briefs: string[] = [];
  const submit = adapter.submit.bind(adapter);
  adapter.submit = async (locator: string, turn: RecordedTurn) => {
    briefs.push(turn.request.objective);
    return submit(locator, turn);
  };
  const { service, drain } = routerSupport.routedService(database, { resolve: async () => adapter });
  await service.start();
  const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  let planner: Awaited<ReturnType<typeof database.listActiveTurns>>[number] | undefined;
  for (let step = 0; step < 20 && !planner; step++) {
    planner = (await database.listActiveTurns()).find(({ taskId, state, sendStartedAt }) =>
      taskId === task.taskId && state.delivery === 'prepared' && !sendStartedAt);
    if (!planner) await service.runUntilIdle({ maxOperations: 1 });
  }
  assert.ok(planner, 'a planner turn was prepared');

  await service.pauseTask(task.taskId);

  assert.equal((await database.turnLeaseUsage()).all, 0, 'the pause releases the planner turn\'s slot');
  assert.deepEqual(briefs, [], 'nothing reached the planner');

  await service.resumeTask(task.taskId);
  await drain();

  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.equal(briefs.length, 1, 'the planner is asked once');
  assert.ok(!/REFUSED|refused/.test(briefs[0]!), 'and told of no refusal');
  const chats = (await database.listSessions('workspace')).filter(({ purpose }) => purpose === 'router');
  assert.equal(chats.length, 1, 'in the task\'s one chat');
});

/** A point an adapter call waits at until released, and whether a call has reached it. */
function gate() {
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return {
    release,
    async wait() { reach(); await released; },
    reached: () => Promise.race([reached, new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error('the create was not reached')), 2_000).unref();
    })]),
  };
}

// A pause that lands while an open's create runs (2026-11-24 re-check): the open checked its task before the create,
// and its turn's reservation did not check again, so the turn was reserved on the paused task and held its slot.
test('a pause that lands while a step\'s chat is created leaves no turn holding a slot; Resume sends the step once',
  async (t) => {
    const { database, service, endpoint, submitted } = await coordinator(t);
    const create = gate();
    const created = endpoint.create.bind(endpoint);
    endpoint.create = async () => { await create.wait(); return created(); };
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'pause mid-create', agentFolder: '.' });
    const running = service.runUntilIdle();
    await create.reached();

    await service.pauseTask(task.taskId);
    create.release();
    await running;

    assert.equal((await database.turnLeaseUsage()).all, 0, 'no turn of the paused task holds a slot');
    assert.deepEqual((await database.listActiveTurns()).filter(({ taskId }) => taskId === task.taskId), [],
      'and none is prepared on it');
    assert.deepEqual(submitted, [], 'nothing was sent while it was paused');
    const [step] = await database.listAssignments(task.taskId);
    assert.equal(step?.state, 'queued', 'its step still waits to be sent');
    assert.equal((await database.readTask(task.taskId))?.state, 'paused');

    await service.resumeTask(task.taskId);
    await service.runUntilIdle();

    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    assert.deepEqual(submitted, [task.taskId], 'Resume sends the step once');
    assert.equal(endpoint.createCalls, 1, 'in the chat the create made');
    const steps = await database.listAssignments(task.taskId);
    assert.deepEqual(steps.map(({ assignmentId }) => assignmentId), [step!.assignmentId], 'the same step');
  });

test('a pause that lands while a planner chat is created leaves no planner turn holding a slot; Resume asks once',
  async (t) => {
    const { database } = await routerSupport.setup(t, false);
    const adapter = new routerSupport.RouterAdapter();
    const briefs: string[] = [];
    const submit = adapter.submit.bind(adapter);
    adapter.submit = async (locator: string, turn: RecordedTurn) => {
      briefs.push(turn.request.objective);
      return submit(locator, turn);
    };
    const create = gate();
    const created = adapter.create.bind(adapter);
    adapter.create = async () => { await create.wait(); return created(); };
    const { service, drain } = routerSupport.routedService(database, { resolve: async () => adapter });
    await service.start();
    const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
    const running = service.runUntilIdle();
    await create.reached();

    await service.pauseTask(task.taskId);
    create.release();
    await running;

    assert.equal((await database.turnLeaseUsage()).all, 0, 'no planner turn of the paused task holds a slot');
    assert.deepEqual((await database.listActiveTurns()).filter(({ taskId }) => taskId === task.taskId), []);
    assert.deepEqual(briefs, [], 'nothing reached the planner');
    assert.deepEqual((await database.listRoutingRuns(task.taskId)).map(({ state }) => state), ['running'],
      'its routing run still waits on its open, queued again for Resume');

    await service.resumeTask(task.taskId);
    await drain();

    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    assert.equal(briefs.length, 1, 'the planner is asked once');
    assert.deepEqual((await database.listRoutingRuns(task.taskId)).map(({ state }) => state), ['completed'],
      'by the same routing run, which never failed for the pause');
    assert.equal(adapter.createCalls, 1, 'in the chat the create made');
    const chats = (await database.listSessions('workspace')).filter(({ purpose }) => purpose === 'router');
    assert.equal(chats.length, 1, 'the task\'s one planner chat');
  });

// A Stop that lands while an open's create runs ends the open quietly: the reservation finds the task stopped, takes no
// turn, and records no failed operation; the Stop already settled what waited on the open.
test('a Stop that lands while a step\'s chat is created takes no slot, sends nothing and records no failure',
  async (t) => {
    const { database, service, endpoint, submitted } = await coordinator(t);
    const create = gate();
    const created = endpoint.create.bind(endpoint);
    endpoint.create = async () => { await create.wait(); return created(); };
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'stop mid-create', agentFolder: '.' });
    const running = service.runUntilIdle();
    await create.reached();

    await service.stopTask(task.taskId);
    create.release();
    await running;
    await service.runUntilIdle();

    assert.equal((await database.turnLeaseUsage()).all, 0, 'no turn of the stopped task holds a slot');
    assert.deepEqual((await database.listActiveTurns()).filter(({ taskId }) => taskId === task.taskId), []);
    assert.deepEqual(submitted, [], 'nothing was sent');
    assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'operation_failed'), [],
      'no failed operation is recorded');
    assert.equal((await database.readTask(task.taskId))?.state, 'stopped');
  });

test('a Stop that lands while a planner chat is created takes no slot, asks nothing and records no failure',
  async (t) => {
    const { database } = await routerSupport.setup(t, false);
    const adapter = new routerSupport.RouterAdapter();
    const briefs: string[] = [];
    const submit = adapter.submit.bind(adapter);
    adapter.submit = async (locator: string, turn: RecordedTurn) => {
      briefs.push(turn.request.objective);
      return submit(locator, turn);
    };
    const create = gate();
    const created = adapter.create.bind(adapter);
    adapter.create = async () => { await create.wait(); return created(); };
    const { service, drain } = routerSupport.routedService(database, { resolve: async () => adapter });
    await service.start();
    const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
    const running = service.runUntilIdle();
    await create.reached();

    await service.stopTask(task.taskId);
    create.release();
    await running;
    await drain();

    assert.equal((await database.turnLeaseUsage()).all, 0, 'no planner turn of the stopped task holds a slot');
    assert.deepEqual((await database.listActiveTurns()).filter(({ taskId }) => taskId === task.taskId), []);
    assert.deepEqual(briefs, [], 'nothing reached the planner');
    assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'operation_failed'), [],
      'no failed operation is recorded');
    assert.equal((await database.readTask(task.taskId))?.state, 'stopped');
  });
