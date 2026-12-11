import { DatabaseSync } from 'node:sqlite';

import { sha256 } from '@native-ai/shared';

import { HOLDS_TURN_LEASE } from './turn-lease.ts';

/** Every native turn's kind, equal to its request's `requestKind`. */
export const TURN_KINDS = ['worker', 'router', 'session_input'] as const;

const WORKER_TURN_COLUMNS = ['assignment_id', 'delivery_fingerprint'];

/** A column read from its row's record: the record is the one copy, the column only indexes or constrains it. */
const of = (path: string) => `GENERATED ALWAYS AS (json_extract(payload_json, '${path}')) VIRTUAL`;
/** A primary key cannot be generated; it must equal its record's id on every write. */
const id = (column: string, path: string) => `${column} TEXT PRIMARY KEY CHECK(${column} = json_extract(payload_json, '${path}'))`;

/** Every table and index. A change to this text is a new schema: its id below changes with it. */
const COORDINATOR_TABLES = `
    CREATE TABLE workspaces (
      ${id('workspace_id', '$.workspaceId')}, root_path TEXT NOT NULL UNIQUE ${of('$.rootPath')},
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE policy_revisions (
      revision INTEGER PRIMARY KEY CHECK(revision > 0), payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL
    );
    CREATE TABLE tasks (
      ${id('task_id', '$.taskId')}, workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ${of('$.workspaceId')},
      state TEXT NOT NULL ${of('$.state')}, instruction_revision INTEGER NOT NULL ${of('$.instructionRevision')},
      policy_revision INTEGER NOT NULL ${of('$.policyRevision')},
      planning_preference_revision INTEGER NOT NULL ${of('$.planningPreferenceRevision')},
      control_revision INTEGER NOT NULL ${of('$.controlRevision')},
      remaining_turn_budget INTEGER NOT NULL ${of('$.remainingTurnBudget')},
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL ${of('$.createdAt')},
      updated_at TEXT NOT NULL ${of('$.updatedAt')}
    );
    CREATE INDEX tasks_schedule_idx ON tasks(state, updated_at);
    CREATE TABLE instructions (
      ${id('instruction_id', '$.instructionId')}, task_id TEXT NOT NULL REFERENCES tasks(task_id) ${of('$.taskId')},
      revision INTEGER NOT NULL ${of('$.revision')}, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
      created_at TEXT NOT NULL ${of('$.createdAt')}, UNIQUE(task_id, revision)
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
      ${id('session_id', '$.sessionId')},
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ${of('$.workspaceBindingIds[0]')},
      provider_id TEXT NOT NULL ${of('$.requested.key.providerId')},
      account_binding_id TEXT NOT NULL ${of('$.requested.key.accountBindingId')},
      native_mode_id TEXT NOT NULL ${of('$.requested.key.nativeModeId')}, native_locator TEXT ${of('$.nativeLocator')},
      state TEXT NOT NULL ${of('$.state')}, control_revision INTEGER NOT NULL ${of('$.controlRevision')},
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), updated_at TEXT NOT NULL ${of('$.updatedAt')}
    );
    CREATE INDEX native_sessions_workspace_idx ON native_sessions(workspace_id, state, updated_at);
    CREATE UNIQUE INDEX native_sessions_exact_identity_idx
      ON native_sessions(provider_id, account_binding_id, native_locator)
      WHERE native_locator IS NOT NULL AND native_locator != 'pending-first-turn' AND state != 'closed';
    CREATE TABLE assignments (
      ${id('assignment_id', '$.assignmentId')}, task_id TEXT NOT NULL REFERENCES tasks(task_id) ${of('$.taskId')},
      session_id TEXT REFERENCES native_sessions(session_id) ${of('$.sessionId')}, state TEXT NOT NULL ${of('$.state')},
      instruction_revision INTEGER NOT NULL ${of('$.instructionRevision')},
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
      created_at TEXT NOT NULL ${of('$.createdAt')}, updated_at TEXT NOT NULL ${of('$.updatedAt')}
    );
    CREATE INDEX assignments_schedule_idx ON assignments(task_id, state, updated_at);
    CREATE TABLE routing_runs (
      routing_run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id), state TEXT NOT NULL,
      input_revision INTEGER NOT NULL, policy_revision INTEGER NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX one_active_decision_per_task ON routing_runs(task_id) WHERE state = 'running';
    CREATE TABLE routing_target_snapshots (
      snapshot_hash TEXT PRIMARY KEY, targets_json TEXT NOT NULL CHECK(json_valid(targets_json))
    );
    CREATE TABLE attempts (
      ${id('attempt_id', '$.attemptId')},
      kind TEXT NOT NULL ${of('$.request.requestKind')} CHECK(kind IN (${TURN_KINDS.map((kind) => `'${kind}'`).join(', ')})),
      task_id TEXT NOT NULL REFERENCES tasks(task_id) ${of('$.taskId')},
      assignment_id TEXT REFERENCES assignments(assignment_id) GENERATED ALWAYS AS (CASE
        WHEN json_extract(payload_json, '$.request.requestKind') = 'worker'
        THEN json_extract(payload_json, '$.request.assignmentId') END) VIRTUAL,
      routing_run_id TEXT REFERENCES routing_runs(routing_run_id) ${of('$.routingRunId')},
      session_id TEXT NOT NULL REFERENCES native_sessions(session_id) ${of('$.sessionId')},
      capacity_pool_id TEXT NOT NULL ${of('$.capacityPoolId')}, delivery_fingerprint TEXT ${of('$.deliveryFingerprint')},
      delivery_state TEXT NOT NULL ${of('$.state.delivery')}, turn_state TEXT NOT NULL ${of('$.state.turn')},
      artifact_state TEXT NOT NULL ${of('$.state.artifact')}, send_started_at TEXT ${of('$.sendStartedAt')},
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), prepared_at TEXT NOT NULL ${of('$.preparedAt')},
      updated_at TEXT NOT NULL ${of('$.updatedAt')},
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
      ${id('artifact_id', '$.artifactId')}, task_id TEXT NOT NULL REFERENCES tasks(task_id),
      assignment_id TEXT REFERENCES assignments(assignment_id) ${of('$.producerAssignmentId')},
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ${of('$.workspaceId')},
      readiness TEXT NOT NULL ${of('$.readiness')}, revision_hash TEXT ${of('$.revisionHash')},
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), updated_at TEXT NOT NULL
    );
    CREATE INDEX artifacts_task_idx ON artifacts(task_id, artifact_id);
    CREATE TABLE outcomes (
      ${id('outcome_id', '$.outcomeId')},
      assignment_id TEXT NOT NULL REFERENCES assignments(assignment_id) ${of('$.assignmentId')},
      attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id) ${of('$.attemptId')},
      instruction_revision INTEGER NOT NULL ${of('$.instructionRevision')},
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), observed_at TEXT NOT NULL ${of('$.observedAt')},
      UNIQUE(attempt_id)
    );
    CREATE TABLE approvals (
      ${id('approval_id', '$.approvalId')}, task_id TEXT NOT NULL REFERENCES tasks(task_id) ${of('$.taskId')},
      decision TEXT NOT NULL ${of('$.decision')},
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), updated_at TEXT NOT NULL
    );
    CREATE INDEX approvals_task_idx ON approvals(task_id, approval_id);
    CREATE TABLE usage_records (
      ${id('usage_id', '$.usageId')}, task_id TEXT NOT NULL REFERENCES tasks(task_id) ${of('$.taskId')},
      attempt_id TEXT REFERENCES attempts(attempt_id) ${of('$.attemptId')},
      source TEXT NOT NULL ${of('$.providerMeasurement')}, scope TEXT NOT NULL ${of('$.scope')},
      confidence TEXT NOT NULL ${of('$.confidence')},
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), observed_at TEXT NOT NULL ${of('$.observedAt')}
    );
    CREATE INDEX usage_task_idx ON usage_records(task_id, observed_at, usage_id);
    CREATE TABLE grants (
      grant_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), kind TEXT NOT NULL,
      subject_id TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), updated_at TEXT NOT NULL
    );
    CREATE TABLE jobs (
      ${id('job_id', '$.jobId')}, workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ${of('$.workspaceId')},
      owner_instance_id TEXT NOT NULL ${of('$.ownerInstanceId')}, state TEXT NOT NULL ${of('$.state')},
      timeout_ms INTEGER NOT NULL ${of('$.timeoutMs')}, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
      created_at TEXT NOT NULL ${of('$.createdAt')}, updated_at TEXT NOT NULL ${of('$.updatedAt')}
    );
    CREATE INDEX jobs_owner_state_idx ON jobs(owner_instance_id, state);
    CREATE INDEX jobs_workspace_idx ON jobs(workspace_id, state, created_at);
    CREATE TABLE job_templates (
      ${id('template_id', '$.templateId')},
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ${of('$.workspaceId')},
      revision INTEGER NOT NULL ${of('$.revision')} CHECK(revision > 0),
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
      created_at TEXT NOT NULL ${of('$.createdAt')}, updated_at TEXT NOT NULL ${of('$.updatedAt')}
    );
    CREATE INDEX job_templates_workspace_idx ON job_templates(workspace_id, created_at, template_id);
    CREATE TABLE worktrees (
      ${id('worktree_id', '$.worktreeId')},
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ${of('$.workspaceId')},
      assignment_id TEXT NOT NULL REFERENCES assignments(assignment_id) ${of('$.assignmentId')},
      baseline_commit TEXT NOT NULL ${of('$.baselineCommit')}, state TEXT NOT NULL ${of('$.state')},
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
      created_at TEXT NOT NULL ${of('$.createdAt')}, updated_at TEXT NOT NULL ${of('$.updatedAt')}
    );
    CREATE TABLE subscription_resources (
      ${id('resource_id', '$.resourceId')}, provider_id TEXT NOT NULL ${of('$.providerId')},
      account_binding_id TEXT NOT NULL ${of('$.accountBindingId')}, quota_scope_id TEXT NOT NULL ${of('$.quotaScopeId')},
      quota_pool_id TEXT NOT NULL ${of('$.quotaPoolId')}, revision INTEGER NOT NULL ${of('$.revision')} CHECK(revision > 0),
      state TEXT NOT NULL ${of('$.state')}, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
      observed_at TEXT NOT NULL ${of('$.observedAt')}, expires_at TEXT ${of('$.expiresAt')},
      UNIQUE(provider_id, quota_scope_id, quota_pool_id)
    );
    CREATE INDEX subscription_resources_freshness_idx ON subscription_resources(state, expires_at, observed_at);
    CREATE TABLE state_revisions (name TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision >= 0));
    INSERT INTO state_revisions(name, revision) VALUES
      ('desktop_changes', 0),
      ('subscription_resources', 0);
    CREATE TABLE account_bindings (
      ${id('binding_id', '$.bindingId')}, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
      observation_json TEXT CHECK(observation_json IS NULL OR json_valid(observation_json)),
      created_at TEXT NOT NULL ${of('$.createdAt')}
    );
    CREATE TABLE subscription_accounts (
      ${id('subscription_account_id', '$.subscriptionAccountId')}, payload_json TEXT NOT NULL CHECK(json_valid(payload_json))
    );
    CREATE TABLE session_inputs (
      ${id('input_id', '$.inputId')}, task_id TEXT NOT NULL REFERENCES tasks(task_id) ${of('$.taskId')},
      session_id TEXT NOT NULL REFERENCES native_sessions(session_id) ${of('$.sessionId')},
      mode TEXT NOT NULL ${of('$.mode')} CHECK(mode IN ('ask','queue')),
      expected_session_revision INTEGER NOT NULL ${of('$.expectedSessionRevision')} CHECK(expected_session_revision > 0),
      state TEXT NOT NULL ${of('$.state')} CHECK(state IN ('queued','started','superseded','cancelled')),
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
      created_at TEXT NOT NULL ${of('$.createdAt')}, updated_at TEXT NOT NULL ${of('$.updatedAt')}
    );
    CREATE INDEX session_inputs_task_idx ON session_inputs(task_id, created_at, input_id);
    CREATE INDEX session_inputs_session_state_idx ON session_inputs(session_id, state, created_at);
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
