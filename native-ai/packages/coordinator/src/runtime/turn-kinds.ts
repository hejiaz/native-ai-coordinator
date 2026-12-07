import type { NativeAdapter } from '@native-ai/endpoint';
import type { AttemptRecord, CancellationEvidence, OutcomeRecord } from '@native-ai/shared';
import {
  completesWithoutReply, isWorkerTurn, type CoordinatorDatabase, type NativeTurnRecord, type RouterTurnRecord,
  type SessionInputTurnRecord,
} from '../database.ts';
import type { Clock } from './contracts.ts';
import type { NativeSessionRuntime } from './native-session-runtime.ts';
import type { StoredTurnPhase } from './stored-turn.ts';

/** What the turn processor lends the kind hooks, with a worker turn's hooks, which record its task's outcome. */
export interface TurnKindContext {
  database: CoordinatorDatabase;
  clock: Clock;
  adapters: Map<string, NativeAdapter>;
  sessions: NativeSessionRuntime;
  worker: {
    consume(turn: AttemptRecord, result: CollectResult, reply: string): Promise<void>;
    fail(turn: AttemptRecord, reason: string, failure?: TurnFailure): Promise<void>;
    settle(turn: AttemptRecord, phase: StoredTurnPhase): Promise<void>;
  };
}

export type CollectResult = Awaited<ReturnType<NativeAdapter['collect']>>;

/**
 * How a turn failed: unsent, the product's classification, on the provider's usage limit (a router turn keeps it), or
 * cancelled before its send.
 */
export interface TurnFailure {
  unsent?: boolean;
  usageLimit?: true;
  classification?: OutcomeRecord['failureClassification'];
  cancellation?: CancellationEvidence & { resultAt: string };
}

/**
 * What differs between kinds of turn. Every kind goes through the one turn processor, which holds its lease until it
 * reaches its final state. Its text is composed where it is reserved: a router turn's brief by its routing run, a
 * worker's request from its assignment, an Ask from its input. Its capacity is the lease kind it is reserved under, so
 * a router turn may run beside a worker turn. Its collected result, with the reply the turn processor read of it
 * (readReply), or its failure goes to its consumer (consume, fail): a router reply or the reason to the routing run its
 * settlement wakes, a worker outcome to the task, an Ask's answer or the reason to the owner. A turn a later read finds
 * ended still owes what its kind records of it (settle): a worker turn its outcome, a collected router turn its usage.
 */
interface TurnKind {
  /**
   * What a lost turn does: one whose page is gone, or whose state stays unreadable past the retries the policy allows
   * or runs past the turn limit. A turn that fails ends, never resent, and its chat closes, so its consumer asks again
   * in a new chat; that is safe for a router, which only proposes. A turn that is observed is never ended as lost,
   * because it may have had side effects: past the retries it ends by its kind's failure rule, its chat kept and the
   * turn never resent, and past the turn limit it is read on slowly while its task waits for the owner.
   */
  onLost: 'fail' | 'observe';
  /**
   * What a turn does whose operation a fault of the harness made nothing (harnessFault): a prepare, or a send or a
   * reading that proved it unsent. A router or worker turn is no result of its run or step, and is tried again on its
   * own within the policy's one retry ceiling, its successor taking its request (passUnsentTurn); its task never pauses
   * for it (owner, 2026-11-23). Past the ceiling it fails unsent: a worker's step is blocked naming the fault and its
   * task routes again, and a router turn gives up its chat as a lost turn does. An Ask fails at once, with the reason,
   * which goes to the owner who asked it.
   */
  onMadeNothing: 'retry' | 'fail';
  /** `reply` is what readReply read of `result`; only a queued input (completesWithoutReply) may have none. */
  consume(context: TurnKindContext, turn: NativeTurnRecord, result: CollectResult, reply?: string): Promise<void>;
  fail(context: TurnKindContext, turn: NativeTurnRecord, reason: string, failure?: TurnFailure): Promise<void>;
  settle(context: TurnKindContext, turn: NativeTurnRecord, phase: StoredTurnPhase): Promise<void>;
}

/** A kind whose collected turns each get one usage record, of its scope: a router or a worker turn, not an Ask. */
interface UsageRecordingTurnKind extends TurnKind {
  usageScope: 'router_attempt' | 'attempt';
}

export const TURN_KINDS: Record<'router' | 'worker', UsageRecordingTurnKind> & Record<'session_input', TurnKind> = {
  router: {
    onLost: 'fail', onMadeNothing: 'retry', usageScope: 'router_attempt',
    consume: (context, turn: RouterTurnRecord, _result, reply) => consumeRouterReply(context, turn, reply!),
    fail: failReplyTurn,
    settle: async (context, turn: RouterTurnRecord, phase) => {
      if (phase === 'collected') await recordUnknownUsage(context, turn);
    },
  },
  worker: {
    onLost: 'observe', onMadeNothing: 'retry', usageScope: 'attempt',
    consume: (context, turn: AttemptRecord, result, reply) => context.worker.consume(turn, result, reply!),
    fail: (context, turn: AttemptRecord, reason, failure) => context.worker.fail(turn, reason, failure),
    settle: (context, turn: AttemptRecord, phase) => context.worker.settle(turn, phase),
  },
  session_input: {
    onLost: 'observe', onMadeNothing: 'fail', fail: failReplyTurn, settle: async () => {},
    consume: (context, turn: SessionInputTurnRecord, _result, reply) => consumeAnswer(context, turn, reply),
  },
};

