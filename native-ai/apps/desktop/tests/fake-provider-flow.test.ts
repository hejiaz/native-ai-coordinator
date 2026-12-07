import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { CoordinatorDatabase } from '@native-ai/coordinator';

import { coordinatorDiagnosticContext } from '../main/coordinator/diagnostic-context.ts';
import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { FakeDevelopmentAdapter } from '../main/development/fake-provider.ts';
import { FAKE_DEVELOPMENT_KEY } from '../main/development/fake-provider-gate.ts';
import type { CommandResults, ReadResults } from '../shared/contracts.ts';
import { TEST_ROOTS } from './canonical-fixtures.ts';

test('explicit development fake mode completes onboarding through a real durable coordinator task', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-fake-data-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-fake-workspace-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, { fakeProviderEnabled: true });
  const collect = FakeDevelopmentAdapter.prototype.collect;
  const collected: Parameters<typeof collect>[1]['request'][] = [];
  t.mock.method(FakeDevelopmentAdapter.prototype, 'collect', async function (
    this: FakeDevelopmentAdapter, ...args: Parameters<typeof collect>
  ) {
    collected.push(args[1].request);
    return collect.apply(this, args);
  });
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  const registered = await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:fake', absolutePath: workspaceRoot,
    displayName: 'Fake workspace', expectedRevision: 0,
  });
  assert.ok('acceptedRevision' in registered);
  const bootstrap = await runtime.facade.read({ requestId: 'request:bootstrap', read: 'bootstrap', params: {} }) as {
    revision: number; developmentMode?: string;
  };
  assert.equal(bootstrap.developmentMode, 'FAKE PROVIDER — DEVELOPMENT ONLY');
  const connections = await runtime.facade.read({
    requestId: 'request:connections', read: 'connection_status', params: {},
  }) as { connections: unknown[]; targets: Array<{ surfaceId: string; policyStatus: string }> };
  assert.deepEqual(connections.connections, [], 'the fake provider connects no account');
  assert.deepEqual(connections.targets.map(({ surfaceId }) => surfaceId),
    ['fake-development-account/fake-development/work/fake-model']);
  // The fake target is permitted by the fake development policy, so targetExplanation must report it enabled.
  assert.deepEqual(connections.targets.map(({ policyStatus }) => policyStatus), ['enabled']);
  // Whether a target can be used is its availability and the policy; it carries no second list of exclusion reasons.
  assert.deepEqual(connections.targets.filter((target) => 'exclusionReasons' in target), []);

  const created = await runtime.facade.command({
    requestId: 'request:create', command: 'create_task', expectedRevision: bootstrap.revision,
    payload: { workspaceId: 'workspace:fake', goal: 'Create a fake offline result', agentFolder: '.' },
  }) as { taskId: string };
  const drained = await runtime.internal({ kind: 'run_until_idle' });
  assert.equal('pending' in drained && drained.pending, 0);

  const task = await runtime.facade.read({
    requestId: 'request:task', read: 'task', params: { taskId: created.taskId },
  }) as ReadResults['task'];
  const workers = collected.filter(({ requestKind }) => requestKind === 'worker');
  const planners = collected.filter(({ requestKind }) => requestKind === 'router');
  assert.equal(workers.length, 1, 'the scripted planner dispatches its fake worker only once');
  assert.equal(planners.length, 2, 'the scripted planner ends after receiving its fake worker report');
  const report = task.sessions[0]?.assignments[0]?.artifacts[0];
  assert.ok(report, 'the one native reply was collected as an ordinary file');
  const [profiles, ...reports] = planners[0]!.inputArtifactIds;
  assert.deepEqual(reports, [], 'the script starts without a report');
  assert.match(profiles ?? '', /^artifact:user:/, 'its one file is the model profiles the coordinator wrote');
  // A planner that reads the folder itself has each turn pin the files it reads there, the profiles among them.
  assert.deepEqual(planners[1]!.inputArtifactIds, [report.artifactId, profiles],
    'its continuation receives that exact report, beside the unchanged profiles');
  assert.equal(task.status, 'completed');
  const instruction = task.conversation.find((item) => item.kind === 'user_instruction');
  const outcome = task.conversation.find((item) => item.kind === 'native_outcome');
  assert.equal(instruction?.kind === 'user_instruction' && instruction.delivery, 'used_for_routing');
  assert.equal(instruction?.kind === 'user_instruction' && instruction.sessionIds.length, 1);
  assert.match(outcome?.kind === 'native_outcome' ? outcome.conciseFinding : '', /Native reply excerpt: FAKE PROVIDER — DEVELOPMENT ONLY/);
  assert.equal(outcome?.kind === 'native_outcome' && outcome.attribution, 'native_answer');
  assert.match(task.sessions[0]?.assignments[0]?.artifacts[0]?.relativePath ?? '',
    /^\.native-ai\/tasks\/\d{4}-\d\d-\d\d-[0-9a-f]{8}\/step-1-[0-9a-f]{8}\.md$/);
  assert.deepEqual(task.efficiency.uploadBytesAvoided, { value: null, confidence: 'unknown' });
  // The team view is the same records seen as seats: the worker that produced the file holds it.
  const worker = task.team.members.find(({ role }) => role === 'worker');
  assert.equal(worker?.activity, 'done', 'the worker finished its one step');
  assert.equal(worker?.assignments.completed, 1);
  assert.ok(task.team.outputs.some(({ producerSessionId, label }) =>
    producerSessionId === worker?.sessionId && label.startsWith('.native-ai/tasks/')));
  assert.ok(task.team.timeline.some(({ kind }) => kind === 'finished'));
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  const diagnostics = await runtime.internal({ kind: 'diagnostics_snapshot' });
  assert.equal('entries' in diagnostics, true);
  if ('entries' in diagnostics) {
    const resultDiagnostic = diagnostics.entries.find(({ event }) => event === 'coordinator_result_ready');
    assert.deepEqual(resultDiagnostic?.fields && {
      taskId: resultDiagnostic.fields.taskId,
      targetId: resultDiagnostic.fields.targetId,
      deliveryEvidence: resultDiagnostic.fields.deliveryEvidence,
      instructionRevision: resultDiagnostic.fields.instructionRevision,
      policyRevision: resultDiagnostic.fields.policyRevision,
      failureStage: resultDiagnostic.fields.failureStage,
    }, {
      taskId: created.taskId,
      targetId: 'fake-development-account/fake-development/work/fake-model#provider_default',
      deliveryEvidence: 'acknowledged',
      instructionRevision: 1,
      policyRevision: 1,
      failureStage: 'result_ready',
    });
  }
  const files = await runtime.facade.read({
    requestId: 'request:files', read: 'files', params: { workspaceId: 'workspace:fake' },
  }) as { artifacts: Array<{ readiness: string; relativePath: string }> };
  assert.equal(files.artifacts[0]?.readiness, 'ready');
  assert.match(files.artifacts[0]?.relativePath ?? '', /^\.native-ai\/tasks\//);
  const usage = await runtime.facade.read({
    requestId: 'request:usage', read: 'usage', params: { taskId: created.taskId },
  }) as { taskId: string; items: Array<{ value: number | null; confidence: string; scope: string }> };
  assert.equal(usage.taskId, created.taskId);
  assert.deepEqual(usage.items.map(({ scope }) => scope).sort(), ['attempt', 'router_attempt', 'router_attempt']);
  assert.ok(usage.items.every(({ value, confidence }) => value === null && confidence === 'unknown'));
  const session = await runtime.facade.read({
    requestId: 'request:session', read: 'session', params: { sessionId: task.sessions[0]!.sessionId },
  });
  const reopened = await runtime.facade.command({
    requestId: 'request:reopen', command: 'open_session',
    expectedRevision: (session as { revision: number }).revision,
    payload: { sessionId: task.sessions[0]!.sessionId },
  }) as { acceptedRevision: number };
  assert.ok('acceptedRevision' in reopened);
  await assert.rejects(() => runtime.facade.command({
    requestId: 'request:stale-reopen', command: 'open_session',
    expectedRevision: (session as { revision: number }).revision,
    payload: { sessionId: task.sessions[0]!.sessionId },
  }), /session revision conflict/);
  await assert.rejects(() => runtime.facade.command({
    requestId: 'request:stale-cancel', command: 'cancel_session',
    expectedRevision: (session as { revision: number }).revision,
    payload: { sessionId: task.sessions[0]!.sessionId, turnId: 'attempt:none' },
  }), /session revision conflict/);
});

