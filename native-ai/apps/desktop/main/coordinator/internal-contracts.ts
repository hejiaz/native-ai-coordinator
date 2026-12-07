import type {
  AnyCommandEnvelope,
  AnyDesktopEventEnvelope,
  AnyReadEnvelope,
  CommandEnvelope,
  CommandName,
  CommandResults,
  ReadEnvelope,
  ReadName,
  ReadResults,
} from '../../shared/contracts.ts';
import {
  anyText, bool, digest, durableId, exactly, int, isRecord, Job, JobTemplate, list, map, oneOf, record, text,
  texts, timestamp, v, variant, Worktree,
} from '@native-ai/shared';
import { WorkspaceBridgeSecretBinding } from '@native-ai/workspace';
import { snapshotRevision } from './projections.ts';

const count = () => int(0);
const LOOPBACK = { reachability: exactly('loopback_only'), providerAttachment: exactly('unverified') };
/** Lists the utility returns are bounded by the reply size; this only stops an unbounded one. */
const bounded = <const T extends v.GenericSchema>(item: T) => list(item, { maxItems: 10_000 });
/** As many durable artifact ids as fit one IPC message, with room for the rest of the request. */
const artifactIds = () => list(durableId(), { maxItems: 1_000 });

export const UpdateStatus = variant('state', [
  record({ state: exactly('idle') }),
  record({ state: exactly('ready'), version: text() }),
  record({ state: exactly('deferred'), version: text(), reason: text() }),
  record({ state: exactly('installing'), version: text() }),
]);
export type UpdateStatus = v.InferOutput<typeof UpdateStatus>;

export const isUpdateStatus = (value: unknown): value is UpdateStatus => v.is(UpdateStatus, value);

const artifactLocation = {
  artifactId: text(),
  relativePath: text(),
  revisionHash: v.optional(digest()),
  worktreeId: v.optional(text()),
  baseCommit: v.optional(text()),
};

/** Where one artifact lives on disk: privileged, so it never leaves the main process. */
const InternalFileAuthority = record({
  workspaceId: text(), ...artifactLocation, workspaceRoot: text(), absolutePath: text(),
});
export type InternalFileAuthority = v.InferOutput<typeof InternalFileAuthority>;

const InternalExportPlan = record({
  workspaceId: text(),
  revision: count(),
  files: bounded(InternalFileAuthority),
  manifest: record({
    schemaVersion: exactly(1),
    workspaceId: text(),
    taskIds: texts({ maxItems: 10_000 }),
    sessionIds: texts({ maxItems: 10_000 }),
    artifacts: bounded(record(artifactLocation)),
  }),
  excludedSensitiveEntries: bounded(anyText()),
});
export type InternalExportPlan = v.InferOutput<typeof InternalExportPlan>;

/** The application records a workspace deletion would remove, and what blocks it. */
const recordCounts = {
  fingerprint: text(), counts: map(v.string(), count()), blockers: bounded(anyText()),
};

const InternalDeletionPlan = record({
  workspaceId: text(),
  revision: count(),
  generatedFiles: bounded(InternalFileAuthority),
  applicationRecords: record(recordCounts),
  /** A task's deletion: its folder, relative to the root, and every file in it no artifact records, by hash. */
  task: v.optional(record({
    taskId: text(), workspaceRoot: text(), folder: text(),
    unrecordedFiles: bounded(record({ workspaceRoot: text(), absolutePath: text(), relativePath: text(),
      revisionHash: digest() })),
  })),
});
export type InternalDeletionPlan = v.InferOutput<typeof InternalDeletionPlan>;

const DiagnosticEntry = record({
  level: oneOf(['debug', 'info', 'warn', 'error']),
  event: text(),
  at: timestamp(),
  fields: v.optional(v.custom<Record<string, unknown>>(isRecord, 'must be an object')),
});

const InternalDiagnosticsSnapshot = record({
  revision: count(),
  writeError: v.optional(text()),
  // Retained diagnostics are up to 8 MiB of short lines; the utility response byte limit is the real bound.
  entries: list(DiagnosticEntry, { maxItems: 200_000 }),
});
export type InternalDiagnosticsSnapshot = v.InferOutput<typeof InternalDiagnosticsSnapshot>;

const request = <const K extends string, const E extends v.ObjectEntries>(kind: K, fields: E) =>
  record({ kind: exactly(kind), ...fields });

