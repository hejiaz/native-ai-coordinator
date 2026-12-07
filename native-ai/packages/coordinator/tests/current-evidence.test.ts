import assert from 'node:assert/strict';
import test from 'node:test';

import { currentTaskEvidenceSnapshot } from '../src/routing/current-evidence.ts';
import type { AssignmentRecord, AttemptRecord, EventRecord, OutcomeRecord, TaskRecord } from '@native-ai/shared';

const at = '2026-09-20T00:00:00.000Z';
const task = { taskId: 'task', instructionRevision: 2 } as TaskRecord;
const assignment = (assignmentId: string, revision: number, state: AssignmentRecord['state']): AssignmentRecord => ({

  planning: { decisionId: `decision:${assignmentId}`, actionId: `action:${assignmentId}`,  },
  assignmentId, taskId: 'task', sessionId: null, objective: assignmentId, instructionRevision: revision,
  deliveryFingerprint: `delivery:${assignmentId}`, state, createdAt: at, updatedAt: at,
});

test('current evidence keeps current revisions, in-flight work, and native replies together', () => {
  const assignments = [assignment('current', 2, 'completed'), assignment('in-flight', 1, 'running'),
    assignment('old', 1, 'completed'), assignment('dropped', 1, 'completed')];
  const outcomes = [{
    outcomeId: 'outcome', assignmentId: 'old', attemptId: 'old-attempt', instructionRevision: 2,
    reportedStatus: 'completed', conciseFinding: 'done', artifactIds: [], observedAt: at,
    disposition: 'incorporated',
  }] as OutcomeRecord[];
  const attempts = [
    { request: { assignmentId: 'current', instructionRevision: 1 } },
    { request: { assignmentId: 'in-flight', instructionRevision: 1 } },
    { request: { assignmentId: 'old', instructionRevision: 1 } },
    { request: { assignmentId: 'unrelated', instructionRevision: 1 } },
    // Current-revision attempt whose assignment ('dropped') is at an older revision, terminal, and
    // has no current outcome, so 'dropped' is NOT a current assignment. It must still be retained
    // via the attempt's request.instructionRevision === task.instructionRevision clause.
    { request: { assignmentId: 'dropped', instructionRevision: 2 } },
  ] as AttemptRecord[];
  const events = [{ type: 'native_reply', payload: { attemptId: 'old-attempt' } }] as EventRecord[];

  const snapshot = currentTaskEvidenceSnapshot(task, assignments, attempts, outcomes, events);

  assert.deepEqual(snapshot.currentOutcomes.map(({ outcomeId }) => outcomeId), ['outcome']);
  assert.deepEqual(snapshot.currentAssignments.map(({ assignmentId }) => assignmentId), ['current', 'in-flight', 'old']);
  assert.deepEqual(snapshot.currentAttempts.map(({ request }) => request.assignmentId),
    ['current', 'in-flight', 'old', 'dropped']);
  assert.deepEqual([...snapshot.nativeReplyAttemptIds], ['old-attempt']);
});
