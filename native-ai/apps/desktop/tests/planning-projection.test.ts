import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type {
  CoordinatorDatabase, DispatchConfirmationRecord, NativeTurnRecord, RoutingRunRecord, SessionInputRecord,
} from '@native-ai/coordinator';
import { createDefaultPolicy, taskPlanningPreferencesFromPolicy } from '@native-ai/policy';
import { createWorkerTurnRequest } from '@native-ai/shared';
import type {
  SubscriptionResourceRecord,
  ArtifactRef,
  AssignmentRecord,
  AttemptRecord,
  NativeSessionRecord,
  TaskRecord,
} from '@native-ai/shared';

import {
  subscriptionResourceProjection,
  taskPlanningProjection,
  taskProgressProjection,
} from '../main/coordinator/planning-projection.ts';
import { taskAttention } from '../main/coordinator/task-attention.ts';
import { taskTeamProjection } from '../main/coordinator/team-projection.ts';
import { allowanceView } from '../renderer/allowance.ts';
import type { ReadResults } from '../shared/contracts.ts';
import { importView } from './tsx-views.ts';

const { PlannerPanel } = await importView<{ PlannerPanel: (props: Record<string, unknown>) => React.JSX.Element }>(
  '../renderer/views/task/planner-panel.tsx');
const { TechnicalDetailsOpen } = await importView<{ TechnicalDetailsOpen: React.Context<boolean> }>(
  '../renderer/components/technical-details.tsx');

const NOW = '2026-09-20T12:00:00.000Z';
const NEWEST = '2026-09-20T12:05:00.000Z';
const target = {
  targetId: 'target:one', surfaceId: 'surface:one',
  key: { providerId: 'provider', accountBindingId: 'account', nativeModeId: 'work', modelId: 'model', effortId: 'high' },
};
const DEFAULT_PLANNING = taskPlanningPreferencesFromPolicy(createDefaultPolicy());
const taskAuthority = (maxNativeTurns: number) => ({
  controlRevision: 1,
  planningPreferences: { ...DEFAULT_PLANNING, maxNativeTurns },
  planningPreferenceRevision: 1,
});
const assignmentAuthority = {

  planning: { decisionId: 'routing:test', actionId: 'action:test' },
};

function workerRequest(
  attemptId: string,
  taskId: string,
  assignmentId: string,
  instructionRevision: number,
  objective: string,
) {
  return createWorkerTurnRequest({
    agentFolder: '.',
    attemptId, taskId, assignmentId, instructionRevision, objective,
    instructions: [{ instructionId: `instruction:${instructionRevision}`, revision: instructionRevision,
      text: objective, createdAt: '2026-11-04T00:00:00.000Z' }],
    inputArtifactIds: [], inputArtifactRevisions: {},
    taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
  });
}

type ProgressRecords = Omit<Parameters<typeof taskProgressProjection>[0], 'members' | 'attention'> & {
  activeTurns: readonly NativeTurnRecord[];
  planner?: NativeSessionRecord;
  plannerTurn?: NativeTurnRecord;
  /** The task's dispatch confirmations, of which a pending one is attention. */
  confirmations?: readonly Pick<DispatchConfirmationRecord, 'decision'>[];
};

/** A task's progress as its task read composes it: from its team's seats and its attention, over the same records. */
function taskProgress({ activeTurns, planner, plannerTurn, confirmations = [], ...records }: ProgressRecords) {
  const { task, sessions, assignments, attempts, artifacts } = records;
  const team = taskTeamProjection({
    task, sessions, activeTurns, assignments, attempts, artifacts,
    ...(planner ? { planner } : {}), ...(plannerTurn ? { plannerTurn } : {}),
  });
  return taskProgressProjection({
    ...records, members: team.members,
    attention: taskAttention({ task, confirmations, attempts, runs: [] }),
  });
}

function planningFixture() {
  const policy = createDefaultPolicy();
  const task: TaskRecord = {
    agentFolder: '.',
    ...taskAuthority(5),
    taskId: 'task:one', workspaceId: 'workspace:one', goal: 'Build', instructionRevision: 2,
    policyRevision: 1, state: 'active', remainingTurnBudget: 5,
    planningPreferences: taskPlanningPreferencesFromPolicy(policy), planningPreferenceRevision: 1,
    createdAt: NOW, updatedAt: NOW,
  };
  const session: NativeSessionRecord = {
    sessionId: 'session:worker', controlRevision: 1, purpose: 'worker', requested: target, nativeLocator: 'native:one',
    observedModel: 'observed-model', observedEffort: 'medium', evidence: 'native_reported', workspaceBindingIds: ['workspace:one'],
    state: 'ready', controllerInstanceId: 'controller:one', updatedAt: NOW,
  };
  const assignment: AssignmentRecord = {
    assignmentId: 'assignment:one', taskId: task.taskId, sessionId: session.sessionId, objective: 'Draft',
    deliveryFingerprint: 'fingerprint', instructionRevision: 2,

    planning: { decisionId: 'routing:current', actionId: 'action:one' },
    state: 'running', createdAt: NOW, updatedAt: NOW,
  };
  const attempt: AttemptRecord = {
    attemptId: 'attempt:one', request: workerRequest(
      'attempt:one', task.taskId, assignment.assignmentId, 2, 'Draft',
    ),
    taskId: task.taskId, sessionId: session.sessionId,
    transport: 'fake', capacityPoolId: 'pool', policyRevision: 1,
    deliveryFingerprint: 'fingerprint',
    state: { delivery: 'acknowledged', turn: 'running', artifact: 'pending' }, preparedAt: NOW,
    updatedAt: NOW, resultArtifactIds: [],
  };
  const artifact: ArtifactRef = {
    artifactId: 'artifact:one', workspaceId: 'workspace:one', relativePath: 'draft.md', readiness: 'writing',
    producerAssignmentId: assignment.assignmentId, provenance: 'native_write', accessMethod: 'live',
  };
  const runs: Record<string, RoutingRunRecord> = {
    'routing:old': routingRun('routing:old', 1, sent([{ actionId: 'action:old', kind: 'create_assignment',
        targetId: target.targetId, objective: 'Old', artifactIds: [], artifactRevisions: {},
        }])),
    'routing:current': routingRun('routing:current', 2, sent([{ actionId: 'action:one', kind: 'create_assignment',
        targetId: target.targetId, objective: 'Draft', artifactIds: [], artifactRevisions: {},
        }])),
  };
  const database = {
    readPolicy: async () => ({ revision: 1, policy }),
    listDispatchConfirmations: async () => [],
    listRoutingRuns: async () => Object.values(runs),
  } as unknown as CoordinatorDatabase;
  return { task, session, assignment, attempt, artifact, database };
}

test('planning projection exposes only current evidence with exact lifecycle and reconsideration triggers', async () => {
  const { task, session, assignment, attempt, artifact, database } = planningFixture();

  const projected = await taskPlanningProjection(database, task, [session], [assignment], [attempt], [artifact]);

  assert.equal(projected.latestDecision?.kind, 'send');
  // The step's file is still writing, but nothing wakes the planner on a file: its turn's end does.
  assert.deepEqual(projected.frontier?.reconsiderWhen, [
    'attempt_terminal:attempt:one', 'instruction_revision_changed', 'task_stopped',
  ]);
  assert.deepEqual(projected.frontier?.actions[0]?.target, {
    targetId: 'target:one', displayName: 'provider work', providerId: 'provider', accountBindingId: 'account',
    accountGroup: { id: 'account', label: 'Account' },
    nativeModeId: 'work', modelId: 'model', effortId: 'high', observedModel: 'observed-model', observedEffort: 'medium',
  });
  assert.deepEqual(projected.frontier?.actions[0]?.lifecycle, {
    delivery: 'acknowledged', turn: 'running', artifact: 'pending', assignment: 'running',
    cancellation: 'not_requested',
  });
});

