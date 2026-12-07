import assert from 'node:assert/strict';
import test from 'node:test';

import {
  offeredTarget,
  parseExecutableAction,
  PlannerDecisionError,
  resolveSend,
  validateExecutableDispatch,
  validateFrontier,
  type ExecutableAction,
} from '../src/index.ts';

import {
  ARTIFACT, INPUT_HASH, TARGET_A, parallelDecision, routerInput,
} from './planning-decision-fixtures.ts';

test('parses a persisted executable action exactly', () => {
  const expected = parallelDecision();
  assert.deepEqual(parseExecutableAction(expected.actions[0]), expected.actions[0]);
  assert.throws(
    () => parseExecutableAction({ ...expected.actions[0], rationale: 'Why.' }),
    /\.rationale is not recognized/,
    'persisted executable actions cannot silently accept an alternate action envelope',
  );
});

test('an artifact revision an action names is a SHA-256 digest, the one revision rule, or the action is refused', () => {
  const [first] = parallelDecision().actions;
  const withRevision = (revision: string) => ({ ...first, artifactRevisions: { 'artifact:input': revision } });
  for (const revision of ['hash:stale', `sha256:${INPUT_HASH}`, INPUT_HASH.toUpperCase(), INPUT_HASH.slice(1)]) {
    assert.throws(() => parseExecutableAction(withRevision(revision)),
      /artifactRevisions\["artifact:input"\] must be a SHA-256 hex digest/, revision);
  }
  assert.doesNotThrow(() => parseExecutableAction(withRevision(INPUT_HASH)));
});

test('a step that leaves out a required artifact is refused', () => {
  const action = parallelDecision().actions[0]!;
  const replacement = routerInput();
  replacement.taskConstraints = { requiredArtifactIds: [ARTIFACT.artifactId] };
  const withoutRequired = structuredClone(action);
  withoutRequired.artifactIds = [];
  withoutRequired.artifactRevisions = {};
  assert.equal(validateExecutableDispatch(withoutRequired, replacement).reason,
    `required file is missing: ${ARTIFACT.relativePath}`, 'the file is named by its path, as the brief names it');
});

test('a persisted action carries pinned inputs and no criterion ids', () => {
  const action = parallelDecision().actions[0]!;
  assert.deepEqual(parseExecutableAction(action), action);
  assert.throws(() => parseExecutableAction({ ...action, criterionIds: ['criterion:old'] }), /criterionIds is not recognized/);
});

test('accepts independent parallel actions within current capacity', () => {
  assert.deepEqual(validateFrontier(parallelDecision().actions, routerInput()), { ok: true });
});

// A task pinned to exact sessions only continues them: a step names no new chat, by target id or option name, and a
// pinned session that cannot take a turn has none in its place.
test('a new chat under an exact-session pin is no choice a decision can make; continuing the pinned session is', () => {
  const input = routerInput();
  input.taskConstraints = { pinSessionIds: ['session:a'] };
  input.activeSessions = [input.activeSessions[0]!];
  const send = (to: string) => resolveSend({ kind: 'send', steps: [{ to, instruction: 'Start over.' }] }, input, []);
  const offersOnlyThePin = (to: string) => (error: unknown) => error instanceof PlannerDecisionError &&
    error.message === `"${to}" is not an option or session the brief offers; send to one of: session:a`;
  for (const to of [TARGET_A.targetId, 'provider:a/work/model:a@high']) assert.throws(() => send(to), offersOnlyThePin(to));
  const { actions } = send('session:a');
  assert.deepEqual(actions.map(({ kind }) => kind), ['continue_session']);
  assert.deepEqual(validateFrontier(actions, input), { ok: true });

  input.operationSupportByTarget![TARGET_A.targetId] = ['create', 'attach', 'submit', 'observe', 'collect'];
  assert.throws(() => send('session:a'), (error: unknown) => error instanceof PlannerDecisionError &&
    error.message === '"session:a" is not an option or session the brief offers; send to one of: none');
});

// Whether a step may start now is the turn lease's alone (the coordinator's acquireTurnLeaseSync): a step that finds its
// session busy, its option's pool held or its task's seats taken waits there, so no capacity rule refuses a frontier.
test('two steps for one session are accepted: the second queues behind the first', () => {
  const continued = (actionId: string, instruction: string): ExecutableAction => ({
    actionId, kind: 'continue_session', sessionId: 'session:a', instruction,
    artifactIds: ['artifact:input'], artifactRevisions: { 'artifact:input': INPUT_HASH },
  });
  assert.deepEqual(validateFrontier([
    continued('action:a', 'Review the current result.'), continued('action:b', 'Repair the current result.'),
  ], routerInput()), { ok: true });
});

test('a frontier with more steps than free native turns is accepted: the excess waits for a turn', () => {
  const [first, second] = parallelDecision().actions as Array<Extract<ExecutableAction, { kind: 'create_assignment' }>>;
  const third: ExecutableAction = { ...first!, actionId: 'action:c', objective: 'A third approach.' };
  assert.deepEqual(validateFrontier([first!, second!, third], routerInput()), { ok: true });
});

