import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { ROUTER_DISPATCH_OPERATIONS, type NativeSessionRecord, type TaskRecord } from '@native-ai/shared';
import type { CoordinatorDatabase } from '../src/index.ts';

import { writeTask } from './database-test-support.ts';
import { TARGET, targets, policy, reserveRouterTurn, routerTurn, setup } from './native-router-support.ts';
import { AT, appendInstruction, leaseSend, SEND_AT } from './send-authority-support.ts';
import { offerTargets } from './target-support.ts';
import { validateRecordForWrite } from '../src/storage/validation/persisted-records.ts';

const CHANGED_AT = '2026-09-19T00:00:05.000Z';

const SESSION: NativeSessionRecord = {
  sessionId: 'router-session', controlRevision: 1, purpose: 'router', routerTaskId: 'task', requested: TARGET,
  nativeLocator: 'router-session', observedModel: 'model',
  observedEffort: 'provider_default', evidence: 'control_observed', workspaceBindingIds: ['workspace'],
  state: 'ready', controllerInstanceId: 'controller', updatedAt: AT,
};

/** Routing run `route`'s router turn, reserved in a ready chat with its send leased and not begun. */
async function preparedRouterTurn(t: TestContext) {
  const { database } = await setup(t);
  await database.putSession('workspace', SESSION);
  await reserveRouterTurn(database, routerTurn('router-attempt', SESSION.sessionId, AT), SESSION);
  const queueItemId = await leaseSend(database, 'router-attempt');
  return { database, send: () => database.beginAttemptSend('router-attempt', queueItemId, SEND_AT) };
}

/** The router target with `operation` no longer known to be supported. */
function targetsWithout(operation: string) {
  const offered = targets();
  const entry = offered[0]!.entry;
  offered[0]!.entry = {
    ...entry, operations: { ...entry.operations, [operation]: { support: 'unknown', evidence: 'policy_assessment' } },
  };
  return offered;
}

test('a prepared router turn whose run, task and target still hold is sent', async (t) => {
  const { database, send } = await preparedRouterTurn(t);

  assert.equal((await send()).status, 'started');
  assert.equal((await database.readRouterTurn('route'))?.sendStartedAt, SEND_AT);
});

