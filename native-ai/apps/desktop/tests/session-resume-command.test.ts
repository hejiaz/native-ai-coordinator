import assert from 'node:assert/strict';
import test from 'node:test';
import type { CoordinatorDatabase, CoordinatorService } from '@native-ai/coordinator';
import { createDefaultPolicy } from '@native-ai/policy';
import type { AccountBindingRecord, NativeSessionRecord } from '@native-ai/shared';
import { executeDesktopRead } from '../main/coordinator/reads.ts';
import { sessionSummary } from '../main/coordinator/task-summary-projections.ts';
import { taskAuthority } from './canonical-fixtures.ts';

const CLAUDE = '/Users/owner/.local/bin/claude';
const binding = {
  method: 'official_client', providerId: 'anthropic', accountId: 'owner@example.com', bindingId: 'account:claude',
  createdAt: '2026-09-19T00:00:00.000Z', executable: { path: CLAUDE, sha256: 'a'.repeat(64) },
} as const;
const NO_WORK = { assignments: [], attempts: [], artifacts: [], binding };

const nativeSessionId = 'a1b2c3d4-0000-4000-8000-000000000001';

function claudeSession(overrides: Partial<NativeSessionRecord> = {}): NativeSessionRecord {
  return {
    sessionId: 'session:claude', controlRevision: 1, purpose: 'worker',
    requested: {
      targetId: 'anthropic/coding_agent/provider_default#provider_default',
      surfaceId: 'anthropic/coding_agent/provider_default',
      key: {
        providerId: 'anthropic', accountBindingId: 'account:claude', nativeModeId: 'coding_agent',
        modelId: 'provider_default', effortId: 'provider_default',
      },
    },
    nativeLocator: nativeSessionId, observedModel: null, observedEffort: null,
    evidence: 'native_reported', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: null, updatedAt: '2026-09-19T00:00:00.000Z',
    ...overrides,
  };
}

test('the Claude Code resume command names the permission mode the session last ran with', () => {
  assert.equal(
    sessionSummary(claudeSession({ permissionMode: 'auto' }), NO_WORK).resumeCommand,
    `${CLAUDE} --resume ${nativeSessionId} --permission-mode auto`,
  );
  assert.equal(
    sessionSummary(claudeSession({ permissionMode: 'acceptEdits' }), NO_WORK).resumeCommand,
    `${CLAUDE} --resume ${nativeSessionId}`,
    'only auto, the one mode a turn runs in, is named',
  );
});

test('the resume command shows no permission mode when none was recorded or it is not one the app runs', () => {
  assert.equal(
    sessionSummary(claudeSession(), NO_WORK).resumeCommand, `${CLAUDE} --resume ${nativeSessionId}`,
  );
  assert.equal(
    sessionSummary(claudeSession({ permissionMode: 'bypassPermissions' }), NO_WORK).resumeCommand,
    `${CLAUDE} --resume ${nativeSessionId}`,
  );
});

test('the resume command names the executable the session\'s account was connected with, and needs one', () => {
  assert.equal(sessionSummary(claudeSession(), NO_WORK).resumeCommand?.split(' ')[0], CLAUDE);
  const { binding: _binding, ...unbound } = NO_WORK;
  assert.equal(sessionSummary(claudeSession(), unbound).resumeCommand, undefined,
    'a session whose account is no longer connected names no executable to run');
});

test('the task and session reads resume each session in the client its own account connected', async () => {
  const accounts = [['account:work', '/opt/work/claude'], ['account:home', CLAUDE]] as const;
  const bindings: AccountBindingRecord[] = accounts.map(([bindingId, path]) =>
    ({ ...binding, bindingId, accountId: `${bindingId}@example.com`, executable: { path, sha256: 'b'.repeat(64) } }));
  const sessions = accounts.map(([bindingId], index) => {
    const base = claudeSession();
    return claudeSession({
      sessionId: `session:${index}`, nativeLocator: nativeSessionId,
      requested: { ...base.requested, key: { ...base.requested.key, accountBindingId: bindingId } },
    });
  });
  const task = {
    ...taskAuthority(4), taskId: 'task:one', workspaceId: 'workspace', goal: 'Resume', instructionRevision: 1,
    policyRevision: 1, state: 'active', remainingTurnBudget: 4, createdAt: binding.createdAt,
    updatedAt: binding.createdAt,
  } as const;
  const service = {
    taskView: async () => ({ closeRefusals: {},
      task, instructions: [], sessions, activeTurns: [], assignments: [], attempts: [], artifacts: [], outcomes: [],
      events: [], sessionInputs: [], routerSessions: [], plannerTurn: null,
    }),
  } as unknown as CoordinatorService;
  const database = {
    currentChangeCursor: () => 1,
    readTargets: async () => [],
    listAccountBindings: async () => bindings,
    readPolicy: async () => ({ revision: 1, policy: createDefaultPolicy() }),
    listDispatchConfirmations: async () => [],
    listRoutingRuns: async () => [],
    readSession: async (sessionId: string) => sessions.find((session) => session.sessionId === sessionId),
    readActiveTurn: async () => null,
    readSessionCloseRefusals: async () => ({}),
    listAssignmentsBySession: async () => [],
    listAttemptsBySession: async () => [],
    listArtifactsBySession: async () => [],
  } as unknown as CoordinatorDatabase;
  const runtime = [service, database, undefined as never, false,
    undefined as never] as const;
  const expected = accounts.map(([, path]) => `${path} --resume ${nativeSessionId}`);

  const taskRead = await executeDesktopRead(
    { requestId: 'read:task', read: 'task', params: { taskId: task.taskId } }, ...runtime);
  assert.deepEqual(taskRead.sessions.map(({ resumeCommand }) => resumeCommand), expected);
  for (const [index, { sessionId }] of sessions.entries()) {
    const sessionRead = await executeDesktopRead(
      { requestId: 'read:session', read: 'session', params: { sessionId } }, ...runtime);
    assert.equal(sessionRead.session.resumeCommand, expected[index]);
  }
});
