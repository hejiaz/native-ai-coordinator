import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { everyOperation } from '@native-ai/shared';
import type {
  AttemptRecord,
  NativeSessionRecord,
  ResolvedTarget,
  RouterTurnRequest,
} from '@native-ai/shared';
import { ResourceBusyError, type RouterTurnRecord } from '../src/index.ts';
import { validateRecordForWrite } from '../src/storage/validation/persisted-records.ts';

import { assignmentAuthority, taskAuthority, workerRequest } from './canonical-fixtures.ts';
import { policy, targets, targetsOf, policyOf, writeTask } from './database-test-support.ts';
import { reserveRouterTurn, routerRequest } from './native-router-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

test('one live provider conversation has only one durable owner across workspaces', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-session-owner-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await openCoordinatorDatabase({ userDataDir });
  t.after(() => database.close());
  const at = '2026-09-19T00:00:00.000Z';
  for (const workspaceId of ['workspace:a', 'workspace:b']) {
    await database.putWorkspace({
      workspaceId, rootPath: `/tmp/${workspaceId}`, additionalRootPaths: [], displayName: workspaceId,
      accountParticipation: [{ accountBindingId: 'account', accountGroupId: 'account' }],
    }, at);
  }
  const target = {
    targetId: 'surface#default', surfaceId: 'surface', key: {
      providerId: 'provider', accountBindingId: 'account', nativeModeId: 'work',
      modelId: 'model', effortId: 'default',
    },
  };
  const session = (sessionId: string): NativeSessionRecord => ({
    sessionId, controlRevision: 1, purpose: 'worker', requested: target,
    nativeLocator: 'conversation:one', observedModel: 'model', observedEffort: 'default',
    evidence: 'control_observed', workspaceBindingIds: [sessionId === 'session:a' ? 'workspace:a' : 'workspace:b'],
    state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
  });
  await database.putSession('workspace:a', session('session:a'));
  await assert.rejects(
    () => database.putSession('workspace:b', session('session:b')),
    /UNIQUE constraint failed/,
  );
  await database.closeSession('session:a', at, '2026-09-19T00:00:01.000Z');
  await database.putSession('workspace:b', session('session:b'));
});

test('closing or reattaching an exact session is revision checked', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-session-close-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await openCoordinatorDatabase({ userDataDir });
  t.after(() => database.close());
  const at = '2026-09-19T00:00:00.000Z';
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/tmp/workspace', additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: 'account', accountGroupId: 'account' }],
  }, at);
  const session: NativeSessionRecord = {
    sessionId: 'session', controlRevision: 1, purpose: 'worker', requested: {
      targetId: 'surface#default', surfaceId: 'surface', key: {
        providerId: 'provider', accountBindingId: 'account', nativeModeId: 'work', modelId: 'model', effortId: 'default',
      },
    },
    nativeLocator: 'conversation', observedModel: 'model', observedEffort: 'default',
    evidence: 'control_observed', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
  };
  await database.putSession('workspace', session);
  const identity = {
    observed: { accountAlias: 'Renamed', nativeModeId: 'work', modelId: 'model', effortId: 'default' },
    nativeLocator: 'conversation', evidence: 'control_observed' as const,
  };
  const reattach = (expectedUpdatedAt: string) => database.recordSessionReattachment(
    session.sessionId, expectedUpdatedAt, 'relaunched', identity, '2026-09-19T00:00:01.000Z',
  );
  await assert.rejects(() => reattach('2026-09-18T23:59:59.000Z'), /session changed before controller reattachment/);
  assert.equal((await database.readSession(session.sessionId))?.controllerInstanceId, 'controller');
  const reattached = await reattach(at);
  assert.deepEqual([reattached.controllerInstanceId, reattached.observedAccountAlias], ['relaunched', 'Renamed']);
  await assert.rejects(
    () => database.closeSession(session.sessionId, at, '2026-09-19T00:00:02.000Z'),
    /revision conflict/,
  );
  const closed = await database.closeSession(session.sessionId, reattached.updatedAt, '2026-09-19T00:00:02.000Z');
  assert.equal(closed.state, 'closed');
  assert.equal(closed.updatedAt, '2026-09-19T00:00:02.000Z');
});

