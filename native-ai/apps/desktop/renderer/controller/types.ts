import type { PolicyTogglePath } from '@native-ai/policy/policy';
import type { AccountParticipation, ApprovalChoice, BindingMethod, ModelNotes, SurfaceKey } from '@native-ai/shared';
import type {
  AnyDesktopEventEnvelope,
  CommandResults,
  ReadResults,
  RemoteControlSettingsInput,
  TaskConstraints,
  TaskPlanningPreferences,
} from '../../shared/contracts.ts';
import type { DesktopViewId } from '../navigation.ts';

export interface DesktopAppState {
  view: DesktopViewId;
  busy: boolean;
  error?: string;
  notice?: string;
  bootstrap?: ReadResults['bootstrap'];
  /** Tasks that ended after the first bootstrap read and have not been opened since, which the rail marks new. */
  newlyFinished?: ReadonlySet<string>;
  task?: ReadResults['task'];
  files?: ReadResults['files'];
  filePreview?: ReadResults['file_preview'];
  workspaceTransferPreview?: ReadResults['workspace_transfer_preview'];
  activity?: ReadResults['activity'];
  usage?: ReadResults['usage'];
  subscriptionResources?: ReadResults['subscription_resources'];
  policy?: ReadResults['policy'];
  policyDraft: string;
  policyPreview?: ReadResults['policy_preview'];
  modelNotes?: ReadResults['model_notes'];
  /** Unsaved edits to the model notes, based on `modelNotesDraftRevision`. */
  modelNotesDraft?: ModelNotes;
  /** The `modelNotes.revision` the draft was started from; a save sends it so a newer refresh conflicts. */
  modelNotesDraftRevision?: number;
  providerSetup?: ReadResults['provider_setup'];
  connections?: ReadResults['connection_status'];
  /** True while the owner's Check runs; the rest of the app stays usable. */
  detectingAccounts?: boolean;
  /** What main's latest account detection found. */
  detectedAccounts?: CommandResults['connect_detected_accounts']['results'];
  workspaceParticipation?: ReadResults['workspace_participation'];
  workspaceAuthority?: ReadResults['workspace_authority'];
  approvals?: ReadResults['approvals'];
  jobs?: ReadResults['jobs'];
  exportPreview?: ReadResults['export_preview'];
  diagnosticsPreview?: ReadResults['diagnostics_preview'];
  deletionPreview?: ReadResults['deletion_preview'];
  quitImpact?: ReadResults['quit_impact'];
  updateStatus?: ReadResults['update_status'];
  keepAwake?: ReadResults['keep_awake'];
  /** What this desktop can do with the owner's Google Chrome. */
  chrome?: ReadResults['chrome'];
  remoteControl?: ReadResults['remote_control'];
  remotePairing?: CommandResults['create_remote_pairing_code'];
}

