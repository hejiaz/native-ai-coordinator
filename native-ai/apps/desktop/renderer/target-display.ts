import type { ReadResults, SeatIdentity } from '../shared/contracts.ts';

/**
 * How a session, seat, target or account is named, on desktop and phone: the manifest product name on the surface,
 * the account only where it tells two visible items apart, the model as observed, and raw ids only in technical
 * details.
 */

const NATIVE_DEFAULT = 'provider_default';

/** A requested model or effort: the product's own choice reads Native default. */
export function settingLabel(settingId: string): string {
  return settingId === NATIVE_DEFAULT ? 'Native default' : settingId;
}

function observedLabel(requested: string, observed: string | null): string {
  if (!observed || observed === NATIVE_DEFAULT) return settingLabel(requested);
  if (requested === NATIVE_DEFAULT) return `${observed} (Native default)`;
  return requested === observed ? observed : `${observed} (requested ${requested})`;
}

/** The model a target runs: what its session observed, else what was requested; requested only where it differs. */
export function modelLabel({ modelId, observedModel }: Pick<SeatIdentity, 'modelId' | 'observedModel'>): string {
  return observedLabel(modelId, observedModel);
}

/** The effort, by the same rule as the model. */
export function effortLabel({ effortId, observedEffort }: Pick<SeatIdentity, 'effortId' | 'observedEffort'>): string {
  return observedLabel(effortId, observedEffort);
}

/** Each connected account's own name (its address), by its binding, where its provider shows one. */
export function accountNames(connections: ReadResults['connection_status'] | undefined): ReadonlyMap<string, string> {
  return new Map((connections?.connections ?? []).flatMap(({ connectionId, accountName }) =>
    accountName ? [[connectionId, accountName] as const] : []));
}

/** The products a provider's or an account's targets offer, by manifest name. */
export function productNames(identities: ReadonlyArray<Pick<SeatIdentity, 'displayName'>>): string {
  return [...new Set(identities.map(({ displayName }) => displayName))].join(', ');
}

export interface TargetContext {
  /** Every identity named beside this one: the account is added where it tells two of one provider apart. */
  visible?: readonly SeatIdentity[];
  /** Accounts and approvals always name the account. */
  account?: 'always';
  /** Account names by binding, for an identity no session has observed. */
  accounts?: ReadonlyMap<string, string>;
}

/** The account's name: as its session observed it, else as its connection names it; never its binding id. */
export function accountName(identity: SeatIdentity, accounts?: ReadonlyMap<string, string>): string | undefined {
  return identity.accountAlias ?? accounts?.get(identity.accountBindingId);
}

/** Whether `identity`'s account is named in `context`. */
export function namesAccount(identity: SeatIdentity, context: TargetContext): boolean {
  return context.account === 'always' || (context.visible ?? []).some((other) =>
    other.providerId === identity.providerId && other.accountBindingId !== identity.accountBindingId);
}

/** One target as it is named wherever it appears: its product, then its account where the context asks for it. */
export function targetLabel(identity: SeatIdentity, context: TargetContext = {}): string {
  const account = namesAccount(identity, context) ? accountName(identity, context.accounts) : undefined;
  return account ? `${identity.displayName} · ${account}` : identity.displayName;
}

/** One target in a list of choices: the product, then what tells it apart, then an optional status note. */
export interface TargetRow {
  title: string;
  /** The model, a non-default effort and the account's name, where known. */
  detail: string;
  note?: string;
}

/** A note beside a target that is not as usual; `attention` draws it in amber. */
export interface TargetNote {
  text: string;
  attention: boolean;
}

/** The same row wherever a target is offered, preferred, excluded, pinned or sent to. */
export function targetRow(identity: SeatIdentity, { accounts, note }: {
  accounts?: ReadonlyMap<string, string>;
  note?: string;
} = {}): TargetRow {
  const ownEffort = identity.effortId === NATIVE_DEFAULT && !identity.observedEffort;
  const detail = [modelLabel(identity), ownEffort ? undefined : effortLabel(identity), accountName(identity, accounts)]
    .filter(Boolean).join(' · ');
  return { title: identity.displayName, detail, ...(note ? { note } : {}) };
}

/** A target row on one line, for a choice in a menu. */
export function rowText({ title, detail, note }: TargetRow): string {
  return [title, detail, note].filter(Boolean).join(' · ');
}

/** The exact identity, for technical details only. */
export function identityRows(identity: SeatIdentity): Array<[string, string]> {
  return [
    ['Provider', identity.providerId],
    ['Account', identity.accountBindingId],
    ['Mode', identity.nativeModeId],
    ['Model requested', identity.modelId],
    ['Model observed', identity.observedModel ?? 'not observed'],
    ['Effort requested', identity.effortId],
    ['Effort observed', identity.observedEffort ?? 'not observed'],
    ['Target', identity.targetId],
  ];
}