test('a turn holds its lease and its session alike until its turn state is final, whatever its delivery reads',
  async (t) => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-turn-final-'));
    t.after(() => rm(userDataDir, { recursive: true, force: true }));
    const database = await openCoordinatorDatabase({ userDataDir });
    t.after(() => database.close());
    const at = '2026-09-19T00:00:00.000Z';
    await database.savePolicy(policy(), 0, at);
    offerTargets(database, targets());
    await database.putWorkspace({
      workspaceId: 'workspace', rootPath: '/tmp/workspace', additionalRootPaths: [], displayName: 'Test',
      accountParticipation: [{ accountBindingId: 'account', accountGroupId: 'account' }],
    }, at);
    await database.createTask(
      { ...taskAuthority(10, 8), taskId: 'task', workspaceId: 'workspace', goal: 'hold', instructionRevision: 1,
        policyRevision: 1, state: 'active', remainingTurnBudget: 10, createdAt: at, updatedAt: at },
      { instructionId: 'instruction', taskId: 'task', revision: 1, text: 'hold', createdAt: at },
      { eventId: 'event', taskId: 'task', source: 'user', correlationId: 'event', type: 'instruction', payload: {},
        receivedAt: at },
      { queueItemId: 'route', taskId: 'task', kind: 'route', urgency: 1, availableAt: at, leaseOwner: null,
        leaseExpiresAt: null, state: 'done', payload: {}, createdAt: at, updatedAt: at },
    );
    const target: ResolvedTarget = {
      targetId: 'provider/mode/model#provider_default', surfaceId: 'provider/mode/model',
      key: { providerId: 'provider', accountBindingId: 'account', nativeModeId: 'mode', modelId: 'model',
        effortId: 'provider_default' },
    };
    await database.putSession('workspace', {
      sessionId: 'session', controlRevision: 1, purpose: 'worker', requested: target, nativeLocator: 'session',
      observedModel: 'model', observedEffort: 'provider_default', evidence: 'control_observed',
      workspaceBindingIds: ['workspace'], state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
    });
    await database.putAssignment({
      ...assignmentAuthority('held'), assignmentId: 'assignment', taskId: 'task', sessionId: 'session',
      objective: 'hold', instructionRevision: 1, deliveryFingerprint: 'fingerprint', state: 'queued',
      createdAt: at, updatedAt: at,
    });
    await database.reserveDispatch({
      attempt: {
        attemptId: 'attempt', taskId: 'task', sessionId: 'session', transport: 'fake', capacityPoolId: 'pool',
        request: workerRequest({
          attemptId: 'attempt', taskId: 'task', assignmentId: 'assignment', instructionRevision: 1, objective: 'hold',
          inputArtifactIds: [],
        }),
        policyRevision: 1, deliveryFingerprint: 'fingerprint',
        state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' },
        preparedAt: at, updatedAt: at, resultArtifactIds: [],
      },
      queueItem: { queueItemId: 'send', taskId: 'task', kind: 'send', urgency: 1, availableAt: at, leaseOwner: null,
        leaseExpiresAt: null, state: 'done', payload: { attemptId: 'attempt' }, createdAt: at, updatedAt: at },
    });

    // A delivery read as failed while the product's turn still runs: the turn has not ended.
    await database.updateAttempt('attempt', {
      state: { delivery: 'failed', turn: 'running', artifact: 'pending' }, updatedAt: at,
    });

    assert.equal((await database.readActiveTurn('session'))?.attemptId, 'attempt', 'the turn keeps its lease');
    assert.equal((await database.turnLeaseUsage()).all, 1, 'and its slot under the cap');
    await assert.rejects(() => database.closeSession('session', at, '2026-09-19T00:00:01.000Z'),
      /session has unsettled delivery attempt and cannot be closed/, 'and its session');
    // What the owner is offered reads the close's own rule: the refusal read is the reason the close gives.
    assert.deepEqual(await database.readSessionCloseRefusals(['session']),
      { session: 'session has unsettled delivery attempt and cannot be closed' });

    await database.updateAttempt('attempt', {
      state: { delivery: 'failed', turn: 'failed', artifact: 'unavailable' }, updatedAt: at,
    });
    assert.equal(await database.readActiveTurn('session'), null, 'a final turn state frees the lease');

    // Work queued for the session (a step that continues its chat) holds it as a turn does, with no turn running.
    await database.enqueue({
      queueItemId: 'continue', taskId: 'task', kind: 'open_session', urgency: 1, availableAt: at, leaseOwner: null,
      leaseExpiresAt: null, state: 'ready', payload: { sessionId: 'session' }, createdAt: at, updatedAt: at,
    });
    assert.deepEqual(await database.readSessionCloseRefusals(['session']),
      { session: 'session has queued work continue and cannot be closed' });
    await assert.rejects(() => database.closeSession('session', at, '2026-09-19T00:00:01.000Z'),
      /session has queued work continue and cannot be closed/);
    assert.equal((await database.claimNextQueue('worker', at, '2026-09-19T00:05:00.000Z'))?.queueItemId, 'continue');
    assert.deepEqual(await database.readSessionCloseRefusals(['session']),
      { session: 'session has queued work continue and cannot be closed' }, 'and while it is taken up');
    await database.finishQueue('continue', 'done', at);

    assert.deepEqual(await database.readSessionCloseRefusals(['session']), {}, 'nothing holds it now');
    assert.equal((await database.closeSession('session', at, '2026-09-19T00:00:01.000Z')).state, 'closed',
      'and the session');
  });

