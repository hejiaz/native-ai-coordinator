// A paid native planner reply proposes three independent steps, then settles while its task is paused. Short
// objectives and the fake target stand in for native ones. Actual queued storage/router/service code owns recovery; the
// endpoint alone is fake.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { NativeAdapter, RecordedTurn } from '@native-ai/endpoint';
import type { PlannerDecision } from '@native-ai/routing';
import { CoordinatorService, DurableNativeRouter } from '../src/index.ts';
import { RouterAdapter, setup } from './native-router-support.ts';

const FRONTIER: Extract<PlannerDecision, { kind: 'send' }> = {
  kind: 'send',
  steps: ['correct Code and rerun', 'correct Research report', 'review complete originals'].map(instruction => ({
    to: 'fake/work/model', instruction,
  })),
};

async function harness(t: TestContext) {
  const { database } = await setup(t, false);
  const initial = await database.readPolicy();
  assert.ok(initial);
  const expanded = structuredClone(initial.policy);
  expanded.autonomy.max_parallel_native_turns = 3;
  expanded.autonomy.max_new_assignments_per_task = 3;
  expanded.autonomy.max_autonomous_native_turns_per_task = 14;
  expanded.planning_defaults.max_concurrent_workers = 3;
  await database.savePolicy(expanded, initial.revision);
  const adapter: NativeAdapter = new RouterAdapter();
  const sent: Array<{ attemptId: string; kind: RecordedTurn['request']['requestKind']; objective: string; locator: string }> = [];
  const submitted = adapter.submit.bind(adapter);
  let nativeSequence = 0;
  let routerCollects = 0;
  adapter.create = async () => ({ locator: `isolated-native-${++nativeSequence}` });
  const identify = adapter.identify.bind(adapter);
  adapter.identify = async locator => ({ ...await identify(), nativeLocator: locator ?? null });
  adapter.submit = async (locator, turn) => {
    sent.push({ attemptId: turn.attemptId, kind: turn.request.requestKind, objective: turn.request.objective, locator });
    return submitted(locator, turn);
  };
  adapter.collect = async (_locator, turn) => ({ provenance: 'native_write', reply: turn.request.requestKind === 'router'
    ? JSON.stringify(routerCollects++ === 0 ? FRONTIER : { kind: 'finish', answer: 'No results were included.' })
    : 'Complete independent worker result' });
  let generation = 0;
  const makeService = () => {
    const instanceId = `paused-recovery-${++generation}`;
    return new CoordinatorService({ database, endpointResolver: { resolve: async () => adapter }, instanceId,
      router: new DurableNativeRouter({ database, instanceId }) });
  };
  let service = makeService();
  t.after(async () => service.shutdown());
  await service.start();
  const task = await service.createTask({ workspaceId: 'workspace', goal: 'Correct and review both original branches', agentFolder: '.' });
  // Queue router, open chat, send. The first reply has not yet been collected or its route woken.
  await service.runUntilIdle({ maxOperations: 3 });
  assert.equal(sent.length, 1, 'exactly one paid native planner turn before pause');
  assert.equal(sent[0].kind, 'router');
  const [run] = await database.listRoutingRuns(task.taskId);
  assert.ok(run);
  const pause = async () => service.pauseTask(task.taskId);
  const reconciliationPause = async () => {
    const turn = await database.readRouterTurn(run.routingRunId);
    assert.ok(turn);
    // Pause with an unhandled coordinator notice that names the planner turn's native attempt.
    await database.pauseForOwner({
      eventId: 'reconciliation-pause', taskId: task.taskId, source: 'coordinator',
      correlationId: 'reconciliation-pause', type: 'reconciliation_required',
      payload: { attemptId: turn.attemptId, detail: 'observe unknown: simulated bridge timeout' },
      receivedAt: new Date().toISOString(),
    });
  };
  return { database, adapter, task, run, sent, pause, reconciliationPause, get service() { return service; },
    async restart() { await service.shutdown(); service = makeService(); await service.start(); },
    routers() { return sent.filter(turn => turn.kind === 'router'); },
    workers() { return sent.filter(turn => turn.kind === 'worker'); } };
}

type Harness = Awaited<ReturnType<typeof harness>>;

