// The harness runs the planner's steps: a step that takes an earlier step's output waits for it and is sent with that
// output, without another planner turn, and the planner is asked again once no step is under way.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { PlannerDecision, PlannerStep, RouterInput } from '@native-ai/routing';
import { publishArtifact } from '@native-ai/workspace';

import { CoordinatorService } from '../src/index.ts';
import {
  askUserDecision, FakeClock, FakeEndpoint, optionTo, policy, SequentialIds, TARGET, targets,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

/** A task whose planner drafts and then reviews the draft in one decision, and asks the user once asked again. */
async function draftThenReview(
  t: TestContext, endpoint: (workspaceDir: string) => FakeEndpoint,
  later: PlannerDecision[] = [],
) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-planner-steps-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const asked: RouterInput[] = [];
  // Each step opens its own chat.
  const native = endpoint(workspaceDir);
  native.uniqueCreateLocators = true;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => native },
    router: { decide: async (input) => {
      asked.push(input);
      return asked.length === 1
        ? { kind: 'send' as const, steps: [
            { to: optionTo(input, TARGET.targetId), instruction: 'Draft the design.' },
            { to: optionTo(input, TARGET.targetId), instruction: 'Review the draft.', inputs: ['#1'] },
          ] }
        : later[asked.length - 2] ?? askUserDecision('Is the review enough?');
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'planner-steps',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'design and review', agentFolder: '.' });
  await service.runUntilIdle();
  return { database, task, asked };
}

test('a step that takes an earlier step\'s output is sent with it once it is ready, with no planner turn between', async (t) => {
  const { database, task, asked } = await draftThenReview(t, () => new FakeEndpoint());
  const assignments = await database.listAssignments(task.taskId);
  assert.deepEqual(assignments.map(({ objective, planning }) => [planning?.actionId, objective]),
    [['step-1', 'Draft the design.'], ['step-2', 'Review the draft.']]);
  const [draft, review] = assignments;
  // The review was decided with the draft, by the planner's one decision; its release decides nothing. Its turn pins
  // that decision's policy, and the desktop's frontier finds its assignment by that decision.
  assert.equal(review?.planning.decisionId, draft?.planning.decisionId, 'the step names the decision that deferred it');
  const [drafted] = (await database.listOutcomes(task.taskId))
    .filter(({ assignmentId }) => assignmentId === draft!.assignmentId);
  assert.ok(drafted && drafted.artifactIds.length === 1, 'the draft produced its file');
  const reviewed = (await database.listAttempts(task.taskId)).find(({ request }) => request.assignmentId === review!.assignmentId);
  assert.deepEqual(reviewed?.request.inputArtifactIds, drafted.artifactIds, 'the review is handed the draft');
  assert.equal(asked.length, 2, 'the planner is asked again only after both steps');
  assert.deepEqual(asked[1]!.steps?.map(({ label, assignmentId }) => [label, assignmentId]),
    [['step-1', draft!.assignmentId], ['step-2', review!.assignmentId]]);
  assert.deepEqual(asked[1]!.steps?.[0]?.artifactIds, drafted.artifactIds, 'a later step can name the draft as step-1');
});

test('a step whose input step failed is not sent, and the planner is asked again', async (t) => {
  const { database, task, asked } = await draftThenReview(t, () => {
    const endpoint = new FakeEndpoint();
    endpoint.submitAsRunning = true;
    const observe = endpoint.observe.bind(endpoint);
    endpoint.observe = async (...args) => {
      const snapshot = await observe(...args);
      return { ...snapshot, state: { ...snapshot.state, turn: 'failed' }, detail: 'The draft could not be written.' };
    };
    return endpoint;
  });
  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ objective }) => objective),
    ['Draft the design.']);
  assert.equal(asked.length, 2);
  assert.equal((await database.readTask(task.taskId))?.state, 'paused', 'the planner\'s question waits for the user');
});

