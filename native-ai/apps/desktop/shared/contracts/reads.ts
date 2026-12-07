import {
  AccountGroup, AccountParticipation, BINDING_METHODS, bool, CAPABILITY_EVIDENCE_SOURCES, exactly, int, map,
  ModelNotes, ModelNotesRefresh, NATIVE_SESSION_STATES, oneOf, percent, record, SubscriptionAccountFields,
  TaskConstraints, TaskPlanningPreferences, timestamp, v, WorkspaceTreeSnapshot,
} from '@native-ai/shared/browser';

import { COMMAND_PAYLOADS, DetectedAccountConnection } from './commands.ts';
import {
  count, durableId, empty, items, longText, providerNamedId, prose, recordId, recordIds, revision, shortText, withIds,
  type DurableId,
} from './fields.ts';
import {
  ActivitySummary, ApprovalSummary, FileSummary, JobSummary, Lifecycle, SeatIdentity, SessionSummary,
  TaskConversationItem, TaskProgressProjection, TaskSummary, UsageSummary, WorkspaceSummary,
} from './read-summaries.ts';
import { TaskTeamProjection } from './team.ts';

export * from './read-summaries.ts';
export * from './team.ts';

/** What each read accepts from the renderer, as the schema the main process validates it with. */
export const READ_PARAMS = {
  bootstrap: empty(),
  task: withIds('taskId'),
  files: withIds('workspaceId'),
  file_preview: record({ workspaceId: durableId(), artifactId: durableId(), expectedRevision: revision() }),
  session: withIds('sessionId'),
  activity: record({ taskId: durableId(), before: v.optional(durableId()), limit: v.optional(int(1, 100)) }),
  usage: withIds('taskId'),
  subscription_resources: withIds('workspaceId'),
  policy: empty(),
  policy_preview: record({ policyJson: longText() }),
  model_notes: empty(),
  connection_status: empty(),
  provider_setup: empty(),
  workspace_participation: withIds('workspaceId'),
  workspace_authority: withIds('workspaceId'),
  workspace_transfer_preview: record({
    sourceArtifactId: durableId(),
    destinationTaskId: durableId(),
    destinationRelativePath: shortText(),
  }),
  approvals: record({ taskId: v.optional(durableId()) }),
  jobs: withIds('workspaceId'),
  export_preview: withIds('workspaceId'),
  diagnostics_preview: empty(),
  /** With a task id, what deleting that task's files and records would remove. */
  deletion_preview: record({ workspaceId: durableId(), taskId: v.optional(durableId()) }),
  quit_impact: empty(),
  update_status: empty(),
  keep_awake: empty(),
  chrome: empty(),
  detected_accounts: empty(),
  remote_control: empty(),
};

export type ReadParams = { [K in keyof typeof READ_PARAMS]: v.InferOutput<(typeof READ_PARAMS)[K]> };

const snapshot = <const E extends v.ObjectEntries>(entries: E) => record({ revision: revision(), ...entries });

const PlanningDecision = record({
  kind: oneOf(['send', 'ask', 'wait', 'finish']),
  reconsiderWhen: items(prose()),
  /** What the router was shown: the available options, with the chosen ones marked, and why others were not. */
  targets: v.optional(record({
    offered: items(record({ identity: SeatIdentity, surfaceId: providerNamedId(), chosen: bool() })),
    unavailable: items(record({ identity: SeatIdentity, reason: prose(), until: v.nullable(timestamp()) })),
  })),
});

const PlanningFrontier = record({
  decisionId: recordId(),
  reconsiderWhen: items(prose()),
  actions: items(record({
    actionId: recordId(),
    label: prose(),
    assignmentId: v.optional(recordId()),
    status: prose(),
    /** The session's target once the action has one, else the target the router was shown. */
    target: v.optional(SeatIdentity),
    lifecycle: Lifecycle,
    inputArtifacts: v.optional(items(record({ artifactId: recordId(), revisionHash: prose() }))),
  })),
});

const measured = (value: v.GenericSchema<unknown, number | null>) =>
  record({ value, confidence: oneOf(['measured', 'unknown']) });

