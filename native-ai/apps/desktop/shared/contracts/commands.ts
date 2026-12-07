import {
  AccountParticipationList, anyText, BINDING_METHODS, bool, exactly, int, list, map, MODEL_NOTES_LIMITS, oneOf, record,
  TaskConstraints, TaskPlanningPreferences, text, timestamp, v, variant,
} from '@native-ai/shared/browser';

import {
  catalogTargetId, count, durableId, durableIds, empty, items, longText, prose, recordId, recordIds, revision,
  shortText, shortTexts, withIds, type DurableId, type Revision,
} from './fields.ts';
import { approvalChoice } from './read-summaries.ts';

export type { DurableId, Revision } from './fields.ts';
const MAX_JOB_ARGS = 64;
const MAX_JOB_ARG_LENGTH = 4 * 1024;

/** What each command accepts from the renderer, as the schema the main process validates it with. */
/** A MagicDNS machine name on a tailnet, lower-case, e.g. `laptop.example-tailnet.ts.net`. */
const TAILNET_HOST_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/u;
/** A tailnet login as reported by Tailscale, e.g. `owner@example.com` or `owner@github`. */
const OWNER_LOGIN_PATTERN = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}$/u;

export const COMMAND_PAYLOADS = {
  pick_workspace: empty(),
  create_temporary_workspace: empty(),
  select_workspace: withIds('selectionToken'),
  pick_export_destination: empty(),
  /** Asks where a new task's Claude Code and Codex start: a folder chosen in the workspace, opened at its root. */
  pick_agent_folder: withIds('workspaceId'),
  begin_connection: record({ providerId: durableId(), method: oneOf(BINDING_METHODS) }),
  configure_official_client_connection: withIds('connectionId'),
  connect_detected_accounts: empty(),
  check_connection: withIds('connectionId'),
  disconnect_connection: withIds('connectionId'),
  link_subscription_accounts: record({ accountBindingIds: durableIds(2) }),
  unlink_subscription_account: withIds('subscriptionAccountId'),
  configure_workspace_bridge: record({ workspaceId: durableId(), connectionId: durableId(), enabled: bool() }),
  set_workspace_participation: record({ workspaceId: durableId(), accountParticipation: AccountParticipationList }),
  create_task: record({
    workspaceId: durableId(),
    goal: longText(),
    /** Where its Claude Code and Codex start, relative to the workspace root; '.' is the root itself. */
    agentFolder: shortText(),
    constraints: v.optional(TaskConstraints),
    planningPreferences: v.optional(TaskPlanningPreferences),
  }),
  update_task_planning_preferences: record({ taskId: durableId(), preferences: TaskPlanningPreferences }),
  attach_workspace_files: withIds('workspaceId', 'taskId'),
  add_instruction: record({ taskId: durableId(), text: longText() }),
  send_session_input: record({
    taskId: durableId(),
    sessionId: durableId(),
    content: longText(),
    mode: oneOf(['ask', 'queue']),
    expectedSessionRevision: revision(),
  }),
  replace_session: record({
    taskId: durableId(),
    sessionId: durableId(),
    text: longText(),
    artifactIds: shortTexts(),
  }),
  pause_task: withIds('taskId'),
  resume_task: withIds('taskId'),
  stop_task: withIds('taskId'),
  open_session: withIds('sessionId'),
  open_native_url: withIds('sessionId'),
  /** Opens the owner's Google Chrome; the renderer names no app, page or path. */
  open_chrome: empty(),
  /** Installs the bundled Chrome extension where Chrome loads it, then copies that folder's path. */
  install_chrome_extension: empty(),
  /** Asks the owner's Chrome for its extensions page, where Load unpacked takes the copied folder. */
  open_chrome_extensions: empty(),
  close_session: withIds('sessionId'),
  cancel_session: withIds('sessionId', 'turnId'),
  execute_workspace_transfer: withIds('previewToken'),
  access_file: record({ workspaceId: durableId(), artifactId: durableId(), disposition: oneOf(['reveal', 'open']) }),
  save_policy: record({ policyJson: longText(), cancelAffectedActiveTurns: bool() }),
  save_model_notes: record({ notesJson: text(MODEL_NOTES_LIMITS.documentChars) }),
  undo_model_notes: empty(),
  refresh_model_notes: record({ workspaceId: durableId(), everything: bool() }),
  refresh_subscription_resource: record({ workspaceId: durableId(), targetId: catalogTargetId() }),
  apply_update: empty(),
  decide_approval: record({
    taskId: durableId(),
    approvalId: durableId(),
    choice: approvalChoice(),
    approvalRevision: revision(),
    actionDigest: shortText(),
  }),
  pick_job_executable: empty(),
  create_job_template: record({
    workspaceId: durableId(),
    selectionToken: durableId(),
    label: shortText(),
    fixedArgs: jobArgs(),
    allowUserArgs: bool(),
    timeoutMs: int(1, 24 * 60 * 60 * 1_000),
  }),
  start_job: record({
    workspaceId: durableId(), executableId: durableId(), args: jobArgs(), taskId: v.optional(durableId()),
  }),
  cancel_job: withIds('workspaceId', 'jobId'),
  create_worktree: record({ workspaceId: durableId(), assignmentId: durableId(), baseline: shortText() }),
  integrate_worktree: record({ workspaceId: durableId(), worktreeId: durableId(), resultCommit: shortText() }),
  remove_worktree: withIds('workspaceId', 'worktreeId'),
  execute_export: withIds('previewId', 'destinationToken'),
  execute_support_export: record({
    previewId: durableId(), destinationToken: durableId(), includedEntryIds: durableIds(1_000),
  }),
  execute_deletion: record({
    previewId: durableId(),
    scopes: list(oneOf(['application_records', 'generated_files', 'provider_content']), {
      nonEmpty: true, unique: true,
    }),
  }),
  configure_remote_control: v.pipe(
    record({ enabled: bool(), port: int(1024, 65_535), ownerLogin: anyText(256), tailnetHost: anyText(253) }),
    // A disabled configuration may be incomplete; an enabled one must name the exact owner and host.
    v.forward(v.check(({ enabled, ownerLogin }) => (!enabled && ownerLogin === '') ||
      OWNER_LOGIN_PATTERN.test(ownerLogin), 'must be a tailnet login'), ['ownerLogin']),
    v.forward(v.check(({ enabled, tailnetHost }) => (!enabled && tailnetHost === '') ||
      TAILNET_HOST_PATTERN.test(tailnetHost), 'must be a lower-case *.ts.net machine name'), ['tailnetHost']),
  ),
  create_remote_pairing_code: empty(),
  revoke_remote_device: withIds('deviceId'),
};

