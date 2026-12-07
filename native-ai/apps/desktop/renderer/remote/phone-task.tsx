import React from 'react';
import type { ApprovalChoice } from '@native-ai/shared/browser';

import type { ApprovalSummary, ReadResults } from '../../shared/contracts.ts';
import type { ViewProps } from '../controller.ts';
import { Composer } from '../components/composer.tsx';
import { Fold } from '../components/fold.tsx';
import { SeatRow } from '../components/seat-card.tsx';
import { StateLine } from '../components/state-line.tsx';
import { Thread } from '../components/thread.tsx';
import { draftKey } from '../drafts.ts';
import { activityWord, clockTime } from '../format.ts';
import { stateLine } from '../state-line-model.ts';
import { canSendInstruction, composerMode, threadContext } from '../views/task/conversation-model.ts';
import { CHOOSING, eventSentence, liveStage, plannerWord, stageSplit } from '../views/task/team-model.ts';
import type { Away } from './http-transport.ts';
import { AWAY, Offline } from './phone-home.tsx';
import { PullToRefresh } from './pull-to-refresh.tsx';

type Task = ReadResults['task'];

/** A sheet the task screen opens: a seat's. */
export type TaskSheet = { kind: 'seat'; sessionId: string };

/** How many seats keep a row before those that step back fold into one line. */
const ROSTER_SEATS = 4;

/** How many recorded events Recent activity tells before the rest wait behind More. */
const RECENT = 5;

/**
 * The open task on the phone: its goal once, its state line, the roster with what each seat asks of its owner on its
 * row, the thread, and Recent activity folded; the composer pinned below what scrolls. A seat opens its sheet. Away
 * from the desktop it says why first, keeps what it last saw dimmed, and offers nothing until Try again.
 */
export function PhoneTask({ app, state, away, seenAt, onRetry, onSheet }: ViewProps & {
  away?: Away | undefined;
  /** When the desktop last answered, which dates what a phone away still shows. */
  seenAt?: string | undefined;
  onRetry(): void;
  onSheet(sheet: TaskSheet): void;
}): React.JSX.Element {
  const task = state.task;
  if (!task) return <div className="remote-task"><div className="remote-scroll"><ul aria-label="Opening the task"
    className="remote-skeleton"><li /><li /></ul></div></div>;
  const summary = state.bootstrap?.tasks.find(({ taskId }) => taskId === task.taskId);
  const approvals = (state.approvals?.items ?? []).filter(({ taskId, decision }) => taskId === task.taskId
    && decision === 'pending');
  const mode = composerMode(task, summary, false);
  return <div className={away ? 'remote-task stale' : 'remote-task'}>
    <PullToRefresh onRefresh={onRetry}>
      {away && <Offline link={away} onRetry={onRetry} seenAt={seenAt} />}
      <h1 className="remote-title">{task.goal}</h1>
      <StateLine line={stateLine(task, approvals)} links={false} />
      <TeamRoster approvals={approvals} busy={state.busy || !!away} onDecide={(approvalId, choice) =>
        void app.decideApproval(approvalId, choice).catch(() => {})}
      onOpenSeat={(sessionId) => onSheet({ kind: 'seat', sessionId })} summary={summary} task={task} />
      {/* Checking a session again is a desktop command, so the phone names an uncertain delivery only. */}
      <Thread {...threadContext(task, summary)} items={task.conversation} />
      <RecentActivity team={task.team} />
    </PullToRefresh>
    <div className="remote-dock">
      <Composer {...away ? { ...mode, disabled: AWAY[away].title } : mode}
        canSend={(text) => canSendInstruction(state, text)} draftKey={draftKey(task.workspaceId, task.taskId)}
        iconSend key={task.taskId} onSend={(text) => app.addInstruction(text)} />

    </div>
  </div>;
}

/**
 * Who is on the task right now, on a tinted card: the planner, with the step it asks to send joined to its row, then
 * each seat as the desktop's compact row, then the queued work as Up next. A row opens its seat's sheet.
 */
export function TeamRoster({ task, summary, approvals = [], busy = false, onDecide, onOpenSeat }: {
  task: Task;
  /** The task list's entry for the task, whose attention gives the planner its word. */
  summary?: { attention: ReadonlyArray<{ kind: string }> } | undefined;
  /** The task's pending approvals, which put the planner's request to send a step on its row. */
  approvals?: readonly ApprovalSummary[];
  busy?: boolean;
  onDecide?(approvalId: string, choice: ApprovalChoice): void;
  onOpenSeat?(sessionId: string): void;
}): React.JSX.Element | null {
  const view = liveStage(task.team);
  // The seats that step back fold into one line, as the stage puts them; the phone keeps four at work.
  const { cards: seats, chips, closed } = stageSplit(view.seats, ROSTER_SEATS);
  if (!view.planner && seats.length === 0) {
    return <ul aria-label="Team" className="team-roster"><li className="roster-next">{CHOOSING}</li></ul>;
  }
  const word = plannerWord(task, view, new Set(summary?.attention.map(({ kind }) => kind)), true, approvals);
  const [dispatch] = approvals;
  const sessions = new Map(task.sessions.map((session) => [session.sessionId, session]));
  const actions = (sessionId: string) => ({ busy, session: sessions.get(sessionId) });
  const [next, ...more] = view.waiting;
  // Only the planner's row holds a decision: the step it asks to send, with the phone's full Deny button.
  return <ul aria-label="Team" className="team-roster">
    {view.planner && <SeatRow actions={{ ...actions(view.planner.sessionId),
      ...onDecide ? { onDecide } : {}, phone: true }} approval={dispatch}
      busy={busy} key={view.planner.sessionId} seat={view.planner} word={word} />}
    {seats.map((seat) => <SeatRow actions={actions(seat.sessionId)} busy={busy} key={seat.sessionId}
      seat={seat} {...onOpenSeat ? { onOpen: () => onOpenSeat(seat.sessionId) } : {}} />)}
    {(chips.length > 0 || closed.length > 0) && <li className="roster-also"><span className="also-label">Also on the
      team</span> {[...chips.map((seat) => `${seat.displayName} ${activityWord(seat.activity)}`),
      ...closed.length > 0 ? [`${closed.length} closed`] : []].join(' · ')}</li>}
    {next && <li className="roster-next">Up next · {next.objective}{more.length > 0 && ` +${more.length}`}</li>}
  </ul>;
}

/** The newest recorded events in words, folded; older ones wait behind More. */
function RecentActivity({ team }: { team: Task['team'] }): React.JSX.Element | null {
  const events = team.timeline.map((event, index) => ({ event, key: index })).reverse();
  if (events.length === 0) return null;
  const list = (shown: typeof events) => <ol className="activity-list">{shown.map(({ event, key }) => <li key={key}>
    <time>{clockTime(event.at)}</time> {eventSentence(event, team)}</li>)}</ol>;
  return <Fold className="fold remote-activity" label="Recent activity">
    {list(events.slice(0, RECENT))}
    {events.length > RECENT && <Fold count={events.length - RECENT} label="More">{list(events.slice(RECENT))}</Fold>}
  </Fold>;
}
