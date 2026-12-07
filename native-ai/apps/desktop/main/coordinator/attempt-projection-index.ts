import type { AssignmentRecord, AttemptRecord } from '@native-ai/shared';

import type { Lifecycle } from '../../shared/contracts.ts';

/** A planned step that will not run: the coordinator refused it, or you denied its dispatch. */
export type StepNotRun = 'refused' | 'denied';

/**
 * Keeps under `key` its latest turn, of turns given oldest prepared first: the one updated last, or on a tie the one
 * prepared later, as a turn that made nothing and the successor that took its request are (passUnsentTurn).
 */
export function setLatestAttempt(index: Map<string, AttemptRecord>, key: string, attempt: AttemptRecord): void {
  const current = index.get(key);
  if (!current || attempt.updatedAt >= current.updatedAt) index.set(key, attempt);
}

/**
 * Where each of an assignment's independent lifecycles stands: its latest turn's states and its own state.
 * `unassigned` is the assignment state shown before there is an assignment.
 */
export function assignmentLifecycle(
  assignment: Pick<AssignmentRecord, 'state'> | undefined,
  attempt: AttemptRecord | undefined,
  unassigned: 'queued' | 'not_applicable' | StepNotRun = 'queued',
): Lifecycle {
  return {
    delivery: attempt?.state.delivery ?? 'prepared',
    turn: attempt?.state.turn ?? 'not_started',
    // Every worker turn saves its reply as a file, so an assignment yet to send expects one.
    artifact: attempt?.state.artifact ?? (assignment ? 'pending' : 'not_expected'),
    assignment: assignment?.state ?? unassigned,
    cancellation: attempt?.cancellation?.status ?? 'not_requested',
  };
}