export type CommandPayloads = { [K in keyof typeof COMMAND_PAYLOADS]: v.InferOutput<(typeof COMMAND_PAYLOADS)[K]> };

/** Owner-private remote-control settings; the remote contract lives in `./remote.ts`. */
export type RemoteControlSettingsInput = CommandPayloads['configure_remote_control'];

function jobArgs() {
  return list(anyText(MAX_JOB_ARG_LENGTH), { maxItems: MAX_JOB_ARGS });
}

/** What a command's caller is told: accepted at a revision, or one of the documented refusals. */
const accepted = <const E extends v.ObjectEntries>(entries: E) => record({ acceptedRevision: revision(), ...entries });
const commandName = () => oneOf(Object.keys(COMMAND_PAYLOADS) as [CommandName, ...CommandName[]]);
const unsupported = record({ status: exactly('unsupported'), operation: commandName(), detail: prose() });
const stale = record({ status: exactly('stale'), detail: prose() });
const blocked = record({ status: exactly('blocked'), detail: prose() });
const failed = record({
  status: exactly('failed'), operation: commandName(), detail: prose(), retainedRevision: revision(),
});
const MutationAccepted = accepted({});
type Result = v.StrictObjectSchema<v.ObjectEntries, v.ErrorMessage<v.StrictObjectIssue>>;

/** Exactly one of `options`, told apart by `status`. */
const outcome = <const O extends v.VariantOptions<'status'>>(...options: O) => variant('status', options);

/**
 * `result`, which carries no status, or one of `refusals`, which each name theirs. The result is matched as the option
 * whose status is absent, so its own type stays free of a `status` key.
 */
const orRefusal = <const S extends Result, const R extends v.VariantOptions<'status'>>(result: S, ...refusals: R) =>
  outcome(record({ ...result.entries, status: v.optional(v.never()) }), ...refusals) as unknown as
    v.GenericSchema<unknown, v.InferOutput<S> | v.InferOutput<R[number]>>;

/**
 * One installed official client or signed-in browser account found on this Mac, and what connecting it did; or, with
 * no provider, the Chrome extension as a whole.
 */
export const DetectedAccountConnection = record({
  providerId: v.optional(recordId()),
  method: oneOf(BINDING_METHODS),
  connectionId: v.optional(recordId()),
  /**
   * deferred: the Chrome extension is not connected yet; partial: some provider pages did not answer, each named in
   * the detail. Main reads the browser pages again a minute after either: every page after deferred, only those after
   * partial. checking: main is reading the provider pages now, and that pass's own result replaces it.
   */
  outcome: oneOf(['connected', 'deferred', 'partial', 'checking', 'needs_attention', 'not_detected', 'failed']),
  detail: prose(),
});
export type DetectedAccountConnection = v.InferOutput<typeof DetectedAccountConnection>;

export const SessionCancellationResult = record({
  sessionId: recordId(),
  status: oneOf(['queued', 'already_requested', 'already_terminal', 'failed']),
  detail: v.optional(prose()),
});
export type SessionCancellationResult = v.InferOutput<typeof SessionCancellationResult>;

const picked = record({ selectionToken: recordId(), displayName: prose() });
const completed = <const E extends v.ObjectEntries>(entries: E) =>
  record({ status: exactly('completed'), acceptedRevision: revision(), ...entries });
