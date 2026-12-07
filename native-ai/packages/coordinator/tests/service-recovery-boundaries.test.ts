import { renderFullBrief, type RouterInput } from '@native-ai/routing';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AdapterOperationError, NativeSessionBusyError } from '@native-ai/endpoint';
import { SEED_MODEL_NOTES } from '@native-ai/policy';
import { publishArtifact } from '@native-ai/workspace';
import { CoordinatorService } from '../src/index.ts';
import {
  TARGET, FakeClock, FakeEndpoint, ManualClock, SequentialIds, askUserDecision, targets, sendDecision, finishDecision,
  plannerOnItsOwnSurface, policy,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

test('an input artifact changed after routing authorization is rejected before attempt reservation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-input-revision-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'consume pinned input',
      artifactIds: ['input-artifact'],
    }, routed) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'input-revision-race',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'use input', agentFolder: '.' });
  const artifact = await publishArtifact({
    artifactId: 'input-artifact', workspaceDir, workspaceId: 'workspace-1', relPath: 'input.txt',
    bytes: 'authorized revision', producerAttemptId: 'seed',
  });
  await database.putArtifact(task.taskId, artifact, '2026-09-19T00:00:00.000Z');
  await service.runUntilIdle({ maxOperations: 1 });
  await writeFile(join(workspaceDir, 'input.txt'), 'changed after routing', 'utf8');
  await service.runUntilIdle({ maxOperations: 1 });
  assert.equal((await database.listAttempts(task.taskId)).length, 0);
  assert.equal(endpoint.submissions, 0);
});

// Its policy is not compared there: a step decided under an older policy is stopped as not sent where it is acted on.
test('a queued frontier action whose planning run is on another instruction than its task is not acted on', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-stale-frontier-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const clock = new FakeClock();
  const endpoint = new FakeEndpoint();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async () => { throw new Error('the stale frontier is not routed in this step'); } },
    clock, ids: new SequentialIds(), instanceId: 'stale-frontier',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'act on a current plan only', agentFolder: '.',
  });
  const initial = await database.claimNextQueue('test-setup', clock.now(), clock.after(60_000));
  await database.finishQueue(initial!.queueItemId, 'done', clock.now());
  const at = clock.now();
  // The run that planned the action read the task before the instruction it is on now.
  await database.beginRouting({
    routingRunId: 'earlier-planning-decision', taskId: task.taskId, inputRevision: task.instructionRevision - 1,
    policyRevision: task.policyRevision, payload: {}, at,
  });
  await database.finishRouting('earlier-planning-decision', 'completed', {}, at);
  await database.enqueue({
    queueItemId: 'stale-frontier-action', taskId: task.taskId, kind: 'route', urgency: 99,
    availableAt: at, leaseOwner: null, leaseExpiresAt: null, state: 'ready', createdAt: at, updatedAt: at,
    payload: {
      parentDecisionId: 'earlier-planning-decision', frontierIndex: 0, frontierCount: 1,
      plannedAction: {
        actionId: 'earlier-action', kind: 'create_assignment', targetId: TARGET.targetId,
        objective: 'act on the earlier plan', artifactIds: [], artifactRevisions: {},

      },
    },
  });

  await service.runUntilIdle({ maxOperations: 1 });

  assert.deepEqual(await database.listAssignments(task.taskId), []);
  assert.ok((await database.listRoutingRuns(task.taskId)).some((run) =>
    run.state === 'stale' && run.payload.rejected === 'queued frontier authority is stale'));
  assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'step_not_sent')
    .map(({ payload }) => (payload as { reason: string }).reason),
  ['the task changed after earlier-action was decided, so it was not sent'], 'the planner reads the step by its label');
  assert.equal(await database.pendingQueueCount(), 1, 'the task routes again');
});

// The instruction a decided step was decided on is its deciding run's, whether the step was planned or its owner
// approved it: an approval names that run, and the route checks the step against it.
test('an approved step whose deciding run is on another instruction than its task is not acted on', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-stale-approved-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const clock = new FakeClock();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => { throw new Error('the approved step is not routed in this step'); } },
    clock, ids: new SequentialIds(), instanceId: 'stale-approved',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'act on a current plan only', agentFolder: '.',
  });
  const initial = await database.claimNextQueue('test-setup', clock.now(), clock.after(60_000));
  await database.finishQueue(initial!.queueItemId, 'done', clock.now());
  const at = clock.now();
  // The decision and its step's own run both read the task before the instruction it is on now.
  const earlier = { taskId: task.taskId, inputRevision: task.instructionRevision - 1, policyRevision: task.policyRevision,
    payload: {}, at };
  await database.beginRouting({ routingRunId: 'earlier-planning-decision', ...earlier });
  await database.finishRouting('earlier-planning-decision', 'completed', {}, at);
  await database.beginRouting({ routingRunId: 'earlier-step', ...earlier });
  const proposal = await database.requireDispatchConfirmation('earlier-step', task, {
    actionId: 'earlier-action', kind: 'create_assignment', targetId: TARGET.targetId,
    objective: 'act on the earlier plan', artifactIds: [], artifactRevisions: {},
  }, at, 'earlier-planning-decision');
  await service.decideDispatchConfirmation(
    task.taskId, proposal.approvalId, 'approved', proposal.revision, proposal.actionDigest,
  );

  await service.runUntilIdle({ maxOperations: 1 });

  assert.deepEqual(await database.listAssignments(task.taskId), []);
  assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'step_not_sent')
    .map(({ payload }) => (payload as { reason: string }).reason),
  ['the task changed after earlier-action was decided, so it was not sent'], 'the planner reads the step by its label');
});

