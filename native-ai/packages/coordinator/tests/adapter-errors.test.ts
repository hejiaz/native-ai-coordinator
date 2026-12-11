import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';

import { AdapterOperationError, NativeSessionBusyError, NativeTurnNotSentError } from '@native-ai/endpoint';
import type { PlannerDecision, RouterInput } from '@native-ai/routing';

import { CoordinatorService, RevisionConflictError } from '../src/index.ts';
import { NativeSessionRuntime } from '../src/runtime/native-session-runtime.ts';
import { FakeClock, FakeEndpoint, SequentialIds, TARGET, finishDecision, policy, sendDecision, targets } from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

// Every error an adapter answers ends the item it came from by one rule: a turn that may have been sent is read on or
// ends by its kind, one that was not is tried again or ends unsent, and its step is blocked and routed. Only the
// coordinator's own storage faults, and a planner that cannot be reached, pause a task.

/** The planner: one step until a step has ended, then finish; `decide` replaces it where given. */
function oneStep(input: RouterInput): PlannerDecision {
  return input.outcomeContext.length > 0 ? finishDecision() : sendDecision({
    kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Write the one-page report.', artifactIds: [],
  }, input);
}

async function service(
  t: TestContext, name: string,
  decide: (input: RouterInput) => Promise<PlannerDecision> | PlannerDecision = oneStep, turnMinutes?: number,
) {
  const root = await mkdtemp(join(tmpdir(), `native-ai-adapter-errors-${name}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const saved = policy();
  if (turnMinutes !== undefined) saved.autonomy.max_native_turn_minutes = turnMinutes;
  await database.savePolicy(saved, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const clock = new FakeClock();
  const asked: RouterInput[] = [];
  const coordinator = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => {
      asked.push(structuredClone(input));
      return decide(input);
    } },
    clock, ids: new SequentialIds(), instanceId: `adapter-errors-${name}`,
  });
  await coordinator.start();
  await coordinator.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Fixture',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  /** Runs until idle, moving the clock to each wake, for up to `rounds` wakes. */
  const drain = async (rounds = 12) => {
    for (let round = 0; round < rounds; round++) {
      await coordinator.runUntilIdle();
      const wake = await database.nextQueueWakeAt();
      if (!wake) break;
      if (Date.parse(wake) > Date.parse(clock.now())) clock.advanceTo(wake);
    }
  };
  const pauses = async (taskId: string) => (await database.listEvents(taskId)).filter(({ type }) =>
    ['operation_failed', 'reconciliation_required', 'routing_blocked'].includes(type))
    .map(({ type, payload }) => `${type}: ${(payload as { detail?: string }).detail}`);
  return { database, endpoint, clock, service: coordinator, asked, drain, pauses };
}

test('a collect that proves its turn unsent ends it unsent, and the turn is tried again, never paused', async (t) => {
  const { database, endpoint, service: coordinator, drain, pauses } = await service(t, 'collect-unsent');
  endpoint.collectFailures = [new NativeTurnNotSentError('the conversation shows neither this turn nor a reply')];
  const task = await coordinator.createTask({ workspaceId: 'workspace-1', goal: 'Write the report.', agentFolder: '.' });
  await drain();

  assert.deepEqual(await pauses(task.taskId), [], 'the task never pauses');
  const [first, second, ...others] = await database.listAttempts(task.taskId);
  assert.equal(others.length, 0);
  assert.equal(first?.state.delivery, 'failed', 'the turn the collect proved unsent ends unsent');
  assert.equal(second?.state.turn, 'completed', 'its request is tried again');
  assert.equal(endpoint.submissions, 2);
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

// A cancel that cannot reach the product ends the wait: the step ends cancelled with why, its planner plans again,
// and the task never pauses. What reached the product stays unknown.
test('a cancel the adapter refuses records the cancel failed with why, ends the step cancelled, and plans again',
  async (t) => {
    const { database, endpoint, service: coordinator, asked, drain, pauses } = await service(t, 'cancel-refused');
    endpoint.submitAsRunning = true;
    endpoint.observeAsRunning = true;
    endpoint.cancel = async () => { throw new Error('native bridge invocation timed out'); };
    const task = await coordinator.createTask({ workspaceId: 'workspace-1', goal: 'Write the report.', agentFolder: '.' });
    await coordinator.runUntilIdle();
    const [running] = await database.listAttempts(task.taskId);
    assert.equal(running?.state.turn, 'running');
    assert.equal((await coordinator.requestSessionCancellation(running!.sessionId, running!.attemptId)).status, 'queued');
    await drain();

    const refused = await database.readTurn(running!.attemptId);
    assert.equal(refused?.cancellation?.status, 'failed');
    assert.equal(refused?.cancellation?.detail, 'native bridge invocation timed out');
    assert.equal(refused?.state.turn, 'failed', 'the app stops waiting on the turn');
    assert.equal((await database.listAssignments(task.taskId))[0]?.state, 'cancelled');
    const [outcome] = await database.listOutcomes(task.taskId);
    assert.equal(outcome?.reportedStatus, 'cancelled', 'the step ended one way: its outcome says what its assignment does');
    assert.match(outcome?.conciseFinding ?? '', /could not cancel it: native bridge invocation timed out/);
    assert.equal(asked.length, 2, 'the planner plans again');
    assert.equal(asked[1]?.outcomeContext[0]?.status, 'cancelled', 'the planner hears the step was cancelled');
    assert.deepEqual(await pauses(task.taskId), [], 'the task never pauses');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    assert.equal(endpoint.submissions, 1);
  });

/**
 * A task whose first step runs in a new chat and whose planner then continues that chat, its adapter's resolution
 * failing with what `failure` returns for each try (undefined once it works again).
 */
async function continuedChat(t: TestContext, name: string, failure: (tries: number) => Error | undefined) {
  let continued = false;
  let tries = 0;
  const adapterFor = NativeSessionRuntime.prototype.adapterFor;
  NativeSessionRuntime.prototype.adapterFor = function (...args: Parameters<typeof adapterFor>) {
    const failed = continued ? failure(++tries) : undefined;
    return failed ? Promise.reject(failed) : adapterFor.apply(this, args);
  };
  t.after(() => { NativeSessionRuntime.prototype.adapterFor = adapterFor; });
  let database: Awaited<ReturnType<typeof service>>['database'];
  const harness = await service(t, name, async (input) => {
    if (input.outcomeContext.length === 0) return oneStep(input);
    if (continued) return finishDecision();
    const [session] = await database.listSessions('workspace-1');
    continued = true;
    return sendDecision({
      kind: 'continue_session', sessionId: session!.sessionId, instruction: 'Continue the report.', artifactIds: [],
    }, input);
  });
  database = harness.database;
  const task = await harness.service.createTask({ workspaceId: 'workspace-1', goal: 'Write the report.', agentFolder: '.' });
  await harness.drain(30);
  assert.ok(continued, 'the planner continued the chat');
  const events = (await database.listEvents(task.taskId)).map(({ type }) => type);
  return { ...harness, task, events, tries: () => tries };
}

test('a continued chat whose adapter cannot be resolved refuses its open and routes, never paused', async (t) => {
  const { database, task, events, pauses, asked } = await continuedChat(t, 'open-continued',
    () => new Error('native host unreachable: the browser extension is reloading'));

  assert.deepEqual(await pauses(task.taskId), [], 'the task never pauses');
  assert.equal((await database.listAssignments(task.taskId)).at(-1)?.state, 'blocked', 'the continued step is blocked');
  assert.ok(events.includes('open_refused'), 'its open is refused');
  assert.ok(asked.length >= 3, 'its task routes again');
});

// A busy page pressed nothing: a continued chat's open waits by the one busy rule an open's create follows, the
// turn-time limit, never the policy's retries, and its chat is never given up.
test('a continued chat whose adapter answers busy waits within the turn-time limit, its chat never given up',
  async (t) => {
    const { database, task, events, pauses, tries } = await continuedChat(t, 'open-continued-busy', (n) =>
      n <= 3 ? new NativeSessionBusyError('the native session is busy: another operation\'s page is shown') : undefined);

    assert.ok(tries() > 3, 'it waited past the retries the policy allows, then resolved');
    assert.deepEqual(await pauses(task.taskId), [], 'the task never pauses');
    assert.ok(!events.includes('open_refused'), 'its open is never refused');
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state),
      ['candidate_ready', 'candidate_ready'], 'the continued step runs in the same chat');
    assert.equal((await database.listSessions('workspace-1')).length, 1, 'no chat is given up for another');
  });

// The coordinator's own storage fault is no adapter's answer: it fails closed, and no step is routed on it.
test('a continued chat whose reattachment hits a storage fault pauses as a failed operation, never routed',
  async (t) => {
    const { task, events, pauses } = await continuedChat(t, 'open-continued-storage',
      () => new RevisionConflictError('session changed before its reattachment was recorded'));

    assert.deepEqual(await pauses(task.taskId),
      ['operation_failed: session changed before its reattachment was recorded']);
    assert.ok(!events.includes('open_refused'), 'its open is not refused and routed');
  });

/** Runs `coordinator` one item at a time until its next ready item is a send, then applies `sql` to the database. */
async function beforeTheSend(
  coordinator: CoordinatorService, database: Awaited<ReturnType<typeof service>>['database'], sql: string,
) {
  for (let step = 0; step < 20; step++) {
    const raw = new DatabaseSync(database.databasePath, { readOnly: true });
    const next = raw.prepare("SELECT kind FROM queue_items WHERE state='ready' ORDER BY urgency DESC, available_at LIMIT 1")
      .get() as { kind: string } | undefined;
    raw.close();
    if (next?.kind === 'send') break;
    await coordinator.runUntilIdle({ maxOperations: 1 });
  }
  // The broken state is one no coordinator path writes: a session may name a workspace that does not exist.
  const write = new DatabaseSync(database.databasePath, { enableForeignKeyConstraints: false });
  write.exec(sql);
  write.close();
}

// A session reached by a turn with no conversation, or not bound to its task's workspace, is a state the coordinator
// must never reach: it is the coordinator's own fault, which pauses as a failed operation and is never routed as a
// provider's failure.
for (const broken of ['no conversation', 'another workspace'] as const) {
  test(`a turn whose chat has ${broken === 'no conversation' ? 'no conversation' : 'another workspace'} pauses as `
    + 'the coordinator\'s own fault, never routed', async (t) => {
    const { database, endpoint, service: coordinator, pauses } = await service(t, `send-${broken.replace(' ', '-')}`);
    // An official client's adapter prepares nothing, so the send reads its locator itself.
    Object.assign(endpoint, { preflight: undefined });
    const task = await coordinator.createTask({ workspaceId: 'workspace-1', goal: 'Write the report.', agentFolder: '.' });
    await beforeTheSend(coordinator, database, broken === 'no conversation'
      ? "UPDATE native_sessions SET payload_json=json_set(payload_json, '$.nativeLocator', json('null'))"
      : "UPDATE native_sessions SET payload_json=json_set(payload_json, '$.workspaceBindingIds', json('[\"elsewhere\"]'))");
    await coordinator.runUntilIdle();

    const [paused, ...others] = await pauses(task.taskId);
    assert.equal(others.length, 0);
    assert.match(paused ?? '', broken === 'no conversation'
      ? /^operation_failed: native session \S+ has no recoverable exact native locator$/
      : /^operation_failed: session \S+ is not bound to workspace workspace-1$/);
    assert.equal((await database.readTask(task.taskId))?.state, 'paused');
    const [turn] = await database.listAttempts(task.taskId);
    assert.equal(turn?.sendStartedAt, undefined, 'its send never began');
    assert.equal(endpoint.submissions, 0);
    assert.notEqual((await database.listAssignments(task.taskId))[0]?.state, 'blocked', 'its step is not routed');
  });
}

test('a planner that cannot be reached is asked again within the retries, then its task pauses naming it',
  async (t) => {
    let calls = 0;
    const { database, service: coordinator, drain, pauses } = await service(t, 'planner-unreachable', () => {
      calls++;
      throw new AdapterOperationError('the planner chat did not answer');
    });
    const task = await coordinator.createTask({ workspaceId: 'workspace-1', goal: 'Write the report.', agentFolder: '.' });
    await drain();

    assert.equal(calls, 2, 'the planner is asked again once, as the policy allows');
    assert.deepEqual(await pauses(task.taskId),
      ['routing_blocked: the planner could not be reached: the planner chat did not answer']);
    assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  });

// Only an adapter's answer says the planner could not be reached: the router's own fault is the coordinator's, and
// fails closed as a failed operation.
test('a fault of the router itself pauses as a failed operation, never as a planner that cannot be reached',
  async (t) => {
    let calls = 0;
    const { service: coordinator, drain, pauses } = await service(t, 'router-fault', () => {
      calls++;
      throw new Error('durable router authority is unavailable');
    });
    const task = await coordinator.createTask({ workspaceId: 'workspace-1', goal: 'Write the report.', agentFolder: '.' });
    await drain();

    assert.equal(calls, 1, 'it is not asked again');
    assert.deepEqual(await pauses(task.taskId), ['operation_failed: durable router authority is unavailable']);
  });

test('the coordinator\'s own storage fault on a read still pauses its task as a failed operation', async (t) => {
  const { database, endpoint, service: coordinator, drain, pauses } = await service(t, 'storage-fault');
  endpoint.submitAsRunning = true;
  const updateAttempt = database.updateAttempt.bind(database);
  let failing = false;
  database.updateAttempt = (async (...args: Parameters<typeof updateAttempt>) => {
    // A read's write of what it observed fails; any other write stands.
    if (failing && 'attemptStartedAtMs' in args[1]) throw new RevisionConflictError('attempt revision conflict: expected 3, current 4');
    return updateAttempt(...args);
  }) as typeof updateAttempt;
  const observe = endpoint.observe.bind(endpoint);
  endpoint.observe = async (...args) => {
    failing = true;
    return observe(...args);
  };
  const task = await coordinator.createTask({ workspaceId: 'workspace-1', goal: 'Write the report.', agentFolder: '.' });
  await drain();

  assert.deepEqual(await pauses(task.taskId),
    ['operation_failed: attempt revision conflict: expected 3, current 4'], 'it fails closed');
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  assert.equal((await database.listAssignments(task.taskId))[0]?.state, 'running', 'its step is not routed on it');
});

// A read that made nothing (its call never reached the page) says nothing of the turn's own send: a turn the provider
// took is read again within the retries, then ends as one whose reply stays unreadable; it is never sent again.
test('a collect of a taken turn whose call made nothing is read again, then settled, never resent', async (t) => {
  const { database, endpoint, service: coordinator, drain, pauses } = await service(t, 'collect-made-nothing');
  const unreached = () => new AdapterOperationError('the request never reached the browser: host unreachable',
    { madeNothing: true });
  endpoint.collectFailures = [unreached(), unreached(), unreached()];
  const task = await coordinator.createTask({ workspaceId: 'workspace-1', goal: 'Write the report.', agentFolder: '.' });
  await drain();

  assert.deepEqual(await pauses(task.taskId), [], 'the task never pauses');
  const [turn, ...others] = await database.listAttempts(task.taskId);
  assert.equal(others.length, 0, 'no successor takes the taken turn\'s request');
  assert.equal(endpoint.submissions, 1, 'it is never sent again');
  assert.notEqual(turn?.state.delivery, 'failed', 'it is not ended as unsent');
  assert.match(turn?.ambiguityReason ?? '',
    /^the provider took the turn, but its reply could not be read after 2 reads \(last page: the request never reached/);
  assert.equal(endpoint.collectFailures.length, 1, 'it was read twice, as the retries allow');
  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
});

// A read refused busy read nothing: it waits by the one busy rule, the turn-time limit, never the policy's retries.
test('a read of a taken turn refused busy more times than the retries allow still waits, then reads it', async (t) => {
  const { database, endpoint, service: coordinator, drain, pauses } = await service(t, 'read-busy');
  endpoint.submitAsRunning = true;
  const observe = endpoint.observe.bind(endpoint);
  let refusals = 3;
  endpoint.observe = async (...args) => {
    if (refusals-- > 0) throw new NativeSessionBusyError('observe unknown: the native session is busy');
    return observe(...args);
  };
  const task = await coordinator.createTask({ workspaceId: 'workspace-1', goal: 'Write the report.', agentFolder: '.' });
  await drain(20);

  assert.deepEqual(await pauses(task.taskId), [], 'the task never pauses');
  assert.equal((await database.listAttempts(task.taskId))[0]?.state.turn, 'completed', 'the turn is read once free');
  assert.equal(endpoint.submissions, 1);
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

// A taken turn past the owner's turn-time limit has one outcome, whether its page reads it running or refuses its read
// busy: its step is blocked, saying so, and its task routes again. It is never resent, and the task never pauses.
test('a taken turn whose reads stay busy past the turn-time limit blocks its step as one read running would',
  async (t) => {
    const { database, endpoint, service: coordinator, drain, pauses } = await service(t, 'busy-past-limit', oneStep, 1);
    endpoint.submitAsRunning = true;
    endpoint.observe = async () => { throw new NativeSessionBusyError('observe unknown: the native session is busy'); };
    const task = await coordinator.createTask({ workspaceId: 'workspace-1', goal: 'Write the report.', agentFolder: '.' });
    await drain(60);

    assert.deepEqual(await pauses(task.taskId), [], 'the task never pauses');
    const [turn] = await database.listAttempts(task.taskId);
    assert.notEqual(turn?.state.turn, 'failed', 'the turn is still watched, its pool held');
    const [outcome, ...more] = (await database.listOutcomes(task.taskId))
      .filter(({ attemptId }) => attemptId === turn?.attemptId);
    assert.equal(more.length, 0, 'its step is blocked once');
    assert.equal(outcome?.reportedStatus, 'blocked');
    assert.match(outcome?.conciseFinding ?? '', /^the native turn has run over the 1-minute limit since it was sent/);
    assert.equal(endpoint.submissions, 1);
  });

// A cancel refused busy past the limit says it was not cancelled.
test('a cancel refused busy past the turn-time limit is recorded failed, saying it was not cancelled', async (t) => {
  const { database, endpoint, service: coordinator, drain, pauses } = await service(t, 'cancel-busy', oneStep, 1);
  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;
  endpoint.cancel = async () => { throw new NativeSessionBusyError('the native session is busy'); };
  const task = await coordinator.createTask({ workspaceId: 'workspace-1', goal: 'Write the report.', agentFolder: '.' });
  await coordinator.runUntilIdle();
  const [running] = await database.listAttempts(task.taskId);
  await coordinator.requestSessionCancellation(running!.sessionId, running!.attemptId);
  await drain(60);

  const cancellation = (await database.readTurn(running!.attemptId))?.cancellation;
  assert.equal(cancellation?.status, 'failed');
  assert.match(cancellation?.detail ?? '', /turn limit, so it was not cancelled; page: the native session is busy$/);
  assert.equal((await database.readTurn(running!.attemptId))?.state.turn, 'failed', 'the app stops waiting on it');
  // The turn limit had already blocked its step, whose one outcome stands; the cancel only ends the wait.
  const outcomes = (await database.listOutcomes(task.taskId)).filter(({ attemptId }) => attemptId === running!.attemptId);
  assert.deepEqual(outcomes.map(({ conciseFinding }) => conciseFinding.slice(0, 40)),
    ['the native turn has run over the 1-minut'], 'its step is blocked once');
  assert.equal((await database.listAssignments(task.taskId))[0]?.state, 'blocked');
  assert.deepEqual(await pauses(task.taskId), [], 'the task never pauses');
});

// A step already blocked past the turn-time limit keeps its one outcome whatever later ends its turn: a read that
// then fails for good ends the wait on the turn, as a cancel does, so its pool and session are freed.
test('a blocked step whose watched turn then fails to read stops being waited on, its one outcome kept',
  async (t) => {
    const { database, endpoint, service: coordinator, drain, pauses } = await service(t, 'blocked-unreadable', oneStep, 1);
    endpoint.submitAsRunning = true;
    endpoint.observeAsRunning = true;
    const task = await coordinator.createTask({ workspaceId: 'workspace-1', goal: 'Write the report.', agentFolder: '.' });
    await coordinator.runUntilIdle();
    const [running] = await database.listAttempts(task.taskId);
    const observe = endpoint.observe.bind(endpoint);
    endpoint.observe = async (...args) => {
      if (await database.hasOutcomeForAttempt(running!.attemptId)) {
        throw new AdapterOperationError('the page could not be read');
      }
      return observe(...args);
    };
    await drain(80);

    const turn = await database.readTurn(running!.attemptId);
    assert.equal(turn?.state.turn, 'failed', 'the app stops waiting on it');
    assert.equal(await database.readActiveTurn(running!.sessionId), null, 'its session is held no longer');
    const outcomes = (await database.listOutcomes(task.taskId)).filter(({ attemptId }) => attemptId === running!.attemptId);
    assert.deepEqual(outcomes.map(({ conciseFinding }) => conciseFinding.slice(0, 40)),
      ['the native turn has run over the 1-minut'], 'its step is blocked once');
    assert.deepEqual(await pauses(task.taskId), [], 'the task never pauses');
    assert.equal(endpoint.submissions, 1);
  });

// The coordinator's own storage fault raised inside a send's, read's or collect's call to its adapter is no adapter's
// answer: it fails closed as a failed operation, and the turn is neither ended unsent, nor recorded as possibly sent,
// nor read on, nor its step routed. A turn whose send never began is released by the pause itself, as any is.
for (const where of ['prepare', 'submit', 'observe', 'collect'] as const) {
  test(`a storage fault inside a turn's ${where} pauses as a failed operation, the turn not ended nor its step routed`,
    async (t) => {
      const detail = 'session revision conflict: expected 3, current 4';
      const fault = () => new RevisionConflictError(detail);
      const { database, endpoint, service: coordinator, drain, pauses } = await service(t, `storage-in-${where}`);
      if (where === 'prepare') endpoint.preflight = async () => { throw fault(); };
      if (where === 'submit') endpoint.submit = async () => { throw fault(); };
      if (where === 'observe') {
        endpoint.submitAsRunning = true;
        endpoint.observe = async () => { throw fault(); };
      }
      if (where === 'collect') endpoint.collect = async () => { throw fault(); };
      const task = await coordinator.createTask({ workspaceId: 'workspace-1', goal: 'Write the report.', agentFolder: '.' });
      await drain();

      assert.deepEqual(await pauses(task.taskId), [`operation_failed: ${detail}`], 'it fails closed');
      assert.equal((await database.readTask(task.taskId))?.state, 'paused');
      const [turn, ...others] = await database.listAttempts(task.taskId);
      assert.equal(others.length, 0, 'no successor takes the turn\'s request');
      if (where === 'prepare') {
        assert.equal(turn?.ambiguityReason, `released when its task paused: ${detail}`, 'only the pause releases it');
      } else {
        assert.equal(turn?.ambiguityReason, undefined, 'no adapter rule ended or doubted the turn');
        assert.notEqual(turn?.state.delivery, 'failed', 'the turn is not ended unsent');
      }
      assert.notEqual((await database.listAssignments(task.taskId))[0]?.state, 'blocked', 'its step is not routed');
    });
}
