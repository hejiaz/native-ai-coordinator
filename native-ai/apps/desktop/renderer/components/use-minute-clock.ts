import { useEffect, useState } from 'react';

/** The current time, advanced every minute, for what counts in minutes while it is open: countdowns and turn times. */
export function useMinuteClock(): string {
  const [now, setNow] = useState(() => new Date().toISOString());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date().toISOString()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