test('a queued planned action that no longer parses pauses its task and is never refused back to the planner', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-unparseable-planned-action-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const clock = new FakeClock();
  const endpoint = new FakeEndpoint();
  let routerCalls = 0;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async () => {
      routerCalls += 1;
      return finishDecision();
    } },
    clock, ids: new SequentialIds(), instanceId: 'unparseable-planned-action',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'act on a stored action only', agentFolder: '.',
  });
  const initial = await database.claimNextQueue('test-setup', clock.now(), clock.after(60_000));
  await database.finishQueue(initial!.queueItemId, 'done', clock.now());
  const at = clock.now();
  // The run that planned the action is on the task's revisions; the action it stored lost its objective.
  await database.beginRouting({
    routingRunId: 'stored-planning-decision', taskId: task.taskId, inputRevision: task.instructionRevision,
    policyRevision: task.policyRevision, payload: {}, at,
  });
  await database.finishRouting('stored-planning-decision', 'completed', {}, at);
  await database.enqueue({
    queueItemId: 'unparseable-planned-action', taskId: task.taskId, kind: 'route', urgency: 99,
    availableAt: at, leaseOwner: null, leaseExpiresAt: null, state: 'ready', createdAt: at, updatedAt: at,
    payload: {
      parentDecisionId: 'stored-planning-decision', frontierIndex: 0, frontierCount: 1,
      plannedAction: {
        actionId: 'stored-action', kind: 'create_assignment', targetId: TARGET.targetId,
        artifactIds: [], artifactRevisions: {},
      },
    },
  });

  await service.runUntilIdle();

  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  assert.equal(routerCalls, 0, 'the planner is not asked about an action read back from storage');
  assert.equal(endpoint.submissions, 0);
  const events = await database.listEvents(task.taskId);
  assert.ok(!events.some(({ type }) => type === 'router_decision_rejected'));
  const failure = events.find(({ type }) => type === 'operation_failed');
  assert.match(String((failure?.payload as { detail?: unknown } | undefined)?.detail), /^action\.objective is required/);
});

// A pinned input is checked once, where its turn's send starts (resolveReadyFileInputs): a step whose input is no longer
// at the revision its decision pinned is made and opened as any step is, and its turn fails there unsent, so its task
// routes again and the planner reads why.
test('a planned step whose input changed after its decision fails unsent at its send start, and its task routes again',
  async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-stale-planned-artifact-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const asked: RouterInput['outcomeContext'][] = [];
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => {
      asked.push(input.outcomeContext);
      return asked.length === 1
        ? sendDecision({
            kind: 'create_assignment', targetId: TARGET.targetId, objective: 'consume pinned input',
            artifactIds: ['current-input'],
          }, input)
        : finishDecision();
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'stale-planned-artifact',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'use exact input revision', agentFolder: '.',
  });
  const publish = (bytes: string) => publishArtifact({
    artifactId: 'current-input', workspaceDir, workspaceId: 'workspace-1', relPath: 'current.txt',
    bytes, producerAttemptId: 'seed',
  });
  const decided = await publish('decided revision');
  await database.putArtifact(task.taskId, decided, '2026-09-19T00:00:00.000Z');
  while (asked.length === 0) await service.runUntilIdle({ maxOperations: 1 });
  assert.equal((await database.listAssignments(task.taskId)).length, 0, 'the decided step has not acted yet');
  // Before it acts, its input is replaced by another revision under the same id.
  await database.putArtifact(task.taskId, { ...decided, readiness: 'unavailable' }, '2026-09-19T00:00:01.000Z');
  await database.putArtifact(task.taskId, await publish('changed revision'), '2026-09-19T00:00:02.000Z');

  await service.runUntilIdle();

  const [attempt] = await database.listAttempts(task.taskId);
  assert.equal(attempt?.request.inputArtifactRevisions['current-input'], decided.revisionHash,
    'the turn carries the revision its decision pinned');
  assert.deepEqual([attempt?.state.delivery, attempt?.state.turn], ['failed', 'failed'], 'it never went out');
  assert.equal(attempt?.ambiguityReason, 'input artifact revision changed before send: current.txt');
  assert.equal(endpoint.submissions, 0);
  assert.equal(asked.length, 2, 'the task routes again');
  // The brief names files by path alone, so the reason names the input by its path, not by the id it was recorded under.
  assert.ok(asked[1]!.some(({ status, finding }) => status === 'blocked' &&
    finding === 'input artifact revision changed before send: current.txt'),
  'the planner reads why the step was not sent, and which file');
});

// A create whose outcome is unknown may have made a chat: it is never tried again, which could make a second one. Its
// step is blocked, the planner reads what the create saw where every refused open is told (REFUSED), and decides again;
// the task never pauses (owner, 2026-11-23).
test('uncertain session creation is never retried into a duplicate native conversation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-queue-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const bounded = policy();
  bounded.autonomy.max_parallel_native_turns = 1;
  bounded.autonomy.max_retries_per_attempt = 1;
  await database.savePolicy(bounded, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.createFailures = 3;
  const asked: RouterInput[] = [];
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => {
      asked.push(structuredClone(routed));
      return asked.length === 1 ? sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'bounded retry', artifactIds: [],
      }, routed) : finishDecision();
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'queue-retry',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'retry', agentFolder: '.' });
  await service.runUntilIdle();
  assert.equal(endpoint.createCalls, 1);
  assert.notEqual((await database.readTask(task.taskId))?.state, 'paused', 'the task never pauses for it');
  assert.equal((await database.listAssignments(task.taskId))[0]?.state, 'blocked');
  assert.equal(asked.length, 2, 'the planner decides again');
  assert.ok((asked[1]!.refused ?? []).some(({ summary }) =>
    /^the chat for step-1 was refused before it opened.*: temporary native open failure$/.test(summary)),
  'and reads what the create saw');
  assert.equal(await database.pendingQueueCount(), 0);
});

