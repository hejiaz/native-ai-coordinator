import type { CommandEnvelope, CommandResults, ReadResults } from '../../shared/contracts.ts';
import type { PrivilegedUtilityFacade } from '../coordinator/internal-contracts.ts';
import { openableNativeUrl } from '../coordinator/task-summary-projections.ts';
import type { DesktopAuthorityAdapter } from './contracts.ts';
import { unsupported } from './helpers.ts';

/** Opens the session's stored conversation URL; the renderer names only the session, never a URL. */
export async function openNativeUrl(
  command: CommandEnvelope<'open_native_url'>,
  backend: PrivilegedUtilityFacade,
  authority: DesktopAuthorityAdapter,
): Promise<CommandResults['open_native_url']> {
  const { session } = await backend.read({
    requestId: `${command.requestId}:session`, read: 'session', params: { sessionId: command.payload.sessionId },
  }) as ReadResults['session'];
  if (session.revision !== command.expectedRevision) throw new Error('native session revision conflict');
  if (!session.nativeUrl) return unsupported(command.command, 'This session has no native conversation URL.');
  const url = openableNativeUrl(session);
  if (!url) return unsupported(command.command, 'The stored conversation URL is not on the provider\'s own site.');
  await authority.openExternalUrl(url.href);
  return { acceptedRevision: command.expectedRevision };
}