async function currentTask(h: Harness) {
  const task = await h.database.readTask(h.task.taskId);
  assert.ok(task);
  return task;
}

async function settlePaused(h: Harness) {
  await h.pause();
  await h.service.runUntilIdle();
  const turn = await h.database.readRouterTurn(h.run.routingRunId);
  assert.ok(turn?.reply);
  assert.equal(turn.state.turn, 'completed');
  assert.deepEqual(JSON.parse(turn.reply), FRONTIER, 'the complete original native send decision remains unchanged');
  assert.equal((await currentTask(h)).state, 'paused');
  assert.equal((await h.database.listAssignments(h.task.taskId)).length, 0, 'no assignments created while paused');
  assert.equal(h.workers().length, 0, 'no native worker send while paused');
  assert.equal(h.routers().length, 1, 'no additional native planner call while paused');
}

test('the control case: an active task dispatches the same valid three-step frontier', async t => {
  const h = await harness(t);
  const result = await h.service.runUntilIdle();
  assert.equal(result.pending, 0, 'the control drains completely rather than hiding work behind an operation cap');
  assert.equal((await h.database.readTask(h.task.taskId))?.state, 'completed');
  assert.equal((await h.database.listAssignments(h.task.taskId)).length, 3,
    'the shared fake frontier resolves and dispatches without a pause');
  assert.equal(h.workers().length, 3);
});

for (const restart of [false, true]) {
  test(`a paid valid router send stays pending while its task is paused${restart ? ' across restart' : ''}`, async t => {
    const h = await harness(t);
    await settlePaused(h);
    if (restart) { await h.restart(); await h.service.runUntilIdle(); }
    const run = await h.database.readRoutingRun(h.run.routingRunId);
    assert.ok(run);
    assert.equal(run.state, 'running', 'Pause suspends execution; it must not retire the existing paid decision carrier');
    assert.equal(h.routers().length, 1);
    assert.equal(h.workers().length, 0);
  });
}

async function resumeOriginalFrontier(h: Harness) {
  const beforeBudget = (await currentTask(h)).remainingTurnBudget;
  await h.service.resumeTask(h.task.taskId);
  // One operation must consume the settled original run, committing its three planned route intents.
  await h.service.runUntilIdle({ maxOperations: 1 });
  const original = await h.database.readRoutingRun(h.run.routingRunId);
  assert.ok(original);
  assert.equal(original.state, 'completed', 'Resume acts on the existing paid reply instead of asking again');
  assert.deepEqual(original.payload.decision, FRONTIER);
  assert.ok(Array.isArray(original.payload.actions));
  assert.equal(original.payload.actions.length, 3);
  assert.equal((await currentTask(h)).remainingTurnBudget, beforeBudget,
    'reading an already paid reply spends no second planner turn');
  assert.equal(h.routers().length, 1);
  const drained = await h.service.runUntilIdle();
  assert.equal(drained.pending, 0, 'all original work drains completely');
  assert.equal((await h.database.readTask(h.task.taskId))?.state, 'completed');
  assert.equal(h.routers().length, 2, 'the next planner is asked only after all three original workers reply');
  assert.equal((await h.database.listAssignments(h.task.taskId)).length, 3);
  assert.equal(h.workers().length, 3);
  assert.equal(new Set(h.workers().map(turn => turn.attemptId)).size, 3, 'each original step sends once');
  assert.equal((await currentTask(h)).remainingTurnBudget,
    h.task.remainingTurnBudget - h.sent.length, 'only five actual sends charge: original planner, three workers, final planner');
  const sentBeforeRestart = h.sent.map(turn => turn.attemptId);
  const budgetBeforeRestart = (await currentTask(h)).remainingTurnBudget;
  await h.restart();
  assert.equal((await h.service.runUntilIdle()).pending, 0);
  assert.equal((await h.service.runUntilIdle()).pending, 0);
  assert.deepEqual(h.sent.map(turn => turn.attemptId), sentBeforeRestart, 'restart/drain never repeats frontier or sends');
  assert.equal((await currentTask(h)).remainingTurnBudget, budgetBeforeRestart);
}

test('Resume consumes a paused task\'s original frontier exactly once without another planner charge', async t => {
  const h = await harness(t);
  await settlePaused(h);
  await resumeOriginalFrontier(h);
});