export interface DesktopAppController {
  getState(): DesktopAppState;
  subscribe(listener: () => void): () => void;
  start(): Promise<void>;
  selectView(view: DesktopViewId): void;
  selectWorkspace(workspaceId: string): Promise<void>;
  newTask(): void;
  chooseWorkspace(): Promise<void>;
  createTemporaryWorkspace(): Promise<void>;
  beginConnection(providerId: string, method: BindingMethod): Promise<void>;
  /** The owner's Check: main runs a whole detection now, after any pass it is running. */
  connectDetectedAccounts(): Promise<void>;
  /** Reads again what main's latest detection found, and the accounts, once main says a pass ended. */
  refreshDetection(): Promise<void>;
  openChrome(): Promise<void>;
  /** Installs the extension where Chrome loads it, and copies that folder's path. */
  installChromeExtension(): Promise<void>;
  openChromeExtensions(): Promise<void>;
  configureOfficialClientConnection(connectionId: string): Promise<void>;
  checkConnection(connectionId: string): Promise<void>;
  disconnectConnection(connectionId: string): Promise<void>;
  linkSubscriptionAccounts(accountBindingIds: string[]): Promise<void>;
  unlinkSubscriptionAccount(subscriptionAccountId: string): Promise<void>;
  configureWorkspaceBridge(connectionId: string, enabled: boolean): Promise<void>;
  setWorkspaceAccountParticipation(members: readonly AccountParticipation[], enabled: boolean): Promise<void>;
  /**
   * Turns every account on in one step: `members` approved for the selected folder and every model the connected
   * accounts offer allowed, saved through the policy's own preview. Refused over unsaved policy changes.
   */
  useAllAccounts(members: readonly AccountParticipation[]): Promise<void>;
  /** Asks where a new task's Claude Code and Codex start in the selected workspace; undefined if nothing is chosen. */
  chooseAgentFolder(): Promise<string | undefined>;
  createTask(
    goal: string, agentFolder: string, constraints?: TaskConstraints, planningPreferences?: TaskPlanningPreferences,
  ): Promise<void>;
  updateTaskPlanningPreferences(preferences: TaskPlanningPreferences): Promise<void>;
  refreshSubscriptionResource(targetId: string): Promise<void>;
  attachWorkspaceFiles(): Promise<void>;
  selectTask(taskId: string): Promise<void>;
  addInstruction(text: string): Promise<void>;
  changeTaskState(command: 'pause_task' | 'resume_task'): Promise<void>;
  stopTask(): Promise<void>;
  openSession(sessionId: string): Promise<void>;
  openNativeUrl(sessionId: string): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
  sendSessionInput(sessionId: string, content: string, mode: 'ask' | 'queue'): Promise<void>;
  replaceSession(sessionId: string, text: string, artifactIds: string[]): Promise<void>;
  cancelSession(sessionId: string): Promise<void>;
  accessFile(artifactId: string, disposition: 'reveal' | 'open'): Promise<void>;
  previewFile(artifactId: string): Promise<void>;
  previewWorkspaceTransfer(sourceArtifactId: string, destinationTaskId: string, destinationRelativePath: string): Promise<void>;
  executeWorkspaceTransfer(sourceArtifactId: string, destinationTaskId: string, destinationRelativePath: string): Promise<void>;
  editPolicy(json: string): void;
  editPolicyTree(path: PolicyTogglePath, enabled: boolean): void;
  enableAllPolicyTargets(providerId: string, targets: readonly SurfaceKey[]): void;
  editModelNotes(notes: ModelNotes): void;
  discardModelNotes(): void;
  saveModelNotes(): Promise<void>;
  undoModelNotes(): Promise<void>;
  /** Refreshes the stale notes, or every one. */
  refreshModelNotes(everything: boolean): Promise<void>;
  previewPolicy(): Promise<void>;
  savePolicy(cancelAffectedActiveTurns?: boolean): Promise<void>;
  decideApproval(approvalId: string, choice: ApprovalChoice): Promise<void>;
  createJobTemplate(label: string): Promise<void>;
  startJob(executableId: string, args: string[]): Promise<void>;
  cancelJob(jobId: string): Promise<void>;
  createWorktree(assignmentId: string, baseline: string): Promise<void>;
  integrateWorktree(worktreeId: string, resultCommit: string): Promise<void>;
  removeWorktree(worktreeId: string): Promise<void>;
  previewExport(): Promise<void>;
  executeExport(): Promise<void>;
  previewDiagnostics(): Promise<void>;
  executeSupportExport(includedEntryIds: string[]): Promise<void>;
  /** What deleting the open workspace's files and records, or with `taskId` that task's, would remove. */
  previewDeletion(taskId?: string): Promise<void>;
  executeGeneratedFileDeletion(): Promise<void>;
  executeApplicationRecordDeletion(): Promise<void>;
  /** Deletes the previewed task's files and its records. */
  executeFileAndRecordDeletion(): Promise<void>;
  applyUpdate(): Promise<void>;
  loadRemoteControl(): Promise<void>;
  configureRemoteControl(input: RemoteControlSettingsInput): Promise<void>;
  turnOffRemoteControl(): Promise<void>;
  createRemotePairingCode(): Promise<void>;
  /** Quietly rereads remote-control settings while a pairing code is shown. */
  pollRemotePairing(): Promise<void>;
  revokeRemoteDevice(deviceId: string): Promise<void>;
  /**
   * The owner's own full read, an operation like any other: the phone's Try again and pull to refresh, and its read
   * once a lost link is back, each of which answers, and so clears, the error a read made while away left.
   */
  refresh(): Promise<void>;
  /**
   * The read a wake-up's plan calls for, made quietly: it is no owner operation, so busy, the error and the notice stay
   * as the owner's last operation left them, and a read that fails changes nothing on screen.
   */
  reread(plan: RefreshPlan): Promise<void>;
  loadMoreActivity(): Promise<void>;
}

/**
 * How wide a wake-up's read is. `task` re-reads only the selected task bundle (task, files, activity, usage,
 * approvals, jobs); `full` re-reads the broader application snapshot (bootstrap, providers, connections, workspace
 * authority, quit/update status, and the selected task).
 */
export type RefreshPlan = 'task' | 'full';

/** Props every desktop view receives. */
export interface ViewProps { app: DesktopAppController; state: DesktopAppState }

export interface EventRefreshScheduler { request(event: AnyDesktopEventEnvelope): void; dispose(): void }
