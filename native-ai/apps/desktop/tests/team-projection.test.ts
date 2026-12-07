import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeTurnRecord } from '@native-ai/coordinator';
import { catalogTargetId, createWorkerTurnRequest } from '@native-ai/shared';
import type {
  ArtifactRef,
  AssignmentRecord,
  AttemptRecord,
  NativeSessionRecord,
  ResolvedTarget,
} from '@native-ai/shared';

import { targetIdentity } from '../main/coordinator/seat-identity.ts';
import { sessionSummary } from '../main/coordinator/task-summary-projections.ts';
import { TEAM_TIMELINE_LIMIT, taskTeamProjection } from '../main/coordinator/team-projection.ts';

const T = (minute: number) => `2026-10-05T12:${String(minute).padStart(2, '0')}:00.000Z`;

function target(surfaceId: string, providerId: string, nativeModeId: string, modelId: string): ResolvedTarget {
  return {
    targetId: catalogTargetId(surfaceId, 'high'), surfaceId,
    key: { providerId, accountBindingId: `account:${providerId}`, nativeModeId, modelId, effortId: 'high' },
  };
}

const PLANNER = target('surface:chatgpt', 'openai', 'chat', 'gpt-6');
const COWORK = target('surface:cowork', 'anthropic', 'cowork', 'claude-opus');
const RESEARCH = target('surface:research', 'google', 'deep_research', 'gemini-pro');
const CODEX = target('surface:codex', 'openai', 'coding_agent', 'gpt-6-codex');
const LOST = target('surface:grok', 'xai', 'chat', 'grok-5');
const BENCH = target('surface:kimi', 'moonshot', 'chat', 'kimi-k3');

function session(sessionId: string, requested: ResolvedTarget, state: NativeSessionRecord['state'],
  purpose: NativeSessionRecord['purpose'] = 'worker'): NativeSessionRecord {
  return {
    sessionId, controlRevision: 1, purpose, requested, nativeLocator: sessionId,
    observedModel: requested.key.modelId, observedEffort: 'high', evidence: 'native_reported',
    workspaceBindingIds: ['workspace:one'], state,
    controllerInstanceId: null, updatedAt: T(0),
  };
}

function assignment(assignmentId: string, sessionId: string | null, state: AssignmentRecord['state'],
  createdAt: string, updatedAt = createdAt): AssignmentRecord {
  return {
    assignmentId, taskId: 'task:one', sessionId, objective: `Objective of ${assignmentId}`,
    deliveryFingerprint: assignmentId, instructionRevision: 1,
    planning: { decisionId: 'routing:one', actionId: assignmentId },
    state, createdAt, updatedAt,
  };
}

function attempt(attemptId: string, owner: AssignmentRecord, state: AttemptRecord['state'],
  inputArtifactRevisions: Record<string, string>, preparedAt: string): AttemptRecord {
  return {
    attemptId,
    request: createWorkerTurnRequest({
      agentFolder: '.',
      attemptId, taskId: 'task:one', assignmentId: owner.assignmentId, instructionRevision: 1,
      objective: owner.objective,
      instructions: [{ instructionId: 'instruction:1', revision: 1, text: owner.objective,
        createdAt: '2026-11-04T00:00:00.000Z' }],
      inputArtifactIds: Object.keys(inputArtifactRevisions), inputArtifactRevisions,
      taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
    }),
    taskId: 'task:one', sessionId: owner.sessionId!,
    transport: 'fake', capacityPoolId: 'pool', policyRevision: 1,
    deliveryFingerprint: owner.assignmentId, state, preparedAt,
    ...(state.delivery === 'acknowledged' ? { acknowledgedAt: preparedAt } : {}),
    updatedAt: preparedAt, resultArtifactIds: [],
  };
}

const DONE = { delivery: 'acknowledged', turn: 'completed', artifact: 'ready' } as const;
/** The task the team works for. */
const TASK = { taskId: 'task:one', state: 'active' } as const;

/** The turn holding session `sessionId` now: a copy of `turn` named as its own. */
function activeTurn(turn: AttemptRecord, sessionId: string, attemptId = turn.attemptId): NativeTurnRecord {
  return { ...turn, attemptId, sessionId };
}