test('dispatch reservations serialize capacity pools', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-capacity-realms-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await openCoordinatorDatabase({ userDataDir });
  t.after(() => database.close());
  const at = '2026-09-19T00:00:00.000Z';
  const suffixes = ['first', 'same-pool', 'independent', 'router', 'beside-routers'];
  const roomyPolicy = policyOf(suffixes);
  roomyPolicy.autonomy.max_parallel_native_turns = 8;
  await database.savePolicy(roomyPolicy, 0, at);
  offerTargets(database, targetsOf(suffixes));
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/tmp/workspace', additionalRootPaths: [], displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'account', accountGroupId: 'account' }],
  }, at);
  // The task's seats leave the cap and pools to decide here.
  await database.createTask(
    {
      ...taskAuthority(20, 8),
      taskId: 'task', workspaceId: 'workspace', goal: 'coordinate turns', instructionRevision: 1,
      policyRevision: 1, state: 'active', remainingTurnBudget: 20, createdAt: at, updatedAt: at,
    },
    { instructionId: 'instruction', taskId: 'task', revision: 1, text: 'coordinate turns', createdAt: at },
    {
      eventId: 'event', taskId: 'task', source: 'user', correlationId: 'event', type: 'instruction',
      payload: {}, receivedAt: at,
    },
    {
      queueItemId: 'route', taskId: 'task', kind: 'route', urgency: 1, availableAt: at,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {}, createdAt: at, updatedAt: at,
    },
  );

  const target = (suffix: string): ResolvedTarget => ({
    targetId: `provider/mode/model-${suffix}#provider_default`, surfaceId: `provider/mode/model-${suffix}`,
    key: {
      providerId: 'provider', accountBindingId: 'account', nativeModeId: `mode-${suffix}`,
      modelId: `model-${suffix}`, effortId: 'provider_default',
    },
  });
  const reserve = async (
    suffix: string,
    capacityPoolId: string,
  ): Promise<AttemptRecord> => {
    const resolved = target(suffix);
    const sessionId = `session-${suffix}`;
    const assignmentId = `assignment-${suffix}`;
    const attemptId = `attempt-${suffix}`;
    if (!(await database.readSession(sessionId))) {
      await database.putSession('workspace', {
        sessionId, controlRevision: 1, purpose: 'worker', requested: resolved, nativeLocator: sessionId,
        observedModel: resolved.key.modelId, observedEffort: 'provider_default', evidence: 'control_observed',
        workspaceBindingIds: ['workspace'], state: 'ready',
        controllerInstanceId: 'controller', updatedAt: at,
      });
      await database.putAssignment({
        ...assignmentAuthority(suffix),
        assignmentId, taskId: 'task', sessionId, objective: suffix, instructionRevision: 1,
        deliveryFingerprint: `fingerprint-${suffix}`, state: 'queued',
        createdAt: at, updatedAt: at,
      });
    }
    const attempt: AttemptRecord = {
      attemptId,
      request: workerRequest({
        attemptId, taskId: 'task', assignmentId, instructionRevision: 1, objective: suffix,
        inputArtifactIds: [],
      }),
      taskId: 'task', sessionId, transport: 'fake', capacityPoolId,
      policyRevision: 1,
      deliveryFingerprint: `fingerprint-${suffix}`,
      state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' },
      preparedAt: at, updatedAt: at, resultArtifactIds: [],
    };
    return database.reserveDispatch({
      attempt,
      queueItem: {
        queueItemId: `send-${suffix}`, taskId: 'task', kind: 'send', urgency: 1, availableAt: at,
        leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: { attemptId }, createdAt: at, updatedAt: at,
      },
    });
  };
  await reserve('first', 'shared-pool');
  await assert.rejects(
    () => reserve('same-pool', 'shared-pool'),
    /capacity pool shared-pool is exhausted/,
    'the persisted pool id must constrain turns before the global cap is reached',
  );

  const cancellation = await database.requestSessionCancellation('session-first', '2026-09-19T00:00:01.000Z');
  assert.equal(cancellation.status, 'queued');
  await assert.rejects(
    () => reserve('same-pool', 'shared-pool'),
    /capacity pool shared-pool is exhausted/,
    'requesting cancellation must not release a resource lock before the turn is terminal',
  );
  await database.updateAttempt('attempt-first', {
    state: { delivery: 'failed', turn: 'failed', artifact: 'unavailable' },
    updatedAt: '2026-09-19T00:00:02.000Z',
    cancellation: {
      requestedAt: '2026-09-19T00:00:01.000Z', resultAt: '2026-09-19T00:00:02.000Z', status: 'acknowledged',
    },
  });
  await reserve('same-pool', 'shared-pool');

  await reserve('independent', 'independent-pool');
  assert.equal((await database.turnLeaseUsage()).all, 2, 'independent pools can run concurrently');

  const routerTarget = target('router');
  await database.beginRouting({
    routingRunId: 'router-run', taskId: 'task', inputRevision: 1, policyRevision: 1,
    payload: {}, at,
  });
  const routerSession: NativeSessionRecord = {
    sessionId: 'session-router', controlRevision: 1, purpose: 'router', routerTaskId: 'task', requested: routerTarget,
    nativeLocator: 'router', observedModel: routerTarget.key.modelId,
    observedEffort: 'provider_default', evidence: 'control_observed', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
  };
  await database.putSession('workspace', routerSession);
  const routerTurnRequest = (attemptId: string, taskId: string): RouterTurnRequest => ({
    ...routerRequest(attemptId), taskId, assignmentId: `router:${taskId}`,
  });
  const routerAttempt: RouterTurnRecord = {
    routingRunId: 'router-run', attemptId: 'attempt-router', taskId: 'task', sessionId: 'session-router',
    request: routerTurnRequest('attempt-router', 'task'),
    transport: 'fake', capacityPoolId: 'shared-pool',
    state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' }, preparedAt: at, updatedAt: at,
  };
  // A pool runs one router turn beside one worker turn, like a person with two chats open,
  // so a second task can route while the first one's worker is busy on the same account.
  await reserveRouterTurn(database, routerAttempt, routerSession);
  await assert.rejects(
    () => reserveRouterTurn(database, {
      ...routerAttempt, attemptId: 'attempt-router-again',
      request: { ...routerAttempt.request, attemptId: 'attempt-router-again' },
    }, routerSession),
    /session already has an active turn/,
    'a session holds one turn lease at a time',
  );
  assert.equal((await database.turnLeaseUsage()).all, 3, 'a router turn runs beside the pool\'s worker turn');

  await database.createTask(
    {
      ...taskAuthority(20),
      taskId: 'task-2', workspaceId: 'workspace', goal: 'route too', instructionRevision: 1,
      policyRevision: 1, state: 'active', remainingTurnBudget: 20, createdAt: at, updatedAt: at,
    },
    { instructionId: 'instruction-2', taskId: 'task-2', revision: 1, text: 'route too', createdAt: at },
    {
      eventId: 'event-2', taskId: 'task-2', source: 'user', correlationId: 'event-2', type: 'instruction',
      payload: {}, receivedAt: at,
    },
    {
      queueItemId: 'route-2', taskId: 'task-2', kind: 'route', urgency: 1, availableAt: at,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {}, createdAt: at, updatedAt: at,
    },
  );
  await database.beginRouting({
    routingRunId: 'router-run-2', taskId: 'task-2', inputRevision: 1, policyRevision: 1,
    payload: {}, at,
  });
  const secondSession: NativeSessionRecord = {
    ...routerSession, sessionId: 'session-router-2', routerTaskId: 'task-2', nativeLocator: 'router-2',
  };
  await database.putSession('workspace', secondSession);
  const secondRouter = {
    ...routerAttempt, routingRunId: 'router-run-2', attemptId: 'attempt-router-2', taskId: 'task-2',
    sessionId: 'session-router-2',
    request: routerTurnRequest('attempt-router-2', 'task-2'),
  };
  await assert.rejects(
    () => reserveRouterTurn(database, secondRouter, secondSession),
    /capacity pool shared-pool is exhausted for the router/,
    'a pool runs one router turn at a time',
  );
  const capPolicy = (await database.readPolicy())!;
  const capped = structuredClone(capPolicy.policy);
  capped.autonomy.max_parallel_native_turns = 3;
  await database.savePolicy(capped, capPolicy.revision, at);
  await assert.rejects(
    () => reserveRouterTurn(database, { ...secondRouter, capacityPoolId: 'router-independent-pool' }, secondSession),
    (error: unknown) => error instanceof ResourceBusyError
      && /no native-turn capacity is available for the router/.test(error.message),
    'a full cap makes a router wait like a worker, never fail',
  );
  assert.equal(await database.readActiveTurn('session-router-2'), null, 'a refused lease takes nothing');
  await database.savePolicy(capPolicy.policy, capPolicy.revision + 1, at);
  await reserveRouterTurn(database, { ...secondRouter, capacityPoolId: 'router-independent-pool' }, secondSession);
  assert.equal((await database.turnLeaseUsage()).all, 4, 'an independent router pool remains available');

  // Two worker and two router turns run. Router turns use up neither worker slots nor a pool's worker turn, but every
  // turn counts toward the cap.
  const current = (await database.readPolicy())!;
  const limited = structuredClone(current.policy);
  limited.autonomy.max_parallel_native_turns = 4;
  await database.savePolicy(limited, current.revision, at);
  await assert.rejects(
    () => reserve('beside-routers', 'router-independent-pool'),
    /no native-turn capacity is available/,
  );
  limited.autonomy.max_parallel_native_turns = 5;
  await database.savePolicy(limited, current.revision + 1, at);
  await reserve('beside-routers', 'router-independent-pool');
  assert.equal((await database.turnLeaseUsage()).all, 5, 'a worker turn runs beside the router turn holding its pool');

  // A lease is its turn's: it is released with the turn's final state, and the session record says nothing about it.
  // The session's surface stays held past the turn while its task runs (see session-tab-hold.test.ts).
  const releases = () => database['database'].prepare(
    "SELECT payload_json FROM queue_items WHERE kind='release_surface' AND payload_json->>'sessionId'='session-independent'",
  ).all().map((row) => JSON.parse(String(row.payload_json)) as unknown);
  const session = (await database.readSession('session-independent'))!;
  const held = (await database.readActiveTurn('session-independent'))!;
  assert.equal(held.attemptId, 'attempt-independent');
  await assert.rejects(() => database['write'](() => {
    database['updateAttemptSync']({ ...held, state: { ...held.state, delivery: 'failed', turn: 'failed' } });
    throw new Error('interrupted');
  }), /interrupted/);
  assert.equal((await database.readActiveTurn('session-independent'))?.attemptId, 'attempt-independent',
    'a rolled-back final state keeps the lease');
  await database.updateAttempt('attempt-independent', {
    state: { delivery: 'failed', turn: 'failed', artifact: 'unavailable' }, updatedAt: at,
  });
  assert.equal(await database.readActiveTurn('session-independent'), null, 'a failed send releases its lease');
  assert.deepEqual(releases(), [], 'the session of a running task stays held past its turn');
  assert.deepEqual(await database.readSession('session-independent'), session, 'no lease is written to the session');
  assert.equal((await database.turnLeaseUsage()).all, 4);
});

