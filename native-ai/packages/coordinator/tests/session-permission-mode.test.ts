import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { everyOperation } from '@native-ai/shared';
import type { AttemptRecord, NativeSessionRecord, ResolvedTarget, SessionIdentity } from '@native-ai/shared';
import { CoordinatorDatabase, CoordinatorService } from '../src/index.ts';
import { validateRecordForWrite } from '../src/storage/validation/persisted-records.ts';

import { assignmentAuthority, taskAuthority, workerRequest } from './canonical-fixtures.ts';
import { targets, policy } from './database-test-support.ts';
import {
  targets as serviceTargets, sendDecision, FakeClock, FakeEndpoint, finishDecision, policy as servicePolicy,
  SequentialIds, TARGET,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

const at = '2026-09-19T00:00:00.000Z';
const target: ResolvedTarget = {
  targetId: 'provider/mode/model#provider_default', surfaceId: 'provider/mode/model',
  key: { providerId: 'provider', accountBindingId: 'account', nativeModeId: 'mode', modelId: 'model', effortId: 'provider_default' },
};
const session: NativeSessionRecord = {
  sessionId: 'session', controlRevision: 1, purpose: 'worker', requested: target,
  nativeLocator: 'native-session', observedModel: 'model', observedEffort: 'provider_default', evidence: 'control_observed',
  workspaceBindingIds: ['workspace'], state: 'ready',
  controllerInstanceId: 'controller', updatedAt: at,
};

/** Opens a database whose one session has a reserved, running turn `attempt`. */
async function runningTurn(userDataDir: string): Promise<CoordinatorDatabase> {
  const database = await openCoordinatorDatabase({ userDataDir });
  await database.savePolicy(policy(), 0, at);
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
    { ...taskAuthority(10), taskId: 'task', workspaceId: 'workspace', goal: 'work', instructionRevision: 1, policyRevision: 1,
      state: 'active', remainingTurnBudget: 10, createdAt: at, updatedAt: at },
    { instructionId: 'instruction', taskId: 'task', revision: 1, text: 'work', createdAt: at },
    { eventId: 'event', taskId: 'task', source: 'user', correlationId: 'event', type: 'instruction', payload: {}, receivedAt: at },
    { queueItemId: 'initial-route', taskId: 'task', kind: 'route', urgency: 1, availableAt: at,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {}, createdAt: at, updatedAt: at },
  );
  await database.claimNextQueue('setup', at, '2026-09-19T00:00:10.000Z');
  await database.finishQueue('initial-route', 'done', at);
  await database.putSession('workspace', session);
  await database.putAssignment({
    ...assignmentAuthority('mode'),
    assignmentId: 'assignment', taskId: 'task', sessionId: 'session', objective: 'work', instructionRevision: 1,
    deliveryFingerprint: 'fingerprint', state: 'queued', createdAt: at, updatedAt: at,
  });
  const attempt: AttemptRecord = {
    attemptId: 'attempt',
    request: workerRequest({
      attemptId: 'attempt', taskId: 'task', assignmentId: 'assignment', instructionRevision: 1, objective: 'work',
      inputArtifactIds: [],
    }),
    taskId: 'task', sessionId: 'session', transport: 'fake', capacityPoolId: 'pool',
    policyRevision: 1,
    deliveryFingerprint: 'fingerprint',
    state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' },
    preparedAt: at, updatedAt: at, resultArtifactIds: [],
  };
  await database.reserveDispatch({
    attempt, queueItem: { queueItemId: 'send', taskId: 'task', kind: 'send', urgency: 1, availableAt: at,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: { attemptId: 'attempt' }, createdAt: at, updatedAt: at },
  });
  assert.equal((await database.readActiveTurn('session'))?.attemptId, 'attempt');
  return database;
}

