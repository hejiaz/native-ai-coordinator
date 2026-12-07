import React from 'react';
import type { ApprovalChoice } from '@native-ai/shared/browser';

import type { ApprovalSummary, ReadResults, TeamActivity } from '../../shared/contracts.ts';
import { ACTIVITY_TONES, activityWord, toneOf, workingFor } from '../format.ts';
import { Glyph } from '../icons.tsx';
import { Status, type StatusMark } from '../view-primitives.tsx';
import type { PlannerWord, StageSeat } from '../views/task/team-model.ts';
import { ApprovalCard } from './approval-card.tsx';
import { Monogram } from './monogram.tsx';
import { useMinuteClock } from './use-minute-clock.ts';

type Session = ReadResults['task']['sessions'][number];

const MARKS: Readonly<Partial<Record<TeamActivity, StatusMark>>> = {
  done: 'check', failed: 'cross', uncertain: 'question', stopping: 'ring', stopped: 'square',
};

/**
 * A seat's state, as main's seat activity names it, and how long its turn has run where main records when it began.
 * In replay it says nothing: main keeps no history of what a seat was doing, and the replayed event says what happened.
 */
export function SeatState({ activity, past = false, startedAt }: {
  activity: TeamActivity;
  past?: boolean;
  /** When the turn a working seat takes began. */
  startedAt?: string | undefined;
}): React.JSX.Element | null {
  if (past) return null;
  if (startedAt && activity === 'working') return <TurnTime startedAt={startedAt} />;
  return <Status mark={MARKS[activity]} text={activityWord(activity)}
    tone={toneOf(ACTIVITY_TONES, activity)} />;
}

/** How long a working seat's turn has run, a minute at a time: Working · 41 min. */
function TurnTime({ startedAt }: { startedAt: string }): React.JSX.Element {
  return <Status text={workingFor(startedAt, useMinuteClock())} tone={toneOf(ACTIVITY_TONES, 'working')} />;
}

/** The older files a seat works from, each name kept whole. */
function staleNote(seat: StageSeat): React.ReactNode {
  return seat.staleInputs.length > 0 && <>Working from an older {seat.staleInputs.map((name, index) =>
    <React.Fragment key={name}>{index > 0 && ', '}<span className="file-name">{name}</span></React.Fragment>)}</>;
}

/** What a seat that holds no decision but asks something of the owner says, and how to answer it. */
export interface SeatActions {
  busy: boolean;
  /** The seat's session, for whether its product can be opened and asked again. */
  session?: Session | undefined;
  onDecide?(approvalId: string, choice: ApprovalChoice): void;
  /** On the phone, whose approval Deny is a full button. */
  phone?: boolean;
  onCheck?(sessionId: string): void;
  onOpenProduct?(sessionId: string): void;
}

/**
 * A seat is raised while it needs its owner, live: an outcome nobody knows, or on the phone's planner row the step it
 * asks to send. Replayed, it is drawn flat: what needs the owner now is the foot's to say.
 */
const needsYou = (seat: StageSeat, past: boolean, approval?: ApprovalSummary) => !past
  && (seat.activity === 'uncertain' || approval !== undefined);

const classes = (...names: Array<string | false | undefined>) => names.filter(Boolean).join(' ');

/** Whether the seat's product can be opened from here. */
const opens = (actions: SeatActions) => Boolean(actions.session?.nativeUrl && actions.onOpenProduct);

/** Open in its product; short beside another action, its full name kept in its label and hint. */
function OpenInProduct({ seat, actions, short = false }: { seat: StageSeat; actions: SeatActions; short?: boolean }):
  React.JSX.Element | null {
  if (!opens(actions)) return null;
  const label = `Open in ${seat.displayName}`;
  return <button aria-label={short ? label : undefined} disabled={actions.busy}
    onClick={() => actions.onOpenProduct!(seat.sessionId)} title={short ? label : undefined} type="button">
    <Glyph name="external" small />{short ? 'Open' : label}</button>;
}

/**
 * What a seat asks of its owner, under its card or row: on the phone's planner row, the step it asks to send; Check
 * again for an outcome nobody knows; or, for a failed step, only Open in its product, since the planner routes the work
 * again on its own.
 */
