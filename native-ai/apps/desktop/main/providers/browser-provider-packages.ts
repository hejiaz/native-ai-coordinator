import type { EndpointUnavailable } from '@native-ai/endpoint/sdk';
import type { NativeBridgeSurfaceConfig } from '@native-ai/endpoint/native-bridge';
import { resolveTargetSurface, trustedCapabilities } from '@native-ai/endpoint/targets';
import type { AccountBindingRecord, ResolvedTarget } from '@native-ai/shared';

/**
 * The surface a target is served as among the saved accounts `bindings`, by the one check that a target may be served,
 * or why not. Which targets may run is the send check's: the target arrives as it approved it. Everything but the
 * account comes from the provider package, so an installed update reaches every saved account.
 */
export function browserTargetSurface(
  target: ResolvedTarget,
  bindings: readonly AccountBindingRecord[],
): NativeBridgeSurfaceConfig | EndpointUnavailable {
  const served = resolveTargetSurface(target, bindings);
  if ('status' in served) return served;
  if (served.family !== 'browser') {
    return { status: 'unsupported', operation: 'open', detail: 'the target is not a browser account' };
  }
  const { binding, contract, surface, dataPath } = served;
  return {
    target,
    grant: {
      surfaceKey: target.key,
      providerOrigin: contract.providerOrigin,
      browserProfileId: binding.browserProfileId,
      accountId: binding.accountId,
    },
    capacityPoolId: surface.capacityPoolId,
    operations: trustedCapabilities(contract, target.key.nativeModeId, dataPath),
    source: 'maintainer_experiment',
    ...(dataPath ? { dataPath } : {}),
  };
}
