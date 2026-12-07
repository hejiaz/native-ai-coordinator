import { decideNavigation } from '../security/window-policy.ts';
import type { PrivateRoots } from '../security/redacted-message.ts';
import { createDispatchCore, type DesktopServiceFacade } from './dispatch-core.ts';

export interface IpcSenderIdentity {
  frameUrl: string;
  isMainFrame: boolean;
  webContentsId: number;
}

export interface IpcAuthority {
  appOrigin: string;
  webContentsId: number;
}

export interface DesktopIpcReceiver {
  handleCommand(sender: IpcSenderIdentity, untrustedMessage: unknown): Promise<unknown>;
  handleRead(sender: IpcSenderIdentity, untrustedMessage: unknown): Promise<unknown>;
}

/** Receiver-side validation remains mandatory even when preload also validates renderer calls. */
export function createDesktopIpcReceiver(
  service: DesktopServiceFacade,
  authority: IpcAuthority,
  roots: PrivateRoots,
): DesktopIpcReceiver {
  const core = createDispatchCore(service, roots);
  const assertSender = (sender: IpcSenderIdentity): void => {
    if (!sender.isMainFrame) throw new Error('IPC is accepted only from the main frame');
    if (!Number.isSafeInteger(sender.webContentsId) || sender.webContentsId !== authority.webContentsId) {
      throw new Error('untrusted IPC sender webContents identity');
    }
    if (decideNavigation(sender.frameUrl, authority.appOrigin) !== 'allow') {
      throw new Error('untrusted IPC sender origin');
    }
  };

  return Object.freeze({
    async handleCommand(sender: IpcSenderIdentity, untrustedMessage: unknown): Promise<unknown> {
      assertSender(sender);
      return await core.dispatchCommand(untrustedMessage);
    },
    async handleRead(sender: IpcSenderIdentity, untrustedMessage: unknown): Promise<unknown> {
      assertSender(sender);
      return await core.dispatchRead(untrustedMessage);
    },
  });
}