test('fake provider remains absent when the runtime is not explicitly enabled', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-production-data-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => rm(userDataDir, { recursive: true, force: true }));

  const bootstrap = await runtime.facade.read({ requestId: 'request:bootstrap', read: 'bootstrap', params: {} }) as {
    developmentMode?: string;
  };
  const connections = await runtime.facade.read({
    requestId: 'request:connections', read: 'connection_status', params: {},
  }) as { connections: unknown[]; targets: unknown[] };
  assert.equal(bootstrap.developmentMode, undefined);
  assert.deepEqual([connections.connections, connections.targets], [[], []]);
});

test('the task read carries its planner, shown in the panel and as the one planner seat', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-planner-data-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-planner-workspace-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, { fakeProviderEnabled: true });
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:fake', absolutePath: workspaceRoot,
    displayName: 'Fake workspace', expectedRevision: 0,
  });
  const readTask = (requestId: string, taskId: string) =>
    runtime.facade.read({ requestId, read: 'task', params: { taskId } }) as Promise<ReadResults['task']>;
  // The task as read while its first router turn is collected, then once it is finished.
  const reads: ReadResults['task'][] = [];
  const collect = FakeDevelopmentAdapter.prototype.collect;
  t.mock.method(FakeDevelopmentAdapter.prototype, 'collect', async function (
    this: FakeDevelopmentAdapter, ...args: Parameters<typeof collect>
  ) {
    const { request } = args[1];
    if (request.requestKind === 'router' && reads.length === 0) {
      reads.push(await readTask('request:task-planning', request.taskId));
    }
    return collect.apply(this, args);
  });
  const bootstrap = await runtime.facade.read({
    requestId: 'request:bootstrap', read: 'bootstrap', params: {},
  }) as ReadResults['bootstrap'];
  const created = await runtime.facade.command({
    requestId: 'request:create', command: 'create_task', expectedRevision: bootstrap.revision,
    payload: { workspaceId: 'workspace:fake', goal: 'Create a fake offline result', agentFolder: '.' },
  }) as { taskId: string };
  await runtime.internal({ kind: 'run_until_idle' });
  reads.push(await readTask('request:task-finished', created.taskId));
  assert.deepEqual(reads.map(({ status }) => status), ['active', 'completed']);

  const { sessions } = await runtime.facade.read({
    requestId: 'request:bootstrap-after', read: 'bootstrap', params: {},
  }) as ReadResults['bootstrap'];
  const routerChats = sessions.filter(({ sessionId }) =>
    !reads[1]!.sessions.some((summary) => summary.sessionId === sessionId));
  assert.equal(routerChats.length, 1, 'the task planned in one router chat');
  const plannerId = routerChats[0]!.sessionId;
  for (const [{ planning: { planner }, team }, activity] of [[reads[0]!, 'planning'], [reads[1]!, 'idle']] as const) {
    const identity = planner?.identity;
    assert.deepEqual(planner && identity && {
      sessionId: planner.sessionId, providerId: identity.providerId, accountBindingId: identity.accountBindingId,
      nativeModeId: identity.nativeModeId, modelId: identity.modelId, effortId: identity.effortId,
    }, { sessionId: plannerId, ...FAKE_DEVELOPMENT_KEY });
    assert.deepEqual(team.members.filter(({ role }) => role === 'planner')
      .map(({ sessionId, activity }) => [sessionId, activity]), [[plannerId, activity]]);
  }
});