function teamFixture() {
  const planner = session('session:planner', PLANNER, 'ready', 'router');
  const sessions = [
    session('session:cowork', COWORK, 'ready'),
    session('session:research', RESEARCH, 'ready'),
    session('session:codex', CODEX, 'ready'),
    session('session:lost', LOST, 'disconnected'),
  ];
  const draft = assignment('assignment:draft', 'session:cowork', 'completed', T(1), T(4));
  const check = assignment('assignment:check', 'session:research', 'running', T(5));
  const review = assignment('assignment:review', 'session:codex', 'running', T(6));
  const lost = assignment('assignment:lost', 'session:lost', 'running', T(7));
  const queued = assignment('assignment:queued', null, 'queued', T(8));
  const attempts = [
    attempt('attempt:draft', draft, DONE, { 'artifact:notes': 'sha256:notes' }, T(2)),
    attempt('attempt:check', check,
      { delivery: 'acknowledged', turn: 'running', artifact: 'pending' }, { 'artifact:brief': 'sha256:v2' }, T(5)),
    attempt('attempt:review', review,
      { delivery: 'unknown', turn: 'unknown', artifact: 'pending' }, { 'artifact:brief:v1': 'sha256:v1' }, T(6)),
    attempt('attempt:lost', lost,
      { delivery: 'acknowledged', turn: 'running', artifact: 'pending' }, {}, T(7)),
  ];
  const artifacts: ArtifactRef[] = [
    { artifactId: 'artifact:notes', workspaceId: 'workspace:one', relativePath: 'notes.md',
      revisionHash: 'sha256:notes', readiness: 'ready', provenance: 'user_supplied', accessMethod: 'live' },
    // Each revision of a file is its own record; the store marks the earlier one superseded.
    { artifactId: 'artifact:brief:v1', workspaceId: 'workspace:one', relativePath: 'brief.md',
      revisionHash: 'sha256:v1', readiness: 'superseded', provenance: 'native_write', accessMethod: 'live',
      producerAttemptId: 'attempt:draft', producerAssignmentId: 'assignment:draft', sourceTimestamp: T(2) },
    { artifactId: 'artifact:brief', workspaceId: 'workspace:one', relativePath: 'brief.md',
      revisionHash: 'sha256:v2', readiness: 'ready', provenance: 'native_write', accessMethod: 'live',
      producerAttemptId: 'attempt:draft', producerAssignmentId: 'assignment:draft', sourceTimestamp: T(3) },
  ];
  const offered = (shown: ResolvedTarget) =>
    ({ identity: targetIdentity(shown), surfaceId: shown.surfaceId, chosen: false });
  const targets = {
    offered: [offered(COWORK), offered(BENCH)],
    unavailable: [{ identity: targetIdentity(CODEX), reason: 'capacity_exhausted', until: T(30) }],
  };
  // The planner's router turn runs, and so does the research seat's turn.
  const activeTurns = [
    activeTurn(attempts[2]!, 'session:planner', 'turn:planner'), activeTurn(attempts[1]!, 'session:research'),
  ];
  return {
    task: TASK, sessions, planner, activeTurns, assignments: [draft, check, review, lost, queued], attempts, artifacts,
    targets,
  };
}

test('team members carry product names and honest activity with lost seats taking precedence', () => {
  const fixture = teamFixture();
  const team = taskTeamProjection(fixture);
  const bySession = new Map(team.members.map((member) => [member.sessionId, member]));
  assert.deepEqual(team.members.map(({ identity, role, activity }) => [identity.displayName, role, activity]), [
    ['ChatGPT', 'planner', 'planning'],
    ['Claude Cowork', 'worker', 'done'],
    ['Gemini Deep Research', 'worker', 'working'],
    ['Codex', 'worker', 'uncertain'],
    ['Grok', 'worker', 'disconnected'],
  ]);
  assert.deepEqual(bySession.get('session:cowork')?.assignments, { total: 1, active: 0, completed: 1 });
  assert.equal(bySession.get('session:codex')?.current?.objective,
    fixture.assignments.find(({ sessionId }) => sessionId === 'session:codex')!.objective);
  assert.equal(bySession.get('session:cowork')?.joinedAt, T(1));
  assert.deepEqual(team.waiting.map(({ assignmentId }) => assignmentId), ['assignment:queued']);
});