test('every persisted full canonical record is structurally validated before startup', async (t) => {
  const at = '2026-09-19T00:00:00.000Z';
  const target = {
    targetId: 'provider/mode/model#effort', surfaceId: 'provider/mode/model',
    key: { providerId: 'provider', accountBindingId: 'account', nativeModeId: 'mode', modelId: 'model', effortId: 'effort' },
  };
  const state = { delivery: 'prepared', turn: 'not_started', artifact: 'pending' };
  const request = workerRequest({
    attemptId: 'attempt', taskId: 'task', assignmentId: 'assignment', instructionRevision: 1,
    objective: 'work', inputArtifactIds: [],
  });
  const cases: Array<{ table: string; sql: string; values: unknown[]; error: RegExp }> = [
    {
      table: 'workspaces',
      sql: 'INSERT INTO workspaces VALUES (?, ?, ?, ?, ?)',
      values: ['workspace', '/workspace', JSON.stringify({
        workspaceId: 'workspace', rootPath: '/workspace', additionalRootPaths: [], displayName: 7,
        accountParticipation: [],
      }), at, at],
      error: /workspace\.displayName must be a non-empty string/,
    },
    {
      table: 'job_templates',
      sql: 'INSERT INTO job_templates VALUES (?, ?, ?, ?, ?, ?)',
      values: ['template', 'workspace', 1, JSON.stringify({
        version: 1, templateId: 'template', workspaceId: 'workspace', label: '', executable: '/bin/tool',
        executableSha256: 'a'.repeat(64), fixedArgs: [], allowUserArgs: false, timeoutMs: 1, revision: 1,
        createdAt: at, updatedAt: at,
      }), at, at],
      error: /job template\.label must be a non-empty string/,
    },
    {
      table: 'tasks',
      sql: `INSERT INTO tasks(
        task_id, workspace_id, state, instruction_revision, policy_revision,
        planning_preference_revision, control_revision, remaining_turn_budget, payload_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      values: ['task', 'workspace', 'active', 1, 1, 1, 1, 1, JSON.stringify({
        ...taskAuthority(1),
        taskId: 'task', workspaceId: 'workspace', goal: 'goal', instructionRevision: 1, policyRevision: 1,
        state: 'active', remainingTurnBudget: 1, constraints: { pinModels: [4] },
        createdAt: at, updatedAt: at,
      }), at, at],
      error: /task\.constraints\.pinModels/,
    },
    {
      table: 'instructions',
      sql: 'INSERT INTO instructions VALUES (?, ?, ?, ?, ?)',
      values: ['instruction', 'task', 1, JSON.stringify({
        instructionId: 'instruction', taskId: 'task', revision: 1, text: 9, createdAt: at,
      }), at],
      error: /instruction\.text/,
    },
    {
      table: 'native_sessions',
      sql: `INSERT INTO native_sessions(
        session_id, workspace_id, provider_id, account_binding_id, native_mode_id, native_locator,
        state, control_revision, payload_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      values: ['session', 'workspace', 'provider', 'account', 'mode', 'locator', 'ready', 1, JSON.stringify({
        sessionId: 'session', controlRevision: 1, purpose: 'worker', requested: target, nativeLocator: 'locator',
        observedModel: 8, observedEffort: null, evidence: 'control_observed', workspaceBindingIds: ['workspace'],
        state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
      }), at],
      error: /session\.observedModel/,
    },
    {
      table: 'assignments',
      sql: 'INSERT INTO assignments VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      values: ['assignment', 'task', 'session', 'queued', 1, JSON.stringify({
        ...assignmentAuthority('invalid-record'),
        assignmentId: 'assignment', taskId: 'task', sessionId: 'session', objective: 42,
        deliveryFingerprint: 'fingerprint', instructionRevision: 1,
        state: 'queued', createdAt: at, updatedAt: at,
      }), at, at],
      error: /assignment\.objective/,
    },
    {
      table: 'attempts',
      sql: `INSERT INTO attempts(
        attempt_id, kind, task_id, assignment_id, session_id, capacity_pool_id, delivery_fingerprint,
        delivery_state, turn_state, artifact_state, send_started_at, payload_json, prepared_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      values: ['attempt', 'worker', 'task', 'assignment', 'session', 'pool', 'fingerprint', 'prepared', 'not_started', 'pending',
        null, JSON.stringify({
          attemptId: 'attempt', request: { ...request, objective: 9 }, taskId: 'task',
          sessionId: 'session', transport: 'fake', capacityPoolId: 'pool',
          policyRevision: 1, deliveryFingerprint: 'fingerprint',
          state, preparedAt: at, updatedAt: at, resultArtifactIds: [],
        }), at, at],
      error: /attempt\.request\.objective must be a non-empty string/,
    },
    {
      table: 'attempts',
      sql: `INSERT INTO attempts(
        attempt_id, kind, task_id, assignment_id, session_id, capacity_pool_id, delivery_fingerprint,
        delivery_state, turn_state, artifact_state, send_started_at, payload_json, prepared_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      values: ['attempt', 'worker', 'task', 'assignment', 'session', 'pool', 'fingerprint', 'prepared', 'not_started', 'pending',
        null, JSON.stringify({
          attemptId: 'attempt', request: {
            requestKind: 'worker', attemptId: 'attempt', taskId: 'task', assignmentId: 'assignment', instructionRevision: 1,
            objective: 'unversioned work', inputArtifactIds: [],
          }, taskId: 'task', sessionId: 'session',
          transport: 'fake', capacityPoolId: 'pool',
          policyRevision: 1, deliveryFingerprint: 'fingerprint',
          state, preparedAt: at, updatedAt: at, resultArtifactIds: [],
        }), at, at],
      error: /attempt\.request\.version is required/,
    },
    {
      table: 'artifacts',
      sql: 'INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      values: ['artifact', 'task', 'assignment', 'workspace', 'writing', null, JSON.stringify({
        artifactId: 'artifact', workspaceId: 'workspace', relativePath: 5, readiness: 'writing',
        producerAttemptId: 'attempt', producerAssignmentId: 'assignment', provenance: 'native_write', accessMethod: 'live',
      }), at],
      error: /artifact\.relativePath must be a non-empty string/,
    },
    {
      table: 'outcomes',
      sql: 'INSERT INTO outcomes VALUES (?, ?, ?, ?, ?, ?)',
      values: ['outcome', 'assignment', 'attempt', 1, JSON.stringify({
        outcomeId: 'outcome', assignmentId: 'assignment', attemptId: 'attempt', instructionRevision: 1,
        reportedStatus: 'failed', conciseFinding: 'done', artifactIds: [], observedAt: at,
        disposition: 'incorporated',
      }), at],
      error: /outcome\.reportedStatus must be one of/,
    },
    {
      table: 'approvals',
      sql: 'INSERT INTO approvals VALUES (?, ?, ?, ?, ?)',
      values: ['approval', 'task', 'pending', JSON.stringify({
        approvalId: 'approval', taskId: 'task', routingRunId: 'routing', summary: 'unversioned approval',
        decision: 'pending',
      }), at],
      error: /approval\.version is required/,
    },
    {
      table: 'attempts',
      sql: `INSERT INTO attempts(
        attempt_id, kind, task_id, routing_run_id, session_id, capacity_pool_id,
        delivery_state, turn_state, artifact_state, send_started_at, payload_json, prepared_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      values: ['router-attempt', 'router', 'task', 'routing', 'session', 'pool',
        'prepared', 'not_started', 'pending', null, JSON.stringify({
          routingRunId: 'routing', attemptId: 'router-attempt', taskId: 'task', sessionId: 'session',
          request: { ...request, requestKind: 'router', attemptId: 'router-attempt', objective: null }, transport: 'fake', capacityPoolId: 'pool',
          state, preparedAt: at, updatedAt: at,
        }), at, at],
      error: /attempt\.request\.objective must be a non-empty string/,
    },
    {
      table: 'attempts',
      sql: `INSERT INTO attempts(
        attempt_id, kind, task_id, routing_run_id, session_id, capacity_pool_id,
        delivery_state, turn_state, artifact_state, send_started_at, payload_json, prepared_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      values: ['router-attempt', 'router', 'task', 'routing', 'session', 'pool',
        'prepared', 'not_started', 'pending', null, JSON.stringify({
          routingRunId: 'routing', attemptId: 'router-attempt', taskId: 'task', sessionId: 'session',
          request: { ...routerRequest('router-attempt'), taskId: 'task' }, transport: 'fake', capacityPoolId: 'pool',
          state, preparedAt: at, updatedAt: at,
        }), at, at],
      error: /attempt\.state\.artifact must be "not_expected"/,
    },
    {
      table: 'usage_records',
      sql: 'INSERT INTO usage_records VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      values: ['usage', 'task', 'attempt', 'provider', 'turn', 'reported', JSON.stringify({
        usageId: 'usage', taskId: 'task', attemptId: 'attempt', providerMeasurement: 'provider', units: 'tokens',
        value: 'many', scope: 'turn', observedAt: at, confidence: 'reported',
      }), at],
      error: /usage\.value must be a number of at least 0/,
    },
    {
      table: 'jobs',
      sql: 'INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      values: ['job', 'workspace', 'controller', 'starting', 1000, JSON.stringify({
        version: 1, jobId: 'job', workspaceId: 'workspace', ownerInstanceId: 'controller', executable: '/bin/tool',
        args: [], cwd: '/workspace', state: 'starting', timeoutMs: 1000, maxOutputBytesPerStream: 1000,
        createdAt: 'never', updatedAt: at, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
      }), 'never', at],
      error: /job\.createdAt must be a timestamp/,
    },
    {
      table: 'worktrees',
      sql: 'INSERT INTO worktrees VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      values: ['worktree', 'workspace', 'assignment', 'commit', 'active', JSON.stringify({
        worktreeId: 'worktree', workspaceId: 'workspace', assignmentId: 'assignment', rootPath: 4,
        baselineCommit: 'commit', state: 'active', createdAt: at, updatedAt: at,
      }), at, at],
      error: /worktree\.rootPath must be a non-empty string/,
    },
  ];

  for (const entry of cases) {
    const userDataDir = await mkdtemp(join(tmpdir(), `native-ai-invalid-${entry.table}-`));
    t.after(() => rm(userDataDir, { recursive: true, force: true }));
    const database = await openCoordinatorDatabase({ userDataDir });
    const databasePath = database.databasePath;
    database.close();
    const raw = new DatabaseSync(databasePath);
    raw.exec('PRAGMA foreign_keys=OFF');
    try {
      raw.prepare(entry.sql).run(...entry.values as never[]);
    } catch (error) {
      throw new Error(`${entry.table} fixture insertion failed`, { cause: error });
    }
    raw.close();
    await assert.rejects(() => openCoordinatorDatabase({ userDataDir }), entry.error, entry.table);
  }
});