test('the task\'s seats do not bound a frontier', () => {
  const input = routerInput();
  input.planningPreferences = {
    maxConcurrentWorkers: 1,
    planner: null,
    preferredTargetIds: [], excludedTargetIds: [], maxNativeTurns: 8,
    allowance: { unknownBehavior: 'allow_with_local_budget', reservePercent: 10 },
  };
  assert.deepEqual(validateFrontier(parallelDecision().actions, input), { ok: true },
    'steps beyond the task\'s seats wait for one under the turn lease');
});

test('an assignment is planned only onto a target that its send will accept', () => {
  const input = routerInput();
  const create = parallelDecision().actions[0]!;
  input.operationSupportByTarget!['target:a'] = ['create', 'submit', 'observe', 'collect', 'workspace_write'];
  assert.match(validateExecutableDispatch(create, input).reason ?? '', /does not support attach/,
    'every worker session is opened by exact attachment');
  input.operationSupportByTarget!['target:a'] = ['attach', 'submit', 'observe', 'collect', 'workspace_read'];
  assert.deepEqual(validateExecutableDispatch(create, input), { ok: true },
    'a turn needs no workspace write: the files it changes are found after it');
});

// A browser chat's adapter refuses a turn naming a file input before any send unless its target reads workspace files,
// so a plan handing a file to such a target could never run.
test('a file input is planned only onto a target that reads workspace files, as its send requires', () => {
  const input = routerInput();
  const create = parallelDecision().actions[0]!;
  const withoutRead = ['create', 'attach', 'activate_idle_turn', 'submit', 'observe', 'collect', 'workspace_write'] as const;
  input.operationSupportByTarget!['target:a'] = [...withoutRead];
  input.operationSupportByTarget!['target:b'] = [...withoutRead, 'workspace_read'];
  assert.equal(validateExecutableDispatch(create, input).reason,
    'target does not support workspace_read for this assignment: target:a');
  assert.match(validateFrontier(parallelDecision().actions, input).reason ?? '',
    /^action:a: target does not support workspace_read for this assignment: target:a$/);
  const continuation = {
    actionId: 'action:continue', kind: 'continue_session' as const,
    sessionId: 'session:a', instruction: 'Revise.', artifactIds: [ARTIFACT.artifactId],
    artifactRevisions: { [ARTIFACT.artifactId]: INPUT_HASH },
  };
  assert.equal(validateExecutableDispatch(continuation, input).reason,
    'session target does not support workspace_read for this turn: target:a');

  const noInput = { ...create, artifactIds: [], artifactRevisions: {} };
  assert.deepEqual(validateExecutableDispatch(noInput, input), { ok: true }, 'a turn naming no file needs no workspace read');
  input.operationSupportByTarget!['target:a'] = [...withoutRead, 'workspace_read'];
  for (const action of [create, continuation]) {
    assert.deepEqual(validateExecutableDispatch(action, input), { ok: true }, action.actionId);
  }
});

// A target whose chat takes one turn (Gemini Deep Research) claims no idle-turn activation, so no step, a repair
// included, resolves to continuing its session: a step sent to it opens a new chat on its option.
test('a session whose target takes one turn is never continued, not even to repair it', () => {
  const input = routerInput();
  const repair = (): ExecutableAction => resolveSend({
    kind: 'send', steps: [{ to: 'session:a', instruction: 'Answer again.' }],
  }, input, []).actions[0]!;
  input.operationSupportByTarget![TARGET_A.targetId] = ['create', 'attach', 'submit', 'observe', 'collect', 'workspace_write'];
  assert.deepEqual(repair(), {
    actionId: 'step-1', kind: 'create_assignment', targetId: TARGET_A.targetId, objective: 'Answer again.',
    artifactIds: [], artifactRevisions: {},
  });
  assert.deepEqual(validateFrontier([repair()], input), { ok: true });
  input.operationSupportByTarget![TARGET_A.targetId]!.push('activate_idle_turn');
  assert.equal(repair().kind, 'continue_session');
});

// A planned or approved step acts on the menu as it is then. A session that closed since is refused by the name the
// brief gave it, which the planner chose it by, never by an id the brief does not show.
test('a step for a session no longer bound is refused by the session\'s name', () => {
  const continuation: ExecutableAction = {
    actionId: 'step-2', kind: 'continue_session', sessionId: 'session:b', instruction: 'Go on.',
    artifactIds: [], artifactRevisions: {},
  };
  const closed = { ...routerInput(), activeSessions: [] };
  assert.deepEqual(offeredTarget(continuation, { ...closed,
    steps: [{ label: 'step-1', assignmentId: 'assignment:one', sessionId: 'session:b', artifactIds: [] }] }),
  { ok: false, reason: 'session step-1 is not currently bound' });
  assert.deepEqual(offeredTarget(continuation, closed), { ok: false, reason: 'session session:b is not currently bound' },
    'a session that ran none of the task\'s steps keeps its id');
});
