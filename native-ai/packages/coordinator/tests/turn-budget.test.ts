import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';


import { SEED_MODEL_NOTES } from '@native-ai/policy';
import { renderFullBrief, type RouterInput } from '@native-ai/routing';
import { CoordinatorService, ResourceBusyError, type CoordinatorRouter } from '../src/index.ts';
import { writeTask } from './database-test-support.ts';
import {
  targets, sendDecision, FakeClock, FakeEndpoint, finishDecision, optionTo, policy, SequentialIds, TARGET,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

async function oneWorkerTurn(
  t: TestContext, options: { twoSteps?: boolean; router?: CoordinatorRouter; confirmEachStep?: true } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-turn-budget-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const configured = policy();
  configured.autonomy.dispatch_without_per_step_confirmation = !options.confirmEachStep;
  await database.savePolicy(configured, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  let routes = 0;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: options.router ?? {
      decide: async (routed) => routes++ > 0 ? finishDecision()
        : options.twoSteps
          ? { kind: 'send' as const, steps: [
              { to: optionTo(routed, TARGET.targetId), instruction: 'work 1' }, { to: optionTo(routed, TARGET.targetId), instruction: 'work 2' },
            ] }
          : sendDecision({
            kind: 'create_assignment', targetId: TARGET.targetId, objective: `work ${routes}`, artifactIds: [],
          }, routed),
    },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'turn-budget',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'spend one turn', agentFolder: '.' });
  return { database, endpoint, service, task, decisions: () => routes };
}

test('a worker turn spends its task\'s turn when its send starts, and not when it is prepared', async (t) => {
  const { database, endpoint, service, task } = await oneWorkerTurn(t);
  const budgetAtSendStart: number[] = [];
  const beginAttemptSend = database.beginAttemptSend.bind(database);
  database.beginAttemptSend = async (attemptId, queueItemId, startedAt) => {
    budgetAtSendStart.push((await database.readTask(task.taskId))!.remainingTurnBudget);
    return beginAttemptSend(attemptId, queueItemId, startedAt);
  };
  await service.runUntilIdle();
  assert.equal(endpoint.submissions, 1);
  assert.deepEqual(budgetAtSendStart, [task.remainingTurnBudget], 'the prepared turn had spent nothing');
  assert.equal((await database.readTask(task.taskId))?.remainingTurnBudget, task.remainingTurnBudget - 1);
});

test('a budget lowered under a prepared turn refuses its send, spends nothing and pauses the task', async (t) => {
  const { database, endpoint, service, task } = await oneWorkerTurn(t);
  const beginAttemptSend = database.beginAttemptSend.bind(database);
  database.beginAttemptSend = async (attemptId, queueItemId, startedAt) => {
    const current = (await database.readTask(task.taskId))!;
    await writeTask(database, { ...current, remainingTurnBudget: 0 });
    return beginAttemptSend(attemptId, queueItemId, startedAt);
  };
  await service.runUntilIdle();
  assert.equal(endpoint.submissions, 0);
  const after = (await database.readTask(task.taskId))!;
  assert.deepEqual([after.state, after.remainingTurnBudget], ['paused', 0]);
  const [attempt] = await database.listAttempts(task.taskId);
  assert.deepEqual([attempt?.sendStartedAt, attempt?.state.delivery], [undefined, 'failed']);
});

