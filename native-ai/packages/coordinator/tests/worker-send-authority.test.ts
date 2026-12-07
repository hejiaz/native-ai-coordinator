import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { RevisionConflictError, type CoordinatorDatabase } from '../src/index.ts';
import { assignmentAuthority, workerRequest } from './canonical-fixtures.ts';
import { policyOf, targetsOf } from './database-test-support.ts';
import { appendInstruction, AT, openSendAuthority, SEND_AT, target } from './send-authority-support.ts';
import { nativeRouter } from './native-router-support.ts';
import { offerTargets } from './target-support.ts';

const CHANGED_AT = '2026-09-19T00:00:05.000Z';
const LEASED_UNTIL = '2026-09-19T01:00:00.000Z';

async function assertRefusedSend(
  database: CoordinatorDatabase,
  send: () => ReturnType<CoordinatorDatabase['beginAttemptSend']>,
  reason: RegExp,
): Promise<void> {
  const result = await send();
  assert.equal(result.status, 'rejected');
  assert.match(result.status === 'rejected' ? result.reason : '', reason);
  assert.equal((await database.readAttempt(result.attempt.attemptId))?.sendStartedAt, undefined);
  assert.equal((await database.readTask('task'))?.remainingTurnBudget, 4, 'a refused send spends no turn');
}

test('a worker turn keeps its instruction revision once, in its request, and its policy revision once', async (t) => {
  const { database, reserve } = await openSendAuthority(t);
  const reserved = await reserve('a');

  assert.equal(Object.hasOwn(reserved, 'instructionRevision'), false);
  assert.equal(reserved.request.instructionRevision, 1);
  assert.equal(reserved.policyRevision, 1);
  const sqlite = new DatabaseSync(database.databasePath, { readOnly: true });
  t.after(() => sqlite.close());
  const columns = sqlite.prepare('PRAGMA table_info(attempts)').all().map(({ name }) => name);
  assert.equal(columns.includes('instruction_revision'), false);
  assert.equal(columns.includes('policy_revision'), false);
});

test('a prepared worker turn bound to its assignment and session is sent', async (t) => {
  const { database, prepared } = await openSendAuthority(t);
  const { attemptId, send } = await prepared('a');

  assert.equal((await send()).status, 'started');
  assert.equal((await database.readAttempt(attemptId))?.sendStartedAt, SEND_AT);
});

test('a worker send is refused when what changed during its preflight leaves the turn unable to go', async (t) => {
  const changes: Record<string, [change: (database: CoordinatorDatabase) => Promise<unknown>, reason: RegExp]> = {
    // A cancel lands after the turn lifecycle's own check and before the send begins.
    cancellation: [
      (database) => database.requestSessionCancellation('session-a', CHANGED_AT),
      /cancellation was requested before send start/,
    ],
    'assignment cancelled': [
      async (database) => database.putAssignment({
        ...(await database.readAssignment('assignment-a'))!, state: 'cancelled', updatedAt: CHANGED_AT,
      }),
      /dispatch assignment is not queued/,
    ],
    // A turn that failed before its send gave its session back; a replayed send of it is never made.
    'turn failed': [
      (database) => database.updateAttempt('attempt-a', {
        state: { delivery: 'failed', turn: 'failed', artifact: 'not_expected' }, updatedAt: CHANGED_AT,
      }),
      /attempt delivery is failed/,
    ],
    'reported exhausted': [
      (database) => database.saveSubscriptionResource({
        resourceId: 'resource-a', providerId: 'provider', accountBindingId: 'account', quotaScopeId: 'account', quotaPoolId: 'provider/mode-a',
        revision: 1, state: 'fresh', ordinaryUsageAllowed: false,
        planLabel: 'Test', windows: [], source: 'local_ledger', confidence: 'derived',
        interactionImpact: 'out_of_band', observedAt: CHANGED_AT, expiresAt: '2026-09-19T01:00:00.000Z',
      }, 0),
      /no usage to spend: reported exhausted/,
    ],
  };
  for (const [kind, [change, reason]] of Object.entries(changes)) {
    await t.test(kind, async (t) => {
      const { database, prepared } = await openSendAuthority(t);
      const { send } = await prepared('a');
      await change(database);

      await assertRefusedSend(database, send, reason);
    });
  }
});

