import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { AttemptRecord, ResolvedTarget, TaskPlanningPreferences } from '@native-ai/shared';

import { ResourceBusyError, type SessionInputRecord } from '../src/index.ts';
import { sessionInputRequest } from '../src/runtime/session-input-request.ts';
import { assignmentAuthority, taskAuthority, workerRequest } from './canonical-fixtures.ts';
import { targetsOf, policyOf } from './database-test-support.ts';
import { leaseSend } from './send-authority-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

async function openReservations(
  t: TestContext, remainingTurnBudget: number, preferences: Partial<TaskPlanningPreferences> = {}, nativeTurnCap = 8,
) {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-dispatch-rejections-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await openCoordinatorDatabase({ userDataDir });
  t.after(() => database.close());
  const at = '2026-09-19T00:00:00.000Z';
  const initialPolicy = policyOf(['a', 'b']);
  initialPolicy.autonomy.max_parallel_native_turns = nativeTurnCap;
  await database.savePolicy(initialPolicy, 0, at);
  offerTargets(database, targetsOf(['a', 'b']));
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/tmp/workspace', additionalRootPaths: [], displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'account', accountGroupId: 'account' }],
  }, at);
  const authority = taskAuthority(2);
  Object.assign(authority.planningPreferences, preferences);
  const putTask = (taskId: string, state: 'active' | 'paused') => database.createTask(
    {
      ...authority,
      taskId, workspaceId: 'workspace', goal: taskId, instructionRevision: 1,
      policyRevision: 1, state, ...(state === 'paused' ? { pauseReason: 'you paused it' } : {}), remainingTurnBudget,
      createdAt: at, updatedAt: at,
    },
    { instructionId: `instruction-${taskId}`, taskId, revision: 1, text: taskId, createdAt: at },
    {
      eventId: `event-${taskId}`, taskId, source: 'user', correlationId: `event-${taskId}`, type: 'instruction',
      payload: {}, receivedAt: at,
    },
    {
      queueItemId: `route-${taskId}`, taskId, kind: 'route', urgency: 1, availableAt: at,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {}, createdAt: at, updatedAt: at,
    },
  );
  await putTask('task', 'active');
  await putTask('task-paused', 'paused');
  const target = (suffix: string): ResolvedTarget => ({
    targetId: `provider/mode/model-${suffix}#provider_default`, surfaceId: `provider/mode/model-${suffix}`,
    key: {
      providerId: 'provider', accountBindingId: 'account', nativeModeId: `mode-${suffix}`,
      modelId: `model-${suffix}`, effortId: 'provider_default',
    },
  });
  for (const suffix of ['a', 'b']) {
    await database.putSession('workspace', {
      sessionId: `session-${suffix}`, controlRevision: 1, purpose: 'worker', requested: target(suffix),
      nativeLocator: `session-${suffix}`, observedModel: `model-${suffix}`,
      observedEffort: 'provider_default', evidence: 'control_observed', workspaceBindingIds: ['workspace'],
      state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
    });
    await database.putAssignment({
      ...assignmentAuthority(suffix),
      assignmentId: `assignment-${suffix}`, taskId: 'task', sessionId: `session-${suffix}`, objective: suffix,
      instructionRevision: 1, deliveryFingerprint: `fingerprint-${suffix}`,
      state: 'queued', createdAt: at, updatedAt: at,
    });
  }
  const reserve = (
    suffix: string,
    { instructionRevision = 1, assignmentId = `assignment-${suffix}`, ...change }:
      Partial<AttemptRecord> & { instructionRevision?: number; assignmentId?: string } = {},
  ) => {
    const attemptId = `attempt-${suffix}-${Object.keys(change).join('-')}`;
    const fields = { taskId: 'task', assignmentId, instructionRevision, ...change };
    const attempt: AttemptRecord = {
      attemptId,
      request: workerRequest({ attemptId, ...fields, objective: suffix, inputArtifactIds: [] }),
      taskId: 'task', sessionId: `session-${suffix}`,
      transport: 'fake', capacityPoolId: `pool-${suffix}`, policyRevision: 1,
      deliveryFingerprint: `fingerprint-${suffix}`,
      state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' },
      preparedAt: at, updatedAt: at, resultArtifactIds: [],
      ...change,
    };
    return database.reserveDispatch({
      attempt,
      queueItem: {
        queueItemId: `send-${attemptId}`, taskId: attempt.taskId, kind: 'send', urgency: 1, availableAt: at,
        leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: { attemptId }, createdAt: at, updatedAt: at,
      },
    });
  };
  const durable = async () => ({
    attempts: (await database.listAttempts()).map(({ attemptId }) => attemptId),
    budget: (await database.readTask('task'))?.remainingTurnBudget,
    sessions: await Promise.all(['a', 'b'].map(async (suffix) => {
      const session = await database.readSession(`session-${suffix}`);
      return `${session?.state}:${(await database.readActiveTurn(`session-${suffix}`))?.attemptId ?? null}`;
    })),
    queued: await database.pendingQueueCount(),
  });
  const rejectsWithoutChange = async (reservation: () => Promise<unknown>, reason: RegExp) => {
    const before = await durable();
    await assert.rejects(reservation, reason);
    assert.deepEqual(await durable(), before);
  };
  return { database, at, target, reserve, durable, rejectsWithoutChange };
}