// A step dropped because its input failed never became an assignment, so the next brief lists no step-2; a decision's
// steps are numbered after every id the task's earlier decisions gave, sent or not, so no new step is step-2 again.
test('a step id is never reused within a task, even for a step of an earlier decision that was never sent', async (t) => {
  const { database, task, asked } = await draftThenReview(t, () => {
    const endpoint = new FakeEndpoint();
    endpoint.submitAsRunning = true;
    const observe = endpoint.observe.bind(endpoint);
    endpoint.observe = async (...args) => {
      const snapshot = await observe(...args);
      return { ...snapshot, state: { ...snapshot.state, turn: 'failed' }, detail: 'The draft could not be written.' };
    };
    return endpoint;
  }, [{ kind: 'send', steps: [{ to: 'fake/work/model', instruction: 'Draft it again.' }] }]);
  assert.equal(asked.length, 3);
  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ objective, planning }) =>
    [planning?.actionId, objective]), [['step-1', 'Draft the design.'], ['step-3', 'Draft it again.']]);
});

/** A second account's option, whose drafts run on their own endpoint until the test lets them finish. */
const SECOND = {
  targetId: 'opaque-surface:second#provider_default', surfaceId: 'opaque-surface:second',
  key: { ...TARGET.key, providerId: 'fake-b', accountBindingId: 'fake-account-b' },
};

/**
 * A task whose planner sends `steps` and asks the user once asked again, on two accounts: a step sent to SECOND keeps
 * running until the test sets `secondEndpoint.observeAsRunning` to false.
 */
