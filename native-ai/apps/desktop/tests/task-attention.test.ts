import assert from 'node:assert/strict';
import test from 'node:test';

import { OWNER_PAUSE_REASON, type CoordinatorDatabase, type RoutingRunRecord } from '@native-ai/coordinator';
import type { AttemptRecord, TaskRecord } from '@native-ai/shared';

import { executeDesktopRead } from '../main/coordinator/reads.ts';
import { taskAttention } from '../main/coordinator/task-attention.ts';
import { taskAuthority } from './canonical-fixtures.ts';

const NOW = '2026-09-21T10:00:00.000Z';

function fixtureTask(): TaskRecord {
  return {
    ...taskAuthority(4),
    taskId: 'task:one', workspaceId: 'workspace:one', goal: 'Need the owner', controlRevision: 1,
    instructionRevision: 1, policyRevision: 1, state: 'active', remainingTurnBudget: 4,
    createdAt: NOW, updatedAt: NOW,
  };
}

test('bootstrap names what each task needs from its owner, kind by kind, without moving its revision', async () => {
  const task = (taskId: string, state: TaskRecord['state'], pauseReason?: string): TaskRecord => ({
    ...fixtureTask(), taskId, state, ...(pauseReason ? { pauseReason } : {}),
  });
  const tasks = [
    task('task:approval', 'active'),
    task('task:question', 'paused', 'the planner asked a question'),
    task('task:unknown', 'paused', 'an outcome is unknown'),
    task('task:both', 'paused', 'the planner asks a question'),
    task('task:budget', 'paused', 'its native turn budget is spent'),
    { ...task('task:owner', 'paused', OWNER_PAUSE_REASON), ownerPaused: true },
    task('task:finished', 'completed'),
    task('task:quiet', 'active'),
  ];
  const confirmation = (taskId: string, approvalId: string, decision = 'pending') => ({ approvalId, taskId, decision });
  const unknownTurn = {
    attemptId: 'attempt:unknown', taskId: 'task:unknown', sessionId: 'session:one',
    state: { delivery: 'unknown', turn: 'unknown', artifact: 'pending' },
  } as unknown as AttemptRecord;
  const run = (taskId: string, kind: 'ask' | 'wait', inputRevision = 1) => ({
    routingRunId: `routing:${taskId}:${kind}:${inputRevision}`, taskId, state: 'completed', inputRevision,
    policyRevision: 1, createdAt: NOW, updatedAt: NOW, payload: kind === 'ask'
      ? { decision: { kind, question: 'Which audience first?' } }
      : { waiting: ['attempt:one'] },
  });
  const read = async (dispatchPending: boolean) => {
    const confirmations: Record<string, unknown[]> = {
      'task:approval': [confirmation('task:approval', 'dispatch-approval:one'),
        confirmation('task:approval', 'dispatch-approval:two', dispatchPending ? 'pending' : 'denied'),
        confirmation('task:approval', 'dispatch-approval:old', 'approved')],
      'task:both': [confirmation('task:both', 'dispatch-approval:both')],
      'task:finished': [confirmation('task:finished', 'dispatch-approval:stale')],
    };
    const database = {
      listTasks: async () => tasks,
      listWorkspaces: async () => [{ workspaceId: 'workspace:one', displayName: 'One' }],
      listSessions: async () => [],
      listDispatchConfirmations: async (taskId: string) => confirmations[taskId] ?? [],
      listAttempts: async (taskId: string) => taskId === 'task:unknown' ? [unknownTurn] : [],
      listRoutingRuns: async (taskId: string) => taskId === 'task:question' || taskId === 'task:both'
        ? [run(taskId, 'ask')]
        : taskId === 'task:quiet' ? [run(taskId, 'ask', 0), run(taskId, 'wait')] : [],
    } as unknown as CoordinatorDatabase;
    return executeDesktopRead(
      { requestId: 'read:bootstrap', read: 'bootstrap', params: {} },
      undefined as never, database, undefined as never, false,
      undefined as never,
    );
  };
  const bootstrap = await read(true);
  assert.deepEqual(Object.fromEntries(bootstrap.tasks.map(({ taskId, attention }) => [taskId, attention])), {
    'task:approval': [{ kind: 'approval', count: 2 }],
    'task:question': [{ kind: 'question', count: 1 }],
    'task:unknown': [{ kind: 'outcome_unknown', count: 1 }],
    'task:both': [{ kind: 'approval', count: 1 }, { kind: 'question', count: 1 }],
    'task:budget': [{ kind: 'paused', count: 1 }],
    'task:owner': [],
    'task:finished': [],
    'task:quiet': [],
  }, 'a pause the owner made, a finished task and an answered question need nothing');
  const settled = await read(false);
  assert.deepEqual(settled.tasks.find(({ taskId }) => taskId === 'task:approval')?.attention,
    [{ kind: 'approval', count: 1 }]);
  assert.equal(settled.revision, bootstrap.revision,
    'attention is no workspace change: a command sent with the earlier revision is not refused for it');
});