// A turn its surface proved never reached the product ends unsent, and in the same write a successor in its session
// takes its step's request, so both carry that write's time. The step shows the successor, its newest turn.
test('a step whose turn made nothing shows the successor that took its request, its newest turn', async () => {
  const { task, session, assignment, attempt, artifact, database } = planningFixture();
  const queued = { ...assignment, state: 'queued' as const };
  const unsent: AttemptRecord = {
    ...attempt, sendStartedAt: NOW, updatedAt: NEWEST, ambiguityReason: 'the turn was not sent',
    state: { delivery: 'failed', turn: 'failed', artifact: 'unavailable' },
  };
  const successor: AttemptRecord = {
    ...attempt, attemptId: 'attempt:two', request: { ...attempt.request, attemptId: 'attempt:two' },
    state: { delivery: 'prepared', turn: 'not_started', artifact: 'pending' }, preparedAt: NEWEST, updatedAt: NEWEST,
  };
  const projected = await taskPlanningProjection(database, task, [session], [queued], [unsent, successor], [artifact]);
  assert.deepEqual(projected.frontier?.actions[0]?.lifecycle, {
    delivery: 'prepared', turn: 'not_started', artifact: 'pending', assignment: 'queued', cancellation: 'not_requested',
  });
});

test('a dispatch whose action was blocked stays in Now as blocked until every action finishes', async () => {
  const { task, session, assignment, artifact, database } = planningFixture();
  const blocked = { ...assignment, state: 'blocked' as const };
  const projected = await taskPlanningProjection(database, task, [session], [blocked], [], [artifact]);
  assert.equal(projected.frontier?.actions[0]?.status, 'blocked');
  assert.equal(projected.frontier?.actions[0]?.lifecycle.assignment, 'blocked');
  const read = { taskId: 'task:one', planning: projected, team: { members: [], roster: [] }, sessions: [],
    progress: { nativeTurnBudget: { remaining: 4, limit: 6 } } } as unknown as ReadResults['task'];
  const shown = renderToStaticMarkup(React.createElement(TechnicalDetailsOpen.Provider, { value: true },
    React.createElement(PlannerPanel, { app: {}, state: { busy: false }, task: read, view: { past: false },
      docked: true,
      onClose: () => undefined, onOpen: () => undefined, onPlan: () => undefined })));
  assert.ok(shown.includes('<p class="lifecycle-step">Draft · Blocked</p>'),
    'the planner panel\'s steps show the blocked action as blocked');
  for (const state of ['completed', 'cancelled', 'failed'] as const) {
    const finished = { ...assignment, state };
    assert.equal((await taskPlanningProjection(database, task, [session], [finished], [], [artifact])).frontier,
      undefined, `a ${state} action leaves Now`);
  }
});

test('after a refused decision the planner panel shows the last decision carried out, and the refused steps never '
  + 'show as queued', async () => {
  const { task, session, assignment, attempt, artifact, database } = planningFixture();
  const carriedOut = await database.listRoutingRuns(task.taskId);
  const refusedDispatch = sent([{ actionId: 'action:refused', kind: 'create_assignment', targetId: target.targetId,
      objective: 'Do the refused thing', artifactIds: [], artifactRevisions: {}, }]);
  const refusedFinish = { decision: { kind: 'finish' } };
  const refused = (routingRunId: string, decision: object) => {
    const run = routingRun(routingRunId, 2, decision);
    return { ...run, payload: { ...run.payload, rejected: 'the router decision was refused' } };
  };
  const project = (runs: RoutingRunRecord[]) => taskPlanningProjection(
    { ...database, listRoutingRuns: async () => runs } as unknown as CoordinatorDatabase,
    task, [session], [assignment], [attempt], [artifact],
  );
  const panel = (planning: ReadResults['task']['planning']) => renderToStaticMarkup(React.createElement(
    TechnicalDetailsOpen.Provider, { value: true }, React.createElement(PlannerPanel, {
      app: {}, state: { busy: false }, view: { past: false }, docked: true,
      task: { taskId: 'task:one', planning, team: { members: [], roster: [] }, sessions: [],
        progress: { nativeTurnBudget: { remaining: 4, limit: 6 } } } as unknown as ReadResults['task'],
      onClose: () => undefined, onOpen: () => undefined, onPlan: () => undefined,
    })));

  for (const decision of [refusedDispatch, refusedFinish]) {
    const projected = await project([...carriedOut, refused('routing:refused', decision)]);
    assert.equal(projected.latestDecision?.kind, 'send', `a refused ${decision.decision.kind} is not the latest decision`);
    assert.equal(projected.frontier?.decisionId, 'routing:current');
    assert.deepEqual(projected.frontier?.actions.map(({ label }) => label), ['Draft']);
    const shown = panel(projected);
    assert.ok(shown.includes('<dt>Decision</dt><dd>send</dd>'), shown);
    assert.doesNotMatch(shown, /Refused plan|Refused finish|refused thing/,
      'nothing of the refused decision is shown, and none of its steps reads as queued');
  }

  const onlyRefused = await project([refused('routing:refused', refusedDispatch)]);
  assert.equal(onlyRefused.latestDecision, undefined, 'a refused decision alone leaves no decision to show');
  assert.equal(onlyRefused.frontier, undefined);
  assert.doesNotMatch(panel(onlyRefused), /Why this plan|refused thing/);
});

