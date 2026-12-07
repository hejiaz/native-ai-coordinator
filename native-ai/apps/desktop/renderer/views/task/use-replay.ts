import { useEffect, useState } from 'react';

import type { ReadResults } from '../../../shared/contracts.ts';

const STEP_MS = 900;

/** Replay of the task's recorded events: live while `position` is undefined. */
export interface Replay {
  /** The event shown, by its index in the timeline; undefined while live. */
  position?: number;
  playing: boolean;
  /** The last event's index; -1 with nothing recorded. */
  last: number;
  /** Counts replays opened, so the scrubber can take focus once per opening. */
  opened: number;
  start(position?: number): void;
  stop(): void;
  /** Plays or pauses; at the last event, plays again from the first. */
  toggle(): void;
  step(delta: number): void;
  seek(position: number): void;
}

/** Replay opens paused at the first event and plays only when asked, one event at a time. */
export function useReplay(team: ReadResults['task']['team']): Replay {
  const last = team.timeline.length - 1;
  const [position, setPosition] = useState<number>();
  const [playing, setPlaying] = useState(false);
  const [opened, setOpened] = useState(0);
  const shown = position === undefined ? undefined : Math.min(Math.max(position, 0), Math.max(last, 0));
  useEffect(() => {
    if (!playing || shown === undefined) return undefined;
    if (shown >= last) { setPlaying(false); return undefined; }
    const timer = window.setTimeout(() => setPosition(shown + 1), STEP_MS);
    return () => window.clearTimeout(timer);
  }, [playing, shown, last]);
  return {
    ...(shown === undefined ? {} : { position: shown }),
    playing, last, opened,
    start: (at = 0) => {
      if (last < 0) return;
      setPosition(at);
      setPlaying(false);
      setOpened((count) => count + 1);
    },
    stop: () => { setPosition(undefined); setPlaying(false); },
    toggle: () => {
      if (shown === undefined) return;
      if (!playing && shown >= last) setPosition(0);
      setPlaying((value) => !value);
    },
    step: (delta) => {
      if (shown === undefined) return;
      setPlaying(false);
      setPosition(Math.min(Math.max(shown + delta, 0), last));
    },
    seek: (at) => { setPlaying(false); setPosition(Math.min(Math.max(at, 0), last)); },
  };
}
