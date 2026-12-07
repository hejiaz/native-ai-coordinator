// The turn and approval records that depend on routing: a router turn carries a brief snapshot and a dispatch
// approval carries an executable action, which `shared` cannot describe.
import { BriefSnapshot, isExecutableAction, type ExecutableAction } from '@native-ai/routing';
import {
  APPROVAL_DECISIONS, ApprovalDisplay, ApprovalInvalidation, Attempt, digest, exactly, int,
  isRecord, MARKS_ITS_SEND, marksItsSend, NAMES_ITS_TURN, namesItsTurn, nativeTurnFields, oneOf, parse, record,
  RouterTurnRequest, SchemaError, SessionInputTurnRequest, sha256, text, timestamp, v, type TurnRequest,
} from '@native-ai/shared';


const NO_ARTIFACT = 'must be "not_expected": the reply is the whole result';

/** Whether a router turn sends the full brief or a delta, and what the router chat has seen once it is sent. */
export const RouterBriefing = record({
  mode: oneOf(['full', 'delta']),
  snapshot: BriefSnapshot,
});

/**
 * A router turn: an ordinary native turn in the routing run's router chat, whose collected reply the run reads.
 * `lost` marks a turn whose page can no longer be reached; it is never resent. `usageLimit` marks a turn its page ended
 * on the provider's usage limit: its planner is out of usage, and the owner chooses another.
 */
export const RouterTurn = v.pipe(
  record({
    ...nativeTurnFields,
    request: RouterTurnRequest,
    routingRunId: text(),
    briefing: v.optional(RouterBriefing),
    reply: v.optional(v.string()),
    lost: v.optional(exactly(true)),
    usageLimit: v.optional(exactly(true)),
  }),
  v.forward(v.check((turn) => namesItsTurn(turn), NAMES_ITS_TURN), ['request']),
  v.forward(v.check((turn) => turn.state.artifact === 'not_expected', NO_ARTIFACT), ['state', 'artifact']),
  // A router turn completes exactly together with its collected reply, so neither is ever stored without the other.
  v.forward(v.check((turn) => (turn.state.turn === 'completed') === (turn.reply !== undefined),
    'must be present exactly when the turn is completed'), ['reply']),
  v.forward(v.check((turn) => marksItsSend(turn), MARKS_ITS_SEND), ['sendStartedAt']),
);
export type RouterTurnRecord = v.InferOutput<typeof RouterTurn>;

/** Whether a turn may complete without a reply: a queued input, which asks for none. */
export function completesWithoutReply(turn: { request: TurnRequest }): boolean {
  return turn.request.requestKind === 'session_input' && turn.request.sessionInputMode === 'queue';
}

/**
 * An Ask or queued input sent into its exact worker session as a turn of its own. It completes together with its
 * collected reply, except a queued input, which may complete without one (completesWithoutReply).
 */
export const SessionInputTurn = v.pipe(
  record({ ...nativeTurnFields, request: SessionInputTurnRequest, reply: v.optional(v.string()) }),
  v.forward(v.check((turn) => namesItsTurn(turn), NAMES_ITS_TURN), ['request']),
  v.forward(v.check((turn) => turn.state.artifact === 'not_expected', NO_ARTIFACT), ['state', 'artifact']),
  v.forward(v.check((turn) => turn.state.turn === 'completed'
    ? turn.reply !== undefined || completesWithoutReply(turn)
    : turn.reply === undefined,
  'must be present once an Ask completes, and never before the turn completes'), ['reply']),
  v.forward(v.check((turn) => marksItsSend(turn), MARKS_ITS_SEND), ['sendStartedAt']),
);
export type SessionInputTurnRecord = v.InferOutput<typeof SessionInputTurn>;

const TURNS = { worker: Attempt, router: RouterTurn, session_input: SessionInputTurn } as const;

/** One row of the attempts table: a worker, router or session-input turn, by its request's kind. */
export function parseTurn(value: unknown, label: string): v.InferOutput<(typeof TURNS)[keyof typeof TURNS]> {
  const kind = isRecord(value) && isRecord(value.request) ? value.request.requestKind : undefined;
  if (kind !== 'worker' && kind !== 'router' && kind !== 'session_input') {
    const path = `${label}.request.requestKind`;
    throw new SchemaError(`${path} must be one of: ${Object.keys(TURNS).join(', ')}`, path);
  }
  return parse(TURNS[kind], value, label);
}

/**
 * An exact-session input: an Ask or queued input, a turn of its own. Its request, composed from these words when the
 * turn is prepared, and its delivery are that turn's, and the row says only whether it began.
 */
export const SessionInput = record({
  inputId: text(),
  taskId: text(),
  sessionId: text(),
  mode: oneOf(['ask', 'queue']),
  expectedSessionRevision: int(1),
  expectedControllerInstanceId: v.optional(v.nullable(text())),
  state: oneOf(['queued', 'started', 'superseded', 'cancelled']),
  content: text(),
  detail: v.optional(text()),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type StoredSessionInput = v.InferOutput<typeof SessionInput>;

/** Kept exactly as written: the approval's digest covers this action's serialized form, key order included. */
const StoredAction = v.custom<ExecutableAction>(isExecutableAction, 'must be an executable action');

export const DispatchApproval = v.pipe(
  record({
    version: exactly(1),
    kind: exactly('dispatch'),
    approvalId: text(),
    revision: int(1),
    taskId: text(),
    /** The route that proposed the action: its planned step's own run. */
    routingRunId: text(),
    /** The run whose decision gave the action, as its planned route named it; it holds the instruction it was on. */
    parentDecisionId: text(),
    action: StoredAction,
    actionDigest: digest(),
    summary: text(),
    display: ApprovalDisplay,
    decision: oneOf(APPROVAL_DECISIONS),
    invalidation: v.optional(ApprovalInvalidation),
    createdAt: timestamp(),
    decidedAt: v.optional(timestamp()),
  }),
  v.forward(v.check((approval) => approval.actionDigest === sha256(JSON.stringify({
    taskId: approval.taskId,
    routingRunId: approval.routingRunId,
    parentDecisionId: approval.parentDecisionId,
    action: approval.action,
  })), 'must be the digest of the action and the run that planned it'), ['actionDigest']),
  v.forward(v.check((approval) => (approval.decision === 'pending') === (approval.decidedAt === undefined),
    'must be present exactly when the approval is decided'), ['decidedAt']),
);
export type DispatchConfirmationRecord = v.InferOutput<typeof DispatchApproval>;
