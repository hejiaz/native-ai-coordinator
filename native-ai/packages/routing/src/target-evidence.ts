// What the router was shown about targets, recorded with each routing run: the offered options and the unavailable
// ones with their reasons. The router, not the coordinator, compares the offered options.

import { list, record, ResolvedTarget, SurfaceKey, text, v } from '@native-ai/shared';

const UnavailableOption = record({
  targetId: text(),
  /** The option's identity, so the brief can name it readably. */
  key: SurfaceKey,
  reason: text(),
  until: v.nullable(text()),
});
export type UnavailableOption = v.InferOutput<typeof UnavailableOption>;

export const TargetEvidence = record({ offered: list(ResolvedTarget), unavailable: list(UnavailableOption) });
export type TargetEvidence = v.InferOutput<typeof TargetEvidence>;

/** The evidence of a router input: its offered options and its unavailable ones. */
export function targetEvidence(
  input: { eligible: readonly ResolvedTarget[]; unavailable?: readonly UnavailableOption[] },
): TargetEvidence {
  return { offered: [...input.eligible], unavailable: [...(input.unavailable ?? [])] };
}