test('in the planner panel a step the coordinator refused reads as refused, and one whose dispatch you denied as '
  + 'denied, never as queued', async () => {
  const { task, session, database } = planningFixture();
  const step = (actionId: string, objective: string) => ({ actionId, kind: 'create_assignment',
    targetId: target.targetId, objective, artifactIds: [], artifactRevisions: {}, });
  const waiting = step('action:waiting', 'Waiting step');
  const refused = step('action:refused', 'Refused step');
  const denied = step('action:denied', 'Denied step');
  const decision = sent([waiting, refused, denied]);
  // Each step is carried out in a routing run of its own, which records the step and the decision it belongs to.
  const stepRun = (routingRunId: string, payload: Record<string, unknown>): RoutingRunRecord =>
    ({ ...routingRun(routingRunId, 2, undefined), payload });
  const runs = [
    routingRun('routing:current', 2, decision),
    // You allowed this step's dispatch, and the coordinator refused it when it came to carry it out.
    stepRun('routing:approved-step', { action: refused, approvalId: 'dispatch-approval:routing:approved-step' }),
    stepRun('routing:refused-step', { parentDecisionId: 'routing:current', action: refused,
      rejected: 'native target is not eligible: account group does not participate in this workspace' }),
    stepRun('routing:denied-step', { action: denied, approvalId: 'dispatch-approval:routing:denied-step' }),
    stepRun('routing:other-step', { parentDecisionId: 'routing:old', action: waiting, rejected: 'refused' }),
  ];
  const confirmation = (routingRunId: string, action: typeof refused, decided: 'approved' | 'denied') => ({
    version: 1, kind: 'dispatch', approvalId: `dispatch-approval:${routingRunId}`, revision: 2, taskId: task.taskId,
    routingRunId, parentDecisionId: 'routing:current', action, actionDigest: `sha256:${routingRunId}`,
    summary: action.objective,
    display: { operation: 'dispatch:create_assignment', targetLabel: target.targetId },
    decision: decided, createdAt: NOW, decidedAt: NOW,
  });
  const recorded = { ...database, listRoutingRuns: async () => runs, listDispatchConfirmations: async () => [
    confirmation('routing:approved-step', refused, 'approved'), confirmation('routing:denied-step', denied, 'denied'),
  ] } as unknown as CoordinatorDatabase;
  const projected = await taskPlanningProjection(recorded, task, [session], [], [], []);

  assert.deepEqual(projected.frontier?.actions.map(({ label, status, lifecycle }) =>
    [label, status, lifecycle.assignment]), [
    ['Waiting step', 'queued', 'queued'],
    ['Refused step', 'refused', 'refused'],
    ['Denied step', 'denied', 'denied'],
  ], 'no assignment was made for either; a step carried out is not refused, and another decision\'s refused step '
    + 'with the same action id is not this one');
  const shown = renderToStaticMarkup(React.createElement(TechnicalDetailsOpen.Provider, { value: true },
    React.createElement(PlannerPanel, { app: {}, state: { busy: false }, view: { past: false }, docked: true,
      task: { taskId: 'task:one', planning: projected, team: { members: [], roster: [] }, sessions: [],
        progress: { nativeTurnBudget: { remaining: 4, limit: 6 } } } as unknown as ReadResults['task'],
      onClose: () => undefined, onOpen: () => undefined, onPlan: () => undefined })));
  for (const line of ['Waiting step · Queued', 'Refused step · Refused', 'Denied step · Denied']) {
    assert.ok(shown.includes(`<p class="lifecycle-step">${line}</p>`), `${line}: ${shown}`);
  }
});

test('a step that made its assignment reads as its assignment stands, whatever a second run of the same step '
  + 'recorded', async () => {
  const { task, session, assignment, attempt, artifact, database } = planningFixture();
  // A later run of the same step recorded a refusal (a replay records the step's assignment instead); the step ran.
  const second: RoutingRunRecord = { ...routingRun('routing:step', 2), payload: {
    parentDecisionId: 'routing:current', action: { actionId: 'action:one', kind: 'create_assignment' },
    rejected: 'refused by a later check',
  } };
  const runs = [...await database.listRoutingRuns(task.taskId), second];
  const projected = await taskPlanningProjection({ ...database, listRoutingRuns: async () => runs } as
    unknown as CoordinatorDatabase, task, [session], [assignment], [attempt], [artifact]);

  assert.deepEqual(projected.frontier?.actions.map(({ status, lifecycle }) => [status, lifecycle.assignment]),
    [['running', 'running']]);
});

// A deferred step is listed once a route released it and the release was carried out. The routing processor records a
// release it refused as completed with `rejected` (the frontier's checks failed, or a step could not be resolved), and
// such steps are done with, never released again; a release whose frontier authority changed ends stale, and its
// steps are released again.
test('a deferred step shows once its release is carried out, and never from a release refused or gone stale',
  async () => {
    const { task, session, assignment, attempt, artifact, database } = planningFixture();
    const review = { actionId: 'step-2', kind: 'create_assignment', targetId: target.targetId,
      objective: 'Review the draft', artifactIds: [], artifactRevisions: {} };
    const release = (routingRunId: string, state: RoutingRunRecord['state'], recorded: object): RoutingRunRecord =>
      ({ ...routingRun(routingRunId, 2, recorded), state });
    const listed = async (...releases: RoutingRunRecord[]) => {
      const runs = [...await database.listRoutingRuns(task.taskId), ...releases];
      const projected = await taskPlanningProjection({ ...database, listRoutingRuns: async () => runs } as
        unknown as CoordinatorDatabase, task, [session], [assignment], [attempt], [artifact]);
      return projected.frontier?.actions.map(({ label, status }) => [label, status]);
    };
    const stale = release('routing:stale', 'stale', { released: [review], reason: 'frontier authority changed' });

    assert.deepEqual(await listed(release('routing:refused', 'completed', {
      released: [review], rejected: 'step-2: required artifact ref is missing: artifact:brief',
    })), [['Draft', 'running']], 'the steps of a release the frontier refused are not queued');
    assert.deepEqual(await listed(release('routing:unresolved', 'completed', {
      released: [review], unresolved: ['step-3'],
      rejected: 'step-3: input artifact:brief is not a ready file to hand in (superseded)',
    })), [['Draft', 'running']], 'nor those of a release refused because another of its steps cannot be resolved');
    assert.deepEqual(await listed(stale), [['Draft', 'running']], 'nor those of a release gone stale');
    assert.deepEqual(await listed(stale, release('routing:released', 'completed', { released: [review] })),
      [['Draft', 'running'], ['Review the draft', 'queued']], 'released again and carried out, the step shows once');
  });

test('task progress reads as planning while the task\'s router turn holds its chat', () => {
  const task: TaskRecord = {
    agentFolder: '.',
    ...taskAuthority(5), taskId: 'task:one', workspaceId: 'workspace:one', goal: 'Plan', instructionRevision: 1,
    policyRevision: 1, state: 'active', remainingTurnBudget: 5, createdAt: NOW, updatedAt: NOW,
  };
  const planner: NativeSessionRecord = {
    sessionId: 'session:router', controlRevision: 1, purpose: 'router', routerTaskId: task.taskId, requested: target,
    nativeLocator: 'native:router', observedModel: null, observedEffort: null, evidence: 'native_reported',
    workspaceBindingIds: ['workspace:one'], state: 'ready', controllerInstanceId: null, updatedAt: NOW,
  };
  const routerTurn = (taskId: string) =>
    ({ attemptId: 'turn:router', taskId, sessionId: 'session:router', request: { requestKind: 'router' },
      state: { delivery: 'acknowledged', turn: 'running', artifact: 'not_expected' } }) as unknown as NativeTurnRecord;
  const phase = (activeTurns: NativeTurnRecord[]) => taskProgress({
    task, sessions: [], planner, plannerTurn: routerTurn(task.taskId), activeTurns, assignments: [], attempts: [],
    outcomes: [], artifacts: [],
  }).summary.phase;
  assert.equal(phase([routerTurn(task.taskId)]), 'planning');
  assert.equal(phase([routerTurn('task:other')]), 'queued', 'another task\'s router turn plans for that task');
  assert.equal(phase([]), 'queued');
});

