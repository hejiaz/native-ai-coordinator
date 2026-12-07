import React from 'react';

import type { ViewProps } from '../controller.ts';
import { allowanceSummary } from '../allowance.ts';
import { Fold } from '../components/fold.tsx';
import { clockTime } from '../format.ts';
import { Glyph } from '../icons.tsx';
import type { Away } from './http-transport.ts';
import type { Link } from './link.ts';
import { phoneGroups, type PhoneRow } from './remote-tasks.ts';

/**
 * The phone's home: the allowance on one line only when it is not healthy, then every task grouped by what it needs,
 * each that waits on its owner saying what, the finished ones folded. Away, it says why first and keeps what the phone
 * last saw, dimmed; still loading, skeleton rows.
 */
export function PhoneHome({ state, link, seenAt, onOpen, onAllowance, onRetry }: ViewProps & {
  link: Link;
  /** When the desktop last answered, which dates what a phone away still shows. */
  seenAt?: string | undefined;
  onOpen(taskId: string): void;
  onAllowance(): void;
  onRetry(): void;
}): React.JSX.Element {
  const away = link !== 'live';
  const groups = phoneGroups(state.bootstrap, state.approvals?.items ?? []);
  const allowance = away ? undefined : allowanceSummary(state.subscriptionResources, new Date().toISOString());
  const row = (task: PhoneRow) => <li key={task.taskId}><button className="remote-task-row" disabled={away}
    onClick={() => onOpen(task.taskId)} type="button">
    <span className="row-title">{task.goal}{task.workspaceName && <small> · {task.workspaceName}</small>}</span>
    {task.needs && <span className="row-needs">{task.needs}</span>}
    {task.word && <span className="row-word">{task.word}</span>}
  </button></li>;
  const shown = state.bootstrap !== undefined;
  const count = groups.needs.length + groups.working.length + groups.finished.length;
  return <div className="remote-home">
    {away && <Offline link={link} onRetry={onRetry} seenAt={shown ? seenAt : undefined} />}
    {allowance && <button className="remote-allowance" onClick={onAllowance} type="button">
      <span>{allowance}</span><Glyph name="chevron-right" small /></button>}
    {!shown && !away && <ul aria-label="Loading tasks" className="remote-skeleton">
      {[0, 1, 2].map((index) => <li key={index} />)}</ul>}
    {shown && <div className={away ? 'remote-list stale' : 'remote-list'}>
      {groups.needs.length > 0 && <><p className="remote-group">Needs you</p>
        <ul className="remote-rows">{groups.needs.map(row)}</ul></>}
      {groups.working.length > 0 && <><p className="remote-group">Working</p>
        <ul className="remote-rows">{groups.working.map(row)}</ul></>}
      {groups.finished.length > 0 && <Fold className="fold remote-finished" count={groups.finished.length}
        label="Finished"><ul className="remote-rows">{groups.finished.map(row)}</ul></Fold>}
      {count === 0 && <p className="remote-empty">{state.bootstrap?.workspaceId
        ? 'No tasks yet. Start one here or on your desktop.' : 'Choose a folder on your desktop first.'}</p>}
    </div>}
  </div>;
}

/** What the phone says while it is away, in the notice, its mark and the composer it disables. */
export const AWAY: Record<Away, { title: string; why?: string }> = {
  unreachable: {
    title: 'Can\'t reach your desktop',
    why: 'It may be asleep, off your tailnet, or the app may be closed. Tasks keep running there and nothing is lost.',
  },
  // A phone that never paired is refused at an address alike, so the refusal tells it nothing more.
  refused: { title: 'Your desktop doesn\'t accept this phone at this address' },
};

/**
 * The phone away from its desktop: why, and Try again; with the time of what the phone still shows when it has seen
 * anything.
 */
export function Offline({ link, onRetry, seenAt }: { link: Away; onRetry(): void; seenAt?: string | undefined }):
  React.JSX.Element {
  const why = [AWAY[link].why, seenAt && `Below is what the phone saw at ${clockTime(seenAt)}.`].filter(Boolean)
    .join(' ');
  return <section className="remote-offline">
    <h2>{AWAY[link].title}</h2>
    {why && <p>{why}</p>}
    <button onClick={onRetry} type="button"><Glyph name="refresh" small />Try again</button>
  </section>;
}
