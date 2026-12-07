import type { UtilityServiceFacade } from '../ipc/utility-client.ts';
import type { DesktopUpdateController } from './updates.ts';

export interface RuntimeCloseParts {
  updates: Pick<DesktopUpdateController, 'close' | 'settle'>;
  remote: { close(): Promise<void> };
  utility: Pick<UtilityServiceFacade, 'internal' | 'unavailable'>;
  worker: { kill(): boolean };
}

/** Closes the app runtime once. A failed close may be retried; a closed runtime stays closed. */
export function createRuntimeClose(parts: RuntimeCloseParts): (options: { unresponsive: boolean }) => Promise<void> {
  const { updates, remote, utility, worker } = parts;
  let closing: Promise<void> | undefined;
  let closed = false;
  return ({ unresponsive }) => {
    if (closed) return Promise.resolve();
    closing ??= (async () => {
      try {
        updates.close();
        await remote.close();
        // A runtime that never started or already exited has no jobs to stop and no process to kill; one that
        // left the quit inspection unanswered would leave its update write and shutdown_jobs unanswered too,
        // so it is only killed.
        if (!unresponsive) await updates.settle();
        if (!utility.unavailable() && !unresponsive) await utility.internal({ kind: 'shutdown_jobs' });
        if (!worker.kill() && !utility.unavailable()) throw new Error('coordinator utility process did not accept shutdown');
        closed = true;
      } catch (error) {
        closing = undefined;
        throw error;
      }
    })();
    return closing;
  };
}