async function onTwoAccounts(t: TestContext, name: string, steps: PlannerStep[]) {
  const root = await mkdtemp(join(tmpdir(), `native-ai-planner-steps-${name}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const configured = policy();
  configured.autonomy.max_parallel_native_turns = 4;
  configured.providers['fake-b'] = {
    accounts: { 'fake-account-b': structuredClone(configured.providers.fake!.accounts['fake-account']!) },
  };
  await database.savePolicy(configured, 0);
  const catalog = targets();
  catalog.push({ entry: {
    ...structuredClone(catalog[0]!.entry), surfaceId: SECOND.surfaceId,
    providerId: SECOND.key.providerId, accountBindingId: SECOND.key.accountBindingId,
  } });
  offerTargets(database, catalog);
  class SecondPoolEndpoint extends FakeEndpoint {
    override readonly target = SECOND;
    override readonly capacityPoolId = 'fake-capacity-b';
  }
  const endpoint = new FakeEndpoint();
  endpoint.uniqueCreateLocators = true;
  const secondEndpoint = new SecondPoolEndpoint();
  secondEndpoint.createLocator = 'fake-session-b';
  secondEndpoint.identityLocator = 'fake-session-b';
  secondEndpoint.identityAccountAlias = 'Fake B';
  secondEndpoint.submitAsRunning = true;
  secondEndpoint.observeAsRunning = true;
  const asked: RouterInput[] = [];
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async (target) => target.targetId === SECOND.targetId ? secondEndpoint : endpoint },
    router: { decide: async (input) => {
      asked.push(input);
      return asked.length === 1 ? { kind: 'send' as const, steps } : askUserDecision('Is the work enough?');
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: `planner-steps-${name}`,
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }, { accountBindingId: 'fake-account-b', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: name, agentFolder: '.' });
  await service.runUntilIdle();
  const objectives = async () => (await database.listAssignments(task.taskId)).map(({ objective }) => objective);
  /** The files each step was handed, and the files each produced, by its objective. */
  const files = async () => {
    const [assignments, outcomes, attempts] = await Promise.all([
      database.listAssignments(task.taskId), database.listOutcomes(task.taskId), database.listAttempts(task.taskId),
    ]);
    const assignmentId = (objective: string) =>
      assignments.find((assignment) => assignment.objective === objective)!.assignmentId;
    return {
      handed: (objective: string) => attempts.find(({ request }) => request.assignmentId === assignmentId(objective))
        ?.request.inputArtifactIds,
      produced: (objective: string) => outcomes.find((outcome) => outcome.assignmentId === assignmentId(objective))
        ?.artifactIds ?? [],
    };
  };
  return { database, service, task, asked, secondEndpoint, objectives, files };
}

test('a step whose input is ready is sent while another deferred step still waits for its own input', async (t) => {
  const { service, asked, secondEndpoint, objectives, files } = await onTwoAccounts(t, 'staggered', [
    { to: 'fake/work/model', instruction: 'Draft A.' },
    { to: 'fake/work/model', instruction: 'Review A.', inputs: ['#1'] },
    { to: 'fake-b/work/model', instruction: 'Draft B.' },
    { to: 'fake/work/model', instruction: 'Review B.', inputs: ['#3'] },
  ]);
  assert.deepEqual(await objectives(), ['Draft A.', 'Draft B.', 'Review A.'], 'review A goes while draft B runs');
  assert.equal(asked.length, 1);

  secondEndpoint.observeAsRunning = false;
  await service.runUntilIdle();
  assert.deepEqual(await objectives(), ['Draft A.', 'Draft B.', 'Review A.', 'Review B.'],
    'review B goes once draft B is ready');
  const { handed, produced } = await files();
  assert.deepEqual(handed('Review A.'), produced('Draft A.'));
  assert.deepEqual(handed('Review B.'), produced('Draft B.'));
  assert.equal(asked.length, 2, 'the planner is asked once every step is done');
});

// A deferred step is released once every input step has produced its output: one ready while another still runs
// neither releases the step nor refuses it, as releasing it then would.
test('a step that takes two earlier steps\' outputs waits for both, and is sent with both', async (t) => {
  const { database, service, task, asked, secondEndpoint, objectives, files } = await onTwoAccounts(t, 'two-inputs', [
    { to: 'fake/work/model', instruction: 'Draft A.' },
    { to: 'fake-b/work/model', instruction: 'Draft B.' },
    { to: 'fake/work/model', instruction: 'Compare the drafts.', inputs: ['#1', '#2'] },
  ]);
  assert.ok((await files()).produced('Draft A.').length > 0, 'draft A is ready');
  assert.deepEqual(await objectives(), ['Draft A.', 'Draft B.'], 'the comparison waits while draft B runs');
  assert.deepEqual((await database.listRoutingRuns(task.taskId)).filter(({ payload }) => payload.released !== undefined),
    [], 'nothing is released');
  assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'router_decision_rejected'),
    [], 'nothing is refused');
  assert.equal(asked.length, 1);

  secondEndpoint.observeAsRunning = false;
  await service.runUntilIdle();
  assert.deepEqual(await objectives(), ['Draft A.', 'Draft B.', 'Compare the drafts.']);
  const { handed, produced } = await files();
  assert.deepEqual(handed('Compare the drafts.'), [...produced('Draft A.'), ...produced('Draft B.')]);
  assert.equal(asked.length, 2, 'the planner is asked once every step is done');
});

// A released step that is refused is the planner's to decide again, with the refusal in its next brief: it is not
// released again on every route until three refusals pause the task without the planner ever being asked.
test('deferred steps refused when released go back to the planner once, with the reason, and are not released again',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-planner-steps-refused-release-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    await database.savePolicy(policy(), 0);
    offerTargets(database, targets());
    const native = new FakeEndpoint();
    native.uniqueCreateLocators = true;
    const asked: RouterInput[] = [];
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => native },
      router: { decide: async (input) => {
        asked.push(input);
        return asked.length === 1
          ? { kind: 'send' as const, steps: [
              { to: optionTo(input, TARGET.targetId), instruction: 'Draft the design.', inputs: ['brief.md'] },
              { to: optionTo(input, TARGET.targetId), instruction: 'Review the draft for errors.', inputs: ['#1'] },
              { to: optionTo(input, TARGET.targetId), instruction: 'Review the draft for gaps.', inputs: ['#1'] },
            ] }
          : askUserDecision('Which review matters more?');
      } },
      clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'planner-steps-refused-release',
    });
    await service.start();
    await service.addWorkspace({
      workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
      accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
    });
    // Every step must hand in the brief: the draft names it, and the reviews, which take only the draft, are refused
    // when they are released.
    const task = await service.createTask({
      workspaceId: 'workspace-1', goal: 'draft and review', agentFolder: '.',
      constraints: { requiredArtifactIds: ['artifact:brief'] },
    });
    await database.putArtifact(task.taskId, await publishArtifact({
      artifactId: 'artifact:brief', workspaceDir, workspaceId: 'workspace-1', relPath: 'brief.md',
      bytes: 'The design brief.', producerAttemptId: 'seed',
    }), '2026-09-19T00:00:00.000Z');
    await service.runUntilIdle();

    const refusedReleases = (await database.listRoutingRuns(task.taskId))
      .filter(({ payload }) => payload.released !== undefined && payload.rejected !== undefined);
    assert.equal(refusedReleases.length, 1, 'the refused steps are released once');
    const reason = String(refusedReleases[0]!.payload.rejected);
    assert.match(reason, /required file is missing: brief\.md$/);
    assert.equal(asked.length, 2, 'the planner is asked again after the refusal');
    assert.ok(asked[1]!.refused!.some(({ summary }) => summary.includes(reason)), 'its brief says why');
    assert.equal((await database.readTask(task.taskId))?.pauseReason, 'Which review matters more?');
  });

/**
 * A task whose planner drafts and, in the same decision, reviews the draft against the brief (artifact:brief), and asks
 * the user once asked again; `change` runs while the draft is under way. Returns why the review's release was refused.
 */
async function reviewReleasedAfter(
  t: TestContext, name: string,
  change: (context: {
    database: Awaited<ReturnType<typeof openCoordinatorDatabase>>;
    service: CoordinatorService;
    task: Awaited<ReturnType<CoordinatorService['createTask']>>;
    publishBrief: (artifactId: string, bytes: string) => ReturnType<typeof publishArtifact>;
  }) => Promise<void>,
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `native-ai-planner-steps-${name}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const native = new FakeEndpoint();
  native.uniqueCreateLocators = true;
  const asked: RouterInput[] = [];
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => native },
    router: { decide: async (input) => {
      asked.push(input);
      return asked.length === 1
        ? { kind: 'send' as const, steps: [
            { to: optionTo(input, TARGET.targetId), instruction: 'Draft the design.' },
            { to: optionTo(input, TARGET.targetId), instruction: 'Review the draft against the brief.', inputs: ['#1', 'brief.md'] },
          ] }
        : askUserDecision('How should the review go on?');
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: `planner-steps-${name}`,
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'draft and review', agentFolder: '.' });
  const publishBrief = (artifactId: string, bytes: string) => publishArtifact({
    artifactId, workspaceDir, workspaceId: 'workspace-1', relPath: 'brief.md', bytes, producerAttemptId: 'seed',
  });
  await database.putArtifact(task.taskId, await publishBrief('artifact:brief', 'The design brief.'),
    '2026-09-19T00:00:00.000Z');
  // The draft's turn is running when it is first observed; the change lands then, and the draft completes.
  native.submitAsRunning = true;
  const observe = native.observe.bind(native);
  let changed = false;
  native.observe = async (...args) => {
    if (!changed) {
      changed = true;
      await change({ database, service, task, publishBrief });
    }
    return observe(...args);
  };

  await service.runUntilIdle();

  assert.ok(changed, 'the change landed while the draft was under way');
  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ planning }) => planning?.actionId), ['step-1'],
    'the review is not sent');
  const refusedReleases = (await database.listRoutingRuns(task.taskId))
    .filter(({ payload }) => payload.released !== undefined && payload.rejected !== undefined);
  assert.equal(refusedReleases.length, 1, 'the review is released once, and refused');
  const reason = String(refusedReleases[0]!.payload.rejected);
  assert.equal(asked.length, 2, 'the planner is asked again after the refusal');
  assert.ok(asked[1]!.refused!.some(({ summary }) => summary.includes(reason)), 'its brief says why');
  assert.equal((await database.readTask(task.taskId))?.pauseReason, 'How should the review go on?');
  return reason;
}

