/** "in 2d 4h" / "in 3h 30m" / "in 5m" until `resetsAt`; the timestamp itself once it is past, unknown, or `now` is. */
export function resetCountdown(resetsAt: string | null, now: string | undefined): string {
  const remainingMs = resetsAt && now ? Date.parse(resetsAt) - Date.parse(now) : NaN;
  if (!(remainingMs > 0)) return resetsAt ? `at ${resetsAt}` : 'at unknown';
  const minutes = Math.ceil(remainingMs / 60_000);
  const [days, hours, mins] = [Math.floor(minutes / 1440), Math.floor(minutes / 60) % 24, minutes % 60];
  return `in ${days ? `${days}d ${hours}h` : hours ? `${hours}h ${mins}m` : `${mins}m`}`;
}
