import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { deriveTargets } from '@native-ai/endpoint/targets';
import { SEED_MODEL_NOTES, type DerivedTarget } from '@native-ai/policy';
import {
  renderFullBrief, resolveSend, validateFrontier, type PlannerDecision,
  type RouterInput,
} from '@native-ai/routing';
import {
  catalogTargetId, type AssignmentRecord, type AttemptRecord, type EventRecord, type NativeSessionRecord,
  type ResolvedTarget, type TaskRecord,
} from '@native-ai/shared';

import { CoordinatorService, RouterTurnPendingError } from '../src/index.ts';
import { buildPlanningInput, type PlanningInputOptions } from '../src/routing/planning-input.ts';
import { browserBinding } from './account-observer-support.ts';
import { taskAuthority, workerRequest } from './canonical-fixtures.ts';
import {
  FakeClock, FakeEndpoint, SequentialIds, TARGET, targets, finishDecision, policy, sendDecision,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

const SNAPSHOT_AT = '2026-09-19T00:00:00.000Z';

/** Minimal valid planning options; the snapshot-integrity guard runs before any other field is read. */
function planningOptions(input: {
  events: readonly EventRecord[];
  routedEventIds: readonly string[];
}): PlanningInputOptions {
  const authority = taskAuthority(8);
  const task: TaskRecord = {
    agentFolder: '.',
    taskId: 'task-snapshot', workspaceId: 'workspace-1', controlRevision: 1,
    goal: 'route exact events', instructionRevision: 1, policyRevision: 0,
    state: 'active', remainingTurnBudget: 8,
    planningPreferences: authority.planningPreferences,
    planningPreferenceRevision: authority.planningPreferenceRevision,
    createdAt: SNAPSHOT_AT, updatedAt: SNAPSHOT_AT,
  };
  return {
    task,
    routedEventIds: input.routedEventIds,
    instructions: [], assignments: [], attempts: [], sessions: [], activeTurns: [], outcomes: [],
    artifacts: [], workspaceFiles: [], events: input.events, jobs: [],
    routingRuns: [], targets: targets(),
    eligibleWorkerTargets: [], activeWorkerSessions: [],
    planningPreferences: authority.planningPreferences, resourceRecords: [], preferExistingSession: true,
    now: SNAPSHOT_AT,
  };
}

/** The task's events no planner was shown yet, in the order a routing run takes them. */
async function unhandledEventIds(
  database: { listEvents(taskId: string): Promise<EventRecord[]> }, taskId: string,
): Promise<string[]> {
  return (await database.listEvents(taskId)).filter(({ handledAt }) => handledAt === undefined)
    .map(({ eventId }) => eventId);
}

// A finish commits only on the events its planner was shown; a result landing while it decided refuses it, and the
// planner's next brief says its finish was not executed, in its terms.
test('a finish refused because a fact landed while the planner decided is named as the last decision not executed',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-stale-finish-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    await database.savePolicy(policy(), 0);
    offerTargets(database, targets());
    const asked: RouterInput[] = [];
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => new FakeEndpoint() },
      router: { decide: async (input) => {
        asked.push(input);
        if (asked.length === 1) {
          await database.appendEvent({
            eventId: 'late-result', taskId: routed, source: 'native', correlationId: 'late-result',
            type: 'result_ready', payload: {}, receivedAt: '2026-09-19T00:01:30.000Z',
          });
        }
        return finishDecision({ answer: 'Done.' });
      } },
      clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'stale-finish',
    });
    let routed = '';
    await service.start();
    await service.addWorkspace({
      workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
      accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
    });
    routed = (await service.createTask({ workspaceId: 'workspace-1', goal: 'finish at once', agentFolder: '.' })).taskId;
    await service.runUntilIdle();

    assert.equal(asked.length, 2, 'the planner is asked again');
    assert.deepEqual(asked[1]!.refused?.map(({ summary }) => summary),
      ['the task changed while you decided, so your last decision was not executed']);
    assert.equal((await database.readTask(routed))?.state, 'completed');
  });

// A run that only waits on work under way decides nothing: a pause landing while it reads stops nothing of it, and no
// line may tell the planner that work it sent, still under way, was not sent.
test('a run that only waits on work under way when its task is paused tells the planner of no refusal', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-waiting-pause-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => { throw new Error('a run that waits asks no planner'); } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'waiting-pause',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'wait on a job', agentFolder: '.' });
  await database.putJob({
    version: 1, jobId: 'job:pending', workspaceId: 'workspace-1', taskId: task.taskId,
    ownerInstanceId: 'waiting-pause', executable: '/bin/true', args: [], cwd: workspaceDir,
    state: 'running', timeoutMs: 30_000, maxOutputBytesPerStream: 1_024,
    createdAt: '2026-09-19T00:00:00.000Z', startedAt: '2026-09-19T00:00:00.000Z',
    updatedAt: '2026-09-19T00:00:00.000Z', stdout: '', stderr: '',
    stdoutTruncated: false, stderrTruncated: false,
  });
  // The owner pauses the task while its route reads.
  const listJobs = database.listJobs.bind(database);
  let armed = true;
  database.listJobs = async (...args: Parameters<typeof listJobs>) => {
    if (armed) {
      armed = false;
      await service.pauseTask(task.taskId);
    }
    return listJobs(...args);
  };
  await service.runUntilIdle({ maxOperations: 3 });

  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'step_not_sent'), [],
    'the planner is told of no refusal');
  assert.deepEqual((await database.listRoutingRuns(task.taskId)).map(({ state, payload }) => [state, payload.waiting]),
    [['completed', ['job:pending']]], 'the run waited on the job');
});

