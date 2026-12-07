import assert from 'node:assert/strict';
import test from 'node:test';
import type { CoordinatorDatabase, CoordinatorService } from '@native-ai/coordinator';
import { createDefaultPolicy } from '@native-ai/policy';
import type { NativeSessionRecord } from '@native-ai/shared';
import { executeDesktopRead } from '../main/coordinator/reads.ts';
import { taskAuthority } from './canonical-fixtures.ts';

// The task and session reads carry the store's own answer to whether each session could be closed now, so the panel
// offers Detach only where the close would take: one with work queued for it is refused, with no turn running.
const at = '2026-09-19T00:00:00.000Z';
const session = (sessionId: string): NativeSessionRecord => ({
  sessionId, controlRevision: 1, purpose: 'worker',
  requested: {
    targetId: 'openai/chat/provider_default#provider_default', surfaceId: 'openai/chat/provider_default',
    key: { providerId: 'openai', accountBindingId: 'account', nativeModeId: 'chat', modelId: 'provider_default',
      effortId: 'provider_default' },
  },
  nativeLocator: 'conversation', observedModel: null, observedEffort: null, evidence: 'control_observed',
  workspaceBindingIds: ['workspace'], state: 'ready', controllerInstanceId: null, updatedAt: at,
});

test('the task and session reads carry the store\'s refusal to close each session, and none where it would close',
  async () => {
    const sessions = [session('session:queued'), session('session:idle')];
    const refusals: Record<string, string> = { 'session:queued': 'session has queued work q and cannot be closed' };
    const task = {
      ...taskAuthority(4), taskId: 'task:one', workspaceId: 'workspace', goal: 'Detach', instructionRevision: 1,
      policyRevision: 1, state: 'active', remainingTurnBudget: 4, createdAt: at, updatedAt: at,
    } as const;
    const service = {
      taskView: async () => ({
        task, instructions: [], sessions, activeTurns: [], assignments: [], attempts: [], artifacts: [],
        outcomes: [], events: [], sessionInputs: [], routerSessions: [], plannerTurn: null, closeRefusals: refusals,
      }),
    } as unknown as CoordinatorService;
    const database = {
      currentChangeCursor: () => 1,
      readTargets: async () => [],
      listAccountBindings: async () => [],
      readPolicy: async () => ({ revision: 1, policy: createDefaultPolicy() }),
      listDispatchConfirmations: async () => [],
      listRoutingRuns: async () => [],
      readSession: async (sessionId: string) => sessions.find((entry) => entry.sessionId === sessionId),
      readActiveTurn: async () => null,
      readSessionCloseRefusals: async (ids: string[]) =>
        Object.fromEntries(ids.flatMap((id) => refusals[id] ? [[id, refusals[id]]] : [])),
      listAssignmentsBySession: async () => [],
      listAttemptsBySession: async () => [],
      listArtifactsBySession: async () => [],
    } as unknown as CoordinatorDatabase;
    const runtime = [service, database, undefined as never, false, undefined as never] as const;

    const taskRead = await executeDesktopRead(
      { requestId: 'read:task', read: 'task', params: { taskId: task.taskId } }, ...runtime);
    assert.deepEqual(taskRead.sessions.map(({ detachRefusal }) => detachRefusal ?? null),
      [refusals['session:queued'], null]);
    for (const { sessionId } of sessions) {
      const sessionRead = await executeDesktopRead(
        { requestId: 'read:session', read: 'session', params: { sessionId } }, ...runtime);
      assert.equal(sessionRead.session.detachRefusal ?? null, refusals[sessionId] ?? null, sessionId);
    }
  });
