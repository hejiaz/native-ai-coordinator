import type {
  ArtifactResolver,
  EndpointUnavailable,
  NativeAdapter,
  OptionalOperationResult,
} from '@native-ai/endpoint';
import type { PlannerDecision, RouterInput } from '@native-ai/routing';
import type {
  AccountBindingRecord,
  AccountObservationRecord,
  ArtifactRef,
  AssignmentRecord,
  AttemptRecord,
  EventRecord,
  InstructionRecord,
  NativeSessionRecord,
  OutcomeRecord,
  ResolvedTarget,
  SubscriptionResourceRecord,
  TaskConstraints,
  TaskPlanningPreferences,
  TaskRecord,
} from '@native-ai/shared';
import type {
  CoordinatorDatabase,
  DispatchConfirmationRecord,
  NativeTurnRecord,
  RouterTurnRecord,
  SessionInputRecord,
} from '../database.ts';

export interface Clock {
  now(): string;
  after(milliseconds: number): string;
}

export interface IdGenerator { next(prefix: string): string }

export interface EndpointLocationContext {
  workspaceId: string;
  workspaceRoot: string;
  additionalWorkspaceRoots: readonly string[];
}

export interface EndpointResolutionContext extends EndpointLocationContext {
  /** Authoritative, workspace-scoped lookup re-evaluated by the adapter immediately before native send. */
  resolveArtifact: ArtifactResolver;
  /** The coordinator session the adapter will serve, when there is one; adapters may key native resources by it. */
  sessionId?: string;
  /**
   * The exact input revisions (`artifactId@revisionHash`) the session's delivered turns carried, read when a turn is
   * sent; empty unless the policy skips unchanged uploads. Absent without a session.
   */
  receivedInputRevisions?(): Promise<ReadonlySet<string>>;
}

export interface EndpointResolver {
  resolve(target: ResolvedTarget, context: EndpointResolutionContext): Promise<NativeAdapter | EndpointUnavailable>;
  /**
   * Frees what the closed session keyed by `context.sessionId` held on its native surface, such as a browser tab,
   * without changing the conversation. Rejects when the release did not happen, so the coordinator tries it again by
   * the one wait rule. Absent when a transport holds nothing per session.
   */
  releaseSession?(target: ResolvedTarget, context: EndpointResolutionContext): Promise<void>;
  /**
   * Lets the native surface of the open session keyed by `context.sessionId` stop keeping itself loaded, such as a
   * browser tab, once storage no longer holds the session (its task ended). It never touches a turn or the
   * conversation. Rejects when the release did not happen, as releaseSession does. Absent when a transport holds
   * nothing per session.
   */
  releaseHold?(target: ResolvedTarget, context: EndpointResolutionContext): Promise<void>;
}

/**
 * Asks the owner of an account's facts, at that moment: the extension's identify on the provider's page for a browser
 * account, the client's own account and model reads for an official client. The answer is the binding's latest
 * observation.
 */
export interface AccountObserver {
  observe(binding: AccountBindingRecord): Promise<AccountObservationRecord>;
}

/**
 * Native routing judgment. A router that runs a native turn queues it on the chat path every turn takes and throws
 * until that turn settles; it never opens a chat, sends, observes or cancels a turn itself.
 */
export interface CoordinatorRouter {
  decide(input: RouterInput, context: RouterDecisionContext): Promise<PlannerDecision>;
}

export interface RouterDecisionContext {
  routingRunId: string;
  taskId: string;
  workspaceId: string;
  routerEligible: ResolvedTarget[];
}

export interface CoordinatorServiceOptions {
  database: CoordinatorDatabase;
  endpointResolver: EndpointResolver;
  router: CoordinatorRouter;
  clock?: Clock;
  ids?: IdGenerator;
  instanceId: string;
  leaseMs?: number;
  /** Answers whether a saved account is signed in now; checkAccounts keeps each answer. */
  accountObserver?: AccountObserver;
}

export interface CreateTaskCommand {
  workspaceId: string;
  goal: string;
  /** Where the task's official clients start: AGENT_FOLDER_ROOT or a folder in the workspace (see agentDirectory). */
  agentFolder: string;
  constraints?: TaskConstraints;
  planningPreferences?: TaskPlanningPreferences;
}

export interface AddWorkspaceCommand {
  workspaceId: string;
  rootPath: string;
  displayName: string;
  additionalRootPaths?: string[];
  accountParticipation?: import('@native-ai/shared').AccountParticipation[];
}

export interface RunUntilIdleOptions { maxOperations?: number }
/**
 * Why local dispatch is paused. Each reason is lifted on its own; `host` is the reason a caller that names none
 * holds, and the one a reconciled interruption hands back to its caller.
 */
export type DispatchPauseReason = 'interruption' | 'update_install' | 'host';
export interface RunUntilIdleResult { processed: number; pending: number; nextWakeAt: string | null }

export interface SendSessionInputCommand {
  taskId: string;
  sessionId: string;
  content: string;
  mode: 'ask' | 'queue';
  expectedSessionRevision: number;
}

export interface DispatchConfirmationDecisionResult {
  confirmation: DispatchConfirmationRecord;
}

export type SubscriptionResourceRefreshResult =
  | { status: 'supported'; record: SubscriptionResourceRecord; snapshotRevision: number }
  | { status: 'unsupported' | 'unknown' | 'failed'; detail: string };

export type SessionReopenResult = OptionalOperationResult<{ session: NativeSessionRecord }>;

export interface CoordinatorTaskView {
  task: TaskRecord;
  instructions: InstructionRecord[];
  sessions: NativeSessionRecord[];
  /** The task's router chats. */
  routerSessions: NativeSessionRecord[];
  /**
   * The task's latest router turn (readPlannerTurn), or null before one: the chat it went to is the task's current
   * planner, and its cancellation is the planner's.
   */
  plannerTurn: RouterTurnRecord | null;
  /** The turns holding the view's sessions now, of every kind and task, and the task's router turn holding its chat. */
  activeTurns: NativeTurnRecord[];
  assignments: AssignmentRecord[];
  attempts: AttemptRecord[];
  artifacts: ArtifactRef[];
  outcomes: OutcomeRecord[];
  events: EventRecord[];
  sessionInputs: SessionInputRecord[];
  /** By session id, why the store would refuse to close that session now (readSessionCloseRefusals); none it would close. */
  closeRefusals: Record<string, string>;
}

export type CoordinatorEvent = { type: string; taskId?: string; detail?: string };
export type CoordinatorSubscriber = (event: CoordinatorEvent) => void;