/**
 * The reply a collect read: text the native surface attributed to the turn, whatever it holds, an empty reply
 * included. A reply the surface did not attribute (no reply text, or its provenance unknown) was not read, and `unread`
 * says why; a turn that completes without a reply (`optional`) has none.
 */
export function readReply(result: CollectResult, optional = false): { reply?: string } | { unread: string } {
  if (typeof result.reply === 'string' && result.provenance !== 'unknown') return { reply: result.reply };
  return optional ? {} : { unread: result.reason ?? 'native reply is unavailable' };
}

/**
 * Whether a turn's result was collected: a worker turn's artifact axis, or the reply of any other turn; a queued input
 * may complete without a reply.
 */
export function turnCollected(turn: NativeTurnRecord): boolean {
  if (isWorkerTurn(turn)) return turn.state.artifact !== 'pending';
  return turn.reply !== undefined || completesWithoutReply(turn);
}

/**
 * Ends a turn whose result is its reply (a router turn or an Ask) that failed, with the reason. Ending it releases its
 * lease; a router turn's release wakes its routing run in the same write, which reads the reason.
 */
async function failReplyTurn(
  context: TurnKindContext,
  turn: RouterTurnRecord | SessionInputTurnRecord,
  reason: string,
  { unsent, usageLimit, cancellation }: TurnFailure = {},
): Promise<void> {
  await context.database.updateAttempt(turn.attemptId, {
    state: { ...turn.state, ...(unsent ? { delivery: 'failed' as const } : {}), turn: 'failed' },
    updatedAt: cancellation?.resultAt ?? context.clock.now(),
    ambiguityReason: reason,
    ...(usageLimit ? { usageLimit } : {}),
    ...(cancellation ? { cancellation } : {}),
  });
}

/**
 * Fails a lost turn of a kind whose lost turns fail: it can never be observed again, so it ends without being resent,
 * and its chat closes so the next turn opens a new one. A turn its surface proved unsent (`unsent`) never reached the
 * product.
 */
export async function failLostTurn(
  context: TurnKindContext, turn: NativeTurnRecord, reason: string, { unsent = false } = {},
): Promise<void> {
  await context.database.updateAttempt(turn.attemptId, {
    state: { ...turn.state, ...(unsent ? { delivery: 'failed' as const } : {}), turn: 'failed' },
    updatedAt: context.clock.now(),
    ambiguityReason: `native turn lost: ${reason}; never resent`,
    lost: true,
  });
  context.adapters.delete(turn.sessionId);
  const session = await context.database.readSession(turn.sessionId);
  if (session && session.state !== 'closed') {
    await context.database.closeSession(session.sessionId, session.updatedAt, context.clock.now());
  }
}

/**
 * Stores a collected router reply on its turn, which completes it; the planner-decision reader judges it. The turn
 * keeps the snapshot of the brief it sent, which the chat's next brief is a delta against.
 */
async function consumeRouterReply(context: TurnKindContext, turn: RouterTurnRecord, reply: string): Promise<void> {
  await context.database.updateAttempt<RouterTurnRecord>(turn.attemptId, {
    state: { ...turn.state, delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' },
    updatedAt: context.clock.now(),
    reply,
  });
  await recordUnknownUsage(context, turn);
}

/** Stores an Ask's collected answer, which completes it; a queued input may complete without one. */
async function consumeAnswer(
  context: TurnKindContext, turn: SessionInputTurnRecord, reply: string | undefined,
): Promise<void> {
  await context.database.updateAttempt(turn.attemptId, {
    state: { ...turn.state, delivery: 'acknowledged', turn: 'completed' },
    updatedAt: context.clock.now(),
    ...(reply !== undefined ? { reply } : {}),
  });
}

/**
 * Records a collected router or worker turn's usage once, keyed by its attempt, at its kind's scope. No native surface
 * reports a turn's usage, so it is unknown.
 */
export async function recordUnknownUsage(
  context: TurnKindContext,
  turn: AttemptRecord | RouterTurnRecord,
): Promise<void> {
  const usageId = `usage:${turn.attemptId}`;
  if (await context.database.readUsage(usageId)) return;
  const { providerId } = (await context.database.readSession(turn.sessionId))!.requested.key;
  await context.database.putUsage({
    usageId,
    taskId: turn.taskId,
    attemptId: turn.attemptId,
    providerMeasurement: `${providerId}/${turn.transport}`,
    units: 'unknown',
    value: null,
    scope: TURN_KINDS[turn.request.requestKind].usageScope,
    observedAt: context.clock.now(),
    confidence: 'unknown',
  });
}
