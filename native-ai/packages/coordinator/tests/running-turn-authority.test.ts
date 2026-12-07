import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import {
  PENDING_NATIVE_LOCATOR,
  type AssignmentRecord,
  type AttemptRecord,
  type NativeSessionRecord,
} from '@native-ai/shared';
import type { DerivedTarget } from '@native-ai/policy';
import { RevisionConflictError, type CoordinatorDatabase } from '../src/index.ts';

import { assignmentAuthority } from './canonical-fixtures.ts';
import { targetsOf, writeTask } from './database-test-support.ts';
import { AT, appendInstruction, openSendAuthority, target } from './send-authority-support.ts';

const CHANGED_AT = '2026-09-19T00:00:20.000Z';
const LATER = '2026-09-19T00:00:30.000Z';

/** Changes after which the turn may no longer act: a new policy, a paused task, its account leaving the workspace. */
const AUTHORITY_CHANGES: Record<string, (database: CoordinatorDatabase) => Promise<unknown>> = {
  policy: async (database) => database.savePolicy((await database.readPolicy())!.policy, 1, CHANGED_AT),
  pause: async (database) => writeTask(database, {
    ...(await database.readTask('task'))!, state: 'paused', pauseReason: 'you paused it', updatedAt: CHANGED_AT,
  }),
  participation: async (database) => database.setWorkspaceAccountParticipation(
    'workspace', [], (await database.readWorkspaceParticipation('workspace')).revision, CHANGED_AT,
  ),
};

test('a running turn\'s local tool call is refused once its turn is cancelled or its assignment settled', async (t) => {
  const changes: Record<string, (database: CoordinatorDatabase, attempt: AttemptRecord) => Promise<unknown>> = {
    cancellation: (database) => database.requestSessionCancellation('session-a', CHANGED_AT),
    ...Object.fromEntries((['blocked', 'cancelled'] as const).map((state) => [
      `assignment ${state}`,
      async (database: CoordinatorDatabase, attempt: AttemptRecord) => database.putAssignment({
        ...(await database.readAssignment(attempt.request.assignmentId))!, state, updatedAt: CHANGED_AT,
      }),
    ])),
  };
  for (const [kind, change] of Object.entries(changes)) {
    await t.test(kind, async (t) => {
      const { database, running } = await openSendAuthority(t);
      const attempt = await running('a');
      assert.equal((await database.requireOngoingAttemptAuthority(attempt.attemptId, CHANGED_AT)).attemptId,
        attempt.attemptId);
      await change(database, attempt);

      await assert.rejects(
        () => database.requireOngoingAttemptAuthority(attempt.attemptId, LATER),
        (error) => error instanceof RevisionConflictError &&
          /requires the uncancelled active native turn/.test(error.message),
      );
    });
  }
});

/** A leased open of a new session `session-c` on target `a` for the unbound assignment `assignment-c`. */
async function leasedOpen(t: TestContext, options: { targets?: DerivedTarget[] } = {}) {
  const { database } = await openSendAuthority(t, options);
  const assignment: AssignmentRecord = {
    ...assignmentAuthority('c'),
    assignmentId: 'assignment-c', taskId: 'task', sessionId: null, objective: 'c', instructionRevision: 1,
    deliveryFingerprint: 'fingerprint-c', state: 'queued',
    createdAt: AT, updatedAt: AT,
  };
  await database.putAssignment(assignment);
  await database.enqueue({
    queueItemId: 'open-c', taskId: 'task', kind: 'open_session', urgency: 1, availableAt: AT, leaseOwner: null,
    leaseExpiresAt: null, state: 'ready', createdAt: AT, updatedAt: AT, payload: {
      purpose: 'worker', assignmentId: 'assignment-c', target: target('a'), inputArtifactIds: [],
      inputArtifactRevisions: {},
    },
  });
  assert.equal((await database.claimNextQueue('test', AT, '2999-01-01T00:00:00.000Z'))?.queueItemId, 'open-c');
  const session: NativeSessionRecord = {
    sessionId: 'session-c', controlRevision: 1, purpose: 'worker', requested: target('a'),
    nativeLocator: null, observedModel: null, observedEffort: null, evidence: 'unknown',
    workspaceBindingIds: ['workspace'], state: 'disconnected',
    controllerInstanceId: 'controller', updatedAt: AT,
  };
  const begin = () =>
    database.beginSessionOpen('open-c', 'workspace', session, { ...assignment, sessionId: 'session-c' });
  return { database, begin };
}

