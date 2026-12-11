import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';

import { NativeSessionBusyError, NativeSessionLostError, NativeTurnNotSentError } from '@native-ai/endpoint';
import type { PlannerDecision, RouterInput } from '@native-ai/routing';
import { CoordinatorService, ResourceBusyError, RevisionConflictError } from '../src/index.ts';
import { NativeSessionRuntime } from '../src/runtime/native-session-runtime.ts';
import { validateRecordForWrite } from '../src/storage/validation/persisted-records.ts';
import { writeTask } from './database-test-support.ts';
import {
  cancellationWrites,
  targets,
  sendDecision,
  FakeClock,
  FakeEndpoint,
  finishDecision,
  ManualClock,
  policy,
  prepareSessionInputTurn,
  SequentialIds,
  TARGET,
} from './service-test-support.ts';
import { assignmentAuthority } from './canonical-fixtures.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

async function createHarness(
  t: TestContext, name: string, maxParallelNativeTurns: number, clock: FakeClock | ManualClock = new FakeClock(),
) {
  const root = await mkdtemp(join(tmpdir(), `native-ai-${name}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const effectivePolicy = policy();
  effectivePolicy.autonomy.max_parallel_native_turns = maxParallelNativeTurns;
  await database.savePolicy(effectivePolicy, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.uniqueCreateLocators = true;
  const harness = {
    clock, database, endpoint,
    /** The next decision the router makes once, in place of a worker for a fresh task or a finish. */
    routeNext: undefined as ((input: RouterInput) => PlannerDecision) | undefined,
    service: undefined as unknown as CoordinatorService,
  };
  harness.service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => {
      const next = harness.routeNext;
      harness.routeNext = undefined;
      return next?.(input) ?? (input.outcomeContext.length === 0
        ? sendDecision({
            kind: 'create_assignment', targetId: TARGET.targetId, objective: `Work for ${input.instructions[0]!.text}`,
            artifactIds: [],
          }, input)
        : finishDecision());
    } },
    clock,
    ids: new SequentialIds(),
    instanceId: name,
  });
  await harness.service.start();
  await harness.service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  return harness;
}

/** A completed task whose worker session is ready for an Ask. */
async function completedTaskSession(harness: Awaited<ReturnType<typeof createHarness>>) {
  const { database, service } = harness;
  const created = await service.createTask({ workspaceId: 'workspace-1', goal: 'first', agentFolder: '.' });
  await service.runUntilIdle();
  const task = await database.readTask(created.taskId);
  const [session] = await database.listSessions('workspace-1');
  assert.equal(task?.state, 'completed');
  assert.equal(await database.readActiveTurn(session!.sessionId), null);
  return { task: task!, session: session! };
}

async function ask(harness: Awaited<ReturnType<typeof createHarness>>, taskId: string, sessionId: string) {
  const { database, service } = harness;
  const session = await database.readSession(sessionId);
  await service.sendSessionInput({
    taskId, sessionId, content: 'What did you find?', mode: 'ask',
    expectedSessionRevision: session!.controlRevision,
  });
  const inputs = await database.listSessionInputs(taskId);
  return inputs.at(-1)!;
}

function sessionInputSubmissions(endpoint: FakeEndpoint): number {
  return endpoint.submittedRequests.filter(({ requestKind }) => requestKind === 'session_input').length;
}

test('an Ask waits while a worker turn in another session holds its capacity pool', async (t) => {
  const harness = await createHarness(t, 'ask-waits-for-pool', 4);
  const { database, endpoint, service } = harness;
  const first = await completedTaskSession(harness);

  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;
  const second = await service.createTask({ workspaceId: 'workspace-1', goal: 'second', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 20 });
  const [running] = await database.listAttempts(second.taskId);
  assert.equal(running?.state.turn, 'running');
  assert.notEqual(running.sessionId, first.session.sessionId);

  const input = await ask(harness, first.task.taskId, first.session.sessionId);
  await service.runUntilIdle({ maxOperations: 20 });

  assert.equal(sessionInputSubmissions(endpoint), 0);
  assert.equal((await database.readSessionInput(input.inputId))?.state, 'queued');
  assert.equal(await database.readActiveTurn(first.session.sessionId), null);
});

test('an Ask waits while worker turns fill the native-turn cap, whatever their pool', async (t) => {
  const harness = await createHarness(t, 'ask-waits-for-cap', 2);
  const { database, endpoint, service } = harness;
  const first = await completedTaskSession(harness);

  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;
  const second = await service.createTask({ workspaceId: 'workspace-1', goal: 'second', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 20 });
  assert.equal((await database.listAttempts(second.taskId))[0]?.state.turn, 'running');

  (endpoint as { capacityPoolId: string }).capacityPoolId = 'another-capacity';
  const input = await ask(harness, first.task.taskId, first.session.sessionId);
  await service.runUntilIdle({ maxOperations: 20 });

  assert.equal(sessionInputSubmissions(endpoint), 0);
  assert.equal((await database.readSessionInput(input.inputId))?.state, 'queued');
});

test('a started Ask holds a worker slot in its pool until its reply is collected', async (t) => {
  const harness = await createHarness(t, 'ask-holds-lease', 4);
  const { clock, database, endpoint, service } = harness;
  const first = await completedTaskSession(harness);

  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;
  const input = await ask(harness, first.task.taskId, first.session.sessionId);
  await service.runUntilIdle({ maxOperations: 20 });
  const started = await database.readSessionInput(input.inputId);
  assert.equal(started?.state, 'acknowledged');
  assert.equal(started.capacityPoolId, endpoint.capacityPoolId);
  assert.deepEqual(await database.turnLeaseUsage(), { all: 1, worker: 1 });

  const submissions = endpoint.submissions;
  const second = await service.createTask({ workspaceId: 'workspace-1', goal: 'second', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 20 });
  assert.equal(endpoint.submissions, submissions, 'the worker turn waits for the Ask holding its pool');
  assert.equal((await database.listAttempts(second.taskId)).length, 0);

  endpoint.submitAsRunning = false;
  endpoint.observeAsRunning = false;
  for (let round = 0; round < 10; round++) {
    clock.advanceTo(clock.after(60_000));
    await service.runUntilIdle();
  }
  assert.equal((await database.readSessionInput(input.inputId))?.state, 'answered');
  assert.equal((await database.readTask(second.taskId))?.state, 'completed', 'the worker turn starts once the Ask releases');
  assert.deepEqual(await database.turnLeaseUsage(), { all: 0, worker: 0 });
});

test('an Ask whose session closed before its turn was prepared is cancelled and fails no operation', async (t) => {
  const harness = await createHarness(t, 'ask-closed-session', 4);
  const { database, endpoint, service } = harness;
  const failures: string[] = [];
  service.subscribe((event) => { if (event.type === 'operation_failed') failures.push(event.detail ?? ''); });
  const first = await completedTaskSession(harness);
  const input = await ask(harness, first.task.taskId, first.session.sessionId);
  await service.closeSession(first.session.sessionId, (await database.readSession(first.session.sessionId))!.updatedAt);
  await service.runUntilIdle({ maxOperations: 20 });

  const cancelled = await database.readSessionInput(input.inputId);
  assert.deepEqual([cancelled?.state, cancelled?.detail], ['cancelled', 'session is closed, not ready for a turn']);
  assert.equal(await database.readTurn(input.inputId), null, 'no turn takes a lease in a closed session');
  assert.equal(sessionInputSubmissions(endpoint), 0);
  assert.deepEqual(failures, []);
});

test('an Ask turn a newer instruction failed is never sent, though its send was already taken up', async (t) => {
  const harness = await createHarness(t, 'ask-superseded-leased-send', 4);
  const { clock, database, service } = harness;
  const first = await completedTaskSession(harness);
  const input = await ask(harness, first.task.taskId, first.session.sessionId);
  const askItem = await database.claimNextQueue('test', clock.now(), clock.after(30_000));
  assert.equal(askItem?.kind, 'ask');
  assert.equal((await prepareSessionInputTurn(database, input.inputId, askItem!.queueItemId, clock.now())).status,
    'prepared');
  const sendItem = await database.claimNextQueue('test', clock.now(), clock.after(30_000));
  assert.equal(sendItem?.kind, 'send');
  // The instruction lands while the turn's send is past its own check and before it begins.
  await service.addInstruction(first.task.taskId, 'Do something else.', first.task.instructionRevision);

  const begun = await database.beginAttemptSend(input.inputId, sendItem!.queueItemId, clock.now());
  assert.equal(begun.status, 'rejected');
  assert.equal((await database.readTurn(input.inputId))?.sendStartedAt, undefined);
});

test('an Ask row records only that its turn started; the turn names its capacity pool', async (t) => {
  const harness = await createHarness(t, 'ask-pool-record', 4);
  const { database, endpoint, service } = harness;
  const first = await completedTaskSession(harness);
  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;
  const input = await ask(harness, first.task.taskId, first.session.sessionId);
  await service.runUntilIdle({ maxOperations: 20 });
  const turn = (await database.readTurn(input.inputId))!;
  const { capacityPoolId: _pool, ...withoutPool } = turn;

  assert.throws(() => validateRecordForWrite('attempts', withoutPool), /capacityPoolId/);
  assert.throws(() => validateRecordForWrite('attempts', { ...turn, target: first.session.requested }),
    /target is not recognized/, 'its session holds its target');
  assert.doesNotThrow(() => validateRecordForWrite('session_inputs', { ...input, state: 'started' }));
  for (const state of ['acknowledged', 'answered', 'unknown', 'failed'] as const) {
    assert.throws(() => validateRecordForWrite('session_inputs', { ...input, state }),
      /session input\.state must be one of: queued, started, superseded, cancelled/);
  }
  for (const field of ['capacityPoolId', 'nativeTurnId', 'answer'] as const) {
    assert.throws(() => validateRecordForWrite('session_inputs', { ...input, state: 'started', [field]: 'x' }), /session input/);
  }
  // The request is its turn's alone, composed from the row's own words when the turn was prepared.
  assert.equal('request' in input, false);
  assert.throws(() => validateRecordForWrite('session_inputs', { ...input, request: turn.request }),
    /session input\.request is not recognized/);
  assert.equal(turn.request.objective, input.content);
  assert.throws(
    () => validateRecordForWrite('session_inputs', { ...input, state: 'started', sendStartedAt: turn.sendStartedAt }),
    /session input\.sendStartedAt is not recognized/,
  );
});

test('a session input is recorded only with the queue item of its own task, kind and input', async (t) => {
  const harness = await createHarness(t, 'input-queue-item', 4);
  const { clock, database } = harness;
  const { task, session } = await completedTaskSession(harness);
  const at = clock.now();
  const input = {
    inputId: 'input', taskId: task.taskId, sessionId: session.sessionId, mode: 'ask' as const,
    expectedSessionRevision: session.controlRevision, expectedControllerInstanceId: session.controllerInstanceId,
    state: 'queued' as const, content: 'What did you find?', createdAt: at, updatedAt: at,
  };
  const item = {
    queueItemId: 'ask', taskId: task.taskId, kind: 'ask' as const, urgency: 90, availableAt: at, leaseOwner: null,
    leaseExpiresAt: null, state: 'ready' as const, payload: { inputId: 'input' }, createdAt: at, updatedAt: at,
  };

  for (const mismatched of [
    { ...item, taskId: 'another-task' }, { ...item, kind: 'send' as const }, { ...item, payload: { inputId: 'x' } },
  ]) {
    await assert.rejects(() => database.enqueueSessionInput(input, mismatched), /one exact input and matching queue/);
  }
  assert.equal(await database.readSessionInput('input'), null);
  await database.enqueueSessionInput(input, item);
  assert.equal((await database.readSessionInput('input'))?.state, 'queued');
});

test('an Ask is a native turn the queued lifecycle sends, observes and collects', async (t) => {
  const harness = await createHarness(t, 'ask-queued-turn', 4);
  const { database, endpoint, service } = harness;
  const first = await completedTaskSession(harness);
  endpoint.submitAsRunning = true;
  endpoint.operationLog = [];
  const input = await ask(harness, first.task.taskId, first.session.sessionId);
  await service.runUntilIdle({ maxOperations: 20 });

  const turn = await database.readTurn(input.inputId);
  assert.equal(turn?.request.requestKind, 'session_input');
  assert.equal(turn.capacityPoolId, endpoint.capacityPoolId);
  assert.equal(turn.state.turn, 'completed');
  assert.deepEqual(endpoint.operationLog, ['submit', 'observe', 'collect']);
  const answered = await database.readSessionInput(input.inputId);
  assert.equal(answered?.state, 'answered');
  assert.equal(answered.answer, 'Answer: What did you find?');
  assert.equal(answered.capacityPoolId, endpoint.capacityPoolId);
  assert.equal(await database.readActiveTurn(first.session.sessionId), null);
});

test('a claimable Ask send keeps the drain awake', async (t) => {
  const harness = await createHarness(t, 'ask-send-wake', 4);
  const { database, service } = harness;
  const first = await completedTaskSession(harness);
  const input = await ask(harness, first.task.taskId, first.session.sessionId);

  // The drain stops after preparing the Ask's turn, leaving only its send, which the task's end does not hold back.
  const stopped = await service.runUntilIdle({ maxOperations: 1 });
  assert.equal(stopped.pending, 1);
  assert.equal((await database.readTurn(input.inputId))?.state.delivery, 'prepared');
  assert.notEqual(stopped.nextWakeAt, null, 'the send it can claim gives the drain a time to wake');

  await service.runUntilIdle();
  assert.equal((await database.readSessionInput(input.inputId))?.state, 'answered');
});

test('a queued Ask is prepared as soon as the session\'s turn ends', async (t) => {
  const clock = new ManualClock();
  const harness = await createHarness(t, 'ask-turn-ends', 4, clock);
  const { database, endpoint, service } = harness;
  const created = await service.createTask({ workspaceId: 'workspace-1', goal: 'first', agentFolder: '.' });
  for (let round = 0, drained = await service.runUntilIdle(); round < 100 && drained.nextWakeAt; round++) {
    clock.advanceTo(drained.nextWakeAt);
    drained = await service.runUntilIdle();
  }
  const [session] = await database.listSessions('workspace-1');
  assert.equal((await database.readTask(created.taskId))?.state, 'completed');
  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;
  const running = await ask(harness, created.taskId, session!.sessionId);
  await service.runUntilIdle();
  const queued = await ask(harness, created.taskId, session!.sessionId);

  // The session's turn runs for five minutes while the queued Ask waits for it.
  let drained = await service.runUntilIdle();
  const started = Date.parse(clock.now());
  while (Date.parse(drained.nextWakeAt!) - started < 5 * 60_000) {
    clock.advanceTo(drained.nextWakeAt!);
    drained = await service.runUntilIdle();
  }
  assert.equal(await database.readTurn(queued.inputId), null);
  endpoint.observeAsRunning = false;
  for (let round = 0; round < 100 && (await database.readTurn(running.inputId))?.state.turn !== 'completed'; round++) {
    clock.advanceTo(drained.nextWakeAt!);
    drained = await service.runUntilIdle();
  }

  const ended = (await database.readTurn(running.inputId))!.updatedAt;
  assert.equal((await database.readTurn(queued.inputId))?.preparedAt, ended, 'prepared in the drain the turn ended in');
  assert.equal((await database.readSessionInput(queued.inputId))?.state, 'answered');
});

test('an open waiting on its session\'s turn continues the session as soon as that turn ends', async (t) => {
  const clock = new ManualClock();
  const harness = await createHarness(t, 'open-turn-ends', 4, clock);
  const { database, endpoint, service } = harness;
  const created = await service.createTask({ workspaceId: 'workspace-1', goal: 'first', agentFolder: '.' });
  for (let round = 0, drained = await service.runUntilIdle(); round < 100 && drained.nextWakeAt; round++) {
    clock.advanceTo(drained.nextWakeAt);
    drained = await service.runUntilIdle();
  }
  const [session] = await database.listSessions('workspace-1');
  harness.routeNext = (input) => sendDecision({
    kind: 'continue_session', sessionId: session!.sessionId, instruction: 'Go on', artifactIds: [],
  }, input);
  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;
  // The new instruction is routed to a continuation, whose open then finds the session taken by an Ask.
  await service.addInstruction(created.taskId, 'Go on', 1);
  await service.runUntilIdle({ maxOperations: 2 });
  const continuation = (await database.listAssignments(created.taskId)).find(({ objective }) => objective === 'Go on');
  assert.equal(continuation?.state, 'queued');
  const running = await ask(harness, created.taskId, session!.sessionId);
  let drained = await service.runUntilIdle();
  assert.equal((await database.readActiveTurn(session!.sessionId))?.attemptId, running.inputId);
  const started = Date.parse(clock.now());
  while (Date.parse(drained.nextWakeAt!) - started < 5 * 60_000) {
    clock.advanceTo(drained.nextWakeAt!);
    drained = await service.runUntilIdle();
  }
  assert.equal((await database.listAttempts(created.taskId)).length, 1, 'the continuation waits for the Ask');
  endpoint.observeAsRunning = false;
  for (let round = 0; round < 100 && (await database.readTurn(running.inputId))?.state.turn !== 'completed'; round++) {
    clock.advanceTo(drained.nextWakeAt!);
    drained = await service.runUntilIdle();
  }

  const ended = (await database.readTurn(running.inputId))!.updatedAt;
  const continued = (await database.listAttempts(created.taskId))
    .find(({ request }) => request.assignmentId === continuation!.assignmentId);
  assert.equal(continued?.preparedAt, ended, 'the continuation is prepared in the drain the Ask ended in');
});

/** An Ask prepared as its turn, its send queued but not yet run. */
async function preparedAsk(harness: Awaited<ReturnType<typeof createHarness>>) {
  const { clock, database } = harness;
  const first = await completedTaskSession(harness);
  const input = await ask(harness, first.task.taskId, first.session.sessionId);
  const item = await database.claimNextQueue('prepare-ask', clock.now(), clock.after(30_000));
  assert.equal(item?.kind, 'ask');
  assert.deepEqual(await prepareSessionInputTurn(database, input.inputId, item.queueItemId, clock.now()), { status: 'prepared' });
  assert.equal((await database.readSessionInput(input.inputId))?.state, 'started');
  return { ...first, input };
}

test('a newer instruction cancels a prepared Ask before its send and frees its session', async (t) => {
  const harness = await createHarness(t, 'ask-superseded', 4);
  const { database, endpoint, service } = harness;
  const { task, session, input } = await preparedAsk(harness);
  const submissions = endpoint.submissions;

  await service.addInstruction(task.taskId, 'Do something else', task.instructionRevision);

  const superseded = await database.readSessionInput(input.inputId);
  assert.equal(superseded?.state, 'cancelled');
  assert.match(superseded.detail ?? '', /superseded by a newer instruction/);
  assert.equal(await database.readActiveTurn(session.sessionId), null);
  await service.runUntilIdle({ maxOperations: 20 });
  assert.equal(endpoint.submissions, submissions, 'the superseded Ask is never sent');
});

test('an Ask queued behind a busy session that a newer instruction superseded never takes a turn', async (t) => {
  const harness = await createHarness(t, 'ask-superseded-queued', 4);
  const { database, endpoint, service } = harness;
  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;
  const created = await service.createTask({ workspaceId: 'workspace-1', goal: 'first', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 20 });
  const [running] = await database.listAttempts(created.taskId);
  assert.equal(running?.state.turn, 'running');
  const input = await ask(harness, created.taskId, running.sessionId);
  await service.runUntilIdle({ maxOperations: 5 });
  assert.equal((await database.readSessionInput(input.inputId))?.state, 'queued', 'it waits behind the turn');

  const task = (await database.readTask(created.taskId))!;
  await service.addInstruction(task.taskId, 'Do something else.', task.instructionRevision);
  endpoint.observeAsRunning = false;
  await service.runUntilIdle({ maxOperations: 40 });

  assert.equal(await database.readActiveTurn(running.sessionId), null, 'the session is free again');
  assert.equal((await database.readSessionInput(input.inputId))?.state, 'superseded');
  assert.equal(await database.readTurn(input.inputId), null, 'no turn was prepared for it');
  assert.equal(sessionInputSubmissions(endpoint), 0);
});

/** Rewrites the one stored session by the SQL `assignments`, as no coordinator path changes it. */
function rewriteSession(databasePath: string, assignments: string): void {
  const raw = new DatabaseSync(databasePath);
  raw.exec(`UPDATE native_sessions SET ${assignments}`);
  raw.close();
}

test('an Ask refused at delivery names the check that refused it, and never reaches the product', async (t) => {
  type Harness = Awaited<ReturnType<typeof createHarness>>;
  const changes: Record<string, (harness: Harness, taskId: string) => Promise<void>> = {
    'its task is stopped': async ({ database }, taskId) => {
      const current = (await database.readTask(taskId))!;
      await writeTask(database, {
        ...current, state: 'stopped', stoppedAt: current.updatedAt, queuedStepsCancelled: 0,
      });
    },
    'its session is under another controller than the one the input was given to': async ({ clock, database }) => {
      const [session] = await database.listSessions('workspace-1');
      await database.recordSessionController(session!.sessionId, session!.updatedAt, 'another-launch', clock.now());
    },
    'its session now serves another task': async ({ clock, database }, taskId) => {
      const [session] = await database.listSessions('workspace-1');
      const task = (await database.readTask(taskId))!;
      const at = clock.now();
      await database.createTask({ ...task, taskId: 'other-task', createdAt: at, updatedAt: at }, {
        instructionId: 'other-instruction', taskId: 'other-task', revision: 1, text: 'other', createdAt: at,
      }, {
        eventId: 'other-event', taskId: 'other-task', source: 'user', correlationId: 'other-event',
        type: 'instruction', payload: {}, receivedAt: at,
      }, {
        queueItemId: 'other-route', taskId: 'other-task', kind: 'route', urgency: 1, availableAt: at,
        leaseOwner: null, leaseExpiresAt: null, state: 'done', payload: {}, createdAt: at, updatedAt: at,
      });
      await database.putAssignment({
        ...assignmentAuthority('other'), assignmentId: 'other-assignment', taskId: 'other-task',
        sessionId: session!.sessionId, objective: 'other', instructionRevision: 1, deliveryFingerprint: 'other',
        state: 'queued', createdAt: '2999-01-01T00:00:00.000Z', updatedAt: at,
      });
    },
    'its session is disconnected': async ({ database }) => {
      rewriteSession(database.databasePath,
        "payload_json=json_set(payload_json, '$.state', 'disconnected')");
    },
  };
  for (const [reason, change] of Object.entries(changes)) {
    await t.test(reason, async (t) => {
      const harness = await createHarness(t, 'ask-send-authority', 4);
      const { database, endpoint, service } = harness;
      const { task, session, input } = await preparedAsk(harness);
      const submissions = endpoint.submissions;
      await change(harness, task.taskId);

      await service.runUntilIdle({ maxOperations: 20 });

      assert.equal(endpoint.submissions, submissions);
      const refused = await database.readSessionInput(input.inputId);
      assert.deepEqual([refused?.state, refused?.detail], ['cancelled', reason]);
      assert.equal(await database.readActiveTurn(session.sessionId), null);
    });
  }
});

test('an Ask cancelled while its send is being prepared is refused at the send', async (t) => {
  const harness = await createHarness(t, 'ask-cancelled-before-send', 4);
  const { clock, database } = harness;
  const { session, input } = await preparedAsk(harness);
  let send = await database.claimNextQueue('send-ask', clock.now(), clock.after(30_000));
  while (send && send.kind !== 'send') {
    await database.finishQueue(send.queueItemId, 'done', clock.now());
    send = await database.claimNextQueue('send-ask', clock.now(), clock.after(30_000));
  }
  assert.ok(send);
  // The cancel lands after the turn lifecycle's own check and before the send begins.
  await database.requestSessionCancellation(session.sessionId, clock.now());

  const begun = await database.beginAttemptSend(String(send.payload.attemptId), send.queueItemId, clock.now());

  assert.equal(begun.status, 'rejected');
  assert.equal(begun.attempt.sendStartedAt, undefined);
  assert.equal((await database.readSessionInput(input.inputId))?.state, 'cancelled');
  assert.equal(await database.readActiveTurn(session.sessionId), null);
});

test('an Ask cancelled before its send records its cancellation once, in the write that ends its turn', async (t) => {
  const harness = await createHarness(t, 'ask-cancellation-record', 4);
  const { database, endpoint, service } = harness;
  const { session, input } = await preparedAsk(harness);
  const turnId = (await database.readActiveTurn(session.sessionId))!.attemptId;
  const submissions = endpoint.submissions;
  assert.equal((await service.requestSessionCancellation(session.sessionId, turnId)).status, 'queued');
  const { requestedAt } = (await database.readTurn(turnId))!.cancellation!;
  const written = cancellationWrites(database, turnId);

  await service.runUntilIdle({ maxOperations: 20 });

  const turn = await database.readTurn(turnId);
  assert.deepEqual(written, [turn?.cancellation], 'one write records the cancellation');
  assert.deepEqual(turn?.cancellation, {
    requestedAt, resultAt: turn?.updatedAt, status: 'acknowledged', detail: 'cancelled before native send',
  });
  assert.deepEqual(turn?.state, { delivery: 'failed', turn: 'failed', artifact: 'not_expected' });
  assert.equal((await database.readSessionInput(input.inputId))?.state, 'cancelled');
  assert.equal(endpoint.submissions, submissions, 'and it is never sent');
});

// Every finish is accepted: an Ask's attributed reply is its answer whatever it holds, a blank one included. A reply
// the surface did not attribute was not read, and the Ask ends as any unreadable reply does, its owner told why.
test('an Ask\'s blank reply is its answer, one not attributed fails as unread, and a queued input may complete '
  + 'without one', async (t) => {
  const harness = await createHarness(t, 'ask-empty-reply', 4);
  const { database, endpoint, service } = harness;
  const first = await completedTaskSession(harness);
  endpoint.sessionInputReply = '';
  const question = await ask(harness, first.task.taskId, first.session.sessionId);
  await service.runUntilIdle({ maxOperations: 20 });
  const answered = await database.readSessionInput(question.inputId);
  assert.equal(answered?.state, 'answered');
  assert.equal(answered.answer, '');

  // A reply is stored as the provider returned it, a NUL included.
  endpoint.sessionInputReply = 'before\0after';
  const nul = await ask(harness, first.task.taskId, first.session.sessionId);
  await service.runUntilIdle({ maxOperations: 20 });
  const kept = await database.readSessionInput(nul.inputId);
  assert.equal(kept?.state, 'answered', kept?.detail);
  assert.equal(kept.answer, 'before\0after');

  const collect = endpoint.collect.bind(endpoint);
  endpoint.collect = async (locator, turn) => turn.request.requestKind === 'session_input'
    ? { provenance: 'unknown', reply: 'an answer' } : collect(locator, turn);
  const unread = await ask(harness, first.task.taskId, first.session.sessionId);
  await service.runUntilIdle({ maxOperations: 20 });
  const failed = await database.readSessionInput(unread.inputId);
  assert.equal(failed?.state, 'failed');
  assert.match(failed.detail ?? '',
    /^the provider took the turn, but its reply could not be read after \d+ reads? \(last page: native reply is/);
  assert.equal(failed.answer, undefined);

  const session = (await database.readSession(first.session.sessionId))!;
  await service.sendSessionInput({
    taskId: first.task.taskId, sessionId: session.sessionId, content: 'Carry on.', mode: 'queue',
    expectedSessionRevision: session.controlRevision,
  });
  await service.runUntilIdle({ maxOperations: 20 });
  const queued = (await database.listSessionInputs(first.task.taskId)).at(-1);
  assert.equal(queued?.mode, 'queue');
  assert.equal(queued.state, 'answered');
  assert.equal(queued.answer, undefined);
  assert.equal(await database.readActiveTurn(session.sessionId), null);
});

// A planner's or worker's turn that a fault of the harness kept from the product pauses its task; an Ask's is its owner's
// to read: it fails with the fault as its reason, nothing takes its request, and its task does not pause.
test('an Ask whose submit proved it never reached the product fails with the reason, and pauses nothing', async (t) => {
  const harness = await createHarness(t, 'ask-not-sent', 4);
  const { database, endpoint, service } = harness;
  const first = await completedTaskSession(harness);
  const notSent = 'submit unknown: the turn was not sent: composer does not hold the turn text';
  const submit = endpoint.submit.bind(endpoint);
  endpoint.submit = async (locator, turn) => {
    if (turn.request.requestKind === 'session_input') throw new NativeTurnNotSentError(notSent);
    return submit(locator, turn);
  };
  const question = await ask(harness, first.task.taskId, first.session.sessionId);
  await service.runUntilIdle({ maxOperations: 20 });

  const failed = await database.readSessionInput(question.inputId);
  assert.equal(failed?.state, 'failed');
  assert.equal(failed.detail, notSent);
  assert.equal((await database.listTurnsBySession(first.session.sessionId))
    .filter(({ request }) => request.requestKind === 'session_input').length, 1, 'nothing takes its request');
  assert.equal(await database.readActiveTurn(first.session.sessionId), null);
  assert.deepEqual((await database.listEvents(first.task.taskId)).filter(({ type }) => type === 'operation_failed'), []);
});

// The page may prove an Ask unsent only when it is read: it never showed the turn by its deadline. That reading ends
// the Ask as its submit's would, failed with the reason for its owner, and is not tried again.
test('an Ask whose observe proved it never reached the product fails with the reason, and pauses nothing', async (t) => {
  const harness = await createHarness(t, 'ask-observed-not-sent', 4);
  const { database, endpoint, service } = harness;
  const first = await completedTaskSession(harness);
  const notSent = 'observe failed: the turn was not sent: the page never showed the turn by its deadline';
  endpoint.submitAsRunning = true;
  let reads = 0;
  endpoint.observe = async () => {
    reads++;
    throw new NativeTurnNotSentError(notSent);
  };
  const question = await ask(harness, first.task.taskId, first.session.sessionId);
  await service.runUntilIdle({ maxOperations: 20 });

  assert.equal(reads, 1, 'the reading is not tried again');
  const failed = await database.readSessionInput(question.inputId);
  assert.equal(failed?.state, 'failed');
  assert.equal(failed.detail, notSent);
  assert.equal(sessionInputSubmissions(endpoint), 1, 'nothing takes its request');
  assert.equal(await database.readActiveTurn(first.session.sessionId), null);
  assert.deepEqual((await database.listEvents(first.task.taskId)).filter(({ type }) => type === 'operation_failed'), []);
});

// While its task is still active a worker turn proved unsent is tried again; an Ask's kind never is.
test('an Ask in an active task whose observe proved it never reached the product fails, and is not tried again',
  async (t) => {
    const harness = await createHarness(t, 'ask-active-not-sent', 4);
    const { database, endpoint, service } = harness;
    const created = await service.createTask({ workspaceId: 'workspace-1', goal: 'first', agentFolder: '.' });
    // Run until the worker's turn is collected and its session idle, before its task routes again.
    let session: Awaited<ReturnType<typeof database.listSessions>>[number] | undefined;
    for (let step = 0; step < 50; step++) {
      await service.runUntilIdle({ maxOperations: 1 });
      [session] = await database.listSessions('workspace-1');
      const [turn] = session ? await database.listTurnsBySession(session.sessionId) : [];
      if (turn?.state.turn === 'completed' && await database.readActiveTurn(session!.sessionId) === null) break;
    }
    assert.equal((await database.readTask(created.taskId))?.state, 'active');
    const notSent = 'observe failed: the turn was not sent: the page never showed the turn by its deadline';
    // The task plans a second step, so it is still active when the Ask is read.
    harness.routeNext = (input) => sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Second step', artifactIds: [],
    }, input);
    endpoint.submitAsRunning = true;
    const observe = endpoint.observe.bind(endpoint);
    endpoint.observe = async (locator, turn) => {
      if ((await database.readTurn(turn.attemptId))?.request.requestKind === 'session_input') {
        throw new NativeTurnNotSentError(notSent);
      }
      return observe(locator, turn);
    };
    const question = await ask(harness, created.taskId, session!.sessionId);
    for (let step = 0; step < 20; step++) {
      await service.runUntilIdle({ maxOperations: 1 });
      const input = await database.readSessionInput(question.inputId);
      if (input?.state === 'failed' || input?.state === 'answered') break;
      assert.equal((await database.readTask(created.taskId))?.state, 'active', 'the Ask ends while its task is active');
    }

    const failed = await database.readSessionInput(question.inputId);
    assert.equal(failed?.state, 'failed');
    assert.equal(failed.detail, notSent);
    assert.equal((await database.listTurnsBySession(session!.sessionId))
      .filter(({ request }) => request.requestKind === 'session_input').length, 1, 'nothing takes its request');
  });

test('an Ask that is answered or fails tells the app its task changed', async (t) => {
  // Without the announcement, an answered Ask leaves its session shown as running until the view is opened again.
  const harness = await createHarness(t, 'ask-settles-visibly', 4);
  const { database, endpoint, service } = harness;
  const first = await completedTaskSession(harness);
  // What the latest Ask's records held when each announcement of the task was made: the last one must see the end.
  let latest = '';
  const announced: unknown[] = [];
  service.subscribe(({ type, taskId }) => {
    if (type !== 'task_changed' || taskId !== first.task.taskId) return;
    announced.push(database['database'].prepare(`
      SELECT input.state AS input, turn.turn_state AS turn FROM session_inputs input
      LEFT JOIN attempts turn ON turn.attempt_id=input.input_id WHERE input.input_id=?
    `).get(latest));
  });
  const announcedEnd = (expected: { input: string; turn: string | null }, message?: string) => {
    assert.deepEqual({ ...announced.at(-1) as object }, expected, message);
    announced.length = 0;
  };

  const answered = await ask(harness, first.task.taskId, first.session.sessionId);
  latest = answered.inputId;
  await service.runUntilIdle({ maxOperations: 20 });
  assert.equal((await database.readSessionInput(answered.inputId))?.state, 'answered');
  announcedEnd({ input: 'started', turn: 'completed' });

  const collect = endpoint.collect.bind(endpoint);
  endpoint.collect = async (locator, turn) => turn.request.requestKind === 'session_input'
    ? { provenance: 'unknown', reply: 'an answer' } : collect(locator, turn);
  const failed = await ask(harness, first.task.taskId, first.session.sessionId);
  latest = failed.inputId;
  await service.runUntilIdle({ maxOperations: 20 });
  assert.equal((await database.readSessionInput(failed.inputId))?.state, 'failed');
  announcedEnd({ input: 'started', turn: 'failed' });

  const cancelled = await ask(harness, first.task.taskId, first.session.sessionId);
  latest = cancelled.inputId;
  const spent = (await database.readTask(first.task.taskId))!;
  await writeTask(database, { ...spent, remainingTurnBudget: 0, updatedAt: harness.clock.now() });
  await service.runUntilIdle({ maxOperations: 20 });
  const refused = await database.readSessionInput(cancelled.inputId);
  assert.equal(refused?.state, 'cancelled');
  assert.equal(refused?.detail, 'task turn budget is exhausted');
  announcedEnd({ input: 'cancelled', turn: null }, 'an Ask refused before its send ends visibly');
});

test('an Ask on a session from before a relaunch is sent once the relaunched app reattaches it', async (t) => {
  // The relaunched app reattaches the session to deliver the Ask; the Ask is not refused for the session no longer
  // being under the controller of the launch that admitted it.
  const harness = await createHarness(t, 'ask-after-relaunch', 4);
  const { clock, database, endpoint } = harness;
  const first = await completedTaskSession(harness);
  let next = 0;
  const relaunched = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async () => finishDecision() },
    clock,
    ids: { next: (prefix: string) => `relaunched-${prefix}-${++next}` },
    instanceId: 'relaunched',
  });
  await relaunched.start();
  const attachesBefore = endpoint.attachCalls;
  const input = await ask({ ...harness, service: relaunched }, first.task.taskId, first.session.sessionId);

  await relaunched.runUntilIdle({ maxOperations: 20 });

  assert.equal(endpoint.attachCalls, attachesBefore + 1, 'the exact session is reattached before the Ask is sent');
  assert.equal((await database.readSession(first.session.sessionId))?.controllerInstanceId, 'relaunched');
  const answered = await database.readSessionInput(input.inputId);
  assert.equal(answered?.state, 'answered', answered?.detail);
  assert.equal(sessionInputSubmissions(endpoint), 1);
});

test('resuming a task brings its running Ask forward as recovery work instead of routing beside it', async (t) => {
  const harness = await createHarness(t, 'ask-resume', 4);
  const { clock, database, endpoint, service } = harness;
  const first = await completedTaskSession(harness);
  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;
  const input = await ask(harness, first.task.taskId, first.session.sessionId);
  await service.runUntilIdle({ maxOperations: 20 });
  assert.equal((await database.readSessionInput(input.inputId))?.state, 'acknowledged');
  const task = (await database.readTask(first.task.taskId))!;
  await writeTask(database, { ...task, state: 'paused', pauseReason: 'you paused it', updatedAt: clock.now() });

  await service.resumeTask(first.task.taskId);

  const next = await database.claimNextQueue('after-resume', clock.now(), clock.after(30_000));
  assert.notEqual(next?.kind, 'route', 'a resumed task does not route while its Ask still holds the session');
  assert.equal(next?.payload.attemptId, input.inputId, 'the Ask\'s own turn is watched first');
});

test('an Ask whose page is gone is never failed as lost: its chat stays open, and its owner is told', async (t) => {
  const harness = await createHarness(t, 'ask-lost-page', 4);
  const { clock, database, endpoint, service } = harness;
  const first = await completedTaskSession(harness);
  endpoint.submitAsRunning = true;
  endpoint.observe = async () => { throw new NativeSessionLostError('session tab is gone'); };
  const input = await ask(harness, first.task.taskId, first.session.sessionId);
  for (let round = 0; round < 3; round++) {
    await service.runUntilIdle();
    clock.advanceTo(clock.after(60_000));
  }

  const turn = await database.readTurn(input.inputId);
  assert.doesNotMatch(turn?.ambiguityReason ?? '', /native turn lost/, 'it may have had side effects: never ended as lost');
  assert.notEqual((await database.readSession(first.session.sessionId))?.state, 'closed', 'its chat stays open');
  const answered = await database.readSessionInput(input.inputId);
  assert.equal(answered?.state, 'failed', 'past the retries it ends');
  assert.match(answered?.detail ?? '', /^the provider took the turn, but its reply could not be read after \d+ reads/);
  assert.equal(sessionInputSubmissions(endpoint), 1, 'never resent');
});

test('an Ask unreadable past its retries ends, its owner told; one past the turn limit is read on slowly', async (t) => {
  for (const held of ['unknown', 'overdue'] as const) {
    const harness = await createHarness(t, `ask-held-${held}`, 4);
    const { clock, database, endpoint, service } = harness;
    const first = await completedTaskSession(harness);
    endpoint.submitAsRunning = true;
    const observe = endpoint.observe.bind(endpoint);
    let reads = 0;
    endpoint.observe = async (locator, turnId) => {
      reads++;
      const snapshot = await observe(locator, turnId);
      return { ...snapshot, state: { ...snapshot.state, turn: held === 'unknown' ? 'unknown' : 'running' } };
    };
    const input = await ask(harness, first.task.taskId, first.session.sessionId);
    await service.runUntilIdle({ maxOperations: 20 });
    if (held === 'unknown') {
      const answered = await database.readSessionInput(input.inputId);
      assert.equal(answered?.state, 'failed', 'an Ask whose reply stays unreadable ends');
      assert.match(answered?.detail ?? '', /^the provider took the turn, but its reply could not be read after 2 reads/);
      assert.doesNotMatch((await database.readTurn(input.inputId))?.ambiguityReason ?? '', /native turn lost/);
      assert.notEqual((await database.readSession(first.session.sessionId))?.state, 'closed', 'its chat stays open');
      assert.equal((await database.readTask(first.task.taskId))?.state, 'completed', 'its task never pauses');
      assert.equal(sessionInputSubmissions(endpoint), 1, 'never resent');
      continue;
    }
    clock.advanceTo(clock.after(121 * 60_000));
    await service.runUntilIdle({ maxOperations: 20 });

    const turn = await database.readTurn(input.inputId);
    assert.notEqual(turn?.state.turn, 'failed', `${held}: the Ask stays open`);
    assert.equal((await database.readActiveTurn(first.session.sessionId))?.attemptId, input.inputId,
      `${held}: its chat stays open on it`);
    const before = reads;
    clock.advanceTo(clock.after(61_000));
    await service.runUntilIdle({ maxOperations: 20 });
    assert.ok(reads > before, `${held}: it is still read`);
    assert.equal(sessionInputSubmissions(endpoint), 1, `${held}: never resent`);
  }
});

// An Ask's session is resolved before its turn is prepared. A page busy there pressed nothing: the Ask waits by the one
// busy rule and is answered once the page is free. Any other failure of that resolution ends the Ask, its owner told
// why; neither pauses its task.
test('an Ask whose session resolves busy waits; one whose session cannot be resolved ends, its owner told', async (t) => {
  for (const failing of ['busy', 'unreachable'] as const) {
    const harness = await createHarness(t, `ask-adapter-${failing}`, 4);
    const { clock, database, endpoint, service } = harness;
    const first = await completedTaskSession(harness);
    const adapterFor = NativeSessionRuntime.prototype.adapterFor;
    let refusals = failing === 'busy' ? 2 : Infinity;
    NativeSessionRuntime.prototype.adapterFor = function (...args: Parameters<typeof adapterFor>) {
      if (refusals-- > 0) {
        return Promise.reject(failing === 'busy'
          ? new NativeSessionBusyError('the native session is busy: another operation\'s page is shown')
          : new Error('native host unreachable: the browser extension is reloading'));
      }
      return adapterFor.apply(this, args);
    };
    t.after(() => { NativeSessionRuntime.prototype.adapterFor = adapterFor; });
    const input = await ask(harness, first.task.taskId, first.session.sessionId);
    for (let round = 0; round < 6; round++) {
      await service.runUntilIdle({ maxOperations: 20 });
      clock.advanceTo(clock.after(10_000));
    }
    NativeSessionRuntime.prototype.adapterFor = adapterFor;

    const answered = await database.readSessionInput(input.inputId);
    if (failing === 'busy') {
      assert.equal(answered?.state, 'answered', 'the busy Ask waits, then is answered');
      assert.equal(sessionInputSubmissions(endpoint), 1);
    } else {
      assert.deepEqual([answered?.state, answered?.detail],
        ['cancelled', 'native host unreachable: the browser extension is reloading'], 'the owner is told why');
      assert.equal(sessionInputSubmissions(endpoint), 0, 'it never reaches the product');
    }
    assert.deepEqual((await database.listEvents(first.task.taskId)).filter(({ type }) => type === 'operation_failed'),
      [], `${failing}: nothing pauses`);
  }
});

// The coordinator's own storage answering while an Ask's session is resolved is no adapter's answer, so it never ends
// the Ask: a busy resource waits and the Ask is answered once it is free, and any other storage fault fails closed as a
// failed operation, the Ask left queued.
test('an Ask whose session resolution hits a storage fault pauses as a failed operation; a busy resource waits',
  async (t) => {
    for (const failing of ['storage', 'resource-busy'] as const) {
      const harness = await createHarness(t, `ask-adapter-${failing}`, 4);
      const { clock, database, endpoint, service } = harness;
      const first = await completedTaskSession(harness);
      const adapterFor = NativeSessionRuntime.prototype.adapterFor;
      let refusals = failing === 'resource-busy' ? 2 : Infinity;
      NativeSessionRuntime.prototype.adapterFor = function (...args: Parameters<typeof adapterFor>) {
        if (refusals-- > 0) {
          return Promise.reject(failing === 'resource-busy'
            ? new ResourceBusyError('the session record is being written')
            : new RevisionConflictError('session revision conflict: expected 3, current 4'));
        }
        return adapterFor.apply(this, args);
      };
      t.after(() => { NativeSessionRuntime.prototype.adapterFor = adapterFor; });
      const input = await ask(harness, first.task.taskId, first.session.sessionId);
      for (let round = 0; round < 6; round++) {
        await service.runUntilIdle({ maxOperations: 20 });
        clock.advanceTo(clock.after(10_000));
      }
      NativeSessionRuntime.prototype.adapterFor = adapterFor;

      const answered = await database.readSessionInput(input.inputId);
      const failed = (await database.listEvents(first.task.taskId))
        .filter(({ type }) => type === 'operation_failed')
        .map(({ payload }) => (payload as { detail?: string }).detail);
      if (failing === 'resource-busy') {
        assert.equal(answered?.state, 'answered', 'the Ask waits on the busy resource, then is answered');
        assert.equal(sessionInputSubmissions(endpoint), 1);
        assert.deepEqual(failed, [], 'a busy resource fails no operation');
      } else {
        assert.equal(answered?.state, 'queued', 'the Ask is not cancelled on the coordinator\'s own fault');
        assert.equal(sessionInputSubmissions(endpoint), 0);
        assert.deepEqual(failed, ['session revision conflict: expected 3, current 4'], 'it fails closed');
      }
    }
  });
