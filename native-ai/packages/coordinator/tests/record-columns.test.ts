import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { CoordinatorDatabase } from '../src/index.ts';

/** Each table's columns that index or constrain a field of its record: read from the record, never written apart. */
const FROM_RECORD: Readonly<Record<string, readonly string[]>> = {
  workspaces: ['root_path'],
  tasks: ['workspace_id', 'state', 'instruction_revision', 'policy_revision', 'planning_preference_revision',
    'control_revision', 'remaining_turn_budget', 'created_at', 'updated_at'],
  instructions: ['task_id', 'revision', 'created_at'],
  native_sessions: ['workspace_id', 'provider_id', 'account_binding_id', 'native_mode_id', 'native_locator', 'state',
    'control_revision', 'updated_at'],
  assignments: ['task_id', 'session_id', 'state', 'instruction_revision', 'created_at', 'updated_at'],
  attempts: ['kind', 'task_id', 'assignment_id', 'routing_run_id', 'session_id', 'capacity_pool_id',
    'delivery_fingerprint', 'delivery_state', 'turn_state', 'artifact_state', 'send_started_at', 'prepared_at',
    'updated_at'],
  artifacts: ['assignment_id', 'workspace_id', 'readiness', 'revision_hash'],
  outcomes: ['assignment_id', 'attempt_id', 'instruction_revision', 'observed_at'],
  approvals: ['task_id', 'decision'],
  usage_records: ['task_id', 'attempt_id', 'source', 'scope', 'confidence', 'observed_at'],
  jobs: ['workspace_id', 'owner_instance_id', 'state', 'timeout_ms', 'created_at', 'updated_at'],
  job_templates: ['workspace_id', 'revision', 'created_at', 'updated_at'],
  worktrees: ['workspace_id', 'assignment_id', 'baseline_commit', 'state', 'created_at', 'updated_at'],
  subscription_resources: ['provider_id', 'account_binding_id', 'quota_scope_id', 'quota_pool_id', 'revision', 'state',
    'observed_at', 'expires_at'],
  session_inputs: ['task_id', 'session_id', 'mode', 'expected_session_revision', 'state', 'created_at', 'updated_at'],
  account_bindings: ['created_at'],
};

test('a column that repeats a field of its record is generated from the record, and an id must equal its record\'s', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-record-columns-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  (await CoordinatorDatabase.open({ userDataDir })).close();
  const raw = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'));
  t.after(() => raw.close());
  for (const [table, columns] of Object.entries(FROM_RECORD)) {
    const info = raw.prepare(`PRAGMA table_xinfo(${table})`).all() as Array<{ name: string; hidden: number }>;
    const written = columns.filter((column) => !info.some(({ name, hidden }) => name === column && hidden >= 2));
    assert.deepEqual(written, [], `${table} writes these columns apart from its record`);
  }
  assert.throws(() => raw.prepare(`INSERT INTO subscription_accounts(subscription_account_id, payload_json)
    VALUES ('account:one', '{"subscriptionAccountId":"account:two"}')`).run(), /CHECK constraint failed/);
});
