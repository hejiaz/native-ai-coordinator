import { int, oneOf, record, text, timestamp, v } from '../schema.ts';

export const ASSIGNMENT_STATES = [
  'queued', 'running', 'blocked', 'candidate_ready', 'partial', 'needs_review', 'completed', 'cancelled', 'failed',
] as const;
export type AssignmentState = (typeof ASSIGNMENT_STATES)[number];

export const Assignment = record({
  assignmentId: text(),
  taskId: text(),
  sessionId: v.nullable(text()),
  /** Optional exact checkout selected before the session is opened. */
  worktreeId: v.optional(text()),
  objective: text(),
  deliveryFingerprint: text(),
  instructionRevision: int(1),
  planning: record({
    decisionId: text(),
    actionId: text(),
  }),
  state: oneOf(ASSIGNMENT_STATES),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type AssignmentRecord = v.InferOutput<typeof Assignment>;

/** An assignment remains in flight only while it can still receive native work. */
export function isAssignmentInFlight(state: AssignmentState): boolean {
  return state === 'queued' || state === 'running';
}

/** An assignment is finished once it completed, was cancelled or failed; a blocked or reviewed one is not. */
export function isAssignmentFinished(
  state: AssignmentState,
): state is Extract<AssignmentState, 'completed' | 'cancelled' | 'failed'> {
  return state === 'completed' || state === 'cancelled' || state === 'failed';
}