const cancellations = () => items(SessionCancellationResult);

/** What each command returns, as the schema the main process checks a coordinator reply against. */
export const COMMAND_RESULTS = {
  pick_workspace: picked,
  create_temporary_workspace: orRefusal(accepted({ workspaceId: recordId() }), unsupported),
  select_workspace: accepted({ workspaceId: recordId() }),
  pick_export_destination: record({ destinationToken: recordId(), displayName: prose() }),
  pick_agent_folder: orRefusal(record({ agentFolder: shortText() }), blocked),
  begin_connection: orRefusal(accepted({ connectionId: recordId() }), unsupported, blocked),
  configure_official_client_connection: orRefusal(MutationAccepted, unsupported, failed),
  connect_detected_accounts: record({ results: items(DetectedAccountConnection) }),
  check_connection: orRefusal(MutationAccepted, unsupported, failed),
  disconnect_connection: accepted({
    cleanupStatus: oneOf(['not_required', 'removed', 'required']),
    detail: v.optional(prose()),
  }),
  link_subscription_accounts: MutationAccepted,
  unlink_subscription_account: MutationAccepted,
  configure_workspace_bridge: orRefusal(accepted({
    state: oneOf(['running', 'stopped']),
    reachability: exactly('loopback_only'),
    providerAttachment: exactly('unverified'),
  }), unsupported),
  set_workspace_participation: MutationAccepted,
  create_task: accepted({ taskId: recordId() }),
  update_task_planning_preferences: MutationAccepted,
  attach_workspace_files: orRefusal(accepted({ artifactIds: recordIds() }), unsupported, blocked),
  add_instruction: MutationAccepted,
  send_session_input: MutationAccepted,
  replace_session: MutationAccepted,
  pause_task: MutationAccepted,
  resume_task: MutationAccepted,
  stop_task: MutationAccepted,
  open_session: orRefusal(MutationAccepted, unsupported, failed),
  open_native_url: orRefusal(MutationAccepted, unsupported),
  open_chrome: orRefusal(MutationAccepted, unsupported, failed),
  install_chrome_extension: orRefusal(MutationAccepted, unsupported, failed),
  open_chrome_extensions: orRefusal(MutationAccepted, unsupported, failed),
  close_session: orRefusal(MutationAccepted, blocked),
  cancel_session: orRefusal(MutationAccepted, unsupported, blocked),
  execute_workspace_transfer: accepted({ artifactId: recordId() }),
  access_file: MutationAccepted,
  save_policy: accepted({ cancellationResults: cancellations() }),
  save_model_notes: MutationAccepted,
  undo_model_notes: MutationAccepted,
  refresh_model_notes: accepted({ taskId: recordId() }),
  refresh_subscription_resource: outcome(
    record({ status: exactly('supported'), acceptedRevision: revision(), detail: prose() }),
    record({ status: exactly('unknown'), detail: prose(), retainedRevision: revision() }),
    unsupported,
    failed,
  ),
  apply_update: outcome(
    record({ status: exactly('installing'), version: prose() }),
    record({ status: exactly('deferred'), version: prose(), reason: prose() }),
    unsupported,
  ),
  decide_approval: MutationAccepted,
  pick_job_executable: orRefusal(picked, unsupported),
  create_job_template: accepted({ templateId: recordId() }),
  start_job: orRefusal(accepted({ jobId: recordId() }), unsupported),
  cancel_job: orRefusal(MutationAccepted, unsupported, blocked),
  create_worktree: accepted({ worktreeId: recordId() }),
  integrate_worktree: MutationAccepted,
  remove_worktree: orRefusal(MutationAccepted, blocked),
  execute_export: outcome(completed({ exportDirectoryName: prose() }), stale),
  execute_support_export: outcome(completed({ exportDirectoryName: prose() }), stale),
  execute_deletion: outcome(completed({
    deletedArtifactIds: recordIds(),
    deletedRecordCounts: v.optional(map(v.string(), count())),
  }), unsupported, blocked, stale),
  configure_remote_control: accepted({ state: oneOf(['stopped', 'running', 'failed']), detail: v.optional(prose()) }),
  create_remote_pairing_code: record({ pairingCode: prose(), expiresAt: timestamp() }),
  revoke_remote_device: MutationAccepted,
} satisfies Record<keyof typeof COMMAND_PAYLOADS, v.GenericSchema>;

export type CommandResults = { [K in keyof typeof COMMAND_RESULTS]: v.InferOutput<(typeof COMMAND_RESULTS)[K]> };

export type CommandName = keyof CommandPayloads;

export type CommandEnvelope<K extends CommandName = CommandName> = K extends CommandName ? {
  requestId: DurableId;
  command: K;
  /** Optimistic revision of the authoritative record/snapshot observed by the renderer. */
  expectedRevision: Revision;
  payload: CommandPayloads[K];
} : never;

export type AnyCommandEnvelope = { [K in CommandName]: CommandEnvelope<K> }[CommandName];