test('router recovery reuses its exact pending-event snapshot and leaves later events for a new turn', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-event-snapshot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  // The snapshot of pending events each planner run routes.
  const snapshots: string[][] = [];
  let routedTaskId = '';
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async (input, context) => {
      snapshots.push((await database.readRoutingRun(context.routingRunId))!.payload.triggerEventIds as string[]);
      if (snapshots.length === 1) {
        // A job of the task's own starts while the turn is open, and runs past it.
        await database.putJob({
          version: 1, jobId: 'job:pending', workspaceId: 'workspace-1', taskId: routedTaskId,
          ownerInstanceId: 'event-snapshot', executable: '/bin/true', args: [], cwd: workspaceDir,
          state: 'running', timeoutMs: 30_000, maxOutputBytesPerStream: 1_024,
          createdAt: '2026-09-19T00:00:00.000Z', startedAt: '2026-09-19T00:00:00.000Z',
          updatedAt: '2026-09-19T00:00:00.000Z', stdout: '', stderr: '',
          stdoutTruncated: false, stderrTruncated: false,
        });
        await database.appendEvent({
          eventId: 'late-event', taskId: routedTaskId, source: 'native', correlationId: 'late-event',
          type: 'result_ready', payload: {}, receivedAt: '2026-09-19T00:01:30.000Z',
        });
        // The run's router turn settles later, which wakes the run as the turn's own settlement does.
        const at = '2026-09-19T00:00:00.000Z';
        await database.enqueue({
          queueItemId: `route:settled:${context.routingRunId}`, taskId: routedTaskId, kind: 'route', urgency: 90,
          availableAt: at, leaseOwner: null, leaseExpiresAt: null, state: 'ready',
          payload: { reason: 'router_turn_settled', routingRunId: context.routingRunId }, createdAt: at, updatedAt: at,
        });
        throw new RouterTurnPendingError();
      }
      return sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Go on.', artifactIds: [],
      }, input);
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'event-snapshot',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'route exact events', agentFolder: '.' });
  routedTaskId = task.taskId;

  await service.runUntilIdle({ maxOperations: 4 });

  assert.equal(snapshots.length, 2);
  assert.deepEqual(snapshots[1], snapshots[0], 'recovery must reuse the original event snapshot');
  assert.ok(!snapshots[1]!.includes('late-event'), 'and so routes no event that came after it');
  const completedRuns = (await database.listRoutingRuns(task.taskId)).filter(({ state }) => state === 'completed');
  assert.ok(completedRuns.every((run) => Array.isArray(run?.payload.triggerEventIds)));
  // The recovered send is stale and handles nothing. Its non-dispatch notice joins the original snapshot and late
  // event; the job still runs, so the next run waits without showing or handling any of them.
  const notSent = (await database.listEvents(task.taskId)).filter(({ type }) => type === 'step_not_sent');
  assert.equal(notSent.length, 1, 'the planner must later learn that its remembered send did not dispatch');
  assert.equal((notSent[0]!.payload as { reason?: string }).reason,
    'the task changed while you decided, so your last decision was not executed');
  const pending = [...snapshots[0]!, 'late-event', notSent[0]!.eventId].sort();
  assert.deepEqual(completedRuns.map((run) => [...run.payload.triggerEventIds as string[]].sort()), [pending],
    'later facts and the non-dispatch notice belong to the next run, not the recovered snapshot');
  assert.deepEqual(completedRuns[0]?.payload.waiting, ['job:pending']);
  assert.deepEqual(await unhandledEventIds(database, task.taskId), completedRuns[0]?.payload.triggerEventIds,
    'a run that waits shows no planner its events, so they stay pending for the planner the job\'s end asks');
});

