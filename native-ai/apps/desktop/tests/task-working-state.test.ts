import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  CoordinatorDatabase, CoordinatorService, DispatchConfirmationRecord, NativeTurnRecord, RoutingRunRecord,
  SessionInputRecord,
} from '@native-ai/coordinator';
import { createDefaultPolicy } from '@native-ai/policy';
import { catalogTargetId, createWorkerTurnRequest } from '@native-ai/shared';
import type {
  ArtifactRef, AssignmentRecord, AttemptRecord, NativeSessionRecord, ResolvedTarget, TaskRecord,
} from '@native-ai/shared';

import type { ApprovalSummary, ReadResults } from '../shared/contracts.ts';
import { executeDesktopRead } from '../main/coordinator/reads.ts';
import { activityWord, clockTime } from '../renderer/format.ts';
import { stateLine } from '../renderer/state-line-model.ts';
import { eventSentence, latestUnseen, liveStage } from '../renderer/views/task/team-model.ts';
import { taskAuthority } from './canonical-fixtures.ts';

// Whether a seat or its task works, waits or idles is read from one derivation in main, so the stage card and the team
// row agree about a turn, and a task waiting for native-turn capacity names the wait rather than reading
// "ChatGPT · Idle". These records are canonical scenarios, not copied native rows.
const NOW = '2026-10-26T06:44:29.000Z';
const CHATGPT: ResolvedTarget = {
  targetId: catalogTargetId('surface:chatgpt', 'high'), surfaceId: 'surface:chatgpt',
  key: { providerId: 'openai', accountBindingId: 'account:openai', nativeModeId: 'chat', modelId: 'gpt-6',
    effortId: 'high' },
};

function fixtureTask(state: TaskRecord['state'] = 'active'): TaskRecord {
  return {
    ...taskAuthority(8), taskId: 'task:b', workspaceId: 'workspace:one', goal: 'Ask ChatGPT one question',
    instructionRevision: 1, policyRevision: 1, state, remainingTurnBudget: 7, createdAt: NOW, updatedAt: NOW,
    ...state === 'paused' ? { pauseReason: 'the planner reply was refused' } : {},
  };
}

const chat: NativeSessionRecord = {
  sessionId: 'session:chatgpt', controlRevision: 2, purpose: 'worker', requested: CHATGPT, nativeLocator: 'chat:one',
  observedModel: 'gpt-6', observedEffort: 'high', evidence: 'native_reported', workspaceBindingIds: ['workspace:one'],
  state: 'ready', controllerInstanceId: null, updatedAt: NOW,
};

function step(assignmentId: string, sessionId: string | null, state: AssignmentRecord['state']): AssignmentRecord {
  return {
    assignmentId, taskId: 'task:b', sessionId, objective: 'Answer the question', deliveryFingerprint: assignmentId,
    instructionRevision: 1, planning: { decisionId: 'routing:b', actionId: assignmentId }, state,
    createdAt: NOW, updatedAt: NOW,
  };
}

function turn(attemptId: string, owner: AssignmentRecord, state: AttemptRecord['state']): AttemptRecord {
  return {
    attemptId,
    request: createWorkerTurnRequest({
      agentFolder: '.', attemptId, taskId: 'task:b', assignmentId: owner.assignmentId, instructionRevision: 1,
      objective: owner.objective, instructions: [{ instructionId: 'instruction:1', revision: 1, text: 'Ask',
        createdAt: '2026-11-04T00:00:00.000Z' }],
      inputArtifactIds: [], inputArtifactRevisions: {}, taskFolder: '.native-ai/tasks/2026-10-26-0a1b2c3d',
    }),
    taskId: 'task:b', sessionId: owner.sessionId!, transport: 'fake', capacityPoolId: 'pool', policyRevision: 1,
    deliveryFingerprint: owner.assignmentId, state, preparedAt: NOW, sendStartedAt: NOW, updatedAt: NOW,
    resultArtifactIds: [],
  };
}

const RUNNING = { delivery: 'acknowledged', turn: 'running', artifact: 'pending' } as const;
const DONE = { delivery: 'acknowledged', turn: 'completed', artifact: 'ready' } as const;

