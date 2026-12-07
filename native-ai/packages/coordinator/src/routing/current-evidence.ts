import {
  isAssignmentInFlight,
  isRecord,
  type AssignmentRecord,
  type AttemptRecord,
  type EventRecord,
  type OutcomeRecord,
  type TaskRecord,
} from '@native-ai/shared';

export function currentTaskEvidenceSnapshot(
  task: Pick<TaskRecord, 'instructionRevision'>,
  assignments: readonly AssignmentRecord[],
  attempts: readonly AttemptRecord[],
  outcomes: readonly OutcomeRecord[],
  events: readonly EventRecord[],
) {
  const currentOutcomes = outcomes.filter((outcome) => outcome.instructionRevision === task.instructionRevision);
  const currentOutcomeAssignmentIds = new Set(currentOutcomes.map(({ assignmentId }) => assignmentId));
  const currentAssignments = assignments.filter((assignment) =>
    assignment.instructionRevision === task.instructionRevision ||
    currentOutcomeAssignmentIds.has(assignment.assignmentId) ||
    isAssignmentInFlight(assignment.state));
  const currentAssignmentIds = new Set(currentAssignments.map(({ assignmentId }) => assignmentId));
  const currentAttempts = attempts.filter((attempt) =>
    attempt.request.instructionRevision === task.instructionRevision ||
    currentAssignmentIds.has(attempt.request.assignmentId));
  const nativeReplyAttemptIds = new Set(events.flatMap((event) => {
    if (event.type !== 'native_reply' || !isRecord(event.payload)) return [];
    return typeof event.payload.attemptId === 'string' ? [event.payload.attemptId] : [];
  }));
  return { currentOutcomes, currentAssignments, currentAttempts, nativeReplyAttemptIds };
}
