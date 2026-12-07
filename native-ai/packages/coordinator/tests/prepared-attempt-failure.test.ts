import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { NativeSessionBusyError } from '@native-ai/endpoint';
import { CoordinatorDatabase, CoordinatorService, type CoordinatorRouter } from '../src/index.ts';
import { assignmentAuthority, taskAuthority, workerRequest } from './canonical-fixtures.ts';
import { policy, supportedTargets, writeTask } from './database-test-support.ts';
import {
  askUserDecision, sendDecision, FakeEndpoint, finishDecision, ManualClock, policy as servicePolicy, SequentialIds,
  TARGET as SERVICE_TARGET, targets as serviceTargets,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

const AT = '2026-09-19T00:00:00.000Z';
const LATER = '2026-09-19T00:00:05.000Z';
const target = {
  targetId: 'provider/mode/model#provider_default', surfaceId: 'provider/mode/model',
  key: {
    providerId: 'provider', accountBindingId: 'account', nativeModeId: 'mode',
    modelId: 'model', effortId: 'provider_default',
  },
};

/** One task whose single attempt is reserved (session turn held, send queued) but never sent. */
async function preparedAttempt(t: TestContext): Promise<CoordinatorDatabase> {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-prepared-failure-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await openCoordinatorDatabase({ userDataDir });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0, AT);
  offerTargets(database, supportedTargets());
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/tmp/workspace', additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: 'account', accountGroupId: 'account' }],
  }, AT);
  await database.createTask({
    ...taskAuthority(3),
    taskId: 'task', workspaceId: 'workspace', goal: 'draft', instructionRevision: 1,
    policyRevision: 1, state: 'active', remainingTurnBudget: 3, createdAt: AT, updatedAt: AT,
  }, {
    instructionId: 'instruction', taskId: 'task', revision: 1, text: 'draft', createdAt: AT,
  }, {
    eventId: 'event', taskId: 'task', source: 'user', correlationId: 'event', type: 'instruction',
    payload: {}, receivedAt: AT,
  }, {
    queueItemId: 'route', taskId: 'task', kind: 'route', urgency: 1, availableAt: AT,
    leaseOwner: null, leaseExpiresAt: null, state: 'done', payload: {}, createdAt: AT, updatedAt: AT,
  });
  await database.putSession('workspace', {
    sessionId: 'session', controlRevision: 1, purpose: 'worker', requested: target,
    nativeLocator: 'native:one', observedModel: 'model', observedEffort: 'provider_default',
    evidence: 'control_observed', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'controller', updatedAt: AT,
  });
  await database.putAssignment({
    ...assignmentAuthority('prepared'),
    assignmentId: 'assignment', taskId: 'task', sessionId: 'session', objective: 'draft',
    deliveryFingerprint: 'fingerprint', instructionRevision: 1, state: 'queued',
    createdAt: AT, updatedAt: AT,
  });
  await database.reserveDispatch({
    attempt: {
      attemptId: 'attempt', request: workerRequest({
        attemptId: 'attempt', taskId: 'task', assignmentId: 'assignment', instructionRevision: 1,
        objective: 'draft', inputArtifactIds: [],
      }),
      taskId: 'task', sessionId: 'session',
      transport: 'browser', capacityPoolId: 'provider:account',
      policyRevision: 1,
      deliveryFingerprint: 'fingerprint',
      state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' },
      preparedAt: AT, updatedAt: AT, resultArtifactIds: [],
    },
    queueItem: {
      queueItemId: 'send', taskId: 'task', kind: 'send', urgency: 1, availableAt: AT,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: { attemptId: 'attempt' }, createdAt: AT, updatedAt: AT,
    },
  });
  assert.equal((await database.readActiveTurn('session'))?.attemptId, 'attempt');
  assert.equal((await database.claimNextQueue('controller', AT, '2026-09-19T00:01:00.000Z'))?.queueItemId, 'send');
  return database;
}

