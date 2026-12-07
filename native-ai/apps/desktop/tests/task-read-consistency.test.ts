import assert from 'node:assert/strict';
import test from 'node:test';

import type { CoordinatorDatabase, CoordinatorService, NativeTurnRecord } from '@native-ai/coordinator';
import { createDefaultPolicy } from '@native-ai/policy';
import type { AssignmentRecord, AttemptRecord, NativeSessionRecord, TaskRecord } from '@native-ai/shared';

import { executeDesktopRead } from '../main/coordinator/reads.ts';
import { taskAuthority } from './canonical-fixtures.ts';

const NOW = '2026-09-21T10:00:00.000Z';

test('a task read reads the task once, however the change cursor moves meanwhile', async () => {
  const task = fixtureTask();
  let viewReads = 0;
  let cursor = 0;
  const service = {
    taskView: async () => {
      viewReads += 1;
      return {
        closeRefusals: {}, task, instructions: [], sessions: [], activeTurns: [], assignments: [], attempts: [], artifacts: [],
        outcomes: [], events: [], sessionInputs: [], routerSessions: [], plannerTurn: null,
      };
    },
  } as unknown as CoordinatorService;
  const database = {
    currentChangeCursor: () => cursor++,
    readTargets: async () => [],
    listAccountBindings: async () => [],
    readPolicy: async () => ({ revision: 1, policy: createDefaultPolicy() }),
    listDispatchConfirmations: async () => [],
    listRoutingRuns: async () => [],
  } as unknown as CoordinatorDatabase;

  const result = await executeDesktopRead(
    { requestId: 'read:moving', read: 'task', params: { taskId: task.taskId } },
    service, database, undefined as never, false, undefined as never,
  );

  assert.equal(result.taskId, task.taskId);
  assert.equal(viewReads, 1);
});

test('task read shows each session as the turn holding it now has it', async () => {
  const task = fixtureTask();
  const session: NativeSessionRecord = {
    sessionId: 'session:one', controlRevision: 2, purpose: 'worker', nativeLocator: 'thread:one',
    requested: {
      targetId: 'account:one/work#high', surfaceId: 'account:one/work',
      key: {
        providerId: 'openai', accountBindingId: 'account:one', nativeModeId: 'work', modelId: 'm', effortId: 'high',
      },
    },
    observedModel: null, observedEffort: null, evidence: 'native_reported', workspaceBindingIds: ['workspace:one'],
    state: 'ready', controllerInstanceId: null, updatedAt: NOW,
  };
  const turn = {
    attemptId: 'turn:one', taskId: task.taskId, sessionId: session.sessionId, request: { requestKind: 'session_input' },
    state: { delivery: 'acknowledged', turn: 'running', artifact: 'not_expected' },
  } as unknown as NativeTurnRecord;
  const service = {
    taskView: async () => ({ closeRefusals: {},
      task, instructions: [], sessions: [session], activeTurns: [turn], assignments: [], attempts: [], artifacts: [],
      outcomes: [], events: [], sessionInputs: [], routerSessions: [], plannerTurn: null,
    }),
  } as unknown as CoordinatorService;
  const database = {
    currentChangeCursor: () => 1,
    readTargets: async () => [],
    listAccountBindings: async () => [],
    readPolicy: async () => ({ revision: 1, policy: createDefaultPolicy() }),
    listDispatchConfirmations: async () => [],
    listRoutingRuns: async () => [],
  } as unknown as CoordinatorDatabase;

  const result = await executeDesktopRead(
    { requestId: 'read:held', read: 'task', params: { taskId: task.taskId } },
    service, database, undefined as never, false, undefined as never,
  );
  assert.deepEqual(result.sessions.map(({ status, currentTurnId }) => [status, currentTurnId]),
    [['running', 'turn:one']]);
});

test('the task read shows the chat its latest router turn went to as its one planner, in panel and team', async () => {
  // The planner's chat sorts between an older and a newer chat of the task, each on another model.
  const turn = {
    attemptId: 'turn:router', taskId: 'task:one', sessionId: 'session:router-b', request: { requestKind: 'router' },
    state: { delivery: 'acknowledged', turn: 'running', artifact: 'not_expected' },
  } as unknown as NativeTurnRecord;
  const result = await readTaskWithRouterChats([
    routerChat('session:router-a', 'older-model'), routerChat('session:router-b', 'planner-model'),
    routerChat('session:router-c', 'newer-model'),
  ], 'session:router-b', [turn]);
  const planner = result.planning.planner;
  assert.deepEqual(planner && [planner.sessionId, planner.identity.providerId, planner.identity.accountBindingId,
    planner.identity.modelId],
    ['session:router-b', 'openai', 'account:one', 'planner-model']);
  assert.deepEqual(result.team.members.map(({ sessionId, role, activity }) => [sessionId, role, activity]),
    [['session:router-b', 'planner', 'planning']]);
});

