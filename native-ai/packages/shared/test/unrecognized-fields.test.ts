import assert from 'node:assert/strict';
import test from 'node:test';

import * as shared from '../src/index.ts';
import { Assignment, Outcome, parse, TaskPlanningPreferences } from '../src/index.ts';

const at = '2026-10-26T00:00:00.000Z';
const assignment = {
  assignmentId: 'a', taskId: 't', sessionId: null, objective: 'o', deliveryFingerprint: 'f', instructionRevision: 1,
  planning: { decisionId: 'd', actionId: 'x' },
  state: 'queued', createdAt: at, updatedAt: at,
};
const outcome = {
  outcomeId: 'o', assignmentId: 'a', attemptId: 'at', instructionRevision: 1, reportedStatus: 'candidate_ready',
  conciseFinding: 'candidate reply collected', artifactIds: [],
  observedAt: at, disposition: 'incorporated',
};
const preferences = {
  planner: null, maxConcurrentWorkers: 2, preferredTargetIds: [], excludedTargetIds: [],
  maxNativeTurns: 8, allowance: { unknownBehavior: 'allow_with_local_budget', reservePercent: 10 },
};

// Records carry no obligation, approach-streak or discussion field: each is refused as unrecognized.
test('records refuse obligation, approach-streak and discussion fields', () => {
  assert.deepEqual(parse(Assignment, assignment, 'assignment'), assignment);
  assert.throws(() => parse(Assignment, { ...assignment, resolvesAssignmentIds: [] }, 'assignment'),
    { message: 'assignment.resolvesAssignmentIds is not recognized' });
  assert.deepEqual(parse(Outcome, outcome, 'outcome'), outcome);
  assert.throws(() => parse(Outcome, { ...outcome, blockerFingerprint: 'b' }, 'outcome'),
    { message: 'outcome.blockerFingerprint is not recognized' });
  assert.deepEqual(parse(TaskPlanningPreferences, preferences, 'preferences'), preferences);
  for (const field of ['maxDeliberationRounds', 'maxDeliberationParticipants']) {
    assert.throws(() => parse(TaskPlanningPreferences, { ...preferences, [field]: 3 }, 'preferences'),
      { message: `preferences.${field} is not recognized` });
  }
  assert.equal('Deliberation' in shared, false, 'no discussion record');
});

// Task planning preferences carry no planning preset or advanced control; a task keeps its seats working at once,
// its preferred and excluded options and its allowance posture.
test('task planning preferences refuse a preset and any advanced control field', () => {
  assert.deepEqual(parse(TaskPlanningPreferences, preferences, 'preferences'), preferences);
  for (const [field, value] of [['preset', 'auto'], ['optimization', 'balanced'], ['reviewPolicy', 'planner_selected'],
    ['vendorDiversity', 'allow'], ['responseTimePreference', 'normal']]) {
    assert.throws(() => parse(TaskPlanningPreferences, { ...preferences, [field!]: value }, 'preferences'),
      { message: `preferences.${field} is not recognized` });
  }
  assert.equal('PLANNING_PRESETS' in shared, false, 'no preset list');
});
