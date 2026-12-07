import type { ReadResults } from '../../shared/contracts.ts';

export type QuitImpact = Pick<ReadResults['quit_impact'], 'localJobIds' | 'unobservedSessionIds'>;

/** How long quit waits for the coordinator to report what quitting would stop before asking without that report. */
export const QUIT_INSPECTION_TIMEOUT_MS = 5_000;

export interface QuitEvent {
  preventDefault(): void;
}

export interface DesktopLifecycleHost {
  platform: string;
  windowCount(): number;
  createWindow(): Promise<void>;
  requestQuit(): void;
  inspectQuitImpact(): Promise<QuitImpact>;
  /** `undefined` when the coordinator did not report within the bound, so what quitting stops is unknown. */
  confirmQuit(impact: QuitImpact | undefined): Promise<boolean>;
  pauseRuntimeForInterruption(): Promise<void>;
  reconcileRuntimeAfterInterruption(): Promise<void>;
  /** `unresponsive` closes without awaiting a coordinator that already failed to answer the quit inspection. */
  closeRuntime(options: { unresponsive: boolean }): Promise<void>;
  /** Reopens the coordinator's update-install barrier after an updater-initiated quit fails. */
  restoreUpdateGate?(): Promise<void>;
  reportQuitError?(error: unknown): void;
}

export interface DesktopLifecycle {
  activate(): Promise<void>;
  windowAllClosed(): void;
  suspend(): Promise<void>;
  resume(): Promise<void>;
  networkChanged(online: boolean): Promise<void>;
  beforeQuit(event: QuitEvent): Promise<void>;
  /** Marks the next quit as started by the updater after the account-holder chose Install. */
  beginUpdateQuit(): void;
}

/** Keeps the coordinator process app-scoped while windows remain disposable UI surfaces. */
export function createDesktopLifecycle(host: DesktopLifecycleHost, initiallyOnline = true): DesktopLifecycle {
  let creatingWindow: Promise<void> | undefined;
  let quitBoundary: Promise<void> | undefined;
  let interruptionBoundary = Promise.resolve();
  let online = initiallyOnline;
  let suspended = false;
  let interruptionActive = false;
  let quitApproved = false;
  let updateQuit = false;

  const synchronizeInterruption = (): Promise<void> => {
    const shouldInterrupt = suspended || !online;
    if (shouldInterrupt === interruptionActive) return interruptionBoundary;
    interruptionActive = shouldInterrupt;
    const step = interruptionBoundary.then(() => shouldInterrupt
      ? host.pauseRuntimeForInterruption()
      : host.reconcileRuntimeAfterInterruption());
    // Each failure reaches its caller once; rolling back lets the next poll or transition retry the step.
    interruptionBoundary = step.catch(() => {
      if (interruptionActive === shouldInterrupt) interruptionActive = !shouldInterrupt;
    });
    return step;
  };

  const activate = async (): Promise<void> => {
    if (host.windowCount() > 0) return;
    creatingWindow ??= host.createWindow().finally(() => { creatingWindow = undefined; });
    await creatingWindow;
  };

  const inspectWithinBound = async (): Promise<QuitImpact | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => { resolve(undefined); }, QUIT_INSPECTION_TIMEOUT_MS);
    });
    try {
      return await Promise.race([host.inspectQuitImpact(), expired]);
    } finally {
      clearTimeout(timer);
    }
  };

  const inspectAndQuit = async (): Promise<void> => {
    const forUpdate = updateQuit;
    updateQuit = false;
    try {
      let unresponsive = false;
      // Install was already the account-holder's choice, and the install barrier admitted no active work.
      if (!forUpdate) {
        const impact = await inspectWithinBound();
        unresponsive = impact === undefined;
        if (!(await host.confirmQuit(impact))) {
          await activate();
          return;
        }
      }
      await host.closeRuntime({ unresponsive });
      quitApproved = true;
      host.requestQuit();
    } catch (error) {
      host.reportQuitError?.(error);
      try {
        if (forUpdate) await host.restoreUpdateGate?.();
      } catch (restoreError) {
        host.reportQuitError?.(restoreError);
      }
      try {
        await activate();
      } catch (activationError) {
        host.reportQuitError?.(activationError);
      }
    }
  };

  return {
    activate,
    windowAllClosed(): void {
      if (host.platform !== 'darwin') host.requestQuit();
    },
    suspend(): Promise<void> {
      suspended = true;
      return synchronizeInterruption();
    },
    resume(): Promise<void> {
      suspended = false;
      return synchronizeInterruption();
    },
    networkChanged(nextOnline: boolean): Promise<void> {
      online = nextOnline;
      return synchronizeInterruption();
    },
    async beforeQuit(event: QuitEvent): Promise<void> {
      if (quitApproved) return;
      event.preventDefault();
      quitBoundary ??= inspectAndQuit().finally(() => { quitBoundary = undefined; });
      await quitBoundary;
    },
    beginUpdateQuit(): void {
      updateQuit = true;
    },
  };
}
