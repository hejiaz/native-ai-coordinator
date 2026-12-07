import {
  createNativeBridgeEndpointComposition,
  identifyBrowserAccounts,
  observeBrowserAccount,
  type BrowserIdentifyOutcome,
} from '@native-ai/endpoint/native-bridge';
import type { CoordinatorDatabase, EndpointResolver } from '@native-ai/coordinator';
import { bridgeSocketPath, SocketBridgeClient } from '@native-ai/native-bridge';
import { offeredModels, type AccountBindingRecord, type AccountObservationRecord } from '@native-ai/shared';
import type { ProductionBridgeBootstrapResult } from './browser-bridge.ts';
import { browserTargetSurface } from './browser-provider-packages.ts';

/** What a provider runtime reads from the coordinator database: the saved accounts, and a session's record. */
export type SavedAccounts = Pick<CoordinatorDatabase, 'listAccountBindings' | 'readAccountObservation' | 'readSession'>;

export interface ProductionBridgeRuntime {
  endpointResolver: EndpointResolver;
  /** The extension's identify of exactly this browser account, at its provider's origin. */
  observe(binding: Extract<AccountBindingRecord, { method: 'browser' }>): Promise<AccountObservationRecord>;
  /**
   * Every account signed in at a provider origin (of `providerIds` alone, when given) in every browser profile the
   * extension serves now; a profile none of whose pages answered is named when it is one of `knownProfileIds`.
   */
  identifyAccounts(
    knownProfileIds: readonly string[], providerIds?: readonly string[],
  ): Promise<BrowserIdentifyOutcome[]>;
}

/**
 * The browser bridge in the utility process: every target of every saved browser account, reached over the profile's
 * socket with the installation key, which arrives only through the private bootstrap from main.
 */
export function createProductionBridgeRuntime(
  userDataDir: string,
  accounts: SavedAccounts,
  bootstrap: ProductionBridgeBootstrapResult,
  now: () => Date = () => new Date(),
): ProductionBridgeRuntime {
  const socketPath = bridgeSocketPath(userDataDir);
  const installationKey = (): string => {
    if (bootstrap.status === 'failed') throw new Error(`native bridge is unavailable: ${bootstrap.detail}`);
    return bootstrap.value.installationKey;
  };
  const composition = createNativeBridgeEndpointComposition(async (target) =>
    browserTargetSurface(target, await accounts.listAccountBindings()), ({ grant }) => new SocketBridgeClient({
    socketPath, installationKey: installationKey(), grant,
    // A session's page selects a model by the name its menu offered, as the account's latest check read it.
    offeredModelNames: async () => {
      const observation = await accounts.readAccountObservation(grant.surfaceKey.accountBindingId);
      return offeredModels(observation?.models ?? {}, grant.surfaceKey.nativeModeId).map(({ model }) => model);
    },
  }));
  // A released session's tab is found by the conversation its record names.
  const recorded = async <C extends { sessionId?: string }>(context: C) => {
    const session = context.sessionId === undefined ? null : await accounts.readSession(context.sessionId);
    return session?.nativeLocator ? { ...context, nativeLocator: session.nativeLocator } : context;
  };
  return {
    endpointResolver: {
      resolve: async (target, context) => bootstrap.status === 'failed'
        ? { status: 'unknown', operation: 'open', detail: `native bridge is unavailable: ${bootstrap.detail}` }
        : composition.endpointResolver.resolve(target, context),
      // A release the bridge cannot take rejects, so the coordinator tries it again.
      releaseSession: async (target, context) => {
        installationKey();
        await composition.endpointResolver.releaseSession(target, await recorded(context));
      },
      releaseHold: async (target, context) => {
        installationKey();
        await composition.endpointResolver.releaseHold(target, await recorded(context));
      },
    },
    observe: async (binding) => observeBrowserAccount(binding, socketPath, installationKey(), now().toISOString()),
    identifyAccounts: async (profileIds, providerIds) =>
      identifyBrowserAccounts(socketPath, installationKey(), profileIds, providerIds),
  };
}
