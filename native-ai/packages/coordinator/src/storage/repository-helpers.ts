import type { AttemptRecord, JobRecord } from '@native-ai/shared';
import { isTurnTerminal, sha256 } from '@native-ai/shared';

import type { QueueItemRecord, QueueKind, QueueState } from './contracts.ts';
import { storedObject } from './validation/persisted-records.ts';

export function scalarNumber(row: unknown, key: string): number {
  const value = (row as Record<string, unknown> | undefined)?.[key];
  if (typeof value !== 'number') throw new Error(`SQLite did not return numeric ${key}`);
  return value;
}

export function scalarString(row: unknown, key: string): string {
  const value = (row as Record<string, unknown> | undefined)?.[key];
  if (typeof value !== 'string') throw new Error(`SQLite did not return string ${key}`);
  return value;
}

export function validTimestamp(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new Error(`${label} must be a valid timestamp`);
  }
}

export interface QueueRow {
  queue_item_id: string;
  task_id: string | null;
  kind: QueueKind;
  urgency: number;
  available_at: string;
  lease_owner: string | null;
  lease_expires_at: string | null;
  state: QueueState;
  payload_json: string;
  created_at: string;
  updated_at: string;
}

export function queueFromRow(row: QueueRow): QueueItemRecord {
  return {
    queueItemId: row.queue_item_id,
    taskId: row.task_id,
    kind: row.kind,
    urgency: row.urgency,
    availableAt: row.available_at,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    state: row.state,
    payload: storedObject(row.payload_json, 'queue item'),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function validateId(value: string, label: string): void {
  if (!value.trim()) throw new Error(`${label} is required`);
}

export function participationRevision(workspaceId: string, accountParticipation: readonly import('@native-ai/shared').AccountParticipation[]): number {
  return Number.parseInt(sha256(JSON.stringify({ workspaceId, accountParticipation: accountParticipation.map(member =>
    JSON.stringify([member.accountBindingId, member.accountGroupId])).sort() })).slice(0, 8), 16);
}

export function validJobTransition(previous: JobRecord['state'], next: JobRecord['state']): boolean {
  if (previous === next) return true;
  const allowed: Record<JobRecord['state'], readonly JobRecord['state'][]> = {
    starting: ['running', 'failed', 'orphaned'],
    running: ['cancelling', 'succeeded', 'failed', 'cancelled', 'timed_out', 'orphaned'],
    cancelling: ['cancelled', 'failed', 'timed_out', 'orphaned'],
    orphaned: ['failed', 'cancelled'],
    succeeded: [],
    failed: [],
    cancelled: [],
    timed_out: [],
  };
  return allowed[previous].includes(next);
}

export function clone<T>(value: T): T { return structuredClone(value); }

export function mergeAttemptState(
  current: AttemptRecord['state'],
  incoming: AttemptRecord['state'],
): AttemptRecord['state'] {
  return {
    delivery: monotonic(
      current.delivery,
      incoming.delivery,
      ['prepared', 'unknown', 'submitted', 'acknowledged', 'failed'],
    ),
    turn: isTurnTerminal(current)
      ? current.turn
      : monotonic(current.turn, incoming.turn, ['not_started', 'unknown', 'running', 'completed', 'failed']),
    artifact: monotonic(current.artifact, incoming.artifact, ['not_expected', 'pending', 'unavailable', 'ready']),
  };
}

function monotonic<T extends string>(current: T, incoming: T, order: readonly T[]): T {
  const currentRank = order.indexOf(current);
  const incomingRank = order.indexOf(incoming);
  return incomingRank >= currentRank ? incoming : current;
}

/** A terminal routing payload keeps, as recorded, the running run's trigger events and the hash of its router's targets. */
export function terminalRoutingPayload(
  storedPayload: string,
  terminalPayload: Record<string, unknown>,
): Record<string, unknown> {
  const { targetsHash, triggerEventIds } = storedObject(storedPayload, 'routing run');
  return {
    ...terminalPayload,
    ...(targetsHash === undefined ? {} : { targetsHash }),
    ...(triggerEventIds === undefined ? {} : { triggerEventIds }),
  };
}