interface Records {
  task?: TaskRecord;
  sessions?: NativeSessionRecord[];
  activeTurns?: NativeTurnRecord[];
  assignments?: AssignmentRecord[];
  attempts?: AttemptRecord[];
  artifacts?: ArtifactRef[];
  sessionInputs?: SessionInputRecord[];
  confirmations?: DispatchConfirmationRecord[];
  runs?: RoutingRunRecord[];
}

/** The task read and the bootstrap read of one task, from the same records. */
function reads(records: Records) {
  const task = records.task ?? fixtureTask();
  const view = {
    closeRefusals: {},
    task, instructions: [], sessions: records.sessions ?? [], routerSessions: [], plannerTurn: null,
    activeTurns: records.activeTurns ?? [], assignments: records.assignments ?? [], attempts: records.attempts ?? [],
    artifacts: records.artifacts ?? [], outcomes: [], events: [], sessionInputs: records.sessionInputs ?? [],
  };
  const service = { taskView: async () => view } as unknown as CoordinatorService;
  const database = {
    currentChangeCursor: () => 1,
    readTargets: async () => [],
    listAccountBindings: async () => [],
    readPolicy: async () => ({ revision: 1, policy: createDefaultPolicy() }),
    listDispatchConfirmations: async () => records.confirmations ?? [],
    listRoutingRuns: async () => records.runs ?? [],
    readRoutingTargets: async () => undefined,
    listTasks: async () => [task],
    listWorkspaces: async () => [{ workspaceId: 'workspace:one', displayName: 'One' }],
    listSessions: async () => view.sessions,
    listAttempts: async () => view.attempts,
  } as unknown as CoordinatorDatabase;
  const read = <K extends 'task' | 'bootstrap'>(name: K, params: Record<string, string>) =>
    executeDesktopRead({ requestId: `read:${name}`, read: name, params } as never, service, database,
      undefined as never, false, undefined as never) as
      Promise<ReadResults[K]>;
  return {
    task: () => read('task', { taskId: task.taskId }),
    bootstrap: () => read('bootstrap', {}),
  };
}

const seat = (read: ReadResults['task'], sessionId: string) =>
  read.team.members.find((member) => member.sessionId === sessionId);

test('a step waiting for a native turn reads as waiting, with the wait named, on its seat and in the state line',
  async () => {
    // The step is bound to its chat and refused a lease; no turn of it was written.
    const waiting = step('assignment:ask', chat.sessionId, 'queued');
    const read = await reads({ sessions: [chat], assignments: [waiting] }).task();

    assert.equal(seat(read, chat.sessionId)?.activity, 'waiting', 'the seat waits, it is not idle');
    assert.equal(activityWord('waiting'), 'Waiting for a turn');
    assert.equal(read.progress.summary.phase, 'waiting', 'the task waits; no turn of it is working');
    assert.deepEqual(stateLine(read, []), {
      phase: 'Waiting',
      clauses: [{ text: 'ChatGPT is waiting for a free native turn', tone: 'neutral' }],
    });

    // Another task's turn holds the chat: this task's step still waits for it.
    const other = { ...turn('attempt:other', step('assignment:other', chat.sessionId, 'running'), RUNNING),
      taskId: 'task:other' };
    const held = await reads({ sessions: [chat], assignments: [waiting], activeTurns: [other] }).task();
    assert.equal(seat(held, chat.sessionId)?.activity, 'waiting');
    assert.equal(seat(held, chat.sessionId)?.turnStartedAt, undefined, 'another task\'s turn is not this seat\'s');
    assert.equal(held.progress.summary.phase, 'waiting');

    // A paused task sends nothing, so its queued step waits for the owner, not for a turn.
    const paused = await reads({ task: fixtureTask('paused'), sessions: [chat], assignments: [waiting] }).task();
    assert.equal(seat(paused, chat.sessionId)?.activity, 'idle');
    assert.equal(paused.progress.summary.phase, 'paused');
  });