test('the permission mode a turn ran with is stored on its session and survives restart', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-permission-mode-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  let database = await runningTurn(userDataDir);

  await database.bindSessionObservation('session', 'attempt', {
    permissionMode: 'acceptEdits', controllerInstanceId: 'controller',
  }, '2026-09-19T00:00:01.000Z');
  assert.equal((await database.readSession('session'))?.permissionMode, 'acceptEdits');

  // A later observation that reports no mode (a restored attempt) keeps the recorded one.
  await database.bindSessionObservation('session', 'attempt', { locator: 'native-session' }, '2026-09-19T00:00:02.000Z');
  assert.equal((await database.readSession('session'))?.permissionMode, 'acceptEdits');

  // Only the session's active turn may record a mode, and a blank mode is refused.
  await assert.rejects(
    () => database.bindSessionObservation('session', 'attempt-other', { permissionMode: 'auto' }, '2026-09-19T00:00:03.000Z'),
    /not owned by the active turn/,
  );
  await assert.rejects(
    () => database.bindSessionObservation('session', 'attempt', { permissionMode: ' ' }, '2026-09-19T00:00:03.000Z'),
    /native permission mode is required/,
  );
  await database.bindSessionObservation('session', 'attempt', { permissionMode: 'auto' }, '2026-09-19T00:00:04.000Z');
  database.close();

  database = await openCoordinatorDatabase({ userDataDir });
  t.after(() => database.close());
  assert.equal((await database.readSession('session'))?.permissionMode, 'auto');
});

test('a stored session permission mode must be a nonempty string', () => {
  assert.doesNotThrow(() => validateRecordForWrite('native_sessions', { ...session, permissionMode: 'auto' }));
  assert.doesNotThrow(() => validateRecordForWrite('native_sessions', session), 'a session with no recorded mode is valid');
  for (const permissionMode of [7, null, '']) {
    assert.throws(
      () => validateRecordForWrite('native_sessions', { ...session, permissionMode }),
      /session\.permissionMode must be a non-empty string/,
    );
  }
});

test('the permission mode a native submission reports is recorded on the session that ran it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-permission-mode-service-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(servicePolicy(), 0);
  offerTargets(database, serviceTargets());
  const endpoint = new FakeEndpoint();
  endpoint.submittedPermissionMode = 'auto';
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'record the mode', artifactIds: [],
        }, input)
      : finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'permission-mode',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  await service.createTask({ workspaceId: 'workspace-1', goal: 'record the mode', agentFolder: '.' });
  await service.runUntilIdle();
  assert.equal((await database.listSessions('workspace-1'))[0]?.permissionMode, 'auto');
});

test('the model a turn\'s client reported running is its session\'s observed model, which a reattachment showing no model keeps',
  async (t) => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-observed-model-'));
    t.after(() => rm(userDataDir, { recursive: true, force: true }));
    const database = await runningTurn(userDataDir);
    t.after(() => database.close());

    await database.bindSessionObservation('session', 'attempt', { observedModel: 'claude-haiku-5-5' },
      '2026-09-19T00:00:01.000Z');
    assert.equal((await database.readSession('session'))?.observedModel, 'claude-haiku-5-5');
    // A later observation that reports no model keeps the reported one; only the session's active turn reports one.
    await database.bindSessionObservation('session', 'attempt', { locator: 'native-session' }, '2026-09-19T00:00:02.000Z');
    assert.equal((await database.readSession('session'))?.observedModel, 'claude-haiku-5-5');
    await assert.rejects(
      () => database.bindSessionObservation('session', 'attempt-other', { observedModel: 'other' },
        '2026-09-19T00:00:03.000Z'),
      /not owned by the active turn/,
    );

    // A reattachment records what the surface shows now: an official client, which shows no model, leaves the model its
    // turn reported, and a surface that shows one records it.
    const shown = (modelId: string | null): SessionIdentity => ({
      observed: { accountAlias: null, nativeModeId: 'mode', modelId, effortId: null },
      nativeLocator: 'native-session', evidence: 'control_observed',
    });
    let stored = (await database.readSession('session'))!;
    stored = await database.recordSessionReattachment('session', stored.updatedAt, 'controller', shown(null),
      '2026-09-19T00:00:04.000Z');
    assert.equal(stored.observedModel, 'claude-haiku-5-5');
    stored = await database.recordSessionReattachment('session', stored.updatedAt, 'controller', shown('shown-model'),
      '2026-09-19T00:00:05.000Z');
    assert.equal(stored.observedModel, 'shown-model');
  });

test('the model a native turn reports running replaces the model its session\'s opening showed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-observed-model-service-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(servicePolicy(), 0);
  offerTargets(database, serviceTargets());
  const endpoint = new FakeEndpoint();
  endpoint.submitAsRunning = true;
  endpoint.observedTurnModel = 'claude-haiku-5-5';
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'record the model', artifactIds: [],
        }, input)
      : finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'observed-model',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  await service.createTask({ workspaceId: 'workspace-1', goal: 'record the model', agentFolder: '.' });
  await service.runUntilIdle();
  const [session] = await database.listSessions('workspace-1');
  assert.equal(session?.observedModel, 'claude-haiku-5-5', 'its opening showed the model "model"');
});
