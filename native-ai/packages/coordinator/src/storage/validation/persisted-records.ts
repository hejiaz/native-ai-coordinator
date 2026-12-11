import { AccountObservation, parse, type AccountObservationRecord } from '@native-ai/shared';

import { parseStoredJson, plainObject, storedObject, type StoredRow } from './json.ts';
import { validateCanonicalRecord } from './records/canonical.ts';

export { GRANT_COLUMNS, storedGrant, validateGrantRecord, type StoredGrantRow } from './grants.ts';
export { parseStoredJson, storedObject, type StoredRow } from './json.ts';

/** The tables whose rows are records; each generated column reads its row's record. */
export const STORED_RECORD_TABLES: readonly string[] = Object.freeze([
  'workspaces', 'account_bindings', 'subscription_accounts', 'job_templates', 'tasks', 'instructions',
  'native_sessions', 'assignments', 'attempts', 'artifacts', 'outcomes', 'approvals', 'usage_records',
  'subscription_resources', 'session_inputs', 'jobs', 'worktrees',
]);

/** A stored record as this build reads it: the open scan or this build's write already validated the row. */
export function storedRecord<T>(payloadJson: string, table: string): T {
  return storedObject(payloadJson, table) as T;
}

/** The open scan's reading of a stored row, refused unless this build's schemas read its record. */
export function validateStoredRecord(table: string, row: StoredRow): void {
  validateCanonicalRecord(table, storedObject(row.payload_json, table));
}

export function validateRecordForWrite(table: string, value: unknown): void {
  validateCanonicalRecord(table, plainObject(value, table));
}

/** The account_bindings columns every stored observation read selects. */
export type StoredObservationRow = { binding_id: string; observation_json: string };

/** A binding's stored observation, refused unless it is the observation of that binding. */
export function storedObservation(row: StoredObservationRow): AccountObservationRecord {
  const observation = parse(AccountObservation, parseStoredJson(row.observation_json), 'persisted account observation');
  if (observation.bindingId !== row.binding_id) {
    throw new Error('persisted account observation does not match its binding');
  }
  return observation;
}