test('a seat whose session now runs another task\'s turn shows this task\'s own finished work, not that turn', () => {
  const fixture = teamFixture();
  const [draft] = fixture.attempts;
  const another = [...fixture.activeTurns,
    { ...activeTurn(draft!, 'session:cowork', 'attempt:another-task'), taskId: 'task:other' }];
  const team = taskTeamProjection({ ...fixture, activeTurns: another });
  assert.equal(team.members.find(({ sessionId }) => sessionId === 'session:cowork')?.activity, 'done');
  const own = [...fixture.activeTurns, activeTurn(draft!, 'session:cowork')];
  assert.equal(taskTeamProjection({ ...fixture, activeTurns: own }).members
    .find(({ sessionId }) => sessionId === 'session:cowork')?.activity, 'working');
});

test('a seat whose latest assignment ended reads finished or failed, and one with nothing more reads idle', () => {
  const seat = session('session:codex', CODEX, 'ready');
  const activity = (...assignments: AssignmentRecord[]) => taskTeamProjection({
    task: TASK, sessions: [seat], activeTurns: [], assignments, attempts: [], artifacts: [],
  }).members[0]?.activity;
  const done = assignment('assignment:done', 'session:codex', 'completed', T(1), T(2));
  const failed = assignment('assignment:failed', 'session:codex', 'failed', T(3), T(4));
  const cancelled = assignment('assignment:cancelled', 'session:codex', 'cancelled', T(5), T(6));
  assert.equal(activity(done), 'done');
  assert.equal(activity(done, failed), 'failed', 'the latest assignment decides');
  assert.equal(activity(failed, cancelled), 'idle', 'a cancelled step is neither finished nor failed');
  assert.equal(activity(), 'idle');
});

test('a collected candidate reply shows the finished native turn without claiming the assignment goal succeeded', () => {
  const fixture = teamFixture();
  const draft = fixture.assignments.find(({ assignmentId }) => assignmentId === 'assignment:draft')!;
  draft.state = 'candidate_ready';
  const team = taskTeamProjection(fixture);
  const member = team.members.find(({ sessionId }) => sessionId === draft.sessionId)!;
  assert.deepEqual({
    activity: member.activity,
    assignments: member.assignments,
    assignmentState: member.current?.state,
    finished: team.timeline.filter(({ kind, assignmentId }) => kind === 'finished' && assignmentId === draft.assignmentId)
      .map(({ sessionId, at }) => ({ sessionId, at })),
    output: team.outputs.find(({ artifactId }) => artifactId === 'artifact:brief')?.readiness,
  }, {
    activity: 'done',
    assignments: { total: 1, active: 0, completed: 1 },
    assignmentState: 'candidate_ready',
    finished: [{ sessionId: draft.sessionId, at: draft.updatedAt }],
    output: 'ready',
  });
  assert.equal(draft.state, 'candidate_ready', 'the team projection does not certify the assignment or task');
});

// A reply the provider marked incomplete ends its native turn as any collected reply does: its seat is done, and its
// step reads partly done.
test('a collected reply the provider marked incomplete shows the finished native turn, its step partly done', () => {
  const fixture = teamFixture();
  const draft = fixture.assignments.find(({ assignmentId }) => assignmentId === 'assignment:draft')!;
  draft.state = 'partial';
  const team = taskTeamProjection(fixture);
  const member = team.members.find(({ sessionId }) => sessionId === draft.sessionId)!;
  assert.deepEqual({
    activity: member.activity,
    assignments: member.assignments,
    assignmentState: member.current?.state,
    finished: team.timeline.filter(({ kind, assignmentId }) => kind === 'finished' && assignmentId === draft.assignmentId)
      .map(({ sessionId, at }) => ({ sessionId, at })),
  }, {
    activity: 'done',
    assignments: { total: 1, active: 0, completed: 1 },
    assignmentState: 'partial',
    finished: [{ sessionId: draft.sessionId, at: draft.updatedAt }],
  });
});