// A deferred step is resolved when it is released, on the menu and files as they are then, as its decision's steps were
// when it was made. One that cannot be resolved then is refused as such a decision is, and goes back to the planner with
// the reason: it does not stay unsent with nothing said.
test('a deferred step whose named file is no longer ready when it is released goes back to the planner once, with the '
  + 'reason', async (t) => {
  const reason = await reviewReleasedAfter(t, 'unready-release', async ({ database }) => {
    // The brief the review names by its path is found missing.
    await database.markArtifactsUnavailable('workspace-1', ['artifact:brief'], '2026-09-19T00:00:01.000Z');
  });
  assert.equal(reason, 'step-2: input brief.md is not a ready file to hand in (unavailable)');
});

test('a deferred step whose option left the menu before it is released goes back to the planner once, with the reason',
  async (t) => {
    const reason = await reviewReleasedAfter(t, 'unoffered-release', async ({ service, task }) => {
      // The owner excludes the option the review was sent to.
      await service.updateTaskPlanningPreferences(task.taskId,
        { ...task.planningPreferences, excludedTargetIds: [TARGET.targetId] }, task.planningPreferenceRevision);
    });
    assert.equal(reason,
      'step-2: "fake/work/model" is not an option or session the brief offers; send to one of: none');
  });

// A deferred step's release asks no planner, so the events pending when it is released are still its planner's to see:
// an open refused while an earlier step ran, whose event alone says why, reaches the planner's next brief.
test('an open refused while an earlier step runs reaches the planner\'s next brief, past a deferred step\'s release',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-planner-steps-refused-open-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    const configured = policy();
    configured.autonomy.max_parallel_native_turns = 4;
    configured.providers['fake-b'] = {
      accounts: { 'fake-account-b': structuredClone(configured.providers.fake!.accounts['fake-account']!) },
    };
    await database.savePolicy(configured, 0);
    const second = {
      targetId: 'opaque-surface:second#provider_default', surfaceId: 'opaque-surface:second',
      key: { ...TARGET.key, providerId: 'fake-b', accountBindingId: 'fake-account-b' },
    };
    const catalog = targets();
    catalog.push({ entry: {
      ...structuredClone(catalog[0]!.entry), surfaceId: second.surfaceId,
      providerId: second.key.providerId, accountBindingId: second.key.accountBindingId,
    } });
    offerTargets(database, catalog);
    const endpoint = new FakeEndpoint();
    endpoint.uniqueCreateLocators = true;
    const asked: RouterInput[] = [];
    const service = new CoordinatorService({
      database,
      endpointResolver: { resolve: async () => endpoint },
      router: { decide: async (input) => {
        asked.push(input);
        return asked.length === 1
          ? { kind: 'send' as const, steps: [
              { to: optionTo(input, TARGET.targetId), instruction: 'Draft the design.' },
              { to: optionTo(input, second.targetId), instruction: 'Check the sources.' },
              { to: optionTo(input, TARGET.targetId), instruction: 'Review the draft.', inputs: ['#1'] },
            ] }
          : askUserDecision('Is the review enough?');
      } },
      clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'planner-steps-refused-open',
    });
    // The second account reads below its reserve just before the check's chat opens, so its open start refuses it.
    const claim = database.claimNextQueue.bind(database);
    database.claimNextQueue = async (...args) => {
      const item = await claim(...args);
      if (item?.kind === 'open_session' &&
          (item.payload.target as { targetId?: string } | undefined)?.targetId === second.targetId) {
        await database.saveSubscriptionResource({
          resourceId: 'resource:second', providerId: 'fake-b', accountBindingId: 'fake-account-b',
          quotaScopeId: 'fake-account-b', quotaPoolId: 'fake-b/work', revision: 1,
          state: 'fresh', ordinaryUsageAllowed: true, planLabel: 'Test',
          windows: [{ windowId: 'five-hour', usedPercent: 95, resetsAt: '2026-09-19T02:00:00.000Z' }],
          source: 'local_ledger', confidence: 'derived', interactionImpact: 'out_of_band',
          observedAt: '2026-09-19T00:01:00.000Z', expiresAt: '2026-09-19T06:00:00.000Z',
        }, 0);
      }
      return item;
    };
    await service.start();
    await service.addWorkspace({
      workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
      accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' },
        { accountBindingId: 'fake-account-b', accountGroupId: 'account' }],
    });
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'draft, check and review', agentFolder: '.' });
    await service.runUntilIdle();

    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ objective, state }) => [objective, state]),
      [['Draft the design.', 'candidate_ready'], ['Check the sources.', 'blocked'],
        ['Review the draft.', 'candidate_ready']],
      'the check\'s open is refused, and the review is released once the draft is ready');
    const refused = (await database.listEvents(task.taskId)).filter(({ type }) => type === 'open_refused');
    assert.equal(refused.length, 1);
    assert.equal(asked.length, 2, 'the planner is asked again once no step is under way');
    assert.match(asked[1]!.refused!.find(({ id }) => id === refused[0]!.eventId)?.summary ?? '',
      /^the chat for step-2 was refused before it opened, so nothing was sent in it: \S/,
      'its brief says why the check was not opened, naming its step, which has no outcome to say so');
  });