test('an event whose route came while the task\'s router turn was open is routed once that turn settles', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-event-during-turn-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const turns: string[] = [];
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async (input, context) => {
      turns.push(context.routingRunId);
      if (turns.length === 1) throw new RouterTurnPendingError();
      return sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Go on.', artifactIds: [],
      }, input);
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'event-during-turn',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'carry a late event', agentFolder: '.' });
  await service.runUntilIdle();
  assert.equal(turns.length, 1);
  // While the turn is open, a job of the task's own starts and an event arrives with a route of its own.
  const at = '2026-09-19T00:00:00.000Z';
  await database.putJob({
    version: 1, jobId: 'job:pending', workspaceId: 'workspace-1', taskId: task.taskId,
    ownerInstanceId: 'event-during-turn', executable: '/bin/true', args: [], cwd: workspaceDir,
    state: 'running', timeoutMs: 30_000, maxOutputBytesPerStream: 1_024,
    createdAt: at, startedAt: at, updatedAt: at, stdout: '', stderr: '',
    stdoutTruncated: false, stderrTruncated: false,
  });
  await database.appendLifecycleWake({
    eventId: 'wake', taskId: task.taskId, source: 'native', correlationId: 'wake',
    type: 'material_result', payload: {}, receivedAt: at,
  }, {
    queueItemId: 'route:wake', taskId: task.taskId, kind: 'route', urgency: 90, availableAt: at,
    leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: { reason: 'wake' }, createdAt: at, updatedAt: at,
  });
  await service.runUntilIdle();
  assert.equal(turns.length, 1, 'the event\'s route finds the run open and asks nothing');

  // The open turn settles with a step planned before the job started, which is stale for it.
  await database.enqueue({
    queueItemId: `route:settled:${turns[0]}`, taskId: task.taskId, kind: 'route', urgency: 90,
    availableAt: at, leaseOwner: null, leaseExpiresAt: null, state: 'ready',
    payload: { reason: 'router_turn_settled', routingRunId: turns[0] }, createdAt: at, updatedAt: at,
  });
  await service.runUntilIdle();

  assert.equal(turns.length, 2, 'the turn that settled is read, and the job keeps the planner from another');
  const runs = (await database.listRoutingRuns(task.taskId)).filter(({ state }) => state === 'completed');
  assert.ok((runs.at(-1)?.payload.triggerEventIds as string[] | undefined)?.includes('wake'),
    'the run that settled leaves the event for a routing run of its own');
  assert.deepEqual(runs.at(-1)?.payload.waiting, ['job:pending'], 'which waits on the job without a planner turn');
  assert.deepEqual(await unhandledEventIds(database, task.taskId), runs.at(-1)?.payload.triggerEventIds,
    'and leaves its events pending for the planner the job\'s end asks');
});

test('a terminal router action and its event snapshot commit atomically', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-terminal-route-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  let taskId = '';
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => {
      await database.appendEvent({
        eventId: 'event-during-route', taskId, source: 'native', correlationId: 'event-during-route',
        type: 'material_result', payload: {}, receivedAt: '2026-09-19T00:02:00.000Z',
      });
      return finishDecision({ answer: 'stale answer' });
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'terminal-route',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'answer with all current evidence', agentFolder: '.',
  });
  taskId = task.taskId;

  await service.runUntilIdle({ maxOperations: 1 });

  assert.equal((await database.readTask(task.taskId))?.state, 'active');
  assert.equal((await database.listEvents(task.taskId)).some(({ type }) => type === 'direct_answer'), false);
  assert.equal((await database.listRoutingRuns(task.taskId)).some(({ state }) => state === 'running'), false);
});

// The session's one active turn is the turn lease's: a step for a busy session queues behind its turn (the open waits
// in SessionOpenProcessor), so the menu offers the held session as it offers the free one, and the guard refuses neither.
test('a session a turn holds still takes the planner\'s next step, which waits behind that turn', () => {
  const options = planningOptions({ events: [], routedEventIds: [] });
  const session: NativeSessionRecord = {
    sessionId: 'session:held', controlRevision: 1, purpose: 'worker', requested: TARGET, nativeLocator: 'native:held',
    observedModel: null, observedEffort: null, evidence: 'native_reported', workspaceBindingIds: ['workspace-1'],
    state: 'ready', controllerInstanceId: 'controller', updatedAt: SNAPSHOT_AT,
  };
  const turn: AttemptRecord = {
    attemptId: 'attempt:held', taskId: options.task.taskId, sessionId: session.sessionId, transport: 'fake',
    request: workerRequest({
      attemptId: 'attempt:held', taskId: options.task.taskId, assignmentId: 'assignment:held', instructionRevision: 1,
      objective: 'hold the session',
    }),
    capacityPoolId: 'pool', policyRevision: 0, deliveryFingerprint: 'fingerprint:held',
    state: { delivery: 'acknowledged', turn: 'running', artifact: 'not_expected' },
    preparedAt: SNAPSHOT_AT, sendStartedAt: SNAPSHOT_AT, updatedAt: SNAPSHOT_AT, resultArtifactIds: [],
  };
  const planned = (activeTurns: AttemptRecord[]) => buildPlanningInput({
    ...options, sessions: [session], activeWorkerSessions: [session], activeTurns,
    eligibleWorkerTargets: [TARGET],
  }).input;
  const continued = (input: RouterInput) => {
    const { actions } = resolveSend({ kind: 'send', steps: [{ to: session.sessionId, instruction: 'go on' }] }, input, []);
    return { kinds: actions.map(({ kind }) => kind), verdict: validateFrontier(actions, input) };
  };

  for (const input of [planned([turn]), planned([])]) {
    assert.deepEqual(continued(input), { kinds: ['continue_session'], verdict: { ok: true } });
  }
});

