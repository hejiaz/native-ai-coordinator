import type { CommandResults } from '../../shared/contracts.ts';
import { workspacePermitsTarget } from '@native-ai/shared/browser';
import type { DesktopAppController } from './types.ts';
import type { ControllerRuntime } from './runtime.ts';
import { errorMessage, requireWorkspace } from './runtime.ts';

type ProviderActions = Pick<DesktopAppController,
  | 'beginConnection' | 'connectDetectedAccounts' | 'refreshDetection' | 'openChrome' | 'installChromeExtension'
  | 'openChromeExtensions'
  | 'configureOfficialClientConnection'
  | 'checkConnection' | 'disconnectConnection' | 'configureWorkspaceBridge'
  | 'linkSubscriptionAccounts' | 'unlinkSubscriptionAccount'
  | 'setWorkspaceAccountParticipation'>;

export function providerActions(runtime: ControllerRuntime): ProviderActions {
  const { operation, read, command, update, reportResult, readWorkspaceState } = runtime;
  const requireConnection = (connectionId: string, unavailable = 'The provider connection is unavailable.') => {
    const connection = runtime.state().connections?.connections.find((item) => item.connectionId === connectionId);
    if (!connection) throw new Error(unavailable);
    return connection;
  };
  // Not a busy operation: connecting several accounts can take a while, and nothing else waits on it. Main runs it, at
  // launch, on this Check, and again for the pages that did not answer; the renderer only shows what it found.
  const connectDetectedAccounts = async (): Promise<void> => {
    if (runtime.state().detectingAccounts) return;
    update({ detectingAccounts: true, error: undefined });
    try {
      const { results } = await command('connect_detected_accounts', runtime.state().providerSetup?.revision ?? 0, {});
      // What it found is the accounts' own to say: their rows, the extension strip and the clients not installed.
      update({ detectedAccounts: results, connections: await read('connection_status', {}), notice: undefined });
    } catch (error) {
      update({ error: errorMessage(error) });
    } finally {
      update({ detectingAccounts: false });
    }
  };
  return {
    beginConnection: (providerId, method) => operation(async () => {
      const state = runtime.state();
      const result = await command('begin_connection', state.providerSetup?.revision ?? 0, { providerId, method });
      if ('status' in result) { reportResult(result, ''); return; }
      update({ connections: await read('connection_status', {}), notice: `Provider-owned ${providerId} sign-in opened.` });
      if (!result.connectionId) throw new Error('provider onboarding returned no connection identity');
    }),
    connectDetectedAccounts,
    // A pass main ran: what it found, and the accounts it observed. Not a busy operation either.
    refreshDetection: async () => {
      const [detection, connections] = await Promise.all([
        read('detected_accounts', {}), read('connection_status', {}),
      ]);
      update({ detectedAccounts: detection.results, connections });
    },
    openChrome: () => operation(async () => {
      reportResult(await command('open_chrome', runtime.state().chrome?.revision ?? 0, {}), 'Google Chrome opened.');
    }),
    installChromeExtension: () => operation(async () => {
      reportResult(await command('install_chrome_extension', runtime.state().chrome?.revision ?? 0, {}),
        'The folder\'s path is copied.');
    }),
    openChromeExtensions: () => operation(async () => {
      // Chrome may not open a chrome:// page another app hands it, so the notice names the page.
      reportResult(await command('open_chrome_extensions', runtime.state().chrome?.revision ?? 0, {}),
        'Chrome was asked for chrome://extensions.');
    }),
    configureOfficialClientConnection: (connectionId) => operation(async () => {
      const connection = requireConnection(connectionId);
      const result = await command('configure_official_client_connection', connection.revision, { connectionId });
      reportResult(result, 'Official client configured. Check the connection to verify identity and billing.');
      update({ connections: await read('connection_status', {}) });
    }),
    checkConnection: (connectionId) => operation(async () => {
      const connection = requireConnection(connectionId);
      const result = await command('check_connection', connection.revision, { connectionId });
      reportResult(result, 'Provider connection checked.');
      update({ connections: await read('connection_status', {}) });
    }),
    disconnectConnection: (connectionId) => operation(async () => {
      const state = runtime.state();
      const connection = requireConnection(connectionId);
      const result = await command('disconnect_connection', connection.revision, { connectionId });
      const workspaceId = state.bootstrap?.workspaceId;
      update({
        connections: await read('connection_status', {}),
        ...(await readWorkspaceState(workspaceId)),
        notice: disconnectNotice(result),
      });
    }),
    linkSubscriptionAccounts: (accountBindingIds) => operation(async () => {
      const state = runtime.state();
      if (!state.connections) throw new Error('Provider connections are unavailable.');
      await command('link_subscription_accounts', state.connections.revision, { accountBindingIds });
      update({ connections: await read('connection_status', {}),
        ...(await readWorkspaceState(state.bootstrap?.workspaceId)), notice: 'Same subscription confirmed.' });
    }),
    unlinkSubscriptionAccount: (subscriptionAccountId) => operation(async () => {
      const state = runtime.state();
      if (!state.connections) throw new Error('Provider connections are unavailable.');
      await command('unlink_subscription_account', state.connections.revision, { subscriptionAccountId });
      update({ connections: await read('connection_status', {}),
        ...(await readWorkspaceState(state.bootstrap?.workspaceId)), notice: 'Subscription entries separated.' });
    }),
    configureWorkspaceBridge: (connectionId, enabled) => operation(async () => {
      const state = runtime.state();
      const workspaceId = requireWorkspace(state);
      const connection = requireConnection(connectionId, 'The exact provider connection is unavailable.');
      const result = await command('configure_workspace_bridge', connection.revision, { workspaceId, connectionId, enabled });
      reportResult(result, enabled
        ? 'Local workspace bridge started. Provider attachment and remote reachability remain unverified.'
        : 'Local workspace bridge stopped.');
      update({ workspaceAuthority: await read('workspace_authority', { workspaceId }) });
    }),
    setWorkspaceAccountParticipation: (members, enabled) => operation(async () => {
      const state = runtime.state();
      const workspaceId = requireWorkspace(state);
      const current = state.workspaceParticipation;
      if (!current || current.workspaceId !== workspaceId) throw new Error('Workspace participation is unavailable.');
      const selected = current.accountParticipation.filter((member) => !workspacePermitsTarget(members, member));
      if (enabled) selected.push(...members);
      await command('set_workspace_participation', current.revision, {
        workspaceId, accountParticipation: selected,
      });
      update({
        workspaceParticipation: await read('workspace_participation', { workspaceId }),
        workspaceAuthority: await read('workspace_authority', { workspaceId }),
        notice: enabled ? 'Provider account approved for this workspace.' : 'Provider account removed from this workspace.',
      });
    }),
  };
}

function disconnectNotice(result: CommandResults['disconnect_connection']): string | undefined {
  if (result.cleanupStatus === 'required') return result.detail;
  return 'Provider connection disconnected, local bridge authority removed, and workspace grants revoked.';
}