test('a worker send is refused once its account leaves the workspace', async (t) => {
  const { database, prepared } = await openSendAuthority(t);
  const { send } = await prepared('a');
  const { revision } = await database.readWorkspaceParticipation('workspace');
  await database.setWorkspaceAccountParticipation('workspace', [], revision, CHANGED_AT);

  await assertRefusedSend(database, send, /account group does not participate in this workspace/);
});

test('a worker send is refused once its target drops the turn\'s effort but still offers another', async (t) => {
  const offering = (effortIds: string[]) => targetsOf(['a', 'b']).map(({ entry }) =>
    ({ entry: { ...entry, effortIds } }));
  const { database, prepared } = await openSendAuthority(t, {
    targets: offering(['provider_default', 'high']), policy: policyOf(['a', 'b'], ['provider_default', 'high']),
  });
  const { send } = await prepared('a');
  offerTargets(database, offering(['high']));

  await assertRefusedSend(database, send, /native target is not eligible/);
});

// No turn is promised a file before it runs: the files a turn changes in its task's folder are found after it. So a
// target that cannot write to the workspace still takes a turn.
test('a turn is reserved and sent whether or not its target can write to the workspace', async (t) => {
  // Target a's package says it cannot write to the workspace.
  const unwritable = targetsOf(['a', 'b']).map(({ entry }) => ({
    entry: entry.surfaceId !== target('a').surfaceId ? entry : { ...entry, operations: {
      ...entry.operations, workspace_write: { support: 'unsupported' as const, evidence: 'policy_assessment' as const },
    } },
  }));
  await t.test('a turn is reserved and sent', async (t) => {
    const { prepared } = await openSendAuthority(t, { targets: unwritable });
    const { send } = await prepared('a');

    assert.equal((await send()).status, 'started');
  });
  await t.test('a turn is still sent once its target stops writing', async (t) => {
    const { database, prepared } = await openSendAuthority(t);
    const { send } = await prepared('a');
    offerTargets(database, unwritable);

    assert.equal((await send()).status, 'started');
  });
});

// A browser chat's adapter refuses a turn naming a file input before any send unless its target reads workspace files;
// planning holds a file input to that rule, and so does the send.
test('a turn that hands a file in is sent only while its target can read the workspace', async (t) => {
  // Target a's package says it cannot read the workspace.
  const unreadable = targetsOf(['a', 'b']).map(({ entry }) => ({
    entry: entry.surfaceId !== target('a').surfaceId ? entry : { ...entry, operations: {
      ...entry.operations, workspace_read: { support: 'unsupported' as const, evidence: 'policy_assessment' as const },
    } },
  }));
  const reading = {
    request: workerRequest({
      attemptId: 'attempt-a', taskId: 'task', assignmentId: 'assignment-a', instructionRevision: 1, objective: 'a',
      inputArtifactIds: ['artifact-input'], inputArtifactRevisions: { 'artifact-input': 'a'.repeat(64) },
    }),
  };
  await t.test('a turn handing a file in is refused where its send starts', async (t) => {
    const { database, prepared } = await openSendAuthority(t, { targets: unreadable });
    const { send } = await prepared('a', reading);

    await assertRefusedSend(database, send, /"workspace_read" is not supported/);
  });
  await t.test('a turn naming no file is reserved and sent', async (t) => {
    const { prepared } = await openSendAuthority(t, { targets: unreadable });
    const { send } = await prepared('a');

    assert.equal((await send()).status, 'started');
  });
  await t.test('a turn handing a file in is not sent once its target stops reading', async (t) => {
    const { database, prepared } = await openSendAuthority(t);
    const { send } = await prepared('a', reading);
    offerTargets(database, unreadable);

    await assertRefusedSend(database, send, /"workspace_read" is not supported/);
  });
});