// A step the owner confirms, and a deferred step released and confirmed once its input is ready, act without a planner
// turn, so what came meanwhile reaches the planner's next turn: each step's result as its outcome, which also says the
// owner's approval let it run, and the events of both, which that turn handles.
test('the events of steps confirmed and released without a planner turn reach the planner\'s next turn', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-planner-steps-confirmed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const guarded = policy();
  guarded.autonomy.dispatch_without_per_step_confirmation = false;
  await database.savePolicy(guarded, 0);
  offerTargets(database, targets());
  const native = new FakeEndpoint();
  native.uniqueCreateLocators = true;
  const asked: RouterInput[] = [];
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => native },
    router: { decide: async (input) => {
      asked.push(input);
      return asked.length === 1
        ? { kind: 'send' as const, steps: [
            { to: optionTo(input, TARGET.targetId), instruction: 'Draft the design.' },
            { to: optionTo(input, TARGET.targetId), instruction: 'Review the draft.', inputs: ['#1'] },
          ] }
        : askUserDecision('Is the review enough?');
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'planner-steps-confirmed',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'design and review', agentFolder: '.' });
  await service.runUntilIdle();
  const approvePending = async () => {
    const pending = (await database.listDispatchConfirmations(task.taskId)).find(({ decision }) => decision === 'pending');
    assert.ok(pending, 'a step waits for the owner\'s confirmation');
    await service.decideDispatchConfirmation(
      task.taskId, pending.approvalId, 'approved', pending.revision, pending.actionDigest,
    );
    await service.runUntilIdle();
  };
  await approvePending();
  await approvePending();

  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ objective }) => objective),
    ['Draft the design.', 'Review the draft.']);
  assert.equal(asked.length, 2, 'the planner is asked again once both steps are done');
  const meanwhile = (await database.listEvents(task.taskId)).filter(({ type, eventId }) =>
    type === 'dispatch_confirmation_decision' || eventId.startsWith('outcome:')).map(({ eventId }) => eventId);
  assert.equal(meanwhile.length, 4, 'two decisions of the owner and two results');
  assert.deepEqual(asked[1]!.outcomeContext!.map(({ status }) => status), ['candidate_ready', 'candidate_ready']);
  assert.deepEqual([...asked[1]!.refused ?? [], ...asked[1]!.jobResults ?? []].filter(({ id }) => meanwhile.includes(id)), [],
    'an approval and a result are said by the step\'s outcome, not listed again as events');
  assert.ok((await database.listEvents(task.taskId)).filter(({ eventId }) => meanwhile.includes(eventId))
    .every(({ handledAt }) => handledAt !== undefined), 'the planner\'s turn handles them');
});

