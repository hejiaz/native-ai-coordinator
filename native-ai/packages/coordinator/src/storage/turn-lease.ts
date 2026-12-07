import { isTurnTerminal, TERMINAL_TURN_STATES } from '@native-ai/shared';
import type { AttemptState } from '@native-ai/shared';

/**
 * A native turn holds one lease from the moment it is prepared until it reaches a final state: its session's active
 * turn, a slot of its kind under the native-turn cap and in its capacity pool, and a planner step's seat of its task.
 * Its session's surface stays held meanwhile (SURFACE_HELD). Every lease and slot count reads this predicate over the
 * turn records.
 * The storage owner alone takes a lease (acquireTurnLeaseSync); a turn releases it by leaving this predicate.
 */
export const HOLDS_TURN_LEASE = `turn_state NOT IN (${TERMINAL_TURN_STATES.map((state) => `'${state}'`).join(', ')})`;

/**
 * The one order of turn records, oldest first: by when each was prepared, then by when its record was written, so a
 * successor written in the same moment as the unsent turn whose request it took (passUnsentTurn) comes after it. A
 * reader of a run's, a step's, a session's or a task's newest turn takes the last in this order.
 */
const TURN_ORDER_COLUMNS = ['prepared_at', 'rowid'];
export const TURN_ORDER = TURN_ORDER_COLUMNS.join(', ');
/** TURN_ORDER, newest first. */
export const NEWEST_TURN_FIRST = TURN_ORDER_COLUMNS.map((column) => `${column} DESC`).join(', ');

/** A queue item waiting for what another turn holds; the one wait rule counts its checks in its payload. */
export const WAITS_FOR_TURN = "json_type(payload_json, '$.capacityWaitCount') IS NOT NULL";

/** HOLDS_TURN_LEASE, read on one turn record's state. */
export function holdsTurnLease(state: AttemptState): boolean {
  return !isTurnTerminal(state);
}

/** Router turns plan beside worker turns, as a person keeps a planning chat open beside a working one. */
export type TurnLeaseKind = 'router' | 'worker';

/** Leases held now, by kind. */
export interface TurnLeaseUsage {
  all: number;
  worker: number;
}

/** Worker turns leave one slot of the cap for a router, unless the cap is a single turn. */
export function workerTurnLimit(maxParallelNativeTurns: number): number {
  return maxParallelNativeTurns === 1 ? 1 : maxParallelNativeTurns - 1;
}

/** Worker slots taken: the worker turns, or more when router turns fill the rest of the cap. */
export function workerSlotsInUse(usage: TurnLeaseUsage, maxParallelNativeTurns: number): number {
  return Math.max(usage.worker, usage.all - (maxParallelNativeTurns - workerTurnLimit(maxParallelNativeTurns)));
}

/** Why the cap refuses a lease of `kind` now, or null. A pool's own turn is checked apart (one per kind per pool). */
export function capRefusal(usage: TurnLeaseUsage, kind: TurnLeaseKind, maxParallelNativeTurns: number): string | null {
  if (usage.all >= maxParallelNativeTurns) {
    return kind === 'router' ? 'no native-turn capacity is available for the router' : 'no native-turn capacity is available';
  }
  if (kind === 'worker' && workerSlotsInUse(usage, maxParallelNativeTurns) >= workerTurnLimit(maxParallelNativeTurns)) {
    return 'no native-turn capacity is available; router capacity is reserved';
  }
  return null;
}

export function poolRefusal(capacityPoolId: string, kind: TurnLeaseKind): string {
  return `capacity pool ${capacityPoolId} is exhausted${kind === 'router' ? ' for the router' : ''}`;
}

export function seatRefusal(seats: number): string {
  return `the task's ${seats} ${seats === 1 ? 'seat working at once is' : 'seats working at once are'} taken`;
}
