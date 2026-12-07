import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import type { AttemptRecord, ResolvedTarget } from '@native-ai/shared';
import type { DerivedTarget, UserPolicy } from '@native-ai/policy';
import type { CoordinatorDatabase } from '../src/index.ts';

import { assignmentAuthority, taskAuthority, workerRequest } from './canonical-fixtures.ts';
import { policyOf, targetsOf } from './database-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

export const AT = '2026-09-19T00:00:00.000Z';
/** When a send or a later check is asked; every change a test makes lands between AT and this. */
export const SEND_AT = '2026-09-19T00:00:10.000Z';
const LEASE_EXPIRES_AT = '2999-01-01T00:00:00.000Z';

/** Leases the send of `attemptId`, as the turn lifecycle does before its adapter preflight; settles any item before. */
export async function leaseSend(database: CoordinatorDatabase, attemptId: string): Promise<string> {
  for (;;) {
    const item = await database.claimNextQueue('test', AT, LEASE_EXPIRES_AT);
    assert.ok(item, `the send of ${attemptId} is not queued`);
    if (item.kind === 'send' && item.payload.attemptId === attemptId) return item.queueItemId;
    await database.finishQueue(item.queueItemId, 'done', AT);
  }
}

/**
 * Appends instruction `revision` to the task `task`, as the account-holder's next instruction does; with
 * `constraints`, the instruction narrows the task to them.
 */
export async function appendInstruction(
  database: CoordinatorDatabase,
  revision: number,
  at: string,
): Promise<void> {
  const task = await database.readTask('task');
  assert.ok(task);
  await database.appendInstruction({ ...task, instructionRevision: revision, updatedAt: at }, revision - 1, {
    instructionId: `instruction-${revision}`, taskId: 'task', revision, text: `instruction ${revision}`, createdAt: at,
  }, {
    eventId: `event-${revision}`, taskId: 'task', source: 'user', correlationId: `event-${revision}`,
    type: 'instruction', payload: {}, receivedAt: at,
  }, {
    queueItemId: `route-${revision}`, taskId: 'task', kind: 'route', urgency: 1, availableAt: at,
    leaseOwner: null, leaseExpiresAt: null, state: 'done', payload: {}, createdAt: at, updatedAt: at,
  });
}

export function target(suffix: string): ResolvedTarget {
  return {
    targetId: `provider/mode/model-${suffix}#provider_default`, surfaceId: `provider/mode/model-${suffix}`,
    key: {
      providerId: 'provider', accountBindingId: 'account', nativeModeId: `mode-${suffix}`,
      modelId: `model-${suffix}`, effortId: 'provider_default',
    },
  };
}

/** What a test changes in a reserved worker turn: its own fields, or its request's assignment and objective. */
type TurnChange = Partial<AttemptRecord> & { assignmentId?: string; objective?: string };

/**
 * One active task in a workspace of one account and, for each of `a` and `b`, a ready session on its own target and a
 * queued assignment bound to it. Every surface supports every operation. A worker turn reserved here is bound exactly
 * to its assignment and session, so its send goes ahead unless a test changes something.
 */
export async function openSendAuthority(
  t: TestContext,
  options: {
    instructionRevision?: number; targets?: DerivedTarget[]; policy?: UserPolicy;
  } = {},
) {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-send-authority-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await openCoordinatorDatabase({ userDataDir });
  t.after(() => database.close());
  const instructionRevision = options.instructionRevision ?? 1;
  const configured = options.policy ?? policyOf(['a', 'b']);
  if (!options.policy) configured.autonomy.max_parallel_native_turns = 8;
  await database.savePolicy(configured, 0, AT);
  offerTargets(database, options.targets ?? targetsOf(['a', 'b']));
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/tmp/workspace', additionalRootPaths: [], displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'account', accountGroupId: 'account' }],
  }, AT);
  await database.createTask(
    {
      ...taskAuthority(4),
      taskId: 'task', workspaceId: 'workspace', goal: 'task', instructionRevision,
      policyRevision: 1, state: 'active', remainingTurnBudget: 4, createdAt: AT, updatedAt: AT,
    },
    { instructionId: 'instruction-task', taskId: 'task', revision: instructionRevision, text: 'task', createdAt: AT },
    {
      eventId: 'event-task', taskId: 'task', source: 'user', correlationId: 'event-task', type: 'instruction',
      payload: {}, receivedAt: AT,
    },
    {
      queueItemId: 'route-task', taskId: 'task', kind: 'route', urgency: 1, availableAt: AT,
      leaseOwner: null, leaseExpiresAt: null, state: 'done', payload: {}, createdAt: AT, updatedAt: AT,
    },
  );
  for (const suffix of ['a', 'b']) {
    await database.putSession('workspace', {
      sessionId: `session-${suffix}`, controlRevision: 1, purpose: 'worker', requested: target(suffix),
      nativeLocator: `session-${suffix}`, observedModel: `model-${suffix}`,
      observedEffort: 'provider_default', evidence: 'control_observed', workspaceBindingIds: ['workspace'],
      state: 'ready', controllerInstanceId: 'controller', updatedAt: AT,
    });
    await database.putAssignment({
      ...assignmentAuthority(suffix),
      assignmentId: `assignment-${suffix}`, taskId: 'task', sessionId: `session-${suffix}`, objective: suffix,
      instructionRevision: 1, deliveryFingerprint: `fingerprint-${suffix}`,
      state: 'queued', createdAt: AT, updatedAt: AT,
    });
  }

  /** Reserves the worker turn of `suffix`'s assignment in `suffix`'s session, with `change` applied. */
  const reserve = (suffix: string, change: TurnChange = {}) => {
    const { assignmentId = `assignment-${suffix}`, objective = suffix, ...turn } = change;
    const attemptId = turn.attemptId ?? `attempt-${suffix}`;
    const attempt: AttemptRecord = {
      attemptId,
      request: workerRequest({
        attemptId, taskId: turn.taskId ?? 'task', assignmentId, instructionRevision, objective,
      }),
      taskId: 'task', sessionId: `session-${suffix}`,
      transport: 'fake', capacityPoolId: `pool-${suffix}`, policyRevision: 1,
      deliveryFingerprint: `fingerprint-${suffix}`,
      state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' },
      preparedAt: AT, updatedAt: AT, resultArtifactIds: [],
      ...turn,
    };
    return database.reserveDispatch({
      attempt,
      queueItem: {
        queueItemId: `send-${attemptId}`, taskId: 'task', kind: 'send', urgency: 1, availableAt: AT,
        leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: { attemptId }, createdAt: AT, updatedAt: AT,
      },
    });
  };

  /** A reserved turn whose send is leased and not begun: anything committed now lands during its preflight. */
  const prepared = async (suffix: string, change: TurnChange = {}) => {
    const { attemptId } = await reserve(suffix, change);
    const queueItemId = await leaseSend(database, attemptId);
    return { attemptId, send: () => database.beginAttemptSend(attemptId, queueItemId, SEND_AT) };
  };

  /** A turn of `suffix` sent and read as running, with its assignment running. */
  const running = async (suffix: string) => {
    const { attemptId, send } = await prepared(suffix);
    assert.equal((await send()).status, 'started');
    return database.updateAttempt(attemptId, {
      state: { delivery: 'acknowledged', turn: 'running', artifact: 'pending' }, updatedAt: SEND_AT,
    });
  };

  return { database, reserve, prepared, running };
}
