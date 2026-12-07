import { Grant, parse, type GrantRecord } from '@native-ai/shared';
import { storedObject } from './json.ts';

export function validateGrantRecord(value: unknown): asserts value is GrantRecord {
  parse(Grant, value, 'grant');
}

export interface StoredGrantRow {
  grant_id: string;
  workspace_id: string;
  kind: GrantRecord['kind'];
  subject_id: string;
  state: GrantRecord['state'];
  revision: number;
  payload_json: string;
  updated_at: string;
}

/** The grants columns every `StoredGrantRow` read selects. */
export const GRANT_COLUMNS = 'grant_id, workspace_id, kind, subject_id, state, revision, payload_json, updated_at';

/** Reads one stored grant row as a validated grant record. */
export function storedGrant(row: StoredGrantRow): GrantRecord {
  return parse(Grant, {
    grantId: row.grant_id,
    workspaceId: row.workspace_id,
    kind: row.kind,
    subjectId: row.subject_id,
    state: row.state,
    revision: row.revision,
    payload: storedObject(row.payload_json, `grant ${row.grant_id}`),
    updatedAt: row.updated_at,
  }, `grant ${row.grant_id}`);
}