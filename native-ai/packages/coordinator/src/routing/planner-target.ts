import type { UnavailableOption } from '@native-ai/routing';
import type { ResolvedTarget } from '@native-ai/shared';

/**
 * Which router target runs this turn, among the targets of the task's chosen planner the eligibility context found
 * able to serve: the current router chat's target so the chat keeps its context, else the first. Usage is the one
 * judgment left, and the route checks it before it spends a turn.
 */
export function selectRouterTarget(
  eligible: readonly ResolvedTarget[],
  unavailable: readonly Pick<UnavailableOption, 'targetId'>[],
  currentPlannerTargetId: string | null,
): ResolvedTarget | undefined {
  const usable = eligible.filter(({ targetId }) => !unavailable.some((option) => option.targetId === targetId));
  return usable.find(({ targetId }) => targetId === currentPlannerTargetId) ?? usable[0];
}