const TaskRead = snapshot({
  taskId: recordId(),
  workspaceId: recordId(),
  goal: prose(),
  status: prose(),
  /** Where the task's Claude Code and Codex start, relative to the workspace root; '.' is the root itself. */
  agentFolder: shortText(),
  /** When the owner's stop stopped the task, and how many queued steps it cancelled; only on a stopped task. */
  stoppedAt: v.optional(timestamp()),
  queuedStepsCancelled: v.optional(count()),
  progress: TaskProgressProjection,
  constraints: v.optional(TaskConstraints),
  planning: record({
    preferenceRevision: revision(),
    preferences: TaskPlanningPreferences,
    planner: v.optional(record({
      sessionId: recordId(),
      /** The chat's revision, which opening it in its product names. */
      revision: revision(),
      /** Its conversation URL, as a session summary has it: only while that is on the provider's own site. */
      nativeUrl: v.optional(prose()),
      identity: SeatIdentity,
      selectionExplanation: prose(),
      /** The task pins a planner, and the one planning is another target. */
      pinnedUnavailable: bool(),
    })),
    latestDecision: v.optional(PlanningDecision),
    frontier: v.optional(PlanningFrontier),
    /** The planner's own plan, the instruction it was written for, and whether a newer one came since. */
    plan: v.optional(record({ text: prose(), instructionRevision: revision(), stale: bool() })),
  }),
  conversation: items(TaskConversationItem),
  efficiency: record({
    sessionReuseCount: count(),
    uploadBytesAvoided: measured(v.nullable(count())),
    setupMaintenanceMs: measured(v.nullable(count())),
  }),
  sessions: items(SessionSummary),
  /** Who is on the task, what they hold, and which exact revisions moved between them. */
  team: TaskTeamProjection,
});

const SubscriptionResourceItem = record({
  resourceId: recordId(),
  /** Participating targets within the stored quota scope's current exact catalog coverage. */
  targets: items(SeatIdentity),
  providerId: recordId(),
  accountBindingId: recordId(),
  quotaPoolId: recordId(),
  quotaScopeId: recordId(),
  surfaceIds: items(providerNamedId()),
  state: oneOf(['fresh', 'stale', 'unknown']),
  ordinaryUsageAllowed: v.nullable(bool()),
  planLabel: v.nullable(prose()),
  /** What is left in the binding window, as the planner is shown it; null unless every window's usage is known. */
  remainingPercent: v.nullable(percent()),
  /** Main's verdict that the pool has no usage left: reported exhausted, or a window used up. */
  spent: bool(),
  source: prose(),
  confidence: oneOf(['reported', 'derived', 'unknown']),
  observedAt: timestamp(),
  expiresAt: v.optional(timestamp()),
  /** Exact catalog target a no-turn refresh of this pool can name; absent when no covered target can report it. */
  refreshTargetId: v.optional(providerNamedId()),
  /** The most-used window, present only when every window's usage is known. */
  binding: v.optional(record({
    windowId: prose(),
    kind: oneOf(['5h', 'daily', 'weekly', 'other']),
    resetsAt: v.nullable(timestamp()),
  })),
});

const ConnectionTarget = record({
  identity: SeatIdentity,
  surfaceId: providerNamedId(),
  /** Available while its account's latest observation is signed in to the subscription. */
  availability: oneOf(['available', 'unavailable']),
  /** Why the target's account cannot be used now. */
  availabilityDetail: v.optional(prose()),
  policyStatus: oneOf(['enabled', 'disabled']),
  /** Whether it can plan, a chat or an official client, as its provider package declares. */
  plans: bool(),
  /** Whether its mode searches the web, so it may refresh the model notes, as its provider package declares. */
  searchesWeb: bool(),
  /** What its provider package says to expect of its mode, when that is not usual. */
  expectation: v.optional(prose()),
  /**
   * Whether it reads and writes the workspace itself, so its account may take the workspace bridge; a chat that takes
   * a step's files inline does not, though it lists workspace read and write.
   */
  reachesWorkspace: bool(),
  supportedOperations: items(prose()),
  settingEvidence: oneOf(CAPABILITY_EVIDENCE_SOURCES),
  confidence: oneOf(['high', 'medium', 'low', 'unknown']),
});

const WorkspaceBridge = record({
  workspaceId: recordId(),
  connectionId: recordId(),
  state: exactly('running'),
  reachability: exactly('loopback_only'),
  providerAttachment: exactly('unverified'),
});