test('a dispatch reservation that fails any authority, binding, or capacity check changes nothing', async (t) => {
  const { at, database, reserve, durable, rejectsWithoutChange } = await openReservations(t, 2);

  await rejectsWithoutChange(() => reserve('a', { instructionRevision: 2 }), /assignment is not bound to this turn/);
  await rejectsWithoutChange(() => reserve('a', { taskId: 'task-paused' }), /assignment is not bound to this turn/);
  await rejectsWithoutChange(() => reserve('a', { assignmentId: 'assignment-missing' }), /assignment is not bound/);

  await reserve('a');
  assert.deepEqual(await durable(), {
    attempts: ['attempt-a-'], budget: 2, sessions: ['ready:attempt-a-', 'ready:null'], queued: 3,
  });
  await rejectsWithoutChange(() => reserve('a', { updatedAt: at }), /session already has an active turn/);
  const current = (await database.readPolicy())!;
  const reduced = structuredClone(current.policy);
  reduced.autonomy.max_parallel_native_turns = 2;
  await database.savePolicy(reduced, current.revision, at);
  await rejectsWithoutChange(() => reserve('b'), /router capacity is reserved/);
  await database.savePolicy(current.policy, current.revision + 1, at);
  await rejectsWithoutChange(() => reserve('b', { capacityPoolId: 'pool-a' }), /capacity pool pool-a is exhausted/);
  await reserve('b');
  assert.deepEqual((await durable()).sessions, ['ready:attempt-a-', 'ready:attempt-b-']);
});

// A step is delivered at most once: a turn of it that may have reached the product keeps the step's delivery, so no
// second turn of the step is reserved, even once the first has completed. Only a turn proved unsent passes it on.
test('no second turn of a step is reserved once a turn of it may have reached the product', async (t) => {
  const { at, database, reserve, rejectsWithoutChange } = await openReservations(t, 2);
  const first = await reserve('a');
  const send = await leaseSend(database, first.attemptId);
  assert.equal((await database.beginAttemptSend(first.attemptId, send, at)).status, 'started');
  await database.updateAttempt(first.attemptId, {
    state: { delivery: 'acknowledged', turn: 'completed', artifact: 'ready' }, updatedAt: at,
  });

  await rejectsWithoutChange(() => reserve('a', { updatedAt: at }),
    /UNIQUE constraint failed: attempts\.delivery_fingerprint/);
});

test("no turn is leased past the budget its task's prepared, unsent turns already hold", async (t) => {
  const { reserve, durable, rejectsWithoutChange } = await openReservations(t, 1);
  await reserve('a');
  assert.equal((await durable()).budget, 1, 'a prepared turn spends nothing');
  await rejectsWithoutChange(() => reserve('b'), /task turn budget is held by its turns not yet sent/);
});

test('no turn is leased once the task has no turn left', async (t) => {
  const { reserve, rejectsWithoutChange } = await openReservations(t, 0);
  await rejectsWithoutChange(() => reserve('a'), /task turn budget is exhausted/);
});