// A local job's result can be recorded while a run that asks no planner is under way. A deferred step's release and a
// planned step's stored proposal read no event, so neither is refused for one that came meanwhile: it waits, pending,
// for the planner's next brief, as the events pending when the run began do.
for (const supervised of [false, true]) {
  test(supervised
    ? 'a planned step\'s proposal is stored for the owner though a job\'s result was recorded during its run'
    : 'a deferred step is released on its first run though a job\'s result was recorded during it', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-planner-steps-meanwhile-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    const configured = policy();
    configured.autonomy.dispatch_without_per_step_confirmation = !supervised;
    await database.savePolicy(configured, 0);
    offerTargets(database, targets());
    const native = new FakeEndpoint();
    native.uniqueCreateLocators = true;
    const asked: RouterInput[] = [];
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => native },
      router: { decide: async (input) => {
        asked.push(input);
        return asked.length === 1
          ? { kind: 'send' as const, steps: [
              { to: optionTo(input, TARGET.targetId), instruction: 'Draft the design.' },
              { to: optionTo(input, TARGET.targetId), instruction: 'Review the draft.', inputs: ['#1'] },
            ] }
          : askUserDecision('Is the review enough?');
      } },
      clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'planner-steps-meanwhile',
    });
    const recorded: string[] = [];
    const jobFinishes = async (taskId: string) => {
      const eventId = `job-result:job-${recorded.length + 1}`;
      recorded.push(eventId);
      await database.appendEvent({
        eventId, taskId, source: 'local_job', correlationId: eventId, type: 'local_job_result',
        payload: { jobId: `job-${recorded.length}`, state: 'succeeded', exitCode: 0, stdoutTruncated: false,
          stderrTruncated: false },
        receivedAt: '2026-09-19T00:01:30.000Z',
      });
    };
    if (supervised) {
      const propose = database.requireDispatchConfirmation.bind(database);
      database.requireDispatchConfirmation = async (...args: Parameters<typeof propose>) => {
        await jobFinishes(args[1].taskId);
        return propose(...args);
      };
    } else {
      const commit = database.commitPlanningFrontier.bind(database);
      database.commitPlanningFrontier = async (...args: Parameters<typeof commit>) => {
        if ('released' in args[2] && recorded.length === 0) await jobFinishes(args[1]);
        return commit(...args);
      };
    }
    await service.start();
    await service.addWorkspace({
      workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
      accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
    });
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'design and review', agentFolder: '.' });
    await service.runUntilIdle();
    if (supervised) {
      for (const step of ['the draft', 'the review']) {
        const pending = (await database.listDispatchConfirmations(task.taskId))
          .find(({ decision }) => decision === 'pending');
        assert.ok(pending, `${step} waits for the owner's confirmation`);
        await service.decideDispatchConfirmation(
          task.taskId, pending.approvalId, 'approved', pending.revision, pending.actionDigest,
        );
        await service.runUntilIdle();
      }
    }

    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ objective, state }) => [objective, state]),
      [['Draft the design.', 'candidate_ready'], ['Review the draft.', 'candidate_ready']]);
    assert.deepEqual((await database.listRoutingRuns(task.taskId)).filter(({ state }) => state === 'stale'), [],
      'no run is refused for an event it does not read');
    assert.equal(recorded.length, supervised ? 2 : 1);
    assert.equal(asked.length, 2, 'the planner is asked again once both steps are done');
    assert.deepEqual((asked[1]!.jobResults ?? []).map(({ id }) => id).filter((id) => recorded.includes(id)), recorded,
      'the planner\'s next brief carries each job\'s result');
  });
}