test('a create or attach of unknown outcome blocks its step at once with its own error, and the planner decides again', async (t) => {
  for (const open of ['create', 'attach'] as const) {
    const root = await mkdtemp(join(tmpdir(), `native-ai-open-${open}-fails-`));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    const retrying = policy();
    retrying.autonomy.max_retries_per_attempt = 2;
    const attachOnly = targets();
    if (open === 'attach') {
      attachOnly[0]!.entry.operations.create = { support: 'unknown', evidence: 'policy_assessment' };
    }
    // The planner plans on a surface of its own: the refused step's chat keeps its conversation, which an attach-only
    // planner on the same surface would wait on rather than decide again.
    plannerOnItsOwnSurface(retrying, attachOnly);
    await database.savePolicy(retrying, 0);
    offerTargets(database, attachOnly);
    const endpoint = new FakeEndpoint();
    endpoint.createFailures = 3;
    endpoint.attachFailure = 'temporary native attach failure';
    const asked: RouterInput[] = [];
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => endpoint },
      router: { decide: async (routed) => {
        asked.push(structuredClone(routed));
        return asked.length === 1 ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'open once', artifactIds: [],
        }, routed) : finishDecision();
      } },
      clock: new FakeClock(), ids: new SequentialIds(), instanceId: `open-${open}-fails`,
    });
    const events: Array<{ type: string; detail?: string }> = [];
    service.subscribe(({ type, detail }) => { events.push({ type, detail }); });
    await service.start();
    await service.addWorkspace({
      workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
    });
    const task = await service.createTask({ agentFolder: '.', workspaceId: 'workspace-1', goal: `${open} once` });
    await service.runUntilIdle();

    const seen = open === 'create'
      ? 'temporary native open failure'
      : 'temporary native attach failure';
    assert.equal(open === 'create' ? endpoint.createCalls : endpoint.attachCalls, 1, `${open}: tried once`);
    assert.deepEqual(events.filter(({ type }) => type === 'operation_retrying'), [], `${open}: never retried`);
    assert.deepEqual(events.filter(({ type }) => type === 'operation_failed'), [], `${open}: nothing pauses`);
    assert.notEqual((await database.readTask(task.taskId))?.state, 'paused');
    assert.equal((await database.listAssignments(task.taskId))[0]?.state, 'blocked', `${open}: the step is blocked`);
    assert.equal(asked.length, 2, `${open}: the planner decides again`);
    assert.ok((asked[1]!.refused ?? []).some(({ summary }) =>
      summary.startsWith('the chat for step-1 was refused before it opened') && summary.endsWith(seen)),
    `${open}: the planner reads what the open saw`);
  }
});

// An open whose error has no message blocks its step with a reason; a read of a sent turn holds it for the owner.
test('an operation that fails with an empty message still names a reason and fails its item',
  async (t) => {
    for (const failing of ['create', 'observe'] as const) {
      await t.test(failing, async (t) => {
        const root = await mkdtemp(join(tmpdir(), `native-ai-empty-${failing}-failure-`));
        t.after(() => rm(root, { recursive: true, force: true }));
        const workspaceDir = join(root, 'workspace');
        await mkdir(workspaceDir);
        const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
        t.after(() => database.close());
        await database.savePolicy(policy(), 0);
        offerTargets(database, targets());
        const endpoint = new FakeEndpoint();
        endpoint.submitAsRunning = true;
        endpoint[failing] = async () => { throw new Error(''); };
        const service = new CoordinatorService({
          database, endpointResolver: { resolve: async () => endpoint },
          router: { decide: async (routed) => routed.outcomeContext.length > 0 || routed.refused?.length
            ? finishDecision() : sendDecision({
              kind: 'create_assignment', targetId: TARGET.targetId, objective: 'fail quietly', artifactIds: [],
            }, routed) },
          clock: new FakeClock(), ids: new SequentialIds(), instanceId: `empty-${failing}-failure`,
        });
        await service.start();
        await service.addWorkspace({
          workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
        });
        const task = await service.createTask({
          workspaceId: 'workspace-1', goal: 'fail without a message', agentFolder: '.',
        });
        const drained = await service.runUntilIdle();

        if (failing === 'create') {
          assert.notEqual((await database.readTask(task.taskId))?.state, 'paused', 'a setup failure pauses nothing');
          assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
          const refused = (await database.listEvents(task.taskId)).filter(({ type }) => type === 'open_refused');
          assert.deepEqual(refused.map(({ payload }) => (payload as { reason?: unknown }).reason), ['Error with no message'],
            'the step is blocked with a reason');
        } else {
          assert.notEqual((await database.readTask(task.taskId))?.state, 'paused', 'an unreadable turn pauses nothing');
          assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
          assert.match((await database.listOutcomes(task.taskId))[0]?.conciseFinding ?? '',
            /\(last page: Error with no message\)/, 'the step is blocked with a reason');
        }
        assert.equal(drained.pending, 0, 'nothing stays queued');
      });
    }
  });

test('an open whose endpoint resolves unsupported blocks its step at once, resolving it once', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-open-unsupported-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const retrying = policy();
  retrying.autonomy.max_retries_per_attempt = 2;
  await database.savePolicy(retrying, 0);
  offerTargets(database, targets());
  let resolves = 0;
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => {
      resolves++;
      return { status: 'unsupported', operation: 'open', detail: 'this surface has no native client installed' };
    } },
    router: { decide: async (routed) => routed.outcomeContext.length > 0 || routed.refused?.length
      ? finishDecision() : sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'open once', artifactIds: [],
      }, routed) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'open-unsupported',
  });
  const retried: string[] = [];
  service.subscribe(({ type, detail }) => { if (type === 'operation_retrying') retried.push(detail ?? ''); });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'open on an unsupported surface', agentFolder: '.',
  });
  await service.runUntilIdle();

  assert.equal(resolves, 1, 'an unsupported open is not retried');
  assert.deepEqual(retried, []);
  assert.notEqual((await database.readTask(task.taskId))?.state, 'paused');
  assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'operation_failed'), []);
  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
  assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'open_refused')
    .map(({ payload }) => (payload as { reason?: unknown }).reason),
  ['endpoint unsupported: this surface has no native client installed'], 'its step is blocked, naming why');
});