test('canonical record write APIs reject malformed JavaScript before persistence', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-invalid-write-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await openCoordinatorDatabase({ userDataDir });
  t.after(() => database.close());
  const at = '2026-09-19T00:00:00.000Z';

  await assert.rejects(() => database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/workspace', additionalRootPaths: [''], displayName: 'Workspace',
    accountParticipation: [],
  }), /workspace\.additionalRootPaths\[0\]/);
  assert.deepEqual(await database.listWorkspaces(), []);

  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/workspace', additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [],
  }, at);
  await assert.rejects(() => database.createTask(
    {
      ...taskAuthority(1),
      taskId: 'task', workspaceId: 'workspace', goal: 'goal', instructionRevision: 1, policyRevision: 0,
      state: 'active', remainingTurnBudget: -1, createdAt: at, updatedAt: at,
    },
    { instructionId: 'instruction', taskId: 'task', revision: 1, text: 'work', createdAt: at },
    { eventId: 'event', taskId: 'task', source: 'user', correlationId: 'event', type: 'instruction', payload: {}, receivedAt: at },
    { queueItemId: 'queue', taskId: 'task', kind: 'route', urgency: 1, availableAt: at,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {}, createdAt: at, updatedAt: at },
  ), /task\.remainingTurnBudget/);
  assert.deepEqual(await database.listTasks(), []);
});