// A routing run asks its planner once: a router turn that may have reached the product keeps the run's request, so no
// second turn of the run is reserved, even once the first has completed. Only a turn proved unsent passes it on.
test('no second router turn of a run is reserved once a turn of it may have reached the product', async (t) => {
  const { database, send } = await preparedRouterTurn(t);
  assert.equal((await send()).status, 'started');
  await database.updateAttempt('router-attempt', {
    state: { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' }, updatedAt: SEND_AT, reply: '{}',
  });

  await assert.rejects(
    () => reserveRouterTurn(database, routerTurn('router-attempt:again', SESSION.sessionId, SEND_AT), SESSION),
    /UNIQUE constraint failed: attempts\.routing_run_id/,
  );
  assert.equal((await database.readRouterTurn('route'))?.attemptId, 'router-attempt');
});

test('a router turn names no target of its own: its chat holds the one it is sent to', () => {
  const turn = routerTurn('router-attempt', SESSION.sessionId, AT);
  assert.doesNotThrow(() => validateRecordForWrite('attempts', turn));
  assert.throws(() => validateRecordForWrite('attempts', { ...turn, target: TARGET }), /target is not recognized/);
});

test('a router send is refused when what changed during its preflight leaves the turn unable to go', async (t) => {
  const changes: Record<string, (database: CoordinatorDatabase) => Promise<unknown>> = {
    // A worker send that was refused pauses the task beside the router turn.
    'task paused': async (database) => writeTask(database, {
      ...(await database.readTask('task'))!, state: 'paused', pauseReason: 'a worker send was refused',
      updatedAt: CHANGED_AT,
    }),
    // The new instruction fails the unsent turn, but its leased send is not dropped.
    'newer instruction': (database) => appendInstruction(database, 2, CHANGED_AT),
    'policy saved': (database) => database.savePolicy(policy(), 1, CHANGED_AT),
    'run finished': (database) => database.finishRouting('route', 'stale', {}, CHANGED_AT),
    // A cancel lands after the turn lifecycle's own check and before the send begins.
    cancellation: (database) => database.requestSessionCancellation(SESSION.sessionId, CHANGED_AT),
    ...Object.fromEntries(ROUTER_DISPATCH_OPERATIONS.map((operation) => [
      `target no longer supports ${operation}`,
      async (database: CoordinatorDatabase) => offerTargets(database, targetsWithout(operation)),
    ])),
  };
  for (const [kind, change] of Object.entries(changes)) {
    await t.test(kind, async (t) => {
      const { database, send } = await preparedRouterTurn(t);
      await change(database);

      const result = await send();
      assert.equal(result.status, 'rejected');
      const turn = await database.readRouterTurn('route');
      assert.equal(turn?.sendStartedAt, undefined);
      assert.equal(turn?.state.delivery, 'failed');
      assert.equal((await database.readTask('task'))?.remainingTurnBudget, 10, 'a refused send spends no turn');
    });
  }
});

/** Asks run `route` to store a dispatch proposal for its task as `planned` was when the run planned it. */
function proposeDispatch(database: CoordinatorDatabase, planned: TaskRecord) {
  return database.requireDispatchConfirmation('route', planned, {
    actionId: 'action', kind: 'create_assignment', artifactIds: [], artifactRevisions: {},
     targetId: TARGET.targetId, objective: 'Do the work.',
  }, CHANGED_AT, 'route');
}

test('a routing run whose task still holds its revisions stores its dispatch proposal', async (t) => {
  const { database } = await setup(t);

  const proposal = await proposeDispatch(database, (await database.readTask('task'))!);
  assert.equal(proposal.decision, 'pending');
  assert.equal(proposal.routingRunId, 'route', 'the run that planned it holds its revisions');
  assert.equal(Object.hasOwn(proposal, 'instructionRevision') || Object.hasOwn(proposal, 'policyRevision'), false);
  assert.equal((await database.readTask('task'))?.state, 'paused');
});

const FRONTIER_ITEM = {
  queueItemId: 'frontier', taskId: 'task', kind: 'route' as const, urgency: 85, availableAt: CHANGED_AT,
  leaseOwner: null, leaseExpiresAt: null, state: 'ready' as const, payload: {}, createdAt: CHANGED_AT,
  updatedAt: CHANGED_AT,
};

/**
 * Each effect of run `route`, committed for its task as `planned` was when the run planned it, true if it took, and
 * whether it commits on the events the run's planner was shown: a proposal and a release asked no planner.
 */
const RUN_EFFECTS: Record<string, [
  commit: (database: CoordinatorDatabase, planned: TaskRecord) => Promise<boolean>, shownEvents: boolean,
]> = {
  'a dispatch proposal': [(database, planned) => proposeDispatch(database, planned).then(() => true, () => false), false],
  'a release of deferred steps': [(database) => database.commitPlanningFrontier('route', 'task', {
    released: [],
  }, [FRONTIER_ITEM], null, CHANGED_AT), false],
  'a planner\'s frontier': [(database) => database.commitPlanningFrontier('route', 'task', {
    decision: { kind: 'send', steps: [] },
  }, [FRONTIER_ITEM], ['event'], CHANGED_AT), true],
  'the task\'s completion': [(database, planned) => database.completeRoutingTask('route', planned, {
    eventId: 'routing-effect:route', taskId: 'task', source: 'router', correlationId: 'routing-effect:route',
    type: 'goal_finished', payload: {}, receivedAt: CHANGED_AT,
  }, {}, CHANGED_AT, ['event']), true],
};

test('a routing run\'s effect commits while its task is active, on the events its planner was shown, whatever policy ' +
  'is saved', async (t) => {
    // A saved policy pauses the task when it routes next, and the run's decision was checked against the task's
    // revisions before it acts; a new instruction is new evidence to a planner that was shown the run's events.
    const changes: Record<string, [
      change: (database: CoordinatorDatabase) => Promise<unknown>, takes: (shownEvents: boolean) => boolean,
    ]> = {
      'policy saved': [(database) => database.savePolicy(policy(), 1, CHANGED_AT), () => true],
      'task on the saved policy': [async (database) => {
        await database.savePolicy(policy(), 1, CHANGED_AT);
        await writeTask(database, { ...(await database.readTask('task'))!, policyRevision: 2, updatedAt: CHANGED_AT });
      }, () => true],
      'newer instruction': [(database) => appendInstruction(database, 2, CHANGED_AT), (shownEvents) => !shownEvents],
      'task paused': [async (database) => writeTask(database, {
        ...(await database.readTask('task'))!, state: 'paused', pauseReason: 'you paused it', updatedAt: CHANGED_AT,
      }), () => false],
    };
    for (const [effect, [commit, shownEvents]] of Object.entries(RUN_EFFECTS)) {
      for (const [kind, [change, takesWhen]] of Object.entries(changes)) {
        const takes = takesWhen(shownEvents);
        await t.test(`${effect}, ${kind}`, async (t) => {
          const { database } = await setup(t);
          const planned = (await database.readTask('task'))!;
          await change(database);

          assert.equal(await commit(database, planned), takes);
          assert.equal((await database.readRoutingRun('route'))?.state, takes ? 'completed' : 'running');
        });
      }
    }
  });

test('a routing run ends once: finishing a run that already ended is refused and keeps its first end', async (t) => {
  const { database } = await setup(t);
  await database.finishRouting('route', 'stale', { reason: 'first end' }, CHANGED_AT);

  await assert.rejects(
    () => database.finishRouting('route', 'failed', { error: 'second end' }, SEND_AT),
    /routing run is not active: route/,
  );
  const run = await database.readRoutingRun('route');
  assert.equal(run?.state, 'stale');
  assert.equal(run?.payload.reason, 'first end');
  assert.equal(run?.updatedAt, CHANGED_AT);
});
