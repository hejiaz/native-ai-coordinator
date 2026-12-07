import type { ReadResults } from '../../shared/contracts.ts';

type Activity = ReadResults['activity'];

/**
 * A task refresh re-reads only the newest activity page. Older pages the user already loaded are kept, with the
 * oldest page's paging state, when the fresh page overlaps them; with no overlap more than a page of new events
 * arrived, so the fresh page replaces them rather than hide a gap.
 */
export function mergeRefreshedActivity(prior: Activity | undefined, fresh: Activity): Activity {
  if (!prior || prior.taskId !== fresh.taskId || prior.entries.length <= fresh.entries.length) return fresh;
  const freshIds = new Set(fresh.entries.map(({ eventId }) => eventId));
  if (!prior.entries.some(({ eventId }) => freshIds.has(eventId))) return fresh;
  const { nextCursor: _freshCursor, ...page } = fresh;
  return {
    ...page,
    entries: [...fresh.entries, ...prior.entries.filter(({ eventId }) => !freshIds.has(eventId))],
    hasMore: prior.hasMore,
    ...(prior.nextCursor ? { nextCursor: prior.nextCursor } : {}),
  };
}