test('a send never starts from a queue item that names another turn, or another task than the turn\'s', async (t) => {
  for (const [kind, item] of [
    ['another turn', { taskId: 'task', payload: { attemptId: 'attempt-b' } }],
    ['no task', { taskId: null, payload: { attemptId: 'attempt-a' } }],
  ] as const) {
    await t.test(kind, async (t) => {
      const { database, reserve } = await openSendAuthority(t);
      await reserve('a');
      await database.enqueue({
        queueItemId: 'send-foreign', kind: 'send', urgency: 2, availableAt: AT, leaseOwner: null, leaseExpiresAt: null,
        state: 'ready', createdAt: AT, updatedAt: AT, ...item,
      });
      const leased = await database.claimNextQueue('test', AT, '2999-01-01T00:00:00.000Z');
      assert.equal(leased?.queueItemId, 'send-foreign');

      await assert.rejects(() => database.beginAttemptSend('attempt-a', 'send-foreign', SEND_AT),
        /send queue payload identity changed/);
      assert.equal((await database.readAttempt('attempt-a'))?.sendStartedAt, undefined);
      assert.equal((await database.readTask('task'))?.remainingTurnBudget, 4, 'a refused send spends no turn');
    });
  }
});

test('a worker turn that disagrees with its assignment is never reserved', async (t) => {
  const changes: Record<string, [options: { instructionRevision?: number }, suffix: string, change: object]> = {
    'another delivery fingerprint': [{}, 'a', { deliveryFingerprint: 'fingerprint-other' }],
    // Session b's turn for the assignment bound to session a.
    'another session': [{}, 'b', {
      assignmentId: 'assignment-a', objective: 'a', deliveryFingerprint: 'fingerprint-a',
    }],
    // The task and its turn are on instruction 2; the assignment was made under instruction 1.
    'another instruction revision': [{ instructionRevision: 2 }, 'a', {}],
  };
  for (const [kind, [options, suffix, change]] of Object.entries(changes)) {
    await t.test(kind, async (t) => {
      const { database, reserve } = await openSendAuthority(t, options);

      await assert.rejects(() => reserve(suffix, change), /assignment is not bound to this turn/);
      assert.deepEqual(await database.listAttempts(), []);
    });
  }
});

test('a turn composed under its assignment\'s instruction is not sent once its task moved to another', async (t) => {
  const { database, prepared } = await openSendAuthority(t);
  const { send } = await prepared('a');
  // The new instruction fails the unsent turn, but its leased send is not dropped.
  await appendInstruction(database, 2, CHANGED_AT);

  await assertRefusedSend(database, send, /dispatch instruction revision changed/);
});

test('a turn reserved after its task moved to another instruction is cancelled at its send, and the task routes again',
  async (t) => {
    const { database, prepared } = await openSendAuthority(t);
    // The instruction lands while the turn is composed; where a turn is reserved, no instruction is compared.
    await appendInstruction(database, 2, CHANGED_AT);
    await database.enqueue({
      queueItemId: 'route-instruction-2', taskId: 'task', kind: 'route', urgency: 90, availableAt: CHANGED_AT,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {}, createdAt: CHANGED_AT, updatedAt: CHANGED_AT,
    });
    const { send } = await prepared('a');

    await assertRefusedSend(database, send, /dispatch instruction revision changed/);
    assert.equal((await database.readAssignment('assignment-a'))?.state, 'cancelled');
    assert.equal((await database.readTask('task'))?.state, 'active', 'nothing waits on the account-holder');
    assert.equal((await database.claimNextQueue('test', SEND_AT, '2999-01-01T00:00:00.000Z'))?.queueItemId,
      'route-instruction-2', 'the new instruction is routed');
  });

test('no second turn is reserved under a delivery fingerprint a turn already holds', async (t) => {
  const { database, reserve } = await openSendAuthority(t);
  await reserve('a');
  // Another assignment, in session b, that claims the same delivery.
  await database.putAssignment({
    ...assignmentAuthority('c'), assignmentId: 'assignment-c', taskId: 'task', sessionId: 'session-b',
    objective: 'c', instructionRevision: 1, deliveryFingerprint: 'fingerprint-a',
    state: 'queued', createdAt: AT, updatedAt: AT,
  });

  await assert.rejects(() => reserve('b', {
    assignmentId: 'assignment-c', objective: 'c', deliveryFingerprint: 'fingerprint-a',
  }), /UNIQUE/);
  assert.deepEqual((await database.listAttempts()).map(({ attemptId }) => attemptId), ['attempt-a']);
  assert.equal(await database.readActiveTurn('session-b'), null);
});

test('a turn composed under an earlier policy revision than the current one is refused at send', async (t) => {
  const { database, prepared } = await openSendAuthority(t);
  // The policy moved on to revision 2; the turn was composed under revision 1, the one its step was decided under.
  await database.savePolicy((await database.readPolicy())!.policy, 1, CHANGED_AT);
  const { send } = await prepared('a', { policyRevision: 1 });

  await assertRefusedSend(database, send, /the policy changed after it was decided, so it was not sent/);
});