async function assertAttemptFailedAndTurnFreed(database: CoordinatorDatabase, reason: RegExp): Promise<void> {
  const attempt = await database.readAttempt('attempt');
  assert.deepEqual(attempt?.state, { delivery: 'failed', turn: 'failed', artifact: 'unavailable' });
  assert.match(attempt?.ambiguityReason ?? '', reason);
  assert.equal(await database.readActiveTurn('session'), null, 'the never-sent turn no longer holds the session');
  assert.equal((await database.readSession('session'))?.state, 'ready');
}

test('a rejected send for current instructions fails as not sent, and its task routes again, saying why', async (t) => {
  const database = await preparedAttempt(t);
  offerTargets(database, supportedTargets('submit'));
  assert.equal((await database.beginAttemptSend('attempt', 'send', LATER)).status, 'rejected');
  const refusal = /native target is not eligible: operation "submit" is not supported/;
  await assertAttemptFailedAndTurnFreed(database, refusal);
  assert.equal((await database.readAssignment('assignment'))?.state, 'blocked');
  const [outcome] = await database.listOutcomes('task');
  assert.deepEqual([outcome?.attemptId, outcome?.reportedStatus], ['attempt', 'blocked']);
  assert.match(outcome?.conciseFinding ?? '', refusal, 'its planner reads which check refused the send');
  const task = await database.readTask('task');
  assert.deepEqual([task?.state, task?.pauseReason], ['active', undefined],
    'routing, not the send, decides what follows');
  assert.ok((database['database'].prepare("SELECT kind FROM queue_items WHERE state='ready'").all() as Array<{
    kind: string;
  }>).some(({ kind }) => kind === 'route'), 'the task routes again');
});

test('a rejected send for a task that is no longer active cancels the assignment without resuming it', async (t) => {
  const database = await preparedAttempt(t);
  const task = (await database.readTask('task'))!;
  await writeTask(database, { ...task, state: 'paused', pauseReason: 'you paused it', updatedAt: AT });
  assert.equal((await database.beginAttemptSend('attempt', 'send', LATER)).status, 'rejected');
  await assertAttemptFailedAndTurnFreed(database, /./);
  assert.equal((await database.readAssignment('assignment'))?.state, 'cancelled');
  assert.equal((await database.readTask('task'))?.state, 'paused');
  assert.equal((await database.readTask('task'))?.pauseReason, 'you paused it', 'a refused send keeps why it paused');
});

test('a newer instruction fails superseded never-sent attempts and cancels their queued assignments', async (t) => {
  const database = await preparedAttempt(t);
  const task = (await database.readTask('task'))!;
  await database.appendInstruction({ ...task, instructionRevision: 2, updatedAt: LATER }, 1, {
    instructionId: 'instruction:revised', taskId: 'task', revision: 2, text: 'revised', createdAt: LATER,
  }, {
    eventId: 'event:revised', taskId: 'task', source: 'user', correlationId: 'event:revised',
    type: 'instruction', payload: {}, receivedAt: LATER,
  }, {
    queueItemId: 'route:revised', taskId: 'task', kind: 'route', urgency: 1, availableAt: LATER,
    leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {}, createdAt: LATER, updatedAt: LATER,
  });
  await assertAttemptFailedAndTurnFreed(database, /superseded by a newer instruction/);
  assert.equal((await database.readAssignment('assignment'))?.state, 'cancelled');
});

test('failing a never-sent attempt leaves an already settled assignment untouched', async (t) => {
  const database = await preparedAttempt(t);
  const assignment = (await database.readAssignment('assignment'))!;
  await database.putAssignment({ ...assignment, state: 'blocked', updatedAt: AT });
  const task = (await database.readTask('task'))!;
  await database.appendInstruction({ ...task, instructionRevision: 2, updatedAt: LATER }, 1, {
    instructionId: 'instruction:revised', taskId: 'task', revision: 2, text: 'revised', createdAt: LATER,
  }, {
    eventId: 'event:revised', taskId: 'task', source: 'user', correlationId: 'event:revised',
    type: 'instruction', payload: {}, receivedAt: LATER,
  }, {
    queueItemId: 'route:revised', taskId: 'task', kind: 'route', urgency: 1, availableAt: LATER,
    leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {}, createdAt: LATER, updatedAt: LATER,
  });
  await assertAttemptFailedAndTurnFreed(database, /superseded by a newer instruction/);
  assert.equal((await database.readAssignment('assignment'))?.state, 'blocked');
});

