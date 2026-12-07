import type {
  CommandEnvelope,
  CommandName,
  CommandResults,
  DesktopEventEnvelope,
  DesktopEventName,
  NativeAIAPI,
  ReadEnvelope,
  ReadName,
  ReadResults,
} from '../shared/contracts.ts';
import {
  validateCommandEnvelope,
  validateEventEnvelope,
  validateReadEnvelope,
} from '../shared/schema.ts';

export type InvokeChannel = 'native-ai:command' | 'native-ai:read';

export interface PreloadTransport {
  invoke(channel: InvokeChannel, value: unknown): Promise<unknown>;
  on(channel: 'native-ai:event', listener: (value: unknown) => void): () => void;
}

export interface ContextBridgeAdapter {
  exposeInMainWorld(key: 'nativeAI', value: NativeAIAPI): void;
}

/** Construct the complete renderer capability. No generic invoke, filesystem, SQL, shell, or credential API. */
export function createNativeAIBridge(transport: PreloadTransport): NativeAIAPI {
  const api: NativeAIAPI = {
    async command<K extends CommandName>(request: CommandEnvelope<K>): Promise<CommandResults[K]> {
      const validated = validateCommandEnvelope(request);
      return await transport.invoke('native-ai:command', validated) as CommandResults[K];
    },
    async read<K extends ReadName>(request: ReadEnvelope<K>): Promise<ReadResults[K]> {
      const validated = validateReadEnvelope(request);
      return await transport.invoke('native-ai:read', validated) as ReadResults[K];
    },
    subscribe<K extends DesktopEventName>(
      event: K,
      listener: (message: DesktopEventEnvelope<K>) => void,
    ): () => void {
      return transport.on('native-ai:event', (untrusted) => {
        try {
          const message = validateEventEnvelope(untrusted);
          if (message.event === event) listener(message as DesktopEventEnvelope<K>);
        } catch {
          // A malformed main/transport event never reaches renderer application state.
        }
      });
    },
  };
  return Object.freeze(api);
}

export function installNativeAIBridge(contextBridge: ContextBridgeAdapter, api: NativeAIAPI): void {
  contextBridge.exposeInMainWorld('nativeAI', api);
}

