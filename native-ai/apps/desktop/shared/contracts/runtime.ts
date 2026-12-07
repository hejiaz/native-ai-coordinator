import { exactly, record, v } from '@native-ai/shared/browser';

/**
 * What the coordinator utility posts once when its runtime cannot serve requests: why, in the coordinator's words, and
 * a reason when only the owner can end it: a database another build wrote, which the coordinator refused and left
 * unmodified.
 */
export const RuntimeUnavailable = record({
  kind: exactly('runtime_unavailable'),
  detail: v.string(),
  reason: v.optional(exactly('incompatible_database')),
});
export type RuntimeUnavailable = v.InferOutput<typeof RuntimeUnavailable>;

/** What the window is told of a refused database, before the coordinator's own words, which cross without the path. */
export const ANOTHER_BUILD_DATABASE = 'The coordinator database is from another build and was left unmodified.';