const BUSY = 'prepare turn unknown: the native session is busy';

test('a busy page at prepare is retried, not paused', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-busy-prepare-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(servicePolicy(), 0);
  offerTargets(database, serviceTargets());
  // The owner's own message is still being answered in the chat when the turn is prepared, twice.
  const endpoint = new FakeEndpoint();
  let preflights = 0;
  endpoint.preflight = async () => {
    if (++preflights <= 2) throw new NativeSessionBusyError(BUSY);
  };
  const clock = new ManualClock();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, clock, ids: new SequentialIds(),
    instanceId: 'busy-prepare',
    router: { decide: async (routed) => routed.outcomeContext.length === 0 ? sendDecision({
      kind: 'create_assignment', targetId: SERVICE_TARGET.targetId, objective: 'answer', artifactIds: [],
    }, routed) : finishDecision() },
  });
  const events: string[] = [];
  service.subscribe(({ type, detail }) => { if (type !== 'task_changed') events.push(`${type}: ${detail ?? ''}`); });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'answer once the chat is free', agentFolder: '.',
  });
  for (let round = 0; round < 8; round++) {
    await service.runUntilIdle();
    const wake = await database.nextQueueWakeAt();
    if (!wake) break;
    clock.advanceTo(wake);
  }

  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.deepEqual([preflights, endpoint.submissions], [3, 1], 'prepared again until the page was idle, sent once');
  assert.ok(!events.some((event) => /operation_failed|routing_blocked|reconciliation_required/.test(event)),
    events.join('\n'));
  assert.deepEqual(events.filter((event) => event.startsWith('resource_busy')),
    [`resource_busy: ${BUSY}`], 'the owner is told once why the turn waits');
});

// A turn waiting for a busy page has sent nothing, so there is nothing of it to recover: its waiting after a restart
// must not keep any other task from being routed while the page stays busy.
test('a turn waiting for a busy page after a restart does not hold back other tasks', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-busy-restart-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(servicePolicy(), 0);
  offerTargets(database, serviceTargets());
  const endpoint = new FakeEndpoint();
  let busy = true;
  endpoint.preflight = async () => {
    if (busy) throw new NativeSessionBusyError(BUSY);
  };
  const clock = new ManualClock();
  const ids = new SequentialIds();
  const routedGoals: string[] = [];
  const decide: CoordinatorRouter['decide'] = async (routed) => {
    const goal = routed.instructions[0]!.text;
    routedGoals.push(goal);
    if (goal === 'next task') return askUserDecision('which file?');
    return routed.outcomeContext.length === 0 ? sendDecision({
      kind: 'create_assignment', targetId: SERVICE_TARGET.targetId, objective: 'answer', artifactIds: [],
    }, routed) : finishDecision();
  };
  const open = async (instanceId: string) => {
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => endpoint }, clock, ids, instanceId, router: { decide },
    });
    await service.start();
    return service;
  };
  const before = await open('before-restart');
  await before.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const busyTask = await before.createTask({
    workspaceId: 'workspace-1', goal: 'answer once the chat is free', agentFolder: '.',
  });
  await before.runUntilIdle();
  assert.equal(endpoint.submissions, 0, 'the turn waits for the busy page');

  const after = await open('after-restart');
  await after.createTask({ workspaceId: 'workspace-1', goal: 'next task', agentFolder: '.' });
  for (let round = 0; round < 6; round++) {
    await after.runUntilIdle();
    clock.advanceTo(clock.after(5_000));
  }

  assert.deepEqual(routedGoals.filter((goal) => goal === 'next task'), ['next task'], 'the next task is routed');
  assert.equal(endpoint.submissions, 0, 'the turn still waits for the busy page');
  busy = false;
  for (let round = 0; round < 1_000; round++) {
    const wake = await database.nextQueueWakeAt();
    if (!wake) break;
    clock.advanceTo(wake);
    await after.runUntilIdle();
  }
  assert.equal((await database.readTask(busyTask.taskId))?.state, 'completed', 'and is sent once the page is free');
  assert.equal(endpoint.submissions, 1);
});

