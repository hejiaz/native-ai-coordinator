import { record, v } from '../schema.ts';
import { stableId } from '../util.ts';
import { SubscriptionAccountFields } from './subscription-account-fields.ts';

/** The immutable relation the account-holder explicitly confirmed, never a guess from native identity labels. */
export function subscriptionAccountIdOf(providerId: string, accountBindingIds: readonly string[]): string {
  return stableId('subscription-account', [providerId, ...accountBindingIds.toSorted()]);
}

export const SubscriptionAccount = v.pipe(record(SubscriptionAccountFields), v.forward(v.check(({ subscriptionAccountId, providerId, accountBindingIds }) =>
  subscriptionAccountId === subscriptionAccountIdOf(providerId, accountBindingIds),
  'must be the id its exact binding members derive'), ['subscriptionAccountId']));
export type SubscriptionAccountRecord = v.InferOutput<typeof SubscriptionAccount>;
