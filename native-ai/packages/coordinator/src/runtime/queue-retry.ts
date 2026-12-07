import type { QueueItemRecord, QueueKind } from '../database.ts';

const READ_QUEUE_KINDS = new Set<QueueKind>(['observe', 'collect', 'reconcile']);

/** Whether a queue item reads an in-flight turn, which holds its capacity pool until a read shows it ended. */
export function readsHeldTurn(item: QueueItemRecord): boolean {
  return READ_QUEUE_KINDS.has(item.kind) && typeof item.payload.attemptId === 'string';
}
