import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { sha256 } from '@native-ai/shared';
import {
  formatTurnRequest, NativeTurnInputRefusedError, resolveReadyFileInputs, type NativeAdapter,
} from '@native-ai/endpoint';
import { presentSource, publishArtifact, SnapshotInputLimitError } from '@native-ai/workspace';
import { plannerReplySchema, plannerTurnFiles, type RouterInput } from '@native-ai/routing';
import {
  CoordinatorService,
  type CoordinatorRouter,
  type EndpointResolutionContext,
} from '../src/index.ts';

import {
  TARGET, targets, sendDecision, FakeClock, FakeEndpoint,
  finishDecision, optionTo, policy, SequentialIds,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';
import { assignmentAuthority } from './canonical-fixtures.ts';
import { stepDeliveryFingerprint } from '../src/routing/action.ts';

test('a pinned native worker\'s conversational answer completes its task, saved as its step\'s file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-native-reply-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.collectOverride = {
    provenance: 'native_export_to_local',
    reply: 'The concise native answer.',
  };
  const planned: RouterInput[] = [];
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => (planned.push(structuredClone(input)), planned.length > 1)
      ? finishDecision()
      : sendDecision({
          kind: 'create_assignment',
          targetId: TARGET.targetId,
          objective: 'Answer briefly.',
          artifactIds: [],
        }, input) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'native-reply',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    agentFolder: '.',
    workspaceId: 'workspace-1', goal: 'Give me a concise answer.',
    constraints: { pinProviders: ['fake'] },
  });

  await service.runUntilIdle();

  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  const [attempt] = await database.listAttempts(task.taskId);
  const artifacts = await database.listArtifacts(task.taskId);
  assert.deepEqual(artifacts.map(({ artifactId }) => artifactId), [`artifact:${attempt!.attemptId}:reply`]);
  assert.equal(await readFile(join(workspaceDir, artifacts[0]!.relativePath), 'utf8'),
    'The concise native answer.');
  const reply = (await database.listEvents(task.taskId)).find(({ type }) => type === 'native_reply');
  assert.equal((reply?.payload as { reply?: string })?.reply, 'The concise native answer.');
  const [outcome] = await database.listOutcomes(task.taskId);
  assert.deepEqual(outcome?.artifactIds, [`artifact:${attempt!.attemptId}:reply`]);
  assert.equal(outcome?.replyArtifactId, artifacts[0]!.artifactId, 'the outcome names the reply file the collector saved');
  const afterReply = planned[1]!;
  assert.deepEqual(afterReply.outcomeContext?.map(({ replyArtifactId }) => replyArtifactId), [artifacts[0]!.artifactId],
    'the planner turn after the reply is told which file is that step\'s reply');
  assert.deepEqual(plannerTurnFiles(afterReply, { attached: false }).map(({ artifactId }) => artifactId),
    [artifacts[0]!.artifactId], 'so that planner turn is handed the whole reply file, not its excerpt alone');
  const request = endpoint.submittedRequests[0] as unknown as Record<string, unknown>;
  assert.equal(request.version, 1);
  assert.equal(request.requestKind, 'worker');
  assert.equal('goal' in request, false);
  assert.equal(request.objective, 'Answer briefly.', 'the worker receives the bounded assignment objective');
  const [instruction] = request.instructions as Array<{ instructionId: string; revision: number; text: string }>;
  assert.deepEqual([instruction?.revision, instruction?.text], [1, task.goal]);
  assert.equal(request.instructionRevision, task.instructionRevision);
  assert.equal(typeof instruction?.instructionId, 'string');
  assert.equal('objectiveDigest' in request, false);
  assert.equal('criterionIds' in request, false, 'routing criteria are not a worker self-verification protocol');
  assert.deepEqual(request.inputArtifactRevisions, {});
  assert.equal('expectedOutcomeReceiptVersion' in request, false);
});