// Their native slots are the turn lease's (one worker turn per capacity pool), which the planner input does not copy.
test('linked Work and Codex share one validated quota coverage whichever of their pools a turn holds', () => {
  const options = planningOptions({ events: [], routedEventIds: [] });
  const native = (accountBindingId: string, nativeModeId: string): ResolvedTarget => {
    const surfaceId = `${accountBindingId}/${nativeModeId}/model`;
    return { surfaceId, targetId: catalogTargetId(surfaceId, 'provider_default'), key: {
      providerId: 'openai', accountBindingId, nativeModeId, modelId: 'model', effortId: 'provider_default',
    } };
  };
  const work = native('account:browser', 'work'), codex = native('official_client:codex', 'coding_agent');
  const offered = [work, codex].map(target => ({ entry: { ...targets()[0]!.entry,
    ...target.key, surfaceId: target.surfaceId } }));
  const held: AttemptRecord = {
    attemptId: 'attempt:held', taskId: options.task.taskId, sessionId: 'session:held', transport: 'browser',
    request: workerRequest({ attemptId: 'attempt:held', taskId: options.task.taskId, assignmentId: 'assignment:held',
      instructionRevision: 1, objective: 'hold one product' }),
    capacityPoolId: 'openai-work', policyRevision: 0, deliveryFingerprint: 'fingerprint:held',
    state: { delivery: 'acknowledged', turn: 'running', artifact: 'not_expected' },
    preparedAt: SNAPSHOT_AT, sendStartedAt: SNAPSHOT_AT, updatedAt: SNAPSHOT_AT, resultArtifactIds: [],
  };
  for (const pool of ['openai-work', 'openai-coding']) {
    const { input } = buildPlanningInput({ ...options, targets: offered, eligibleWorkerTargets: [work, codex],
      attempts: [{ ...held, capacityPoolId: pool }], resourceRecords: [{
        resourceId: 'resource:shared', providerId: 'openai', accountBindingId: codex.key.accountBindingId,
        quotaScopeId: 'subscription-account:confirmed', quotaPoolId: 'openai-codex-work',
        surfaceIds: [work.surfaceId, codex.surfaceId], revision: 1, state: 'fresh', ordinaryUsageAllowed: true,
        planLabel: null, windows: [], source: 'native_control_protocol', confidence: 'reported',
        interactionImpact: 'out_of_band', observedAt: SNAPSHOT_AT, expiresAt: '2026-09-19T01:00:00.000Z',
      }] });
    for (const target of [work, codex]) assert.deepEqual(input.targetContextById?.[target.targetId]?.allowance,
      { state: 'fresh', remainingPercent: null }, 'the same validated quota coverage reaches both planner destinations');
  }
});

test('buildPlanningInput fails closed when a routed event id is absent from the events snapshot', () => {
  const presentEvent: EventRecord = {
    eventId: 'event:present', taskId: 'task-snapshot', source: 'coordinator', correlationId: 'event:present',
    type: 'router_decision_rejected', payload: { reason: 'no such option' }, receivedAt: SNAPSHOT_AT,
  };

  // Present side: a routed id backed by a recorded event flows into the router input.
  const included = buildPlanningInput(planningOptions({
    events: [presentEvent], routedEventIds: ['event:present'],
  }));
  assert.deepEqual(included.input.refused!.map(({ id }) => id), ['event:present']);

  // Missing side: a routed id with no matching recorded event aborts the routing turn
  // instead of passing an undefined event downstream (recovery/dispatch snapshot integrity).
  assert.throws(
    () => buildPlanningInput(planningOptions({
      events: [presentEvent], routedEventIds: ['event:present', 'event:absent'],
    })),
    /routing event snapshot is missing: event:absent/,
  );

  // A degenerate empty snapshot must also fail closed rather than proceed with an undefined event.
  assert.throws(
    () => buildPlanningInput(planningOptions({ events: [], routedEventIds: ['event:absent'] })),
    /routing event snapshot is missing: event:absent/,
  );
});

/** A signed-in browser account's targets as the product derives them, and each as an option the planner may choose. */
function browserOptions(providerId: string): { targets: DerivedTarget[]; eligible: ResolvedTarget[] } {
  const binding = browserBinding(`owner-${providerId}`, SNAPSHOT_AT, providerId);
  const targets = deriveTargets(binding, {
    bindingId: binding.bindingId, observedAt: SNAPSHOT_AT, state: 'signed_in', models: {},
  }, { modelNotes: SEED_MODEL_NOTES });
  return {
    targets,
    eligible: targets.flatMap(({ entry }) => entry.effortIds.map((effortId) => ({
      targetId: catalogTargetId(entry.surfaceId, effortId), surfaceId: entry.surfaceId,
      key: {
        providerId: entry.providerId, accountBindingId: entry.accountBindingId, nativeModeId: entry.nativeModeId,
        modelId: entry.modelId, effortId,
      },
    }))),
  };
}

