type StoredFieldReader = (value: Record<string, unknown>) => unknown;

const STORED_IDENTITY_FIELDS: Readonly<Record<string, string>> = Object.freeze({
  workspaces: 'workspaceId',
  account_bindings: 'bindingId',
  subscription_accounts: 'subscriptionAccountId',
  job_templates: 'templateId',
  tasks: 'taskId',
  instructions: 'instructionId',
  native_sessions: 'sessionId',
  assignments: 'assignmentId',
  attempts: 'attemptId',
  artifacts: 'artifactId',
  outcomes: 'outcomeId',
  approvals: 'approvalId',
  usage_records: 'usageId',
  jobs: 'jobId',
  worktrees: 'worktreeId',
  subscription_resources: 'resourceId',
  session_inputs: 'inputId',
});

const field = (...path: string[]): StoredFieldReader => (value) => {
  let current: unknown = value;
  for (const segment of path) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
};

/** Every scheduling/authority column duplicated in JSON must agree with its normalized source of truth. */
const NORMALIZED_PAYLOAD_FIELDS: Readonly<Record<string, Readonly<Record<string, StoredFieldReader>>>> = Object.freeze({
  workspaces: { workspace_id: field('workspaceId'), root_path: field('rootPath') },
  account_bindings: { binding_id: field('bindingId'), created_at: field('createdAt') },
  subscription_accounts: { subscription_account_id: field('subscriptionAccountId') },
  job_templates: {
    template_id: field('templateId'), workspace_id: field('workspaceId'), revision: field('revision'),
    created_at: field('createdAt'), updated_at: field('updatedAt'),
  },
  tasks: {
    task_id: field('taskId'), workspace_id: field('workspaceId'), state: field('state'),
    instruction_revision: field('instructionRevision'), policy_revision: field('policyRevision'),
    remaining_turn_budget: field('remainingTurnBudget'),
    planning_preference_revision: field('planningPreferenceRevision'),
    created_at: field('createdAt'), updated_at: field('updatedAt'),
  },
  instructions: {
    instruction_id: field('instructionId'), task_id: field('taskId'), revision: field('revision'),
    created_at: field('createdAt'),
  },
  native_sessions: {
    session_id: field('sessionId'), workspace_id: (value) => Array.isArray(value.workspaceBindingIds)
      ? value.workspaceBindingIds[0] : undefined, provider_id: field('requested', 'key', 'providerId'),
    account_binding_id: field('requested', 'key', 'accountBindingId'),
    native_mode_id: field('requested', 'key', 'nativeModeId'), native_locator: field('nativeLocator'),
    state: field('state'), updated_at: field('updatedAt'),
  },
  assignments: {
    assignment_id: field('assignmentId'), task_id: field('taskId'), session_id: field('sessionId'),
    state: field('state'), instruction_revision: field('instructionRevision'),
    created_at: field('createdAt'), updated_at: field('updatedAt'),
  },
  attempts: {
    attempt_id: field('attemptId'), kind: field('request', 'requestKind'), task_id: field('taskId'),
    assignment_id: (value) => field('request', 'requestKind')(value) === 'worker'
      ? field('request', 'assignmentId')(value) : undefined,
    routing_run_id: field('routingRunId'), session_id: field('sessionId'),
    capacity_pool_id: field('capacityPoolId'), delivery_fingerprint: field('deliveryFingerprint'),
    delivery_state: field('state', 'delivery'), turn_state: field('state', 'turn'),
    artifact_state: field('state', 'artifact'), send_started_at: field('sendStartedAt'),
    prepared_at: field('preparedAt'), updated_at: field('updatedAt'),
  },
  artifacts: {
    artifact_id: field('artifactId'), assignment_id: field('producerAssignmentId'),
    workspace_id: field('workspaceId'), readiness: field('readiness'), revision_hash: field('revisionHash'),
  },
  outcomes: {
    outcome_id: field('outcomeId'), assignment_id: field('assignmentId'), attempt_id: field('attemptId'),
    instruction_revision: field('instructionRevision'), observed_at: field('observedAt'),
  },
  approvals: {
    approval_id: field('approvalId'), task_id: field('taskId'), decision: field('decision'),
  },
  usage_records: {
    usage_id: field('usageId'), task_id: field('taskId'), attempt_id: field('attemptId'),
    source: field('providerMeasurement'), scope: field('scope'), confidence: field('confidence'),
    observed_at: field('observedAt'),
  },
  subscription_resources: {
    resource_id: field('resourceId'), provider_id: field('providerId'), account_binding_id: field('accountBindingId'),
    quota_scope_id: field('quotaScopeId'), quota_pool_id: field('quotaPoolId'), revision: field('revision'), state: field('state'),
    observed_at: field('observedAt'), expires_at: field('expiresAt'),
  },
  session_inputs: {
    input_id: field('inputId'), task_id: field('taskId'), session_id: field('sessionId'), mode: field('mode'),
    expected_session_revision: field('expectedSessionRevision'), state: field('state'),
    created_at: field('createdAt'), updated_at: field('updatedAt'),
  },
  jobs: {
    job_id: field('jobId'), workspace_id: field('workspaceId'), owner_instance_id: field('ownerInstanceId'),
    state: field('state'), timeout_ms: field('timeoutMs'), created_at: field('createdAt'), updated_at: field('updatedAt'),
  },
  worktrees: {
    worktree_id: field('worktreeId'), workspace_id: field('workspaceId'), assignment_id: field('assignmentId'),
    baseline_commit: field('baselineCommit'), state: field('state'), created_at: field('createdAt'),
    updated_at: field('updatedAt'),
  },
});

export const STORED_RECORD_TABLES: readonly string[] = Object.freeze(Object.keys(NORMALIZED_PAYLOAD_FIELDS));

export function assertStoredIdentity(table: string, value: Record<string, unknown>): void {
  const identityField = STORED_IDENTITY_FIELDS[table];
  if (!identityField || typeof value[identityField] !== 'string' || !(value[identityField] as string).trim()) {
    throw new Error(`persisted ${table} payload identity is missing or invalid`);
  }
}

export function assertNormalizedPayload(
  table: string,
  value: Record<string, unknown>,
  row: Readonly<Record<string, unknown>>,
): void {
  for (const [column, read] of Object.entries(NORMALIZED_PAYLOAD_FIELDS[table] ?? {})) {
    const payloadValue = read(value) ?? null;
    if (payloadValue !== (row[column] ?? null)) {
      throw new Error(`persisted ${table} payload ${column} does not match its normalized row`);
    }
  }
}
