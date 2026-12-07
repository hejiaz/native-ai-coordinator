import {
  exactly,
  InputHeadings,
  int,
  record,
  ResolvedTarget,
  RouterReplySchema,
  revisionMap,
  text,
  texts,
  v,
  variant,
  type AttemptRecord,
  type ModelNotes,
  type NativeSessionRecord,
  type CancellationEvidence,
} from '@native-ai/shared';
import type { DerivedTarget, UserPolicy } from '@native-ai/policy';
import {
  completesWithoutReply, RouterBriefing,
  type DispatchConfirmationRecord, type RouterTurnRecord, type SessionInputTurnRecord, type StoredSessionInput,
} from './validation/records/turns.ts';

export { completesWithoutReply };
export type { DispatchConfirmationRecord, RouterTurnRecord, SessionInputTurnRecord };

export interface CoordinatorDatabaseOptions {
  /** Electron's app.getPath('userData') in production; a temporary directory in tests. */
  userDataDir: string;
  databaseFileName?: string;
  /**
   * The targets to plan and send over in place of those the saved accounts offer, as the development fake provider
   * supplies its own.
   */
  targets?: () => readonly DerivedTarget[];
}

export type DesktopCommandStart =
  | { status: 'started' }
  | { status: 'pending' }
  | { status: 'completed'; result: unknown }
  | { status: 'failed'; detail: string };

/**
 * An exact-session input. An Ask or queued input becomes its own native turn (a SessionInputTurnRecord with the input's
 * id) once its session is free; the stored row then only says that it started, and from then on its state and every
 * field below the marker are read from that turn.
 */
export type SessionInputRecord = Omit<StoredSessionInput, 'state'> & {
  state: StoredSessionInput['state'] | 'acknowledged' | 'answered' | 'unknown' | 'failed';
  // Read from an Ask or queued input's turn.
  sendStartedAt?: string;
  capacityPoolId?: string;
  nativeTurnId?: string;
  cancellation?: CancellationEvidence;
  answer?: string;
};

export interface VersionedPolicy { revision: number; policy: UserPolicy; createdAt: string }
/** Revision 0 is the shipped seed, which has no creation time. */
export interface VersionedModelNotes { revision: number; notes: ModelNotes; createdAt: string | null }

export interface PolicyPreview {
  currentRevision: number;
  nextRevision: number;
  policy: UserPolicy;
  eligibleTargetIds: string[];
  errors: string[];
}

export type QueueKind =
  | 'route' | 'open_session' | 'send' | 'ask' | 'observe' | 'collect' | 'cancel' | 'reconcile'
  | 'release_surface';
export type QueueState = 'ready' | 'leased' | 'done' | 'failed';

/** How urgently each kind of queue item is claimed, unless the code that queues one says otherwise. */
export const QUEUE_URGENCY: Record<QueueKind, number> = {
  cancel: 100,
  ask: 90,
  route: 70,
  reconcile: 80,
  collect: 65,
  open_session: 50,
  send: 45,
  observe: 40,
  release_surface: 30,
};

export interface QueueItemRecord {
  queueItemId: string;
  taskId: string | null;
  kind: QueueKind;
  urgency: number;
  availableAt: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  state: QueueState;
  payload: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** A routing run's wait when no router target has usage left and each one's reset is known; a route is queued then. */
export const ROUTERS_OUT_OF_USAGE = 'every router target is out of usage';

export interface RoutingRunRecord {
  routingRunId: string;
  taskId: string;
  state: 'running' | 'completed' | 'stale' | 'failed';
  inputRevision: number;
  policyRevision: number;
  payload: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** Any native turn record. */
export type NativeTurnRecord = AttemptRecord | RouterTurnRecord | SessionInputTurnRecord;

export function isRouterTurn(turn: NativeTurnRecord): turn is RouterTurnRecord {
  return turn.request.requestKind === 'router';
}

export function isSessionInputTurn(turn: NativeTurnRecord): turn is SessionInputTurnRecord {
  return turn.request.requestKind === 'session_input';
}

export function isWorkerTurn(turn: NativeTurnRecord): turn is AttemptRecord {
  return turn.request.requestKind === 'worker';
}

export type SessionCancellationRequestResult =
  | { status: 'queued' | 'already_requested'; attemptId: string; taskId: string }
  | { status: 'already_terminal' };

export interface WorkspaceDeletionPreview {
  workspaceId: string;
  fingerprint: string;
  counts: Record<string, number>;
  blockers: string[];
}

export interface DispatchReservation {
  attempt: AttemptRecord;
  queueItem: QueueItemRecord;
}

export type BeginAttemptSendResult =
  | { status: 'started'; attempt: NativeTurnRecord }
  | { status: 'rejected'; reason: string; attempt: NativeTurnRecord };

const openedTurn = {
  /** Each check while it waits for a free native turn adds its count. */
  capacityWaitCount: v.optional(int()),
  /** The opens before this one that a fault of the harness made nothing (queueRetryCount), within the retry ceiling. */
  retryCount: v.optional(int()),
};

/**
 * What an open_session item carries: the session it opens or continues (or the exact target of a worker's new
 * session), and the turn it then reserves with its send in one commit once the chat is open: a worker assignment's
 * first send, or a routing run's router turn with the brief the run composed.
 */
export const OpenSessionPayload = variant('purpose', [
  v.pipe(
    record({
      purpose: exactly('worker'),
      ...openedTurn,
      assignmentId: text(),
      target: v.optional(ResolvedTarget),
      sessionId: v.optional(text()),
      inputArtifactIds: texts(),
      inputArtifactRevisions: revisionMap(),
      /** The file in the task's working folder the step's reply is saved as (the step's `save_as`). */
      saveAs: v.optional(text()),
    }),
    v.check(({ target, sessionId }) => (target === undefined) !== (sessionId === undefined),
      'must name exactly one of target and sessionId'),
  ),
  record({
    purpose: exactly('router'),
    ...openedTurn,
    routingRunId: text(),
    sessionId: text(),
    objective: text(),
    inputArtifactIds: texts(),
    inputArtifactRevisions: revisionMap(),
    inputHeadings: InputHeadings,
    briefing: RouterBriefing,
    replySchema: RouterReplySchema,
  }),
]);
export type OpenSessionPayload = v.InferOutput<typeof OpenSessionPayload>;

export type BeginSessionOpenResult =
  | { status: 'started'; session: NativeSessionRecord }
  | { status: 'rejected'; reason: string; session: NativeSessionRecord };

export interface AttemptUpdate {
  state: NativeTurnRecord['state'];
  updatedAt: string;
  submittedAt?: string;
  nativeTurnId?: string;
  nativeAttemptAnchor?: string;
  attemptStartedAtMs?: number;
  resultArtifactIds?: string[];
  ambiguityReason?: string;
  cancellation?: AttemptRecord['cancellation'];
  /**
   * Router and session-input turns: the collected reply. Router turns only: a lost page, an end on the provider's usage
   * limit, and what the turn briefed.
   */
  reply?: string;
  lost?: true;
  usageLimit?: true;
  briefing?: RouterTurnRecord['briefing'];
}