test('a task whose every planner option is out of usage waits, and its state line says until when', async () => {
  // The processor's record when no router target has usage left and each one's reset is known (kept live run
  // 2026-12-05: the header read "Queued" alone while the task waited for Grok's limit to lift).
  const until = '2026-10-26T07:14:29.000Z';
  const run = (routingRunId: string, state: RoutingRunRecord['state'], payload: Record<string, unknown>,
    createdAt: string): RoutingRunRecord => ({
    routingRunId, taskId: 'task:b', state, inputRevision: 1, policyRevision: 1, payload, createdAt, updatedAt: createdAt,
  });
  const limited = run('routing:limited', 'failed', { rejected: 'observe unknown: the usage limit' },
    '2026-10-26T06:40:00.000Z');
  const blocked = run('routing:blocked', 'completed', {
    wait: 'every router target is out of usage',
    unavailable: [{ targetId: CHATGPT.targetId, key: CHATGPT.key, reason: 'reported exhausted', until }],
  }, '2026-10-26T06:44:00.000Z');
  const read = await reads({ runs: [limited, blocked] }).task();

  assert.equal(read.progress.summary.phase, 'waiting', 'the task waits for a reset, it is not queued');
  assert.deepEqual(stateLine(read, []), {
    phase: 'Waiting',
    clauses: [{ text: `The planner is out of usage until ${clockTime(until)}`, tone: 'neutral' }],
  });

  // Once the wake routes again, the wait is over.
  const woken = await reads({
    runs: [limited, blocked, run('routing:woken', 'running', {}, '2026-10-26T07:14:30.000Z')],
  }).task();
  assert.notEqual(woken.progress.summary.phase, 'waiting');
  assert.deepEqual(stateLine(woken, []).clauses, []);
});

test('the stage foot does not say a seat waiting for a native turn began working', async () => {
  // The seat's card says it waits, so the foot beside it must not say it began working.
  const read = await reads({ sessions: [chat], assignments: [step('assignment:ask', chat.sessionId, 'queued')] }).task();
  const latest = latestUnseen(read.team, liveStage(read.team));
  assert.equal(latest && eventSentence(latest, read.team, true), undefined, 'its card already says the step waits');
});

test('the progress phase reads working exactly while a seat of the task holds its turn, as the team row shows it',
  async () => {
    const finished = step('assignment:first', chat.sessionId, 'completed');
    const ask = {
      attemptId: 'turn:ask', taskId: 'task:b', sessionId: chat.sessionId, transport: 'fake', capacityPoolId: 'pool',
      request: { requestKind: 'session_input' }, state: RUNNING, preparedAt: NOW, sendStartedAt: NOW, updatedAt: NOW,
    } as unknown as NativeTurnRecord;
    const input = {
      inputId: 'input:ask', taskId: 'task:b', sessionId: chat.sessionId, mode: 'ask', expectedSessionRevision: 2,
      state: 'acknowledged', content: 'One more thing?', createdAt: NOW, updatedAt: NOW,
    } as SessionInputRecord;
    const working = step('assignment:work', chat.sessionId, 'running');
    const scenarios: Array<[string, Records, ReadResults['task']['progress']['summary']['phase']]> = [
      ['the task\'s own worker turn holds its chat', {
        sessions: [chat], assignments: [working], attempts: [turn('attempt:work', working, RUNNING)],
        activeTurns: [turn('attempt:work', working, RUNNING)],
      }, 'working'],
      ['the owner\'s question to the chat holds it', {
        sessions: [chat], assignments: [finished], attempts: [turn('attempt:first', finished, DONE)],
        activeTurns: [ask], sessionInputs: [input],
      }, 'working'],
      ['the step is queued before its chat opens', {
        assignments: [step('assignment:new', null, 'queued')],
      }, 'queued'],
    ];
    for (const [name, records, phase] of scenarios) {
      const read = await reads(records).task();
      const atWork = read.team.members.some(({ role, activity }) => role === 'worker' && activity === 'working');
      assert.equal(read.progress.summary.phase, phase, name);
      assert.equal(read.progress.summary.phase === 'working', atWork, `${name}: the card and the team row agree`);
    }
  });

