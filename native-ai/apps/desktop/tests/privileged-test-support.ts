import { createHash } from 'node:crypto';

import type { AnyReadEnvelope, CommandEnvelope, CommandName, CommandPayloads } from '../shared/contracts.ts';
import type {
  DesktopInternalKind,
  DesktopInternalRequest,
  DesktopInternalRequestFor,
  DesktopInternalResult,
  DesktopInternalResults,
  PrivilegedUtilityFacade,
} from '../main/coordinator/internal-contracts.ts';
import type { AccountDetection } from '../main/privileged/connect-detected.ts';
import type { DesktopAuthorityAdapter } from '../main/privileged/contracts.ts';
import { createPrivilegedDesktopFacade } from '../main/privileged/service.ts';

export function command<K extends CommandName>(
  name: K,
  payload: CommandPayloads[K],
  expectedRevision = 0,
): CommandEnvelope<K> {
  return { requestId: `request:${name}`, command: name, expectedRevision, payload } as CommandEnvelope<K>;
}

export function fakeBackend(
  internal: (request: DesktopInternalRequest) => Promise<DesktopInternalResult>,
): PrivilegedUtilityFacade {
  return {
    command: async () => { throw new Error('unexpected delegated command'); },
    read: async (_request: AnyReadEnvelope) => { throw new Error('unexpected delegated read'); },
    internal: <K extends DesktopInternalKind>(request: DesktopInternalRequestFor<K>) =>
      internal(request) as Promise<DesktopInternalResults[K]>,
    subscribe: () => () => {},
  };
}

/**
 * The desktop's authority with `given`: what it would find or choose otherwise is nothing, and what would act on the
 * machine is refused, so a test that reaches one it did not give fails.
 */
export function testAuthority(given: Partial<DesktopAuthorityAdapter> = {}): DesktopAuthorityAdapter {
  const refused = (name: string) => () => { throw new Error(`unexpected desktop authority call: ${name}`); };
  return {
    chooseDirectory: async () => undefined,
    createTemporaryWorkspace: refused('createTemporaryWorkspace'),
    chooseExecutable: async () => undefined,
    chooseWorkspaceFiles: async () => [],
    revealFile: async () => {},
    openFile: async () => {},
    openExternalUrl: refused('openExternalUrl'),
    beginProviderOnboarding: refused('beginProviderOnboarding'),
    chooseOfficialClient: async () => undefined,
    detectOfficialClient: async () => undefined,
    forgetConnectionBridges: async () => 0,
    configureWorkspaceBridge: refused('configureWorkspaceBridge'),
    removeWorkspaceBridgeAuthority: refused('removeWorkspaceBridgeAuthority'),
    keepingAwake: () => false,
    appVersion: '0.1.0',
    ...given,
  };
}

/** The privileged facade over `backend`, with the test authority `given` completes. */
export function privilegedFacade(
  backend: PrivilegedUtilityFacade,
  given: Partial<DesktopAuthorityAdapter> = {},
  now?: () => number,
  detection?: AccountDetection,
) {
  return createPrivilegedDesktopFacade(backend, testAuthority(given), now, detection);
}

export async function readDirectory(path: string): Promise<string[]> {
  const { readdir } = await import('node:fs/promises');
  return readdir(path);
}

export function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}