// Two turns of one step written at the same time: the later prepared is the newer, as a turn that made nothing and the
// successor that took its request are (passUnsentTurn). The step's newest turn decides whether its work finished.
test('a step\'s finished work is read from its newest turn, on a tie the one prepared later', () => {
  const seat = session('session:codex', CODEX, 'ready');
  const step = assignment('assignment:step', 'session:codex', 'candidate_ready', T(1), T(4));
  const unsent = { ...attempt('attempt:unsent', step,
    { delivery: 'failed', turn: 'failed', artifact: 'unavailable' }, {}, T(2)), updatedAt: T(4) };
  const successor = { ...attempt('attempt:successor', step, DONE, {}, T(3)), updatedAt: T(4) };
  const member = taskTeamProjection({
    task: TASK, sessions: [seat], activeTurns: [], assignments: [step], attempts: [unsent, successor], artifacts: [],
  }).members[0]!;
  assert.deepEqual({ activity: member.activity, completed: member.assignments.completed },
    { activity: 'done', completed: 1 });
});

test('handoffs pin exact revisions, mark stale pins, and keep user-supplied inputs unattributed', () => {
  const fixture = teamFixture();
  // The stale file was actually delivered.
  Object.assign(fixture.attempts[2]!, { acknowledgedAt: T(6) }).state.delivery = 'acknowledged';
  const team = taskTeamProjection(fixture);
  assert.deepEqual(team.handoffs.map(({ artifactId, label, fromSessionId, toSessionId, revisionHash, state }) =>
    [artifactId, label, fromSessionId, toSessionId, revisionHash, state]), [
    ['artifact:notes', 'notes.md', null, 'session:cowork', 'sha256:notes', 'current'],
    ['artifact:brief', 'brief.md', 'session:cowork', 'session:research', 'sha256:v2', 'current'],
    // Codex was handed version 1, which a later revision superseded: it works from an older version of the file
    // its path shows now.
    ['artifact:brief', 'brief.md', 'session:cowork', 'session:codex', 'sha256:v1', 'stale'],
  ]);
  assert.deepEqual(team.outputs.map(({ artifactId }) => artifactId), ['artifact:notes', 'artifact:brief'],
    'each path shows its current file alone: a superseded revision is no file of its own');
  const brief = team.outputs.find(({ artifactId }) => artifactId === 'artifact:brief');
  assert.equal(brief?.producerSessionId, 'session:cowork');
  assert.equal(brief?.at, T(3));
  assert.equal(team.outputs.find(({ artifactId }) => artifactId === 'artifact:notes')?.userSupplied, true);
});

test('a stale hand-off says when the file\'s newer version was recorded; a current one, or one with no time, does not',
  () => {
    const fixture = teamFixture();
    // Only acknowledged pins are a handoff.
    Object.assign(fixture.attempts[2]!, { acknowledgedAt: T(6) }).state.delivery = 'acknowledged';
    const newer = (input: typeof fixture) => taskTeamProjection(input).handoffs
      .map(({ toSessionId, newerRecordedAt }) => [toSessionId, newerRecordedAt]);
    assert.deepEqual(newer(fixture), [
      ['session:cowork', undefined], ['session:research', undefined], ['session:codex', T(3)],
    ], 'the brief Codex was handed stopped being the newest once version 2 was recorded at 12:03');
    // The file's time is its version's own, never the time the turn that made it was last updated.
    const producer = fixture.attempts.map((item) => item.attemptId === 'attempt:draft'
      ? { ...item, updatedAt: T(9) } : item);
    assert.equal(newer({ ...fixture, attempts: producer }).at(-1)?.[1], T(3));
  });

test('timeline is reconstructed oldest-first from records and roster marks seated, offered, and unavailable', () => {
  const team = taskTeamProjection(teamFixture());
  assert.deepEqual(team.timeline.slice(0, 5).map(({ kind, at }) => [kind, at]), [
    ['assigned', T(1)], ['handed_off', T(2)], ['produced', T(3)], ['finished', T(4)], ['assigned', T(5)],
  ]);
  assert.ok(!team.timeline.some(({ kind, artifactId }) => kind === 'produced' && artifactId === 'artifact:notes'));
  assert.equal(team.timelineTruncated, false);
  assert.deepEqual(team.roster.map(({ identity, status, until }) => [identity.displayName, status, until]), [
    ['Claude Cowork', 'seated', undefined],
    ['Kimi', 'offered', undefined],
    ['Codex', 'unavailable', T(30)],
  ]);
  assert.equal(team.roster[1]?.identity.accountBindingId, 'account:moonshot');
});