test('task progress counts a turn that runs, holding its seat, as work under way', () => {
    const task: TaskRecord = {
      agentFolder: '.',
      ...taskAuthority(5), taskId: 'task:one', workspaceId: 'workspace:one', goal: 'Work', instructionRevision: 1,
      policyRevision: 1, state: 'active', remainingTurnBudget: 5, createdAt: NOW, updatedAt: NOW,
    };
    const session: NativeSessionRecord = {
      sessionId: 'session:one', controlRevision: 1, purpose: 'worker', requested: target, nativeLocator: 'native:one',
      observedModel: null, observedEffort: null, evidence: 'native_reported', workspaceBindingIds: ['workspace:one'],
      state: 'ready', controllerInstanceId: null, updatedAt: NOW,
    };
    const phase = (turn: AttemptRecord['state']['turn']) => {
      const attempt: AttemptRecord = {
        attemptId: 'attempt:one', request: workerRequest('attempt:one', task.taskId, 'assignment:one', 1, 'Work'),
        taskId: task.taskId, sessionId: session.sessionId, transport: 'fake', capacityPoolId: 'pool', policyRevision: 1,
        deliveryFingerprint: 'fingerprint', state: { delivery: 'acknowledged', turn, artifact: 'not_expected' },
        preparedAt: NOW, updatedAt: NOW, resultArtifactIds: [],
      };
      // A turn holds its seat's lease until it reaches its final state.
      return taskProgress({
        task, sessions: [session], activeTurns: turn === 'completed' ? [] : [attempt], assignments: [],
        outcomes: [], artifacts: [], attempts: [attempt],
      }).summary.phase;
    };
    assert.equal(phase('running'), 'working');
    assert.equal(phase('completed'), 'queued');
  });

test('after an instruction revision, an earlier assignment stays in the work items until it finishes', () => {
  const task: TaskRecord = {
    agentFolder: '.',
    ...taskAuthority(5), taskId: 'task:one', workspaceId: 'workspace:one', goal: 'Revise', instructionRevision: 2,
    policyRevision: 1, state: 'active', remainingTurnBudget: 5, createdAt: NOW, updatedAt: NOW,
  };
  const states = ['queued', 'running', 'blocked', 'candidate_ready', 'partial', 'needs_review', 'completed',
    'cancelled', 'failed'] as const;
  const assignments: AssignmentRecord[] = states.map((state) => ({
    ...assignmentAuthority, assignmentId: `assignment:${state}`, taskId: task.taskId, sessionId: null,
    objective: state, deliveryFingerprint: state, instructionRevision: 1, state,
    createdAt: NOW, updatedAt: NOW,
  }));
  const progress = taskProgress({
    task, sessions: [], activeTurns: [], assignments, attempts: [], outcomes: [], artifacts: [],
  });
  assert.deepEqual(progress.workItems.map(({ objective }) => objective).sort(),
    ['blocked', 'candidate_ready', 'needs_review', 'partial', 'queued', 'running']);
});

test('task progress is a bounded deterministic projection of independent lifecycle axes', () => {
  const task: TaskRecord = {
    agentFolder: '.',
    ...taskAuthority(8),
    taskId: 'task:one', workspaceId: 'workspace:one', goal: 'Build', controlRevision: 8,
    instructionRevision: 2, policyRevision: 1, state: 'active', remainingTurnBudget: 5,
    createdAt: NOW, updatedAt: NOW,
  };
  const session: NativeSessionRecord = {
    sessionId: 'session:worker', controlRevision: 4, purpose: 'worker', requested: target,
    nativeLocator: 'native:one', observedModel: null, observedEffort: null,
    evidence: 'native_reported', workspaceBindingIds: ['workspace:one'],
    state: 'ready', controllerInstanceId: 'controller:one', updatedAt: NOW,
  };
  const assignment: AssignmentRecord = {
    ...assignmentAuthority,
    assignmentId: 'assignment:one', taskId: task.taskId, sessionId: session.sessionId,
    objective: 'Verify the candidate', deliveryFingerprint: 'fingerprint', instructionRevision: 2,
    state: 'running', createdAt: NOW, updatedAt: NOW,
  };
  const attempt: AttemptRecord = {
    attemptId: 'attempt:one', request: workerRequest(
      'attempt:one', task.taskId, assignment.assignmentId, 2, assignment.objective,
    ),
    taskId: task.taskId, sessionId: session.sessionId,
    transport: 'fake', capacityPoolId: 'pool', policyRevision: 1,
    deliveryFingerprint: 'fingerprint',
    state: { delivery: 'acknowledged', turn: 'running', artifact: 'pending' },
    preparedAt: NOW, updatedAt: NEWEST, resultArtifactIds: [],
  };
  const progress = taskProgress({
    task, sessions: [session], activeTurns: [],
    assignments: [assignment], attempts: [attempt], outcomes: [], artifacts: [],
    confirmations: [{ decision: 'pending' }], frontierDecisionId: 'routing:current',
  });

  assert.deepEqual(progress.summary, {
    phase: 'waiting', headline: '1 assignment is waiting for approval.',
    activeAssignments: 1, queuedAssignments: 0,
    connectivity: 'current', updatedAt: NEWEST,
  });
  assert.equal(progress.taskId, task.taskId);
  assert.equal(progress.frontierDecisionId, 'routing:current');
  assert.deepEqual(progress.attention, [{ kind: 'approval', count: 1 }]);
  assert.ok(progress.milestones.length <= 20);
  assert.deepEqual(progress.nativeTurnBudget, { remaining: 5, limit: 8 });
  assert.deepEqual(progress.workItems[0]?.lifecycle, {
    delivery: 'acknowledged', turn: 'running', artifact: 'pending',
    assignment: 'running', cancellation: 'not_requested',
  });
  assert.equal(JSON.stringify(progress).includes('percent'), false);
});

test('pending cancellation outranks paused attention while retaining its attention count', () => {
  const task: TaskRecord = {
    agentFolder: '.',
    ...taskAuthority(2),
    taskId: 'task:paused', workspaceId: 'workspace:one', goal: 'Pause safely', controlRevision: 3,
    instructionRevision: 1, policyRevision: 1, state: 'paused', remainingTurnBudget: 2,
    createdAt: NOW, updatedAt: NOW,
  };
  const attempt: AttemptRecord = {
    attemptId: 'attempt:paused-cancel', request: workerRequest(
      'attempt:paused-cancel', task.taskId, 'assignment:paused-cancel', 1, 'Cancel while paused',
    ),
    taskId: task.taskId, sessionId: 'session:one',
    transport: 'fake', capacityPoolId: 'pool', policyRevision: 1,
    deliveryFingerprint: 'fingerprint:paused-cancel',
    state: { delivery: 'acknowledged', turn: 'running', artifact: 'not_expected' },
    cancellation: { requestedAt: NOW, status: 'requested' }, preparedAt: NOW, updatedAt: NOW,
    resultArtifactIds: [],
  };
  const progress = taskProgress({
    task, sessions: [], activeTurns: [], assignments: [], attempts: [attempt], outcomes: [], artifacts: [],
    confirmations: [{ decision: 'pending' }],
  });
  assert.equal(progress.summary.phase, 'stopping');
  assert.deepEqual(progress.attention, [{ kind: 'approval', count: 1 }]);
});