test('the open task\'s phase and state line read the attention the task list counts, from one derivation',
  async () => {
    // The planner asks before it sends a step, and nothing is in flight.
    const confirmation = {
      approvalId: 'dispatch-approval:one', taskId: 'task:b', decision: 'pending', routingRunId: 'routing:b',
      action: { actionId: 'action:one', kind: 'create_assignment', targetId: CHATGPT.targetId },
    } as unknown as DispatchConfirmationRecord;
    const asking = reads({ confirmations: [confirmation] });
    const read = await asking.task();
    const [summary] = (await asking.bootstrap()).tasks;
    assert.deepEqual(read.progress.attention, summary!.attention, 'the task list and the open task count the same');
    assert.deepEqual(read.progress.attention, [{ kind: 'approval', count: 1 }]);
    assert.equal(read.progress.summary.phase, 'waiting');
    const approval = { approvalId: confirmation.approvalId, taskId: 'task:b', decision: 'pending',
      target: { displayName: 'ChatGPT' } } as unknown as ApprovalSummary;
    assert.deepEqual(stateLine(read, [approval]), { phase: 'Waiting', clauses: [
      { text: 'The planner asks before sending a step to ChatGPT', tone: 'attention', action: 'approval' },
    ] });

    // A file's earlier revision is superseded once a newer one is written; that asks nothing of the owner.
    const working = step('assignment:work', chat.sessionId, 'running');
    const superseded: ArtifactRef = {
      artifactId: 'artifact:old', workspaceId: 'workspace:one', relativePath: 'notes.md',
      revisionHash: 'sha256:old', readiness: 'superseded', provenance: 'native_write', accessMethod: 'live',
    };
    const revised = reads({
      sessions: [chat], assignments: [working], attempts: [turn('attempt:work', working, RUNNING)],
      activeTurns: [turn('attempt:work', working, RUNNING)], artifacts: [superseded],
    });
    const revisedRead = await revised.task();
    assert.deepEqual(revisedRead.progress.attention, (await revised.bootstrap()).tasks[0]!.attention);
    assert.deepEqual(revisedRead.progress.attention, []);
    assert.equal(revisedRead.progress.summary.phase, 'working', 'a working task with nothing to ask reads working');

    // A stopped task waits on nothing, though a turn of it was left with an unknown outcome.
    const left = step('assignment:left', chat.sessionId, 'running');
    const stopped = reads({
      task: fixtureTask('stopped'), sessions: [chat], assignments: [left],
      attempts: [turn('attempt:left', left, { delivery: 'unknown', turn: 'unknown', artifact: 'pending' })],
    });
    assert.deepEqual((await stopped.task()).progress.attention, (await stopped.bootstrap()).tasks[0]!.attention);
    assert.deepEqual((await stopped.task()).progress.attention, []);
  });

test('a finished task reads Finished alone, whatever file rows and failed steps it left', async () => {
  // Whether results are still being collected is the phase's own Collecting results; a file row is not pending work.
  const done = step('assignment:done', chat.sessionId, 'completed');
  const failed = step('assignment:failed', chat.sessionId, 'failed');
  const file = (artifactId: string, readiness: ArtifactRef['readiness']): ArtifactRef => ({
    artifactId, workspaceId: 'workspace:one', relativePath: 'notes.md', readiness,
    provenance: 'native_write', accessMethod: 'live',
  });
  const answered: Records = { sessions: [chat], assignments: [done], attempts: [turn('attempt:done', done, DONE)] };
  const scenarios: Array<[string, Records]> = [
    ['nothing else left', answered],
    ['an unavailable row beside the ready file at its path',
      { ...answered, artifacts: [file('artifact:old', 'unavailable'), file('artifact:new', 'ready')] }],
    ['a file row left writing', { ...answered, artifacts: [file('artifact:draft', 'writing')] }],
    ['a failed step whose turn left no result', { sessions: [chat], assignments: [failed],
      attempts: [turn('attempt:failed', failed, { delivery: 'acknowledged', turn: 'failed', artifact: 'unavailable' })] }],
  ];
  for (const [name, records] of scenarios) {
    const read = await reads({ ...records, task: fixtureTask('completed') }).task();
    assert.deepEqual(stateLine(read, []), { phase: 'Finished', clauses: [] }, name);
  }
});
