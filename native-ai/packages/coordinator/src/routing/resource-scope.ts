import { manifestQuotaPoolId } from '@native-ai/endpoint';
import type { CatalogEntry } from '@native-ai/policy';
import type { SubscriptionAccountRecord, SubscriptionResourceEvidence } from '@native-ai/shared';

/** A transient projection of the one saved association, or the exact unassociated native binding. */
export interface SubscriptionQuotaScope { quotaScopeId: string; accountBindingIds: readonly string[] }
type Surface = Pick<CatalogEntry, 'surfaceId' | 'providerId' | 'accountBindingId' | 'nativeModeId'>;
type ResourceIdentity = Pick<SubscriptionResourceEvidence, 'providerId' | 'accountBindingId' | 'quotaPoolId'>;

export function subscriptionQuotaScope(
  accounts: readonly SubscriptionAccountRecord[], providerId: string, accountBindingId: string,
): SubscriptionQuotaScope {
  const account = accounts.find(account => account.providerId === providerId &&
    account.accountBindingIds.includes(accountBindingId));
  return account ? { quotaScopeId: account.subscriptionAccountId, accountBindingIds: account.accountBindingIds }
    : { quotaScopeId: accountBindingId, accountBindingIds: [accountBindingId] };
}

/** Only current catalog surfaces in this exact scope and provider-declared quota pool consume its allowance. */
export function resourceCoverage(identity: ResourceIdentity, catalog: readonly Surface[], scope: SubscriptionQuotaScope): string[] {
  return [...new Set(catalog.filter(entry => entry.providerId === identity.providerId &&
    scope.accountBindingIds.includes(entry.accountBindingId) &&
    manifestQuotaPoolId(entry.providerId, entry.nativeModeId) === identity.quotaPoolId)
    .map(entry => entry.surfaceId))].sort();
}
