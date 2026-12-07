import type { CancellationEvidence, NativeTurnState } from '@native-ai/shared';

export function observedCancellation(
  requestedAt: string,
  turn: NativeTurnState,
  observedAt: string,
): CancellationEvidence {
  if (turn === 'failed') {
    return {
      requestedAt,
      resultAt: observedAt,
      status: 'acknowledged',
      detail: 'native turn stopped after the cancellation request',
    };
  }
  if (turn === 'completed') {
    return {
      requestedAt,
      resultAt: observedAt,
      status: 'failed',
      detail: 'native turn completed after the cancellation request; late result preserved',
    };
  }
  return { requestedAt, status: 'requested', detail: 'awaiting native cancellation evidence' };
}
