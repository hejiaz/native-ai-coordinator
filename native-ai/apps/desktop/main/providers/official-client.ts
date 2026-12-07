import { join } from 'node:path';

import {
  CliAgentAdapter,
  observeCliAccount,
  probeCliAccount,
  runCli,
  type CliAgentConfig,
} from '@native-ai/endpoint/official-client';
import { type CodexControlExchange, type EndpointUnavailable, type NativeAdapter } from '@native-ai/endpoint/sdk';
import { officialClientSurfaces, resolveTargetSurface } from '@native-ai/endpoint/targets';
import type { EndpointResolutionContext, EndpointResolver } from '@native-ai/coordinator';
import {
  bindingIdOf,
  type AccountBindingRecord,
  type AccountObservationRecord,
  type ResolvedTarget,
} from '@native-ai/shared';
import {
  clientUpdate, codesignTeam, resolveExecutableIdentity, verifyExecutableIdentity, type SigningTeam,
} from '../security/executable-identity.ts';
import { privateRoots, redactedMessage } from '../security/redacted-message.ts';
import type { SavedAccounts } from './bridge-runtime.ts';

type OfficialClientBinding = Extract<AccountBindingRecord, { method: 'official_client' }>;

export interface ProductionCliRuntime {
  endpointResolver: EndpointResolver;
  /** The binding for the account the client at `executable` reports; it refuses a client that reports none. */
  connect(providerId: string, executable: string): Promise<OfficialClientBinding>;
  /** The client's own account read and model list for exactly this binding's account. */
  observe(binding: OfficialClientBinding): Promise<AccountObservationRecord>;
}

export interface ProductionCliOptions {
  now?: () => Date;
  runner?: typeof runCli;
  /** The team of a file's valid code signature; `codesign` reads it unless a test supplies one. */
  signingTeam?: SigningTeam;
  environment?: NodeJS.ProcessEnv;
  /** Opens the Codex control session for account and usage reads; absent, a bounded app-server runs. */
  exchange?: CodexControlExchange;
}

/**
 * The official clients in the utility process: each saved official-client account is reached through the executable
 * its binding names, read from the binding and its hash verified before each launch. Each turn's preflight reads the
 * account the client reports, and refuses it unless it is that account, billed to the subscription.
 */
export function createProductionCliRuntime(
  userDataDir: string,
  accounts: SavedAccounts,
  {
    now = () => new Date(), runner = runCli, environment = process.env, exchange, signingTeam = codesignTeam,
  }: ProductionCliOptions = {},
): ProductionCliRuntime {
  /** The executable a binding pins, or the client's own signed update of it in place. */
  const verified = ({ executable }: OfficialClientBinding) =>
    verifyExecutableIdentity(executable, clientUpdate(executable.teamId, signingTeam));
  const probeAccount = (config: CliAgentConfig) => probeCliAccount(config, userDataDir, runner, environment, exchange);
  const accountConfig = (providerId: string, executable: string): CliAgentConfig => {
    const [client] = officialClientSurfaces(providerId);
    if (!client) throw new Error(`provider has no registered official client: ${providerId}`);
    return client[1].cliConfig!(executable, {});
  };
  /** The official-client surface and binding that serve `target` among the saved accounts now. */
  const resolved = async (target: ResolvedTarget) => {
    const found = resolveTargetSurface(target, await accounts.listAccountBindings());
    return 'status' in found ? found
      : found.family === 'official_client' ? found : unavailable('unsupported', 'the target is not an official client');
  };
  /**
   * The adapter for a target the send check approved: its provider package's client, run as the bound account. It is
   * kept for the session, so each launch resolves the target again and runs the executable its binding names then.
   */
  const adapterFor = async (
    target: ResolvedTarget,
    context: EndpointResolutionContext,
  ): Promise<NativeAdapter | EndpointUnavailable> => {
    const found = await resolved(target);
    if ('status' in found) return found;
    try {
      const executable = async () => {
        const current = await resolved(target);
        if ('status' in current) throw new Error(current.detail);
        return verified(current.binding);
      };
      return new CliAgentAdapter(
        found.config,
        target,
        found.surface.capacityPoolId,
        context.workspaceRoot,
        join(userDataDir, 'official-client-evidence', encodeURIComponent(context.workspaceId)),
        undefined,
        context.resolveArtifact,
        { expectedNativeAccountId: found.binding.accountId, runner, exchange, environment, executable },
      );
    } catch (error) {
      return unavailable('failed', redactedMessage(error, privateRoots(userDataDir)));
    }
  };
  return {
    endpointResolver: { resolve: adapterFor },
    async connect(providerId, selected) {
      const { path } = await resolveExecutableIdentity(selected);
      const account = await probeAccount(accountConfig(providerId, path));
      // Read after the client has run: a client may update itself in place as it runs (agy, 2026-12-02).
      const pinned = await resolveExecutableIdentity(path);
      const teamId = await signingTeam(pinned.path);
      const executable = { ...pinned, ...teamId === undefined ? {} : { teamId } };
      if (account.status === 'unavailable') {
        throw new Error('The official client reports no signed-in account; sign in to it, then connect it again.');
      }
      if (!account.nativeAccountId) {
        throw new Error('This client does not report which account is signed in, so it cannot be connected; ' +
          'dispatch stays blocked.');
      }
      const identity = { method: 'official_client', providerId, accountId: account.nativeAccountId } as const;
      return { ...identity, bindingId: bindingIdOf(identity), executable, createdAt: now().toISOString() };
    },
    async observe(binding) {
      await verified(binding);
      const config = accountConfig(binding.providerId, binding.executable.path);
      const { answer, models: listed = [] } = await observeCliAccount(
        config, binding.accountId, userDataDir, runner, environment, exchange,
      );
      // The client's list, where it gives one, serves each of its modes; its targets choose where it applies.
      const offered = listed.map(({ modelId, efforts }) => ({ model: modelId, efforts }));
      const modes = officialClientSurfaces(binding.providerId).map(([nativeModeId]) => nativeModeId);
      const models = Object.fromEntries(offered.length === 0 ? [] : modes.map((mode) => [mode, offered]));
      return { bindingId: binding.bindingId, observedAt: now().toISOString(), ...answer, models };
    },
  };
}

function unavailable(status: EndpointUnavailable['status'], detail: string): EndpointUnavailable {
  return { status, operation: 'open', detail };
}
