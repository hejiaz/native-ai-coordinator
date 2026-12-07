import { validateExecutableDispatch, type GuardResult } from './guards.ts';
import type { ExecutableAction } from './planner-decision.ts';
import type { RouterInput } from './types.ts';

/**
 * Validates each action a send resolved to before any is recorded. This is the decision's check; two later checks ask
 * again: offeredTarget, whether the menu still offers a planned step's choice when the step acts, and a turn's send
 * start, whether its target is still eligible. No capacity, budget or assignment count refuses a frontier: when each
 * step starts is the turn lease's, which pauses a task whose turns are spent, and how many assignments a task may still
 * make is decided where each is recorded.
 */
export function validateFrontier(actions: readonly ExecutableAction[], input: RouterInput): GuardResult {
  for (const action of actions) {
    const actionResult = validateExecutableDispatch(action, input);
    if (!actionResult.ok) return { ...actionResult, reason: `${action.actionId}: ${actionResult.reason}` };
  }
  return ok();
}

const ok = (): GuardResult => ({ ok: true });