export function SeatAsk({ seat, approval, actions, band = false }: {
  seat: StageSeat; approval?: ApprovalSummary | undefined; actions: SeatActions; band?: boolean;
}): React.JSX.Element | null {
  if (approval) {
    const card = <ApprovalCard approval={approval} busy={actions.busy} onDecide={actions.onDecide ?? (() => {})}
      phone={actions.phone ?? false} variant="inline" />;
    return band ? <div className="row-band">{card}</div> : card;
  }
  if (seat.activity === 'uncertain') {
    const check = actions.session?.revalidateSupport === 'supported' && actions.onCheck;
    return <div className={band ? 'row-band info' : 'seat-ask'}>
      <p className="seat-note">This step may not have reached {seat.displayName}. Nothing is resent on its own.</p>
      <div className="seat-actions">
        {check && <button className="primary" data-outcome-primary="true" disabled={actions.busy}
          onClick={() => actions.onCheck!(seat.sessionId)} type="button">Check again</button>}
        <OpenInProduct actions={actions} seat={seat} short={Boolean(check)} />
      </div>
    </div>;
  }
  if (seat.activity === 'failed') {
    return <div className={band ? 'row-band info' : 'seat-ask'}>
      <div className="seat-actions"><OpenInProduct actions={actions} seat={seat} /></div>
    </div>;
  }
  return null;
}

/**
 * One seat on the stage: its product (with the account only where it tells two apart), its state, its objective, and
 * at most one more thing: the older file it works from, an unknown outcome or a failure. The card opens the seat's
 * panel.
 */
export function SeatCard({ seat, actions = { busy: false }, selected, dimmed = false, past = false, busy, onOpen,
  onHover }: {
  seat: StageSeat;
  actions?: SeatActions;
  selected: boolean;
  dimmed?: boolean;
  past?: boolean;
  busy: boolean;
  onOpen(): void;
  /** Focus moving onto (true) or off (false) the card, for its lines. */
  onHover?(entered: boolean): void;
}): React.JSX.Element {
  const stale = staleNote(seat);
  const needs = needsYou(seat, past);
  const settled = past || ['done', 'idle', 'stopped', 'stopping'].includes(seat.activity);
  return <li className={classes('seat-card', `activity-${seat.activity}`, needs && 'needs',
    seat.activity === 'uncertain' && 'unknown', (seat.activity === 'failed' || seat.activity === 'disconnected')
      && 'failed', settled && 'settled', selected && 'selected', dimmed && !needs && 'dimmed')}
  data-seat={seat.sessionId} onBlur={() => onHover?.(false)} onFocus={() => onHover?.(true)}
  onMouseEnter={() => onHover?.(true)} onMouseLeave={() => onHover?.(false)}>
    <button aria-expanded={selected} className="seat-open" onClick={onOpen} type="button">
      <span className="seat-head">
        <Monogram product={seat.displayName} providerId={seat.providerId} />
        <span className="seat-name">{seat.displayName}</span>
        {seat.accountAlias && <small className="seat-account">{seat.accountAlias}</small>}
        <Glyph name="chevron-right" small />
      </span>
      <SeatState activity={seat.activity} past={past} startedAt={seat.turnStartedAt} />
      {seat.objective && <span className="seat-objective" title={seat.objective}>{seat.objective}</span>}
      {stale && <span className="seat-note stale"><Glyph name="warn" small /><span>{stale}</span></span>}
    </button>
    {!past && <SeatAsk actions={{ ...actions, busy }} seat={seat} />}
  </li>;
}

/**
 * One seat on one line, as the compact stage and the phone's roster show it: the stale flag takes the objective's
 * place, the state sits in a fixed column, and what it asks of its owner is a band joined to the row.
 */