/** A create whose page showed no single mode menu, as a provider page can: it made nothing. */
const NO_MODE_MENU = 'create unknown: browser operation could not be verified: native mode selection could not be ' +
  'verified (menu step: nativeMode prepare control must resolve to one element (page shows 0))';

// A create that a fault of the harness made nothing is tried again on its own within the one retry ceiling, as a send
// is: the step keeps its place, the planner hears only that it replied, and the task never pauses. A restart with the
// retry pending changes none of that. Once the tries are spent, the step is blocked naming the fault and the planner
// decides again (owner, 2026-11-23).
test('a session create that made nothing is tried again on its own, and its step replies or is blocked',
  async (t) => {
    for (const [unmade, restart] of [[1, false], [1, true], [Number.POSITIVE_INFINITY, false]] as const) {
      await t.test(`${unmade === 1 ? 'one' : 'every'} create made nothing${restart ? ', restarted after it' : ''}`,
        async (t) => {
        const root = await mkdtemp(join(tmpdir(), 'native-ai-unmade-create-'));
        t.after(() => rm(root, { recursive: true, force: true }));
        const workspaceDir = join(root, 'workspace');
        await mkdir(workspaceDir);
        const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
        t.after(() => database.close());
        const bounded = policy();
        bounded.autonomy.max_retries_per_attempt = 1;
        await database.savePolicy(bounded, 0);
        offerTargets(database, targets());
        const endpoint = new FakeEndpoint();
        const create = endpoint.create.bind(endpoint);
        let unmadeLeft: number = unmade;
        endpoint.create = async () => {
          if (unmadeLeft > 0) {
            unmadeLeft--;
            endpoint.createCalls++;
            throw new AdapterOperationError(NO_MODE_MENU, { madeNothing: true });
          }
          return create();
        };
        // The planner sends the step until a step has replied or was blocked, then finishes.
        const asked: RouterInput[] = [];
        const clock = new FakeClock();
        const ids = new SequentialIds();
        let started = 0;
        const coordinator = async () => {
          const service = new CoordinatorService({
            database, endpointResolver: { resolve: async () => endpoint },
            router: { decide: async (input: RouterInput) => {
              asked.push(structuredClone(input));
              return input.outcomeContext.length > 0 || input.refused?.length ? finishDecision() : sendDecision({
                kind: 'create_assignment', targetId: TARGET.targetId, objective: 'open once', artifactIds: [],
              }, input);
            } },
            clock, ids, instanceId: `unmade-create-${++started}`,
          });
          await service.start();
          return service;
        };
        let service = await coordinator();
        await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
        const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'open', agentFolder: '.' });
        if (restart) {
          for (let step = 0; step < 50 && endpoint.createCalls === 0; step++) {
            await service.runUntilIdle({ maxOperations: 1 });
          }
          assert.equal(endpoint.createCalls, 1);
          service = await coordinator();
        }
        await service.runUntilIdle();

        const assignments = await database.listAssignments(task.taskId);
        assert.equal(assignments.length, 1, 'the planner sends no other step');
        assert.equal(endpoint.createCalls, 2, 'the open is tried within the one retry ceiling');
        assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'operation_failed'), [],
          'the task never pauses for it');
        assert.equal((await database.readTask(task.taskId))?.state, 'completed');
        assert.equal(asked.length, 2, 'the planner is asked only to finish');
        const brief = renderFullBrief(asked[1]!, SEED_MODEL_NOTES).text;
        const lines = brief.split('\n').filter((line) => /^- step-\d+, /.test(line));
        if (unmade === 1) {
          assert.equal(lines.length, 1, 'the brief names the one step');
          assert.equal(assignments[0]?.state, 'candidate_ready', 'the same step replies');
          assert.match(lines[0]!, /^- step-1, .*: replied in /);
        } else {
          assert.equal(assignments[0]?.state, 'blocked', 'the spent step is blocked');
          // A step whose chat never opened has no result: REFUSED, where every refused open is told, names the fault.
          assert.deepEqual(lines, [], 'no result line for a step that never opened');
          assert.match(brief, /^- the chat for step-1 was refused before it opened, so nothing was sent in it: .*native mode selection could not be verified/m,
            'and the planner reads the fault');
        }
      });
    }
  });


/** What a create answers when other operations held the extension's one window past its deadline: it made nothing. */
const WINDOW_BUSY = 'open_session unknown: the native session is busy: the operation\'s deadline passed before its turn to ' +
  'show a page began';

// A busy session made nothing too, but it is no fault of the harness: other operations held the window, each within its
// own deadline, so the open waits by the one wait rule, as a prepare does, and creates again, however often.
test('a session create answered busy waits and creates again, and its task never pauses', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-busy-create-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const bounded = policy();
  bounded.autonomy.max_retries_per_attempt = 1;
  await database.savePolicy(bounded, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const create = endpoint.create.bind(endpoint);
  endpoint.create = async () => {
    if (endpoint.createCalls < 2) {
      endpoint.createCalls++;
      throw new NativeSessionBusyError(WINDOW_BUSY);
    }
    return create();
  };
  const clock = new ManualClock();
  let asked = 0;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, clock, ids: new SequentialIds(),
    instanceId: 'busy-create',
    router: { decide: async (input: RouterInput) => ++asked === 1 && input.outcomeContext.length === 0 ? sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'open once', artifactIds: [],
    }, input) : finishDecision() },
  });
  const events: string[] = [];
  service.subscribe(({ type, detail }) => { if (type !== 'task_changed') events.push(`${type}: ${detail ?? ''}`); });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'open', agentFolder: '.' });
  for (let round = 0; round < 8; round++) {
    await service.runUntilIdle();
    const wake = await database.nextQueueWakeAt();
    if (!wake) break;
    clock.advanceTo(wake);
  }

  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.deepEqual([endpoint.createCalls, endpoint.submissions], [3, 1], 'created again until the window was free');
  assert.ok(!events.some((event) => /operation_failed|operation_retrying/.test(event)), events.join('\n'));
  assert.equal((await database.listAssignments(task.taskId)).length, 1, 'the same step waits and opens');
  assert.equal((await database.listSessions('workspace-1')).filter(({ purpose }) => purpose === 'worker').length, 1,
    'in the same chat, never created');
  assert.equal(asked, 2, 'the planner is asked only to finish');
  assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'open_refused'), []);
});

