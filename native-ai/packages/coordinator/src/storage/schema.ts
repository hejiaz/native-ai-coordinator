import { DatabaseSync } from 'node:sqlite';

import { sha256 } from '@native-ai/shared';

import { HOLDS_TURN_LEASE } from './turn-lease.ts';

/** Every native turn's kind, equal to its request's `requestKind`. */
export const TURN_KINDS = ['worker', 'router', 'session_input'] as const;

const WORKER_TURN_COLUMNS = ['assignment_id', 'delivery_fingerprint'];

/** Every table and index. A change to this text is a new schema: its id below changes with it. */
const COORDINATOR_TABLES = `
    CREATE TABLE workspaces (
      workspace_id TEXT PRIMARY KEY, root_path TEXT NOT NULL UNIQUE,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE policy_revisions (
      revision INTEGER PRIMARY KEY CHECK(revision > 0), payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL
    );
    CREATE TABLE tasks (
      task_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), state TEXT NOT NULL,
      instruction_revision INTEGER NOT NULL, policy_revision INTEGER NOT NULL,
      planning_preference_revision INTEGER NOT NULL, control_revision INTEGER NOT NULL,
      remaining_turn_budget INTEGER NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX tasks_schedule_idx ON tasks(state, updated_at);
    CREATE TABLE instructions (
      instruction_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id), revision INTEGER NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL, UNIQUE(task_id, revision)
    );
    CREATE TABLE events (
      event_id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks(task_id), source TEXT NOT NULL, correlation_id TEXT NOT NULL,
      type TEXT NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), received_at TEXT NOT NULL, handled_at TEXT,
      UNIQUE(source, correlation_id)
    );
    CREATE INDEX events_pending_idx ON events(handled_at, received_at);
    CREATE INDEX events_task_idx ON events(task_id, received_at, event_id);
    CREATE TABLE queue_items (
      queue_item_id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks(task_id), kind TEXT NOT NULL, urgency INTEGER NOT NULL,
      available_at TEXT NOT NULL, lease_owner TEXT, lease_expires_at TEXT, state TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX queue_due_idx ON queue_items(state, available_at);
    CREATE INDEX queue_ready_idx ON queue_items(state, urgency DESC, available_at, created_at);
    CREATE TABLE native_sessions (
      session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), provider_id TEXT NOT NULL,
      account_binding_id TEXT NOT NULL, native_mode_id TEXT NOT NULL, native_locator TEXT, state TEXT NOT NULL,
      control_revision INTEGER NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), updated_at TEXT NOT NULL
    );
    CREATE INDEX native_sessions_workspace_idx ON native_sessions(workspace_id, state, updated_at);
    CREATE UNIQUE INDEX native_sessions_exact_identity_idx
      ON native_sessions(provider_id, account_binding_id, native_locator)
      WHERE native_locator IS NOT NULL AND native_locator != 'pending-first-turn' AND state != 'closed';
    CREATE TABLE assignments (
      assignment_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id), session_id TEXT REFERENCES native_sessions(session_id),
      state TEXT NOT NULL, instruction_revision INTEGER NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX assignments_schedule_idx ON assignments(task_id, state, updated_at);
    CREATE TABLE routing_runs (
      routing_run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id), state TEXT NOT NULL,
      input_revision INTEGER NOT NULL, policy_revision INTEGER NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX one_active_decision_per_task ON routing_runs(task_id) WHERE state = 'running';
    CREATE TABLE attempts (
      attempt_id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN (${TURN_KINDS.map((kind) => `'${kind}'`).join(', ')})),
      task_id TEXT NOT NULL REFERENCES tasks(task_id), assignment_id TEXT REFERENCES assignments(assignment_id),
      routing_run_id TEXT REFERENCES routing_runs(routing_run_id),
      session_id TEXT NOT NULL REFERENCES native_sessions(session_id), capacity_pool_id TEXT NOT NULL,
      delivery_fingerprint TEXT,
      delivery_state TEXT NOT NULL, turn_state TEXT NOT NULL, artifact_state TEXT NOT NULL, send_started_at TEXT,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), prepared_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      CHECK((kind = 'worker') = (${WORKER_TURN_COLUMNS.map((column) => `${column} IS NOT NULL`).join(' AND ')})),
      CHECK(kind = 'worker' OR (${WORKER_TURN_COLUMNS.map((column) => `${column} IS NULL`).join(' AND ')})),
      CHECK((kind = 'router') = (routing_run_id IS NOT NULL))
    );
    CREATE INDEX attempts_task_idx ON attempts(task_id, prepared_at, attempt_id);
    CREATE UNIQUE INDEX one_reaching_turn_per_step ON attempts(delivery_fingerprint) WHERE delivery_state != 'failed';
    CREATE UNIQUE INDEX one_reaching_turn_per_run ON attempts(routing_run_id) WHERE delivery_state != 'failed';
    CREATE UNIQUE INDEX one_active_turn_per_session ON attempts(session_id)
      WHERE ${HOLDS_TURN_LEASE};
    CREATE TABLE artifacts (
      artifact_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id), assignment_id TEXT REFERENCES assignments(assignment_id),
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), readiness TEXT NOT NULL, revision_hash TEXT,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), updated_at TEXT NOT NULL
    );
    CREATE INDEX artifacts_task_idx ON artifacts(task_id, artifact_id);
    CREATE TABLE outcomes (
      outcome_id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL REFERENCES assignments(assignment_id),
      attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id), instruction_revision INTEGER NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), observed_at TEXT NOT NULL, UNIQUE(attempt_id)
    );
    CREATE TABLE approvals (
      approval_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id), decision TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), updated_at TEXT NOT NULL
    );
    CREATE INDEX approvals_task_idx ON approvals(task_id, approval_id);
    CREATE TABLE usage_records (
      usage_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id), attempt_id TEXT REFERENCES attempts(attempt_id),
      source TEXT NOT NULL, scope TEXT NOT NULL, confidence TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), observed_at TEXT NOT NULL
    );
    CREATE INDEX usage_task_idx ON usage_records(task_id, observed_at, usage_id);
    CREATE TABLE grants (
      grant_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), kind TEXT NOT NULL,
      subject_id TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), updated_at TEXT NOT NULL
    );
    CREATE TABLE jobs (
      job_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), owner_instance_id TEXT NOT NULL,
      state TEXT NOT NULL, timeout_ms INTEGER NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX jobs_owner_state_idx ON jobs(owner_instance_id, state);
    CREATE INDEX jobs_workspace_idx ON jobs(workspace_id, state, created_at);
    CREATE TABLE job_templates (
      template_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id),
      revision INTEGER NOT NULL CHECK(revision > 0), payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX job_templates_workspace_idx ON job_templates(workspace_id, created_at, template_id);
    CREATE TABLE worktrees (
      worktree_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id),
      assignment_id TEXT NOT NULL REFERENCES assignments(assignment_id), baseline_commit TEXT NOT NULL,
      state TEXT NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE subscription_resources (
      resource_id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, account_binding_id TEXT NOT NULL,
      quota_scope_id TEXT NOT NULL, quota_pool_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision > 0), state TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), observed_at TEXT NOT NULL, expires_at TEXT,
      UNIQUE(provider_id, quota_scope_id, quota_pool_id)
    );
    CREATE INDEX subscription_resources_freshness_idx ON subscription_resources(state, expires_at, observed_at);
    CREATE TABLE state_revisions (name TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision >= 0));
    INSERT INTO state_revisions(name, revision) VALUES
      ('desktop_changes', 0),
      ('subscription_resources', 0);
    CREATE TABLE account_bindings (
      binding_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
      observation_json TEXT CHECK(observation_json IS NULL OR json_valid(observation_json)), created_at TEXT NOT NULL
    );
    CREATE TABLE subscription_accounts (
      subscription_account_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL CHECK(json_valid(payload_json))
    );
    CREATE TABLE session_inputs (
      input_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id),
      session_id TEXT NOT NULL REFERENCES native_sessions(session_id),
      mode TEXT NOT NULL CHECK(mode IN ('ask','queue')), expected_session_revision INTEGER NOT NULL CHECK(expected_session_revision > 0),
      state TEXT NOT NULL CHECK(state IN ('queued','started','superseded','cancelled')),
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX session_inputs_task_idx ON session_inputs(task_id, created_at, input_id);
    CREATE INDEX session_inputs_session_state_idx ON session_inputs(session_id, state, created_at);
    CREATE TABLE desktop_command_receipts (
      request_id TEXT PRIMARY KEY, command TEXT NOT NULL, request_digest TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','completed','failed')),
      result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)), error_detail TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE model_notes_revisions (
      revision INTEGER PRIMARY KEY CHECK(revision > 0), payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
      restores_revision INTEGER CHECK(restores_revision >= 0), created_at TEXT NOT NULL
    );
    CREATE TABLE model_notes_refreshes (
      task_id TEXT PRIMARY KEY, started_at TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('running', 'applied', 'failed')), detail TEXT,
      applied_revision INTEGER CHECK(applied_revision > 0),
      sources_json TEXT CHECK(sources_json IS NULL OR json_valid(sources_json)), finished_at TEXT
    );
    CREATE UNIQUE INDEX model_notes_refreshes_one_running ON model_notes_refreshes(state) WHERE state = 'running';
`;

/** The schema's identity, derived from its text, so no change to the schema can keep an earlier identity. */
export const COORDINATOR_SCHEMA_ID = `native-ai-coordinator-${sha256(COORDINATOR_TABLES).slice(0, 16)}`;

export function createCoordinatorSchema(database: DatabaseSync): void {
  database.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE schema_metadata (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1), schema_id TEXT NOT NULL UNIQUE
    ) STRICT;
    INSERT INTO schema_metadata(singleton, schema_id) VALUES (1, '${COORDINATOR_SCHEMA_ID}');
    ${COORDINATOR_TABLES}
    COMMIT;
  `);
}

export function isCanonicalCoordinatorSchema(database: DatabaseSync): boolean {
  const identity = database.prepare('SELECT schema_id FROM schema_metadata WHERE singleton = 1').get() as
    { schema_id?: unknown } | undefined;
  return identity?.schema_id === COORDINATOR_SCHEMA_ID;
}
