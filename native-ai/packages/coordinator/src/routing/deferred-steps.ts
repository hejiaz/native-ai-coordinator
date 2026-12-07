// The steps a planner's send deferred until an earlier step of the same decision produced its output. The routing runs
// own what was decided and released; nothing else records it.

import {
  earlierSteps, isPlannerDecision, PlannerDecisionError, resolveStep, type ExecutableAction, type PlannerStep,
  type RouterInput,
} from '@native-ai/routing';

import type { RoutingRunRecord } from '../database.ts';

/**
 * What a route releases of the deferred steps, as its routing run records it: the action of each released step, and,
 * when one of them cannot be resolved, the ids of those that cannot and why the first cannot. A release refused whole
 * because the decision that deferred its steps was made under a policy since replaced records every due step as
 * unresolved, with that reason (the decision resolver).
 */
export type DeferredRelease =
  | { released: ExecutableAction[] }
  | { released: ExecutableAction[]; unresolved: string[]; rejected: string };

/**
 * The deferred steps of the planner's latest decision whose every input step has produced its output, each resolved
 * with those outputs on the menu and files as they are now, as its decision's steps were when it was made, with the
 * routing run that made that decision (`decisionId`), which decided them; undefined when there are none. A step whose
 * input step has no output yet, because it is under way or ended without one, is not released, and once nothing is
 * under way the planner is asked, where that step's outcome shows it why. A release is refused whole, as a decision is,
 * when one of its steps cannot be resolved (its choice is no longer on the menu, or a file it names is no longer
 * ready). A step released once is done with, sent or refused: a refused release goes back to the planner, whose next
 * brief says why, and is never released again.
 */
export function readyDeferredSteps(
  runs: readonly RoutingRunRecord[], input: RouterInput,
): { decisionId: string; release: DeferredRelease } | undefined {
  let pending: { actionId: string; step: PlannerStep }[] = [];
  let actionIds: string[] = [];
  let decisionId = '';
  for (const run of runs) {
    if (run.state !== 'completed') continue;
    const { decision, released, unresolved = [], rejected } = run.payload as {
      decision?: unknown; released?: ExecutableAction[]; unresolved?: string[]; rejected?: unknown;
    };
    if (released) {
      const done = [...released.map(({ actionId }) => actionId), ...unresolved];
      pending = pending.filter(({ actionId }) => !done.includes(actionId));
      continue;
    }
    // A refused decision is not executed, so it leaves whatever an earlier one deferred.
    if (rejected !== undefined || !isPlannerDecision(decision)) continue;
    // A newer decision of the planner's replaces whatever an earlier one left deferred.
    decisionId = run.routingRunId;
    actionIds = decision.kind === 'send' ? run.payload.actionIds as string[] : [];
    pending = decision.kind === 'send'
      ? decision.steps.flatMap((step, index) => earlierSteps(step).length > 0 ? [{ actionId: actionIds[index]!, step }] : [])
      : [];
  }
  const outputs = new Map(actionIds.flatMap((source, index) => {
    const produced = input.steps.findLast(({ label }) => label === source)?.artifactIds;
    return produced && produced.length > 0 ? [[index + 1, produced] as const] : [];
  }));
  const due = pending.filter(({ step }) => earlierSteps(step).every((position) => outputs.has(position)));
  if (due.length === 0) return undefined;
  const released: ExecutableAction[] = [];
  const unresolved: string[] = [];
  let rejected: string | undefined;
  for (const { actionId, step } of due) {
    try {
      released.push(resolveStep(step, actionId, input, outputs));
    } catch (error) {
      if (!(error instanceof PlannerDecisionError)) throw error;
      unresolved.push(actionId);
      rejected ??= `${actionId}: ${error.message}`;
    }
  }
  return { decisionId, release: rejected === undefined ? { released } : { released, unresolved, rejected } };
}
