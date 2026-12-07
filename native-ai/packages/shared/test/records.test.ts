import assert from 'node:assert/strict';
import test from 'node:test';

import {
  deliversReply, Job, NativeSession, nativeSessionStatus, OUTCOME_STATUSES, parse, ResolvedTarget, returnedAnswer,
  RouterTurnRequest, SubscriptionResource, SubscriptionResourceEvidence, TaskPlanningPreferences, Workspace,
} from '../src/index.ts';

const at = '2026-10-13T00:00:00.000Z';

test('a job correlation id requires its parents', () => {
  const job = {
    version: 1, jobId: 'job', workspaceId: 'workspace', ownerInstanceId: 'owner', executable: '/bin/tool', args: [],
    cwd: '/workspace', state: 'running', timeoutMs: 1, maxOutputBytesPerStream: 0, createdAt: at, updatedAt: at,
    stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
  };
  assert.equal(parse(Job, { ...job, taskId: 't', assignmentId: 'a', attemptId: 'x' }, 'job').attemptId, 'x');
  assert.throws(() => parse(Job, { ...job, assignmentId: 'a' }, 'job'), { message: 'job.assignmentId requires taskId' });
  assert.throws(() => parse(Job, { ...job, taskId: 't', attemptId: 'x' }, 'job'),
    { message: 'job.attemptId requires taskId and assignmentId' });
});

test('a workspace names the accounts that take part in it and keeps no policy revision', () => {
  const workspace = {
    workspaceId: 'w', rootPath: '/tmp/w', additionalRootPaths: [], displayName: 'W', accountParticipation: [{ accountBindingId: 'a', accountGroupId: 'account' }],
  };
  assert.deepEqual(parse(Workspace, workspace, 'workspace'), workspace);
  assert.throws(() => parse(Workspace, { ...workspace, policyRevision: 1 }, 'workspace'),
    { message: 'workspace.policyRevision is not recognized' });
});

test('a router turn\'s request carries no instruction revision; its routing run holds its own', () => {
  const request = {
    version: 1, requestKind: 'router', attemptId: 'turn', taskId: 'task', assignmentId: 'routing:run',
    agentFolder: '.', taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d', objective: 'the brief', inputArtifactIds: [], inputArtifactRevisions: {}, inputHeadings: {},
  };
  assert.deepEqual(parse(RouterTurnRequest, request, 'request'), request);
  assert.throws(() => parse(RouterTurnRequest, { ...request, instructionRevision: 1 }, 'request'),
    { message: 'request.instructionRevision is not recognized' });
});

test('fresh resource evidence is bounded and its window ids are unique', () => {
  const resource = {
    resourceId: 'r', providerId: 'p', accountBindingId: 'a', quotaScopeId: 'a', quotaPoolId: 'c', surfaceIds: ['s'], revision: 1,
    state: 'fresh', ordinaryUsageAllowed: null, planLabel: null, windows: [], source: 'provider_usage_ui',
    confidence: 'reported', interactionImpact: 'out_of_band', observedAt: at, expiresAt: at,
  };
  const { expiresAt: _expiresAt, ...unbounded } = resource;
  assert.equal(parse(SubscriptionResource, { ...unbounded, state: 'stale' }, 'resource').state, 'stale');
  assert.throws(() => parse(SubscriptionResource, unbounded, 'resource'), { message: 'resource.expiresAt is required' });
  const window = { windowId: 'w', usedPercent: 1, resetsAt: null };
  assert.throws(() => parse(SubscriptionResource, { ...resource, windows: [window, window] }, 'resource'),
    { message: 'resource.windows must not repeat a window id' });
  assert.deepEqual(parse(SubscriptionResource, { ...resource, surfaceIds: [] }, 'resource').surfaceIds, [],
    'current catalog coverage may be empty without discarding the quota evidence');
  const { surfaceIds: _coverage, ...evidence } = resource;
  assert.deepEqual(parse(SubscriptionResourceEvidence, evidence, 'evidence'), evidence);
  assert.throws(() => parse(SubscriptionResourceEvidence, resource, 'evidence'),
    { message: 'evidence.surfaceIds is not recognized' }, 'derived catalog coverage is never persisted');
});