test('the task read names who produced a direct answer: the chat its routing run\'s router turn went to', async () => {
  const task = fixtureTask();
  const router = routerChat('session:router-a', 'planner-model');
  const service = {
    taskView: async () => ({ closeRefusals: {},
      task, instructions: [], sessions: [], routerSessions: [router], plannerTurn: { sessionId: router.sessionId },
      activeTurns: [], assignments: [], attempts: [], artifacts: [], outcomes: [], sessionInputs: [],
      events: [{
        eventId: 'routing-effect:routing:one', taskId: task.taskId, source: 'router',
        correlationId: 'routing-effect:routing:one', type: 'direct_answer',
        payload: { answer: 'Forty-two.', attribution: 'native_answer' }, receivedAt: NOW,
      }],
    }),
  } as unknown as CoordinatorService;
  const turns: string[] = [];
  const database = {
    currentChangeCursor: () => 1,
    readTargets: async () => [],
    listAccountBindings: async () => [],
    readPolicy: async () => ({ revision: 1, policy: createDefaultPolicy() }),
    listDispatchConfirmations: async () => [],
    listRoutingRuns: async () => [],
    latestRouterTurn: async () => null,
    readRouterTurn: async (routingRunId: string) => {
      turns.push(routingRunId);
      return { attemptId: 'turn:one', sessionId: router.sessionId };
    },
  } as unknown as CoordinatorDatabase;
  const result = await executeDesktopRead(
    { requestId: 'read:answer', read: 'task', params: { taskId: task.taskId } },
    service, database, undefined as never, false, undefined as never,
  );
  const answer = result.conversation.find(({ kind }) => kind === 'direct_answer');
  assert.deepEqual(turns, ['routing:one']);
  assert.equal(answer?.kind === 'direct_answer' && answer.producer?.modelId, 'planner-model');
  assert.equal(answer?.kind === 'direct_answer' && answer.producer?.displayName, 'ChatGPT');
});

test('the task read shows the planner stopped once its latest router turn acknowledged a stop', async () => {
  const router = routerChat('session:router-a', 'planner-model');
  const service = {
    taskView: async () => ({ closeRefusals: {},
      task: { ...fixtureTask(), state: 'stopped' }, instructions: [], sessions: [], routerSessions: [router],
      plannerTurn: {
        attemptId: 'turn:router', taskId: 'task:one', sessionId: router.sessionId, preparedAt: NOW, updatedAt: NOW,
        request: { requestKind: 'router' },
        state: { delivery: 'acknowledged', turn: 'failed', artifact: 'not_expected' },
        cancellation: { requestedAt: NOW, resultAt: NOW, status: 'acknowledged' },
      },
      activeTurns: [], assignments: [], attempts: [], artifacts: [], outcomes: [], events: [], sessionInputs: [],
    }),
  } as unknown as CoordinatorService;
  const database = {
    currentChangeCursor: () => 1,
    readTargets: async () => [],
    listAccountBindings: async () => [],
    readPolicy: async () => ({ revision: 1, policy: createDefaultPolicy() }),
    listDispatchConfirmations: async () => [],
    listRoutingRuns: async () => [],
  } as unknown as CoordinatorDatabase;
  const result = await executeDesktopRead(
    { requestId: 'read:stopped', read: 'task', params: { taskId: 'task:one' } },
    service, database, undefined as never, false, undefined as never,
  );
  assert.equal(result.planning.planner?.sessionId, router.sessionId);
  assert.deepEqual(result.team.members.map(({ role, activity }) => [role, activity]), [['planner', 'stopped']]);
});

