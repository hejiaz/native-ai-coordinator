import type { SessionInputRecord, SessionInputTurnRecord } from './contracts.ts';

/**
 * An Ask or queued input as its turn records it. The stored row says only whether the turn was started; from then on
 * its delivery, reply and cancellation are the turn's own. A turn that ended before its send reads as cancelled.
 */
export function sessionInputView(input: SessionInputRecord, turn: SessionInputTurnRecord | null): SessionInputRecord {
  if (!turn) return input;
  const { state } = turn;
  const view: SessionInputRecord = {
    ...input,
    state: state.turn === 'completed' ? 'answered'
      : state.turn === 'failed' ? turn.sendStartedAt && turn.cancellation?.status !== 'acknowledged' ? 'failed' : 'cancelled'
      : state.turn === 'unknown' ? 'unknown'
      : state.turn === 'not_started' ? 'started'
      : 'acknowledged',
    capacityPoolId: turn.capacityPoolId,
    updatedAt: turn.updatedAt,
  };
  if (turn.ambiguityReason) view.detail = turn.ambiguityReason;
  if (turn.sendStartedAt) view.sendStartedAt = turn.sendStartedAt;
  if (turn.nativeTurnId) view.nativeTurnId = turn.nativeTurnId;
  if (turn.cancellation) view.cancellation = { ...turn.cancellation };
  if (turn.reply !== undefined) view.answer = turn.reply;
  return view;
}
