import type { AttemptRecord, EventRecord, InstructionRecord, OutcomeRecord } from '@native-ai/shared';
import { returnedAnswer } from '@native-ai/shared';
import { routingRunOfEffect, type RouterTurnRecord, type RoutingRunRecord, type SessionInputRecord } from '@native-ai/coordinator';
import type { ReadResults, SeatIdentity } from '../../shared/contracts.ts';

/** Who produced what the conversation shows, read beside its records. */
export interface ConversationProducers {
  /** Each session's seat identity, by session id. */
  sessionIdentities: ReadonlyMap<string, SeatIdentity>;
  /** The session each routing run's router turn went to, by routing run id. */
  routerSessionByRun: ReadonlyMap<string, string>;
  /** The latest planner turn and the routing run that owns its instruction revision. */
  planner?: { turn: RouterTurnRecord; run: RoutingRunRecord };
}

export function taskConversationTimeline(
  instructions: readonly InstructionRecord[],
  attempts: readonly AttemptRecord[],
  outcomes: readonly OutcomeRecord[],
  events: readonly EventRecord[],
  sessionInputs: readonly SessionInputRecord[],
  producers: ConversationProducers,
): ReadResults['task']['conversation'] {
  const sessionOfAttempt = new Map(attempts.map(({ attemptId, sessionId }) => [attemptId, sessionId]));
  const outcomeById = new Map(outcomes.map((outcome) => [outcome.outcomeId, outcome]));
  const producer = (sessionId: string | undefined) => {
    const identity = sessionId === undefined ? undefined : producers.sessionIdentities.get(sessionId);
    return identity ? { producer: identity } : {};
  };
  const conversation: ReadResults['task']['conversation'] = instructions.map(({
    instructionId, revision, text, createdAt,
  }) => ({
    kind: 'user_instruction', id: instructionId, timestamp: createdAt, revision, text,
    ...instructionDelivery(revision, attempts, events, producers.planner),
  }));
  conversation.push(...outcomes.map(({
    outcomeId, attemptId, assignmentId, reportedStatus, conciseFinding, failureClassification,
    observedAt, artifactIds, instructionRevision, disposition,
  }) => ({
    kind: 'native_outcome' as const,
    id: outcomeId,
    timestamp: observedAt,
    ...producer(sessionOfAttempt.get(attemptId)),
    ...(sessionOfAttempt.has(attemptId) ? { producerSessionId: sessionOfAttempt.get(attemptId)! } : {}),
    attemptId,
    assignmentId,
    reportedStatus,
    conciseFinding,
    attribution: returnedAnswer(reportedStatus)
      ? 'native_answer' as const
      : 'progress_report' as const,
    ...(failureClassification ? { failureClassification } : {}),
    artifactIds,
    instructionRevision,
    relevance: disposition,
  })));
  conversation.push(...sessionInputs.filter(({ mode }) => mode === 'ask').map((input) => ({
    kind: 'side_question' as const,
    id: input.inputId,
    timestamp: input.createdAt,
    sessionId: input.sessionId,
    ...producer(input.sessionId),
    question: input.content,
    ...(input.answer === undefined ? {} : { answer: input.answer }),
    state: input.state,
    ...(input.detail === undefined ? {} : { detail: input.detail }),
  })));
  for (const event of events) {
    if (!event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) continue;
    const payload = event.payload as Record<string, unknown>;
    if (event.type === 'direct_answer' && typeof payload.answer === 'string') {
      const attribution = payload.attribution === 'requested_synthesis'
        ? 'requested_synthesis' as const
        : 'native_answer' as const;
      const routingRunId = routingRunOfEffect(event.eventId);
      conversation.push({
        kind: 'direct_answer', id: event.eventId, timestamp: event.receivedAt,
        ...producer(routingRunId === undefined ? undefined : producers.routerSessionByRun.get(routingRunId)),
        answer: payload.answer,
        attribution,
      });
    } else if (event.type === 'native_reply' && typeof payload.reply === 'string' &&
        typeof payload.attemptId === 'string' && typeof payload.assignmentId === 'string') {
      conversation.push({
        kind: 'native_reply', id: event.eventId, timestamp: event.receivedAt,
        ...producer(sessionOfAttempt.get(payload.attemptId)),
        answer: payload.reply, attemptId: payload.attemptId, assignmentId: payload.assignmentId,
        attribution: 'native_answer',
      });
    } else if (event.type === 'user_question' && typeof payload.question === 'string') {
      conversation.push({
        kind: 'question', id: event.eventId, timestamp: event.receivedAt,
        question: payload.question,
      });
    } else if (event.type === 'goal_finished' &&
        (payload.answer === undefined || typeof payload.answer === 'string') &&
        (payload.files === undefined || isStrings(payload.files)) && isStrings(payload.outcomeIds) && isStrings(payload.artifactIds) && isStrings(payload.limitations)) {
      conversation.push({
        kind: 'completion', id: event.eventId, timestamp: event.receivedAt,
        ...(typeof payload.answer === 'string' ? { summary: payload.answer } : {}),
        replies: payload.outcomeIds.flatMap((outcomeId) => {
          const outcome = outcomeById.get(outcomeId);
          if (!outcome) return [];
          const sessionId = sessionOfAttempt.get(outcome.attemptId);
          return [{
            outcomeId, ...producer(sessionId), ...(sessionId === undefined ? {} : { producerSessionId: sessionId }),
            finding: outcome.conciseFinding,
          }];
        }),
        files: isStrings(payload.files) ? payload.files : [],
        artifactIds: payload.artifactIds,
        limitations: payload.limitations,
      });
    }
  }
  conversation.sort((left, right) =>
    left.timestamp.localeCompare(right.timestamp) || left.id.localeCompare(right.id));
  return conversation;
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export function instructionDelivery(
  revision: number,
  attempts: readonly AttemptRecord[],
  events: readonly EventRecord[] = [],
  planner?: ConversationProducers['planner'],
): Pick<
  Extract<ReadResults['task']['conversation'][number], { kind: 'user_instruction' }>,
  'delivery' | 'sessionIds'
> {
  // The goal's receipt belongs to its planner. Worker delivery remains visible on the worker and task progress.
  if (planner?.run.inputRevision === revision && planner.turn.state.delivery === 'acknowledged') {
    return { delivery: 'used_for_routing', sessionIds: [planner.turn.sessionId] };
  }
  const matching = attempts.filter((attempt) => attempt.request.instructionRevision === revision);
  const sessionIds = [...new Set(matching.map(({ sessionId }) => sessionId))].sort();
  if (matching.some(({ state }) => state.delivery === 'acknowledged')) {
    return { delivery: 'delivered_as_new_turn', sessionIds };
  }
  if (matching.some(({ state }) => state.delivery === 'submitted' || state.delivery === 'unknown')) {
    return { delivery: 'delivery_unknown', sessionIds };
  }
  if (matching.some(({ state }) => state.delivery === 'prepared')) {
    return { delivery: 'queued_for_native_turn', sessionIds };
  }
  const routed = events.some((event) => event.type === 'instruction' && event.handledAt !== undefined &&
    event.payload !== null && typeof event.payload === 'object' &&
    (event.payload as { revision?: unknown }).revision === revision);
  return { delivery: routed ? 'used_for_routing' : 'future_routing', sessionIds };
}