test('renderer API previews and explicitly executes one revision-pinned cross-workspace transfer', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-transfer-data-'));
  const sourceRoot = await mkdtemp(join(tmpdir(), 'native-ai-transfer-source-'));
  const destinationRoot = await mkdtemp(join(tmpdir(), 'native-ai-transfer-destination-'));
  let now = 1_000;
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, {
    fakeProviderEnabled: true,
    tokenClock: () => now,
  });
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }),
    rm(sourceRoot, { recursive: true, force: true }),
    rm(destinationRoot, { recursive: true, force: true }),
  ]));
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:source', absolutePath: sourceRoot,
    displayName: 'Source', expectedRevision: 0,
  });
  let bootstrap = await runtime.facade.read({
    requestId: 'request:bootstrap:source', read: 'bootstrap', params: {},
  }) as ReadResults['bootstrap'];
  const sourceTask = await runtime.facade.command({
    requestId: 'request:create:source', command: 'create_task', expectedRevision: bootstrap.revision,
    payload: { workspaceId: 'workspace:source', goal: 'Create transferable source', agentFolder: '.' },
  }) as CommandResults['create_task'];
  const sourceFiles = await runtime.facade.read({
    requestId: 'request:source-files', read: 'files', params: { workspaceId: 'workspace:source' },
  }) as ReadResults['files'];
  const sourceArtifact = sourceFiles.artifacts[0];
  assert.ok(sourceArtifact?.revisionHash);
  bootstrap = await runtime.facade.read({
    requestId: 'request:bootstrap:destination', read: 'bootstrap', params: {},
  }) as ReadResults['bootstrap'];
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:destination', absolutePath: destinationRoot,
    displayName: 'Destination', expectedRevision: bootstrap.revision,
  });
  bootstrap = await runtime.facade.read({
    requestId: 'request:bootstrap:destination-task', read: 'bootstrap', params: {},
  }) as ReadResults['bootstrap'];
  const destinationTask = await runtime.facade.command({
    requestId: 'request:create:destination', command: 'create_task', expectedRevision: bootstrap.revision,
    payload: { workspaceId: 'workspace:destination', goal: 'Receive reviewed source', agentFolder: '.' },
  }) as CommandResults['create_task'];
  const preview = await runtime.facade.read({
    requestId: 'request:transfer-preview', read: 'workspace_transfer_preview', params: {
      sourceArtifactId: sourceArtifact.artifactId,
      destinationTaskId: destinationTask.taskId,
      destinationRelativePath: 'working/transfers/reviewed.md',
    },
  }) as ReadResults['workspace_transfer_preview'];
  assert.equal(preview.sourceWorkspaceId, 'workspace:source');
  assert.equal(preview.destinationWorkspaceId, 'workspace:destination');
  assert.equal(preview.sourceRevisionHash, sourceArtifact.revisionHash);

  const transferred = await runtime.facade.command({
    requestId: 'request:transfer-execute', command: 'execute_workspace_transfer',
    expectedRevision: preview.revision, payload: { previewToken: preview.previewToken },
  }) as CommandResults['execute_workspace_transfer'];
  assert.match(transferred.artifactId, /^artifact:transfer:/);
  assert.equal(
    await readFile(join(destinationRoot, 'working/transfers/reviewed.md'), 'utf8'),
    await readFile(join(sourceRoot, sourceArtifact.relativePath), 'utf8'),
  );
  const destinationFiles = await runtime.facade.read({
    requestId: 'request:destination-files', read: 'files', params: { workspaceId: 'workspace:destination' },
  }) as ReadResults['files'];
  assert.ok(destinationFiles.artifacts.some(({ artifactId }) => artifactId === transferred.artifactId));
  await assert.rejects(() => runtime.facade.command({
    requestId: 'request:transfer-reuse', command: 'execute_workspace_transfer',
    expectedRevision: preview.revision, payload: { previewToken: preview.previewToken },
  }), /workspace transfer preview is missing or stale/);

  const expiring = await runtime.facade.read({
    requestId: 'request:transfer-expiring', read: 'workspace_transfer_preview', params: {
      sourceArtifactId: sourceArtifact.artifactId,
      destinationTaskId: destinationTask.taskId,
      destinationRelativePath: 'working/transfers/expired.md',
    },
  }) as ReadResults['workspace_transfer_preview'];
  now += 10 * 60 * 1_000;
  await assert.rejects(() => runtime.facade.command({
    requestId: 'request:transfer-expired', command: 'execute_workspace_transfer',
    expectedRevision: expiring.revision, payload: { previewToken: expiring.previewToken },
  }), /workspace transfer preview is missing or stale/);
  assert.ok(sourceTask.taskId);
});

