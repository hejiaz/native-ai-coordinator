import {
  AccountGroup, APPROVAL_CHOICES, APPROVAL_DECISIONS, bool, exactly, int, NATIVE_SESSION_STATUSES, num,
  OPERATION_SUPPORT, oneOf, record, timestamp, v, variant,
} from '@native-ai/shared/browser';

import { count, items, providerNamedId, prose, recordId, recordIds, revision } from './fields.ts';

export const WorkspaceSummary = record({ workspaceId: recordId(), displayName: prose() });
export type WorkspaceSummary = v.InferOutput<typeof WorkspaceSummary>;

/**
 * What a task waits on its owner for, in this order: a decision on an approval, an answer to the planner's question, an
 * outcome nobody knows, a discussion stopped at its round limit, or a pause that is not the owner's own.
 */
export const TASK_ATTENTION_KINDS = ['approval', 'question', 'outcome_unknown', 'paused'] as const;

/** Each kind of thing a task waits on its owner for, with how many; empty when it needs nothing. */
const TaskAttention = items(record({ kind: oneOf(TASK_ATTENTION_KINDS), count: int(1) }));

export const TaskSummary = record({
  taskId: recordId(), workspaceId: recordId(), goal: prose(), status: prose(), instructionRevision: revision(),
  /** The task's own folder for its files, relative to its workspace. */
  folder: prose(),
  attention: TaskAttention,
  /** A stop or cancel asked of one of its turns that the product has not acknowledged yet. */
  stopping: bool(),
});
export type TaskSummary = v.InferOutput<typeof TaskSummary>;

export const FileSummary = record({
  artifactId: recordId(),
  relativePath: prose(),
  readiness: prose(),
  revision: revision(),
  revisionHash: v.optional(prose()),
  producerAssignmentId: v.optional(recordId()),
  provenance: oneOf(['native_write', 'native_export_to_local', 'controller_authored', 'user_supplied', 'unknown']),
  worktreeId: v.optional(recordId()),
  baseCommit: v.optional(prose()),
});
export type FileSummary = v.InferOutput<typeof FileSummary>;

/** Where each of an assignment's independent lifecycles stands. */
export const Lifecycle = record({
  delivery: prose(), turn: prose(), artifact: prose(), assignment: prose(), cancellation: prose(),
});
export type Lifecycle = v.InferOutput<typeof Lifecycle>;

const support = () => oneOf(OPERATION_SUPPORT);

/**
 * The exact native target a session, seat or option names: its account, mode, requested model and effort, the product
 * name the provider manifest gives the mode, and what the session observed. Built once in main.
 */
export const SeatIdentity = record({
  targetId: providerNamedId(),
  /** Product name from the provider manifest, e.g. 'Claude Cowork'. */
  displayName: prose(),
  accountGroup: AccountGroup,
  providerId: recordId(),
  accountBindingId: recordId(),
  /** The account's name as its session observed it. */
  accountAlias: v.optional(prose()),
  nativeModeId: recordId(),
  /** Requested. */
  modelId: providerNamedId(),
  /** Requested. */
  effortId: providerNamedId(),
  /** Null wherever no session observed it. */
  observedModel: v.nullable(prose()),
  observedEffort: v.nullable(prose()),
});
export type SeatIdentity = v.InferOutput<typeof SeatIdentity>;

export const SessionSummary = record({
  sessionId: recordId(),
  revision: revision(),
  identity: SeatIdentity,
  nativeUrl: v.optional(prose()),
  /** Terminal command that reopens an official-client session interactively; shown for copying, never run. */
  resumeCommand: v.optional(prose()),
  nativeVersion: v.optional(prose()),
  status: oneOf(NATIVE_SESSION_STATUSES),
  /**
   * The turn holding this session now, read from the turn records; a cancel names it. Any such turn can be cancelled:
   * a product that cannot stop it is no longer waited on.
   */
  currentTurnId: v.optional(recordId()),
  /** Why the store would refuse to close this session now (a turn holding it, or work queued for it); Detach waits. */
  detachRefusal: v.optional(prose()),
  replacementSupported: bool(),
  revalidateSupport: support(),
  /** Whether the session's target takes a next turn: an Ask, or an input queued for when its turn ends. */
  nextTurnSupport: support(),
  /**
   * With `identity`, the exact native identity, offered for read-only copying out of the app; null wherever the value
   * was not observed.
   */
  exactIdentity: v.optional(record({
    transport: v.nullable(prose()),
    /** Paired browser profile, parsed only from a native-bridge transport for this session's own surface. */
    profileId: v.nullable(prose()),
    conversationId: v.nullable(prose()),
    controllerInstanceId: v.nullable(prose()),
  })),
  assignments: items(record({
    assignmentId: recordId(),
    objective: prose(),
    lifecycle: Lifecycle,
    artifactIds: recordIds(),
    artifacts: items(record({ artifactId: recordId(), relativePath: prose() })),
  })),
});
export type SessionSummary = v.InferOutput<typeof SessionSummary>;

export const ActivitySummary = record({ eventId: recordId(), source: prose(), type: prose(), receivedAt: timestamp() });
export type ActivitySummary = v.InferOutput<typeof ActivitySummary>;