// The busy rule bounds the wait by the owner's turn-time limit, counted from when the open was asked for: past it the
// open is refused, its step names why, and the task routes again, as a turn whose page stayed busy fails unsent. A busy
// page changed nothing the open was planned under, so, as for that turn, the app hears of no configuration change.
test('a session create still answered busy past the turn-time limit is refused, and its task routes again', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-busy-create-limit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const limited = policy();
  limited.autonomy.max_native_turn_minutes = 1;
  await database.savePolicy(limited, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.create = async () => {
    endpoint.createCalls++;
    throw new NativeSessionBusyError(WINDOW_BUSY);
  };
  const clock = new ManualClock();
  const asked: RouterInput[] = [];
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, clock, ids: new SequentialIds(),
    instanceId: 'busy-create-limit',
    router: { decide: async (input: RouterInput) => {
      asked.push(structuredClone(input));
      return asked.length === 1 ? sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'open once', artifactIds: [],
      }, input) : finishDecision();
    } },
  });
  const events: string[] = [];
  service.subscribe(({ type, detail }) => { if (type !== 'task_changed') events.push(`${type}: ${detail ?? ''}`); });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'open', agentFolder: '.' });
  for (let round = 0; round < 200; round++) {
    await service.runUntilIdle();
    const wake = await database.nextQueueWakeAt();
    if (!wake) break;
    clock.advanceTo(wake);
  }

  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
  const [refused] = (await database.listEvents(task.taskId)).filter(({ type }) => type === 'open_refused');
  assert.match(String((refused?.payload as { reason?: unknown })?.reason),
    /stayed busy past the 1-minute turn limit, so it was not opened; page: /);
  assert.equal(endpoint.submissions, 0);
  assert.equal(asked.length, 2, 'the planner decides what follows');
  assert.deepEqual(events.filter((event) => event.startsWith('configuration_changed')), [],
    'a busy page is no configuration change');
});

// The wait is counted from when the open was asked for, never from when its task began: a step the planner decides long
// after its task began still waits on a busy page within the limit, and creates again in the same chat.
test('an open asked for long after its task began waits on a busy answer within the turn-time limit', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-busy-create-late-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const limited = policy();
  limited.autonomy.max_native_turn_minutes = 1;
  await database.savePolicy(limited, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const create = endpoint.create.bind(endpoint);
  endpoint.create = async () => {
    if (endpoint.createCalls < 1) {
      endpoint.createCalls++;
      throw new NativeSessionBusyError(WINDOW_BUSY);
    }
    return create();
  };
  const clock = new ManualClock();
  let asked = 0;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, clock, ids: new SequentialIds(),
    instanceId: 'busy-create-late',
    router: { decide: async (routed) => ++asked === 1 ? sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'open once', artifactIds: [],
    }, routed) : finishDecision() },
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'open', agentFolder: '.' });
  // Ten minutes, ten times the limit, pass before the planner decides the step, so its chat is asked for only then.
  clock.advanceTo(new Date(Date.parse(clock.now()) + 10 * 60_000).toISOString());
  for (let round = 0; round < 30; round++) {
    await service.runUntilIdle();
    const wake = await database.nextQueueWakeAt();
    if (!wake) break;
    clock.advanceTo(wake);
  }

  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.deepEqual([endpoint.createCalls, endpoint.submissions], [2, 1], 'waited once and created again');
  assert.equal((await database.listSessions('workspace-1')).filter(({ purpose }) => purpose === 'worker').length, 1,
    'in the same chat');
  assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'open_refused'), []);
  assert.equal(asked, 2, 'the planner is asked only to finish');
});

// An open that a fault of the harness made nothing is tried again on its own; a busy answer to the retry waits by the
// one busy rule, as any open does, and the step opens once the window is free. The task never pauses (owner, 2026-11-23).
test('an open retried after it made nothing waits on a busy answer and creates again, its task never paused',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-busy-create-retried-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    const limited = policy();
    limited.autonomy.max_native_turn_minutes = 1;
    await database.savePolicy(limited, 0);
    offerTargets(database, targets());
    const endpoint = new FakeEndpoint();
    const create = endpoint.create.bind(endpoint);
    const failures = [new AdapterOperationError(NO_MODE_MENU, { madeNothing: true }), new NativeSessionBusyError(WINDOW_BUSY)];
    endpoint.create = async () => {
      const failure = failures.shift();
      if (!failure) return create();
      endpoint.createCalls++;
      throw failure;
    };
    const clock = new ManualClock();
    let asked = 0;
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => endpoint }, clock, ids: new SequentialIds(),
      instanceId: 'busy-create-retried',
      router: { decide: async (routed) => ++asked === 1 ? sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'open once', artifactIds: [],
      }, routed) : finishDecision() },
    });
    await service.start();
    await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'open', agentFolder: '.' });
    for (let round = 0; round < 30; round++) {
      await service.runUntilIdle();
      const wake = await database.nextQueueWakeAt();
      if (!wake) break;
      clock.advanceTo(wake);
    }

    assert.deepEqual([endpoint.createCalls, endpoint.submissions], [3, 1], 'retried, waited once, and created again');
    assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) =>
      type === 'open_refused' || type === 'operation_failed'), [], 'nothing refused or paused');
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['candidate_ready']);
    assert.equal(asked, 2, 'the planner is asked only to finish');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  });