/** What main asks of the utility; main builds these itself, never from renderer input. */
export const DesktopInternalRequest = variant('kind', [
  request('register_workspace', {
    workspaceId: text(), absolutePath: text(), displayName: text(), expectedRevision: count(),
  }),
  request('connect_official_client', { providerId: text(), executable: text() }),
  request('connect_browser_accounts', { providerIds: v.optional(texts({ maxItems: 100 })) }),
  request('attach_user_files', {
    workspaceId: text(), taskId: text(), selectedPaths: texts({ maxItems: 32 }), expectedRevision: count(),
  }),
  request('resolve_artifact', { workspaceId: text(), artifactId: text() }),
  request('workspace_root', { workspaceId: text() }),
  request('export_plan', { workspaceId: text() }),
  request('deletion_plan', { workspaceId: text(), taskId: v.optional(text()) }),
  request('diagnostics_snapshot', {}),
  request('configure_workspace_bridge', {
    ...v.partial(WorkspaceBridgeSecretBinding, ['bearerToken', 'pathSecret']).entries, enabled: bool(),
  }),
  request('restore_workspace_bridges', { configs: list(WorkspaceBridgeSecretBinding, { maxItems: 128 }) }),
  request('stage_update', { version: text() }),
  request('update_status', {}),
  request('begin_update_install', { version: text() }),
  request('delete_workspace_records', { workspaceId: text(), taskId: v.optional(text()), expectedFingerprint: text() }),
  request('mark_artifacts_unavailable', { workspaceId: text(), artifactIds: artifactIds() }),
  request('list_jobs', { workspaceId: text() }),
  request('create_job_template', {
    workspaceId: text(),
    templateId: text(),
    label: text(),
    executable: text(),
    executableSha256: digest(),
    fixedArgs: list(anyText(), { maxItems: 64 }),
    allowUserArgs: bool(),
    timeoutMs: int(1),
  }),
  request('start_job_template', {
    workspaceId: text(), templateId: text(), args: list(anyText(), { maxItems: 64 }), jobId: text(),
    taskId: v.optional(text()),
  }),
  request('cancel_job', { workspaceId: text(), jobId: text() }),
  request('wait_job', { workspaceId: text(), jobId: text() }),
  request('create_worktree', {
    workspaceId: text(), assignmentId: text(), worktreeId: text(), baseline: text(), expectedRevision: count(),
  }),
  request('integrate_worktree', {
    workspaceId: text(), worktreeId: text(), resultCommit: text(), expectedRevision: count(),
  }),
  request('remove_worktree', { workspaceId: text(), worktreeId: text(), expectedRevision: count() }),
  request('run_until_idle', {}),
  request('pause_runtime_for_interruption', {}),
  request('reconcile_runtime_after_interruption', {}),
  request('shutdown_jobs', {}),
  request('keep_awake_status', {}),
]);
export type DesktopInternalRequest = v.InferOutput<typeof DesktopInternalRequest>;
export type DesktopInternalKind = DesktopInternalRequest['kind'];
export type DesktopInternalRequestFor<K extends DesktopInternalKind> = Extract<DesktopInternalRequest, { kind: K }>;

/** A connected account, and whether its latest observation lets it be used now; why not, when it does not. */
const ConnectedAccount = record({
  connectionId: text(), providerId: text(), connected: bool(), detail: v.optional(text()),
});
/** A provider origin a browser profile's identify got no answer from, and why; the profile when an answer named it. */
const UnreachableOrigin = record({
  providerId: text(), providerOrigin: text(), browserProfileId: v.optional(text()), reason: text(),
});
const worktreeChange = () => record({ revision: count(), worktree: Worktree });

/** What the utility returns for each internal request. */
export const INTERNAL_RESULTS = {
  register_workspace: record({ workspaceId: text(), acceptedRevision: count() }),
  connect_official_client: ConnectedAccount,
  connect_browser_accounts: record({ accounts: bounded(ConnectedAccount), unreachable: bounded(UnreachableOrigin) }),
  attach_user_files: record({ acceptedRevision: count(), artifactIds: texts({ maxItems: 32 }) }),
  resolve_artifact: InternalFileAuthority,
  workspace_root: record({ rootPath: text() }),
  export_plan: InternalExportPlan,
  deletion_plan: InternalDeletionPlan,
  diagnostics_snapshot: InternalDiagnosticsSnapshot,
  configure_workspace_bridge: record({
    workspaceId: text(), connectionId: text(), state: oneOf(['running', 'stopped']), ...LOOPBACK,
  }),
  restore_workspace_bridges: record({ restored: count(), ...LOOPBACK }),
  stage_update: UpdateStatus,
  update_status: UpdateStatus,
  begin_update_install: UpdateStatus,
  delete_workspace_records: record({ workspaceId: text(), ...recordCounts }),
  mark_artifacts_unavailable: record({ workspaceId: text(), artifactIds: artifactIds() }),
  list_jobs: record({
    revision: count(),
    jobs: bounded(Job),
    templates: bounded(JobTemplate),
    worktreeRevision: count(),
    worktrees: bounded(Worktree),
  }),
  create_job_template: record({ revision: count(), template: JobTemplate }),
  start_job_template: record({ revision: count(), job: v.optional(Job) }),
  cancel_job: record({ revision: count(), job: v.optional(Job), result: text() }),
  wait_job: record({ revision: count(), job: Job }),
  create_worktree: worktreeChange(),
  integrate_worktree: worktreeChange(),
  remove_worktree: worktreeChange(),
  run_until_idle: record({ processed: count(), pending: count(), nextWakeAt: v.nullable(timestamp()) }),
  pause_runtime_for_interruption: record({ status: exactly('paused') }),
  reconcile_runtime_after_interruption: record({ status: exactly('resumed') }),
  shutdown_jobs: record({ stoppedJobIds: texts({ maxItems: 10_000 }) }),
  keep_awake_status: record({ keepAwake: bool() }),
} satisfies Record<DesktopInternalKind, v.GenericSchema>;

