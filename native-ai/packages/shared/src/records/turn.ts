import { sameStringSet } from '../value.ts';
import { exactly, int, list, map, oneOf, record, revisionMap, text, texts, timestamp, v } from '../schema.ts';
import type { ArtifactReadiness } from './artifact.ts';

const requestBase = {
  version: exactly(1),
  attemptId: text(),
  /** Nonsecret exact-session selector for an authenticated workspace bridge; never treated as authority. */
  workspaceToolSessionId: v.optional(text()),
  taskId: text(),
  assignmentId: text(),
  /** Where an official client starts this turn: its task's agent folder, relative to the workspace root. */
  agentFolder: text(),
  /**
   * The task's folder in the workspace, where task.md and plan.md are, and where a browser turn's attached files are
   * written for Chrome to drop (see attachedFilesFolder).
   */
  taskFolder: text(),
  objective: text(),
  constraints: v.optional(texts()),
  inputArtifactIds: texts({ unique: true }),
};

function inputPinsMatch({ inputArtifactIds, inputArtifactRevisions }: {
  inputArtifactIds: string[]; inputArtifactRevisions: Record<string, string>;
}): boolean {
  return sameStringSet(inputArtifactIds, Object.keys(inputArtifactRevisions));
}

/** The user's instructions a worker turn serves: every one up to its own revision, oldest first, with when each was
 *  given, which a turn that carries them states as its day. */
const WorkerInstructions = v.pipe(
  list(record({ instructionId: text(), revision: int(1), text: text(), createdAt: timestamp() }), { nonEmpty: true }),
  v.check((instructions) => instructions.every((instruction, index) =>
    index === 0 || instruction.revision > instructions[index - 1]!.revision), 'must be ordered oldest first'),
);

export const WorkerTurnRequest = v.pipe(
  record({
    ...requestBase,
    requestKind: exactly('worker'),
    /** The instruction revision the turn was composed under; a router turn's routing run holds its own. */
    instructionRevision: int(1),
    /** Every instruction up to `instructionRevision`, which the last one is. */
    instructions: WorkerInstructions,
    inputArtifactRevisions: revisionMap(),
    /**
     * The file in the task's working folder that the reply is saved as instead of its step file, as the planner wrote
     * it: a path from the workspace root, or a bare file name in `agentFolder` (see deliverablePath).
     */
    saveAs: v.optional(text()),
  }),
  v.forward(v.check((request) => inputPinsMatch(request), 'must name exactly the inputArtifactIds'), ['inputArtifactRevisions']),
  v.forward(v.check(({ instructions, instructionRevision }) => instructions.at(-1)?.revision === instructionRevision,
    'must end with the instruction at instructionRevision'), ['instructions']),

);
export type WorkerTurnRequest = v.InferOutput<typeof WorkerTurnRequest>;

export const RouterReplySchema = v.optional(map(v.string(), v.unknown()));
/** The heading each input file of a planner turn is carried under, by its id, as its brief names it; else its path. */
export const InputHeadings = map(text(), text());
export const RouterTurnRequest = v.pipe(record({
  ...requestBase,
  requestKind: exactly('router'),
  inputArtifactRevisions: revisionMap(),
  inputHeadings: InputHeadings,
  /** The JSON Schema a client that holds its reply to one is given: a decision on the menu the brief offers. */
  replySchema: RouterReplySchema,
}), v.forward(v.check((request) => inputPinsMatch(request), 'must name exactly the inputArtifactIds'), ['inputArtifactRevisions']));
export type RouterTurnRequest = v.InferOutput<typeof RouterTurnRequest>;

/**
 * An attributable exact-session input that does not mutate the task instruction revision. A newer instruction
 * supersedes it before its send, so it carries no revision of its own.
 */
export const SessionInputTurnRequest = record({
  ...requestBase,
  requestKind: exactly('session_input'),
  sessionInputMode: oneOf(['ask', 'queue']),
});
export type SessionInputTurnRequest = v.InferOutput<typeof SessionInputTurnRequest>;

/** Provider-neutral canonical request for a worker, router, or exact-session input. */
export type TurnRequest = WorkerTurnRequest | RouterTurnRequest | SessionInputTurnRequest;

export function createWorkerTurnRequest(
  input: Omit<WorkerTurnRequest, 'version' | 'requestKind'>,
): WorkerTurnRequest {
  return structuredClone({
    ...input,
    version: 1,
    requestKind: 'worker',
  });
}

/** Delivery, native execution, and artifact publication are independent facts. */
export const DELIVERY_STATES = ['prepared', 'submitted', 'acknowledged', 'unknown', 'failed'] as const;
export type DeliveryState = (typeof DELIVERY_STATES)[number];
export const NATIVE_TURN_STATES = ['not_started', 'running', 'completed', 'failed', 'unknown'] as const;
export type NativeTurnState = (typeof NATIVE_TURN_STATES)[number];
export const ARTIFACT_STATES = ['not_expected', 'pending', 'ready', 'unavailable'] as const;
export type ArtifactState = (typeof ARTIFACT_STATES)[number];

