import type { AttemptState } from '@native-ai/shared';

/**
 * The state a native reading of a turn records. A page that reads a turn as completed shows a reply to collect; the
 * turn completes only together with that collected reply, so until then it stays running, keeps its session, and is
 * observed again if the collection fails.
 */
export function uncollectedState(state: AttemptState): AttemptState {
  return state.turn === 'completed' ? { ...state, turn: 'running' } : state;
}

/**
 * What a stored turn record says happened, by the one rule every reading is recorded under (see uncollectedState).
 * Recovery acts on the phase: an unsent turn may be sent, an open one is observed and never resent, a collected one
 * has its result used, and a failed one is reported. A record that claims completion without its collected result is
 * invalid: it fails closed, never replayed or resent.
 */
export type StoredTurnPhase = 'unsent' | 'open' | 'collected' | 'failed' | 'invalid';

export function storedTurnPhase(
  record: { state: AttemptState; sendStartedAt?: string },
  collected: boolean,
): StoredTurnPhase {
  if (record.state.turn === 'failed') return 'failed';
  if (record.state.turn === 'completed') return collected ? 'collected' : 'invalid';
  return record.sendStartedAt ? 'open' : 'unsent';
}

export const INVALID_STORED_TURN = 'stored turn was recorded as completed without its reply';