test('timeline keeps only the newest bounded window and says so', () => {
  const fixture = teamFixture();
  const many = Array.from({ length: TEAM_TIMELINE_LIMIT }, (_, index) =>
    assignment(`assignment:bulk:${index}`, null, 'queued', `2026-10-06T00:00:${String(index % 60).padStart(2, '0')}.${String(index).padStart(3, '0')}Z`));
  const team = taskTeamProjection({ ...fixture, assignments: [...fixture.assignments, ...many] });
  assert.equal(team.timeline.length, TEAM_TIMELINE_LIMIT);
  assert.equal(team.timelineTruncated, true);
  assert.ok(team.timeline.every(({ at }) => at.startsWith('2026-10-06')));
});

test('blocked assignments with no session are neither waiting nor open', () => {
  const blocked = [
    assignment('assignment:blocked:1', null, 'blocked', T(1)),
    assignment('assignment:blocked:2', null, 'blocked', T(2)),
  ];
  const team = taskTeamProjection({
    task: TASK, sessions: [], activeTurns: [], assignments: blocked, attempts: [], artifacts: [],
  });
  assert.deepEqual(team.waiting, []);
});

for (const state of ['blocked', 'candidate_ready', 'partial', 'needs_review'] as const) {
  test(`a seat's ${state} assignment is not open, not its current work, and not being sent`, () => {
    const seat = session('session:cowork', COWORK, 'ready');
    const done = assignment('assignment:done', 'session:cowork', 'completed', T(1), T(2));
    const settled = assignment(`assignment:${state}`, 'session:cowork', state, T(3));
    const unsent = attempt('attempt:unsent', settled,
      { delivery: 'prepared', turn: 'not_started', artifact: 'pending' }, {}, T(3));
    const queued = assignment('assignment:next', 'session:cowork', 'queued', T(4));
    const team = taskTeamProjection({
      task: TASK, sessions: [seat], activeTurns: [], assignments: [done, settled], attempts: [unsent], artifacts: [],
    });
    const [member] = team.members;
    assert.deepEqual(member?.assignments, { total: 2, active: 0, completed: 1 });
    assert.equal(member?.activity, 'idle');
    assert.deepEqual(team.waiting, []);
    const withQueued = taskTeamProjection({
      task: TASK, sessions: [seat], activeTurns: [], assignments: [queued, settled, done], attempts: [unsent],
      artifacts: [],
    }).members[0];
    assert.equal(withQueued?.current?.assignmentId, 'assignment:next');
  });
}

test('the roster names every target from the identity the router was shown, without reading the catalog', () => {
  const team = taskTeamProjection(teamFixture());
  assert.deepEqual(team.roster.map(({ identity, status }) => [identity.displayName, identity.providerId,
    identity.accountBindingId, identity.modelId, identity.effortId, status]), [
    ['Claude Cowork', 'anthropic', 'account:anthropic', 'claude-opus', 'high', 'seated'],
    ['Kimi', 'moonshot', 'account:moonshot', 'kimi-k3', 'high', 'offered'],
    ['Codex', 'openai', 'account:openai', 'gpt-6-codex', 'high', 'unavailable'],
  ]);
});

test('a seat its task\'s turn holds reads working while the turn runs', () => {
    const seat = session('session:cowork', COWORK, 'ready');
    const work = assignment('assignment:work', 'session:cowork', 'running', T(1));
    const activity = (turn: AttemptRecord['state']['turn'], held: boolean) => {
      const latest = attempt('attempt:work', work, { delivery: 'acknowledged', turn, artifact: 'pending' }, {}, T(1));
      return taskTeamProjection({
        task: TASK, sessions: [seat], activeTurns: held ? [latest] : [], assignments: [work], attempts: [latest],
        artifacts: [],
      }).members[0]?.activity;
    };
    assert.equal(activity('running', true), 'working');
    assert.equal(activity('running', false), 'idle', 'a turn that holds no lease is not under way');
  });

// A pause releases its task's turns that were never sent (owner, 2026-11-23): its queued steps wait for the owner, not
// for a native turn, whether or not their chat ever opened.
test('a paused task shows its unsent workers idle, including a session that never opened', () => {
  const ready = session('session:cowork', COWORK, 'ready');
  const unopened = { ...session('session:research', RESEARCH, 'disconnected'), nativeLocator: null };
  const waiting = assignment('assignment:waiting', ready.sessionId, 'queued', T(1));
  const opening = assignment('assignment:opening', unopened.sessionId, 'queued', T(1));
  const released = attempt('attempt:released', waiting,
    { delivery: 'failed', turn: 'failed', artifact: 'unavailable' }, {}, T(2));
  const team = taskTeamProjection({
    task: { ...TASK, state: 'paused' }, sessions: [ready, unopened], activeTurns: [],
    assignments: [waiting, opening], attempts: [released], artifacts: [],
  });
  assert.deepEqual(team.members.map(({ activity }) => activity), ['idle', 'idle']);
});