/**
 * A task whose one turn goes to a chat that keeps answering something the turn did not ask for, under the owner's
 * one-minute turn-time limit, on a manual clock. Records when each preflight read the page and each route's findings.
 */
async function alwaysBusyChat(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-busy-limit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const limited = servicePolicy();
  limited.autonomy.max_native_turn_minutes = 1;
  await database.savePolicy(limited, 0);
  offerTargets(database, serviceTargets());
  const endpoint = new FakeEndpoint();
  const preflightsAt: string[] = [];
  const clock = new ManualClock();
  endpoint.preflight = async () => {
    preflightsAt.push(clock.now());
    throw new NativeSessionBusyError(BUSY);
  };
  const notes: string[][] = [];
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, clock, ids: new SequentialIds(),
    instanceId: 'busy-limit',
    router: { decide: async (routed) => {
      notes.push(routed.outcomeContext.map(({ finding }) => finding));
      return routed.outcomeContext.length === 0 ? sendDecision({
        kind: 'create_assignment', targetId: SERVICE_TARGET.targetId, objective: 'answer', artifactIds: [],
      }, routed) : askUserDecision('The chat stayed busy; should I open a new one?');
    } },
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'answer when the chat is free', agentFolder: '.',
  });
  return { database, endpoint, preflightsAt, clock, notes, service, task };
}

test('a page still busy past the turn-time limit fails the turn as not sent, and the task routes again', async (t) => {
  const { database, endpoint, preflightsAt, clock, notes, service, task } = await alwaysBusyChat(t);
  for (let round = 0; round < 60; round++) {
    await service.runUntilIdle();
    const wake = await database.nextQueueWakeAt();
    if (!wake) break;
    clock.advanceTo(wake);
  }

  const [attempt] = await database.listAttempts(task.taskId);
  const waited = (at: string) => Date.parse(at) - Date.parse(attempt!.preparedAt);
  assert.equal(endpoint.submissions, 0, 'nothing is ever sent into a busy page');
  assert.equal(attempt?.sendStartedAt, undefined);
  assert.deepEqual(attempt?.state, { delivery: 'failed', turn: 'failed', artifact: 'unavailable' });
  const reason = 'the page stayed busy past the 1-minute turn limit, so it was not sent; ' +
    `page: ${BUSY}`;
  assert.equal(attempt?.ambiguityReason, reason);
  assert.ok(preflightsAt.length > 2, 'the turn waited by the one wait rule, prepared again each time');
  assert.ok(preflightsAt.slice(0, -1).every((at) => waited(at) < 60_000), 'it waited while within the limit');
  assert.ok(waited(preflightsAt.at(-1)!) >= 60_000, 'it failed only once the limit had passed');
  assert.equal(notes.length, 2, 'the task routed again, once');
  assert.ok(notes[1]!.some((note) => note.includes(reason)), notes[1]!.join('\n'));
  assert.equal((await database.readTask(task.taskId))?.pauseReason, 'The chat stayed busy; should I open a new one?');
});

test('a busy page is waited on until exactly the turn-time limit since the turn was prepared, then fails it unsent',
  async (t) => {
    for (const [fromLimitMs, fails] of [[-1, false], [0, true]] as const) {
      const { database, endpoint, preflightsAt, clock, service, task } = await alwaysBusyChat(t);
      await service.runUntilIdle();
      const { preparedAt } = (await database.listAttempts(task.taskId))[0]!;
      const at = new Date(Date.parse(preparedAt) + 60_000 + fromLimitMs).toISOString();
      clock.advanceTo(at);
      await service.runUntilIdle();

      assert.equal(preflightsAt.at(-1), at, 'the page was read busy at that instant');
      assert.equal((await database.listAttempts(task.taskId))[0]?.state.delivery, fails ? 'failed' : 'prepared',
        `${fromLimitMs} ms from the limit, the turn ${fails ? 'fails unsent' : 'still waits'}`);
      assert.equal(endpoint.submissions, 0, 'nothing is ever sent into a busy page');
    }
  });