test('stopped progress preserves cancellation and excludes late work from current progress', () => {
  const task: TaskRecord = {
    agentFolder: '.',
    ...taskAuthority(5),
    taskId: 'task:one', workspaceId: 'workspace:one', goal: 'Build', controlRevision: 9,
    instructionRevision: 2, policyRevision: 1, state: 'stopped', remainingTurnBudget: 5,
    createdAt: NOW, updatedAt: '2026-09-20T12:01:00.000Z',
  };
  const assignment: AssignmentRecord = {
    ...assignmentAuthority,
    assignmentId: 'assignment:one', taskId: task.taskId, sessionId: 'session:worker', objective: 'Draft',
    deliveryFingerprint: 'fingerprint', instructionRevision: 1,
    state: 'running', createdAt: NOW, updatedAt: '2026-09-20T12:02:00.000Z',
  };
  const attempt: AttemptRecord = {
    attemptId: 'attempt:one', request: workerRequest(
      'attempt:one', task.taskId, assignment.assignmentId, 1, assignment.objective,
    ),
    taskId: task.taskId, sessionId: 'session:worker',
    transport: 'fake', capacityPoolId: 'pool', policyRevision: 1,
    deliveryFingerprint: 'fingerprint',
    state: { delivery: 'acknowledged', turn: 'running', artifact: 'pending' },
    cancellation: { requestedAt: task.updatedAt, status: 'requested' },
    preparedAt: NOW, updatedAt: task.updatedAt, resultArtifactIds: [],
  };
  const outcome = {
    outcomeId: 'outcome:late', assignmentId: assignment.assignmentId, attemptId: 'attempt:one',
    instructionRevision: 2, reportedStatus: 'completed' as const, conciseFinding: 'Finished after Stop.',
    artifactIds: [], observedAt: '2026-09-20T12:02:00.000Z', disposition: 'late' as const,
  };
  const progress = taskProgress({
    task, sessions: [], activeTurns: [],
    assignments: [assignment], attempts: [attempt], outcomes: [outcome], artifacts: [],
  });

  assert.equal(progress.summary.phase, 'stopping');
  assert.deepEqual(progress.lateOutcomes, [{ outcomeId: 'outcome:late', relevance: 'late' }]);
});

test('active task progress reports an exact-session cancellation as stopping', () => {
  const task: TaskRecord = {
    agentFolder: '.',
    ...taskAuthority(3),
    taskId: 'task:active-cancel', workspaceId: 'workspace:one', goal: 'Cancel one session', controlRevision: 2,
    instructionRevision: 1, policyRevision: 1, state: 'active', remainingTurnBudget: 3,
    createdAt: NOW, updatedAt: NOW,
  };
  const attempt: AttemptRecord = {
    attemptId: 'attempt:active-cancel', request: workerRequest(
      'attempt:active-cancel', task.taskId, 'assignment:active-cancel', 1, 'Work until cancelled',
    ),
    taskId: task.taskId, sessionId: 'session:worker',
    transport: 'fake', capacityPoolId: 'pool', policyRevision: 1,
    deliveryFingerprint: 'fingerprint:active-cancel',
    state: { delivery: 'acknowledged', turn: 'running', artifact: 'not_expected' },
    cancellation: { requestedAt: NOW, status: 'requested' }, preparedAt: NOW, updatedAt: NOW,
    resultArtifactIds: [],
  };
  const progress = taskProgress({
    task, sessions: [], activeTurns: [],
    assignments: [], attempts: [attempt], outcomes: [], artifacts: [],
  });

  assert.equal(progress.summary.phase, 'stopping');
  assert.equal(progress.summary.headline, 'Native cancellation is still pending.');
});

test('a task paused with its native turn budget spent says so and where to extend it', () => {
  const task: TaskRecord = {
    agentFolder: '.',
    ...taskAuthority(6),
    taskId: 'task:spent', workspaceId: 'workspace:one', goal: 'Out of turns', controlRevision: 2,
    instructionRevision: 1, policyRevision: 1, state: 'paused', pauseReason: 'task turn budget is exhausted',
    remainingTurnBudget: 0, createdAt: NOW, updatedAt: NOW,
  };
  const assignment: AssignmentRecord = {
    assignmentId: 'assignment:spent', taskId: task.taskId, sessionId: 'session:worker', objective: 'Left running',
    deliveryFingerprint: 'fingerprint:spent', instructionRevision: 1,
    planning: { decisionId: 'routing:spent', actionId: 'action:spent' },
    state: 'running', createdAt: NOW, updatedAt: NOW,
  };
  const progress = taskProgress({
    task, sessions: [], activeTurns: [],
    assignments: [assignment], attempts: [], outcomes: [], artifacts: [],
  });

  // Resume alone cannot continue it: a pause keeps the counters, so the owner extends the budget instead. That says
  // more than the pause's own reason, so it is shown in its place.
  assert.equal(progress.summary.phase, 'paused');
  assert.equal(progress.summary.headline,
    'Task is paused: its native turn budget is spent. Raise Native turn budget in Task planning to continue.');
});

test('a paused task\'s headline names why it paused', () => {
  const task: TaskRecord = {
    agentFolder: '.',
    ...taskAuthority(6),
    taskId: 'task:paused', workspaceId: 'workspace:one', goal: 'Route it', controlRevision: 2,
    instructionRevision: 1, policyRevision: 1, state: 'paused', pauseReason: 'the browser extension is not connected',
    remainingTurnBudget: 4, createdAt: NOW, updatedAt: NEWEST,
  };
  const progress = taskProgress({
    task, sessions: [], activeTurns: [], assignments: [], attempts: [], outcomes: [], artifacts: [],
  });

  assert.equal(progress.summary.headline, 'Task is paused: the browser extension is not connected');
});

test('blocked assignments are not reported as active work', () => {
  const task: TaskRecord = {
    agentFolder: '.',
    ...taskAuthority(6),
    taskId: 'task:blocked', workspaceId: 'workspace:one', goal: 'Refresh', controlRevision: 2,
    instructionRevision: 1, policyRevision: 1, state: 'active', remainingTurnBudget: 4,
    createdAt: NOW, updatedAt: NOW,
  };
  const blocked = (id: string): AssignmentRecord => ({
    assignmentId: id, taskId: task.taskId, sessionId: `session:${id}`, objective: 'Could not open',
    deliveryFingerprint: `fingerprint:${id}`, instructionRevision: 1,
    planning: { decisionId: 'routing:blocked', actionId: `action:${id}` },
    state: 'blocked', createdAt: NOW, updatedAt: NOW,
  });
  const progress = taskProgress({
    task, sessions: [], activeTurns: [], assignments: [blocked('assignment:a'), blocked('assignment:b')], attempts: [],
    outcomes: [], artifacts: [],
  });

  // A blocked assignment can receive no native work, so the router gives it no slot either.
  assert.equal(progress.summary.activeAssignments, 0);
  assert.notEqual(progress.summary.phase, 'working');
  assert.doesNotMatch(progress.summary.headline, /active assignment/);
});

test('task progress reads connectivity from its sessions and bounds milestones to the newest twenty', () => {
  const task: TaskRecord = {
    agentFolder: '.',
    ...taskAuthority(2),
    taskId: 'task:bounded', workspaceId: 'workspace:one', goal: 'Bound progress', controlRevision: 3,
    instructionRevision: 1, policyRevision: 2, state: 'active', remainingTurnBudget: 2,
    createdAt: '2026-09-20T10:00:00.000Z', updatedAt: '2026-09-20T10:00:00.000Z',
  };
  const assignments = Array.from({ length: 25 }, (_, index): AssignmentRecord => ({
    ...assignmentAuthority,
    assignmentId: `assignment:${String(index).padStart(2, '0')}`,
    taskId: task.taskId,
    sessionId: null,
    objective: `Work ${index}`,
    deliveryFingerprint: `fingerprint:${index}`,
    instructionRevision: 1,
    state: index === 24 ? 'running' : 'completed',
    createdAt: `2026-09-20T10:${String(index).padStart(2, '0')}:00.000Z`,
    updatedAt: `2026-09-20T10:${String(index).padStart(2, '0')}:00.000Z`,
  }));
  const disconnected: NativeSessionRecord = {
    sessionId: 'session:disconnected', controlRevision: 1, purpose: 'worker', requested: target,
    nativeLocator: 'native:disconnected',
    observedModel: null, observedEffort: null, evidence: 'native_reported',
    workspaceBindingIds: ['workspace:one'],
    state: 'disconnected', controllerInstanceId: null, updatedAt: '2026-09-20T10:30:00.000Z',
  };

  const progress = taskProgress({
    task, sessions: [disconnected], activeTurns: [], assignments, attempts: [], outcomes: [], artifacts: [],
  });

  assert.equal(progress.summary.connectivity, 'disconnected');
  assert.equal(progress.milestones.length, 20);
  assert.equal(progress.milestones[0]?.id, 'connection:session:disconnected');
  assert.equal(progress.milestones.at(-1)?.id, 'assignment:assignment:06');
  assert.deepEqual(progress.attention, [], 'connectivity says the session is lost; the owner is asked nothing');
});

