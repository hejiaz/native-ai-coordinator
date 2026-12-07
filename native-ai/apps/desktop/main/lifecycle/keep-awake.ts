import type { PrivilegedUtilityFacade } from '../coordinator/internal-contracts.ts';

/** The subset of Electron's powerSaveBlocker this controller uses. */
export interface PowerSaveBlocker {
  start(type: 'prevent-app-suspension'): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
}

export interface KeepAwakeHost {
  blocker: PowerSaveBlocker;
  /** Whether work is running that the account-holder asked to keep the computer awake for. */
  shouldStayAwake(): Promise<boolean>;
  reportError?(error: unknown): void;
}

export interface KeepAwake {
  refresh(): Promise<void>;
  /** Whether it holds a blocker the system still has started. */
  holding(): boolean;
  close(): void;
}

/**
 * Holds one app-suspension blocker while work runs, so idle sleep does not interrupt native turns and the phone
 * remote stays reachable. Unknown work, or a failing blocker, lets the computer sleep. Overlapping refreshes coalesce into one follow-up check.
 */
export function createKeepAwake(host: KeepAwakeHost): KeepAwake {
  let blockerId: number | undefined;
  let running: Promise<void> | undefined;
  let again = false;
  let closed = false;

  const release = () => {
    const id = blockerId;
    blockerId = undefined;
    try {
      if (id !== undefined) host.blocker.stop(id);
    } catch (error) {
      host.reportError?.(error);
    }
  };
  const apply = (awake: boolean) => {
    if (!awake || closed) return release();
    if (blockerId !== undefined && host.blocker.isStarted(blockerId)) return;
    blockerId = host.blocker.start('prevent-app-suspension');
  };
  const check = async (): Promise<void> => {
    try {
      do {
        again = false;
        try {
          apply(await host.shouldStayAwake());
        } catch (error) {
          host.reportError?.(error);
          apply(false);
        }
      } while (again && !closed);
    } finally {
      // Cleared in the same turn as the last loop test, so a refresh arriving after it starts a new check.
      running = undefined;
    }
  };

  return {
    refresh() {
      if (closed) return Promise.resolve();
      if (running) again = true;
      // Started a turn later, so `running` is set before the check can finish and clear it.
      else running = Promise.resolve().then(check);
      return running;
    },
    holding() {
      return blockerId !== undefined && host.blocker.isStarted(blockerId);
    },
    close() {
      closed = true;
      release();
    },
  };
}

/** A started keep-awake: whether it holds the computer awake now, and how to stop it. */
export interface RunningKeepAwake {
  holding(): boolean;
  stop(): void;
}

/**
 * Keeps the computer awake while the coordinator reports work. Task, session, policy, and job events prompt a check;
 * the interval is a backstop for changes that emit none.
 */
export function startKeepAwake(
  utility: Pick<PrivilegedUtilityFacade, 'internal' | 'subscribe'>,
  blocker: PowerSaveBlocker,
  backstopMs = 30_000,
): RunningKeepAwake {
  const keepAwake = createKeepAwake({
    blocker,
    shouldStayAwake: async () => (await utility.internal({ kind: 'keep_awake_status' })).keepAwake,
  });
  const refresh = () => { void keepAwake.refresh(); };
  const unsubscribe = utility.subscribe((event) => {
    if (event.event === 'job_changed' || (event.event === 'state_changed' && event.payload.scope !== 'files')) refresh();
  });
  const backstop = setInterval(refresh, backstopMs);
  backstop.unref?.();
  refresh();
  return {
    holding: () => keepAwake.holding(),
    stop: () => {
      clearInterval(backstop);
      unsubscribe();
      keepAwake.close();
    },
  };
}