test('the task read says when a stopped task was stopped and how many queued steps the stop cancelled', async () => {
  const read = async (task: TaskRecord) => executeDesktopRead(
    { requestId: 'read:stop', read: 'task', params: { taskId: task.taskId } },
    { taskView: async () => ({ closeRefusals: {},
      task, instructions: [], sessions: [], routerSessions: [], plannerTurn: null, activeTurns: [], assignments: [],
      attempts: [], artifacts: [], outcomes: [], events: [], sessionInputs: [],
    }) } as unknown as CoordinatorService,
    {
      currentChangeCursor: () => 1, readTargets: async () => [], listAccountBindings: async () => [],
      readPolicy: async () => ({ revision: 1, policy: createDefaultPolicy() }),
      listDispatchConfirmations: async () => [],
      listRoutingRuns: async () => [],
    } as unknown as CoordinatorDatabase,
    undefined as never, false, undefined as never,
  );
  const stopped = await read({
    ...fixtureTask(), state: 'stopped', stoppedAt: '2026-09-21T10:05:00.000Z', queuedStepsCancelled: 2,
  });
  assert.deepEqual([stopped.stoppedAt, stopped.queuedStepsCancelled], ['2026-09-21T10:05:00.000Z', 2]);
  const running = await read(fixtureTask());
  assert.deepEqual(['stoppedAt' in running, 'queuedStepsCancelled' in running], [false, false]);
});

test('the task read has no planner while its router chat has had no router turn', async () => {
  const result = await readTaskWithRouterChats([routerChat('session:router-a', 'planner-model')], null, []);
  assert.equal(result.planning.planner, undefined);
  assert.deepEqual(result.team.members, []);
});

test('a seat\'s assignment in a 13-assignment task shows its lifecycle', async () => {
  const task = fixtureTask();
  const session = (sessionId: string): NativeSessionRecord => ({
    sessionId, controlRevision: 1, purpose: 'worker', nativeLocator: `thread:${sessionId}`,
    requested: {
      targetId: 'account:one/work#high', surfaceId: 'account:one/work',
      key: {
        providerId: 'openai', accountBindingId: 'account:one', nativeModeId: 'work', modelId: 'm', effortId: 'high',
      },
    },
    observedModel: null, observedEffort: null, evidence: 'native_reported', workspaceBindingIds: ['workspace:one'],
    state: 'ready', controllerInstanceId: null, updatedAt: NOW,
  });
  const at = (minute: number) => `2026-09-21T10:${String(minute).padStart(2, '0')}:00.000Z`;
  const assignment = (assignmentId: string, sessionId: string, state: AssignmentRecord['state'], minute: number) => ({
    assignmentId, taskId: task.taskId, sessionId, objective: `Objective ${assignmentId}`,
    deliveryFingerprint: assignmentId, instructionRevision: 1,
    planning: { decisionId: 'routing:one', actionId: assignmentId },
    state, createdAt: at(minute), updatedAt: at(minute),
  }) as AssignmentRecord;
  // The seat's assignment is the oldest of 13, so it is outside the 12 newest work items progress keeps.
  const seated = assignment('assignment:seat', 'session:seat', 'running', 0);
  const others = Array.from({ length: 12 }, (_, index) =>
    assignment(`assignment:other:${index}`, 'session:other', 'completed', index + 1));
  const attempt = {
    attemptId: 'attempt:seat', taskId: task.taskId, sessionId: 'session:seat', transport: 'fake',
    request: { requestKind: 'worker', assignmentId: 'assignment:seat', inputArtifactRevisions: {} },
    state: { delivery: 'acknowledged', turn: 'running', artifact: 'pending' },
    preparedAt: at(0), updatedAt: at(0), resultArtifactIds: [],
  } as unknown as AttemptRecord;
  const service = {
    taskView: async () => ({ closeRefusals: {},
      task, instructions: [], sessions: [session('session:seat'), session('session:other')], activeTurns: [],
      assignments: [seated, ...others], attempts: [attempt], artifacts: [], outcomes: [], events: [],
      sessionInputs: [], routerSessions: [], plannerTurn: null,
    }),
  } as unknown as CoordinatorService;
  const database = {
    currentChangeCursor: () => 1,
    readTargets: async () => [],
    listAccountBindings: async () => [],
    readPolicy: async () => ({ revision: 1, policy: createDefaultPolicy() }),
    listDispatchConfirmations: async () => [],
    listRoutingRuns: async () => [],
  } as unknown as CoordinatorDatabase;

  const result = await executeDesktopRead(
    { requestId: 'read:seat', read: 'task', params: { taskId: task.taskId } },
    service, database, undefined as never, false, undefined as never,
  );
  assert.ok(!result.progress.workItems.some(({ assignmentId }) => assignmentId === 'assignment:seat'));
  const seat = result.sessions.find(({ sessionId }) => sessionId === 'session:seat');
  assert.deepEqual(seat?.assignments.map(({ assignmentId, lifecycle }) => ({ assignmentId, lifecycle })), [{
    assignmentId: 'assignment:seat',
    lifecycle: {
      delivery: 'acknowledged', turn: 'running', artifact: 'pending', assignment: 'running',
      cancellation: 'not_requested',
    },
  }]);
  assert.equal(result.team.members.find(({ sessionId }) => sessionId === 'session:seat')?.current?.assignmentId,
    'assignment:seat');
});