test('coordinatorDiagnosticContext reports the newest attempt for a multi-attempt task', async () => {
  const oldAttempt = {
    attemptId: 'attempt-OLD', sessionId: 'session-OLD', updatedAt: '2020-01-01T00:00:00.000Z',
    transport: 'transport-OLD', state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' },
  };
  const newAttempt = {
    attemptId: 'attempt-NEW', sessionId: 'session-NEW', updatedAt: '2026-01-01T00:00:00.000Z',
    transport: 'transport-NEW', state: { delivery: 'acknowledged', turn: 'completed', artifact: 'ready' },
  };
  // Each attempt's target is the one its session requested.
  const sessions: Record<string, unknown> = {
    'session-OLD': { requested: { targetId: 'target-OLD', key: { providerId: 'old', accountBindingId: 'old' } } },
    'session-NEW': { requested: { targetId: 'target-NEW', key: { providerId: 'new', accountBindingId: 'new' } } },
  };
  // A fresh attempt row is inserted per dispatch under the same taskId, so retries yield multiple attempts;
  // the diagnostic must surface the LATEST attempt's target/delivery/turn state, not a stale earlier one.
  const database = {
    async readTask() {
      return { taskId: 'task:diag', instructionRevision: 3, policyRevision: 2 };
    },
    async listAttempts() { return [oldAttempt, newAttempt]; },
    async readSession(sessionId: string) { return sessions[sessionId] ?? null; },
  } as unknown as CoordinatorDatabase;

  const context = await coordinatorDiagnosticContext(database, { type: 'task_changed', taskId: 'task:diag' },
    TEST_ROOTS);
  assert.equal(context.attemptId, 'attempt-NEW');
  assert.equal(context.targetId, 'target-NEW');
  assert.equal(context.transport, 'transport-NEW');
  assert.equal(context.deliveryEvidence, 'acknowledged');
  assert.equal(context.nativeTurnState, 'completed');
  assert.equal(context.artifactState, 'ready');
});