test('queued session input is visible as queued work and becomes working after native delivery starts', () => {
  const task: TaskRecord = {
    agentFolder: '.',
    ...taskAuthority(2),
    taskId: 'task:input', workspaceId: 'workspace:one', goal: 'Continue', controlRevision: 1,
    instructionRevision: 1, policyRevision: 1, state: 'active', remainingTurnBudget: 2,
    createdAt: NOW, updatedAt: NOW,
  };
  const input: SessionInputRecord = {
    inputId: 'input:queue', taskId: task.taskId, sessionId: 'session:one', mode: 'queue',
    expectedSessionRevision: 1, state: 'queued', content: 'Follow up at the next turn boundary.',
    createdAt: NOW, updatedAt: NOW,
  };
  const session: NativeSessionRecord = {
    sessionId: 'session:one', controlRevision: 1, purpose: 'worker', requested: target, nativeLocator: 'native:one',
    observedModel: null, observedEffort: null, evidence: 'native_reported', workspaceBindingIds: ['workspace:one'],
    state: 'ready', controllerInstanceId: null, updatedAt: NOW,
  };
  const turn = { attemptId: 'turn:input', taskId: task.taskId, sessionId: session.sessionId,
    request: { requestKind: 'session_input' },
    state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' },
  } as unknown as NativeTurnRecord;
  const project = (activeTurns: NativeTurnRecord[]) => taskProgress({
    task, sessions: [session], activeTurns, assignments: [], attempts: [], outcomes: [], artifacts: [],
    sessionInputs: [input],
  });

  assert.equal(project([]).summary.phase, 'queued');
  // Preparation holds capacity, but the native surface has not received the input yet.
  input.state = 'started';
  assert.equal(project([turn]).summary.phase, 'waiting');
  turn.state = { delivery: 'acknowledged', turn: 'running', artifact: 'not_expected' };
  assert.equal(project([turn]).summary.phase, 'working');
});

test('planning projection fails closed when the task planning policy is unavailable', async () => {
  const task: TaskRecord = {
    agentFolder: '.',
    ...taskAuthority(5),
    taskId: 'task:one', workspaceId: 'workspace:one', goal: 'Build', instructionRevision: 1,
    policyRevision: 1, state: 'active', remainingTurnBudget: 5,
    createdAt: NOW, updatedAt: NOW,
  };
  const database = {
    readPolicy: async () => null,
    listDispatchConfirmations: async () => [],
    listRoutingRuns: async () => [],
  } as unknown as CoordinatorDatabase;

  await assert.rejects(
    () => taskPlanningProjection(database, task, [], [], [], []),
    /task planning policy is unavailable/,
  );
});

test('the planner explanation reads the task\'s own planner pin, not the policy\'s router selection', async () => {
  const { task, session, database } = planningFixture();
  const router: NativeSessionRecord = {
    ...session, sessionId: 'session:router', purpose: 'router', routerTaskId: task.taskId,
    state: 'ready',
  };
  const other = { ...target.key, modelId: 'other-model' };
  const explain = async (planner: typeof other | null) => {
    const projected = await taskPlanningProjection(
      database, { ...task, planningPreferences: { ...task.planningPreferences, planner } }, [], [], [], [], router,
    );
    return [projected.planner?.selectionExplanation, projected.planner?.pinnedUnavailable];
  };

  assert.deepEqual(await explain(target.key), ['Chosen for this task.', false], 'the task\'s own planner decides');
  assert.deepEqual(await explain(other),
    ['This is not the planner chosen for this task; the next planning step uses that one, or pauses.', true]);
  assert.deepEqual(await explain(null),
    ['No planner is chosen for this task now; the next planning step will pause.', true]);
});

test('the planner\'s plan is projected with its instruction, kept through a decision without one, stale once a newer '
  + 'instruction exists, and the panel shows it', async () => {
    const policy = createDefaultPolicy();
    const task: TaskRecord = {
      agentFolder: '.',
      ...taskAuthority(5), taskId: 'task:one', workspaceId: 'workspace:one', goal: 'Build', instructionRevision: 2,
      policyRevision: 1, state: 'active', remainingTurnBudget: 5, createdAt: NOW, updatedAt: NOW,
    };
    const ask = (plan: string) =>
      ({ decision: { kind: 'ask', question: 'Which region?', plan } });
    const plan = '## Understanding\nA build for one region.\n## Next\nAsk which region.';
    const refused = routingRun('routing:two', 2, ask('REFUSED PLAN'));
    // A later decision acted on without a plan leaves the plan as it was.
    const planless = routingRun('routing:planless', 1,
      { decision: { kind: 'ask', question: 'Any deadline?' } });
    const runs = [
      routingRun('routing:one', 1, ask(plan)), planless,
      { ...refused, payload: { ...refused.payload, rejected: 'no' } },
    ];
    const project = (routed: RoutingRunRecord[], at: TaskRecord) => taskPlanningProjection({
      readPolicy: async () => ({ revision: 1, policy }), listRoutingRuns: async () => routed,
      listDispatchConfirmations: async () => [],
    } as unknown as CoordinatorDatabase, at, [], [], [], []);

    const stale = await project(runs, task);
    assert.deepEqual(stale.plan, { text: plan, instructionRevision: 1, stale: true });
    const current = await project(runs, { ...task, instructionRevision: 1 });
    assert.deepEqual(current.plan, { text: plan, instructionRevision: 1, stale: false });
    const none = await project([], task);
    assert.equal(none.plan, undefined);

    const panel = (planning: ReadResults['task']['planning']) => renderToStaticMarkup(React.createElement(
      PlannerPanel, {
        app: {}, state: { busy: false }, view: { past: false }, docked: true,
        task: { taskId: 'task:one', planning, team: { members: [], roster: [] }, sessions: [],
          progress: { nativeTurnBudget: { remaining: 4, limit: 6 } } } as unknown as ReadResults['task'],
        onClose: () => undefined, onOpen: () => undefined, onPlan: () => undefined,
      }));
    const shown = panel(current);
    assert.ok(shown.includes('<h3>Understanding and plan</h3><p class="muted">For your message 1</p>'), shown);
    assert.match(shown, /<h2>Understanding<\/h2>\s*<p>A build for one region\.<\/p>\s*<h2>Next<\/h2>/, 'as Markdown');
    assert.ok(panel(stale).includes('<p class="muted">Out of date: written before your message 2</p>'));
    assert.doesNotMatch(panel(none), /Understanding and plan/);
  });