// Only a target that reaches the workspace itself may call the workspace tools, so only its turn names the session
// those calls are bound to; a chat that takes its files inline is told of no tools it could never call.
for (const [reaches, name] of [[true, 'a target in the folder'], [false, 'a target taking its files inline']] as const) {
  test(`a worker turn on ${name} ${reaches ? 'names' : 'names no'} session for workspace tool calls`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-tool-binding-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    await database.savePolicy(policy(), 0);
    const offered = targets();
    if (!reaches) delete offered[0]!.entry.liveWorkspace;
    offerTargets(database, offered);
    const endpoint = new FakeEndpoint();
    endpoint.collectOverride = {
      provenance: 'native_export_to_local', reply: 'Done.',
    };
    let routed = false;
    const service = new CoordinatorService({
      database,
      endpointResolver: { resolve: async () => endpoint },
      router: { decide: async (input) => routed
        ? finishDecision()
        : (routed = true, sendDecision({
            kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Answer briefly.', artifactIds: [],
          }, input)) },
      clock: new FakeClock(), ids: new SequentialIds(), instanceId: `tool-binding-${reaches}`,
    });
    await service.start();
    await service.addWorkspace({
      workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
    });
    await service.createTask({
      agentFolder: '.',
      workspaceId: 'workspace-1', goal: 'Give me a concise answer.', constraints: { pinProviders: ['fake'] },
    });
    await service.runUntilIdle();
    const request = endpoint.submittedRequests[0] as unknown as Record<string, unknown>;
    const [attempt] = await database.listAttempts((await database.listTasks())[0]!.taskId);
    assert.equal(request.workspaceToolSessionId, reaches ? attempt?.sessionId : undefined);
  });
}

test('a reply-only worker runs on a native target that cannot write the workspace', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-reply-no-write-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  const replyOnly = targets();
  replyOnly[0]!.entry.operations.workspace_write = { support: 'unknown', evidence: 'policy_assessment' };
  offerTargets(database, replyOnly);
  const endpoint = new FakeEndpoint();
  endpoint.collectOverride = {
    provenance: 'native_export_to_local',
    reply: 'Answered in the chat.',
  };
  let routed = false;
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => routed
      ? finishDecision()
      : (routed = true, sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Answer briefly.',
          artifactIds: [],
        }, input)) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'reply-no-write',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'Give me a concise answer.', agentFolder: '.',
  });

  await service.runUntilIdle();

  assert.equal(endpoint.submittedRequests.length, 1, 'a reply needs no workspace write, so the send is not refused');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

test('a policy revision arriving after preparation invalidates the queued send', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-policy-revision-send-'));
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
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'revoked', artifactIds: [],
    }, routed) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'policy-revision',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'prepare only', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 3 });
  const disabled = policy();
  disabled.providers.fake.accounts['fake-account'].enabled = false;
  await database.savePolicy(disabled, 1);

  await service.runUntilIdle();
  const attempt = (await database.listAttempts(task.taskId))[0];
  assert.equal(endpoint.submissions, 0);
  assert.equal(attempt.state.turn, 'failed');
  assert.equal(attempt.ambiguityReason, 'the policy changed after it was decided, so it was not sent', 'the send authority names its rule');
});

test('an assignment-bound worktree is the exact endpoint, job, and artifact location', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-assignment-worktree-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  const worktreeDir = join(root, 'assignment-worktree');
  await Promise.all([mkdir(workspaceDir), mkdir(worktreeDir)]);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const worktreePolicy = policy();
  worktreePolicy.autonomy.max_parallel_native_turns = 1;
  await database.savePolicy(worktreePolicy, 0);
  offerTargets(database, targets());
  const resolutionContexts: EndpointResolutionContext[] = [];
  let routerCalls = 0;
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async (_target, context) => {
      resolutionContexts.push(context);
      return new FakeEndpoint();
    } },
    router: { decide: async (routed) => routerCalls++ === 0
      ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'isolated edit', artifactIds: [],
        }, routed)
      : finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'worktree-binding',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'edit concurrently', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 2 });
  const [assignment] = await database.listAssignments(task.taskId);
  assert.ok(assignment);
  await database.bindAssignmentWorktree({
    worktreeId: 'worktree-1', workspaceId: 'workspace-1', assignmentId: assignment.assignmentId,
    rootPath: worktreeDir, baselineCommit: 'a'.repeat(40), state: 'active',
    createdAt: '2026-09-19T00:02:00.000Z', updatedAt: '2026-09-19T00:02:00.000Z',
  });

  await service.runUntilIdle();

  assert.equal(resolutionContexts[0]?.workspaceRoot, worktreeDir);
  const [session] = await database.listSessions('workspace-1');
  const [attempt] = await database.listAttempts(task.taskId);
  const [artifact] = await database.listArtifacts(task.taskId);
  assert.equal(session?.worktreeId, 'worktree-1');
  assert.equal(
    attempt?.state.artifact,
    'ready',
    attempt?.ambiguityReason,
  );
  assert.ok(artifact);
  assert.equal(artifact.worktreeId, 'worktree-1');
  assert.equal(artifact.baseCommit, 'a'.repeat(40));
});

