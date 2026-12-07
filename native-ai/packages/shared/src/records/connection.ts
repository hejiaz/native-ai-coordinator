import {
  absolutePath, digest, exactly, list, map, oneOf, record, text, texts, timestamp, v, variant,
} from '../schema.ts';
import { stableId } from '../util.ts';

const bindingFields = {
  bindingId: text(),
  providerId: text(),
  /** The provider's own identity for the account. */
  accountId: text(),
  createdAt: timestamp(),
};

/** An account signed in to the provider's own page in one browser profile. */
const BrowserAccountBinding = record({ ...bindingFields, method: exactly('browser'), browserProfileId: text() });

/** The account an official client reports, reached through the exact executable the owner connected. */
const OfficialClientBinding = record({
  ...bindingFields,
  method: exactly('official_client'),
  /** The executable pinned, and the team of its valid code signature, whose own updates in place it follows. */
  executable: record({ path: absolutePath(), sha256: digest(), teamId: v.optional(text()) }),
});

type BindingIdentity =
  | Pick<v.InferOutput<typeof BrowserAccountBinding>, 'method' | 'providerId' | 'browserProfileId' | 'accountId'>
  | Pick<v.InferOutput<typeof OfficialClientBinding>, 'method' | 'providerId' | 'accountId'>;

/**
 * The binding id an account's identity derives: a browser account's from its provider, browser profile and account; an
 * official client's from its provider and the account it reports, whatever its executable. The same account always
 * gets the same binding, so what the owner allowed for it survives a sign-out.
 */
export function bindingIdOf(identity: BindingIdentity): string {
  return identity.method === 'browser'
    ? stableId('account', [identity.providerId, identity.browserProfileId, identity.accountId])
    : stableId('official_client', [identity.providerId, identity.accountId]);
}

/** An account the owner connected: its identity only. Whether it is usable now is its latest observation. */
export const AccountBinding = v.pipe(
  variant('method', [BrowserAccountBinding, OfficialClientBinding]),
  v.forward(v.check((binding) => binding.bindingId === bindingIdOf(binding), 'must be the id its identity derives'),
    ['bindingId']),
);
export type AccountBindingRecord = v.InferOutput<typeof AccountBinding>;

/** One model the owner offers an account in one native mode, as that owner names it. */
const OfferedModel = record({
  /** A browser account's model menu label, or the model id an official client lists. */
  model: text(),
  /** The efforts the owner lists for the model. A browser page lists none: its provider package declares them. */
  efforts: v.optional(texts({ unique: true })),
});

const OfferedModels = v.pipe(list(OfferedModel), v.check((models) =>
  new Set(models.map(({ model }) => model)).size === models.length, 'must not repeat a model'));
const UnreadModels = record({ unread: text() });
// Retain stored scan evidence without treating it as an ordinary offered-model list.
const EligibleModels = record({ eligible: OfferedModels });

/**
 * What one native mode offers an account: the models its owner lists, or why they were not read this time. A list is
 * checked as models and anything else as the reason, so a refusal names what is wrong inside the one that applies.
 */
const ModeModels = v.lazy((value) => Array.isArray(value) ? OfferedModels
  : value && typeof value === 'object' && 'eligible' in value ? EligibleModels : UnreadModels);

/** The latest answer from the owner of a binding's facts; each check replaces it. */
export const AccountObservation = v.pipe(
  record({
    bindingId: text(),
    observedAt: timestamp(),
    state: oneOf(['signed_in', 'signed_out', 'unreachable']),
    /** Why the account is not signed in. */
    reason: v.optional(text()),
    /** How an official client bills the account. A browser account bills its subscription by construction. */
    billing: v.optional(oneOf(['subscription', 'api', 'unknown'])),
    /** Per native mode the owner answered for, the models it offers the account there, or why they were not read. */
    models: map(text(), ModeModels),
  }),
  v.forward(v.check(({ state, reason }) => (state === 'signed_in') === (reason === undefined),
    'must be present exactly when the account is not signed in'), ['reason']),
);
export type AccountObservationRecord = v.InferOutput<typeof AccountObservation>;
export type OfferedModelRecord = v.InferOutput<typeof OfferedModel>;

type ObservedModels = AccountObservationRecord['models'];

/** The models an observation's `models` list in `nativeModeId`, or undefined for a mode it did not answer or read. */
export function listedModels(models: ObservedModels, nativeModeId: string): OfferedModelRecord[] | undefined {
  const listed = Object.hasOwn(models, nativeModeId) ? models[nativeModeId] : undefined;
  return Array.isArray(listed) ? listed : undefined;
}

/** The models an observation's `models` offer in `nativeModeId`: none for a mode it did not answer or did not read. */
export function offeredModels(models: ObservedModels, nativeModeId: string): OfferedModelRecord[] {
  return listedModels(models, nativeModeId) ?? [];
}