test('a seat whose latest turn was asked to stop reads stopping until the stop is acknowledged, then stopped', () => {
  const seat = session('session:cowork', COWORK, 'ready');
  const work = assignment('assignment:work', 'session:cowork', 'running', T(1));
  const running = { delivery: 'acknowledged', turn: 'running', artifact: 'pending' } as const;
  const activity = (state: AttemptRecord['state'], status?: NonNullable<AttemptRecord['cancellation']>['status']) => {
    const latest = {
      ...attempt('attempt:work', work, state, {}, T(1)),
      ...(status ? { cancellation: { requestedAt: T(2), status } } : {}),
    };
    // A turn holds its seat's lease until it reaches its final state.
    const held = state.turn === 'running';
    return taskTeamProjection({
      task: TASK, sessions: [seat], activeTurns: held ? [latest] : [], assignments: [work], attempts: [latest],
      artifacts: [],
    }).members[0];
  };
  assert.equal(activity(running, 'requested')?.activity, 'stopping', 'cancellation requested');
  const ended = { delivery: 'acknowledged', turn: 'failed', artifact: 'unavailable' } as const;
  assert.equal(activity(ended, 'acknowledged')?.activity, 'stopped', 'cancellation acknowledged');
  assert.equal(activity(DONE, 'already_terminal')?.activity, 'stopped', 'the turn had already ended');
  // A stop the product refused or could not relay is no stop: the seat reads as its turn does.
  assert.equal(activity(running, 'unsupported')?.activity, 'working');
  assert.equal(activity(running, 'failed')?.activity, 'working');
  assert.equal(taskTeamProjection({
    task: TASK, sessions: [{ ...seat, state: 'disconnected' }], activeTurns: [], assignments: [work], artifacts: [],
    attempts: [{ ...attempt('attempt:work', work, running, {}, T(1)),
      cancellation: { requestedAt: T(2), status: 'requested' } }],
  }).members[0]?.activity, 'disconnected', 'a lost seat stays lost');
});

test('the planner reads stopping and stopped from its latest router turn\'s cancellation', () => {
  const planner = session('session:planner', PLANNER, 'ready', 'router');
  const routerTurn = (status: NonNullable<NativeTurnRecord['cancellation']>['status'],
    turn: AttemptRecord['state']['turn']) => ({
    attemptId: 'turn:router', taskId: 'task:one', sessionId: planner.sessionId, preparedAt: T(1), updatedAt: T(2),
    request: { requestKind: 'router' }, state: { delivery: 'acknowledged', turn, artifact: 'not_expected' },
    cancellation: { requestedAt: T(2), status },
  }) as unknown as NativeTurnRecord;
  const plannerActivity = (latest: NativeTurnRecord) => taskTeamProjection({
    task: TASK, sessions: [], planner, plannerTurn: latest,
    activeTurns: latest.state.turn === 'running' ? [latest] : [], assignments: [], attempts: [], artifacts: [],
  }).members[0]?.activity;
  assert.equal(plannerActivity(routerTurn('requested', 'running')), 'stopping');
  assert.equal(plannerActivity(routerTurn('acknowledged', 'failed')), 'stopped');
});

test('the planner carries when the router turn it is taking began, only while that turn holds its chat', () => {
  const planner = session('session:planner', PLANNER, 'ready', 'router');
  const routerTurn = (turn: AttemptRecord['state']['turn']) => ({
    attemptId: 'turn:router', taskId: 'task:one', sessionId: planner.sessionId, preparedAt: T(28), updatedAt: T(29),
    sendStartedAt: T(28), request: { requestKind: 'router' },
    state: { delivery: 'acknowledged', turn, artifact: 'not_expected' },
  }) as unknown as NativeTurnRecord;
  const fixture = teamFixture();
  const members = (latest: NativeTurnRecord, active: readonly NativeTurnRecord[]) => taskTeamProjection({
    ...fixture, planner, plannerTurn: latest, activeTurns: active,
  }).members;
  const running = routerTurn('running');
  const planning = members(running, [running]);
  assert.equal(planning[0]?.role, 'planner');
  assert.equal(planning[0]?.activity, 'planning');
  assert.equal(planning[0]?.turnStartedAt, T(28), 'since its turn began');
  assert.deepEqual(planning.slice(1).map(({ turnStartedAt }) => turnStartedAt), planning.slice(1).map(() => undefined),
    'a worker whose turn records no send carries none');
  const settled = members(routerTurn('completed'), []);
  assert.equal(settled[0]?.turnStartedAt, undefined, 'a planner whose turn ended takes none now');
});