test('canonical durable records require every current authority and provenance field', () => {
  const at = '2026-09-19T00:00:00.000Z';
  const target = {
    targetId: 'provider/mode/model#effort', surfaceId: 'provider/mode/model',
    key: { providerId: 'provider', accountBindingId: 'account', nativeModeId: 'mode', modelId: 'model', effortId: 'effort' },
  };
  const planningPreferences = {
    planner: null,
    maxConcurrentWorkers: 1,
    preferredTargetIds: [], excludedTargetIds: [], maxNativeTurns: 4,
    allowance: { unknownBehavior: 'allow_with_local_budget' as const, reservePercent: 10 },
  };
  const task = {
    taskId: 'task', workspaceId: 'workspace', controlRevision: 1, goal: 'goal', instructionRevision: 1,
    policyRevision: 1, state: 'active', remainingTurnBudget: 4, agentFolder: '.',
    planningPreferences, planningPreferenceRevision: 1, createdAt: at, updatedAt: at,
  };
  const session = {
    sessionId: 'session', controlRevision: 1, purpose: 'worker', requested: target,
    nativeLocator: 'native', observedModel: 'model', observedEffort: 'effort',
    evidence: 'control_observed', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
  };
  const assignment = {
    assignmentId: 'assignment', taskId: 'task', sessionId: 'session', objective: 'work',
    deliveryFingerprint: 'fingerprint', instructionRevision: 1,
    planning: {
      decisionId: 'route', actionId: 'action',
    }, state: 'queued', createdAt: at, updatedAt: at,
  };
  const attempt = {
    attemptId: 'attempt', request: workerRequest({
      attemptId: 'attempt', taskId: 'task', assignmentId: 'assignment', instructionRevision: 1,
      objective: 'work', inputArtifactIds: [],
    }), taskId: 'task', sessionId: 'session', transport: 'fake', capacityPoolId: 'pool', policyRevision: 1,
    deliveryFingerprint: 'fingerprint',
    state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' },
    preparedAt: at, updatedAt: at, resultArtifactIds: [],
  };
  const outcome = {
    outcomeId: 'outcome', assignmentId: 'assignment', attemptId: 'attempt', instructionRevision: 1,
    reportedStatus: 'completed', conciseFinding: 'done', artifactIds: [], observedAt: at,
    disposition: 'incorporated',
  };
  const omit = (value: Record<string, unknown>, field: string) => {
    const copy = { ...value };
    delete copy[field];
    return copy;
  };

  for (const field of ['controlRevision', 'planningPreferences', 'planningPreferenceRevision']) {
    assert.throws(() => validateRecordForWrite('tasks', omit(task, field)), new RegExp(field));
  }
  assert.throws(() => validateRecordForWrite('native_sessions', omit(session, 'controlRevision')), /controlRevision/);
  for (const field of ['planning']) {
    assert.throws(() => validateRecordForWrite('assignments', omit(assignment, field)), new RegExp(field));
  }
  assert.throws(() => validateRecordForWrite('attempts', omit(attempt, 'policyRevision')), /policyRevision/);
  // A turn pins its policy revision, and its instruction revision once, in its request; nothing else.
  for (const field of [
    'instructionRevision', 'catalogRevision', 'planningPreferenceRevision', 'resourceRevision',
    'requiredGrantRevisions',
  ]) {
    assert.throws(
      () => validateRecordForWrite('attempts', { ...attempt, [field]: 1 }),
      new RegExp(`${field} is not recognized`),
    );
  }
  assert.throws(() => validateRecordForWrite('outcomes', omit(outcome, 'disposition')), /disposition/);

  // A session must have an owning workspace binding.
  assert.throws(
    () => validateRecordForWrite('native_sessions', { ...session, workspaceBindingIds: [] }),
    /workspaceBindingIds must bind exactly one workspace/,
  );
  // Session affinity is subordinate to the data boundary: a native session binds
  // exactly one workspace. A second binding would let a session that already holds one workspace's data be
  // reused for another workspace's task, relabeling a private session as clean context. Fail closed.
  assert.throws(
    () => validateRecordForWrite('native_sessions', {
      ...session, workspaceBindingIds: ['workspace', 'workspace:other'],
    }),
    /workspaceBindingIds must bind exactly one workspace/,
  );
  // An unregistered table name must fail closed: canonical dispatch has no validator for it and must
  // never silently accept an unvalidated record.
  assert.throws(
    () => validateRecordForWrite('unregistered_table', { anything: 1 }),
    /persisted record validator is missing/,
  );
});

