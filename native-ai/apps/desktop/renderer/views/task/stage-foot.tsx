import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

import type { ReadResults, TeamEvent } from '../../../shared/contracts.ts';
import { Hint } from '../../components/hint.tsx';
import { Segmented } from '../../components/segmented.tsx';
import { clockTime, plural } from '../../format.ts';
import { Glyph } from '../../icons.tsx';
import { AvailableList } from './available-list.tsx';
import { scrubTicks, timeFraction } from './stage-layout.ts';
import { eventSentence, type BenchEntry } from './team-model.ts';
import type { Replay } from './use-replay.ts';

type Team = ReadResults['task']['team'];

const FEED = 6;

/** Live or Replay: the one way between the recorded present and an earlier moment. */
function ModeSwitch({ replay }: { replay: Replay }): React.JSX.Element {
  const live = replay.position === undefined;
  return <Segmented label="Team view mode" onChange={(mode) => {
    if (mode === 'live') replay.stop();
    else if (live) replay.start(0);
  }} options={[{ id: 'live', label: 'Live', className: 'mode-live' },
    { id: 'replay', label: 'Replay', unavailable: replay.last < 0 ? 'Nothing recorded yet' : undefined }]} small
  value={live ? 'live' : 'replay'} />;
}

/**
 * The stage foot. Live, one row: the newest event the screen does not already show, Activity, which opens the foot in
 * place, and who the planner can call on, named by an abnormal allowance when there is one. In replay, the scrubber,
 * then what is live and needs the owner now, and that the stage is rebuilt from records.
 */
export function StageFoot({ team, replay, latest, availability, waiting, bench, liveNow, onAvailable }: {
  team: Team;
  replay: Replay;
  latest?: TeamEvent | undefined;
  /** The foot's link to who is available, or none while the task stops. */
  availability?: string | undefined;
  waiting: Team['waiting'];
  bench: readonly BenchEntry[];
  /** What needs the owner now, kept in view while replaying. */
  liveNow?: string | undefined;
  onAvailable(): void;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(FEED);
  if (replay.position !== undefined) {
    return <div className="stage-foot replaying"><Scrubber liveNow={liveNow} replay={replay} team={team} /></div>;
  }
  const feed = [...team.timeline].reverse();
  // The newest event in words, its full sentence also the hint where the row cuts it short.
  const sentence = latest && !open ? eventSentence(latest, team, true) : undefined;
  return <div className="stage-foot">
    <div className="foot-row">
      <ModeSwitch replay={replay} />
      <p aria-live="polite" className="foot-latest" title={sentence}>{sentence && latest && <>
        <time>{clockTime(latest.at)}</time>{' '}{sentence}</>}</p>
      <span className="foot-links">
        <button aria-expanded={open} className="link-button" onClick={() => setOpen((value) => !value)} type="button">
          Activity{open ? <Glyph name="chevron-up" small /> : ' ›'}</button>
        {availability && <><span aria-hidden="true" className="foot-separator">·</span>
          <button className="link-button" onClick={onAvailable} type="button">{availability} ›</button></>}
      </span>
    </div>
    {open && <div className="foot-open">
      <section><h3>Up next</h3>
        {waiting.length > 0 ? <ul>{waiting.map(({ assignmentId, objective }) =>
          <li key={assignmentId}>{objective}</li>)}</ul> : <p className="foot-quiet">Nothing is queued.</p>}</section>
      <section><h3>Activity</h3>
        <ol>{feed.slice(0, shown).map((event, index) => <li className={`feed-${event.kind}`}
          key={`${event.at}:${index}`}><time>{clockTime(event.at)}</time><span>{eventSentence(event, team)}</span>
        </li>)}</ol>
        {feed.length > shown && <button className="link-button" onClick={() => setShown(shown + FEED * 2)}
          type="button">Show earlier</button>}
        <button className="link-button" onClick={() => replay.start(0)} type="button">Replay from the start</button>
      </section>
      <section><h3>Also available</h3>
        {bench.length > 0 ? <AvailableList compact entries={bench} />
          : <p className="foot-quiet">No one else is offered.</p>}</section>
    </div>}
  </div>;
}

/** The replay scrubber: play, step, the track with a tick per event, and where the event shown sits among them. */
function Scrubber({ team, replay, liveNow }: { team: Team; replay: Replay; liveNow?: string | undefined }):
  React.JSX.Element {
  const play = useRef<HTMLButtonElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(400);
  const position = replay.position ?? 0;
  const ended = position >= replay.last;
  useEffect(() => { play.current?.focus(); }, [replay.opened]);
  useLayoutEffect(() => {
    const element = track.current;
    if (!element) return undefined;
    const measure = () => setWidth(element.clientWidth || 400);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const ticks = scrubTicks(team.timeline, width);
  const played = `${timeFraction(team.timeline, position) * 100}%`;
  const first = team.timeline[0];
  const end = team.timeline.at(-1);
  return <>
    <div className="foot-row scrubber" onKeyDown={(event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      if ((event.target as HTMLElement).tagName === 'INPUT') return;
      event.preventDefault();
      replay.step(event.key === 'ArrowLeft' ? -1 : 1);
    }}>
      <ModeSwitch replay={replay} />
      <button aria-label={replay.playing ? 'Pause' : ended ? 'Play again' : 'Play'} className="scrub-button"
        onClick={replay.toggle} ref={play} type="button">
        <Glyph name={replay.playing ? 'pause' : ended ? 'restart' : 'play'} /></button>
      <button aria-label="Previous event" className="scrub-button ghost" disabled={position <= 0}
        onClick={() => replay.step(-1)} type="button"><Glyph name="step-back" /></button>
      <button aria-label="Next event" className="scrub-button ghost" disabled={ended}
        onClick={() => replay.step(1)} type="button"><Glyph name="step-forward" /></button>
      {first && <time>{clockTime(first.at)}</time>}
      <div className="track" ref={track} style={{ '--played': played } as React.CSSProperties}>
        {ticks.map(({ x, kind, count }) => <span className={`tick tick-${kind}`} key={x} style={{ left: `${x}px` }}>
          {count > 1 && <span className="tick-count">{count}</span>}</span>)}
        <span aria-hidden="true" className="playhead" />
        <input aria-label="Replay position" max={replay.last} min={0} onChange={(event) =>
          replay.seek(Number(event.target.value))} type="range" value={position} />
      </div>
      {end && <time>{clockTime(end.at)}</time>}
      <span aria-live="polite" className="scrub-count">{position + 1} of {plural(replay.last + 1, 'event')}</span>
    </div>
    <div className="foot-row">
      <span className="live-now">{liveNow && <><span className="live-label">Live now</span>
        <span aria-hidden="true" className="state-dot" />{liveNow}</>}</span>
      <span className="records">{team.timelineTruncated && 'Showing the newest events only · '}
        <Hint text={'Rebuilt from the recorded events of this task: seats and files show what was recorded, not the '
          + 'screen at that moment. Left and right arrows step one event.'}>Rebuilt from records</Hint>
        <Glyph name="info" small /></span>
    </div>
  </>;
}
