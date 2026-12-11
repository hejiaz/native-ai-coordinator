import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { plannerReplySchema, type PlannerDecision, type PlannerStep, type RouterInput } from '@native-ai/routing';
import { CoordinatorService, type CoordinatorDatabase } from '../src/index.ts';
import {
  FakeClock, FakeEndpoint, SequentialIds, TARGET, finishDecision, policy, sendDecision, targets,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

// What follows a refusal depends on who can change its answer, never on which check caught it: a choice the menu does
// not offer goes back to the planner whether it is caught when the planner decides, when its step acts, or when its
// turn's send starts.

/** A second mode of the fake account, with an allowance of its own, that the steps go to; the planner stays on TARGET. */
const WORKER = {
  targetId: 'fake-review#provider_default', surfaceId: 'fake-review',
  key: { ...TARGET.key, nativeModeId: 'review' },
};

/** WORKER's allowance, read at 5% left, under the policy's 10% reserve. */
async function belowReserve(database: CoordinatorDatabase): Promise<void> {
  await database.saveSubscriptionResource({
    resourceId: 'resource:review', providerId: 'fake', accountBindingId: 'fake-account',
    quotaScopeId: 'fake-account', quotaPoolId: 'fake/review', revision: 1,
    state: 'fresh', ordinaryUsageAllowed: true, planLabel: 'Test',
    windows: [{ windowId: 'five-hour', usedPercent: 95, resetsAt: '2026-09-19T05:00:00.000Z' }],
    source: 'local_ledger', confidence: 'derived', interactionImpact: 'out_of_band',
    observedAt: '2026-09-19T00:01:00.000Z', expiresAt: '2026-09-19T06:00:00.000Z',
  }, 0);
}

/** A service whose planner answers by `decide`, each task's briefs recorded by its goal; steps may need approval. */
async function scenario(
  t: TestContext,
  name: string,
  decide: (input: RouterInput, asked: number) => PlannerDecision,
  { perStep = false } = {},
) {
  const root = await mkdtemp(join(tmpdir(), `native-ai-refusal-${name}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const permitted = policy();
  permitted.providers.fake!.accounts['fake-account']!.modes.review = {
    enabled: true, models: { model: { enabled: true, efforts: { provider_default: true } } },
  };
  permitted.autonomy.dispatch_without_per_step_confirmation = !perStep;
  await database.savePolicy(permitted, 0);
  const [planner] = targets();
  offerTargets(database, [planner!, {
    entry: { ...structuredClone(planner!.entry), surfaceId: WORKER.surfaceId, nativeModeId: WORKER.key.nativeModeId },
  }]);
  const endpoint = new FakeEndpoint();
  const briefs = new Map<string, RouterInput[]>();
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => {
      const asked = briefs.get(input.instructions[0]!.text) ?? [];
      briefs.set(input.instructions[0]!.text, [...asked, structuredClone(input)]);
      return decide(input, asked.length + 1);
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: `refusal-${name}`,
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const approvePending = async (taskId: string) => {
    const proposal = (await database.listDispatchConfirmations(taskId)).find(({ decision }) => decision === 'pending');
    assert.ok(proposal, 'a step waits for approval');
    await service.decideDispatchConfirmation(
      taskId, proposal.approvalId, 'approved', proposal.revision, proposal.actionDigest,
    );
    await service.runUntilIdle();
  };
  return { database, endpoint, service, briefs, approvePending, permitted };
}

const review = (input: RouterInput) => sendDecision({
  kind: 'create_assignment', targetId: WORKER.targetId, objective: 'Review the draft.', artifactIds: [],
}, input);

async function assertNotPausedForTheOwner(database: CoordinatorDatabase, taskId: string): Promise<void> {
  assert.equal((await database.readTask(taskId))?.state, 'completed');
  assert.deepEqual((await database.listEvents(taskId)).filter(({ type }) =>
    ['routing_rejected', 'configuration_changed', 'operation_failed'].includes(type)).map(({ type }) => type), []);
}

test('a step approved after its option fell below the usage reserve goes back to the planner, as that choice does when '
  + 'the planner makes it', async (t) => {
  const { database, endpoint, service, briefs, approvePending } = await scenario(t, 'approved-create',
    (input, asked) => asked === 1 ? review(input) : finishDecision(), { perStep: true });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Review it.', agentFolder: '.' });
  await service.runUntilIdle();
  await belowReserve(database);

  await approvePending(task.taskId);

  assert.equal(endpoint.submissions, 0, 'nothing is sent to an option out of usage');
  const asked = briefs.get('Review it.')!;
  assert.equal(asked.length, 2, 'the planner is asked again');
  assert.ok(asked[1]!.refused!.some(({ summary }) => summary.startsWith('your last decision was refused and not executed: ') &&
    summary.includes(`target not in the eligible catalog: ${WORKER.targetId}`)), JSON.stringify(asked[1]!.refused));
  assert.ok(asked[1]!.unavailable?.some(({ targetId }) => targetId === WORKER.targetId),
    'and its brief shows the option out of usage');
  await assertNotPausedForTheOwner(database, task.taskId);
});

test('a session continued after its option fell below the usage reserve goes back to the planner too', async (t) => {
  const { database, endpoint, service, briefs, approvePending } = await scenario(t, 'approved-continue',
    (input, asked) => asked === 1 ? review(input) : asked === 2 ? sendDecision({
      kind: 'continue_session', sessionId: input.activeSessions[0]!.sessionId, instruction: 'Now shorten it.',
      artifactIds: [],
    }, input) : finishDecision(), { perStep: true });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Review it.', agentFolder: '.' });
  await service.runUntilIdle();
  await approvePending(task.taskId);
  assert.equal(endpoint.submissions, 1, 'the first step ran');
  await belowReserve(database);

  await approvePending(task.taskId);

  assert.equal(endpoint.submissions, 1, 'the continuation is not sent to an option out of usage');
  const asked = briefs.get('Review it.')!;
  assert.equal(asked.length, 3, 'the planner is asked again');
  assert.ok(asked[2]!.refused!.some(({ summary }) => summary.startsWith('your last decision was refused and not executed: ') &&
    summary.includes(`session target is no longer eligible; future turns are denied: ${WORKER.targetId}`)),
  JSON.stringify(asked[2]!.refused));
  await assertNotPausedForTheOwner(database, task.taskId);
});

// A session that ran one of the task's steps is named by that step, in the brief and in what the planner is told: its id
// is a name the brief never gave it. So a continuation whose session closed before the step acts is refused by the name.
for (const decided of ['planned', 'approved'] as const) {
  test(`a continuation ${decided} for a session that has closed since goes back to the planner, which is told the `
    + 'session by its step', async (t) => {
    const perStep = decided === 'approved';
    const { database, endpoint, service, briefs, approvePending } = await scenario(t, `continue-closed-${decided}`,
      (input, asked) => asked === 1 ? review(input) : asked === 2 ? sendDecision({
        kind: 'continue_session', sessionId: input.activeSessions[0]!.sessionId, instruction: 'Now shorten it.',
        artifactIds: [],
      }, input) : finishDecision(), { perStep });
    const close = async (taskId: string) => {
      const [chat] = (await database.listAssignments(taskId)).map(({ sessionId }) => sessionId);
      await database.closeSession(chat!, (await database.readSession(chat!))!.updatedAt, '2026-09-19T00:05:00.000Z');
    };
    // Planned, the session closes once the continuation is decided, before its route acts on it.
    let closed = false;
    const claim = database.claimNextQueue.bind(database);
    database.claimNextQueue = async (...args) => {
      const item = await claim(...args);
      if (!perStep && !closed && item?.kind === 'route' &&
        (item.payload.plannedAction as { kind?: string } | undefined)?.kind === 'continue_session') {
        closed = true;
        await close(item.taskId!);
      }
      return item;
    };
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Review it.', agentFolder: '.' });
    await service.runUntilIdle();
    if (perStep) {
      await approvePending(task.taskId);
      // Approved, it closes while the continuation waits for the owner's approval.
      closed = true;
      await close(task.taskId);
      await approvePending(task.taskId);
    }

    assert.ok(closed);
    assert.equal(endpoint.submissions, 1, 'only step-1 was sent');
    const asked = briefs.get('Review it.')!;
    assert.equal(asked.length, 3, 'the planner is asked again');
    assert.deepEqual(asked[2]!.refused!.map(({ summary }) => summary),
      ['your last decision was refused and not executed: step-2: session step-1 is not currently bound']);
    await assertNotPausedForTheOwner(database, task.taskId);
  });
}

test('a send its start refuses fails as not sent, and its task routes again with the reason in the planner\'s brief',
  async (t) => {
    const { database, endpoint, service, briefs } = await scenario(t, 'send-start',
      (input, asked) => asked === 1 ? review(input) : finishDecision());
    // The allowance is read below the reserve between the turn's prepare and its send.
    let read = false;
    endpoint.preflight = async () => {
      if (!read) await belowReserve(database);
      read = true;
    };
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Review it.', agentFolder: '.' });

    await service.runUntilIdle();

    assert.equal(endpoint.submissions, 0);
    const [attempt] = await database.listAttempts(task.taskId);
    assert.deepEqual([attempt?.sendStartedAt, attempt?.state.delivery], [undefined, 'failed']);
    const asked = briefs.get('Review it.')!;
    assert.equal(asked.length, 2, 'the task routed again and its planner was asked');
    assert.ok(asked[1]!.outcomeContext.some(({ status, finding }) => status === 'blocked' &&
      /native target has no usage to spend: 5% left, below the 10% reserve/.test(finding)),
    JSON.stringify(asked[1]!.outcomeContext));
    await assertNotPausedForTheOwner(database, task.taskId);
  });

/** Runs `then` once, when the `nth` open_session item is taken up, before its open starts. */
function beforeOpen(database: CoordinatorDatabase, nth: number, then: () => Promise<void>): void {
  const claim = database.claimNextQueue.bind(database);
  let opens = 0;
  database.claimNextQueue = async (...args) => {
    const item = await claim(...args);
    if (item?.kind === 'open_session' && ++opens === nth) await then();
    return item;
  };
}

test('an open its start refuses routes its task again, with the reason in the planner\'s brief', async (t) => {
  const { database, endpoint, service, briefs } = await scenario(t, 'open-start',
    (input, asked) => asked === 1 ? review(input) : finishDecision());
  // The allowance is read below the reserve after the step acted and before its new chat opens.
  beforeOpen(database, 1, () => belowReserve(database));
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Review it.', agentFolder: '.' });

  await service.runUntilIdle();

  assert.deepEqual([endpoint.createCalls, endpoint.submissions], [0, 0], 'no chat opens on an option out of usage');
  const asked = briefs.get('Review it.')!;
  assert.equal(asked.length, 2, 'the task routed again and its planner was asked');
  assert.ok(asked[1]!.refused!.some(({ summary }) =>
    /native target has no usage to spend: 5% left, below the 10% reserve/.test(summary)),
  JSON.stringify(asked[1]!.refused));
  await assertNotPausedForTheOwner(database, task.taskId);
});

test('a continued session whose option falls below the reserve before its turn is reserved is refused at its send, '
  + 'and its task routes again', async (t) => {
  const { database, endpoint, service, briefs } = await scenario(t, 'continue-reserve',
    (input, asked) => asked === 1 ? review(input) : asked === 2 ? sendDecision({
      kind: 'continue_session', sessionId: input.activeSessions[0]!.sessionId, instruction: 'Now shorten it.',
      artifactIds: [],
    }, input) : finishDecision());
  // The allowance is read below the reserve after the continuation acted and before its open reserves its turn.
  beforeOpen(database, 2, () => belowReserve(database));
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Review it.', agentFolder: '.' });

  await service.runUntilIdle();

  assert.equal(endpoint.submissions, 1, 'only the first step was sent');
  const [, continued] = await database.listAttempts(task.taskId);
  assert.deepEqual([continued?.sendStartedAt, continued?.state.delivery], [undefined, 'failed']);
  const asked = briefs.get('Review it.')!;
  assert.equal(asked.length, 3, 'the task routed again and its planner was asked');
  assert.ok(asked[2]!.outcomeContext.some(({ status, finding }) => status === 'blocked' &&
    /native target has no usage to spend: 5% left, below the 10% reserve/.test(finding)),
  JSON.stringify(asked[2]!.outcomeContext));
  await assertNotPausedForTheOwner(database, task.taskId);
});

/** What a step may be sent to, as the planner's reply schema allows. */
function stepChoices(input: RouterInput): unknown {
  const schema = plannerReplySchema(input) as {
    properties: { steps: { anyOf: [{ items: { properties: { to: { enum?: string[] } } } }] } };
  };
  return schema.properties.steps.anyOf[0].items.properties.to.enum;
}

test('a task pinned to an exact session is offered only continuing it, so its planner spends no turn on a new chat',
  async (t) => {
    const { database, endpoint, service, briefs } = await scenario(t, 'pinned', (input, asked) => {
      if (input.instructions[0]!.text === 'Draft it.') return asked === 1 ? review(input) : finishDecision();
      return asked === 1 ? sendDecision({
        kind: 'continue_session', sessionId: input.activeSessions[0]!.sessionId, instruction: 'Now shorten it.',
        artifactIds: [],
      }, input) : finishDecision();
    });
    const seed = await service.createTask({ workspaceId: 'workspace-1', goal: 'Draft it.', agentFolder: '.' });
    await service.runUntilIdle();
    const [chat] = (await database.listAssignments(seed.taskId)).map(({ sessionId }) => sessionId);
    assert.ok(chat);
    const task = await service.createTask({
      workspaceId: 'workspace-1', goal: 'Shorten it.', agentFolder: '.', constraints: { pinSessionIds: [chat] },
    });

    await service.runUntilIdle();

    const asked = briefs.get('Shorten it.')!;
    assert.deepEqual(stepChoices(asked[0]!), [chat], 'its menu holds the pinned session alone, no new chat');
    assert.equal(asked.length, 2, 'asked once to choose, then once the continuation answered');
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ sessionId }) => sessionId), [chat]);
    assert.equal(endpoint.createCalls, 1, 'only the seed task opened a chat');
    await assertNotPausedForTheOwner(database, task.taskId);
  });

// A chat of a mode that takes one turn (Gemini Deep Research) is never continued, and a pinned task opens no new chat,
// so such a pin leaves its planner no choice to make.
test('a task pinned to a chat that takes one turn pauses for the owner before its planner spends a turn', async (t) => {
  const { database, service, briefs } = await scenario(t, 'pinned-one-turn',
    (input, asked) => asked === 1 ? review(input) : finishDecision());
  const seed = await service.createTask({ workspaceId: 'workspace-1', goal: 'Draft it.', agentFolder: '.' });
  await service.runUntilIdle();
  const [chat] = (await database.listAssignments(seed.taskId)).map(({ sessionId }) => sessionId);
  assert.ok(chat);
  const [planner] = targets();
  const oneTurn = {
    entry: { ...structuredClone(planner!.entry), surfaceId: WORKER.surfaceId, nativeModeId: WORKER.key.nativeModeId },
  };
  oneTurn.entry.operations.activate_idle_turn = { support: 'unsupported', evidence: 'policy_assessment' };
  offerTargets(database, [planner!, oneTurn]);
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'Shorten it.', agentFolder: '.', constraints: { pinSessionIds: [chat] },
  });

  await service.runUntilIdle();

  assert.equal(briefs.get('Shorten it.'), undefined, 'its planner is never asked');
  const paused = await database.readTask(task.taskId);
  assert.deepEqual([paused?.state, paused?.pauseReason],
    ['paused', 'No pinned exact native session is currently available.']);
  assert.deepEqual((await database.listEvents(task.taskId)).map(({ type }) => type), ['instruction', 'routing_blocked']);
});

test('a task pinned to a chat that has closed pauses for the owner before its planner spends a turn', async (t) => {
  const { database, service, briefs } = await scenario(t, 'pinned-closed',
    (input, asked) => asked === 1 ? review(input) : finishDecision());
  const seed = await service.createTask({ workspaceId: 'workspace-1', goal: 'Draft it.', agentFolder: '.' });
  await service.runUntilIdle();
  const [chat] = (await database.listAssignments(seed.taskId)).map(({ sessionId }) => sessionId);
  assert.ok(chat);
  await database.closeSession(chat, (await database.readSession(chat))!.updatedAt, '2026-09-19T00:05:00.000Z');
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'Shorten it.', agentFolder: '.', constraints: { pinSessionIds: [chat] },
  });

  await service.runUntilIdle();

  assert.equal(briefs.get('Shorten it.'), undefined, 'its planner is never asked');
  const paused = await database.readTask(task.taskId);
  assert.deepEqual([paused?.state, paused?.pauseReason],
    ['paused', 'No pinned exact native session is currently available.']);
  assert.deepEqual((await database.listEvents(task.taskId)).map(({ type }) => type), ['instruction', 'routing_blocked']);
});

for (const decided of ['planned', 'approved'] as const) {
  test(`a step ${decided} for a pinned chat whose option a policy saved since disables is named not sent, not dropped `
    + 'by the pinned check', async (t) => {
    const perStep = decided === 'approved';
    const { database, service, briefs, approvePending } = await scenario(t, `pinned-stale-${decided}`,
      (input, asked) => {
        if (input.instructions[0]!.text === 'Draft it.') return asked === 1 ? review(input) : finishDecision();
        return asked === 1 ? sendDecision({
          kind: 'continue_session', sessionId: input.activeSessions[0]!.sessionId, instruction: 'Now shorten it.',
          artifactIds: [],
        }, input) : finishDecision();
      }, { perStep });
    const seed = await service.createTask({ workspaceId: 'workspace-1', goal: 'Draft it.', agentFolder: '.' });
    await service.runUntilIdle();
    if (perStep) await approvePending(seed.taskId);
    const [chat] = (await database.listAssignments(seed.taskId)).map(({ sessionId }) => sessionId);
    assert.ok(chat);
    const reviewEnabled = async (enabled: boolean) => {
      const current = (await database.readPolicy())!;
      const next = structuredClone(current.policy);
      next.providers.fake!.accounts['fake-account']!.modes.review!.enabled = enabled;
      await database.savePolicy(next, current.revision);
    };
    // The owner disables the pinned chat's option once the step is decided, before its route acts on it.
    let saved = false;
    const claim = database.claimNextQueue.bind(database);
    database.claimNextQueue = async (...args) => {
      const item = await claim(...args);
      if (!saved && item?.kind === 'route' && item.taskId !== seed.taskId &&
        (perStep ? typeof item.payload.confirmedDispatchId === 'string' : item.payload.plannedAction !== undefined)) {
        saved = true;
        await reviewEnabled(false);
      }
      return item;
    };
    const task = await service.createTask({
      workspaceId: 'workspace-1', goal: 'Shorten it.', agentFolder: '.', constraints: { pinSessionIds: [chat] },
    });
    await service.runUntilIdle();
    if (perStep) await approvePending(task.taskId);

    assert.ok(saved);
    assert.equal((await database.listAssignments(task.taskId)).length, 0, 'the step makes no assignment');
    const paused = await database.readTask(task.taskId);
    assert.deepEqual([paused?.state, paused?.pauseReason],
      ['paused', 'the policy changed; explicit resume is required']);
    await reviewEnabled(true);
    await service.resumeTask(task.taskId);
    await service.runUntilIdle();
    const asked = briefs.get('Shorten it.')!;
    assert.deepEqual(asked.at(-1)!.refused!.map(({ summary }) => summary),
      ['the policy changed after step-1 was decided, so it was not sent']);
  });
}

/** Disables WORKER's option once step-1's result is in, before the route that releases the steps deferred on it. */
function disableWorkerOnResult(database: CoordinatorDatabase): () => boolean {
  let saved = false;
  const claim = database.claimNextQueue.bind(database);
  database.claimNextQueue = async (...args) => {
    const item = await claim(...args);
    if (!saved && item?.kind === 'route' && item.payload.reason === 'result_ready') {
      saved = true;
      const current = (await database.readPolicy())!;
      const next = structuredClone(current.policy);
      next.providers.fake!.accounts['fake-account']!.modes.review!.enabled = false;
      await database.savePolicy(next, current.revision);
    }
    return item;
  };
  return () => saved;
}

/** How each run that released `taskId`'s deferred steps finished: its state, and the record it finished with. */
async function releases(database: CoordinatorDatabase, taskId: string) {
  return (await database.listRoutingRuns(taskId)).filter(({ payload }) => 'released' in payload)
    .map(({ state, payload: { targetsHash: _targets, triggerEventIds: _triggers, ...record } }) => ({ state, record }));
}

test('a deferred step released after a policy save that disables its option is named not sent, not refused as the '
  + 'planner\'s decision', async (t) => {
  const { database, endpoint, service, briefs } = await scenario(t, 'released-stale', (_input, asked) =>
    asked === 1 ? { kind: 'send', steps: [
      { to: 'fake/work/model', instruction: 'Draft it.' },
      { to: 'fake/review/model', instruction: 'Review the draft.', inputs: ['#1'] },
    ] } : finishDecision());
  const saved = disableWorkerOnResult(database);
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Draft and review it.', agentFolder: '.' });
  await service.runUntilIdle();
  assert.ok(saved());
  assert.equal((await database.readTask(task.taskId))?.state, 'paused', 'the new policy waits for the owner');

  await service.resumeTask(task.taskId);
  // The route the resume queues releases step-2, and its run is done with it, so it is not released again.
  await service.runUntilIdle({ maxOperations: 1 });
  const line = 'the policy changed after step-2 was decided, so it was not sent';
  assert.deepEqual(await releases(database, task.taskId),
    [{ state: 'completed', record: { released: [], unresolved: ['step-2'], rejected: line } }]);
  await service.runUntilIdle();

  assert.equal(endpoint.submissions, 1, 'only step-1 was sent');
  const asked = briefs.get('Draft and review it.')!;
  assert.equal(asked.length, 2);
  assert.deepEqual(asked[1]!.refused!.map(({ summary }) => summary), [line]);
  assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'router_decision_rejected'), [],
    'no decision of the planner\'s was refused, so none counts toward the refusals that pause the task');
});

// A decided step is first acted on where its route checks the menu: one whose policy the owner replaced is named not
// sent there even when its option has since left the menu for another reason, not refused as the planner's decision.
test('a step approved before its option fell below the usage reserve and a policy save is named not sent, not refused '
  + 'as the planner\'s decision', async (t) => {
  const { database, endpoint, service, briefs } = await scenario(t, 'approved-stale-reserve',
    (input, asked) => asked === 1 ? review(input) : finishDecision(), { perStep: true });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Review it.', agentFolder: '.' });
  await service.runUntilIdle();
  const [proposal] = await database.listDispatchConfirmations(task.taskId);
  assert.ok(proposal);
  await service.decideDispatchConfirmation(
    task.taskId, proposal.approvalId, 'approved', proposal.revision, proposal.actionDigest,
  );
  // Before the approved step's route runs, its option falls below the reserve and the owner saves a policy.
  await belowReserve(database);
  const current = (await database.readPolicy())!;
  await database.savePolicy(structuredClone(current.policy), current.revision);
  await service.runUntilIdle();
  assert.equal((await database.readTask(task.taskId))?.state, 'paused', 'the new policy waits for the owner');

  await service.resumeTask(task.taskId);
  await service.runUntilIdle();

  assert.equal(endpoint.submissions, 0);
  const asked = briefs.get('Review it.')!;
  assert.equal(asked.length, 2);
  assert.deepEqual(asked[1]!.refused!.map(({ summary }) => summary),
    ['the policy changed after step-1 was decided, so it was not sent']);
  assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'router_decision_rejected'), [],
    'no decision of the planner\'s was refused, so none counts toward the refusals that pause the task');
});

// The save disables the option of the second to last deferred step and keeps the others', so a step the latest menu
// cannot resolve comes before one it can. The steps are named as the planner numbered them all the same, step-10 after
// step-9.
for (const [count, deferred, words] of [
  ['two', 2, 'step-2 and step-3'],
  ['nine', 9, 'step-2, step-3, step-4, step-5, step-6, step-7, step-8, step-9 and step-10'],
] as const) {
  test(`${count} deferred steps released together after a policy save are named not sent in one line, in their order`,
    async (t) => {
      const ids = Array.from({ length: deferred }, (_id, index) => `step-${index + 2}`);
      const steps: PlannerStep[] = [{ to: 'fake/work/model', instruction: 'Draft it.' }, ...ids.map((id) => ({
        to: id === ids.at(-2) ? 'fake/review/model' : 'fake/work/model', instruction: `Do ${id}.`, inputs: ['#1'],
      }))];
      const { database, endpoint, service, briefs } = await scenario(t, `released-stale-${count}`, (_input, asked) =>
        asked === 1 ? { kind: 'send', steps } : finishDecision());
      disableWorkerOnResult(database);
      const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Do it in parts.', agentFolder: '.' });
      await service.runUntilIdle();
      await service.resumeTask(task.taskId);
      // The route the resume queues releases the steps, and its run is done with them all.
      await service.runUntilIdle({ maxOperations: 1 });
      const line = `the policy changed after ${words} were decided, so they were not sent`;
      assert.deepEqual(await releases(database, task.taskId),
        [{ state: 'completed', record: { released: [], unresolved: ids, rejected: line } }]);
      await service.runUntilIdle();

      assert.equal(endpoint.submissions, 1, 'only step-1 was sent');
      assert.deepEqual(briefs.get('Do it in parts.')!.at(-1)!.refused!.map(({ summary }) => summary), [line]);
      assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    });
}

test('a deferred step released under the policy it was decided under is sent, whatever revision the task\'s '
  + 'instructions are at', async (t) => {
  const { database, endpoint, service, briefs } = await scenario(t, 'released-current', (_input, asked) =>
    asked === 1 ? { kind: 'send', steps: [
      { to: 'fake/work/model', instruction: 'Draft it.' },
      { to: 'fake/review/model', instruction: 'Review the draft.', inputs: ['#1'] },
    ] } : finishDecision());
  // Each step opens a chat of its own.
  endpoint.uniqueCreateLocators = true;
  // A save before the task is made, so its steps are decided under the policy's second revision and its instructions'
  // first: the release compares the policy's.
  const current = (await database.readPolicy())!;
  await database.savePolicy(structuredClone(current.policy), current.revision);
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Draft and review it.', agentFolder: '.' });
  assert.deepEqual([task.instructionRevision, task.policyRevision], [1, 2]);

  await service.runUntilIdle();

  assert.equal(endpoint.submissions, 2, 'the released step was sent');
  assert.deepEqual(briefs.get('Draft and review it.')!.at(-1)!.refused ?? [], []);
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

// A deferred step was decided by the planner's latest decision, the one that deferred it: one made after the owner saved
// a policy and resumed is released under that policy, not judged by the policy of an earlier decision of the task.
test('a deferred step of a decision made after a policy save and Resume is released under that decision\'s policy, '
  + 'and sent', async (t) => {
  const { database, endpoint, service, briefs } = await scenario(t, 'released-later-decision', (_input, asked) =>
    asked === 1 ? { kind: 'send', steps: [{ to: 'fake/work/model', instruction: 'Draft it.' }] }
    : asked === 2 ? { kind: 'send', steps: [
      { to: 'fake/work/model', instruction: 'Draft it again.' },
      { to: 'fake/review/model', instruction: 'Review the new draft.', inputs: ['#1'] },
    ] } : finishDecision());
  endpoint.uniqueCreateLocators = true;
  // The owner saves a policy, its options as they were, once the first decision's step is in.
  let saved = false;
  const claim = database.claimNextQueue.bind(database);
  database.claimNextQueue = async (...args) => {
    const item = await claim(...args);
    if (!saved && item?.kind === 'route' && item.payload.reason === 'result_ready') {
      saved = true;
      const current = (await database.readPolicy())!;
      await database.savePolicy(structuredClone(current.policy), current.revision);
    }
    return item;
  };
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Draft it twice.', agentFolder: '.' });
  await service.runUntilIdle();
  assert.ok(saved);
  assert.equal((await database.readTask(task.taskId))?.state, 'paused', 'the new policy waits for the owner');

  await service.resumeTask(task.taskId);
  await service.runUntilIdle();

  assert.equal(endpoint.submissions, 3, 'the step the second decision deferred was released and sent');
  assert.deepEqual(briefs.get('Draft it twice.')!.at(-1)!.refused ?? [], []);
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

test('a frontier whose steps all went stale routes again once, so its planner is not asked twice about one state',
  async (t) => {
    const { database, endpoint, service, briefs } = await scenario(t, 'stale-frontier', (input, asked) =>
      asked === 1 ? review(input) : finishDecision());
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Review it.', agentFolder: '.' });
    // In place of the task's first route, a frontier of two steps planned on an instruction the task has moved past. A
    // newer instruction drops a frontier still queued, so only one being taken up as it lands goes stale this way; a
    // policy saved since stops each step as not sent instead.
    const initial = await database.claimNextQueue('test-setup', '2026-09-19T01:00:00.000Z', '2999-01-01T00:00:00.000Z');
    await database.finishQueue(initial!.queueItemId, 'done', '2026-09-19T00:00:00.000Z');
    const at = '2026-09-19T00:00:00.000Z';
    await database.beginRouting({
      routingRunId: 'earlier-planning-decision', taskId: task.taskId, inputRevision: task.instructionRevision - 1,
      policyRevision: task.policyRevision, payload: {}, at,
    });
    await database.finishRouting('earlier-planning-decision', 'completed', {}, at);
    for (const [frontierIndex, targetId] of [WORKER.targetId, TARGET.targetId].entries()) {
      await database.enqueue({
        queueItemId: `stale-step-${frontierIndex}`, taskId: task.taskId, kind: 'route', urgency: 85, availableAt: at,
        leaseOwner: null, leaseExpiresAt: null, state: 'ready', createdAt: at, updatedAt: at,
        payload: {
          parentDecisionId: 'earlier-planning-decision', frontierIndex, frontierCount: 2,
          plannedAction: {
            actionId: `step-${frontierIndex + 1}`, kind: 'create_assignment', targetId, objective: 'Check it.',
            artifactIds: [], artifactRevisions: {},
          },
        },
      });
    }

    await service.runUntilIdle();

    const asked = briefs.get('Review it.')!;
    assert.equal(asked.length, 2);
    assert.equal(asked[1]!.outcomeContext.length, 1, 'asked next only once the step it sent then had answered');
    assert.equal(endpoint.submissions, 1, 'neither stale step was sent');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  });
