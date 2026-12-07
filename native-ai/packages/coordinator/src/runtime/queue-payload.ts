export function queueRetryCount(payload: Record<string, unknown>): number | null {
  const value = payload.retryCount;
  if (value === undefined) return 0;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * The one rule for how long an item waiting for what another turn holds waits before it checks again: a native turn
 * runs for minutes, so checking every second only fills the queue. The wait doubles from 1 s up to `capMs` with the
 * checks the item already made, which its payload counts. A released turn lease brings every waiting item forward.
 */
export function capacityWait(
  payload: Record<string, unknown>,
  capMs = 5_000,
): { delayMs: number; payload: Record<string, unknown> } {
  const value = payload.capacityWaitCount;
  const waits = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
  return {
    delayMs: Math.min(capMs, 1_000 * 2 ** Math.min(waits, 5)), payload: { ...payload, capacityWaitCount: waits + 1 },
  };
}

/**
 * A read's payload without the fields that belong to one read only: whether it loads its turn's conversation again
 * (`reload`, see TurnProcessor.unreadableTurn) and how often it waited for what another turn holds
 * (`capacityWaitCount`, which a released turn lease reads to bring it forward). Every read queued again after it starts
 * from this.
 */
export function readPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const { reload: _reload, capacityWaitCount: _waits, ...read } = payload;
  return read;
}

/** How many times a poll of one native turn was spaced out; it sets the next poll's delay and nothing else. */
export function queuePollCount(payload: Record<string, unknown>): number {
  const value = payload.pollCount;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label} is required`);
  return value;
}

export function routingEventIds(payload: Record<string, unknown>): string[] {
  const value = payload.triggerEventIds;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error('routing run lacks an exact pending-event snapshot');
  }
  return [...value];
}

/** What `error` says, never empty: a pause or failure records it as why. */
export function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.trim() ? text : `${error instanceof Error ? error.name : 'Failure'} with no message`;
}