test('the session read shows each of its assignments with its lifecycle', async () => {
  const session: NativeSessionRecord = {
    sessionId: 'session:seat', controlRevision: 3, purpose: 'worker', nativeLocator: 'thread:seat',
    requested: {
      targetId: 'account:one/work#high', surfaceId: 'account:one/work',
      key: {
        providerId: 'openai', accountBindingId: 'account:one', nativeModeId: 'work', modelId: 'm', effortId: 'high',
      },
    },
    observedModel: null, observedEffort: null, evidence: 'native_reported', workspaceBindingIds: ['workspace:one'],
    state: 'ready', controllerInstanceId: null, updatedAt: NOW,
  };
  const assignment = {
    assignmentId: 'assignment:seat', taskId: 'task:one', sessionId: session.sessionId, objective: 'Check',
    deliveryFingerprint: 'assignment:seat', instructionRevision: 1,
    planning: { decisionId: 'routing:one', actionId: 'action:one' },
    state: 'running', createdAt: NOW, updatedAt: NOW,
  } as AssignmentRecord;
  const attempt = {
    attemptId: 'attempt:seat', taskId: 'task:one', sessionId: session.sessionId, transport: 'fake',
    request: {
      requestKind: 'worker', assignmentId: assignment.assignmentId, inputArtifactRevisions: {}, agentFolder: '.',
    },
    state: { delivery: 'acknowledged', turn: 'running', artifact: 'not_expected' },
    preparedAt: NOW, updatedAt: NOW, resultArtifactIds: [],
  } as unknown as AttemptRecord;
  const database = {
    readSession: async () => session,
    readActiveTurn: async () => attempt,
    readSessionCloseRefusals: async () => ({}),
    listAssignmentsBySession: async () => [assignment],
    listAttemptsBySession: async () => [attempt],
    listArtifactsBySession: async () => [],
    readTargets: async () => [],
    listAccountBindings: async () => [],
  } as unknown as CoordinatorDatabase;

  const result = await executeDesktopRead(
    { requestId: 'read:session', read: 'session', params: { sessionId: session.sessionId } },
    undefined as never, database, undefined as never, false,
    undefined as never,
  );
  assert.equal(result.session.status, 'running');
  assert.deepEqual(result.session.assignments.map(({ lifecycle }) => lifecycle), [{
    delivery: 'acknowledged', turn: 'running', artifact: 'not_expected', assignment: 'running',
    cancellation: 'not_requested',
  }]);
});