export const RemoteDeviceSummary = record({ deviceId: recordId(), label: prose(), pairedAt: timestamp() });
export type RemoteDeviceSummary = v.InferOutput<typeof RemoteDeviceSummary>;

export const RemoteControlStatus = snapshot({
  ...COMMAND_PAYLOADS.configure_remote_control.entries,
  state: oneOf(['stopped', 'running', 'failed']),
  detail: v.optional(prose()),
  serveCommand: prose(),
  devices: items(RemoteDeviceSummary),
});
export type RemoteControlStatus = v.InferOutput<typeof RemoteControlStatus>;

const entry = { artifactId: recordId(), relativePath: prose() };

/** What each read returns, as the schema the main process checks a coordinator reply against. */
export const READ_RESULTS = {
  bootstrap: snapshot({
    workspaceId: v.optional(recordId()),
    activeTaskId: v.optional(recordId()),
    developmentMode: v.optional(prose()),
    workspaces: items(WorkspaceSummary),
    tasks: items(TaskSummary),
    /** Each session bound to a workspace, once per workspace, in its stored lifecycle state. */
    sessions: items(record({
      sessionId: recordId(), workspaceId: recordId(), identity: SeatIdentity, state: oneOf(NATIVE_SESSION_STATES),
    })),
  }),
  task: TaskRead,
  files: snapshot({ workspaceId: recordId(), artifacts: items(FileSummary), tree: WorkspaceTreeSnapshot }),
  file_preview: snapshot({
    artifactId: recordId(),
    mediaType: oneOf(['text', 'markdown', 'unsupported']),
    content: v.optional(v.string()),
  }),
  session: snapshot({ session: SessionSummary }),
  activity: snapshot({
    taskId: recordId(), entries: items(ActivitySummary), hasMore: bool(), nextCursor: v.optional(recordId()),
  }),
  usage: snapshot({ taskId: recordId(), items: items(UsageSummary) }),
  subscription_resources: snapshot({
    workspaceId: recordId(),
    items: items(SubscriptionResourceItem),
    /** For each workspace account with a surface no item covers, the exact target its first allowance check uses. */
    accountChecks: items(SeatIdentity),
  }),
  policy: snapshot({ policyJson: prose() }),
  /** Revision 0 is the shipped seed. */
  model_notes: snapshot({ notes: ModelNotes, refresh: v.nullable(ModelNotesRefresh) }),
  policy_preview: snapshot({
    eligibleTargetIds: items(providerNamedId()),
    errors: items(prose()),
    affectedQueuedAttemptIds: recordIds(),
    affectedActiveSessionIds: recordIds(),
  }),
  connection_status: snapshot({
    /** Each connected account: connected or not, with the reason its latest observation gave. */
    connections: items(record({
      /** The connection's account binding id, its one name. */
      connectionId: recordId(),
      revision: revision(),
      providerId: recordId(),
      method: oneOf(BINDING_METHODS),
      /** The account's product and method, as the provider manifest names its connection: 'OpenAI Codex client'. */
      label: prose(),
      modes: items(record({ nativeModeId: recordId(), accountGroup: AccountGroup })),
      /** The account's name as its provider shows it; absent where it shows only an id no one knows (an avatar's). */
      accountName: v.optional(prose()),
      status: oneOf(['connected', 'not_connected']),
      billing: prose(),
      /** Why the account cannot be used now. */
      detail: v.optional(prose()),
      /** When its account's owner last answered whether it is signed in; null before the first answer. */
      checkedAt: v.nullable(timestamp()),
    })),
    targets: items(ConnectionTarget),
    subscriptionAccounts: items(record(SubscriptionAccountFields)),
  }),
  provider_setup: snapshot({
    methods: items(record({
      providerId: recordId(),
      method: oneOf(BINDING_METHODS),
      label: prose(),
      origin: prose(),
      credentialNotice: prose(),
    })),
    termsDisclosures: items(record({
      providerId: recordId(),
      nativeModeId: recordId(),
      /** The product name the provider manifest gives the mode. */
      displayName: prose(),
      label: oneOf(['compatible', 'ambiguous', 'incompatible']),
      clauseRef: prose(),
      personalUseRationale: prose(),
      documentedPermission: v.optional(prose()),
    })),
    /** Products the manifest names but the app cannot drive, each by its product name, with why. */
    candidates: v.optional(items(record({
      providerId: recordId(), nativeModeId: recordId(), displayName: prose(), reason: prose(),
    }))),
  }),
  workspace_participation: snapshot({ workspaceId: recordId(), accountParticipation: items(AccountParticipation) }),
  workspace_authority: snapshot({
    workspaceId: recordId(),
    workspaceBridges: v.optional(items(WorkspaceBridge)),
  }),
  workspace_transfer_preview: snapshot({
    previewToken: recordId(),
    sourceArtifactId: recordId(),
    sourceWorkspaceId: recordId(),
    sourceRevisionHash: prose(),
    destinationTaskId: recordId(),
    destinationWorkspaceId: recordId(),
    destinationRelativePath: prose(),
    warning: prose(),
  }),
  approvals: snapshot({ items: items(ApprovalSummary) }),
  jobs: snapshot({
    worktreeRevision: revision(),
    items: items(JobSummary),
    availableExecutables: items(record({ executableId: recordId(), label: prose(), allowUserArgs: bool() })),
    worktrees: items(record({
      worktreeId: recordId(),
      assignmentId: recordId(),
      baselineCommit: prose(),
      resultCommit: v.optional(prose()),
      state: oneOf(['active', 'integrating', 'integrated', 'cleanup_blocked', 'removing', 'removed']),
    })),
  }),
  export_preview: snapshot({
    previewId: recordId(),
    ordinaryFileCount: count(),
    entries: items(record({ ...entry, revisionHash: v.optional(prose()) })),
    excludedSensitiveEntries: items(prose()),
  }),
  diagnostics_preview: snapshot({
    previewId: recordId(),
    writeStatus: oneOf(['healthy', 'failed']),
    writeError: v.optional(prose()),
    entries: items(record({
      entryId: recordId(),
      level: oneOf(['debug', 'info', 'warn', 'error']),
      event: prose(),
      at: timestamp(),
      fields: v.optional(map(v.string(), v.unknown())),
    })),
  }),
  deletion_preview: snapshot({
    previewId: recordId(),
    entries: items(record(entry)),
    scopes: items(record({
      scope: oneOf(['application_records', 'generated_files', 'provider_content']),
      supported: bool(),
      warning: prose(),
    })),
    applicationRecords: record({
      counts: map(v.string(), count()),
      blockers: items(prose()),
    }),
    /** A task's deletion: the task, and the files in its folder that no artifact records. */
    task: v.optional(record({ taskId: recordId(), unrecordedFiles: items(prose()) })),
  }),
  quit_impact: snapshot({ localJobIds: recordIds(), unobservedSessionIds: recordIds() }),
  update_status: snapshot({
    /** `disabled`: this build has no signed update feed. */
    state: oneOf(['disabled', 'idle', 'ready', 'deferred', 'installing']),
    /** The update's version. */
    version: v.optional(prose()),
    reason: v.optional(prose()),
    /** The version running, as the app reports it; absent where the build reports none. */
    runningVersion: v.optional(prose()),
  }),
  /** Whether the app holds the computer awake now: running work, with keep-awake on in the policy. */
  keep_awake: snapshot({ keepingAwake: bool() }),
  /**
   * Whether this desktop can open the owner's Google Chrome; and, where it can install the extension, the folder Chrome
   * loads it from, which the setup steps copy.
   */
  chrome: snapshot({ canOpen: bool(), extensionFolder: v.optional(prose()) }),
  /** What main's latest account detection found, or that it is checking the pages now; nothing before launch's pass. */
  detected_accounts: snapshot({ results: items(DetectedAccountConnection) }),
  remote_control: RemoteControlStatus,
} satisfies Record<keyof typeof READ_PARAMS, v.GenericSchema>;

export type ReadResults = { [K in keyof typeof READ_RESULTS]: v.InferOutput<(typeof READ_RESULTS)[K]> };

export type ReadName = keyof ReadParams;

export type ReadEnvelope<K extends ReadName = ReadName> = K extends ReadName ? {
  requestId: DurableId;
  read: K;
  params: ReadParams[K];
} : never;

export type AnyReadEnvelope = { [K in ReadName]: ReadEnvelope<K> }[ReadName];