test('a frontier action shows the exact input revisions it pinned', async () => {
  const policy = createDefaultPolicy();
  const task: TaskRecord = {
    agentFolder: '.',
    ...taskAuthority(5),
    taskId: 'task:one', workspaceId: 'workspace:one', goal: 'Review', instructionRevision: 2,
    policyRevision: 1, state: 'active', remainingTurnBudget: 5,
    createdAt: NOW, updatedAt: NOW,
  };
  const artifact: ArtifactRef = {
    artifactId: 'artifact:one', workspaceId: 'workspace:one', relativePath: 'draft.md',
    readiness: 'ready', revisionHash: 'rev-current',
    producerAssignmentId: 'assignment:producer', provenance: 'native_write', accessMethod: 'live',
  };
  const reviewDecision = (pinnedRevision: string) => (sent([{
      actionId: 'action:review', kind: 'create_assignment', targetId: target.targetId,
      objective: 'Review draft', artifactIds: ['artifact:one'],
      artifactRevisions: { 'artifact:one': pinnedRevision },
    }]));
  const databaseFor = (pinnedRevision: string) => ({
    readPolicy: async () => ({ revision: 1, policy }),
    listDispatchConfirmations: async () => [],
    listRoutingRuns: async () => [routingRun('routing:current', 2, reviewDecision(pinnedRevision))],
  } as unknown as CoordinatorDatabase);

  const current = await taskPlanningProjection(databaseFor('rev-current'), task, [], [], [], [artifact]);
  assert.deepEqual(current.frontier?.actions[0]?.inputArtifacts, [{ artifactId: 'artifact:one', revisionHash: 'rev-current' }]);

});

test('latest decision explains its targets: the offered options in order with the chosen ones, and the unavailable ones', async () => {
  const policy = createDefaultPolicy();
  const task: TaskRecord = {
    agentFolder: '.',
    ...taskAuthority(5),
    taskId: 'task:one', workspaceId: 'workspace:one', goal: 'Draft and check', instructionRevision: 2,
    policyRevision: 1, state: 'active', remainingTurnBudget: 5,
    createdAt: NOW, updatedAt: NOW,
  };
  const catalogTarget = (name: string) => ({
    targetId: `surface:${name}#high`, surfaceId: `surface:${name}`,
    key: { providerId: `provider-${name}`, accountBindingId: 'account', nativeModeId: 'work', modelId: `model-${name}`, effortId: 'high' },
  });
  const [drafter, checker, idle] = [catalogTarget('drafter'), catalogTarget('checker'), catalogTarget('idle')];
  const session: NativeSessionRecord = {
    sessionId: 'session:checker', controlRevision: 1, purpose: 'worker', requested: checker,
    nativeLocator: 'native:checker', observedModel: null, observedEffort: null, evidence: 'native_reported',
    workspaceBindingIds: ['workspace:one'], state: 'ready',
    controllerInstanceId: 'controller:one', updatedAt: NOW,
  };
  const decision = sent([
      { actionId: 'action:draft', kind: 'create_assignment', targetId: drafter.targetId, objective: 'Draft',
        artifactIds: [], artifactRevisions: {}, },
      { actionId: 'action:check', kind: 'continue_session', sessionId: session.sessionId, instruction: 'Check',
        artifactIds: [], artifactRevisions: {}, },
    ]);
  const targets = {
    offered: [idle, drafter, checker],
    unavailable: [{
      targetId: 'surface:spent#high', key: catalogTarget('spent').key, reason: 'reported exhausted',
      until: '2026-09-20T16:00:00.000Z',
    }],
  };
  const databaseWith = (payload: Record<string, unknown>) => ({
    readPolicy: async () => ({ revision: 1, policy }),
    listDispatchConfirmations: async () => [],
    listRoutingRuns: async () => [{ ...routingRun('routing:current', 2, decision), payload }],
  } as unknown as CoordinatorDatabase);

  const planning = await taskPlanningProjection(databaseWith({ ...decision, targets }), task, [session], [], [], []);
  // Each row carries the target's identity, so no reader parses a target id back into one.
  const identity = (name: string) => ({
    targetId: `surface:${name}#high`, displayName: `provider-${name} work`, providerId: `provider-${name}`,
    accountGroup: { id: 'account', label: 'Account' },
    accountBindingId: 'account', nativeModeId: 'work', modelId: `model-${name}`, effortId: 'high',
    observedModel: null, observedEffort: null,
  });
  assert.deepEqual(planning.latestDecision?.targets, {
    offered: [
      { identity: identity('idle'), surfaceId: 'surface:idle', chosen: false },
      { identity: identity('drafter'), surfaceId: 'surface:drafter', chosen: true },
      { identity: identity('checker'), surfaceId: 'surface:checker', chosen: true },
    ],
    // The router was shown an unavailable option's key, not its surface.
    unavailable: [{ identity: identity('spent'), reason: 'reported exhausted', until: '2026-09-20T16:00:00.000Z' }],
  }, 'a session continued on a target marks that target chosen too');

  const unrecorded = await taskPlanningProjection(databaseWith(decision), task, [session], [], [], []);
  assert.equal(unrecorded.latestDecision?.kind, 'send');
  assert.equal(unrecorded.latestDecision?.targets, undefined, 'a run that showed its router no options explains none');
  await assert.rejects(taskPlanningProjection(
    databaseWith({ ...decision, targets: { ...targets, omitted: 2 } }), task, [session], [], [], [],
  ), /routing run targets\.omitted is not recognized/, 'malformed stored evidence is refused, never shown');
});

test('the planner, the frontier and the latest decision name each target as one seat identity', async () => {
  const { task, session, assignment, attempt, artifact, database } = planningFixture();
  const router: NativeSessionRecord = {
    ...session, sessionId: 'session:router', purpose: 'router', routerTaskId: task.taskId, observedModel: null,
    observedEffort: null, observedAccountAlias: 'Personal',
  };
  const planned = { ...task, planningPreferences: { ...task.planningPreferences, planner: router.requested.key } };
  const projected = await taskPlanningProjection(
    database, planned, [session], [assignment], [attempt], [artifact], router,
  );
  const identity = {
    targetId: 'target:one', displayName: 'provider work', providerId: 'provider', accountBindingId: 'account',
    accountGroup: { id: 'account', label: 'Account' },
    nativeModeId: 'work', modelId: 'model', effortId: 'high',
  };
  assert.deepEqual(projected.planner, {
    sessionId: 'session:router',
    revision: 1,
    identity: { ...identity, accountAlias: 'Personal', observedModel: null, observedEffort: null },
    selectionExplanation: 'Chosen for this task.',
    pinnedUnavailable: false,
  });
  assert.deepEqual(projected.frontier?.actions[0]?.target,
    { ...identity, observedModel: 'observed-model', observedEffort: 'medium' });

  const offered = { ...target, targetId: 'surface:one#high' };
  const decision = sent([{ actionId: 'action:draft', kind: 'create_assignment', targetId: offered.targetId,
      objective: 'Draft', artifactIds: [], artifactRevisions: {}, }]);
  const unseated = await taskPlanningProjection({
    ...database,
    listDispatchConfirmations: async () => [],
    listRoutingRuns: async () => [{ ...routingRun('routing:current', 2, decision), payload: {
      ...decision, targets: { offered: [offered], unavailable: [{ targetId: 'surface:spent#high',
        key: { ...target.key, modelId: 'spent' }, reason: 'reported exhausted', until: null }] },
    } }],
  } as unknown as CoordinatorDatabase, task, [], [], [], []);
  const shown = { ...identity, targetId: offered.targetId, observedModel: null, observedEffort: null };
  assert.deepEqual(unseated.frontier?.actions[0]?.target, shown,
    'an action not yet on a session names the target the router was shown');
  assert.deepEqual(unseated.latestDecision?.targets, {
    offered: [{ identity: shown, surfaceId: 'surface:one', chosen: true }],
    unavailable: [{ identity: { ...shown, targetId: 'surface:spent#high', modelId: 'spent' },
      reason: 'reported exhausted', until: null }],
  });
});

