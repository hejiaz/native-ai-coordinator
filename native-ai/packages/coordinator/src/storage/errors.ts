export class RevisionConflictError extends Error {}

/**
 * Compare-and-set on a revision: the stored revision must be the one the caller read, and a record being written, when
 * given, must carry the next one.
 */
export function assertRevision(label: string, current: number, expected: number, written?: number): void {
  if (current !== expected || (written !== undefined && written !== current + 1)) {
    throw new RevisionConflictError(`${label} revision conflict: expected ${expected}, current ${current}`);
  }
}
export class CoordinatorLockError extends Error {}

/**
 * An observation of a turn names another conversation than the one its chat is bound to: the provider put the turn
 * there. The chat keeps its exact conversation; the other is never adopted.
 */
export class ConversationChangedError extends Error {
  constructor() {
    super('native session locator changed after exact binding');
  }
}

/** Transient durable-resource contention. Callers defer the same operation without spending its retry budget. */
export class ResourceBusyError extends Error {}

/**
 * The task is not active, read in the commit that would reserve its turn, so no turn of it is reserved: a pause or Stop
 * can land while the open that asked for the turn was creating its chat.
 */
export class TaskNotActiveError extends Error {
  readonly state: string;
  constructor(state: string) {
    super(`dispatch task is ${state}`);
    this.state = state;
  }
}

/** Why a task may take no further turn: it has spent its whole turn budget. */
export const TURN_BUDGET_EXHAUSTED = 'task turn budget is exhausted';

/** The task has spent its whole turn budget, so no further turn may be leased or sent. */
export class TurnBudgetExhaustedError extends Error {
  constructor() {
    super(TURN_BUDGET_EXHAUSTED);
  }
}

/**
 * A state the coordinator must never reach, found where a turn or an open resolves its session: a session not bound to
 * its task's workspace, or one with no conversation that a turn would continue. It is the coordinator's own fault,
 * never a provider's answer.
 */
export class CoordinatorInvariantError extends Error {}

/**
 * Whether `error` is the coordinator's own fault, never a native surface's answer: its storage answering (a revision
 * conflict, the database lock, a busy resource, a task no longer active, or a spent turn budget) or one of its
 * invariants broken (CoordinatorInvariantError). The service decides it (a busy resource waits, a spent budget pauses
 * for the owner, any other fault pauses as a failed operation, failing closed); no rule for an adapter's error ends a
 * turn or a step on it.
 */
export function coordinatorFault(error: unknown): boolean {
  return error instanceof RevisionConflictError || error instanceof CoordinatorLockError ||
    error instanceof ResourceBusyError || error instanceof TaskNotActiveError ||
    error instanceof TurnBudgetExhaustedError || error instanceof CoordinatorInvariantError;
}
