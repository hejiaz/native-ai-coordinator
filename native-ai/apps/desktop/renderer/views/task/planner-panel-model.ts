import type { ReadResults } from '../../../shared/contracts.ts';
import { RECONSIDER_WORDS, wordFor } from '../../format.ts';

type Planning = ReadResults['task']['planning'];

/** What the planner panel explains: when the planner looks again, and the raw triggers. */
export interface PlannerPlan {
  /** One sentence; absent when no trigger has words. */
  looksAgain?: string;
  /** The triggers as recorded, for technical details. */
  triggers: string[];
}

/**
 * The plan the planner is working to: the executable frontier when one is recorded, else the latest decision, never a
 * decision the frontier superseded. Its triggers read as one sentence, several turns ending as one reason.
 */
export function plannerPlan(planning: Planning): PlannerPlan {
  const source = planning.frontier ?? planning.latestDecision;
  if (!source) return { triggers: [] };
  const reasons = [...new Set(source.reconsiderWhen.flatMap((trigger) =>
    wordFor(RECONSIDER_WORDS, trigger.split(':')[0]!) ?? []))];
  const looksAgain = reasons.length === 0 ? undefined : `${reasons.map((reason, index) =>
    index === 0 ? reason : reason.charAt(0).toLowerCase() + reason.slice(1)).reduce((sentence, reason, index, all) =>
    index === 0 ? reason : `${sentence}${index === all.length - 1 ? ' or' : ','} ${reason}`, '')}.`;
  return { ...looksAgain ? { looksAgain } : {}, triggers: [...source.reconsiderWhen] };
}

/** Which of the user's messages the planner's plan was written for, or that a later one has made it out of date. */
export function planCaption({ instructionRevision, stale }: NonNullable<Planning['plan']>): string {
  return stale
    ? `Out of date: written before your message ${instructionRevision + 1}`
    : `For your message ${instructionRevision}`;
}