test('the planner carries its chat\'s revision, and its conversation URL only while that is on its provider\'s own '
  + 'site, by the rule every session summary reads', async () => {
  const { task, session, database } = planningFixture();
  const router = (nativeLocator: string): NativeSessionRecord => ({
    ...session, sessionId: 'session:router', purpose: 'router', routerTaskId: task.taskId, controlRevision: 7,
    requested: { ...target, key: { ...target.key, providerId: 'openai' } }, nativeLocator,
  });
  const planner = async (locator: string) =>
    (await taskPlanningProjection(database, task, [], [], [], [], router(locator))).planner;

  const own = await planner('https://chatgpt.com/c/7f3a');
  assert.equal(own?.revision, 7, 'the revision the privileged open checks');
  assert.equal(own?.nativeUrl, 'https://chatgpt.com/c/7f3a');
  for (const locator of ['https://example.com/c/7f3a', 'http://chatgpt.com/c/7f3a', 'native:one']) {
    const shown = await planner(locator);
    assert.equal(shown?.revision, 7);
    assert.equal(shown?.nativeUrl, undefined, `${locator} is not opened from the planner panel`);
  }
});

// A send run records the planner's decision beside the actions its steps resolved to.
function sent(actions: readonly Record<string, unknown>[], extra: Record<string, unknown> = {}) {
  const steps = actions.map((action) => ({ to: action.targetId ?? action.sessionId,
    instruction: action.objective ?? action.instruction ?? 'Stop.' }));
  return { decision: { kind: 'send', steps, ...extra }, actionIds: actions.map(({ actionId }) => actionId), actions };
}

function routingRun(routingRunId: string, inputRevision: number, recorded: object = {}): RoutingRunRecord {
  return { routingRunId, taskId: 'task:one', state: 'completed', inputRevision, policyRevision: 1,
    payload: { ...recorded }, createdAt: NOW, updatedAt: NOW };
}

test('subscription resources show the binding window of workspace accounts, aging records as the planner does', () => {
  const workspace = { workspaceId: 'workspace:one', accountParticipation: [{ accountBindingId: 'account', accountGroupId: 'account' }] } as never;
  const base = {
    providerId: 'provider', accountBindingId: 'account', quotaScopeId: 'account', quotaPoolId: 'provider/mode', surfaceIds: ['surface:one'] as string[], revision: 1,
    planLabel: 'Plus', source: 'native_control_protocol', confidence: 'reported', interactionImpact: 'out_of_band',
  } as const;
  const records: SubscriptionResourceRecord[] = [
    { ...base, resourceId: 'resource:weekly', state: 'fresh', ordinaryUsageAllowed: true, observedAt: NOW,
      expiresAt: NEWEST, windows: [
        { windowId: 'five-hour', usedPercent: 40, resetsAt: '2026-09-20T14:00:00.000Z', durationMinutes: 300 },
        { windowId: 'weekly', usedPercent: 88, resetsAt: '2026-09-22T12:00:00.000Z', durationMinutes: 10_080,
          anchor: { usedPercent: 60, observedAt: '2026-09-20T00:00:00.000Z' } },
      ] },
    { ...base, resourceId: 'resource:reset', state: 'fresh', ordinaryUsageAllowed: true, observedAt: NOW, expiresAt: NEWEST,
      windows: [{ windowId: 'five-hour', usedPercent: 97, resetsAt: '2026-09-20T11:00:00.000Z', durationMinutes: 300 }] },
    { ...base, resourceId: 'resource:blocked', state: 'fresh', ordinaryUsageAllowed: false, observedAt: NOW,
      expiresAt: '2026-09-20T11:30:00.000Z', windows: [] },
    { ...base, accountBindingId: 'account:foreign', surfaceIds: ['surface:foreign'], resourceId: 'resource:foreign', state: 'unknown',
      ordinaryUsageAllowed: null, observedAt: NOW, windows: [] },
  ];
  const projection = subscriptionResourceProjection(workspace, 7, records, [
    { surfaceId: 'surface:one', providerId: 'provider', accountBindingId: 'account', nativeModeId: 'mode' },
  ], NOW);

  assert.deepEqual(projection.items.map(({ resourceId }) => resourceId), ['resource:weekly', 'resource:reset', 'resource:blocked']);
  const [weekly, reset] = projection.items;
  assert.equal(weekly!.remainingPercent, 12);
  assert.deepEqual(weekly!.binding, {
    windowId: 'weekly', kind: 'weekly', resetsAt: '2026-09-22T12:00:00.000Z',
  });
  assert.equal(reset!.state, 'stale', 'a window that has reset leaves the record stale');
  assert.equal(reset!.remainingPercent, null, 'usage from a window that has reset says nothing about the current window');
  assert.equal(reset!.binding, undefined);
});

test('an allowance item shows what is left as the planner is shown it: no share while a window has reset, and out of '
  + 'usage while a known window is used up', () => {
  const workspace = { workspaceId: 'workspace:one', accountParticipation: [{ accountBindingId: 'account', accountGroupId: 'account' }] } as never;
  const weekly = (usedPercent: number): SubscriptionResourceRecord => ({
    providerId: 'provider', accountBindingId: 'account', quotaScopeId: 'account', quotaPoolId: 'provider/mode',
    surfaceIds: ['surface:one'], revision: 1, planLabel: 'Plus', source: 'native_control_protocol', confidence: 'reported',
    interactionImpact: 'out_of_band', resourceId: `resource:${usedPercent}`, state: 'fresh', ordinaryUsageAllowed: true,
    observedAt: NOW, expiresAt: NEWEST, windows: [
      { windowId: 'five-hour', usedPercent: 97, resetsAt: '2026-09-20T11:00:00.000Z', durationMinutes: 300 },
      { windowId: 'weekly', usedPercent, resetsAt: '2026-09-22T12:00:00.000Z', durationMinutes: 10_080 },
    ],
  });
  const [partly, spent] = subscriptionResourceProjection(workspace, 7, [weekly(60), weekly(100)], [
    { surfaceId: 'surface:one', providerId: 'provider', accountBindingId: 'account', nativeModeId: 'mode' },
  ], NOW).items;

  // The planner's allowance for a target this record covers has no share: the reset window's usage is unknown.
  assert.equal(partly!.remainingPercent, null, 'no share the planner is not shown');
  assert.equal(partly!.binding, undefined, 'and no window bounding it');
  const card = (item: typeof partly) => allowanceView({ ...item!, targets: [] }, NOW);
  assert.equal(card(partly).amount, undefined);
  assert.match(card(spent).state ?? '', /^Out of usage/, 'a used-up window reads Out of usage, as main blocks it');
});
