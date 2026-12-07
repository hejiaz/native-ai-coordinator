import type { UserPolicy } from '@native-ai/policy';

export function boundedPollDelay(retryCount: number): number {
  return Math.min(30_000, 250 * (2 ** Math.min(retryCount, 7)));
}

/**
 * How often a paused task's uncertain turn is read again. The turn holds its capacity pool until the page shows it
 * ended, so it is watched slowly rather than abandoned; it is never resent.
 */
export const HELD_TURN_POLL_MS = 60_000;

/**
 * Whether `tries`, how often something was tried so far, has spent the retries the policy allows. A missing policy
 * allows none.
 */
export function retriesSpent(
  tries: number, autonomy?: Pick<UserPolicy['autonomy'], 'max_retries_per_attempt'>,
): boolean {
  return !autonomy || tries >= autonomy.max_retries_per_attempt;
}

/**
 * Why an observed open turn stops being polled quickly: its state stayed unknown past the retries, and it ends as an
 * unreadable turn (see TurnProcessor.unreadableTurn), or it ran past the owner's limit, and its active task pauses for
 * the owner, who is told `notice`. `detail` is what the page showed, or what the event records.
 */
type HeldTurn = { unknown: true; detail: string } | { unknown: false; detail: string; notice: string };

/**
 * An open turn is held once its state stays unknown past the retries the policy allows, or once it has run past the
 * owner's limit since its send started. It is never resent.
 */
export function heldTurn(reading: {
  turn: string; detail?: string; retryCount: number; sendStartedAt?: string; now: string;
  autonomy?: Pick<UserPolicy['autonomy'], 'max_retries_per_attempt' | 'max_native_turn_minutes'>;
}): HeldTurn | undefined {
  const { turn, detail: shown, retryCount, sendStartedAt, now, autonomy } = reading;
  if (turn === 'unknown' && retriesSpent(retryCount, autonomy)) {
    return { unknown: true, detail: shown ?? 'native turn state remains unknown' };
  }
  if (!autonomy || !sendStartedAt || !pastTurnLimit(sendStartedAt, now, autonomy.max_native_turn_minutes)) {
    return undefined;
  }
  const over = `the native turn has run over the ${autonomy.max_native_turn_minutes}-minute limit since it was sent`;
  const detail = shown ? `${over}; page: ${shown}` : over;
  return {
    detail,
    notice: `${detail[0]!.toUpperCase()}${detail.slice(1)}. ` +
      'Raise the limit in Settings to keep waiting, or stop the task.',
    unknown: false,
  };
}

/** What waits on a busy page: a turn's send, a chat's open, a read of a turn, or a turn's cancel. */
export type BusyWait = 'turn' | 'chat' | 'read' | 'cancel';

const BUSY_ENDED: Record<BusyWait, string> = {
  turn: 'it was not sent', chat: 'it was not opened', read: 'it was not read again', cancel: 'it was not cancelled',
};

/**
 * Why what waits on a busy page, showing `shown`, goes no further: a turn is not sent, a chat not opened, a turn not
 * read again or not cancelled, once it has waited since `since` (when its send, open, read or cancel was first
 * queued; a turn's first send is queued as it is prepared) past the owner's turn-time limit, a pause or a restart
 * counted. Within the limit it waits, by the one wait rule, and is tried again.
 */
export function busyPastTurnLimit(reading: {
  since: string; waiting: BusyWait; now: string; shown: string;
  autonomy?: Pick<UserPolicy['autonomy'], 'max_native_turn_minutes'>;
}): string | undefined {
  const { since, waiting, now, shown, autonomy } = reading;
  if (!autonomy || !pastTurnLimit(since, now, autonomy.max_native_turn_minutes)) return undefined;
  const ended = BUSY_ENDED[waiting];
  return `the page stayed busy past the ${autonomy.max_native_turn_minutes}-minute turn limit, so ${ended}; ` +
    `page: ${shown}`;
}

/** Whether `minutes` have passed between `since` and `now`. */
function pastTurnLimit(since: string, now: string, minutes: number) {
  return Date.parse(now) - Date.parse(since) >= minutes * 60_000;
}
