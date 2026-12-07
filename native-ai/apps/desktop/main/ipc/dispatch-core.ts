import type {
  CommandEnvelope,
  CommandName,
  CommandResults,
  ReadEnvelope,
  ReadName,
  ReadResults,
} from '../../shared/contracts.ts';
import { validateCommandEnvelope, validateReadEnvelope } from '../../shared/schema.ts';
import { redactedMessage, type PrivateRoots } from '../security/redacted-message.ts';

export interface DesktopServiceFacade {
  command<K extends CommandName>(request: CommandEnvelope<K>): Promise<CommandResults[K]>;
  read<K extends ReadName>(request: ReadEnvelope<K>): Promise<ReadResults[K]>;
}

export interface DispatchScope {
  /** Optional narrower allowlist applied after schema validation and before the facade is reached. */
  allowCommand?(name: CommandName): boolean;
  allowRead?(name: ReadName): boolean;
}

export interface DispatchCore {
  dispatchCommand(untrustedMessage: unknown): Promise<unknown>;
  dispatchRead(untrustedMessage: unknown): Promise<unknown>;
}

/**
 * The shared validate -> scope -> facade -> sanitize core used by every renderer-facing transport.
 * Transport authentication (IPC sender identity, remote peer/identity/pairing) happens before this.
 */
export function createDispatchCore(
  service: DesktopServiceFacade,
  roots: PrivateRoots,
  scope: DispatchScope = {},
): DispatchCore {
  return Object.freeze({
    async dispatchCommand(untrustedMessage: unknown): Promise<unknown> {
      try {
        const request = validateCommandEnvelope(untrustedMessage);
        if (scope.allowCommand && !scope.allowCommand(request.command)) {
          throw new Error(`command is not available on this surface: ${request.command}`);
        }
        return await service.command(request);
      } catch (error) {
        throw new Error(redactedMessage(error, roots));
      }
    },
    async dispatchRead(untrustedMessage: unknown): Promise<unknown> {
      try {
        const request = validateReadEnvelope(untrustedMessage);
        if (scope.allowRead && !scope.allowRead(request.read)) {
          throw new Error(`read is not available on this surface: ${request.read}`);
        }
        return await service.read(request);
      } catch (error) {
        throw new Error(redactedMessage(error, roots));
      }
    },
  });
}
