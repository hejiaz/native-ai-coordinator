import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';

import type { RouterInput } from '@native-ai/routing';
import { sha256 } from '@native-ai/shared';
import { CoordinatorService } from '../src/index.ts';
import { validateRecordForWrite } from '../src/storage/validation/persisted-records.ts';
import { writeTask } from './database-test-support.ts';
import {
  targets, sendDecision, FakeClock, FakeEndpoint, policy, SequentialIds, TARGET,
} from './service-test-support.ts';
import { assertPausedFor } from './pause-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

async function guardedDispatchScenario(t: TestContext, suffix: string, maxParallelNativeTurns = 2) {
  const root = await mkdtemp(join(tmpdir(), `native-ai-dispatch-${suffix}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const guardedPolicy = policy();
  guardedPolicy.autonomy.dispatch_without_per_step_confirmation = false;
  guardedPolicy.autonomy.max_parallel_native_turns = maxParallelNativeTurns;
  await database.savePolicy(guardedPolicy, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  let plannerTurns = 0;
  const briefs: RouterInput[] = [];
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => {
      plannerTurns++;
      briefs.push(structuredClone(input));
      return sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId,
        objective: 'Do the guarded exact work.', artifactIds: [],
      }, input);
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: `dispatch-${suffix}`,
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Do guarded work.', agentFolder: '.' });
  await service.runUntilIdle();
  const [proposal] = await database.listDispatchConfirmations(task.taskId);
  assert.ok(proposal);
  return { database, endpoint, proposal, service, task, plannerTurns: () => plannerTurns, briefs };
}

test('per-step dispatch policy creates one durable proposal that can be approved without rerouting', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-dispatch-confirmation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const guardedPolicy = policy();
  guardedPolicy.autonomy.dispatch_without_per_step_confirmation = false;
  await database.savePolicy(guardedPolicy, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  let routerCalls = 0;
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => {
      routerCalls++;
      return sendDecision({
        kind: 'create_assignment',
        targetId: TARGET.targetId,
        objective: 'Do the approved exact work.',
        artifactIds: [],
      }, routed);
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'dispatch-confirmation',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Do guarded work.', agentFolder: '.' });

  await service.runUntilIdle();

  assert.equal(endpoint.submissions, 0);
  const required = await assertPausedFor(database, task.taskId, 'a proposed dispatch needed your confirmation');
  const [proposal] = await database.listDispatchConfirmations(task.taskId);
  assert.deepEqual([required.type, (required.payload as { approvalId?: string }).approvalId],
    ['dispatch_confirmation_required', proposal?.approvalId], 'the event names the proposal to decide');
  assert.equal(proposal?.decision, 'pending');
  assert.equal(proposal?.action.kind, 'create_assignment');

  await service.decideDispatchConfirmation(
    task.taskId, proposal!.approvalId, 'approved', proposal!.revision, proposal!.actionDigest,
  );
  await service.runUntilIdle({ maxOperations: 4 });

  assert.equal(routerCalls, 1, 'approval must execute the persisted action rather than ask the router again');
  assert.equal(endpoint.submissions, 1);
  assert.equal((await database.listDispatchConfirmations(task.taskId))[0]?.decision, 'approved');
  assert.equal(
    (await database.listAssignments(task.taskId))[0]?.planning?.decisionId,
    proposal?.parentDecisionId,
    'approval replay must retain the originating canonical planner decision',
  );
});

test('an approved create asks the planner nothing more', async (t) => {
  // Two worker slots leave room for a second worker beside the approved one.
  const { database, endpoint, proposal, service, task, plannerTurns } = await guardedDispatchScenario(t, 'create', 3);
  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;

  await service.decideDispatchConfirmation(
    task.taskId, proposal.approvalId, 'approved', proposal.revision, proposal.actionDigest,
  );
  await service.runUntilIdle({ maxOperations: 40 });

  assert.equal(endpoint.submissions, 1);
  assert.equal((await database.listAttempts(task.taskId))[0]?.state.turn, 'running');
  assert.equal(plannerTurns(), 1, 'the planner already chose every action it wants; nothing new asks it again');
});

// The approved route carries the step's planning decision, so a replay of it finds the step's assignment by identity.
test('an approved step whose route is replayed after it made its assignment is not sent twice', async (t) => {
  const { database, endpoint, proposal, service, task } = await guardedDispatchScenario(t, 'replayed', 3);
  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;
  await service.decideDispatchConfirmation(
    task.taskId, proposal.approvalId, 'approved', proposal.revision, proposal.actionDigest,
  );
  const [approved] = database['database'].prepare(
    "SELECT payload_json FROM queue_items WHERE kind='route' AND state='ready'",
  ).all();
  await service.runUntilIdle({ maxOperations: 40 });
  // The approved route arrives again, as a replay after a crash before its queue item was done would.
  const at = '2026-09-19T00:01:00.000Z';
  await database.enqueue({
    queueItemId: 'replayed-approval', taskId: task.taskId, kind: 'route', urgency: 98, availableAt: at,
    leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: JSON.parse(String(approved!.payload_json)),
    createdAt: at, updatedAt: at,
  });
  await service.runUntilIdle({ maxOperations: 40 });

  const assignments = await database.listAssignments(task.taskId);
  assert.equal(assignments.length, 1);
  assert.equal(endpoint.submissions, 1);
  assert.deepEqual((await database.listRoutingRuns(task.taskId)).flatMap(({ state, payload }) =>
    payload.alreadySent === undefined ? [] : [[state, payload.alreadySent]]),
  [['completed', assignments[0]!.assignmentId]], 'the replay run names the assignment its step made');
  assert.equal((await database.readTask(task.taskId))?.state, 'active');
  // Neither the approved run nor its replay asked the planner, and the step still runs, so no planner was shown it.
  const decided = (await database.listEvents(task.taskId)).find(({ type }) => type === 'dispatch_confirmation_decision');
  assert.deepEqual([decided?.eventId, decided?.handledAt], [`dispatch-confirmation-decision:${proposal.approvalId}`,
    undefined], 'the owner\'s decision waits for the planner\'s next brief');
});

test('an approved dispatch that finds its task\'s routing run open waits for that run, then runs', async (t) => {
  const { database, endpoint, proposal, service, task, plannerTurns } = await guardedDispatchScenario(t, 'run-open');
  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;
  await service.decideDispatchConfirmation(
    task.taskId, proposal.approvalId, 'approved', proposal.revision, proposal.actionDigest,
  );
  // Another route of the task began its run first, and that run's planner turn is still open.
  const resumed = (await database.readTask(task.taskId))!;
  const at = '2026-09-19T00:30:00.000Z';
  assert.ok(await database.beginRouting({
    routingRunId: 'route:open', taskId: task.taskId, inputRevision: resumed.instructionRevision,
    policyRevision: resumed.policyRevision, payload: {}, at,
  }));
  await service.runUntilIdle({ maxOperations: 10 });
  assert.equal(endpoint.submissions, 0, 'the approved step waits while the run is open');

  await database.finishRouting('route:open', 'completed', {}, at);
  await service.runUntilIdle({ maxOperations: 40 });

  assert.equal(endpoint.submissions, 1, 'and runs once that run ended');
  assert.equal((await database.listAssignments(task.taskId))[0]?.objective, 'Do the guarded exact work.');
  assert.equal(plannerTurns(), 1);
});

test('a stored dispatch proposal is bound to its action and the run that planned it', async (t) => {
  const { proposal } = await guardedDispatchScenario(t, 'digest');
  assert.doesNotThrow(() => validateRecordForWrite('approvals', proposal));
  const action = { ...proposal.action, actionId: `${proposal.action.actionId}:changed` };
  for (const change of [{ action }, { routingRunId: 'other' }]) {
    assert.throws(() => validateRecordForWrite('approvals', { ...proposal, ...change }),
      /approval\.actionDigest must be the digest of the action and the run that planned it/);
  }
});

test('a dispatch proposal\'s identity is stored once, in its approval_id column', async (t) => {
  const { database, proposal } = await guardedDispatchScenario(t, 'identity');
  const sqlite = new DatabaseSync(database.databasePath, { readOnly: true });
  t.after(() => sqlite.close());
  const columns = sqlite.prepare('PRAGMA table_info(approvals)').all().map(({ name }) => name);
  assert.equal(columns.includes('native_action_id'), false, 'no column repeats the approval id');
  assert.deepEqual(sqlite.prepare('SELECT approval_id FROM approvals').all().map(({ approval_id }) => approval_id),
    [proposal.approvalId]);
});

test('a dispatch proposal sums up the step it would send in the planner\'s words, with no internal label', async (t) => {
  const { proposal } = await guardedDispatchScenario(t, 'summary');
  assert.equal(proposal.summary, 'Do the guarded exact work.', 'the step, as the planner wrote it');
});

test('a dispatch proposal stores no choices: every one offers deny and allow once', async (t) => {
  const { proposal } = await guardedDispatchScenario(t, 'choices');
  assert.equal(Object.hasOwn(proposal, 'offeredChoices'), false);
  assert.throws(() => validateRecordForWrite('approvals', { ...proposal, offeredChoices: ['deny', 'allow_once'] }),
    /offeredChoices/);
});

test('denying a dispatch proposal keeps the task paused and never sends', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-dispatch-denial-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const guardedPolicy = policy();
  guardedPolicy.autonomy.dispatch_without_per_step_confirmation = false;
  await database.savePolicy(guardedPolicy, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Do not send.',
      artifactIds: [],
    }, routed) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'dispatch-denial',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Do guarded work.', agentFolder: '.' });
  await service.runUntilIdle();
  const [proposal] = await database.listDispatchConfirmations(task.taskId);

  await assert.rejects(service.decideDispatchConfirmation(
    task.taskId, proposal!.approvalId, 'approved', proposal!.revision, '0'.repeat(64),
  ), /digest/);
  await service.decideDispatchConfirmation(
    task.taskId, proposal!.approvalId, 'denied', proposal!.revision, proposal!.actionDigest,
  );
  await service.runUntilIdle();

  assert.equal(endpoint.submissions, 0);
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  // The decision is the choice: it is stored once.
  const [denied] = await database.listDispatchConfirmations(task.taskId);
  assert.equal(denied?.decision, 'denied');
  assert.equal(Object.hasOwn(denied!, 'selectedChoice'), false);
  assert.throws(() => validateRecordForWrite('approvals', { ...denied, selectedChoice: 'deny' }), /selectedChoice/);
});

test('a saved policy expires every dispatch proposal still waiting on its decision', async (t) => {
  const { database, proposal, service, task } = await guardedDispatchScenario(t, 'policy-expiry');
  const savedAt = '2026-09-19T00:05:00.000Z';
  await database.savePolicy(policy(), 1, savedAt);

  const [expired] = await database.listDispatchConfirmations(task.taskId);
  assert.equal(expired?.decision, 'expired');
  assert.deepEqual(expired?.invalidation, { reason: 'superseded by a newer policy', at: savedAt });
  await assert.rejects(() => service.decideDispatchConfirmation(
    task.taskId, proposal.approvalId, 'approved', expired!.revision, proposal.actionDigest,
  ), /already decided/);
  await service.resumeTask(task.taskId);
  assert.equal((await database.readTask(task.taskId))?.state, 'active', 'nothing waits on the expired proposal');
});

test('an approved step whose policy changed before its route ran is not sent, and its task plans again under the '
  + 'current one', async (t) => {
  const { database, endpoint, proposal, service, task, plannerTurns, briefs } =
    await guardedDispatchScenario(t, 'stale-recovery');
  await service.decideDispatchConfirmation(
    task.taskId, proposal.approvalId, 'approved', proposal.revision, proposal.actionDigest,
  );
  const revisedPolicy = policy();
  revisedPolicy.autonomy.dispatch_without_per_step_confirmation = false;
  await database.savePolicy(revisedPolicy, 1);
  const current = await database.readTask(task.taskId);
  assert.ok(current);
  await writeTask(database, {
    ...current, policyRevision: 2, updatedAt: '2026-09-19T00:02:00.000Z',
  });

  // The approved step's route, the first place it is acted on, stops it: it was decided under a policy since replaced.
  await service.runUntilIdle();
  assert.equal(endpoint.submissions, 0);
  assert.deepEqual(await database.listAssignments(task.taskId), [], 'no assignment is made and no chat opens for it');

  // The task routes again: its planner decides under the current policy, which asks the owner to approve that step.
  assert.equal(plannerTurns(), 2);
  assert.deepEqual(briefs[1]!.refused?.map(({ summary }) => summary),
    ['the policy changed after step-1 was decided, so it was not sent'], 'the next brief says why the step was not sent');
  const confirmations = await database.listDispatchConfirmations(task.taskId);
  assert.deepEqual(confirmations.map(({ approvalId, decision }) => [approvalId === proposal.approvalId, decision])
    .toSorted(), [[false, 'pending'], [true, 'approved']], 'the approved step was not sent; a new step waits');
});

test('queued dispatch recovery executes only its exact approved confirmation ID', async (t) => {
  const { database, proposal, service, task } = await guardedDispatchScenario(t, 'exact-recovery-id');
  await service.decideDispatchConfirmation(
    task.taskId, proposal.approvalId, 'approved', proposal.revision, proposal.actionDigest,
  );
  const [approved] = await database.listDispatchConfirmations(task.taskId);
  assert.ok(approved);
  const historicalAction = {
    ...approved.action,
    objective: approved.action.kind === 'create_assignment'
      ? 'Execute the wrong historical approval.'
      : undefined,
  };
  if (historicalAction.kind !== 'create_assignment') throw new Error('fixture action must create an assignment');
  const historicalRoutingRunId = 'route:historical-approved-confirmation';
  const historical = {
    ...approved,
    approvalId: 'dispatch-approval:000-historical',
    routingRunId: historicalRoutingRunId,
    action: historicalAction,
    actionDigest: sha256(JSON.stringify({
      taskId: task.taskId,
      routingRunId: historicalRoutingRunId,
      parentDecisionId: approved.parentDecisionId ?? null,
      action: historicalAction,
    })),
    summary: 'Execute the wrong historical approval.',
  };
  const sqlite = new DatabaseSync(database.databasePath);
  sqlite.prepare(`
    INSERT INTO approvals(approval_id, task_id, decision, payload_json, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    historical.approvalId,
    historical.taskId,
    historical.decision,
    JSON.stringify(historical),
    historical.decidedAt ?? historical.createdAt,
  );
  sqlite.close();

  await service.runUntilIdle({ maxOperations: 1 });

  const [assignment] = await database.listAssignments(task.taskId);
  assert.equal(assignment?.objective, 'Do the guarded exact work.');
});

test('resume waits on a dispatch proposal however old it is: only its decision, a newer instruction or a policy ends it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-dispatch-expiry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const guardedPolicy = policy();
  guardedPolicy.autonomy.dispatch_without_per_step_confirmation = false;
  await database.savePolicy(guardedPolicy, 0);
  offerTargets(database, targets());
  const clock = new FakeClock();
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async (routed) => sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Expire this proposal.', artifactIds: [],
    }, routed) },
    clock,
    ids: new SequentialIds(),
    instanceId: 'dispatch-expiry',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Do guarded work.', agentFolder: '.' });
  await service.runUntilIdle();
  const [proposal] = await database.listDispatchConfirmations(task.taskId);

  clock.advanceTo(new Date(Date.parse(proposal!.createdAt) + 6 * 60_000).toISOString());
  await assert.rejects(() => service.resumeTask(task.taskId), /decide the pending dispatch confirmation/);

  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  assert.equal((await database.listDispatchConfirmations(task.taskId))[0]?.decision, 'pending');
});