/**
 * The fake target as a browser chat's: handed a step's files inline on the snapshot tier, so it never reaches the folder
 * and its turn is bound to no workspace tools, as the stand-in browser adapters below present it.
 */
function snapshotChat(): ReturnType<typeof targets> {
  return targets().map(({ entry }) => ({ entry: { ...entry, liveWorkspace: false } }));
}

for (const sourceInWorktree of [false, true]) test(`worker pinned input comes from its producer ${sourceInWorktree ? 'worktree' : 'main checkout'}, separately from execution`, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-source-checkout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  const worktreeDir = join(root, 'worktree');
  await Promise.all([mkdir(workspaceDir), mkdir(worktreeDir)]);
  const sourceDir = sourceInWorktree ? worktreeDir : workspaceDir;
  const executionDir = sourceInWorktree ? workspaceDir : worktreeDir;
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, snapshotChat());
  const endpoint = new FakeEndpoint();
  let context!: EndpointResolutionContext;
  let presented = '';
  const preflight: NonNullable<NativeAdapter['preflight']> = async (_locator, request) => {
    const files = await resolveReadyFileInputs(request, context.resolveArtifact);
    const turn = await presentSource({ tier: 'snapshot', workspaceDir: context.workspaceRoot, artifacts: files,
      body: formatTurnRequest(request, files, 'browser') });
    presented = [turn.text, ...turn.attachments.map(({ text }) => text)].join('\n');
  };
  Object.assign(endpoint, { preflight });
  let routed = false;
  const service = new CoordinatorService({ database, endpointResolver: { resolve: async (_target, resolved) => {
    context = resolved;
    return endpoint;
  } }, router: { decide: async (input) => routed ? finishDecision() : (routed = true, sendDecision({
    kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Read the exact supplied report.',
    artifactIds: ['source-report'],
  }, input)) }, clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'source-checkout' });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Use exact source bytes.', agentFolder: '.' });
  const source = { ...await publishArtifact({ workspaceDir: sourceDir, workspaceId: 'workspace-1', artifactId: 'source-report',
    relPath: 'report.md', bytes: 'Complete producer evidence, including the last sentence.', producerAttemptId: 'producer' }),
    ...(sourceInWorktree ? { worktreeId: 'input-tree', baseCommit: 'a'.repeat(40) } : {}) };
  await database.putArtifact(task.taskId, source, '2026-09-19T00:01:00.000Z');
  const recordedSource = await database.readArtifact(source.artifactId);
  await writeFile(join(executionDir, 'report.md'), 'Wrong checkout bytes must not replace the source.');
  if (sourceInWorktree) {
    await database.putAssignment({ ...assignmentAuthority('producer'), assignmentId: 'producer-assignment',
      taskId: task.taskId, sessionId: null, objective: 'Produce the source report.', instructionRevision: 1,
      deliveryFingerprint: stepDeliveryFingerprint(assignmentAuthority('producer').planning, TARGET),
      state: 'candidate_ready',
      createdAt: '2026-09-19T00:01:00.000Z', updatedAt: '2026-09-19T00:01:00.000Z' });
    await database.putWorktree({ worktreeId: 'input-tree', workspaceId: 'workspace-1',
      assignmentId: 'producer-assignment', rootPath: worktreeDir, baselineCommit: 'a'.repeat(40), state: 'active',
      createdAt: '2026-09-19T00:01:00.000Z', updatedAt: '2026-09-19T00:01:00.000Z' });
  }
  await service.runUntilIdle({ maxOperations: 2 });
  const [assignment] = await database.listAssignments(task.taskId);
  if (!sourceInWorktree) await database.bindAssignmentWorktree({ worktreeId: 'execution-tree', workspaceId: 'workspace-1',
    assignmentId: assignment!.assignmentId, rootPath: worktreeDir, baselineCommit: 'b'.repeat(40), state: 'active',
    createdAt: '2026-09-19T00:02:00.000Z', updatedAt: '2026-09-19T00:02:00.000Z' });
  await service.runUntilIdle();
  assert.equal(endpoint.submissions, 1, 'a valid source in another checkout must not fail as stale consumer-root bytes');
  assert.equal(context.workspaceRoot, executionDir, 'the native process still executes in its own checkout');
  assert.match(presented, /Complete producer evidence, including the last sentence\./);
  assert.doesNotMatch(presented, /Wrong checkout bytes/);
  assert.equal((await database.listArtifacts(task.taskId)).filter(({ artifactId }) => artifactId === 'source-report').length, 1);
  assert.deepEqual(await database.readArtifact('source-report'), recordedSource, 'handoff makes no copied artifact or source rewrite');
});