export const TaskProgressProjection = record({
  taskId: recordId(),
  nativeTurnBudget: record({ remaining: count(), limit: count() }),
  summary: record({
    phase: oneOf([
      'planning', 'queued', 'working', 'waiting', 'collecting', 'reply_ready', 'recovering', 'paused', 'stopping',
      'stopped', 'completed',
    ]),
    /** Why a paused task paused; the renderer words the rest of its state. */
    pauseText: v.optional(prose()),
    /** When the planner's earliest option has usage again, while every one is out of it. */
    outOfUsageUntil: v.optional(timestamp()),
    activeAssignments: count(),
    queuedAssignments: count(),
    connectivity: oneOf(['current', 'disconnected', 'unknown']),
    updatedAt: timestamp(),
  }),
  frontierDecisionId: v.optional(recordId()),
  milestones: items(record({
    id: recordId(),
    kind: oneOf(['assignment', 'artifact', 'job', 'connection']),
    status: prose(),
    summary: prose(),
    occurredAt: timestamp(),
    evidenceIds: recordIds(),
  })),
  /** The same attention the task list's summary of this task carries, read with this progress. */
  attention: TaskAttention,
  workItems: items(record({
    assignmentId: recordId(),
    sessionId: v.optional(recordId()),
    objective: prose(),
    lifecycle: Lifecycle,
    updatedAt: timestamp(),
  })),
  lateOutcomes: items(record({
    outcomeId: recordId(), relevance: oneOf(['late', 'superseded']),
  })),
});
export type TaskProgressProjection = v.InferOutput<typeof TaskProgressProjection>;

export const approvalChoice = () => oneOf(APPROVAL_CHOICES);

/** A dispatch confirmation: the planner's step, held for its owner before it is sent. */
export const ApprovalSummary = record({
  approvalId: recordId(),
  taskId: recordId(),
  /** Who asks: the planner whose decision the confirmation confirms. */
  asker: v.optional(SeatIdentity),
  /** Where the step would go: the session it continues, or the target its router was shown. */
  target: v.optional(SeatIdentity),
  summary: prose(),
  decision: oneOf(APPROVAL_DECISIONS),
  revision: revision(),
  actionDigest: prose(),
  display: v.optional(record({
    operation: prose(),
    targetLabel: prose(),
  })),
});
export type ApprovalSummary = v.InferOutput<typeof ApprovalSummary>;

export const JobSummary = record({
  jobId: recordId(),
  taskId: v.optional(recordId()),
  executableLabel: prose(),
  args: items(prose()),
  status: prose(),
  stdout: prose(),
  stderr: prose(),
  outputTruncated: bool(),
  error: v.optional(prose()),
});
export type JobSummary = v.InferOutput<typeof JobSummary>;

export const UsageSummary = record({
  usageId: recordId(),
  attemptId: v.optional(recordId()),
  providerMeasurement: prose(),
  units: prose(),
  value: v.nullable(num(-Infinity)),
  scope: prose(),
  observedAt: timestamp(),
  confidence: oneOf(['reported', 'derived', 'unknown']),
});
export type UsageSummary = v.InferOutput<typeof UsageSummary>;

const item = { id: recordId(), timestamp: timestamp() };

export const TaskConversationItem = variant('kind', [
  record({
    ...item,
    kind: exactly('user_instruction'),
    revision: revision(),
    text: prose(),
    delivery: oneOf([
      'future_routing', 'used_for_routing', 'queued_for_native_turn', 'delivery_unknown', 'delivered_as_new_turn',
    ]),
    sessionIds: recordIds(),
  }),
  record({
    ...item,
    kind: exactly('native_outcome'),
    /** The seat identity of the session whose turn produced it; absent only when that session's record is gone. */
    producer: v.optional(SeatIdentity),
    /** That session, which tells two sessions on one target apart. */
    producerSessionId: v.optional(recordId()),
    /** The turn and the step it ends, as its outcome record names them. */
    attemptId: recordId(),
    assignmentId: recordId(),
    reportedStatus: prose(),
    conciseFinding: prose(),
    failureClassification: v.optional(prose()),
    attribution: oneOf(['native_answer', 'progress_report']),
    artifactIds: recordIds(),
    instructionRevision: revision(),
    relevance: oneOf(['current', 'late', 'superseded', 'incorporated']),
  }),
  record({
    ...item,
    kind: exactly('direct_answer'),
    /** The planner chat its routing run's router turn went to; absent only when that record is gone. */
    producer: v.optional(SeatIdentity),
    answer: prose(),
    attribution: oneOf(['native_answer', 'requested_synthesis']),
  }),
  record({
    ...item,
    kind: exactly('native_reply'),
    /** The session whose turn replied; absent only when that session's record is gone. */
    producer: v.optional(SeatIdentity),
    answer: prose(),
    attemptId: recordId(),
    assignmentId: recordId(),
    attribution: exactly('native_answer'),
  }),
  record({ ...item, kind: exactly('question'), question: prose() }),
  record({
    ...item,
    kind: exactly('side_question'),
    sessionId: recordId(),
    /** The session asked, which gives the answer; absent only when that session's record is gone. */
    producer: v.optional(SeatIdentity),
    question: prose(),
    answer: v.optional(prose()),
    state: oneOf(['queued', 'started', 'acknowledged', 'answered', 'unknown', 'failed', 'superseded', 'cancelled']),
    /** Why the input ended without an answer or may not have arrived, as its turn recorded it. */
    detail: v.optional(prose()),
  }),
  record({
    ...item,
    kind: exactly('completion'),
    /** The planner's own summary of the result, shown beside the replies, never in place of them. */
    summary: v.optional(prose()),
    /** Each session's latest successful reply the finish delivers, by the session that gave it. */
    replies: items(record({
      outcomeId: recordId(),
      producer: v.optional(SeatIdentity),
      producerSessionId: v.optional(recordId()),
      finding: prose(),
    })),
    /** The final files the planner named, the task's result, shown first. */
    files: recordIds(),
    /** The other files the finish delivers, its steps' replies among them: the working files. */
    artifactIds: recordIds(),
    limitations: items(prose()),
  }),
]);
export type TaskConversationItem = v.InferOutput<typeof TaskConversationItem>;