test('a task whose one remaining turn a prepared turn holds leases no other and waits as budget exhausted', async (t) => {
  const { database, endpoint, service, task } = await oneWorkerTurn(t, { twoSteps: true });
  endpoint.uniqueCreateLocators = true;
  await service.updateTaskPlanningPreferences(task.taskId, { ...task.planningPreferences!, maxNativeTurns: 2 }, 1);
  // The first send waits once, and one of the two turns is spent elsewhere meanwhile, so the other step's turn is
  // leased while the first, unsent, holds the one turn left.
  const beginAttemptSend = database.beginAttemptSend.bind(database);
  let held = false;
  database.beginAttemptSend = async (attemptId, queueItemId, startedAt) => {
    if (!held) {
      held = true;
      await writeTask(database, { ...(await database.readTask(task.taskId))!, remainingTurnBudget: 1 });
      throw new ResourceBusyError('held for the test');
    }
    return beginAttemptSend(attemptId, queueItemId, startedAt);
  };
  const events: string[] = [];
  service.subscribe((event) => events.push(event.type));
  await service.runUntilIdle();
  assert.equal((await database.listAssignments(task.taskId)).length, 2, 'both steps were dispatched');
  assert.equal(endpoint.submissions, 1, 'only the turn the budget holds is sent');
  const after = (await database.readTask(task.taskId))!;
  assert.deepEqual([after.state, after.remainingTurnBudget], ['paused', 0]);
  assert.ok(events.includes('budget_exhausted'));
  assert.ok(!events.includes('operation_failed'));
});

test('a decision with more steps than turns left sends what the turns allow and pauses its task once, without asking its planner again',
  async (t) => {
    const { database, endpoint, service, task, decisions } = await oneWorkerTurn(t, { twoSteps: true });
    endpoint.uniqueCreateLocators = true;
    // A fake planner spends no turn of its own, so one turn left is what a native planner's turn leaves of two.
    await writeTask(database, { ...task, remainingTurnBudget: 1 });
    await service.runUntilIdle();
    assert.equal(decisions(), 1, 'the planner is asked once');
    assert.equal(endpoint.submissions, 1, 'the one turn left sends one step');
    const after = (await database.readTask(task.taskId))!;
    assert.deepEqual([after.state, after.remainingTurnBudget], ['paused', 0]);
    const recorded = (await database.listEvents(task.taskId)).map(({ type }) => type);
    assert.equal(recorded.filter((type) => type === 'budget_exhausted').length, 1, 'the task pauses once for its budget');
    assert.ok(!recorded.includes('router_decision_rejected'), 'the decision is not refused');
  });

test('budget exhaustion during routing records budget_exhausted with why, in the commit that pauses the task',
  async (t) => {
    const { database, endpoint, service, task } = await oneWorkerTurn(t);
    await writeTask(database, { ...task, remainingTurnBudget: 0 });
    await service.runUntilIdle();
    assert.equal(endpoint.submissions, 0);
    assert.equal((await database.readTask(task.taskId))?.state, 'paused');
    assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'budget_exhausted')
      .map(({ payload }) => payload), [{ detail: 'task turn budget is exhausted' }]);
  });

test('a planned action whose task spent its last turn after its route began is refused by its turn\'s lease, which ' +
  'records budget_exhausted with why', async (t) => {
    const { database, endpoint, service, task } = await oneWorkerTurn(t);
    // The router's decision queues its action as the next route, which begins with the task's last turn left; that
    // turn is spent elsewhere before the action executes, so the lease of the turn it queues finds none left.
    const beginRouting = database.beginRouting.bind(database);
    let routes = 0;
    database.beginRouting = async (run) => {
      const begun = await beginRouting(run);
      if (++routes === 2) {
        await writeTask(database, { ...(await database.readTask(task.taskId))!, remainingTurnBudget: 0 });
      }
      return begun;
    };
    await service.runUntilIdle();
    assert.equal(endpoint.submissions, 0);
    assert.equal((await database.readTask(task.taskId))?.state, 'paused');
    assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'budget_exhausted')
      .map(({ payload }) => payload), [{ operation: 'open_session', detail: 'task turn budget is exhausted' }]);
  });

test('a turn whose lease comes after the last turn was spent pauses its task as budget exhausted, not as a failure', async (t) => {
  const { database, endpoint, service, task } = await oneWorkerTurn(t);
  // The task's last turn is spent elsewhere between the route that queued this turn and the turn's lease.
  const reserveDispatch = database.reserveDispatch.bind(database);
  database.reserveDispatch = async (reservation) => {
    const current = (await database.readTask(task.taskId))!;
    await writeTask(database, { ...current, remainingTurnBudget: 0 });
    return reserveDispatch(reservation);
  };
  const events: string[] = [];
  service.subscribe((event) => events.push(event.type));
  await service.runUntilIdle();
  assert.equal(endpoint.submissions, 0);
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['queued'],
    'the step whose open paused its task waits for Resume');
  assert.ok(events.includes('budget_exhausted'));
  assert.ok(!events.includes('operation_failed'));
  assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'budget_exhausted')
    .map(({ payload }) => payload), [{ operation: 'open_session', detail: 'task turn budget is exhausted' }]);
});