test('an unsupported required PDF bundle fails before charging a worker turn, without claiming partial input delivery', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-binary-admission-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, snapshotChat());
  const endpoint = new FakeEndpoint();
  let context!: EndpointResolutionContext;
  const preflight: NonNullable<NativeAdapter['preflight']> = async (_locator, request) => {
    const files = await resolveReadyFileInputs(request, context.resolveArtifact);
    try {
      await presentSource({ tier: 'snapshot', workspaceDir: context.workspaceRoot, artifacts: files,
        body: formatTurnRequest(request, files, 'browser') });
    } catch (error) {
      // The real browser adapter reports this typed presentation refusal as the turn's own input before preparing a page.
      if (!(error instanceof SnapshotInputLimitError)) throw error;
      throw new NativeTurnInputRefusedError(error.message, error);
    }
  };
  Object.assign(endpoint, { preflight });
  let routed = false;
  const service = new CoordinatorService({ database, endpointResolver: { resolve: async (_target, resolved) => {
    context = resolved;
    return endpoint;
  } }, router: { decide: async (input) => routed ? finishDecision() : (routed = true, sendDecision({
    kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Review both the report and PDF.',
    artifactIds: ['report-text', 'report-pdf'],
  }, input)) }, clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'binary-admission' });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Review the PDF too.', agentFolder: '.' });
  const text = await publishArtifact({ workspaceDir, workspaceId: 'workspace-1', artifactId: 'report-text',
    relPath: 'report.md', bytes: 'Report text.', producerAttemptId: 'producer' });
  const binary = Buffer.from([...Buffer.from('%PDF-1.7\n%'), 0xe2, 0xe3, 0xcf, 0xd3]);
  await writeFile(join(workspaceDir, 'report.pdf'), binary);
  await database.putArtifact(task.taskId, text, '2026-09-19T00:01:00.000Z');
  await database.putArtifact(task.taskId, { ...text, artifactId: 'report-pdf', relativePath: 'report.pdf',
    revisionHash: sha256(binary) }, '2026-09-19T00:01:00.000Z');
  await service.runUntilIdle();
  const [attempt] = await database.listAttempts(task.taskId);
  assert.equal(endpoint.submissions, 0, 'no partial bundle is silently sent');
  assert.equal(attempt!.sendStartedAt, undefined);
  assert.equal(attempt!.state.delivery, 'failed');
  assert.equal((await database.readTask(task.taskId))!.remainingTurnBudget, task.remainingTurnBudget);
  assert.deepEqual([...await context.receivedInputRevisions!()], [], 'unsupported input never enters received history');
  assert.match((await database.listOutcomes(task.taskId))[0]!.conciseFinding, /report\.pdf.*(?:text|unsupported)|(?:text|unsupported).*report\.pdf/i);
});