const target = {
  targetId: 'surface#high', surfaceId: 'surface',
  key: { providerId: 'p', accountBindingId: 'a', nativeModeId: 'm', modelId: 'x', effortId: 'high' },
};

test('a resolved target id is the catalog id of its surface and effort', () => {
  assert.deepEqual(parse(ResolvedTarget, target, 'target'), target);
  assert.throws(() => parse(ResolvedTarget, { ...target, targetId: 'surface#low' }, 'target'),
    { message: 'target.targetId must be the catalog id of surfaceId and key.effortId' });
});

test('a native session keeps only its own lifecycle, never which turn holds it, and binds one workspace', () => {
  const session = {
    sessionId: 's', controlRevision: 1, purpose: 'worker', requested: target,
    nativeLocator: null, observedModel: null, observedEffort: null, evidence: 'unknown',
    workspaceBindingIds: ['w'], state: 'ready', controllerInstanceId: null,
    updatedAt: at,
  };
  assert.equal(parse(NativeSession, { ...session, state: 'disconnected' }, 'session').state, 'disconnected');
  for (const [change, message] of [
    [{ activeTurnId: null }, 'session.activeTurnId is not recognized'],
    [{ state: 'running' }, 'session.state must be one of'],
    [{ workspaceBindingIds: ['w', 'v'] }, 'session.workspaceBindingIds must bind exactly one workspace'],
    [{ routerTaskId: 'task' }, 'session.routerTaskId is named only by a router session'],
    [{ worktreeId: 'tree' }, 'session.worktreeBaseCommit must be present together with worktreeId'],
    [{ surfaceReleasePending: true }, 'session.surfaceReleasePending is not recognized'],
    [{ dataBindingIds: [] }, 'session.dataBindingIds is not recognized'],
  ] as const) {
    assert.throws(() => parse(NativeSession, { ...session, ...change }, 'session'),
      (error: Error) => error.message.startsWith(message), message);
  }
  const router = parse(NativeSession, { ...session, purpose: 'router', routerTaskId: 'task' }, 'session');
  assert.equal(router.purpose, 'router');
});

test('a session shows its own lifecycle until a turn holds it, then running', () => {
  assert.equal(nativeSessionStatus({ state: 'ready' }, undefined), 'ready');
  assert.equal(nativeSessionStatus({ state: 'closed' }, undefined), 'closed');
  assert.equal(nativeSessionStatus({ state: 'ready' }, { attemptId: 'turn:1' }), 'running');
});

test('planning preferences never prefer a target they exclude', () => {
  const preferences = {
    planner: null,
    maxConcurrentWorkers: 1,
    preferredTargetIds: ['t'],
    excludedTargetIds: [], maxNativeTurns: 1, allowance: { unknownBehavior: 'require_known', reservePercent: 0 },
  };
  assert.equal(parse(TaskPlanningPreferences, preferences, 'p').preferredTargetIds[0], 't');
  assert.throws(() => parse(TaskPlanningPreferences, { ...preferences, excludedTargetIds: ['t'] }, 'p'),
    { message: 'p.excludedTargetIds must not include a preferred target' });
});

// One rule says a step returned its answer, a successful reply: the brief's outcome line, the retry bound's count, a
// finish's latest reply of each session and the desktop's attribution all read it.
test('an outcome returned its answer only when its status is completed or candidate_ready', () => {
  assert.deepEqual(OUTCOME_STATUSES.filter(returnedAnswer), ['completed', 'candidate_ready']);
});

// One rule says a step delivers its reply, a reply the provider marked incomplete included: the planning input's step
// files and a finish's delivered replies read it.
test('an outcome delivers its reply when it returned its answer or is a partial reply', () => {
  assert.deepEqual(OUTCOME_STATUSES.filter(deliversReply), ['completed', 'candidate_ready', 'partial']);
});
