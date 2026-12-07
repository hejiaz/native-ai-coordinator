import type { BindingMethod } from '@native-ai/shared';

import type {
  CommandEnvelope,
  CommandName,
  CommandResults,
  ReadEnvelope,
  ReadName,
  ReadResults,
} from '../../shared/contracts.ts';

export interface DesktopAuthorityAdapter {
  /** Asks the owner for a folder; `startAt` is where the picker opens, when the purpose names one. */
  chooseDirectory(
    purpose: 'workspace' | 'export_destination' | 'agent_folder', startAt?: string,
  ): Promise<string | undefined>;
  createTemporaryWorkspace(): Promise<string>;
  chooseExecutable(): Promise<string | undefined>;
  chooseWorkspaceFiles(): Promise<string[]>;
  revealFile(absolutePath: string): Promise<void>;
  openFile(absolutePath: string): Promise<void>;
  /** Hand an already-validated https conversation URL to the operating system's default browser. */
  openExternalUrl(url: string): Promise<void>;
  /** Opens the owner's Google Chrome, or brings a running one forward; absent where this desktop cannot. */
  openChrome?(): Promise<void>;
  /**
   * Installs the bundled extension where Chrome loads it and copies that folder's path; absent where this build cannot
   * install it. Chrome's extensions page and the folder are present exactly where it is.
   */
  installChromeExtension?(): Promise<void>;
  /** Asks the owner's Chrome for its extensions page. */
  openChromeExtensions?(): Promise<void>;
  /** The folder Chrome loads the extension from, which Install copies. */
  extensionFolder?: string;
  beginProviderOnboarding(providerId: string, method: BindingMethod): Promise<void>;
  /** Asks the owner to choose an official client's executable; undefined when they choose none. */
  chooseOfficialClient(): Promise<string | undefined>;
  detectOfficialClient(providerId: string): Promise<string | undefined>;
  /** Forgets the workspace bridge secrets of a connection that was removed; reports how many it held. */
  forgetConnectionBridges(connectionId: string): Promise<number>;
  configureWorkspaceBridge(workspaceId: string, connectionId: string, enabled: boolean): Promise<{
    state: 'running' | 'stopped';
    reachability: 'loopback_only';
    providerAttachment: 'unverified';
  }>;
  /** Remove every privileged bridge capability for one workspace before its durable records are deleted. */
  removeWorkspaceBridgeAuthority(workspaceId: string): Promise<{
    removed: number;
    rollback(): Promise<void>;
  }>;
  /** Whether the main process holds the computer awake now. */
  keepingAwake(): boolean;
  /** The version running, as the app reports it. */
  appVersion: string;
  applyUpdate?(): Promise<
    | { state: 'idle' }
    | { state: 'deferred'; version: string; reason: string }
    | { state: 'installing'; version: string }
  >;
}

export interface PrivilegedDesktopFacade {
  command<K extends CommandName>(request: CommandEnvelope<K>): Promise<CommandResults[K]>;
  read<K extends ReadName>(request: ReadEnvelope<K>): Promise<ReadResults[K]>;
}