// The open paused its task after its chat opened, so an open queued again would go straight to its turn's lease, which
// reads neither the step's state nor the task's instruction: Resume opens again only a step that still waits.
test('a step whose open paused its task, cancelled by an instruction added while paused, is not opened at Resume',
  async (t) => {
    const { database, endpoint, service, task } = await oneWorkerTurn(t);
    const reserveDispatch = database.reserveDispatch.bind(database);
    let spent = false;
    database.reserveDispatch = async (reservation) => {
      if (!spent) {
        spent = true;
        await writeTask(database, { ...(await database.readTask(task.taskId))!, remainingTurnBudget: 0 });
      }
      return reserveDispatch(reservation);
    };
    await service.runUntilIdle();
    assert.equal((await database.readTask(task.taskId))?.state, 'paused');
    await service.addInstruction(task.taskId, 'Do something else instead.', task.instructionRevision);
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['cancelled']);
    await writeTask(database, { ...(await database.readTask(task.taskId))!, remainingTurnBudget: 4 });
    await service.resumeTask(task.taskId);
    await service.runUntilIdle();
    assert.deepEqual(await database.listAttempts(task.taskId), [], 'no turn is prepared for the cancelled step');
    assert.equal(endpoint.submissions, 0);
  });

// A native planner's turn spends one of its task's turns when its send starts, so its decision may leave its step no
// turn. Whether the step has one is its turn's lease's to say, as for every turn: the step is kept for Resume.
test('a step whose planner spent the task\'s last turn deciding it waits for Resume as budget exhausted, and is sent ' +
  'once the owner raises the task\'s turns', async (t) => {
  const briefs: RouterInput[] = [];
  const objectives = ['work 1', 'work 2'];
  const { database, endpoint, service, task } = await oneWorkerTurn(t, { router: { decide: async (input) => {
    briefs.push(input);
    const current = (await database.readTask(task.taskId))!;
    await writeTask(database, { ...current, remainingTurnBudget: current.remainingTurnBudget - 1 });
    const objective = objectives.shift();
    return objective === undefined ? finishDecision()
      : sendDecision({ kind: 'create_assignment', targetId: TARGET.targetId, objective, artifactIds: [] }, input);
  } } });
  endpoint.uniqueCreateLocators = true;
  // Three turns: the planner's first, step-1's send, and the planner's turn that decides step-2.
  await service.updateTaskPlanningPreferences(task.taskId, { ...task.planningPreferences, maxNativeTurns: 3 }, 1);
  await service.runUntilIdle();
  assert.deepEqual(endpoint.submittedRequests.map(({ objective }) => objective), ['work 1']);
  const paused = (await database.readTask(task.taskId))!;
  assert.deepEqual([paused.state, paused.remainingTurnBudget], ['paused', 0]);
  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ planning, state }) =>
    [planning.actionId, state]), [['step-1', 'candidate_ready'], ['step-2', 'queued']], 'step-2 waits for Resume');
  assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'budget_exhausted')
    .map(({ payload }) => payload), [{ operation: 'open_session', detail: 'task turn budget is exhausted' }],
  'its turn\'s lease pauses the task');

  await service.updateTaskPlanningPreferences(task.taskId, { ...paused.planningPreferences, maxNativeTurns: 5 },
    paused.planningPreferenceRevision);
  await service.resumeTask(task.taskId);
  await service.runUntilIdle();
  assert.deepEqual(endpoint.submittedRequests.map(({ objective }) => objective), ['work 1', 'work 2']);
  assert.equal(briefs.length, 3, 'the planner is asked again once step-2 is done');
  assert.deepEqual(briefs[2]!.steps.map(({ label }) => label), ['step-1', 'step-2'], 'its brief names step-2');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