/** A prepare whose page showed no account: it made nothing, a fault of the harness. */
const PAGE_UNREAD = 'prepare turn unknown: the page shows no account';
/** A prepare whose page was generating a reply it was not asked for: it pressed nothing. */
const PAGE_BUSY = 'prepare turn unknown: the native session is busy';

// A turn whose prepare a fault of the harness made nothing is prepared again on its own; a busy answer to the retry waits
// by the one busy rule, and the turn is sent once the page is free. The task never pauses (owner, 2026-11-23).
test('a turn whose prepare made nothing is retried, waits on a busy answer, and is sent once, its task never paused',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-busy-prepare-retried-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    const limited = policy();
    limited.autonomy.max_native_turn_minutes = 1;
    await database.savePolicy(limited, 0);
    offerTargets(database, targets());
    const endpoint = new FakeEndpoint();
    const failures = [new AdapterOperationError(PAGE_UNREAD, { madeNothing: true }), new NativeSessionBusyError(PAGE_BUSY)];
    let preflights = 0;
    endpoint.preflight = async () => {
      preflights++;
      const failure = failures.shift();
      if (failure) throw failure;
    };
    const clock = new ManualClock();
    let asked = 0;
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => endpoint }, clock, ids: new SequentialIds(),
      instanceId: 'busy-prepare-retried',
      router: { decide: async (routed) => ++asked === 1 ? sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'send once', artifactIds: [],
      }, routed) : finishDecision() },
    });
    await service.start();
    await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'send', agentFolder: '.' });
    for (let round = 0; round < 30; round++) {
      await service.runUntilIdle();
      const wake = await database.nextQueueWakeAt();
      if (!wake) break;
      clock.advanceTo(wake);
    }

    assert.equal(preflights, 3, 'retried, waited once, and prepared again');
    assert.equal(endpoint.submissions, 1, 'sent once the page was free');
    assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'operation_failed'), []);
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['candidate_ready']);
    assert.equal(asked, 2, 'the planner is asked only to finish');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  });

// A pause releases a turn whose send waits on a busy page: it was never sent, so it holds no slot while its task is
// paused (owner, 2026-11-23). Resume admits the step again with a new turn, whose busy wait the rule counts from when
// it was prepared: with a five-minute limit, resumed at 00:06, it fails unsent at its first busy answer past 00:11,
// and its task routes again.
test('a send waiting on a busy page when its task pauses is released, and its step\'s new turn waits from Resume',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-busy-send-paused-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    const limited = policy();
    limited.autonomy.max_native_turn_minutes = 5;
    await database.savePolicy(limited, 0);
    offerTargets(database, targets());
    const endpoint = new FakeEndpoint();
    const busyAt: string[] = [];
    const clock = new ManualClock();
    endpoint.preflight = async () => {
      busyAt.push(clock.now());
      throw new NativeSessionBusyError(PAGE_BUSY);
    };
    let asked = 0;
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => endpoint }, clock, ids: new SequentialIds(),
      instanceId: 'busy-send-paused',
      router: { decide: async (routed) => ++asked === 1 ? sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'send once', artifactIds: [],
      }, routed) : finishDecision() },
    });
    await service.start();
    await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'send', agentFolder: '.' });
    await service.runUntilIdle();
    const [waiting] = await database.listAttempts(task.taskId);
    assert.deepEqual([busyAt.length, waiting?.state.delivery, clock.now()], [1, 'prepared', '2026-09-19T00:01:00.000Z'],
      'the turn is prepared and its send waits on the busy page at 00:01');
    // The owner pauses the task in that wait and resumes it at 00:06.
    await service.pauseTask(task.taskId);
    const [released] = await database.listAttempts(task.taskId);
    assert.equal(released?.state.delivery, 'failed', 'the pause released the unsent turn');
    assert.equal((await database.turnLeaseUsage()).all, 0);
    clock.advanceTo('2026-09-19T00:06:00.000Z');
    await service.resumeTask(task.taskId);
    // The busy send is checked again every few seconds over its five minutes: the loop ends when nothing waits.
    for (let round = 0; round < 200; round++) {
      await service.runUntilIdle();
      const wake = await database.nextQueueWakeAt();
      if (!wake) break;
      clock.advanceTo(wake);
    }

    const [, resent, ...others] = await database.listAttempts(task.taskId);
    assert.equal(others.length, 0, 'Resume admits the step with one new turn');
    assert.equal(resent?.sessionId, waiting!.sessionId, 'in the same chat');
    const reason = `the page stayed busy past the 5-minute turn limit, so it was not sent; page: ${PAGE_BUSY}`;
    assert.deepEqual([resent?.state.delivery, resent?.ambiguityReason], ['failed', reason]);
    assert.ok(Date.parse(busyAt.at(-1)!) >= Date.parse('2026-09-19T00:11:00.000Z'),
      'the new turn waited its own five minutes from Resume');
    assert.equal(endpoint.submissions, 0, 'nothing is ever sent into a busy page');
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
    assert.equal(asked, 2, 'its task routes again');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  });