test('a turn takes its lease only in a ready session', async (t) => {
  const { database, reserve } = await openSendAuthority(t);
  await database.closeSession('session-b', (await database.readSession('session-b'))!.updatedAt, CHANGED_AT);

  await assert.rejects(() => reserve('b'), /session is closed, not ready for a turn/);
  assert.equal(await database.readActiveTurn('session-b'), null);

  await database.putSession('workspace', {
    ...(await database.readSession('session-a'))!, sessionId: 'session-c', nativeLocator: 'session-c',
    state: 'disconnected',
  });
  await database.putAssignment({
    ...assignmentAuthority('c'), assignmentId: 'assignment-c', taskId: 'task', sessionId: 'session-c',
    objective: 'c', instructionRevision: 1, deliveryFingerprint: 'fingerprint-c',
    state: 'queued', createdAt: AT, updatedAt: AT,
  });
  await assert.rejects(() => reserve('c'), /session is disconnected, not ready for a turn/);
  assert.equal(await database.readTurn('attempt-c'), null);
  assert.equal(await database.pendingQueueCount(), 1, 'no send is queued: only the closed session\'s release waits');
});

test('a session whose sent turn still holds it is not closed', async (t) => {
  const { database, running } = await openSendAuthority(t);
  await running('a');
  const session = (await database.readSession('session-a'))!;

  await assert.rejects(() => database.closeSession('session-a', session.updatedAt, CHANGED_AT), (error) =>
    error instanceof RevisionConflictError &&
    error.message === 'session has unsettled delivery attempt-a and cannot be closed');
  assert.equal((await database.readSession('session-a'))?.state, 'ready');
  assert.equal((await database.readActiveTurn('session-a'))?.attemptId, 'attempt-a');
});

test('removing an account asks only the sessions whose turn holds them now, in that workspace, to stop', async (t) => {
  const { database, running } = await openSendAuthority(t);
  await running('a');
  const finished = await running('b');
  await database.updateAttempt(finished.attemptId, {
    state: { delivery: 'acknowledged', turn: 'completed', artifact: 'ready' }, updatedAt: SEND_AT,
  });
  await database.putWorkspace({
    workspaceId: 'workspace-2', rootPath: '/tmp/workspace-2', additionalRootPaths: [], displayName: 'Other',
    accountParticipation: [{ accountBindingId: 'account', accountGroupId: 'account' }],
  }, AT);
  const { revision } = await database.readWorkspaceParticipation('workspace-2');

  const elsewhere = await database.setWorkspaceAccountParticipationAndRequestCancellations(
    'workspace-2', [], revision, CHANGED_AT,
  );
  assert.deepEqual(elsewhere.cancellationResults, [], 'another workspace\'s turns go on');
  const disconnected = await database.revokeAccountWorkspaceAuthorityAndRequestCancellations('account', CHANGED_AT);
  assert.deepEqual(disconnected.cancellationResults, [{ sessionId: 'session-a', status: 'queued' }]);
});

test('an open of a session a turn still holds waits for that turn and touches nothing', async (t) => {
  const { database, reserve } = await openSendAuthority(t);
  await reserve('a');
  await database.enqueue({
    queueItemId: 'open-a', taskId: 'task', kind: 'open_session', urgency: 99, availableAt: AT, leaseOwner: null,
    leaseExpiresAt: null, state: 'ready', createdAt: AT, updatedAt: AT, payload: {
      purpose: 'worker', assignmentId: 'assignment-a', sessionId: 'session-a', inputArtifactIds: [],
      inputArtifactRevisions: {},
    },
  });
  const item = await database.claimNextQueue('test', AT, LEASED_UNTIL);
  assert.equal(item?.queueItemId, 'open-a');
  const unreachable = { resolve: async () => { throw new Error('the held session was touched'); } };
  const { opens } = nativeRouter({ database, endpointResolver: unreachable, instanceId: 'controller' });

  assert.equal(await opens.process(item!), true, 'the open is queued again');
  assert.equal((await database.readActiveTurn('session-a'))?.attemptId, 'attempt-a');
});
