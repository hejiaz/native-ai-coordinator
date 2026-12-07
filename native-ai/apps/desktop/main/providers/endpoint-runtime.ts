import { PROVIDER_MANIFEST } from '@native-ai/endpoint/manifest';
import type { BrowserIdentifyOutcome } from '@native-ai/endpoint/native-bridge';
import type { AccountObserver, EndpointResolver } from '@native-ai/coordinator';
import type { AccountBindingRecord, ResolvedTarget } from '@native-ai/shared';

import type { ProductionBridgeRuntime } from './bridge-runtime.ts';
import type { ProductionCliRuntime } from './official-client.ts';

/** What production gives the coordinator: its native adapters, its account checks, and the reads that connect one. */
export interface ProductionProviders {
  endpointResolver: EndpointResolver;
  accountObserver: AccountObserver;
  connectOfficialClient(providerId: string, executable: string): Promise<AccountBindingRecord>;
  identifyBrowserAccounts(
    knownProfileIds: readonly string[], providerIds?: readonly string[],
  ): Promise<BrowserIdentifyOutcome[]>;
}

/** Selects each target's transport, and each account's owner, by the static manifest and the binding's method. */
export function createProductionProviders(
  bridge: ProductionBridgeRuntime,
  cli: ProductionCliRuntime,
): ProductionProviders {
  const familyResolver = (target: ResolvedTarget): EndpointResolver | undefined => {
    const family = PROVIDER_MANIFEST[target.key.providerId]?.surfaces[target.key.nativeModeId]?.family;
    if (family === 'browser') return bridge.endpointResolver;
    if (family === 'official_client') return cli.endpointResolver;
    return undefined;
  };
  return {
    endpointResolver: {
      resolve(target, context) {
        const resolver = familyResolver(target);
        return resolver ? resolver.resolve(target, context) : Promise.resolve({
          status: 'unsupported', operation: 'open',
          detail: `no production adapter family is registered for ${target.key.providerId}/${target.key.nativeModeId}`,
        });
      },
      async releaseSession(target, context) {
        await familyResolver(target)?.releaseSession?.(target, context);
      },
      async releaseHold(target, context) {
        await familyResolver(target)?.releaseHold?.(target, context);
      },
    },
    accountObserver: {
      observe: (binding) => binding.method === 'browser' ? bridge.observe(binding) : cli.observe(binding),
    },
    connectOfficialClient: (providerId, executable) => cli.connect(providerId, executable),
    identifyBrowserAccounts: (knownProfileIds, providerIds) => bridge.identifyAccounts(knownProfileIds, providerIds),
  };
}
