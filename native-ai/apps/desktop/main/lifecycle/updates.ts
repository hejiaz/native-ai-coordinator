import { serialQueue } from '@native-ai/shared';

import {
  isUpdateStatus,
  type DesktopInternalRequest,
  type DesktopInternalResult,
} from '../coordinator/internal-contracts.ts';

export interface AutoUpdaterAdapter {
  setFeedURL(options: { url: string }): void;
  checkForUpdates(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: 'update-downloaded', listener: (...args: unknown[]) => void): void;
  removeListener(event: 'update-downloaded', listener: (...args: unknown[]) => void): void;
}

export interface UpdateUtility {
  internal(request: DesktopInternalRequest): Promise<DesktopInternalResult>;
}

export type UpdateApplyResult =
  | { state: 'idle' }
  | { state: 'deferred'; version: string; reason: string }
  | { state: 'installing'; version: string };

export interface DesktopUpdateController {
  /** Only a packaged build with a feed URL ever checks for, downloads, or installs updates. */
  readonly enabled: boolean;
  start(): Promise<'checking' | 'disabled'>;
  apply(): Promise<UpdateApplyResult>;
  /** Reopens the coordinator's install barrier when the updater's own quit did not complete. */
  restoreInstall(): Promise<void>;
  /** Waits for event-triggered utility writes. Intended for shutdown and deterministic tests. */
  settle(): Promise<void>;
  close(): void;
}

export function validateUpdateFeedUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('update feed URL is invalid');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('update feed must be a credential-free HTTPS URL without query or fragment state');
  }
  return url.href.replace(/\/$/, '');
}

export function createDesktopUpdateController(
  updater: AutoUpdaterAdapter,
  utility: UpdateUtility,
  options: { packaged: boolean; feedUrl?: string },
): DesktopUpdateController {
  const enabled = options.packaged && Boolean(options.feedUrl);
  let started = false;
  let closed = false;
  const serial = serialQueue();
  const settled = () => serial(async () => {});

  const onDownloaded = (...args: unknown[]): void => {
    const releaseName = args[2];
    if (closed || typeof releaseName !== 'string' || !releaseName.trim()) return;
    // A failed write leaves nothing staged, so apply finds no ready version; it must not wedge later writes or shutdown.
    void serial(() => utility.internal({ kind: 'stage_update', version: releaseName.trim() })).catch(() => {});
  };

  return {
    enabled,
    async start() {
      if (started) return enabled ? 'checking' : 'disabled';
      started = true;
      if (!enabled) return 'disabled';
      const feedUrl = validateUpdateFeedUrl(options.feedUrl!);
      updater.setFeedURL({ url: feedUrl });
      updater.on('update-downloaded', onDownloaded);
      await updater.checkForUpdates();
      return 'checking';
    },
    async apply() {
      await settled();
      const status = await utility.internal({ kind: 'update_status' });
      if (!isUpdateStatus(status)) throw new Error('coordinator returned an invalid update status');
      if (status.state !== 'ready') return status;
      const begun = await utility.internal({ kind: 'begin_update_install', version: status.version });
      if (!isUpdateStatus(begun)) throw new Error('coordinator returned an invalid update install state');
      if (begun.state === 'ready') throw new Error('coordinator did not enter the update install barrier');
      if (begun.state !== 'installing') return begun;
      try {
        updater.quitAndInstall(false, true);
      } catch (error) {
        await utility.internal({ kind: 'stage_update', version: status.version });
        throw error;
      }
      return begun;
    },
    async restoreInstall() {
      const status = await utility.internal({ kind: 'update_status' });
      if (isUpdateStatus(status) && status.state === 'installing') {
        await utility.internal({ kind: 'stage_update', version: status.version });
      }
    },
    settle: settled,
    close() {
      if (closed) return;
      closed = true;
      if (started && enabled) {
        updater.removeListener('update-downloaded', onDownloaded);
      }
    },
  };
}