test('an approval names the planner whose decision it confirms, beside the target it would send to', async () => {
  const worker: NativeSessionRecord = {
    ...routerChat('session:worker', 'gpt-6-codex'), purpose: 'worker', routerTaskId: undefined,
    observedModel: 'gpt-6-codex', observedEffort: 'high', observedAccountAlias: 'Personal Plus',
  };
  const planner = { ...routerChat('session:planner', 'gpt-6'), observedModel: 'gpt-6', observedEffort: 'high' };
  const shown = {
    targetId: 'account:one/coding/gpt-6-codex#high', surfaceId: 'account:one/coding/gpt-6-codex',
    key: { providerId: 'openai', accountBindingId: 'account:one', nativeModeId: 'coding_agent',
      modelId: 'gpt-6-codex', effortId: 'high' },
  };
  const confirmation = (approvalId: string, routingRunId: string, action: Record<string, unknown>) => ({
    version: 1, kind: 'dispatch', approvalId, revision: 1, taskId: 'task:one', routingRunId, action,
    actionDigest: 'b'.repeat(64), summary: 'Send the next step',
    display: { operation: 'dispatch:create_assignment', targetLabel: String(action.targetId ?? action.sessionId) },
    decision: 'pending', createdAt: NOW,
  });
  const confirmations = [
    confirmation('dispatch-approval:create', 'routing:create',
      { kind: 'create_assignment', actionId: 'action:create', targetId: shown.targetId }),
    confirmation('dispatch-approval:continue', 'routing:continue',
      { kind: 'continue_session', actionId: 'action:continue', sessionId: worker.sessionId }),
  ];
  const database = {
    listTasks: async () => [fixtureTask()],
    listDispatchConfirmations: async () => confirmations,
    listSessions: async () => [worker, planner],
    // The routing run's router turn went to the planner's chat; a run whose turn is not recorded names no one.
    readRouterTurn: async (routingRunId: string) => routingRunId === 'routing:create'
      ? { routingRunId, sessionId: planner.sessionId } : null,
    readRoutingRun: async (routingRunId: string) => ({
      routingRunId, taskId: 'task:one', state: 'completed', inputRevision: 1, policyRevision: 1,
      payload: { targets: { offered: [shown], unavailable: [] } }, createdAt: NOW, updatedAt: NOW,
    }),
  } as unknown as CoordinatorDatabase;

  const { items } = await executeDesktopRead(
    { requestId: 'read:approvals', read: 'approvals', params: {} },
    undefined as never, database, undefined as never, false,
    undefined as never,
  );
  const seat = {
    targetId: worker.requested.targetId, displayName: 'ChatGPT', providerId: 'openai',
    accountBindingId: 'account:one', accountAlias: 'Personal Plus', nativeModeId: 'chat', modelId: 'gpt-6-codex',
    accountGroup: { id: 'openai-chat', label: 'ChatGPT Chat' },
    effortId: 'high', observedModel: 'gpt-6-codex', observedEffort: 'high',
  };
  const { accountAlias: _alias, ...unaliased } = seat;
  const plans = { ...unaliased, targetId: planner.requested.targetId, modelId: 'gpt-6', observedModel: 'gpt-6' };
  assert.deepEqual(items.map(({ approvalId, asker, target }) => [approvalId, asker, target]), [
    ['dispatch-approval:create', plans, {
      targetId: shown.targetId, displayName: 'Codex', ...shown.key, observedModel: null, observedEffort: null,
      accountGroup: { id: 'openai-codex-work', label: 'Codex + Work' },
    }],
    ['dispatch-approval:continue', undefined, seat],
  ]);
});

function fixtureTask(): TaskRecord {
  return {
    ...taskAuthority(4),
    taskId: 'task:one', workspaceId: 'workspace:one', goal: 'Read consistently', controlRevision: 1,
    instructionRevision: 1, policyRevision: 1, state: 'active', remainingTurnBudget: 4,
    createdAt: NOW, updatedAt: NOW,
  };
}

function routerChat(sessionId: string, modelId: string): NativeSessionRecord {
  return {
    sessionId, controlRevision: 1, purpose: 'router', routerTaskId: 'task:one', nativeLocator: `chat:${sessionId}`,
    requested: {
      targetId: `account:one/chat/${modelId}#high`, surfaceId: `account:one/chat/${modelId}`,
      key: {
        providerId: 'openai', accountBindingId: 'account:one', nativeModeId: 'chat', modelId, effortId: 'high',
      },
    },
    observedModel: null, observedEffort: null, evidence: 'native_reported', workspaceBindingIds: ['workspace:one'],
    state: 'ready', controllerInstanceId: null, updatedAt: NOW,
  };
}

/** The task read of a task with no worker sessions, given its router chats and the planner id its view names. */
async function readTaskWithRouterChats(
  routerSessions: NativeSessionRecord[], plannerSessionId: string | null, activeTurns: NativeTurnRecord[],
) {
  const service = {
    taskView: async () => ({ closeRefusals: {},
      task: fixtureTask(), instructions: [], sessions: [], routerSessions, activeTurns,
      plannerTurn: plannerSessionId === null ? null : { sessionId: plannerSessionId },
      assignments: [], attempts: [], artifacts: [], outcomes: [], events: [], sessionInputs: [],
    }),
  } as unknown as CoordinatorService;
  const database = {
    currentChangeCursor: () => 1,
    readTargets: async () => [],
    listAccountBindings: async () => [],
    readPolicy: async () => ({ revision: 1, policy: createDefaultPolicy() }),
    listDispatchConfirmations: async () => [],
    listRoutingRuns: async () => [],
  } as unknown as CoordinatorDatabase;
  return executeDesktopRead(
    { requestId: 'read:planner', read: 'task', params: { taskId: 'task:one' } },
    service, database, undefined as never, false, undefined as never,
  );
}