test('a session open intent is recorded whatever changed; the open is refused where its create begins', async (t) => {
  // The task's state, its instruction and its participation are checked once, where the create or attach begins; a
  // policy saved meanwhile is caught by the turn's send.
  const { policy: _caughtAtSend, ...opened } = AUTHORITY_CHANGES;
  const changes = {
    ...opened, instruction: (database: CoordinatorDatabase) => appendInstruction(database, 2, CHANGED_AT),
  };
  for (const [kind, change] of Object.entries(changes)) {
    await t.test(kind, async (t) => {
      const { database, begin } = await leasedOpen(t);
      await change(database);
      await begin();
      assert.equal((await database.readAssignment('assignment-c'))?.sessionId, 'session-c');

      const result =
        await database.beginSessionOpenSideEffect('open-c', 'session-c', 'create', PENDING_NATIVE_LOCATOR, LATER);
      assert.equal(result.status, 'rejected');
      assert.equal((await database.readSession('session-c'))?.nativeLocator, null, 'nothing was created');
      if (kind === 'participation') {
        // Its assignment is blocked and the task routes again, where routing decides what follows, as for a refused
        // send; its planner's next brief reads why, and of which step.
        assert.equal((await database.readTask('task'))?.state, 'active');
        assert.equal((await database.readAssignment('assignment-c'))?.state, 'blocked');
        const why = (await database.listEvents('task')).at(-1);
        assert.deepEqual([why?.type, why?.payload, why?.handledAt], ['open_refused',
          { reason: result.status === 'rejected' && result.reason, assignmentId: 'assignment-c' }, undefined]);
        const route = await database.claimNextQueue('test', LATER, '2999-01-01T00:00:00.000Z');
        assert.deepEqual([route?.kind, route?.payload], ['route', { reason: 'open_refused' }]);
      }
    });
  }
});

test('an open refused once its task moved on cancels its assignment and leaves the task running', async (t) => {
  const { database, begin } = await leasedOpen(t);
  await begin();
  // A new instruction: the open was planned under the one before, and the task routes the new one.
  await appendInstruction(database, 2, CHANGED_AT);

  const result =
    await database.beginSessionOpenSideEffect('open-c', 'session-c', 'create', PENDING_NATIVE_LOCATOR, LATER);
  assert.equal(result.status, 'rejected');
  assert.equal((await database.readAssignment('assignment-c'))?.state, 'cancelled');
  assert.equal((await database.readTask('task'))?.state, 'active', 'nothing waits on the account-holder');
  assert.equal((await database.readSession('session-c'))?.nativeLocator, null, 'nothing was created');
});

test('an open that fails once its task moved on settles as a refused one: cancelled, the task running', async (t) => {
  const { database, begin } = await leasedOpen(t);
  await begin();
  await appendInstruction(database, 2, CHANGED_AT);

  await database.pauseForOwner({
    eventId: 'open-failed', taskId: 'task', source: 'coordinator', correlationId: 'open-failed',
    type: 'operation_failed', payload: { operation: 'open_session', detail: 'native open failed' }, receivedAt: LATER,
  }, { failed: 'open-c' });
  assert.equal((await database.readAssignment('assignment-c'))?.state, 'cancelled');
  assert.equal((await database.readTask('task'))?.state, 'active', 'nothing waits on the account-holder');
  assert.equal((await database.listEvents('task')).at(-1)?.eventId, 'open-failed', 'the failure is still recorded');
});

test('a session is created only on a surface that supports create; attach alone allows only an attach', async (t) => {
  const attachOnly = targetsOf(['a', 'b']);
  attachOnly[0]!.entry.operations.create = { support: 'unsupported', evidence: 'policy_assessment' };

  await t.test('create', async (t) => {
    const { database, begin } = await leasedOpen(t, { targets: attachOnly });
    await begin();
    const result =
      await database.beginSessionOpenSideEffect('open-c', 'session-c', 'create', PENDING_NATIVE_LOCATOR, LATER);
    assert.equal(result.status, 'rejected');
    assert.match(result.status === 'rejected' ? result.reason : '', /operation "create" is not supported/);
    assert.equal((await database.readSession('session-c'))?.nativeLocator, null);
  });
  await t.test('attach', async (t) => {
    const { database, begin } = await leasedOpen(t, { targets: attachOnly });
    await begin();
    const result = await database.beginSessionOpenSideEffect('open-c', 'session-c', 'attach', 'conversation-c', LATER);
    assert.equal(result.status, 'started');
  });
});