test('a worker carries when the send of the turn it takes for this task began, the moment the turn limit counts from',
  () => {
    const fixture = teamFixture();
    const [draft] = fixture.attempts;
    const sent = { ...activeTurn(draft!, 'session:cowork'), sendStartedAt: T(9),
      state: { delivery: 'acknowledged', turn: 'running', artifact: 'pending' } } as NativeTurnRecord;
    const cowork = (activeTurns: readonly NativeTurnRecord[]) => taskTeamProjection({ ...fixture, activeTurns }).members
      .find(({ sessionId }) => sessionId === 'session:cowork');
    const working = cowork([...fixture.activeTurns, sent]);
    assert.equal(working?.activity, 'working');
    assert.equal(working?.turnStartedAt, T(9), 'since its send started');
    assert.equal(cowork([...fixture.activeTurns, { ...sent, attemptId: 'attempt:another-task', taskId: 'task:other' }])
      ?.turnStartedAt,
      undefined, 'another task\'s turn on the same session is not this seat\'s');
    assert.equal(cowork(fixture.activeTurns)?.turnStartedAt, undefined, 'no turn holds the seat: none');
  });

test('a seat, its session and a roster entry name their exact target once, as one seat identity', () => {
  const fixture = teamFixture();
  const aliased = { ...fixture.sessions[2]!, observedAccountAlias: 'Personal Plus' };
  const sessions = [fixture.sessions[0]!, fixture.sessions[1]!, aliased, fixture.sessions[3]!];
  const team = taskTeamProjection({ ...fixture, sessions });
  const codex = team.members.find(({ sessionId }) => sessionId === 'session:codex')!;
  const identity = {
    targetId: CODEX.targetId, displayName: 'Codex', providerId: 'openai', accountBindingId: 'account:openai',
    accountAlias: 'Personal Plus', nativeModeId: 'coding_agent', modelId: 'gpt-6-codex', effortId: 'high',
    accountGroup: { id: 'openai-codex-work', label: 'Codex + Work' },
    observedModel: 'gpt-6-codex', observedEffort: 'high',
  };
  assert.deepEqual(codex.identity, identity);
  for (const copy of ['targetId', 'displayName', 'providerId', 'accountBindingId', 'accountAlias', 'nativeModeId',
    'modelId', 'effortId', 'observedModel', 'observedEffort']) {
    assert.equal(Object.hasOwn(codex, copy), false, `the seat keeps no second copy of ${copy}`);
  }
  const summary = sessionSummary(aliased, {
    assignments: fixture.assignments, attempts: fixture.attempts, artifacts: fixture.artifacts,
  });
  assert.deepEqual(summary.identity, identity, 'the session names its target exactly as its seat does');
  assert.equal(Object.hasOwn(summary, 'requestedModelId'), false);
  assert.equal(team.members[0]?.identity.displayName, 'ChatGPT');
  // A roster entry is a target the router was shown: nothing about it was observed.
  const shown = (seat: ResolvedTarget, displayName: string, accountGroup: { id: string; label: string }) => ({
    targetId: seat.targetId, displayName, ...seat.key, observedModel: null, observedEffort: null,
    accountGroup,
  });
  assert.deepEqual(team.roster.map(({ identity: seat, status }) => [seat, status]), [
    [shown(COWORK, 'Claude Cowork', { id: 'anthropic', label: 'Claude' }), 'seated'],
    [shown(BENCH, 'Kimi', { id: 'moonshot', label: 'Kimi' }), 'offered'],
    [shown(CODEX, 'Codex', { id: 'openai-codex-work', label: 'Codex + Work' }), 'unavailable'],
  ]);
});