test('Stop revokes an approved dispatch action that has not executed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-dispatch-stop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const guardedPolicy = policy();
  guardedPolicy.autonomy.dispatch_without_per_step_confirmation = false;
  await database.savePolicy(guardedPolicy, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const clock = new FakeClock();
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Do not execute after Stop.', artifactIds: [],
    }, routed) },
    clock,
    ids: new SequentialIds(),
    instanceId: 'dispatch-stop',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Do guarded work.', agentFolder: '.' });
  await service.runUntilIdle();
  const [proposal] = await database.listDispatchConfirmations(task.taskId);
  await service.decideDispatchConfirmation(
    task.taskId, proposal!.approvalId, 'approved', proposal!.revision, proposal!.actionDigest,
  );
  const [approved] = await database.listDispatchConfirmations(task.taskId);
  const decidedAt = approved?.decidedAt;
  assert.ok(decidedAt);
  clock.advanceTo('2026-09-19T00:10:00.000Z');

  await service.stopTask(task.taskId);
  await service.runUntilIdle();

  assert.equal(endpoint.submissions, 0);
  const [stoppedApproval] = await database.listDispatchConfirmations(task.taskId);
  assert.equal(stoppedApproval?.decision, 'expired');
  assert.equal(stoppedApproval?.decidedAt, decidedAt);
  assert.deepEqual(stoppedApproval?.invalidation, { reason: 'task stopped', at: '2026-09-19T00:10:00.000Z' });
});