// Seen 2026-11-17: a step's exported PDF went to text-only chats; the planner's decision is resolved against the step
// files such a turn cannot carry alone, so every route's planning input lists them, an empty list when there are none.
test('every route gives its planning input the step files a text-only turn cannot carry alone', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-not-inline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const seen: unknown[] = [];
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async (routed) => (seen.push(routed.notInlineArtifactIds), finishDecision()) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'not-inline',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  await service.createTask({ workspaceId: 'workspace-1', goal: 'Plan it.', agentFolder: '.' });
  await service.runUntilIdle();
  assert.deepEqual(seen, [[]]);
});

// A preflight that failed with a fault outside the setup rules pauses its task, and the pause releases the turn, which
// never began its send (owner, 2026-11-23): it is failed, holds no slot, and its step waits for Resume.
test('adapter preflight failure leaves the durable attempt safely unsent', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-preflight-failure-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.preflightFailure = 'exact native session cannot be reattached';
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => routed.outcomeContext.length > 0 ? finishDecision() : sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'must not be marked sent',
      artifactIds: [],
    }, routed) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'preflight-failure',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'prepare and preflight', agentFolder: '.',
  });

  await service.runUntilIdle();

  const [attempt] = await database.listAttempts(task.taskId);
  assert.ok(attempt);
  assert.equal(endpoint.submissions, 0);
  assert.equal(attempt.sendStartedAt, undefined);
  assert.deepEqual([attempt.state.delivery, attempt.ambiguityReason], ['failed', 'exact native session cannot be reattached']);
  assert.equal((await database.turnLeaseUsage()).all, 0);
  // It ends unsent, its step blocked and its task routed again; the task never pauses for it.
  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

test('an account leaving the workspace after reservation prevents the queued native send', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-grant-revocation-send-'));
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
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'must remain authorized',
      artifactIds: [],
    }, routed) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'grant-revocation',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'prepare only', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 3 });
  const { revision } = await database.readWorkspaceParticipation('workspace-1');
  await database.setWorkspaceAccountParticipation('workspace-1', [], revision, '2026-09-19T00:10:00.000Z');

  await service.runUntilIdle();
  assert.equal(endpoint.submissions, 0);
  assert.equal((await database.listAttempts(task.taskId))[0]?.sendStartedAt, undefined);
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
});

test('a routed continuation reuses the exact existing native session', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-session-reuse-'));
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
    router: { decide: async (input) => {
      if (input.outcomeContext.length === 0) {
        return sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'first turn',
          artifactIds: [],
        }, input);
      }
      if (input.outcomeContext.length === 1) {
        return sendDecision({
          kind: 'continue_session', sessionId: input.activeSessions[0]!.sessionId,
          instruction: 'second turn', artifactIds: [],
        }, input);
      }
      return finishDecision();
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'session-reuse',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'continue exactly', agentFolder: '.' });

  await service.runUntilIdle();
  const assignments = await database.listAssignments(task.taskId);
  assert.equal(endpoint.createCalls, 1);
  assert.equal(endpoint.submissions, 2);
  assert.equal(new Set(assignments.map(({ sessionId }) => sessionId)).size, 1);
  assert.equal((await database.listSessions('workspace-1')).length, 1);
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

