import {
  manifestAccountGroup, manifestAccountName, manifestSurfaceDisplayName, manifestSurfaceFamily, providerConnectionManifests,
} from '@native-ai/endpoint/manifest';
import type { CatalogEntry } from '@native-ai/policy';
import { catalogTargetId, type BindingMethod, type NativeSessionRecord, type ResolvedTarget } from '@native-ai/shared';

import type { SeatIdentity } from '../../shared/contracts.ts';

/** The product name for a native mode, falling back to the raw identity for surfaces the manifest does not name. */
export function teamDisplayName(providerId: string, nativeModeId: string): string {
  return manifestSurfaceDisplayName(providerId, nativeModeId) ?? `${providerId} ${nativeModeId}`;
}

/** The targets a catalog entry offers, one per effort, each with its exact identity. */
export function entryTargets(entry: CatalogEntry): ResolvedTarget[] {
  const { surfaceId, providerId, accountBindingId, nativeModeId, modelId } = entry;
  return entry.effortIds.map((effortId) => ({
    targetId: catalogTargetId(surfaceId, effortId), surfaceId,
    key: { providerId, accountBindingId, nativeModeId, modelId, effortId },
  }));
}

/** A target as a router was shown it or a session requested it, before anything about it was observed. */
export function targetIdentity({ targetId, key }: Pick<ResolvedTarget, 'targetId' | 'key'>): SeatIdentity {
  return {
    targetId,
    displayName: teamDisplayName(key.providerId, key.nativeModeId),
    accountGroup: manifestAccountGroup(key.providerId, key.nativeModeId),
    providerId: key.providerId,
    accountBindingId: key.accountBindingId,
    nativeModeId: key.nativeModeId,
    modelId: key.modelId,
    effortId: key.effortId,
    observedModel: null,
    observedEffort: null,
  };
}

/**
 * A session's requested target, with the account name, model and effort the session observed; an account id its
 * provider's page shows no one is no name.
 */
export function sessionIdentity(session: NativeSessionRecord): SeatIdentity {
  const { providerId, nativeModeId } = session.requested.key;
  const accountAlias = session.observedAccountAlias && manifestAccountName(
    providerId, manifestSurfaceFamily(providerId, nativeModeId), session.observedAccountAlias);
  return {
    ...targetIdentity(session.requested),
    ...(accountAlias ? { accountAlias } : {}),
    observedModel: session.observedModel,
    observedEffort: session.observedEffort,
  };
}

/** An account's product and method, as the provider manifest names its connection, else its raw identity. */
export function connectionLabel(providerId: string, method: BindingMethod): string {
  return providerConnectionManifests().find((connection) =>
    connection.providerId === providerId && connection.method === method)?.label ?? `${providerId} ${method}`;
}
