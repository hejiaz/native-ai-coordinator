import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { PENDING_NATIVE_LOCATOR, type AttemptRecord, type NativeSessionRecord } from '@native-ai/shared';
import { validateUtilityResponse } from '../main/ipc/utility-protocol.ts';
import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { sessionSummary } from '../main/coordinator/task-summary-projections.ts';
import { exactIdentityJson } from '../renderer/sessions-view-model.ts';
import type { ReadResults, SessionSummary } from '../shared/contracts.ts';

/** The exact key set, in order, that Copy exact identity writes for a session. */
const TARGET_KEYS = [
  'provider', 'surface', 'account_binding_id', 'profile_id', 'session_id', 'conversation_id',
  'target_id', 'transport', 'app_build', 'controller_instance_id',
];

function session(overrides: Partial<NativeSessionRecord>, surfaceId: string, nativeModeId: string): NativeSessionRecord {
  return {
    sessionId: 'session:1', controlRevision: 3, purpose: 'worker',
    requested: {
      targetId: `${surfaceId}#provider_default`, surfaceId,
      key: {
        providerId: 'openai', accountBindingId: 'account:openai', nativeModeId,
        modelId: 'provider_default', effortId: 'provider_default',
      },
    },
    nativeLocator: null, observedModel: null, observedEffort: null,
    evidence: 'unknown', workspaceBindingIds: [],
    state: 'ready', controllerInstanceId: 'controller:a', updatedAt: '2026-09-24T00:00:00.000Z',
    ...overrides,
  } as NativeSessionRecord;
}

function attempt(sessionId: string, transport: string, updatedAt: string): AttemptRecord {
  return {
    attemptId: `attempt:${updatedAt}`, sessionId, request: { assignmentId: 'assignment:1' }, transport, updatedAt,
  } as AttemptRecord;
}

test('a native-bridge browser session projects its exact identity and its conversation URL, with its profile', () => {
  const surfaceId = 'openai/work/account:openai';
  const summary = sessionSummary(
    session({ nativeLocator: 'https://chatgpt.com/c/abc123' }, surfaceId, 'work'),
    { assignments: [], artifacts: [], attempts: [
      attempt('session:1', `native-messaging:profile:old:${surfaceId}`, '2026-09-24T00:00:00.000Z'),
      attempt('session:1', `native-messaging:profile:7f3:${surfaceId}`, '2026-09-24T00:05:00.000Z'),
      attempt('session:other', 'native-messaging:profile:foreign:other/surface', '2026-09-24T00:09:00.000Z'),
    ] },
  );
  assert.equal(summary.identity.targetId, `${surfaceId}#provider_default`);
  assert.deepEqual(summary.exactIdentity, {
    transport: `native-messaging:profile:7f3:${surfaceId}`,
    profileId: 'profile:7f3',
    conversationId: 'https://chatgpt.com/c/abc123',
    controllerInstanceId: 'controller:a',
  });
  assert.equal(summary.nativeUrl, 'https://chatgpt.com/c/abc123', 'the conversation it shows is the one it opens');
});

test('an official-client session has no browser profile and never reports a pending locator as a conversation', () => {
  const surfaceId = 'openai/coding_agent/official-client:openai:1/provider_default';
  const pending = sessionSummary(
    session({ nativeLocator: PENDING_NATIVE_LOCATOR }, surfaceId, 'coding_agent'),
    { assignments: [], attempts: [attempt('session:1', 'official_client', '2026-09-24T00:00:00.000Z')], artifacts: [] },
  );
  assert.equal(pending.identity.targetId, `${surfaceId}#provider_default`);
  assert.deepEqual(pending.exactIdentity, {
    transport: 'official_client',
    profileId: null,
    conversationId: null,
    controllerInstanceId: 'controller:a',
  });
  const observed = sessionSummary(
    session({ nativeLocator: '019a-cli-session', controllerInstanceId: null }, surfaceId, 'coding_agent'),
    { assignments: [], attempts: [], artifacts: [] },
  );
  assert.deepEqual(observed.exactIdentity, {
    transport: null, profileId: null, conversationId: '019a-cli-session', controllerInstanceId: null,
  });
  assert.equal(observed.nativeUrl, undefined, 'a thread id is no page the owner can open');
});

