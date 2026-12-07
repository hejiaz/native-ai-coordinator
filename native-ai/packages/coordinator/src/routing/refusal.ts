/**
 * Why a decision, or a step it planned, may not go now, by who can change the answer; what follows each kind is the
 * routing processor's one table (RoutingProcessor's `consequences`), wherever the check that refused it ran:
 * - `menu`: the decision names what the menu does not offer now, or cannot be read; the planner can write one that
 *   passes, so it is asked again with the reason;
 * - `stale`: what the decision was made under moved on (the instruction, the policy, an input's revision, the task's
 *   pending events); the task routes again under what holds now;
 * - `not_sent`: a planned, approved or released step was decided under a policy the owner has since replaced; the
 *   planner's next brief names it, and the task routes again;
 * - `budget`, `assignments`, `policy` and `retry_bound`: the task's turns or assignments are spent, the policy changed
 *   since the task adopted it, or one option was sent too often without a reply; only the owner can change that;
 * - `unserved`: no planner, or no pinned session, can serve the task, and no known reset ends that; only the owner can
 *   change it.
 *
 * Capacity is no refusal: a step that finds no free turn waits under the turn lease, and a route whose planner's
 * conversation is in use, or whose planners are out of usage until a known reset, waits for it.
 */
export type RefusalKind =
  'menu' | 'stale' | 'not_sent' | 'budget' | 'assignments' | 'policy' | 'retry_bound' | 'unserved';

/** A refused decision or step: its kind, why in words the planner or the owner reads, and what its run records. */
export interface Refusal {
  kind: RefusalKind;
  reason: string;
  record: Record<string, unknown>;
}

/**
 * Whether a step decided under policy revision `decided` may still go out: it is the latest policy the owner saved,
 * `latest`. The one comparison of a decided step's policy, asked wherever the step is acted on: the resolver's check of
 * the decision or release its route makes, the route that acts on a planned or approved step (its executor acts on the
 * answer), the release of deferred steps, and each turn's send check. A step it stops is not sent, as
 * notSentAfterPolicyChange says.
 */
export function decidedUnderCurrentPolicy(decided: number | undefined, latest: number | undefined): boolean {
  return decided === latest;
}

/** Why decided `steps` (by default "it") were not sent: `change` came after they were decided. */
function notSent(change: string, steps: readonly string[]): string {
  if (steps.length < 2) return `${change} after ${steps[0] ?? 'it'} was decided, so it was not sent`;
  return `${change} after ${steps.slice(0, -1).join(', ')} and ${steps.at(-1)} were decided, so they were not sent`;
}

/**
 * Why `steps` (by default "it") were not sent: the owner saved a policy after they were decided. The send check refuses
 * a turn in these words, which the planner's brief shows as that step's result; a step that policy stopped before it
 * had a turn (refused as `not_sent` where it is acted on, or its confirmation expired) is named in them in REFUSED, and
 * deferred steps released together are named in one line.
 */
export function notSentAfterPolicyChange(...steps: string[]): string {
  return notSent('the policy changed', steps);
}

/**
 * Why a decision a `stale` refusal stopped was not executed, as REFUSED says it: the task changed (a new instruction, a
 * pause, a fact the planner was not shown) after the decided `steps` were decided, each named by its label, or, with
 * none, while the planner decided. The check's own reason stays in its run's record.
 */
export function notSentAfterTaskChange(...steps: string[]): string {
  return steps.length > 0 ? notSent('the task changed', steps)
    : 'the task changed while you decided, so your last decision was not executed';
}