test('restart recovery reads every unsettled attempt again and never sends one itself', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-recovery-kind-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const at = '2026-09-19T00:00:00.000Z';
  const target: ResolvedTarget = {
    targetId: 'provider/mode/model#provider_default', surfaceId: 'provider/mode/model',
    key: { providerId: 'provider', accountBindingId: 'account', nativeModeId: 'mode', modelId: 'model', effortId: 'provider_default' },
  };
  let database = await openCoordinatorDatabase({ userDataDir });
  const configured = policy();
  configured.autonomy.max_parallel_native_turns = 5;
  await database.savePolicy(configured, 0, at);
  const activeCatalog = targets();
  const supported = new Set(['create', 'attach', 'submit', 'observe', 'collect', 'workspace_write']);
  activeCatalog[0]!.entry = {
    ...activeCatalog[0]!.entry,
    operations: everyOperation((operation) => ({
      support: supported.has(operation) ? 'supported' as const : 'unknown' as const,
      evidence: 'policy_assessment' as const,
    })),
  };
  offerTargets(database, activeCatalog);
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/tmp/workspace', additionalRootPaths: [], displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'account', accountGroupId: 'account' }],
  }, at);
  await database.createTask(
    { ...taskAuthority(10, 8), taskId: 'task', workspaceId: 'workspace', goal: 'recover', instructionRevision: 1, policyRevision: 1,
      state: 'active', remainingTurnBudget: 10, createdAt: at, updatedAt: at },
    { instructionId: 'instruction', taskId: 'task', revision: 1, text: 'recover', createdAt: at },
    { eventId: 'event', taskId: 'task', source: 'user', correlationId: 'event', type: 'instruction', payload: {}, receivedAt: at },
    { queueItemId: 'initial-route', taskId: 'task', kind: 'route', urgency: 1, availableAt: at,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {}, createdAt: at, updatedAt: at },
  );
  const route = await database.claimNextQueue('setup', at, '2026-09-19T00:00:10.000Z');
  assert.equal(route?.kind, 'route');
  await database.finishQueue('initial-route', 'done', at);

  for (const suffix of ['marked', 'unmarked', 'completed', 'failed']) {
    const sessionId = `session-${suffix}`;
    const assignmentId = `assignment-${suffix}`;
    const attemptId = `attempt-${suffix}`;
    await database.putSession('workspace', {
      sessionId, controlRevision: 1, purpose: 'worker', requested: target, nativeLocator: sessionId,
      observedModel: 'model', observedEffort: 'provider_default', evidence: 'control_observed',
      workspaceBindingIds: ['workspace'], state: 'ready',
      controllerInstanceId: 'controller-before-restart', updatedAt: at,
    });
    await database.putAssignment({
      ...assignmentAuthority(suffix),
      assignmentId, taskId: 'task', sessionId, objective: suffix, instructionRevision: 1,
      deliveryFingerprint: `fingerprint-${suffix}`,
      state: 'queued', createdAt: at, updatedAt: at,
    });
    const attempt: AttemptRecord = {
      attemptId,
      request: workerRequest({
        attemptId, taskId: 'task', assignmentId, instructionRevision: 1, objective: suffix, inputArtifactIds: [],
      }),
      taskId: 'task', sessionId, transport: 'fake', capacityPoolId: `fake-${suffix}`,
      policyRevision: 1,
      deliveryFingerprint: `fingerprint-${suffix}`,
      state: { delivery: 'prepared', turn: 'not_started', artifact: suffix === 'completed' ? 'pending' : 'not_expected' },
      preparedAt: at, updatedAt: at, resultArtifactIds: [],
    };
    await database.reserveDispatch({
      attempt, queueItem: { queueItemId: `original-${suffix}`, taskId: 'task', kind: 'send', urgency: 1, availableAt: at,
        leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: { attemptId }, createdAt: at, updatedAt: at },
    });
    assert.equal((await database.readActiveTurn(sessionId))?.attemptId, attemptId);
    const original = await database.claimNextQueue('setup', at, '2026-09-19T00:00:10.000Z');
    assert.equal(original?.queueItemId, `original-${suffix}`);
  }
  await database.putSession('workspace', {
    sessionId: 'session-overflow', controlRevision: 1, purpose: 'worker', requested: target,
    nativeLocator: 'session-overflow',
    observedModel: 'model', observedEffort: 'provider_default', evidence: 'control_observed',
    workspaceBindingIds: ['workspace'], state: 'ready',
    controllerInstanceId: 'controller-before-restart', updatedAt: at,
  });
  await database.putAssignment({
    ...assignmentAuthority('overflow'),
    assignmentId: 'assignment-overflow', taskId: 'task', sessionId: 'session-overflow', objective: 'overflow',
    deliveryFingerprint: 'fingerprint-overflow', instructionRevision: 1,
    state: 'queued', createdAt: at, updatedAt: at,
  });
  const template = await database.readAttempt('attempt-marked');
  assert.ok(template);
  const overflow: AttemptRecord = {
    ...template,
    attemptId: 'attempt-overflow', sessionId: 'session-overflow',
    request: { ...template.request, attemptId: 'attempt-overflow', assignmentId: 'assignment-overflow' },
    deliveryFingerprint: 'fingerprint-overflow', capacityPoolId: 'fake-overflow',
  };
  await assert.rejects(() => database.reserveDispatch({
    attempt: overflow, queueItem: { queueItemId: 'overflow-send', taskId: 'task', kind: 'send', urgency: 1, availableAt: at,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: { attemptId: overflow.attemptId }, createdAt: at, updatedAt: at },
  }), /capacity/);
  assert.equal(await database.readAttempt('attempt-overflow'), null);
  assert.equal((await database.beginAttemptSend(
    'attempt-marked', 'original-marked', '2026-09-19T00:00:01.000Z',
  )).status, 'started');
  // A send that may already have reached the product is observed, never delivered twice.
  await assert.rejects(database.beginAttemptSend(
    'attempt-marked', 'original-marked', '2026-09-19T00:00:02.000Z',
  ), /observe instead of resending/);
  const marked = await database.readAttempt('attempt-marked');
  assert.deepEqual([marked?.sendStartedAt, marked?.state.delivery], ['2026-09-19T00:00:01.000Z', 'unknown']);
  await database.finishQueue('original-marked', 'done', '2026-09-19T00:00:01.000Z');
  assert.equal((await database.beginAttemptSend(
    'attempt-completed', 'original-completed', '2026-09-19T00:00:02.000Z',
  )).status, 'started');
  await database.updateAttempt('attempt-completed', {
    state: { delivery: 'acknowledged', turn: 'completed', artifact: 'pending' },
    updatedAt: '2026-09-19T00:00:03.000Z',
  });
  await database.finishQueue('original-completed', 'done', '2026-09-19T00:00:03.000Z');
  assert.equal((await database.beginAttemptSend(
    'attempt-failed', 'original-failed', '2026-09-19T00:00:02.000Z',
  )).status, 'started');
  await database.updateAttempt('attempt-failed', {
    state: { delivery: 'acknowledged', turn: 'failed', artifact: 'unavailable' },
    updatedAt: '2026-09-19T00:00:03.000Z', ambiguityReason: 'native failure',
  });
  await database.finishQueue('original-failed', 'done', '2026-09-19T00:00:03.000Z');
  await database.finishQueue('original-unmarked', 'done', '2026-09-19T00:00:03.000Z');
  await database.enqueue({
    queueItemId: 'existing-observe-marked', taskId: 'task', kind: 'observe', urgency: 80,
    availableAt: '2026-09-19T00:00:04.000Z', leaseOwner: null, leaseExpiresAt: null, state: 'ready',
    payload: { attemptId: 'attempt-marked' }, createdAt: '2026-09-19T00:00:04.000Z', updatedAt: '2026-09-19T00:00:04.000Z',
  });
  database.close();

  database = await openCoordinatorDatabase({ userDataDir });
  t.after(() => database.close());
  await database.recover('2026-09-19T00:01:00.000Z', 'recovering-instance');
  const recoveredKinds: Record<string, string[]> = {};
  for (let i = 0; i < 4; i++) {
    const item = await database.claimNextQueue('controller-after-restart', '2026-09-19T00:01:00.000Z', '2026-09-19T00:02:00.000Z');
    assert.ok(item);
    const recoveredAttemptId = String(item.payload.attemptId);
    (recoveredKinds[recoveredAttemptId] ??= []).push(item.kind);
    await database.finishQueue(item.queueItemId, 'done', '2026-09-19T00:01:01.000Z');
  }
  assert.deepEqual(recoveredKinds, {
    'attempt-completed': ['reconcile'],
    'attempt-failed': ['reconcile'],
    'attempt-marked': ['observe'],
    'attempt-unmarked': ['reconcile'],
  }, 'a turn already queued to be read is read now; every other unsettled turn is reconciled by its stored phase');

  // The pre-crash observe item above proves deduplication. Once it is consumed, the durable send marker
  // must still prevent recovery from ever classifying this unresolved turn as safe to submit again, and every
  // later restart recovers every still-unresolved attempt again.
  const drain = async (at: string, leaseUntil: string) => {
    const kinds: Record<string, string> = {};
    for (let item; (item = await database.claimNextQueue('controller-after-restart', at, leaseUntil));) {
      if (item.kind !== 'release_surface') kinds[String(item.payload.attemptId)] = item.kind;
      await database.finishQueue(item.queueItemId, 'done', at);
    }
    return kinds;
  };
  const unresolved = {
    'attempt-completed': 'reconcile', 'attempt-failed': 'reconcile',
    'attempt-marked': 'reconcile', 'attempt-unmarked': 'reconcile',
  };
  await database.recover('2026-09-19T00:01:30.000Z', 'recovering-instance');
  assert.deepEqual(await drain('2026-09-19T00:01:30.000Z', '2026-09-19T00:02:30.000Z'), unresolved,
    'a durable send marker can never recover as a fresh send');
  await database.recover('2026-09-19T00:01:40.000Z', 'recovering-instance');
  assert.deepEqual(await drain('2026-09-19T00:01:40.000Z', '2026-09-19T00:02:40.000Z'), unresolved);

  const firstOutcome = {
    outcomeId: 'outcome-first', assignmentId: 'assignment-completed', attemptId: 'attempt-completed',
    instructionRevision: 1, reportedStatus: 'completed' as const, conciseFinding: 'done',
    artifactIds: ['artifact-completed'], observedAt: '2026-09-19T00:01:02.000Z',
  };
  const routeItem = {
    queueItemId: 'route-after-outcome', taskId: 'task', kind: 'route' as const, urgency: 70,
    availableAt: firstOutcome.observedAt, leaseOwner: null, leaseExpiresAt: null, state: 'ready' as const,
    payload: { reason: 'result_ready' }, createdAt: firstOutcome.observedAt, updatedAt: firstOutcome.observedAt,
  };
  // Queued work other than the release of a session's surface.
  const taskWork = () => database['database'].prepare(
    "SELECT kind FROM queue_items WHERE state IN ('ready','leased') AND kind != 'release_surface'",
  ).all().map(({ kind }) => kind);
  const completedAssignment = await database.readAssignment('assignment-completed');
  assert.ok(completedAssignment);
  completedAssignment.state = 'completed';
  completedAssignment.updatedAt = firstOutcome.observedAt;
  await assert.rejects(() => database.recordOutcome(
    { ...firstOutcome, outcomeId: 'outcome-misbound', attemptId: 'attempt-marked' },
    completedAssignment,
  ), /attempt.*assignment|bound/);
  await database.recordOutcome(firstOutcome, completedAssignment, routeItem);
  assert.equal((await database.readAssignment('assignment-completed'))?.state, 'completed');
  await assert.rejects(() => database.recordOutcome(
    { ...firstOutcome, outcomeId: 'outcome-duplicate' }, completedAssignment, {
    ...routeItem, queueItemId: 'duplicate-route-after-outcome',
    }), /conflicts/);
  assert.equal((await database.listOutcomes('task')).length, 1);
  assert.equal(await database.pendingQueueCount(), 1, 'duplicate outcome replay must not enqueue another route');

  const stoppedTask = await database.readTask('task');
  assert.ok(stoppedTask);
  stoppedTask.instructionRevision = 2;
  stoppedTask.updatedAt = '2026-09-19T00:01:02.500Z';
  await database.appendInstruction(stoppedTask, 1, {
    instructionId: 'instruction:two', taskId: 'task', revision: 2,
    text: 'newer instruction', createdAt: stoppedTask.updatedAt,
  }, {
    eventId: 'event:two', taskId: 'task', source: 'user', correlationId: 'event:two',
    type: 'instruction', payload: {}, receivedAt: stoppedTask.updatedAt,
  }, {
    ...routeItem, queueItemId: 'route-for-instruction-two', urgency: 100,
    availableAt: stoppedTask.updatedAt, createdAt: stoppedTask.updatedAt, updatedAt: stoppedTask.updatedAt,
  });
  const instructionRoute = await database.claimNextQueue(
    'instruction-update', stoppedTask.updatedAt, '2026-09-19T00:01:12.500Z',
  );
  assert.equal(instructionRoute?.queueItemId, 'route-for-instruction-two');
  // The newer instruction's route asked its planner, which was shown every pending event.
  const routeTwo = await database.beginRouting({
    routingRunId: 'route-two', taskId: 'task', inputRevision: 2, policyRevision: stoppedTask.policyRevision,
    payload: {}, at: stoppedTask.updatedAt,
  });
  const shown = routeTwo?.payload.triggerEventIds as string[];
  assert.ok(shown.includes('event:two'));
  await database.finishRouting('route-two', 'completed', {}, stoppedTask.updatedAt, shown);
  await database.finishQueue('route-for-instruction-two', 'done', stoppedTask.updatedAt);
  const supersededAssignment = await database.readAssignment('assignment-unmarked');
  assert.ok(supersededAssignment);
  supersededAssignment.state = 'blocked';
  supersededAssignment.updatedAt = stoppedTask.updatedAt;
  await database.recordOutcome({
    outcomeId: 'outcome-superseded', assignmentId: supersededAssignment.assignmentId,
    attemptId: 'attempt-unmarked', instructionRevision: 1, reportedStatus: 'blocked',
    conciseFinding: 'older instruction result', artifactIds: [], observedAt: stoppedTask.updatedAt,
  }, supersededAssignment, {
    ...routeItem, queueItemId: 'route-after-superseded', availableAt: stoppedTask.updatedAt,
    createdAt: stoppedTask.updatedAt, updatedAt: stoppedTask.updatedAt,
  });
  const supersededOutcome = (await database.listOutcomes('task')).find(
    ({ outcomeId }) => outcomeId === 'outcome-superseded',
  );
  assert.equal(supersededOutcome?.disposition, 'superseded');
  assert.deepEqual(taskWork(), [],
    'a superseded outcome enqueues no more task work once the planner was shown every pending event');

  stoppedTask.state = 'stopped';
  stoppedTask.updatedAt = '2026-09-19T00:01:03.000Z';
  stoppedTask.stoppedAt = stoppedTask.updatedAt;
  stoppedTask.queuedStepsCancelled = 0;
  await writeTask(database, stoppedTask);
  const failedAssignment = await database.readAssignment('assignment-failed');
  assert.ok(failedAssignment);
  failedAssignment.state = 'blocked';
  failedAssignment.updatedAt = stoppedTask.updatedAt;
  await database.recordOutcome({
    outcomeId: 'outcome-after-stop', assignmentId: failedAssignment.assignmentId,
    attemptId: 'attempt-failed', instructionRevision: 1, reportedStatus: 'blocked',
    conciseFinding: 'arrived after Stop', artifactIds: [], observedAt: stoppedTask.updatedAt,
  }, failedAssignment, {
    ...routeItem, queueItemId: 'route-after-stop', availableAt: stoppedTask.updatedAt,
    createdAt: stoppedTask.updatedAt, updatedAt: stoppedTask.updatedAt,
  });
  const stoppedOutcome = (await database.listOutcomes('task')).find(
    ({ outcomeId }) => outcomeId === 'outcome-after-stop',
  );
  assert.equal(stoppedOutcome?.disposition, 'late', 'the atomic task state owns outcome disposition');
  assert.deepEqual(taskWork(), [], 'a late outcome cannot enqueue more task work');
});