export function SeatRow({ seat, approval, word, actions, busy = false, selected = false, past = false, onOpen }: {
  seat: StageSeat;
  /** On the phone's planner row, the step the planner asks to send. */
  approval?: ApprovalSummary | undefined;
  /** The planner's word, when the row is the planner's. */
  word?: PlannerWord | undefined;
  actions?: SeatActions;
  busy?: boolean;
  selected?: boolean;
  past?: boolean;
  onOpen?(): void;
}): React.JSX.Element {
  const stale = staleNote(seat);
  const body = <>
    <Monogram product={seat.displayName} providerId={seat.providerId} small />
    <span className="seat-row-text"><strong>{seat.displayName}</strong>
      {seat.role === 'planner' ? <small>Planner</small>
        : stale ? <small className="seat-note stale"><Glyph name="warn" small />{stale}</small>
        : seat.objective && <small title={seat.objective}>{seat.objective}</small>}</span>
    {seat.role === 'planner' ? <PlannerState past={past} seat={seat} word={word} />
      : <SeatState activity={seat.activity} past={past} startedAt={seat.turnStartedAt} />}
  </>;
  return <li className={classes('seat-row', `activity-${seat.activity}`,
    seat.role === 'planner' && 'role-planner', (needsYou(seat, past, approval) || raises(word)) && 'needs',
    seat.activity === 'uncertain' && 'unknown', seat.activity === 'failed' && 'failed', selected && 'selected')}
  data-seat={seat.sessionId}>
    {onOpen ? <button aria-expanded={selected} className="row-open" onClick={onOpen} type="button">{body}
      <Glyph name="chevron-right" small /></button> : <div className="row-open">{body}</div>}
    {!past && (approval || actions) && <SeatAsk actions={{ ...actions, busy }} approval={approval} band
      seat={seat} />}
  </li>;
}

/** A seat that stepped back from the stage: its product and state on one chip that opens its panel. */
export function SeatChip({ seat, onOpen }: { seat: StageSeat; onOpen(): void }): React.JSX.Element {
  return <button className="seat-chip" data-seat-chip={seat.sessionId} onClick={onOpen} type="button">
    <Monogram product={seat.displayName} providerId={seat.providerId} small />
    <span className="seat-chip-name">{seat.displayName}</span>
    <SeatState activity={seat.activity} />
  </button>;
}

/**
 * The planner over the team, in one pill: its product and state, and Plan, which opens the Plan dialog. Its word says
 * nothing while it idles and its team works; a question it asks raises it; a chat that is not the chosen planner is
 * named, never replaced silently.
 */
export function PlannerUnit({
  seat, plan = false, word, past = false, selected = false, dimmed = false, onOpen, onPlan,
}: {
  seat: StageSeat;
  /** Whether it offers the task's plan to change: not once no more work is coming. */
  plan?: boolean;
  /** What the planner asks of its owner, in place of its activity. */
  word?: PlannerWord | undefined;
  past?: boolean;
  selected?: boolean;
  dimmed?: boolean;
  onOpen(): void;
  onPlan?(): void;
}): React.JSX.Element {
  const needs = raises(word);
  return <div className={classes('planner-unit', needs && 'needs', selected && 'selected',
    dimmed && !needs && 'dimmed')} data-planner="">
    <button aria-expanded={selected} className="planner-who" data-planner-who="" onClick={onOpen} type="button">
      <Monogram product={seat.displayName} providerId={seat.providerId} small />
      <span className="planner-name">{seat.displayName}</span><PlannerState past={past} seat={seat} word={word} />
    </button>
    {plan && <button aria-label="Change the plan" className="planner-plan" disabled={!onPlan}
      onClick={onPlan} type="button">Plan<Glyph name="chevron-down" small /></button>}
  </div>;
}

/** Whether the planner's word raises it: a question for its owner, or a chat that is not the chosen planner. */
const raises = (word: PlannerWord | undefined) => word === 'question' || word === 'pinned';

/** The planner's state: its word in place of its activity, or nothing while it idles as its team works. */
function PlannerState({ seat, word, past }: {
  seat: StageSeat; word: PlannerWord | undefined; past: boolean;
}): React.JSX.Element | null {
  return word === 'question' ? <Status text="Has a question for you" tone="attention" />
    : word === 'pinned' ? <Status mark="question" text="Not your chosen planner" tone="attention" />
    : word === 'waiting' ? <Status text="Waiting" />
    : word === 'silent' ? null : <SeatState activity={seat.activity} past={past} />;
}