test('bootstrap says which tasks are stopping: a stop or cancel asked of a turn its product has not acknowledged',
  async () => {
    const tasks = [
      { ...fixtureTask(), taskId: 'task:stopping', state: 'stopped' as const },
      { ...fixtureTask(), taskId: 'task:stopped', state: 'stopped' as const },
      { ...fixtureTask(), taskId: 'task:cancelling', state: 'active' as const },
      { ...fixtureTask(), taskId: 'task:quiet', state: 'active' as const },
    ];
    const attempt = (taskId: string, status: string) => ({ attemptId: `attempt:${taskId}`, taskId,
      state: { delivery: 'acknowledged', turn: 'running', artifact: 'pending' },
      cancellation: { status } }) as unknown as AttemptRecord;
    const attempts: Record<string, AttemptRecord[]> = {
      'task:stopping': [attempt('task:stopping', 'requested')],
      'task:stopped': [attempt('task:stopped', 'acknowledged')],
      'task:cancelling': [attempt('task:cancelling', 'requested')],
    };
    const database = {
      listTasks: async () => tasks,
      listWorkspaces: async () => [{ workspaceId: 'workspace:one', displayName: 'One' }],
      listSessions: async () => [],
      listDispatchConfirmations: async () => [],
      listAttempts: async (taskId: string) => attempts[taskId] ?? [],
      listRoutingRuns: async () => [],
    } as unknown as CoordinatorDatabase;
    const bootstrap = await executeDesktopRead(
      { requestId: 'read:bootstrap', read: 'bootstrap', params: {} },
      undefined as never, database, undefined as never, false,
      undefined as never,
    );
    assert.deepEqual(Object.fromEntries(bootstrap.tasks.map(({ taskId, stopping }) => [taskId, stopping])), {
      'task:stopping': true, 'task:stopped': false, 'task:cancelling': true, 'task:quiet': false,
    }, 'the same pending cancellation that makes a task read Stopping… on its own screen');
  });

test('a refused question is not an open question: the planner asks only by a decision carried out', () => {
  const ask = { kind: 'ask', question: 'Which audience first?' };
  const run = (routingRunId: string, payload: Record<string, unknown>): RoutingRunRecord => ({
    routingRunId, taskId: 'task:one', state: 'completed', inputRevision: 1, policyRevision: 1,
    createdAt: NOW, updatedAt: NOW, payload,
  });
  const asked = run('routing:asked', { decision: ask });
  const refused = run('routing:refused', { decision: ask, rejected: 'the question repeats an answered one' });
  const attention = (task: TaskRecord, runs: RoutingRunRecord[]) => taskAttention({
    task, confirmations: [], attempts: [], runs,
  });
  const paused: TaskRecord = { ...fixtureTask(), state: 'paused', pauseReason: 'the router decision was refused' };

  assert.deepEqual(attention(paused, [asked]), [{ kind: 'question', count: 1 }]);
  assert.deepEqual(attention(fixtureTask(), [refused]), [], 'a refused question asks nothing');
  assert.deepEqual(attention(paused, [refused]), [{ kind: 'paused', count: 1 }],
    'a task paused by refusals reads as paused, not as asking');
});

test('a turn counts as an unknown outcome when either its delivery or its turn is unknown', () => {
  const attempt = (delivery: string, turn: string) =>
    ({ state: { delivery, turn, artifact: 'pending' } }) as unknown as AttemptRecord;
  const attention = (attempts: AttemptRecord[]) => taskAttention({
    task: fixtureTask(), confirmations: [], attempts, runs: [],
  });
  assert.deepEqual(attention([attempt('acknowledged', 'unknown')]), [{ kind: 'outcome_unknown', count: 1 }]);
  assert.deepEqual(attention([attempt('unknown', 'running')]), [{ kind: 'outcome_unknown', count: 1 }]);
  assert.deepEqual(attention([attempt('acknowledged', 'completed')]), []);
});
