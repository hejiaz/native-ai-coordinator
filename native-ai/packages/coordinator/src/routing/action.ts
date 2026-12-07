import { isAssignmentInFlight, returnedAnswer } from '@native-ai/shared';
import type { AssignmentRecord, AttemptRecord, OutcomeRecord, ResolvedTarget } from '@native-ai/shared';

/**
 * The delivery a planned step makes, keyed on the step's identity (the decision and action its assignment records): a
 * replay of the step repeats it, and a step the planner sends again in the same words does not, since repeats are the
 * retry bound's. It names the target the step goes to, by which the bound counts sends.
 */
export function stepDeliveryFingerprint(
  planning: AssignmentRecord['planning'], target: ResolvedTarget | undefined,
): string {
  return JSON.stringify({ decisionId: planning.decisionId, actionId: planning.actionId, target: target?.key ?? null });
}

/** The target key an assignment's delivery went to, as its delivery fingerprint recorded it. */
function deliveredTargetKey(deliveryFingerprint: string): string {
  return JSON.stringify((JSON.parse(deliveryFingerprint) as { target: unknown }).target);
}

/**
 * The steps `attempts` sent: those with a turn whose send started (beginAttemptSend's mark, where the turn spends its
 * task's budget) and that did not end proved unsent. A step refused at its open or at its send start, or whose only
 * turn that started its send made nothing (its successor took the step, passUnsentTurn), sent nothing, and does not
 * count toward the retry bound.
 */
export function sentSteps(attempts: readonly AttemptRecord[]): ReadonlySet<string> {
  return new Set(attempts.filter(({ sendStartedAt, state }) =>
    sendStartedAt !== undefined && state.delivery !== 'failed').map(({ request }) => request.assignmentId));
}

/**
 * The retry bound's count: steps `sent` (sentSteps) to the target keyed `targetKey` (as deliveredTargetKey gives it) on
 * instruction `instructionRevision` that came back without a successful reply since its latest one, by their recorded
 * delivery, among `assignments` and that instruction's `currentOutcomes`. A send still under way has not failed, so
 * steps sent together are never counted against each other. The executor refuses a send once it reaches
 * MAX_SENDS_WITHOUT_REPLY.
 */
export function sendsWithoutReply(
  instructionRevision: number,
  targetKey: string,
  assignments: readonly AssignmentRecord[],
  sent: ReadonlySet<string>,
  currentOutcomes: readonly OutcomeRecord[],
): number {
  const sentThere = assignments.filter((assignment) => assignment.instructionRevision === instructionRevision &&
    sent.has(assignment.assignmentId) && deliveredTargetKey(assignment.deliveryFingerprint) === targetKey);
  const sentIds = new Set(sentThere.map(({ assignmentId }) => assignmentId));
  const lastReplyAt = currentOutcomes
    .filter((outcome) => sentIds.has(outcome.assignmentId) &&
      returnedAnswer(outcome.reportedStatus))
    .map(({ observedAt }) => observedAt).sort().at(-1);
  return sentThere.filter(({ createdAt, state }) => !isAssignmentInFlight(state) &&
    (lastReplyAt === undefined || createdAt > lastReplyAt)).length;
}
