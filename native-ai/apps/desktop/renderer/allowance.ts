import type { ReadResults, SeatIdentity } from '../shared/contracts.ts';
import { ALLOWANCE_SOURCE_WORDS, ALLOWANCE_WORDS, countdown, exactTime, relativeTime, wordFor } from './format.ts';
import { accountName, productNames } from './target-display.ts';

type Resource = ReadResults['subscription_resources']['items'][number];

/**
 * One account's allowance as the desktop and the phone show it: silent while fresh, each other state named apart, a
 * share only where the provider reported one, its plan, and the window, the source and the exact check time for a hint.
 */
export interface Allowance {
  key: string;
  /** The products it covers, then the account. */
  title: string;
  /** The plan the provider names, such as Plus. */
  plan?: string;
  /** Out of date, Not checked yet or Out of usage; absent while fresh and usable. */
  state?: string;
  /** The remaining share, only where the provider reported a denominator: the meter's value. */
  remaining?: number;
  amount?: string;
  resets?: string;
  /** When it was last checked, only once it is not fresh. */
  checked?: string;
  hint?: string;
  /** The exact target a check that uses no model turn names. */
  refreshTargetId?: string;
}

function title(identities: readonly SeatIdentity[], accounts?: ReadonlyMap<string, string>): string {
  const account = identities[0] ? accountName(identities[0], accounts) : undefined;
  const products = productNames(identities);
  return account ? `${products} · ${account}` : products;
}

export function allowanceView(resource: Resource, now: string, accounts?: ReadonlyMap<string, string>): Allowance {
  const exhausted = resource.spent;
  const back = countdown(resource.binding?.resetsAt, now);
  const state = exhausted ? `Out of usage${back ? ` · back ${back}` : ''}` : wordFor(ALLOWANCE_WORDS, resource.state);
  const window = resource.binding ? `${resource.binding.kind === 'other' ? resource.binding.windowId
    : resource.binding.kind} window` : undefined;
  return {
    key: resource.resourceId,
    title: title(resource.targets, accounts),
    ...(resource.planLabel ? { plan: resource.planLabel } : {}),
    ...(state ? { state } : {}),
    ...(resource.remainingPercent !== null && !exhausted
      ? { remaining: resource.remainingPercent, amount: `${resource.remainingPercent}% left` } : {}),
    ...(back && !exhausted ? { resets: `resets ${back}` } : {}),
    ...(resource.state === 'fresh' ? {} : { checked: `checked ${relativeTime(resource.observedAt, now)}` }),
    hint: [window, wordFor(ALLOWANCE_SOURCE_WORDS, resource.source),
      `checked ${exactTime(resource.observedAt)}`].filter(Boolean).join(' · '),
    ...(resource.refreshTargetId ? { refreshTargetId: resource.refreshTargetId } : {}),
  };
}

/** An account no allowance covers yet, checked on the exact target the read names. */
export function allowanceCheck(identity: SeatIdentity, accounts?: ReadonlyMap<string, string>): Allowance {
  return {
    key: identity.targetId, title: title([identity], accounts), state: 'Not checked yet',
    refreshTargetId: identity.targetId,
  };
}

/** Every exact target a check of the workspace's allowance names, once each: each pool's, then each new account's. */
export function allowanceChecks(resources: ReadResults['subscription_resources'] | undefined): string[] {
  return [...new Set([
    ...(resources?.items ?? []).flatMap(({ refreshTargetId }) => refreshTargetId ?? []),
    ...(resources?.accountChecks ?? []).map(({ targetId }) => targetId),
  ])];
}

/**
 * The workspace's allowance on one line, only when it is not healthy: the most pressing pool by its products, out of
 * usage first, then out of date, then an account nobody has checked. Nothing while all are healthy.
 */
export function allowanceSummary(resources: ReadResults['subscription_resources'] | undefined, now: string):
  string | undefined {
  const notes = (resources?.items ?? []).flatMap((resource) => {
    const products = productNames(resource.targets);
    const view = allowanceView(resource, now);
    if (resource.spent) return [{ rank: 0, text: `${products} ${view.state!.replace(/^Out/, 'out')}` }];
    return resource.state === 'fresh' ? [] : [{ rank: 1, text: `${products} ${view.state!.toLowerCase()}` }];
  });
  const unchecked = (resources?.accountChecks ?? []).map((identity) =>
    ({ rank: 2, text: `${productNames([identity])} not checked yet` }));
  return [...notes, ...unchecked].sort((left, right) => left.rank - right.rank)[0]?.text;
}

/** The allowance on one line, beside a product that could be called on. */
export function allowanceLine({ state, amount, resets }: Allowance): string {
  return [state, amount, resets].filter(Boolean).join(' · ') || 'Available';
}