test('an unhandled reconciliation pause invalidates the old frontier and truthfully briefs replanning', async t => {
  const h = await harness(t);
  await h.reconciliationPause();
  await h.service.runUntilIdle();
  assert.equal((await currentTask(h)).state, 'paused');
  const turn = await h.database.readRouterTurn(h.run.routingRunId);
  assert.ok(turn?.reply);
  assert.deepEqual(JSON.parse(turn.reply), FRONTIER);
  const notice = (await h.database.listEvents(h.task.taskId))
    .find(event => event.type === 'reconciliation_required');
  assert.ok(notice);
  assert.equal(notice.handledAt, undefined, 'the new pending fact is not silently filtered or marked handled');
  assert.deepEqual(notice.payload, {
    attemptId: turn.attemptId, detail: 'observe unknown: simulated bridge timeout',
  });
  assert.equal((await h.database.listAssignments(h.task.taskId)).length, 0);
  assert.equal(h.workers().length, 0);
  assert.equal(h.routers().length, 1);

  await h.service.resumeTask(h.task.taskId);
  const drained = await h.service.runUntilIdle();
  assert.equal(drained.pending, 0);
  assert.equal((await h.database.listAssignments(h.task.taskId)).length, 0,
    'same instruction/policy does not bypass the unseen pending-event authority guard');
  assert.equal(h.workers().length, 0, 'no old-frontier worker dispatches before the new planner decides');
  assert.equal(h.routers().length, 2, 'one new planning turn after the original event authority changed');
  assert.match(h.routers()[1]!.objective,
    /\nREFUSED:\n- the task changed while you decided, so your last decision was not executed(\n|$)/,
    'the native conversation learns its remembered send proposal did not execute, in its own terms');
  assert.equal(h.sent.filter(sent => sent.attemptId === turn.attemptId).length, 1,
    'the original native planner turn is never resent');
  assert.equal((await currentTask(h)).remainingTurnBudget, h.task.remainingTurnBudget - 2);
  const sendsBeforeRestart = h.sent.map(sent => sent.attemptId);
  await h.restart();
  assert.equal((await h.service.runUntilIdle()).pending, 0);
  assert.deepEqual(h.sent.map(sent => sent.attemptId), sendsBeforeRestart);
});

test('a stopped task never dispatches a late recovered router decision', async t => {
  const h = await harness(t);
  await h.pause();
  await h.service.stopTask(h.task.taskId);
  await h.service.runUntilIdle();
  await h.restart();
  await h.service.runUntilIdle();
  assert.equal((await currentTask(h)).state, 'stopped');
  assert.equal((await h.database.listAssignments(h.task.taskId)).length, 0);
  assert.equal(h.workers().length, 0);
  assert.equal(h.routers().length, 1);
  await assert.rejects(h.service.resumeTask(h.task.taskId), /stopped/);
});

for (const changed of ['policy', 'instruction']) {
  test(`the ${changed} changed while paused invalidates the old decision with honest next-brief context`, async t => {
    const h = await harness(t);
    await settlePaused(h);
    if (changed === 'policy') {
      const current = await h.database.readPolicy();
      assert.ok(current);
      const replacement = structuredClone(current.policy);
      replacement.autonomy.max_parallel_native_turns = 4;
      await h.database.savePolicy(replacement, current.revision);
    } else {
      await h.service.addInstruction(h.task.taskId, 'Replace the original correction request; do not execute its old frontier.', 1);
    }
    await h.service.resumeTask(h.task.taskId);
    await h.service.runUntilIdle();
    assert.equal((await h.database.listAssignments(h.task.taskId)).length, 0, 'old frontier has no new authority');
    assert.equal(h.workers().length, 0);
    assert.equal(h.routers().length, 2, 'one new planning turn only after old authority is invalidated');
    const actualNextObjective = h.routers()[1].objective;
    assert.match(actualNextObjective,
      /\nREFUSED:\n- the task changed while you decided, so your last decision was not executed(\n|$)/,
      'a remembered native send proposal must not be represented as dispatched');
    if (changed === 'instruction') assert.match(actualNextObjective,
      /Replace the original correction request; do not execute its old frontier\./,
      'the current instruction reaches the actual next planner objective');
  });
}