test('an exact-session task pin permits continuation but never a replacement session', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-exact-session-pin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  let pinnedSessionId: string | undefined;
  // What each pinned task's planner was offered, per turn: its sessions, and the choices its reply schema allows. A
  // router that throws only fails its routing run, so what it saw is checked once the task has run.
  const offered = new Map<string, { sessions: string[]; choices: unknown }[]>();
  const router: CoordinatorRouter = { decide: async (input) => {
    const goal = input.instructions[0]!.text;
    if (goal === 'seed') {
      return input.outcomeContext.length === 0
        ? sendDecision({
            kind: 'create_assignment', targetId: TARGET.targetId, objective: 'seed context', artifactIds: [],
          }, input)
        : finishDecision();
    }
    const schema = plannerReplySchema(input) as {
      properties: { steps: { anyOf: [{ items: { properties: { to: { enum?: string[] } } } }] } };
    };
    offered.set(goal, [...offered.get(goal) ?? [], {
      sessions: input.activeSessions.map(({ sessionId }) => sessionId),
      choices: schema.properties.steps.anyOf[0].items.properties.to.enum,
    }]);
    if (goal === 'pinned replacement') {
      return sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'replace it', artifactIds: [],
      }, input);
    }
    return input.outcomeContext.length === 0
      ? sendDecision({
          kind: 'continue_session', sessionId: pinnedSessionId!, instruction: 'continue exact context', artifactIds: [],
        }, input)
      : finishDecision();
  } };
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router,
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'exact-session-pin',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const seedTask = await service.createTask({ workspaceId: 'workspace-1', goal: 'seed', agentFolder: '.' });
  await service.runUntilIdle();
  pinnedSessionId = (await database.listSessions('workspace-1'))[0]?.sessionId;
  assert.ok(pinnedSessionId);
  const pinnedSession = await database.readSession(pinnedSessionId);
  assert.ok(pinnedSession);
  const continued = await service.sendSessionInput({
    taskId: seedTask.taskId, sessionId: pinnedSessionId, content: 'continue here',
    mode: 'queue',
    expectedSessionRevision: pinnedSession.controlRevision,
  });
  assert.equal(continued.instructionRevision, seedTask.instructionRevision);
  assert.equal((await database.listSessionInputs(seedTask.taskId))[0]?.sessionId, pinnedSessionId);
  const task = await service.createTask({
    agentFolder: '.',
    workspaceId: 'workspace-1', goal: 'pinned', constraints: { pinSessionIds: [pinnedSessionId] },
  });

  await service.runUntilIdle();

  // The menu offers the pinned session alone, no new chat: by its id, as it ran none of this task's steps, and once it
  // ran one, by that step.
  assert.deepEqual(offered.get('pinned'), [
    { sessions: [pinnedSessionId], choices: [pinnedSessionId] },
    { sessions: [pinnedSessionId], choices: ['step-1'] },
  ]);
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  const assignments = await database.listAssignments(task.taskId);
  assert.equal(assignments.length, 1);
  assert.equal(assignments[0]?.sessionId, pinnedSessionId);
  assert.equal(endpoint.createCalls, 1, 'continuation must not create a replacement native session');
  const reassignedSession = await database.readSession(pinnedSessionId);
  assert.ok(reassignedSession);
  const submissions = endpoint.submissions;
  const inputsBefore = (await database.listSessionInputs(seedTask.taskId)).length;
  await assert.rejects(() => service.sendSessionInput({
    taskId: seedTask.taskId,
    sessionId: pinnedSessionId,
    content: 'This stale task must not control the reused session.',
    mode: 'ask',
    expectedSessionRevision: reassignedSession.controlRevision,
  }), /session input requires the exact assigned session authority/,
  'a stale task never controls the reused session: its Ask is refused as it is recorded');
  await service.runUntilIdle();
  assert.equal((await database.listSessionInputs(seedTask.taskId)).length, inputsBefore);
  assert.equal(endpoint.submissions, submissions);

  const replacement = await service.createTask({
    agentFolder: '.',
    workspaceId: 'workspace-1', goal: 'pinned replacement', constraints: { pinSessionIds: [pinnedSessionId] },
  });
  await service.runUntilIdle();
  // Pinned from outside this task, the session ran none of its steps, so every turn offers it by its id alone.
  const replacementOffers = offered.get('pinned replacement') ?? [];
  assert.ok(replacementOffers.length > 0);
  assert.deepEqual(replacementOffers,
    replacementOffers.map(() => ({ sessions: [pinnedSessionId], choices: [pinnedSessionId] })));
  assert.equal((await database.readTask(replacement.taskId))?.state, 'paused');
  assert.equal((await database.listAssignments(replacement.taskId)).length, 0);
  assert.equal(endpoint.createCalls, 1, 'a planner insisting on a new chat the menu does not offer opens none');
});