// A pause holds an open's wait on a busy page as it holds a send's, and the busy rule counts it: an open the
// owner paused while its page was busy, resumed long past the turn-time limit, is refused at its first busy answer,
// without waiting, and its task routes again.
test('an open waiting on a busy page when its task pauses is refused at its first busy answer past the limit since it was queued',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-busy-open-paused-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    const limited = policy();
    limited.autonomy.max_native_turn_minutes = 1;
    await database.savePolicy(limited, 0);
    offerTargets(database, targets());
    const endpoint = new FakeEndpoint();
    const create = endpoint.create.bind(endpoint);
    endpoint.create = async () => {
      if (endpoint.createCalls < 2) {
        endpoint.createCalls++;
        throw new NativeSessionBusyError(WINDOW_BUSY);
      }
      return create();
    };
    const clock = new ManualClock();
    let asked = 0;
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => endpoint }, clock, ids: new SequentialIds(),
      instanceId: 'busy-open-paused',
      router: { decide: async (routed) => ++asked === 1 ? sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'open once', artifactIds: [],
      }, routed) : finishDecision() },
    });
    await service.start();
    await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'open', agentFolder: '.' });
    await service.runUntilIdle();
    assert.equal(endpoint.createCalls, 1, 'the open waits on the busy window');
    // The owner pauses the task in that wait and resumes it ten minutes later, ten times the limit.
    await service.pauseTask(task.taskId);
    clock.advanceTo(new Date(Date.parse(clock.now()) + 10 * 60_000).toISOString());
    await service.resumeTask(task.taskId);
    for (let round = 0; round < 30; round++) {
      await service.runUntilIdle();
      const wake = await database.nextQueueWakeAt();
      if (!wake) break;
      clock.advanceTo(wake);
    }

    assert.deepEqual([endpoint.createCalls, endpoint.submissions], [2, 0], 'one busy answer after Resume, with no wait');
    const [refused] = (await database.listEvents(task.taskId)).filter(({ type }) => type === 'open_refused');
    assert.equal((refused?.payload as { reason?: unknown })?.reason,
      `the page stayed busy past the 1-minute turn limit, so it was not opened; page: ${WINDOW_BUSY}`, 'the pause counted');
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
    assert.equal(asked, 2, 'its task routes again');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  });

// A restart holds a wait on a busy page as a pause does, and the busy rule counts it too: a send whose page was
// busy when the app quit, answered busy again past the turn-time limit since it was prepared, though within it since
// the restart, fails unsent at that answer, without waiting, and its task routes again.
test('a send waiting on a busy page when the app restarts fails unsent at its first busy answer past the limit since it was prepared',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-busy-send-app-restarted-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    const limited = policy();
    limited.autonomy.max_native_turn_minutes = 1;
    await database.savePolicy(limited, 0);
    offerTargets(database, targets());
    const endpoint = new FakeEndpoint();
    let preflights = 0;
    endpoint.preflight = async () => {
      if (++preflights <= 2) throw new NativeSessionBusyError(PAGE_BUSY);
    };
    const clock = new ManualClock();
    const ids = new SequentialIds();
    let asked = 0;
    const router = { decide: async (routed: RouterInput) => ++asked === 1 ? sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'send once', artifactIds: [],
    }, routed) : finishDecision() };
    const before = new CoordinatorService({
      database, endpointResolver: { resolve: async () => endpoint }, clock, ids, router, instanceId: 'busy-send-quit',
    });
    await before.start();
    await before.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
    const task = await before.createTask({ workspaceId: 'workspace-1', goal: 'send', agentFolder: '.' });
    await before.runUntilIdle();
    const [waiting] = await database.listAttempts(task.taskId);
    assert.deepEqual([preflights, waiting?.state.delivery], [1, 'prepared'], 'the send waits on the busy page');
    await before.shutdown();
    // The app restarts 50 seconds into the wait, and the page answers busy again 20 seconds later: 70 seconds after the
    // turn was prepared, past the one-minute limit, and 20 after the restart.
    clock.advanceTo(new Date(Date.parse(clock.now()) + 50_000).toISOString());
    const restarted = new CoordinatorService({
      database, endpointResolver: { resolve: async () => endpoint }, clock, ids, router, instanceId: 'busy-send-back',
    });
    await restarted.start();
    clock.advanceTo(new Date(Date.parse(clock.now()) + 20_000).toISOString());
    for (let round = 0; round < 30; round++) {
      await restarted.runUntilIdle();
      const wake = await database.nextQueueWakeAt();
      if (!wake) break;
      clock.advanceTo(wake);
    }

    assert.equal(preflights, 2, 'one busy answer after the restart, with no wait');
    const reason = `the page stayed busy past the 1-minute turn limit, so it was not sent; page: ${PAGE_BUSY}`;
    assert.deepEqual((await database.listAttempts(task.taskId)).map(({ attemptId, state, ambiguityReason }) =>
      [attemptId, state.delivery, ambiguityReason]), [[waiting!.attemptId, 'failed', reason]],
    'the restart counted: the same turn fails unsent');
    assert.equal(endpoint.submissions, 0, 'nothing is ever sent into a busy page');
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
    assert.equal(asked, 2, 'its task routes again');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  });

test('a send replayed after its native send started is reconciled, never failed on changed authority', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-send-replay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  const userDataDir = join(root, 'user-data');
  await mkdir(workspaceDir);
  let database = await openCoordinatorDatabase({ userDataDir });
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.submitAsRunning = true;
  const clock = new FakeClock();
  const router = { decide: async (input: RouterInput) => input.outcomeContext.length === 0
    ? sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'first turn', artifactIds: [],
    }, input)
    : finishDecision() };
  const before = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router, clock, ids: new SequentialIds(), instanceId: 'before',
  });
  await before.start();
  await before.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await before.createTask({ workspaceId: 'workspace-1', goal: 'one turn', agentFolder: '.' });
  await before.runUntilIdle({ maxOperations: 3 });
  const [prepared] = await database.listAttempts(task.taskId);
  const leased = await database.claimNextQueue('before', clock.now(), clock.after(1));
  assert.equal(leased?.kind, 'send');
  assert.equal((await database.beginAttemptSend(prepared!.attemptId, leased!.queueItemId, clock.now())).status, 'started');
  await endpoint.submit('native-session', prepared!);
  await before.shutdown();
  database.close();

  // The product keeps running while the coordinator is down; the policy changes before restart.
  database = await openCoordinatorDatabase({ userDataDir });
  t.after(() => database.close());
  const current = await database.readPolicy();
  await database.savePolicy(current!.policy, current!.revision);
  endpoint.operationLog = [];
  const restarted = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router, clock, ids: new SequentialIds(), instanceId: 'after',
  });
  await restarted.start();
  await restarted.runUntilIdle();
  const [attempt] = await database.listAttempts(task.taskId);
  assert.notEqual(attempt?.state.delivery, 'failed', 'the started send is not failed on the changed policy');
  assert.ok(endpoint.operationLog.includes('observe'), 'only observation decides a started send');
  assert.deepEqual(
    (await database.listOutcomes(task.taskId)).filter((outcome) => outcome.reportedStatus === 'blocked'), [],
  );
  assert.equal(endpoint.submissions, 1);
});

