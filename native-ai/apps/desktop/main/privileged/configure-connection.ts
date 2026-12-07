import type { AnyCommandEnvelope, CommandResults, ReadResults } from '../../shared/contracts.ts';
import type { DesktopInternalResults, PrivilegedUtilityFacade } from '../coordinator/internal-contracts.ts';
import type { DesktopAuthorityAdapter } from './contracts.ts';
import { unsupported } from './helpers.ts';

type ConfigureConnectionCommand = Extract<AnyCommandEnvelope, { command: 'configure_official_client_connection' }>;

/**
 * Connects the official client the owner chooses for a provider: the utility saves the account the client reports and
 * checks it. Undefined when the owner chose no client.
 */
export async function connectChosenOfficialClient(
  providerId: string,
  backend: PrivilegedUtilityFacade,
  authority: DesktopAuthorityAdapter,
): Promise<DesktopInternalResults['connect_official_client'] | undefined> {
  const executable = await authority.chooseOfficialClient();
  return executable === undefined ? undefined
    : backend.internal({ kind: 'connect_official_client', providerId, executable });
}

/** Chooses the client an official-client connection is reached through again, as for a client that moved. */
export async function configureOfficialClientConnection(
  command: ConfigureConnectionCommand,
  backend: PrivilegedUtilityFacade,
  authority: DesktopAuthorityAdapter,
): Promise<CommandResults['configure_official_client_connection']> {
  const connections = async () => (await backend.read({
    requestId: `${command.requestId}:connection-status`, read: 'connection_status', params: {},
  }) as ReadResults['connection_status']).connections;
  const connection = (await connections()).find(({ connectionId }) => connectionId === command.payload.connectionId);
  if (!connection) throw new Error('The provider connection is unavailable.');
  if (connection.revision !== command.expectedRevision) throw new Error('provider connection revision conflict');
  if (connection.method !== 'official_client') {
    return unsupported(command.command, 'This provider connection does not use an official client.');
  }
  const connected = await connectChosenOfficialClient(connection.providerId, backend, authority);
  if (!connected) throw new Error('official client selection was cancelled');
  const revision = (await connections())
    .find(({ connectionId }) => connectionId === connected.connectionId)?.revision ?? 0;
  return connected.connected ? { acceptedRevision: revision } : {
    status: 'failed', operation: command.command, retainedRevision: revision,
    detail: connected.detail ?? 'The connection is not connected.',
  };
}