test('an approved step whose task spent its last turn while it waited for approval waits for Resume as budget ' +
  'exhausted, and is sent once the owner raises the task\'s turns', async (t) => {
  const { database, endpoint, service, task, decisions } = await oneWorkerTurn(t, { confirmEachStep: true });
  await service.updateTaskPlanningPreferences(task.taskId, { ...task.planningPreferences, maxNativeTurns: 1 }, 1);
  await service.runUntilIdle();
  const [proposal] = await database.listDispatchConfirmations(task.taskId);
  assert.equal(proposal?.decision, 'pending');
  // The task's last turn is spent elsewhere while its step waits for the owner's approval.
  await writeTask(database, { ...(await database.readTask(task.taskId))!, remainingTurnBudget: 0 });
  await service.decideDispatchConfirmation(
    task.taskId, proposal.approvalId, 'approved', proposal.revision, proposal.actionDigest,
  );
  await service.runUntilIdle();
  assert.equal(endpoint.submissions, 0);
  const paused = (await database.readTask(task.taskId))!;
  assert.deepEqual([paused.state, paused.pauseReason], ['paused', 'task turn budget is exhausted']);
  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['queued'],
    'the approved step waits for Resume');

  await service.updateTaskPlanningPreferences(task.taskId, { ...paused.planningPreferences, maxNativeTurns: 3 },
    paused.planningPreferenceRevision);
  await service.resumeTask(task.taskId);
  await service.runUntilIdle();
  assert.deepEqual(endpoint.submittedRequests.map(({ objective }) => objective), ['work 1']);
  assert.equal(decisions(), 2, 'the planner is asked again only once the step is done');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

// Raising the Settings limit instead saves a new policy, after the kept step was decided: its turn, composed at Resume
// under the policy it was decided under, is refused at its send, and the planner's next brief says why.
test('a step kept for Resume by a spent turn budget is not sent once the owner raises the Settings limit, and the ' +
  'brief says why', async (t) => {
  const briefs: RouterInput[] = [];
  const objectives = ['work 1', 'work 2'];
  const { database, endpoint, service, task } = await oneWorkerTurn(t, { router: { decide: async (input) => {
    briefs.push(structuredClone(input));
    const current = (await database.readTask(task.taskId))!;
    await writeTask(database, { ...current, remainingTurnBudget: current.remainingTurnBudget - 1 });
    const objective = objectives.shift();
    return objective === undefined ? finishDecision()
      : sendDecision({ kind: 'create_assignment', targetId: TARGET.targetId, objective, artifactIds: [] }, input);
  } } });
  endpoint.uniqueCreateLocators = true;
  await service.updateTaskPlanningPreferences(task.taskId, { ...task.planningPreferences, maxNativeTurns: 3 }, 1);
  await service.runUntilIdle();
  const paused = (await database.readTask(task.taskId))!;
  assert.deepEqual([paused.state, paused.remainingTurnBudget], ['paused', 0], 'step-2 waits for Resume');

  const current = (await database.readPolicy())!;
  const raised = structuredClone(current.policy);
  raised.autonomy.max_autonomous_native_turns_per_task = 12;
  await database.savePolicy(raised, current.revision);
  await service.updateTaskPlanningPreferences(task.taskId, { ...paused.planningPreferences, maxNativeTurns: 10 },
    paused.planningPreferenceRevision);
  await service.resumeTask(task.taskId);
  await service.runUntilIdle();

  assert.deepEqual(endpoint.submittedRequests.map(({ objective }) => objective), ['work 1'], 'step-2 is not sent');
  assert.equal(briefs.length, 3, 'the planner decides again');
  assert.deepEqual(renderFullBrief(briefs[2]!, SEED_MODEL_NOTES).text.split('\n')
    .filter((line) => line.startsWith('- step-2,')).map((line) => line.replace(/^- step-2, [^:]+: /, '')),
  ['blocked; the policy changed after it was decided, so it was not sent.'], 'its one line says why');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});