test('a native-messaging transport for a different surface does not yield a profile', () => {
  const summary = sessionSummary(
    session({}, 'openai/work/account:openai', 'work'), { assignments: [], artifacts: [], attempts: [
      attempt('session:1', 'native-messaging:profile:1:openai/chat/account:openai', '2026-09-24T00:00:00.000Z'),
    ] },
  );
  assert.equal(summary.exactIdentity?.profileId, null);
});

test('Copy exact identity writes each identity key exactly and in order, null where unknown', () => {
  const summary = {
    sessionId: 'session:1',
    identity: { targetId: 'openai/work/account:openai#provider_default', providerId: 'openai',
      accountBindingId: 'account:openai', nativeModeId: 'work' },
    exactIdentity: {
      transport: 'native-messaging:profile:7f3:openai/work/account:openai',
      profileId: 'profile:7f3', conversationId: 'c/abc123', controllerInstanceId: 'controller:a',
    },
  } as SessionSummary;
  const copied = JSON.parse(exactIdentityJson(summary)!) as Record<string, unknown>;
  assert.deepEqual(Object.keys(copied), TARGET_KEYS);
  assert.deepEqual(copied, {
    provider: 'openai',
    surface: 'work',
    account_binding_id: 'account:openai',
    profile_id: 'profile:7f3',
    session_id: 'session:1',
    conversation_id: 'c/abc123',
    target_id: 'openai/work/account:openai#provider_default',
    transport: 'native-messaging:profile:7f3:openai/work/account:openai',
    app_build: null,
    controller_instance_id: 'controller:a',
  });
  assert.equal(exactIdentityJson({ ...summary, exactIdentity: undefined }), undefined,
    'a summary without projected identity offers nothing to copy');
});

test('Copy exact identity reports the native client build the session observed as app_build', () => {
  const summary = {
    sessionId: 'session:1',
    identity: { targetId: 'anthropic/coding_agent/account:anthropic#provider_default', providerId: 'anthropic',
      accountBindingId: 'account:anthropic', nativeModeId: 'coding_agent' },
    nativeVersion: '2.1.0 (Claude Code)',
    exactIdentity: {
      transport: 'official_client', profileId: null, conversationId: '019a-cli-session',
      controllerInstanceId: 'controller:a',
    },
  } as SessionSummary;
  assert.equal(JSON.parse(exactIdentityJson(summary)!).app_build, '2.1.0 (Claude Code)');
});

test('the task read carries exact identity through the utility boundary and clears the controller after close', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-exact-identity-data-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-exact-identity-workspace-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, { fakeProviderEnabled: true });
  t.after(() => runtime.close());
  t.after(() => Promise.all([userDataDir, workspaceRoot].map((path) => rm(path, { recursive: true, force: true }))));
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:identity', absolutePath: workspaceRoot,
    displayName: 'Identity', expectedRevision: 0,
  });
  const bootstrap = await runtime.facade.read({ requestId: 'request:bootstrap', read: 'bootstrap', params: {} });
  const { taskId } = await runtime.facade.command({
    requestId: 'request:create', command: 'create_task', expectedRevision: bootstrap.revision,
    payload: { workspaceId: 'workspace:identity', goal: 'Produce a fake offline result', agentFolder: '.' },
  }) as { taskId: string };
  await runtime.internal({ kind: 'run_until_idle' });
  const read = async (requestId: string) => {
    const value = await runtime.facade.read({ requestId, read: 'task', params: { taskId } }) as ReadResults['task'];
    validateUtilityResponse({ id: 1, ok: true, value }, { kind: 'read', operation: 'task' });
    return value;
  };
  const before = (await read('request:task:before')).sessions[0]!;
  assert.equal(before.exactIdentity?.transport, 'fake-development-transport');
  assert.equal(before.exactIdentity?.profileId, null);
  assert.ok(before.identity.targetId);
  assert.ok(before.exactIdentity?.controllerInstanceId, 'an open session names its current controller instance');

  const closed = await runtime.facade.command({
    requestId: 'request:close', command: 'close_session', expectedRevision: before.revision,
    payload: { sessionId: before.sessionId },
  });
  assert.ok('acceptedRevision' in closed);
  const after = (await read('request:task:after')).sessions.find(({ sessionId }) => sessionId === before.sessionId)!;
  assert.equal(after.status, 'closed');
  assert.equal(after.exactIdentity?.controllerInstanceId, null);
  assert.equal(JSON.parse(exactIdentityJson(after)!).controller_instance_id, null);
});