test('explicit replacement creates a new labeled session with exact artifact references', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-session-replacement-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.uniqueCreateLocators = true;
  let replacementArtifactIds: string[] = [];
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => {
      if (input.instructions.at(-1)!.text.startsWith('Replace native session')) {
        // Once the new session has reconstructed the work, the planner is done; it does not send the step again.
        if (replacementArtifactIds.length > 0) return finishDecision();
        replacementArtifactIds = [...(input.taskConstraints?.requiredArtifactIds ?? [])];
        return sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'reconstruct in a new session',
          artifactIds: replacementArtifactIds,
        }, input);
      }
      return input.outcomeContext.length === 0
        ? sendDecision({
            kind: 'create_assignment', targetId: TARGET.targetId, objective: 'seed context', artifactIds: [],
          }, input)
        : finishDecision();
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'session-replacement',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'seed then replace', agentFolder: '.' });
  await service.runUntilIdle();
  const [oldSession] = await database.listSessions('workspace-1');
  const [artifact] = await database.listArtifacts(task.taskId);
  assert.ok(oldSession && artifact);
  const replace = (sessionRevision: number) => service.replaceSession(
    task.taskId, oldSession.sessionId, 'Continue from the published checkpoint.', [artifact.artifactId],
    sessionRevision,
  );
  const instructionsBefore = (await database.listInstructions(task.taskId)).length;

  // A replacement is checked against the session it replaces, as the owner last saw it, not against the task's record.
  await assert.rejects(replace(oldSession.controlRevision - 1), /session revision conflict/);
  assert.equal((await database.listInstructions(task.taskId)).length, instructionsBefore,
    'a replacement refused for a stale session records nothing');
  assert.notEqual(oldSession.controlRevision, (await database.readTask(task.taskId))?.instructionRevision);
  const replaced = await replace(oldSession.controlRevision);
  await service.runUntilIdle({ maxOperations: 12 });

  assert.deepEqual(replaced.constraints?.excludeSessionIds, [oldSession.sessionId]);
  assert.deepEqual(replaced.constraints?.requiredArtifactIds, [artifact.artifactId]);
  assert.deepEqual(replacementArtifactIds, [artifact.artifactId]);
  const sessions = await database.listSessions('workspace-1');
  assert.equal(sessions.length, 2);
  const replacementSession = sessions.find(({ sessionId }) => sessionId !== oldSession.sessionId);
  assert.ok(replacementSession, 'replacement must create a distinct durable session');
  assert.equal(endpoint.createCalls, 2);
});

test('a finish delivers only the successful reply when another step was left partial', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-unresolved-obligation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const twoAssignments = policy();
  twoAssignments.autonomy.max_new_assignments_per_task = 2;
  twoAssignments.autonomy.max_parallel_native_turns = 3;
  await database.savePolicy(twoAssignments, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.uniqueCreateLocators = true;
  endpoint.submitAsRunning = true;
  const observe = endpoint.observe.bind(endpoint);
  let observedTurns = 0;
  endpoint.observe = async (...args) => {
    const snapshot = await observe(...args);
    return observedTurns++ === 0 ? snapshot : {
      ...snapshot, state: { ...snapshot.state, turn: 'failed' }, detail: 'The independent native turn failed.',
    };
  };
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => {
      if (input.outcomeContext.length === 0) {
        return { kind: 'send', steps: [1, 2].map((index) => ({ to: optionTo(input, TARGET.targetId), instruction: `obligation ${index}` })) };
      }
      return finishDecision();
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'unresolved-obligation',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'satisfy both obligations', agentFolder: '.',
  });
  await service.runUntilIdle();

  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.deepEqual(
    (await database.listAssignments(task.taskId)).map(({ state }) => state).sort(),
    ['blocked', 'candidate_ready'],
  );
  const complete = (await database.listOutcomes(task.taskId))
    .find(({ reportedStatus }) => reportedStatus === 'candidate_ready');
  const finished = (await database.listEvents(task.taskId)).find(({ type }) => type === 'goal_finished');
  assert.deepEqual((finished?.payload as { outcomeIds: string[] }).outcomeIds, [complete!.outcomeId]);
  assert.ok((await database.listOutcomes(task.taskId)).some(
    ({ conciseFinding }) => conciseFinding === 'The independent native turn failed.',
  ));
});