export type DesktopInternalResults = {
  [K in DesktopInternalKind]: v.InferOutput<(typeof INTERNAL_RESULTS)[K]>;
};
export type DesktopInternalResult = DesktopInternalResults[DesktopInternalKind];

/** Operations the privileged main process (or its remote-control wrapper) completes without the utility. */
export const MAIN_ONLY_COMMANDS = [
  'pick_workspace', 'create_temporary_workspace', 'select_workspace', 'attach_workspace_files',
  'pick_export_destination', 'pick_agent_folder', 'begin_connection',
  'configure_official_client_connection', 'connect_detected_accounts', 'configure_workspace_bridge', 'pick_job_executable', 'create_job_template',
  'start_job', 'cancel_job', 'create_worktree', 'integrate_worktree', 'remove_worktree', 'access_file',
  'open_native_url', 'open_chrome', 'install_chrome_extension', 'open_chrome_extensions',
  'execute_export', 'execute_support_export', 'execute_deletion', 'apply_update',
  'configure_remote_control', 'create_remote_pairing_code', 'revoke_remote_device',
] as const satisfies readonly CommandName[];
export const MAIN_ONLY_READS = [
  'jobs', 'file_preview', 'export_preview', 'deletion_preview', 'diagnostics_preview', 'update_status', 'keep_awake',
  'chrome', 'detected_accounts', 'remote_control',
] as const satisfies readonly ReadName[];

export type UtilityCommandName = Exclude<CommandName, typeof MAIN_ONLY_COMMANDS[number]>;
export type UtilityReadName = Exclude<ReadName, typeof MAIN_ONLY_READS[number]>;
export type UtilityCommandEnvelope = CommandEnvelope<UtilityCommandName>;
export type UtilityReadEnvelope = ReadEnvelope<UtilityReadName>;

const MAIN_ONLY_COMMAND_SET: ReadonlySet<string> = new Set(MAIN_ONLY_COMMANDS);
const MAIN_ONLY_READ_SET: ReadonlySet<string> = new Set(MAIN_ONLY_READS);

export function assertUtilityCommand(envelope: AnyCommandEnvelope): asserts envelope is UtilityCommandEnvelope {
  if (MAIN_ONLY_COMMAND_SET.has(envelope.command)) {
    throw new TypeError(`command is handled by the desktop main process: ${envelope.command}`);
  }
}

export function assertUtilityRead(envelope: AnyReadEnvelope): asserts envelope is UtilityReadEnvelope {
  if (MAIN_ONLY_READ_SET.has(envelope.read)) {
    throw new TypeError(`read is handled by the desktop main process: ${envelope.read}`);
  }
}

/** The public operations the coordinator utility serves. */
export interface UtilityServiceFacade {
  command<K extends UtilityCommandName>(request: CommandEnvelope<K>): Promise<CommandResults[K]>;
  read<K extends UtilityReadName>(request: ReadEnvelope<K>): Promise<ReadResults[K]>;
}

/** Main-to-utility capability. It is deliberately absent from window.nativeAI. */
export interface PrivilegedUtilityFacade extends UtilityServiceFacade {
  internal<K extends DesktopInternalKind>(
    request: DesktopInternalRequestFor<K>,
  ): Promise<DesktopInternalResults[K]>;
  subscribe(listener: (event: AnyDesktopEventEnvelope) => void): () => void;
}

/** Stable optimistic revision for one renderer-addressable artifact authority. */
export function artifactAuthorityRevision({ artifactId, relativePath, revisionHash }:
  Pick<InternalFileAuthority, 'artifactId' | 'relativePath' | 'revisionHash'>): number {
  return snapshotRevision({ artifactId, relativePath, revisionHash });
}