test('a cancelled running turn observed failed twice records one outcome and leaves the re-dispatched task active', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-cancel-observed-twice-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.submitAsRunning = true;
  endpoint.uniqueCreateLocators = true;
  // Only the first turn is cancelled; the native side then reports it failed on every observation.
  let cancelledTurnId: string | undefined;
  let cancelRequested = false;
  const observe = endpoint.observe.bind(endpoint);
  endpoint.observe = async (locator, turn) => {
    const snapshot = await observe(locator, turn);
    const failed = cancelRequested && turn.attemptId === cancelledTurnId;
    return { ...snapshot, state: { ...snapshot.state, turn: failed ? 'failed' : 'running' } };
  };
  const cancel = endpoint.cancel.bind(endpoint);
  endpoint.cancel = async () => {
    cancelRequested = true;
    return cancel();
  };
  let routes = 0;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => ++routes <= 2
      ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: `turn ${routes}`, artifactIds: [],
        }, routed)
      : finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'cancel-observed-twice',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'Cancel the first turn', agentFolder: '.',
  });
  await service.runUntilIdle({ maxOperations: 4 });
  const [session] = await database.listSessions('workspace-1');
  cancelledTurnId = (await database.listAttempts(task.taskId))[0]?.attemptId;
  await service.requestSessionCancellation(session!.sessionId);
  await service.runUntilIdle({ maxOperations: 40 });

  const events = await database.listEvents(task.taskId);
  assert.deepEqual(events.filter(({ type }) => type === 'operation_failed').map(({ payload }) => payload), []);
  assert.equal((await database.readTask(task.taskId))?.state, 'active');
  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked', 'running']);
  assert.equal((await database.listOutcomes(task.taskId)).length, 1);
});

test('a turn cancelled before its native send is never preflighted and the task routes on', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-cancel-before-send-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.uniqueCreateLocators = true;
  let preflights = 0;
  const preflight = endpoint.preflight.bind(endpoint);
  endpoint.preflight = async () => { preflights += 1; return preflight(); };
  const routedOutcomes: string[][] = [];
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => {
      routedOutcomes.push(input.outcomeContext.map(({ finding }) => finding));
      return routedOutcomes.length <= 2
        ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: `turn ${routedOutcomes.length}`, artifactIds: [],
        }, input)
        : askUserDecision('done');
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'cancel-before-send',
  });
  const events: string[] = [];
  service.subscribe((event) => events.push(event.type));
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'cancel before send', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 3 });
  const [attempt] = await database.listAttempts(task.taskId);
  assert.equal(attempt?.state.delivery, 'prepared');
  const [session] = await database.listSessions('workspace-1');
  assert.equal((await service.requestSessionCancellation(session!.sessionId, attempt!.attemptId)).status, 'queued');

  await service.runUntilIdle();
  // Only the re-dispatched turn reaches the product; the cancelled one's stale send item does not.
  assert.equal(preflights, 1);
  assert.equal(endpoint.submissions, 1);
  assert.equal(events.includes('configuration_changed'), false);
  assert.equal((await database.listAssignments(task.taskId))[0]?.state, 'cancelled');
  assert.match(routedOutcomes[1]?.join('\n') ?? '', /cancelled before native send/);
});

test('a send item leased ahead of its cancel item still leaves a cancelled prepared turn unsent', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-send-before-cancel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.uniqueCreateLocators = true;
  let preflights = 0;
  const preflight = endpoint.preflight.bind(endpoint);
  endpoint.preflight = async () => { preflights += 1; return preflight(); };
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'send before cancel', artifactIds: [],
    }, routed) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'send-before-cancel',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'send before cancel', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 3 });
  const [attempt] = await database.listAttempts(task.taskId);
  assert.equal(attempt?.state.delivery, 'prepared');
  const [session] = await database.listSessions('workspace-1');
  assert.equal((await service.requestSessionCancellation(session!.sessionId, attempt!.attemptId)).status, 'queued');
  // An older, equally urgent send item is leased before the cancel item.
  await database.enqueue({
    queueItemId: 'a-replayed-send', taskId: task.taskId, kind: 'send', urgency: 100,
    availableAt: '2026-09-19T00:00:00.000Z', leaseOwner: null, leaseExpiresAt: null,
    state: 'ready', payload: { attemptId: attempt!.attemptId },
    createdAt: '2026-09-19T00:00:00.000Z', updatedAt: '2026-09-19T00:00:00.000Z',
  });

  await service.runUntilIdle({ maxOperations: 1 });
  assert.equal(preflights, 0);
  assert.equal(endpoint.submissions, 0);
  assert.equal((await database.readAttempt(attempt!.attemptId))?.state.delivery, 'prepared');

  await service.runUntilIdle({ maxOperations: 1 });
  assert.equal((await database.readAttempt(attempt!.attemptId))?.state.delivery, 'failed');
  assert.equal((await database.listAssignments(task.taskId))[0]?.state, 'cancelled');
  assert.equal(endpoint.submissions, 0);
});