test('the planner menu carries the catalog mode data path through to snapshot and live workspace capabilities', () => {
  const browser = browserOptions('deepseek');
  assert.ok(browser.targets.length > 0);
  assert.ok(browser.targets.every(({ entry }) => entry.liveWorkspace === false));
  const options = planningOptions({ events: [], routedEventIds: [] });
  const { input } = buildPlanningInput({ ...options,
    targets: [...browser.targets, ...targets()], eligibleWorkerTargets: [...browser.eligible, TARGET],
  });
  const text = renderFullBrief(input, SEED_MODEL_NOTES).text;
  const menu = text.slice(text.indexOf('\n\nOPTIONS'), text.indexOf('\n\n', text.indexOf('\n\nOPTIONS') + 2));
  assert.match(menu, /\n {2}mode [^\n,]*, supplied text only(?:;|:)/,
    'a real browser mode exposes its supplied-text handoff without claiming local file tools');
  assert.match(menu, /\n {2}mode [^\n,]*, works in the folder(?:;|:)/, 'a live workspace target still exposes its supported writes');
});

// The planner names an option as its brief does; the guard refuses by the exact target id, an account and
// browser-target hash no brief shows. The next brief says why in its own words. Here the task needs a cancel, which
// no browser chat offers.
test('a refused decision reaches the planner\'s next brief naming its option as the brief does', () => {
  const { targets: derived, eligible } = browserOptions('anthropic');
  const options = (events: EventRecord[]): PlanningInputOptions => {
    const base = planningOptions({ events, routedEventIds: events.map(({ eventId }) => eventId) });
    return {
      ...base, task: { ...base.task, constraints: { requiredOps: ['cancel'] } },
      targets: derived, eligibleWorkerTargets: eligible,
    };
  };
  const first = buildPlanningInput(options([])).input;
  const decision: Extract<PlannerDecision, { kind: 'send' }> = {
    kind: 'send', steps: [{ to: 'anthropic/cowork', instruction: 'Draft the design.' }],
  };
  const refused = validateFrontier(resolveSend(decision, first, []).actions, first);
  assert.match(refused.reason ?? '',
    /^step-1: target does not support cancel for this assignment: account:[0-9a-f]+\/browser-target:/);
  const event: EventRecord = {
    eventId: 'event:refused', taskId: 'task-snapshot', source: 'coordinator', correlationId: 'routing:snapshot',
    type: 'router_decision_rejected', payload: { routingRunId: 'routing:snapshot', reason: refused.reason! },
    receivedAt: SNAPSHOT_AT,
  };
  const brief = renderFullBrief(buildPlanningInput(options([event])).input, SEED_MODEL_NOTES).text;
  const line = brief.split('\n').find((text) => text.startsWith('- your last decision was refused'));
  assert.equal(line, '- your last decision was refused and not executed: step-1: target does not support cancel for ' +
    'this assignment: anthropic/cowork');
  assert.ok(brief.split('\n').some((text) => /^ {2}mode [^\n]*: (?:[^\n]*, )?anthropic\/cowork(?:$|[ ,])/.test(text)),
    'the brief lists the option by the name the refusal gives it');
});

// A step whose open was refused has no turn and so no outcome: the event that carries why is the only place its planner
// learns what became of it, so its line names the step. A router chat's own refused open names none.
test('a refused open\'s event names the step it was for, and why', () => {
  const options = planningOptions({ events: [], routedEventIds: [] });
  const assignment: AssignmentRecord = {
    assignmentId: 'event-snapshot:assignment-2', taskId: options.task.taskId, sessionId: 'session:worker',
    objective: 'Check the sources.', deliveryFingerprint: 'planning:check', instructionRevision: 1,
    planning: { decisionId: 'routing:first', actionId: 'step-2' }, state: 'blocked',
    createdAt: SNAPSHOT_AT, updatedAt: SNAPSHOT_AT,
  };
  const refused = (eventId: string, payload: Record<string, unknown>): EventRecord => ({
    eventId, taskId: options.task.taskId, source: 'coordinator', correlationId: eventId, type: 'open_refused',
    payload, receivedAt: SNAPSHOT_AT,
  });
  const events = [
    refused('open-refused:worker', { reason: 'the account is below its reserve', assignmentId: assignment.assignmentId }),
    refused('open-refused:router', { reason: 'the conversation is taken' }),
  ];
  const { input } = buildPlanningInput({ ...options, events, routedEventIds: events.map(({ eventId }) => eventId),
    assignments: [assignment] });
  assert.deepEqual(input.refused!.map(({ summary }) => summary), [
    'the chat for step-2 was refused before it opened, so nothing was sent in it: the account is below its reserve',
    'a chat was refused before it opened, so nothing was sent in it: the conversation is taken',
  ]);
});