// A turn that made nothing ends unsent while the successor that takes its request is prepared in the same write, so
// both carry that write's time; the attempts come oldest prepared first.
test('coordinatorDiagnosticContext reports, of two attempts written at once, the one prepared later', async () => {
  const at = '2026-01-01T00:00:00.000Z';
  const unsent = {
    attemptId: 'attempt-UNSENT', sessionId: 'session-ONE', preparedAt: '2025-12-31T23:59:00.000Z', updatedAt: at,
    transport: 'fake', state: { delivery: 'failed', turn: 'failed', artifact: 'unavailable' },
  };
  const successor = {
    attemptId: 'attempt-SUCCESSOR', sessionId: 'session-ONE', preparedAt: at, updatedAt: at,
    transport: 'fake', state: { delivery: 'prepared', turn: 'not_started', artifact: 'pending' },
  };
  const database = {
    async readTask() { return { taskId: 'task:diag', instructionRevision: 1, policyRevision: 1 }; },
    async listAttempts() { return [unsent, successor]; },
    async readSession() { return null; },
  } as unknown as CoordinatorDatabase;
  const context = await coordinatorDiagnosticContext(database, { type: 'task_changed', taskId: 'task:diag' },
    TEST_ROOTS);
  assert.equal(context.attemptId, 'attempt-SUCCESSOR');
  assert.equal(context.deliveryEvidence, 'prepared');
});