// The owner's "Seats working at once" is one more slot count of the turn lease: a planner step past it waits, as one
// past the cap or its pool does, and no guard refuses the decision that sent it.
test('a planner step\'s turn waits while its task\'s seats are taken', async (t) => {
  const { reserve, durable, rejectsWithoutChange } = await openReservations(t, 2, { maxConcurrentWorkers: 1 });
  await reserve('a');
  await rejectsWithoutChange(() => reserve('b'), /the task's 1 seat working at once is taken/);
  await assert.rejects(() => reserve('b'), ResourceBusyError, 'a busy wait, not a failure');
  assert.deepEqual((await durable()).sessions, ['ready:attempt-a-', 'ready:null']);
});

test('an owner\'s Ask is no planner step, so it takes none of its task\'s seats', async (t) => {
  const { database, at, reserve } = await openReservations(t, 2, { maxConcurrentWorkers: 1 });
  await reserve('a');
  const input: SessionInputRecord = {
    inputId: 'ask-b', taskId: 'task', sessionId: 'session-b', mode: 'ask', expectedSessionRevision: 1,
    expectedControllerInstanceId: 'controller', state: 'queued', content: 'What did you find?', createdAt: at,
    updatedAt: at,
  };
  const item = (queueItemId: string, kind: 'ask' | 'send', payload: Record<string, unknown>) => ({
    queueItemId, taskId: 'task', kind, urgency: 90, availableAt: at, leaseOwner: null, leaseExpiresAt: null,
    state: 'ready' as const, payload, createdAt: at, updatedAt: at,
  });
  await database.enqueueSessionInput(input, item('ask-b', 'ask', { inputId: 'ask-b' }));
  assert.equal((await database.claimNextQueue('controller', at, '2026-09-19T00:05:00.000Z'))?.queueItemId, 'ask-b');
  const prepared = await database.prepareSessionInputTurn({
    attemptId: 'ask-b', request: sessionInputRequest((await database.readTask('task'))!, input), taskId: 'task',
    sessionId: 'session-b', transport: 'fake', capacityPoolId: 'pool-b',
    state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' }, preparedAt: at, updatedAt: at,
  }, 'ask-b', item('send:ask-b', 'send', { attemptId: 'ask-b' }), 'controller');
  assert.deepEqual(prepared, { status: 'prepared' }, 'the task\'s one seat is its running step\'s, and the Ask goes beside it');
});

// Under cap 2 a research turn holds the only worker slot. Raising the cap to 8 lets a queued ready session reserve, but
// its turn stays authorized under the old policy revision, so its send is refused and charges nothing.
test('a raised live cap releases reservation without authorizing the old policy to send', async (t) => {
  const { database, at, reserve } = await openReservations(t, 2, {}, 2);
  const held = await reserve('a');
  const sendHeld = await leaseSend(database, held.attemptId);
  assert.equal((await database.beginAttemptSend(held.attemptId, sendHeld, at)).status, 'started');
  await database.updateAttempt(held.attemptId, {
    state: { delivery: 'acknowledged', turn: 'running', artifact: 'pending' }, updatedAt: at,
  });
  const current = (await database.readPolicy())!;
  const raised = structuredClone(current.policy);
  raised.autonomy.max_parallel_native_turns = 8;
  await database.savePolicy(raised, current.revision, at);
  const budget = (await database.readTask('task'))!.remainingTurnBudget;
  const session = await database.readSession('session-b');

  const queued = await reserve('b');
  assert.equal(queued.policyRevision, 1, 'the historical authorization is not rewritten');
  const send = await leaseSend(database, queued.attemptId);
  const refused = await database.beginAttemptSend(queued.attemptId, send, at);
  assert.equal(refused.status, 'rejected', 'new capacity must not authorize a stale send');
  assert.match(refused.status === 'rejected' ? refused.reason : '', /policy changed/);
  assert.equal((await database.readTask('task'))!.remainingTurnBudget, budget, 'no native send is charged');
  assert.deepEqual(await database.readSession('session-b'), session, 'the prepared binding stays attached');
  assert.equal((await database.readActiveTurn('session-a'))?.attemptId, held.attemptId);
  assert.equal((await database.readAttempt(held.attemptId))?.state.turn, 'running', 'research is undisturbed');
  assert.equal(await database.readActiveTurn('session-b'), null, 'the refused send releases its reservation');
});

test('a lowered live cap governs reservation despite authorization under the old higher cap', async (t) => {
  const { database, at, reserve, rejectsWithoutChange } = await openReservations(t, 2, {}, 8);
  await reserve('a');
  const current = (await database.readPolicy())!;
  const lowered = structuredClone(current.policy);
  lowered.autonomy.max_parallel_native_turns = 1;
  await database.savePolicy(lowered, current.revision, at);
  await rejectsWithoutChange(() => reserve('b'), /no native-turn capacity/);
});
