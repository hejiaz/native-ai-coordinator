import type { CommandEnvelope, CommandName, CommandResults } from './commands.ts';
import type { DesktopEventEnvelope, DesktopEventName } from './events.ts';
import type { ReadEnvelope, ReadName, ReadResults } from './reads.ts';

export interface NativeAIAPI {
  command<K extends CommandName>(request: CommandEnvelope<K>): Promise<CommandResults[K]>;
  read<K extends ReadName>(request: ReadEnvelope<K>): Promise<ReadResults[K]>;
  subscribe<K extends DesktopEventName>(
    event: K,
    listener: (message: DesktopEventEnvelope<K>) => void,
  ): () => void;
}
