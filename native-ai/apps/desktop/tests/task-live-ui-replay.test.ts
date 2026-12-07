import assert from 'node:assert/strict';
import test from 'node:test';
import type { CoordinatorDatabase, CoordinatorService, RouterTurnRecord, RoutingRunRecord } from '@native-ai/coordinator';
import { createDefaultPolicy } from '@native-ai/policy';
import type { AttemptRecord, EventRecord, InstructionRecord, TaskRecord } from '@native-ai/shared';
import { taskConversationTimeline } from '../main/coordinator/conversation-projection.ts';
import { taskAttention } from '../main/coordinator/task-attention.ts';
import { taskProgressProjection } from '../main/coordinator/task-progress-projection.ts';
import { executeDesktopRead } from '../main/coordinator/reads.ts';
import { taskAuthority } from './canonical-fixtures.ts';

// Canonical record scenarios for two task reads: a goal reads as used for routing only when a planner turn for its
// instruction revision received it, and a pause names its current reason in plain words while the failure keeps its
// technical detail. That detail carries no account or path data.
const AT = '2026-10-28T00:16:14.000Z';
const instruction: InstructionRecord = { instructionId: 'instruction:goal', taskId: 'task:live', revision: 1,
  text: 'Complete the requested work.', createdAt: AT };
const task: TaskRecord = { ...taskAuthority(10), taskId: instruction.taskId, workspaceId: 'workspace:live',
  goal: instruction.text, instructionRevision: 1, policyRevision: 1, state: 'active', remainingTurnBudget: 8,
  createdAt: AT, updatedAt: AT };
const worker = { attemptId: 'attempt:worker', taskId: task.taskId, sessionId: 'session:worker',
  request: { assignmentId: 'assignment:worker', instructionRevision: 1 },
  state: { delivery: 'unknown', turn: 'unknown', artifact: 'not_expected' },
  preparedAt: AT, updatedAt: AT } as AttemptRecord;
const planner = {
  turn: { attemptId: 'attempt:planner', routingRunId: 'run:planner', taskId: task.taskId,
    sessionId: 'session:planner', request: { requestKind: 'router' },
    state: { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' }, reply: 'A plan.' } as RouterTurnRecord,
  run: { routingRunId: 'run:planner', taskId: task.taskId, inputRevision: 1, policyRevision: 1,
    state: 'completed', payload: {}, createdAt: AT, updatedAt: AT } as RoutingRunRecord,
};
const producers = { sessionIdentities: new Map(), routerSessionByRun: new Map() };
const progressInput = { task, sessions: [], members: [], assignments: [], attempts: [worker], outcomes: [],
  artifacts: [] };
/** The task's progress with the attention its records give it, as the task read reads both. */
const progress = (input: Omit<Parameters<typeof taskProgressProjection>[0], 'attention'>) => taskProgressProjection({
  ...input, attention: taskAttention({ task: input.task, confirmations: [], attempts: input.attempts, runs: [] }),
});

test('a goal receipt comes from its planner turn, while an uncertain worker still holds the task', () => {
  const [goal] = taskConversationTimeline([instruction], [worker], [], [], [], { ...producers, planner });
  assert.equal(goal?.kind === 'user_instruction' && goal.delivery, 'used_for_routing');
  assert.equal(progress(progressInput).summary.headline,
    '1 delivery is uncertain and will not be retried automatically.');
  assert.equal(worker.state.delivery, 'unknown', 'the worker delivery evidence is untouched');
});

test('a planner without a receipt, or one serving another instruction revision, does not claim the goal was used', () => {
  for (const notReceived of [
    { ...planner, turn: { ...planner.turn, state: { ...planner.turn.state, delivery: 'unknown' as const,
      turn: 'unknown' as const } } },
    { ...planner, run: { ...planner.run, inputRevision: 2 } },
  ]) {
    const [goal] = taskConversationTimeline([instruction], [worker], [], [], [],
      { ...producers, planner: notReceived });
    assert.equal(goal?.kind === 'user_instruction' && goal.delivery, 'delivery_unknown');
  }
});

test('the task read carries the canonical planner turn and routing revision into goal delivery', async () => {
  const service = { taskView: async () => ({ closeRefusals: {},
    task, instructions: [instruction], sessions: [], routerSessions: [], plannerTurn: planner.turn,
    activeTurns: [], assignments: [], attempts: [], artifacts: [], outcomes: [], events: [], sessionInputs: [],
  }) } as unknown as CoordinatorService;
  const database = {
    currentChangeCursor: () => 1, readTargets: async () => [], listAccountBindings: async () => [],
    readPolicy: async () => ({ revision: 1, policy: createDefaultPolicy() }),
    listDispatchConfirmations: async () => [], listRoutingRuns: async () => [],
    readRoutingRun: async (runId: string) => {
      assert.equal(runId, planner.turn.routingRunId);
      return planner.run;
    },
  } as unknown as CoordinatorDatabase;
  const result = await executeDesktopRead({ requestId: 'read:goal', read: 'task', params: { taskId: task.taskId } },
    service, database, undefined as never, false, undefined as never);
  const goal = result.conversation[0];
  assert.equal(goal?.kind === 'user_instruction' && goal.delivery, 'used_for_routing');
});

const failure = 'native mode selection could not be verified (menu step: nativeMode option must resolve to one '
  + 'element (page shows 0) (menu expanded: false, page hidden, document complete, page age 8 s))';
const pause: EventRecord = { eventId: 'event:pause', taskId: task.taskId, source: 'coordinator',
  correlationId: 'pause:live', type: 'operation_failed', receivedAt: AT,
  payload: { detail: failure, operation: 'open_session', retryCount: 1 } };

test('a failed open\'s pause uses the current pause event category in plain words and retains its technical detail', () => {
  const paused = { ...task, state: 'paused' as const, pauseReason: failure };
  const later = { ...pause, eventId: 'event:other', receivedAt: '2026-10-28T00:17:00.000Z',
    payload: { detail: 'another operation failed', operation: 'collect' } };
  const events = [pause, later];
  const read = progress({ ...progressInput, task: paused, attempts: [], events });
  assert.equal(read.summary.headline, 'Task is paused: the selected product could not open a chat.');
  assert.equal((events[0]!.payload as { detail: string }).detail, failure);
  const ownerPause = { ...paused, ownerPaused: true as const, pauseReason: 'you paused it' };
  assert.equal(progress({ ...progressInput, task: ownerPause, attempts: [], events }).summary.headline,
    'Task is paused: you paused it', 'an earlier failure does not replace the current pause');
});