export const AttemptState = record({
  delivery: oneOf(DELIVERY_STATES),
  turn: oneOf(NATIVE_TURN_STATES),
  artifact: oneOf(ARTIFACT_STATES),
});
export type AttemptState = v.InferOutput<typeof AttemptState>;

export const Cancellation = record({
  requestedAt: timestamp(),
  resultAt: v.optional(timestamp()),
  status: oneOf(['requested', 'acknowledged', 'unsupported', 'not_found', 'already_terminal', 'failed']),
  detail: v.optional(text()),
});
export type CancellationEvidence = v.InferOutput<typeof Cancellation>;

/**
 * What every native turn records, whatever composed it: one queued send, observe and collect lifecycle over the
 * delivery, turn and artifact axes, in its session, whose requested target is the turn's. A worker attempt, a router
 * turn and an Ask turn add their own fields.
 */
export const nativeTurnFields = {
  attemptId: text(),
  taskId: text(),
  sessionId: text(),
  transport: text(),
  capacityPoolId: text(),
  state: AttemptState,
  preparedAt: timestamp(),
  /** Durable marker committed immediately before exactly one transport invocation. */
  sendStartedAt: v.optional(timestamp()),
  /** Rollback data compatibility: unissued markers only; committed research intent remains unreadable. */
  nativeRunStart: v.optional(v.null_()),
  submittedAt: v.optional(timestamp()),
  /** When the turn was first read acknowledged, stamped by the one write that first made its delivery so. */
  acknowledgedAt: v.optional(timestamp()),
  updatedAt: timestamp(),
  nativeTurnId: v.optional(text()),
  nativeAttemptAnchor: v.optional(text()),
  attemptStartedAtMs: v.optional(int()),
  ambiguityReason: v.optional(text()),
  cancellation: v.optional(Cancellation),
  /**
   * How many turns before this one took its request and made nothing (passUnsentTurn): the one count of a step's or
   * routing run's tries against the policy's retry ceiling.
   */
  retryCount: v.optional(int(1)),
};

const nativeTurnObject = record(nativeTurnFields);
export type NativeTurnBase = v.InferOutput<typeof nativeTurnObject> & { request: TurnRequest };

/** Whether a turn's request names it; a request is the complete immutable intent of exactly one turn. */
type TurnIdentity = { attemptId: string; taskId: string };
export const namesItsTurn = (turn: TurnIdentity & { request: TurnIdentity }) =>
  turn.request.attemptId === turn.attemptId && turn.request.taskId === turn.taskId;
export const NAMES_ITS_TURN = 'must name this turn\'s attemptId and taskId';

/** A send starts exactly once: no marker while delivery is prepared, and one before any submission. */
export const marksItsSend = ({ state, sendStartedAt }: { state: AttemptState; sendStartedAt?: string }) =>
  state.delivery === 'prepared'
    ? sendStartedAt === undefined
    : state.delivery === 'failed' || sendStartedAt !== undefined;
export const MARKS_ITS_SEND = 'must be absent while delivery is prepared, and present once the turn was submitted';

/** One durable product dispatch attempt: a worker turn. */
export const Attempt = v.pipe(
  record({
    ...nativeTurnFields,
    /**
     * Complete immutable intent retained across a crash after preparation and before native send: its assignment,
     * objective and the input artifact revisions routing authorized, which are read again immediately before send.
     */
    request: WorkerTurnRequest,
    policyRevision: int(),
    deliveryFingerprint: text(),
    resultArtifactIds: texts({ unique: true }),
  }),
  v.forward(v.check((attempt) => namesItsTurn(attempt), NAMES_ITS_TURN), ['request']),
  v.forward(v.check((turn) => marksItsSend(turn), MARKS_ITS_SEND), ['sendStartedAt']),
);
export type AttemptRecord = v.InferOutput<typeof Attempt>;

/** The final states of a native turn: one that reaches either has ended, and its turn state changes no more. */
export const TERMINAL_TURN_STATES = ['completed', 'failed'] as const satisfies readonly NativeTurnState[];

/** Native termination says nothing by itself about artifact readiness or task correctness. */
export function isTurnTerminal(state: NativeTurnState): state is (typeof TERMINAL_TURN_STATES)[number];
export function isTurnTerminal(state: AttemptState): boolean;
export function isTurnTerminal(state: AttemptState | NativeTurnState): boolean {
  const turn = typeof state === 'string' ? state : state.turn;
  return (TERMINAL_TURN_STATES as readonly NativeTurnState[]).includes(turn);
}

/** Nobody knows how the turn came out: whether it reached the product, or how it ended. */
export function isOutcomeUnknown(state: AttemptState): boolean {
  return state.delivery === 'unknown' || state.turn === 'unknown';
}

export function isArtifactReady(state: AttemptState | ArtifactState | ArtifactReadiness): boolean {
  return (typeof state === 'string' ? state : state.artifact) === 'ready';
}
