import type { AnyCommandEnvelope } from '../../shared/contracts.ts';
import type { PrivilegedUtilityFacade } from '../coordinator/internal-contracts.ts';
import type { DesktopAuthorityAdapter } from './contracts.ts';
import { unsupported, updateStatusRevision } from './helpers.ts';

export async function applyPrivilegedUpdate(
  command: Extract<AnyCommandEnvelope, { command: 'apply_update' }>,
  backend: PrivilegedUtilityFacade,
  authority: DesktopAuthorityAdapter,
): Promise<unknown> {
  if (!authority.applyUpdate) {
    return unsupported('apply_update', 'Packaged application updates are unavailable in this build.');
  }
  const current = await backend.internal({ kind: 'update_status' });
  if (updateStatusRevision(current) !== command.expectedRevision) {
    throw new Error('update status revision conflict');
  }
  const applied = await authority.applyUpdate();
  return applied.state === 'idle'
    ? unsupported('apply_update', 'No downloaded update is ready to install.')
    : applied;
}
