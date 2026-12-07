import { policyPermits, validatePolicy, type UserPolicy } from '@native-ai/policy/policy';
import { parseStrict, sameSurfaceKey, workspacePermitsTarget, type SurfaceKey } from '@native-ai/shared/browser';

import type { DesktopAppState } from './controller.ts';

type Target = NonNullable<DesktopAppState['connections']>['targets'][number];

/** The exact target key that names one target, as the policy and a task's preferences hold a planner. */
export function plannerKey(target: Pick<Target, 'identity'>): SurfaceKey {
  const { providerId, accountBindingId, nativeModeId, modelId, effortId } = target.identity;
  return { providerId, accountBindingId, nativeModeId, modelId, effortId };
}

/**
 * The targets that may be chosen to plan: chats and official clients that can plan, permitted by the policy draft
 * being edited (not the saved policy), and available now.
 */
export function plannerTargets(state: DesktopAppState, policy: UserPolicy): Target[] {
  return state.connections?.targets.filter((target) => target.plans && target.availability === 'available' &&
    policyPermits(policy, target.identity).permitted) ?? [];
}

/**
 * What every planner list says when it offers nothing, in Settings, New task and the Plan dialog alike: the step that
 * is missing, allowing a model under Accounts, while a connected account has an available target that can plan;
 * otherwise that none is both allowed and available.
 */
export function noPlannerWords(state: DesktopAppState, targets = state.connections?.targets ?? []): string {
  return targets.some(({ plans, availability }) => plans && availability === 'available')
    ? 'No model that can plan is allowed yet. Allow one under Accounts, in What this account may use.'
    : 'No chat or official client that can plan is both allowed and available yet.';
}

/**
 * The targets that may be chosen to refresh the model notes: modes that search the web and can plan, since the chosen
 * chat also plans the refresh, permitted by the policy draft being edited, and available now.
 */
export function refreshTargets(state: DesktopAppState, policy: UserPolicy): Target[] {
  return state.connections?.targets.filter((target) => target.searchesWeb && target.plans &&
    target.availability === 'available' &&
    policyPermits(policy, target.identity).permitted) ?? [];
}

/** The targets in the selected workspace, from the workspace's account membership. */
export function workspaceTargets(state: DesktopAppState): Target[] {
  const members = state.workspaceParticipation?.accountParticipation ?? [];
  return (state.connections?.targets ?? []).filter(({ identity }) => workspacePermitsTarget(members,
    { accountBindingId: identity.accountBindingId, accountGroupId: identity.accountGroup.id }));
}

/** The workspace targets a task may choose to plan it: able to plan, allowed by saved policy, and available now. */
export function plannerIdentities(state: DesktopAppState): Array<Target['identity']> {
  return workspaceTargets(state).filter(({ plans, availability, policyStatus }) => plans &&
    availability === 'available' && policyStatus === 'enabled').map(({ identity }) => identity);
}

/** Resolve the discovered targetId whose identity is `key`, or '' if none. */
export function targetIdForKey(state: DesktopAppState, key: SurfaceKey): string {
  return state.connections?.targets.find(({ identity }) => sameSurfaceKey(identity, key))?.identity.targetId ?? '';
}

/** Parse the canonical policy JSON draft, returning undefined when it is not valid policy. */
export function parsedPolicy(json: string): UserPolicy | undefined {
  try {
    return validatePolicy(parseStrict(json));
  } catch {
    return undefined;
  }
}

const POLICY_SECTIONS: ReadonlyArray<readonly [keyof UserPolicy, string]> = [
  ['providers', 'what accounts may use'], ['router', 'who plans'],
  ['model_notes', 'which chat refreshes the model notes'],
  ['planning_defaults', 'how new tasks are planned'], ['autonomy', 'limits and keeping awake'],
  ['efficiency', 'efficiency'], ['permissions', 'permissions'],
];

/** The parts of the policy an unsaved draft changes, in words; a draft that does not parse is the policy text. */
export function policyChanges(draftJson: string, savedJson: string | undefined): string[] {
  if (savedJson === undefined || draftJson === savedJson) return [];
  const draft = parsedPolicy(draftJson);
  const saved = parsedPolicy(savedJson);
  if (!draft || !saved) return ['the policy text'];
  return POLICY_SECTIONS.filter(([section]) => JSON.stringify(draft[section]) !== JSON.stringify(saved[section]))
    .map(([, words]) => words);
}

/** A policy setting the form edits, beside the provider tree, the planner, keep-awake and the turn time limit. */
export interface PolicyFormField {
  path: readonly string[];
  label: string;
}

/** Every remaining setting the owner may change; its values are what policyFieldDomain reads from the schema. */
export const POLICY_FORM_FIELDS: readonly PolicyFormField[] = [
  { path: ['router', 'reuse_session'], label: 'Keep each task on its own planner conversation' },
  { path: ['planning_defaults', 'max_concurrent_workers'], label: 'Seats working at once' },
  { path: ['planning_defaults', 'allowance', 'unknown_behavior'], label: 'When an allowance is not reported' },
  { path: ['planning_defaults', 'allowance', 'reserve_percent'], label: 'Allowance kept in reserve (percent)' },
  { path: ['autonomy', 'dispatch_without_per_step_confirmation'], label: 'Send each step without asking first' },
  { path: ['autonomy', 'max_parallel_native_turns'], label: 'Turns running at once' },
  { path: ['autonomy', 'max_new_assignments_per_task'], label: 'New assignments per task' },
  { path: ['autonomy', 'max_autonomous_native_turns_per_task'], label: 'Turns per task' },
  { path: ['autonomy', 'max_retries_per_attempt'], label: 'Retries per turn' },
  { path: ['efficiency', 'prefer_suitable_existing_session'], label: 'Reuse a suitable chat that already exists' },
  { path: ['efficiency', 'avoid_unchanged_uploads'], label: 'Skip uploading files that did not change' },
];

/** The current value of a form field's setting in `policy`. */
export function policyFormValue(policy: UserPolicy, field: PolicyFormField): unknown {
  return field.path.reduce<unknown>((value, key) => (value as Record<string, unknown>)[key], policy);
}

/** `policy` with one form field's setting changed to `value`, refused by the policy schema when it does not fit. */
export function withPolicyFormValue(policy: UserPolicy, field: PolicyFormField, value: unknown): UserPolicy {
  const next = structuredClone(policy) as unknown as Record<string, unknown>;
  const parent = field.path.slice(0, -1).reduce<Record<string, unknown>>((node, key) =>
    node[key] as Record<string, unknown>, next);
  parent[field.path.at(-1)!] = value;
  return validatePolicy(next);
}
