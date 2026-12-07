import { execFileSync } from 'node:child_process';
import { closeSync, constants, openSync } from 'node:fs';

type Settled = 'accepted' | 'refused' | 'waiting';

export function makeFifo(path: string, mode = 0o644): string {
  execFileSync('mkfifo', ['-m', mode.toString(8), path]);
  return path;
}

/**
 * How `operation` on `fifo` ends within two seconds. An open still waiting for the FIFO's writer by then reads as
 * `waiting`, and a writer that opens and closes the FIFO releases it, so no wait outlives the test.
 */
export async function settledOn(fifo: string, operation: Promise<unknown>): Promise<Settled> {
  let timer: NodeJS.Timeout | undefined;
  const waiting = new Promise<'waiting'>((resolve) => { timer = setTimeout(resolve, 2_000, 'waiting'); });
  try {
    const outcome = await Promise.race([operation.then(() => 'accepted' as const, () => 'refused' as const), waiting]);
    if (outcome === 'waiting') {
      try { closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)); } catch { /* nothing waited */ }
    }
    return outcome;
  } finally {
    clearTimeout(timer);
  }
}