// A session is named by the step that ran in it, which the step's assignment links it to once the step had its turn
// there. A continued session's refused open leaves its step bound to the session with no turn: its REFUSED line says
// what became of it, and the session keeps the name of the step that did run in it, so no line says the refused step ran.
test('a session is named by the step that ran in it, never by a step whose open was refused', () => {
  const options = planningOptions({ events: [], routedEventIds: [] });
  const session: NativeSessionRecord = {
    sessionId: 'session:worker', controlRevision: 1, purpose: 'worker', requested: TARGET, nativeLocator: 'native:worker',
    observedModel: null, observedEffort: null, evidence: 'native_reported', workspaceBindingIds: ['workspace-1'],
    state: 'ready', controllerInstanceId: 'controller', updatedAt: SNAPSHOT_AT,
  };
  const assignment = (step: number, state: AssignmentRecord['state']): AssignmentRecord => ({
    assignmentId: `event-snapshot:assignment-${step}`, taskId: options.task.taskId, sessionId: session.sessionId,
    objective: 'Check the sources.', deliveryFingerprint: `planning:step-${step}`, instructionRevision: 1,
    planning: { decisionId: 'routing:first', actionId: `step-${step}` }, state, createdAt: SNAPSHOT_AT,
    updatedAt: SNAPSHOT_AT,
  });
  const turn: AttemptRecord = {
    attemptId: 'attempt:step-1', taskId: options.task.taskId, sessionId: session.sessionId, transport: 'fake',
    request: workerRequest({
      attemptId: 'attempt:step-1', taskId: options.task.taskId, assignmentId: 'event-snapshot:assignment-1',
      instructionRevision: 1, objective: 'Check the sources.',
    }),
    capacityPoolId: 'pool', policyRevision: 0, deliveryFingerprint: 'planning:step-1',
    state: { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' },
    preparedAt: SNAPSHOT_AT, sendStartedAt: SNAPSHOT_AT, updatedAt: SNAPSHOT_AT, resultArtifactIds: [],
  };
  const refused: EventRecord = {
    eventId: 'open-refused:step-2', taskId: options.task.taskId, source: 'coordinator',
    correlationId: 'open-refused:step-2', type: 'open_refused',
    payload: { reason: 'the account is below its reserve', assignmentId: 'event-snapshot:assignment-2' },
    receivedAt: SNAPSHOT_AT,
  };
  const { input } = buildPlanningInput({
    ...options, sessions: [session], activeWorkerSessions: [session], eligibleWorkerTargets: [TARGET],
    assignments: [assignment(1, 'completed'), assignment(2, 'blocked')], attempts: [turn],
    events: [refused], routedEventIds: [refused.eventId],
  });
  assert.deepEqual(input.steps.map(({ label, sessionId }) => [label, sessionId]),
    [['step-1', session.sessionId], ['step-2', undefined]]);
  const text = renderFullBrief(input, SEED_MODEL_NOTES).text;
  assert.match(text, /\n\nSESSIONS \([^\n]*\):\n- step-1: fake\/work\/model\n/);
  assert.match(text, /\n\nREFUSED:\n- the chat for step-2 was refused before it opened, so nothing was sent in it: the account is /);
  assert.doesNotMatch(text, /session:worker|also ran/);
});

// The steps are the task's assignments oldest first, so a session that ran two of them is named by the later, with the
// earlier in its line; a step that answered an older instruction still ran there. TASK names a session the task is
// pinned to from the same steps, as SESSIONS does.
test('a pinned session that ran two steps, the first for an older instruction, is named by the later in SESSIONS and TASK',
  () => {
    const options = planningOptions({ events: [], routedEventIds: [] });
    const session: NativeSessionRecord = {
      sessionId: 'session:worker', controlRevision: 1, purpose: 'worker', requested: TARGET,
      nativeLocator: 'native:worker', observedModel: null, observedEffort: null, evidence: 'native_reported',
      workspaceBindingIds: ['workspace-1'], state: 'ready', controllerInstanceId: 'controller', updatedAt: SNAPSHOT_AT,
    };
    const ran = (step: number, instructionRevision: number) => {
      const assignmentId = `event-snapshot:assignment-${step}`;
      const assignment: AssignmentRecord = {
        assignmentId, taskId: options.task.taskId, sessionId: session.sessionId, objective: 'Check the sources.',
        deliveryFingerprint: `planning:step-${step}`, instructionRevision,
        planning: { decisionId: `routing:${step}`, actionId: `step-${step}` }, state: 'completed',
        createdAt: SNAPSHOT_AT, updatedAt: SNAPSHOT_AT,
      };
      const turn: AttemptRecord = {
        attemptId: `attempt:step-${step}`, taskId: options.task.taskId, sessionId: session.sessionId, transport: 'fake',
        request: workerRequest({
          attemptId: `attempt:step-${step}`, taskId: options.task.taskId, assignmentId, instructionRevision,
          objective: 'Check the sources.',
        }),
        capacityPoolId: 'pool', policyRevision: 0, deliveryFingerprint: `planning:step-${step}`,
        state: { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' },
        preparedAt: SNAPSHOT_AT, sendStartedAt: SNAPSHOT_AT, updatedAt: SNAPSHOT_AT, resultArtifactIds: [],
      };
      return { assignment, turn };
    };
    const [first, second] = [ran(1, 1), ran(2, 2)];
    const { input } = buildPlanningInput({
      ...options, task: { ...options.task, instructionRevision: 2, constraints: { pinSessionIds: [session.sessionId] } },
      sessions: [session], activeWorkerSessions: [session], eligibleWorkerTargets: [TARGET],
      assignments: [first.assignment, second.assignment], attempts: [first.turn, second.turn],
    });
    assert.deepEqual(input.steps.map(({ label, sessionId }) => [label, sessionId]),
      [['step-1', session.sessionId], ['step-2', session.sessionId]]);
    assert.deepEqual(input.constraints, ['pinned exact session: step-2']);
    const text = renderFullBrief(input, SEED_MODEL_NOTES).text;
    assert.match(text, /\n- pinned exact session: step-2\n/);
    assert.match(text, /\n\nSESSIONS \([^\n]*\):\n- step-2 \(also ran step-1\): fake\/work\/model\n/);
    assert.doesNotMatch(text, /session:worker/);
  });

// The brief does not list the instruction, a dispatch confirmation, its approval or a step's result as pending events
// by id: TASK or the step's own result line already says each. A pending event reaches the planner only as a refusal:
// a refused decision, a refused open, and a step the user declined to send, named by its step, each in plain words
// with no event id or type.
test('a pending event reaches the planner only as a refusal in plain words, and a declined step is named', () => {
  const options = planningOptions({ events: [], routedEventIds: [] });
  const approvalId = 'dispatch-approval:route-confirm';
  const run = {
    routingRunId: 'route-confirm', taskId: options.task.taskId, state: 'completed' as const, inputRevision: 1,
    policyRevision: 0, createdAt: SNAPSHOT_AT, updatedAt: SNAPSHOT_AT,
    payload: { approvalId, action: { actionId: 'step-2', kind: 'create_assignment', targetId: TARGET.targetId,
      objective: 'Draft the design.', artifactIds: [], artifactRevisions: {} } },
  };
  const event = (eventId: string, type: string, payload: Record<string, unknown>): EventRecord => ({
    eventId, taskId: options.task.taskId, source: 'coordinator', correlationId: eventId, type, payload,
    receivedAt: SNAPSHOT_AT,
  });
  const events = [
    event('event:instruction', 'instruction', { revision: 1 }),
    event(approvalId, 'dispatch_confirmation_required', { approvalId, detail: 'a proposed dispatch needed your ' +
      'confirmation' }),
    event('event:approved', 'dispatch_confirmation_decision', { approvalId, decision: 'approved' }),
    event('event:declined', 'dispatch_confirmation_decision', { approvalId, decision: 'denied' }),
    event('outcome:one', 'result_ready', { outcomeId: 'outcome:one' }),
    event('outcome:two', 'worker_blocked', { outcomeId: 'outcome:two' }),
    event('event:refused', 'router_decision_rejected', { routingRunId: 'route-refused', reason: 'no such option' }),
    event('open-refused:one', 'open_refused', { reason: 'the conversation is taken' }),
  ];
  const { input } = buildPlanningInput({ ...options, events, routedEventIds: events.map(({ eventId }) => eventId),
    routingRuns: [run] });
  assert.deepEqual(input.refused, [
    { id: 'event:declined', summary: 'the user declined step-2, so it was not sent' },
    { id: 'event:refused', summary: 'your last decision was refused and not executed: no such option' },
    { id: 'open-refused:one', summary: 'a chat was refused before it opened, so nothing was sent in it: ' +
      'the conversation is taken' },
  ]);
  assert.deepEqual(input.jobResults, []);
});

// A job a step started can finish after that step's turn ended, and its result then reaches the planner with the
// results. The planner knows the step by its label and the job by the id UNDER WAY gave it, never by the assignment and
// attempt ids the coordinator minted, so its line names the step by its label and carries neither id.
test('a finished job\'s event names the step that started it by its label, with no minted id', () => {
  const options = planningOptions({ events: [], routedEventIds: [] });
  const assignment: AssignmentRecord = {
    assignmentId: 'event-snapshot:assignment-7f3e', taskId: options.task.taskId, sessionId: 'session:worker',
    objective: 'Run the tests.', deliveryFingerprint: 'planning:tests', instructionRevision: 1,
    planning: { decisionId: 'routing:first', actionId: 'step-3' }, state: 'candidate_ready',
    createdAt: SNAPSHOT_AT, updatedAt: SNAPSHOT_AT,
  };
  const finished = (eventId: string, payload: Record<string, unknown>): EventRecord => ({
    eventId, taskId: options.task.taskId, source: 'local_job', correlationId: eventId, type: 'local_job_result',
    payload: { ...payload, stdoutTruncated: false, stderrTruncated: false }, receivedAt: SNAPSHOT_AT,
  });
  const events = [
    finished('job-result:job-9', { jobId: 'job-9', assignmentId: assignment.assignmentId,
      attemptId: 'event-snapshot:attempt-2c1a', state: 'succeeded', exitCode: 0 }),
    finished('job-result:job-10', { jobId: 'job-10', state: 'failed', exitCode: 1 }),
  ];
  const { input } = buildPlanningInput({ ...options, events, routedEventIds: events.map(({ eventId }) => eventId),
    assignments: [assignment] });
  assert.deepEqual(input.jobResults!.map(({ summary }) => summary), [
    'job job-9, started by step-3: ended succeeded',
    'job job-10: ended failed',
  ]);
  assert.match(renderFullBrief(input, SEED_MODEL_NOTES).text,
    /\n\nRESULTS:\n- job job-9, started by step-3: ended succeeded\.\n- job job-10: ended failed\.(\n|$)/);
});

// The planner names each step it sent by its label and never sees the assignment ids the coordinator mints, so a step
// still under way is listed in UNDER WAY by its label alone, as every other section names it.
test('a waitable step is named by its label alone, in the brief and with no minted id in the input', () => {
  const options = planningOptions({ events: [], routedEventIds: [] });
  const task = { ...options.task, instructionRevision: 2 };
  const assignment: AssignmentRecord = {
    assignmentId: 'event-snapshot:assignment-1', taskId: task.taskId, sessionId: null, objective: 'Draft design A.',
    deliveryFingerprint: 'planning:design-a', instructionRevision: 1,
    planning: { decisionId: 'routing:first', actionId: 'design-a',  },
    state: 'queued', createdAt: SNAPSHOT_AT, updatedAt: SNAPSHOT_AT,
  };
  const { input } = buildPlanningInput({ ...options, task,
    instructions: [1, 2].map((revision) => ({ instructionId: `instruction:${revision}`, taskId: task.taskId, revision,
      text: `instruction ${revision}`, createdAt: SNAPSHOT_AT })),
    assignments: [assignment] });
  assert.deepEqual(input.waitableDependencies, [{ dependencyId: assignment.assignmentId, kind: 'assignment' }]);
  const text = renderFullBrief(input, SEED_MODEL_NOTES).text;
  assert.ok(text.includes('\n\nUNDER WAY (wait leaves these running, asked again when one ends; finish ends the task without them):\n- design-a\n'), text);
  assert.ok(!text.includes(assignment.assignmentId), 'no minted assignment id');
});

// A turn its surface proved never reached the product ends unsent, and a successor in its session takes its step's
// request. The step is still under way while that successor waits to be sent, so the planner is not asked meanwhile,
// and when it is, UNDER WAY still lists the step: the step's turn is its newest.
test('a step whose turn made nothing is under way while the successor that took its request waits', () => {
  const options = planningOptions({ events: [], routedEventIds: [] });
  const assignment: AssignmentRecord = {
    assignmentId: 'event-snapshot:assignment-2', taskId: options.task.taskId, sessionId: 'session:worker',
    objective: 'Draft design B.', deliveryFingerprint: 'planning:design-b', instructionRevision: 1,
    planning: { decisionId: 'routing:first', actionId: 'design-b' }, state: 'queued',
    createdAt: SNAPSHOT_AT, updatedAt: SNAPSHOT_AT,
  };
  const turn = (attemptId: string, preparedAt: string): AttemptRecord => ({
    attemptId, taskId: options.task.taskId, sessionId: 'session:worker', transport: 'fake-native',
    capacityPoolId: 'fake-capacity', policyRevision: 0, deliveryFingerprint: assignment.deliveryFingerprint,
    request: workerRequest({ attemptId, taskId: options.task.taskId, assignmentId: assignment.assignmentId,
      instructionRevision: 1, objective: assignment.objective }),
    state: { delivery: 'prepared', turn: 'not_started', artifact: 'pending' }, resultArtifactIds: [],
    preparedAt, updatedAt: preparedAt,
  });
  const unsent: AttemptRecord = {
    ...turn('event-snapshot:attempt-1', SNAPSHOT_AT), sendStartedAt: SNAPSHOT_AT,
    state: { delivery: 'failed', turn: 'failed', artifact: 'unavailable' },
    ambiguityReason: 'submit unknown: the turn was not sent: composer does not hold the turn text',
  };
  const successor = turn('event-snapshot:attempt-2', '2026-09-19T00:00:01.000Z');
  const { input } = buildPlanningInput({ ...options, assignments: [assignment], attempts: [unsent, successor] });
  assert.deepEqual(input.waitableDependencies, [{ dependencyId: assignment.assignmentId, kind: 'assignment' }]);
  assert.ok(renderFullBrief(input, SEED_MODEL_NOTES).text.includes('\n\nUNDER WAY (wait leaves these running, asked again when one ends; finish ends the task without them):\n- design-b\n'));
});
