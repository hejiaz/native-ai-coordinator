import assert from 'node:assert/strict';
import { promises as fsPromises } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { SEED_MODEL_NOTES, type UserPolicy } from '@native-ai/policy';
import { renderFullBrief, type PlannerDecision, type PlannerStep, type RouterInput } from '@native-ai/routing';
import type { AttemptRecord } from '@native-ai/shared';

import { CoordinatorService, type QueueItemRecord } from '../src/index.ts';
import {
  FakeClock, FakeEndpoint, SequentialIds, TARGET, finishDecision, optionTo, policy, targets,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

// A step is decided under the policy its routing run read, and goes out only under it. A policy the owner saves after
// the step was decided stops the step where it is next acted on, whatever ran first: its send once its turn is composed,
// else its route, before any chat opens for it, any confirmation is asked or the cap is counted. After the owner's
// explicit resume the planner's brief says so in one line, and a step it sends again is decided under the new policy,
// which may ask the owner first.

const PART_TWO = 'Part two.';
/** What the planner's brief says, after the step and its option, of a step a newer policy stopped at its send. */
const NOT_SENT = 'blocked; the policy changed after it was decided, so it was not sent.';

/** What REFUSED lists of `step`, which a newer policy stopped before it had a turn. */
const notSentLine = (step: string) => `- the policy changed after ${step} was decided, so it was not sent`;

/** When the policy is saved, relative to the step decided before it. */
type Order = 'its send runs first' | 'it waits behind a route' | 'its turn is not yet composed';

/** Whether the owner saves the new policy before claimed queue item `item`, by each step's turn, if composed. */
type SaveBefore = (item: QueueItemRecord, turns: { part1?: AttemptRecord; part2?: AttemptRecord }) => boolean;

/** The two steps of the planner's first decision, unless a test gives its own. */
const BOTH_PARTS: PlannerStep[] = [
  { to: 'fake/work/model', instruction: 'Part one.' }, { to: 'fake/work/model', instruction: PART_TWO },
];

/** The second step sent once more. */
const PART_TWO_AGAIN: PlannerDecision = { kind: 'send', steps: [{ to: 'fake/work/model', instruction: PART_TWO }] };

/** The steps of the planner's first decision; once asked again, `again`; then its finish. */
function plan(asked: number, first: PlannerStep[], again: PlannerDecision): PlannerDecision {
  if (asked === 1) return { kind: 'send', steps: first };
  return asked === 2 ? again : finishDecision();
}

/**
 * A task whose planner sends two steps (`steps`, by default BOTH_PARTS), each to a chat of its own, and once asked
 * again decides `again` (by default the second step once more). With `pools` 2 the chats draw on two capacity pools, so
 * step-2's turn is composed while step-1 runs; with 1 they share one, so step-2's open waits until step-1 ends.
 * `first` is the policy the steps are decided under; the owner saves `next` before the first queue item `save` names,
 * or when the test calls `saveNext`.
 */
async function twoSteps(t: TestContext, name: string, options: {
  pools: 1 | 2;
  steps?: PlannerStep[];
  again?: PlannerDecision;
  first?: (policy: UserPolicy) => void;
  next: (policy: UserPolicy) => void;
  save: SaveBefore;
}) {
  const root = await mkdtemp(join(tmpdir(), `native-ai-policy-after-${name}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  await mkdir(workspaceRoot);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const decided = policy();
  decided.autonomy.max_new_assignments_per_task = 6;
  // Three native turns: one kept for a planner turn, two for the steps.
  decided.autonomy.max_parallel_native_turns = 3;
  options.first?.(decided);
  await database.savePolicy(decided, 0);
  offerTargets(database, targets());
  const endpoints = [new FakeEndpoint(), Object.assign(new FakeEndpoint(), {
    capacityPoolId: 'second-capacity', createLocator: 'second-session', identityLocator: 'second-session',
  })].slice(0, options.pools);
  for (const endpoint of endpoints) endpoint.uniqueCreateLocators = true;
  const chats: string[] = [];
  const endpointFor = (sessionId: string | undefined) => {
    if (sessionId && !chats.includes(sessionId)) chats.push(sessionId);
    return endpoints[Math.max(0, chats.indexOf(sessionId ?? '')) % endpoints.length]!;
  };
  // How far step-2 had got when the policy was saved: its turn's delivery, or null before its turn was composed.
  let savedWhen: string | null | undefined;
  const saveNext = async () => {
    const current = (await database.readPolicy())!;
    const next = structuredClone(current.policy);
    options.next(next);
    await database.savePolicy(next, current.revision);
  };
  const claim = database.claimNextQueue.bind(database);
  database.claimNextQueue = async (...args) => {
    const item = await claim(...args);
    if (!item || savedWhen !== undefined) return item;
    const attempts = await database.listAttempts();
    const [part1, part2] = ['Part one.', PART_TWO].map((objective) =>
      attempts.find(({ request }) => request.objective === objective));
    if (options.save(item, { part1, part2 })) {
      savedWhen = part2?.state.delivery ?? null;
      await saveNext();
    }
    return item;
  };
  const asked: RouterInput[] = [];
  const clock = new FakeClock();
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async (_target, { sessionId }) => endpointFor(sessionId) },
    router: { decide: async (input: RouterInput) => {
      asked.push(structuredClone(input));
      return plan(asked.length, options.steps ?? BOTH_PARTS, options.again ?? PART_TWO_AGAIN);
    } },
    clock, ids: new SequentialIds(), instanceId: `policy-after-${name}`,
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceRoot, displayName: 'Fixture',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Do both parts.', agentFolder: '.' });
  const sent = () => endpoints.flatMap(({ submittedRequests }) => submittedRequests.map(({ objective }) => objective));
  return { database, service, task, asked, endpoints, clock, sent, saveNext, savedWhen: () => savedWhen };
}

/** The lines of a brief that say how a step ended, and every line REFUSED lists. */
function resultLines(input: RouterInput): string[] {
  const lines = renderFullBrief(input, SEED_MODEL_NOTES).text.split('\n');
  return lines.filter((line, index) => /^- step-\d+, /.test(line) || lines[index - 1] === 'REFUSED:');
}

/** Turns per-step confirmation on: the new policy asks the owner before each step is sent. */
const askPerStep = (next: UserPolicy) => { next.autonomy.dispatch_without_per_step_confirmation = false; };

const ORDERS: Record<Order, { pools: 1 | 2; save: SaveBefore; composed: string | null }> = {
  // Step-2's turn is composed under the old policy and its send is the next thing to run.
  'its send runs first': {
    pools: 2, composed: 'prepared',
    save: (item, { part2 }) => item.kind === 'send' && item.payload.attemptId === part2?.attemptId,
  },
  // Step-1's reply routes the task while step-2's composed turn waits to be sent: the route (70) runs before the send.
  'it waits behind a route': {
    pools: 2, composed: 'prepared',
    save: (item) => item.kind === 'route' && item.payload.reason === 'result_ready',
  },
  // Step-2's open waits for step-1's pool; step-1's reply routes the task before step-2's turn is composed.
  'its turn is not yet composed': {
    pools: 1, composed: null,
    save: (item) => item.kind === 'route' && item.payload.reason === 'result_ready',
  },
};

for (const [order, { pools, save, composed }] of Object.entries(ORDERS)) {
  test(`a step decided before the owner saved a policy is not sent under it when ${order}`, async (t) => {
    const scenario = await twoSteps(t, order.replace(/\W+/g, '-'), { pools, next: askPerStep, save });
    const { database, service, task, asked, sent, savedWhen } = scenario;
    await service.runUntilIdle();

    assert.equal(savedWhen(), composed, `the policy was saved when ${order}`);
    assert.equal((await database.readTask(task.taskId))?.state, 'paused', 'the new policy waits for the owner');
    assert.equal(asked.length, 1, 'the planner is asked nothing before the owner resumes');
    assert.deepEqual(sent(), ['Part one.'], 'step-2 was not sent');

    await service.resumeTask(task.taskId);
    await service.runUntilIdle();

    assert.deepEqual(sent(), ['Part one.'], 'step-2 is not sent under a policy it was not decided under');
    assert.equal(asked.length, 2, 'after the resume the planner decides again');
    const brief = renderFullBrief(asked[1]!, SEED_MODEL_NOTES).text;
    const lines = resultLines(asked[1]!).filter((line) => line.startsWith('- step-2,') || /polic/i.test(line));
    assert.deepEqual(lines.map((line) => line.replace(/^- step-2, [^:]+: /, '')), [NOT_SENT],
      'one line says the step was not sent because the policy changed after it was decided');
    assert.ok(!/revision/i.test(brief), 'the brief names no revision');
    const confirmations = await database.listDispatchConfirmations(task.taskId);
    assert.deepEqual(confirmations.map(({ decision, action }) =>
      [decision, action.kind === 'create_assignment' ? action.objective : action.instruction]),
    [['pending', PART_TWO]], 'the step sent again waits for the confirmation the new policy asks for');
    assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  });
}

// Live capacity follows the current policy. A turn keeps its original authorization and its send refuses it.
test('a queued step reaches stale-policy refusal after the owner raises the live cap',
  async (t) => {
    const scenario = await twoSteps(t, 'raised-cap', {
      pools: 2,
      // Two native turns, one of them kept for a planner turn, raised to three.
      first: (decided) => { decided.autonomy.max_parallel_native_turns = 2; },
      next: (next) => { next.autonomy.max_parallel_native_turns = 3; },
      save: (item, { part1, part2 }) => item.kind === 'open_session' && !part2 && part1?.state.turn === 'running',
    });
    const [first] = scenario.endpoints;
    first!.submitAsRunning = true;
    first!.observeAsRunning = true;
    const { database, service, task, sent, clock } = scenario;
    await service.runUntilIdle();
    clock.advanceTo('2026-09-19T00:20:00.000Z');
    await service.runUntilIdle();

    assert.equal(scenario.savedWhen(), null, 'the cap was raised while step-2 waited for a turn');
    assert.deepEqual(sent(), ['Part one.']);
    assert.deepEqual((await database.listAttempts(task.taskId)).map(({ request }) => request.objective), ['Part one.', 'Part two.'],
      'the raised cap lets the old step reach its send authority check');
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['running', 'blocked']);
    const stale = (await database.listAttempts(task.taskId))[1]!;
    assert.equal(stale.sendStartedAt, undefined, 'stale work never reaches a native send');
  });

/** Every line the brief's REFUSED lists. */
function refusedLines(input: RouterInput): string[] {
  const lines = renderFullBrief(input, SEED_MODEL_NOTES).text.split('\n');
  const start = lines.indexOf('REFUSED:');
  if (start < 0) return [];
  const listed: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('- ')) break;
    listed.push(line);
  }
  return listed;
}

/** Each step's line of a brief, by the step's label, with its option left out. */
function stepLines(input: RouterInput): Record<string, string> {
  return Object.fromEntries(resultLines(input).flatMap((line) => {
    const step = /^- (step-\d+), [^:]+: (.*)$/.exec(line);
    return step ? [[step[1]!, step[2]!]] : [];
  }));
}

/** The steps the owner was asked to confirm, by label, with how each confirmation ended. */
async function proposed(database: Awaited<ReturnType<typeof twoSteps>>['database'], taskId: string) {
  return (await database.listDispatchConfirmations(taskId)).map(({ decision, action }) => [action.actionId, decision])
    .toSorted();
}

/** A policy change that leaves per-step confirmation as it was. */
const keepAwakeOff = (next: UserPolicy) => { next.autonomy.keep_awake_while_working = false; };

// A decided step with no turn yet is stopped at its route, the first place it is acted on: the planned route of a
// decision's second step, run after the owner saved a policy, refuses it for the policy, and the next brief names it
// once.
test('a step whose planned route had not run when the owner saved a policy is not sent under it, and opens no chat',
  async (t) => {
  // Neither step reaches its product, so the planner finishes rather than send one again.
  const { database, service, task, asked, sent } = await twoSteps(t, 'planned-route', {
    pools: 2, next: askPerStep, again: finishDecision(),
    save: (item) => item.kind === 'route' && item.payload.frontierIndex === 1,
  });
  await service.runUntilIdle();
  assert.equal((await database.readTask(task.taskId))?.state, 'paused', 'the new policy waits for the owner');
  assert.equal(asked.length, 1, 'the planner is asked nothing before the owner resumes');

  await service.resumeTask(task.taskId);
  await service.runUntilIdle();

  assert.deepEqual(sent(), [], 'neither step decided before the policy was saved is sent under it');
  assert.equal(asked.length, 2);
  assert.deepEqual(stepLines(asked[1]!), { 'step-1': NOT_SENT }, 'step-1, composed before the save, has its send\'s line');
  assert.deepEqual(refusedLines(asked[1]!), [notSentLine('step-2')], 'step-2, stopped at its route, is named once');
  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ planning }) => planning.actionId), ['step-1'],
    'step-2 makes no assignment, so no chat opens for it');
  assert.ok(!/revision/i.test(renderFullBrief(asked[1]!, SEED_MODEL_NOTES).text), 'the brief names no revision');
});

// The retry bound counts sends, and a step a policy change stopped at its send start never reached its product: once
// the owner resumes, the planner's step on the same option goes out. The stopped step is not counted as sent without a
// reply, so the owner is not asked about an option that was sent none.
test('a step a policy change stopped at its send start does not count toward the retry bound', async (t) => {
  const { database, service, task, sent } = await twoSteps(t, 'retry-bound', {
    pools: 2, next: keepAwakeOff, save: (item) => item.kind === 'route' && item.payload.frontierIndex === 1,
  });
  await service.runUntilIdle();
  assert.deepEqual(sent(), []);
  await service.resumeTask(task.taskId);
  await service.runUntilIdle();

  assert.deepEqual(sent(), [PART_TWO], 'the step sent again reaches its product');
  assert.deepEqual((await database.listEvents(task.taskId)).map(({ type }) => type)
    .filter((type) => type === 'user_question' || type === 'assignment_budget_exhausted'), [],
  'the owner is asked nothing');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

// "New assignments per task" counts the assignments the task made: one whose step a policy change stopped at its send
// start was made, so with a cap of one the step sent again after Resume is past the cap, and the owner is asked.
test('the assignment cap counts every assignment the task made, one a policy change stopped at its send included',
  async (t) => {
    const { database, service, task, sent } = await twoSteps(t, 'cap-counts', {
      pools: 2, steps: [{ to: 'fake/work/model', instruction: PART_TWO }],
      first: (decided) => { decided.autonomy.max_new_assignments_per_task = 1; }, next: keepAwakeOff,
      save: (item, { part2 }) => item.kind === 'send' && item.payload.attemptId === part2?.attemptId,
    });
    await service.runUntilIdle();
    assert.deepEqual(sent(), []);
    await service.resumeTask(task.taskId);
    await service.runUntilIdle();

    assert.deepEqual(sent(), [], 'the step sent again is past the cap');
    assert.equal((await database.listAssignments(task.taskId)).length, 1);
    assert.ok((await database.listEvents(task.taskId)).some(({ type }) => type === 'assignment_budget_exhausted'),
      'the owner is asked about the cap');
  });

// A step decided before the owner saved a policy may not be sent, so its route stops it before the cap is counted: a
// decision's third step, whose route runs after the save while the first two, stopped at their sends, fill the cap, is
// named as not sent in the next brief, and the task is not paused as past the cap. That brief goes as soon as the first
// step is blocked, without waiting for the second.
test('a step decided before the owner saved a policy is stopped at its route, not at the cap', async (t) => {
  const { database, service, task, asked, sent } = await twoSteps(t, 'stale-at-cap', {
    pools: 2, first: (decided) => { decided.autonomy.max_new_assignments_per_task = 2; }, next: keepAwakeOff,
    steps: [...BOTH_PARTS, { to: 'fake/work/model', instruction: 'Part three.' }], again: finishDecision(),
    save: (item) => item.kind === 'route' && item.payload.frontierIndex === 2,
  });
  await service.runUntilIdle();
  await service.resumeTask(task.taskId);
  await service.runUntilIdle();

  assert.deepEqual(sent(), []);
  assert.ok(!(await database.listEvents(task.taskId)).some(({ type }) => type === 'assignment_budget_exhausted'),
    'the task is not paused as past the cap');
  assert.equal(asked.length, 2);
  assert.deepEqual(stepLines(asked[1]!), { 'step-1': NOT_SENT }, 'the first, stopped at its send, is told at once');
  assert.deepEqual(refusedLines(asked[1]!), [notSentLine('step-3')], 'the third, stopped at its route, is named once');
});

// A step the owner was asked to confirm when they saved a policy cannot be sent, so its confirmation expires; the next
// brief says why in the send check's words. The decision's other step, whose route waited behind that question, is
// never put to the owner: its route stops it.
test('a step awaiting the owner\'s confirmation when a policy is saved is not sent, and the brief says why',
  async (t) => {
    // A third step: one before its frontier's last leaves routing to the last, so the planner is asked once all are
    // named, not before the last one's route runs.
    const { database, service, task, asked, sent, saveNext } = await twoSteps(t, 'awaiting-confirmation', {
      pools: 2, first: askPerStep, next: keepAwakeOff, save: () => false,
      steps: [...BOTH_PARTS, { to: 'fake/work/model', instruction: 'Part three.' }],
    });
    await service.runUntilIdle();
    assert.deepEqual(await proposed(database, task.taskId), [['step-1', 'pending']]);

    await saveNext();
    await service.resumeTask(task.taskId);
    await service.runUntilIdle();

    assert.deepEqual(sent(), []);
    assert.equal(asked.length, 2);
    assert.deepEqual(refusedLines(asked[1]!).toSorted(),
      [notSentLine('step-1'), notSentLine('step-2'), notSentLine('step-3')],
      'the expired step and the steps behind it are each named once');
    assert.deepEqual(stepLines(asked[1]!), {}, 'neither had a turn');
    assert.deepEqual(await proposed(database, task.taskId), [['step-1', 'expired'], ['step-4', 'pending']],
      'step-2 and step-3 were never put to the owner; the step sent again under the new policy is');
  });

// A save that lands while a decided step's route waits on its own reads and file writes, after the route read the
// policy, is still seen where the step is acted on, so the step is never put to the owner.
test('a step whose route was under way when the owner saved a policy is not put to the owner', async (t) => {
  const { database, service, task, asked, sent, saveNext } = await twoSteps(t, 'save-during-route', {
    pools: 2, first: askPerStep, next: keepAwakeOff, save: () => false, again: finishDecision(),
  });
  // The owner saves the policy while step-1's route lists the folder's files for its brief, which it does after it read
  // the policy and wrote its task's memory files: a read of the latest policy anywhere before the listing misses it.
  const { rootPath } = (await database.readWorkspace('workspace-1'))!;
  let armed = false;
  let saved = false;
  const claim = database.claimNextQueue.bind(database);
  database.claimNextQueue = async (...args) => {
    const item = await claim(...args);
    if (!saved && item?.kind === 'route' && item.payload.frontierIndex === 0 && item.payload.plannedAction) armed = true;
    return item;
  };
  const readdir = fsPromises.readdir;
  t.mock.method(fsPromises, 'readdir', async (path: string, options: { withFileTypes: true }) => {
    if (armed && path === rootPath) {
      armed = false;
      saved = true;
      await saveNext();
    }
    return readdir(path, options);
  });
  await service.runUntilIdle();
  assert.ok(saved);
  assert.deepEqual(await proposed(database, task.taskId), [], 'neither step is put to the owner');
  const paused = await database.readTask(task.taskId);
  assert.deepEqual([paused?.state, paused?.pauseReason], ['paused', 'the policy changed; explicit resume is required']);

  await service.resumeTask(task.taskId);
  await service.runUntilIdle();

  assert.deepEqual(sent(), []);
  assert.equal(asked.length, 2);
  assert.deepEqual(refusedLines(asked[1]!).toSorted(), [notSentLine('step-1'), notSentLine('step-2')],
    'each step decided before the save is named once');
});

// A step deferred until an earlier step's output is released once that output is ready, but it was decided with its
// decision: released after the owner saved a policy, it is stopped at its route, neither put to the owner under the new
// policy nor sent under it.
test('a deferred step released after the owner saved a policy is not sent under it, nor put to the owner',
  async (t) => {
    const { database, service, task, asked, sent } = await twoSteps(t, 'deferred', {
      pools: 2, next: askPerStep,
      steps: [
        { to: 'fake/work/model', instruction: 'Part one.' },
        { to: 'fake/work/model', instruction: PART_TWO, inputs: ['#1'] },
      ],
      save: (item) => item.kind === 'route' && item.payload.reason === 'result_ready',
    });
    await service.runUntilIdle();
    assert.equal((await database.readTask(task.taskId))?.state, 'paused');
    assert.deepEqual(sent(), ['Part one.']);

    await service.resumeTask(task.taskId);
    await service.runUntilIdle();

    assert.deepEqual(sent(), ['Part one.'], 'the deferred step is not sent under a policy saved after its decision');
    assert.equal(asked.length, 2, 'the planner decides again, with the deferred step\'s line');
    assert.deepEqual(refusedLines(asked[1]!), [notSentLine('step-2')]);
    assert.equal(stepLines(asked[1]!)['step-2'], undefined, 'the released step had no turn');
    assert.deepEqual(await proposed(database, task.taskId), [['step-3', 'pending']],
      'the deferred step was never put to the owner; the step sent again under the new policy is');
  });

// A step's route replayed after the step made its assignment, as after a crash before the route's queue item was done,
// is recorded as already sent, found by the step's identity, even when the owner saved a policy in between: the step was
// sent, so no line may say it was not.
for (const kind of ['planned', 'approved'] as const) {
  test(`a step's route replayed after it was sent (${kind}), with a policy saved between, names no step not sent`,
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), `native-ai-policy-after-replay-${kind}-`));
      t.after(() => rm(root, { recursive: true, force: true }));
      const workspaceRoot = join(root, 'workspace');
      await mkdir(workspaceRoot);
      const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
      t.after(() => database.close());
      const first = policy();
      if (kind === 'approved') askPerStep(first);
      await database.savePolicy(first, 0);
      offerTargets(database, targets());
      const endpoint = new FakeEndpoint();
      endpoint.submitAsRunning = true;
      endpoint.observeAsRunning = true;
      // The route that acts on the step: the planned one, or the one the owner's approval queues.
      let stepRoute: QueueItemRecord | undefined;
      const claim = database.claimNextQueue.bind(database);
      database.claimNextQueue = async (...args) => {
        const item = await claim(...args);
        const actsOnStep = kind === 'planned' ? item?.payload.plannedAction : item?.payload.confirmedDispatchId;
        if (item?.kind === 'route' && actsOnStep) stepRoute ??= structuredClone(item);
        return item;
      };
      const service = new CoordinatorService({
        database, endpointResolver: { resolve: async () => endpoint },
        router: { decide: async (routed) => ({ kind: 'send', steps: [{ to: optionTo(routed, TARGET.targetId), instruction: 'Part one.' }] }) },
        clock: new FakeClock(), ids: new SequentialIds(), instanceId: `policy-after-replay-${kind}`,
      });
      await service.start();
      await service.addWorkspace({
        workspaceId: 'workspace-1', rootPath: workspaceRoot, displayName: 'Fixture',
        accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
      });
      const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Do part one.', agentFolder: '.' });
      await service.runUntilIdle({ maxOperations: 12 });
      if (kind === 'approved') {
        const [proposal] = await database.listDispatchConfirmations(task.taskId);
        await service.decideDispatchConfirmation(
          task.taskId, proposal!.approvalId, 'approved', proposal!.revision, proposal!.actionDigest,
        );
        await service.runUntilIdle({ maxOperations: 12 });
      }
      assert.equal(endpoint.submissions, 1, 'the step was sent');

      const current = (await database.readPolicy())!;
      const next = structuredClone(current.policy);
      keepAwakeOff(next);
      await database.savePolicy(next, current.revision);
      await database.enqueue({
        ...stepRoute!, queueItemId: 'replayed', state: 'ready', leaseOwner: null, leaseExpiresAt: null,
      });
      await service.runUntilIdle({ maxOperations: 12 });

      assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'step_not_sent'), [],
        'a step that was sent is never named as not sent');
      const [assignment] = await database.listAssignments(task.taskId);
      assert.ok((await database.listRoutingRuns(task.taskId)).some(({ payload }) =>
        payload.alreadySent === assignment!.assignmentId), 'the replay records the step as already sent');
    });
}
