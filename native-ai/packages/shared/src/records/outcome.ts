import { int, oneOf, record, text, texts, timestamp, v } from '../schema.ts';

export const OUTCOME_STATUSES = [
  'completed', 'candidate_ready', 'partial', 'blocked', 'needs_review', 'cancelled',
] as const;

/** Native-reported failure class. A safety refusal is a hard routing boundary, not a retry hint. */
export const FAILURE_CLASSIFICATIONS = [
  'authentication', 'account_changed', 'capability_changed', 'layout_changed', 'target_mismatch',
  'delivery_unknown', 'provider_hold', 'artifact_unavailable', 'integration_failure',
  'local_resource_failure', 'safety_refusal', 'progress_blocked', 'unknown',
] as const;
export type NativeFailureClassification = (typeof FAILURE_CLASSIFICATIONS)[number];

/** Collected candidate evidence or a native failure, tied to its exact attempt. */
export const Outcome = record({
  outcomeId: text(),
  assignmentId: text(),
  attemptId: text(),
  instructionRevision: int(1),
  reportedStatus: oneOf(OUTCOME_STATUSES),
  conciseFinding: v.string(),
  failureClassification: v.optional(oneOf(FAILURE_CLASSIFICATIONS)),
  artifactIds: texts({ unique: true }),
  /** Which of artifactIds is the step's reply, saved as a file by the collector that landed it. */
  replyArtifactId: v.optional(text()),
  observedAt: timestamp(),
  /** Durable handling decision. */
  disposition: oneOf(['late', 'superseded', 'incorporated']),
});
export type OutcomeRecord = v.InferOutput<typeof Outcome>;

/**
 * Whether an outcome returned its step's answer, a successful reply. A reply the provider marked incomplete ('partial')
 * did not, though it delivers its reply (deliversReply); the other statuses report no answer.
 */
export function returnedAnswer(status: OutcomeRecord['reportedStatus']): boolean {
  return status === 'completed' || status === 'candidate_ready';
}

/**
 * Whether an outcome delivers its step's reply: one that returned its answer, or a collected reply the provider marked
 * incomplete ('partial', which only a collected reply is recorded as). A later step may take its files, and a finish
 * delivers it.
 */
export function deliversReply(status: OutcomeRecord['reportedStatus']): boolean {
  return returnedAnswer(status) || status === 'partial';
}
