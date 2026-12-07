import React, { useLayoutEffect, useState } from 'react';
import { FINISHED_GOAL_STATES, type ApprovalChoice } from '@native-ai/shared/browser';

import type { ApprovalSummary, ReadResults } from '../../../shared/contracts.ts';
import type { DesktopAppState, ViewProps } from '../../controller.ts';
import { ApprovalCard } from '../../components/approval-card.tsx';
import { Fold } from '../../components/fold.tsx';
import { Monogram } from '../../components/monogram.tsx';
import { PlannerUnit, SeatCard, SeatChip, SeatRow, type SeatActions } from '../../components/seat-card.tsx';
import { clockTime, READINESS_WORDS, wordFor } from '../../format.ts';
import { Glyph } from '../../icons.tsx';
import { stateLine } from '../../state-line-model.ts';
import { threadWindow } from '../../thread-model.ts';
import { accountNames } from '../../target-display.ts';
import { Status } from '../../view-primitives.tsx';
import type { StageForm } from './stage-layout.ts';
import { StageFoot } from './stage-foot.tsx';
import { entryOf, entrySubject, groupStage, taskFolder } from './file-groups.ts';
import { StageLines, useStageGeometry } from './stage-lines.tsx';
import {
  benchEntries, CHOOSING, latestUnseen, plannerWord, promotedAllowance, stageFit, type StageFile, type StageMeasure,
  type StageSeat, type StageView, writingNow,
} from './team-model.ts';
import type { Replay } from './use-replay.ts';

type Task = NonNullable<DesktopAppState['task']>;

/** What a side panel shows: one seat, the planner, one file, or who is available. */
export type StageSubject = { kind: 'seat'; sessionId: string } | { kind: 'planner' }
  | { kind: 'file'; artifactId?: string; folder?: string } | { kind: 'available' } | { kind: 'commands' };

/**
 * The task as a team. Plain, it is a list: the planner over one row per step, saying its product, state and
 * instruction, and the files the steps made. Details draws the map instead: the files they made and read and the lines
 * between them, in cards while every card seat gets room, else in rows, with the Plan chip and the foot (Live and
 * Replay, the newest event, Activity, who is available). Live is the recorded present; replay rebuilds the same stage
 * from the event records. A seat, the planner or a file opens its panel; nothing here edits the team.
 */
export function TeamStage({ app, state, task, view, replay, selected, onOpen, onPlan, detailed, onDetails }:
ViewProps & {
  task: Task;
  /** The stage as the screen shows it: live, or rebuilt at the replayed moment. */
  view: StageView;
  replay: Replay;
  selected?: StageSubject | undefined;
  onOpen(subject: StageSubject): void;
  onPlan(): void;
  /** Whether the map and its controls are shown, not the plain list. */
  detailed: boolean;
  onDetails(): void;
}): React.JSX.Element {
  const { team } = task;
  const live = !view.past;
  const [stage, setStage] = useState<HTMLElement | null>(null);
  const [board, setBoard] = useState<HTMLElement | null>(null);
  const [focus, setFocus] = useState<{ seat?: string; file?: string }>({});
  const approvals = live ? (state.approvals?.items ?? []).filter(({ taskId, decision }) =>
    taskId === task.taskId && decision === 'pending') : [];
  const [dispatch] = approvals;
  const fit = useStageFit(stage, view.seats);
  const { split } = fit;
  const form = detailed ? fit.form : 'rows';
  const cards = split.cards;
  const now = new Date().toISOString();
  const bench = benchEntries(team, state.subscriptionResources?.items ?? [], now, accountNames(state.connections));
  const stopped = task.status === 'stopped';
  const attention = new Set(task.progress.attention.map(({ kind }) => kind));
  const sessions = new Map(task.sessions.map((session) => [session.sessionId, session]));
  const actions = (seat: StageSeat): SeatActions => ({
    busy: state.busy, session: sessions.get(seat.sessionId),
    onCheck: (sessionId) => void app.openSession(sessionId).catch(() => {}),
    onOpenProduct: (sessionId) => void app.openNativeUrl(sessionId).catch(() => {}),
  });
  const decide = (approvalId: string, choice: ApprovalChoice) =>
    void app.decideApproval(approvalId, choice).catch(() => {});
  const subjectSeat = selected?.kind === 'seat' ? selected.sessionId : undefined;
  const panelOpen = selected?.kind === 'seat' || selected?.kind === 'planner';
  const grouping = taskFolder(state, task.taskId);
  // A file open from its folder focuses the folder's chip: the shelf has no chip of its own for it.
  const chosenFile = selected?.kind === 'file' ? selected.folder ? `folder:${selected.folder}`
    : entryOf(view.files, grouping).get(selected.artifactId!)?.artifactId ?? selected.artifactId : undefined;
  const lineFocus = focus.seat || focus.file ? focus : { seat: subjectSeat, file: chosenFile };
  const onStage = new Set(cards.map(({ sessionId }) => sessionId));
  // The shelf lists a step's project as one folder, as every list on the page does.
  const shown = groupStage(view, grouping);
  const edges = shown.edges.filter(({ seat }) => onStage.has(seat));
  const shelf = form === 'cards' ? shown.files.filter(({ artifactId }) => edges.some(({ file }) => file === artifactId))
    : shown.files.filter(({ producer }) => producer !== null && onStage.has(producer));
  const geometry = useStageGeometry(form === 'cards' ? board : null, edges, lineFocus,
    `${cards.map(({ sessionId, activity }) => `${sessionId}:${activity}`)}|${shelf.map(({ artifactId }) =>
      artifactId)}|${dispatch?.approvalId ?? ''}`);
  const word = view.planner && plannerWord(task, view, attention, live, approvals);
  // A task with no more work coming offers no plan to change.
  const over = FINISHED_GOAL_STATES.has(task.status);
  const planner = view.planner ? <PlannerUnit dimmed={panelOpen && selected?.kind !== 'planner'}
    onOpen={() => onOpen({ kind: 'planner' })} past={!live} seat={view.planner}
    plan={!over && detailed} selected={selected?.kind === 'planner'} word={word} {...live && !over ? { onPlan } : {}} />
    : <div className="planner-unit skeleton">{CHOOSING}</div>;
  const chair = !stopped && !dispatch && view.waiting.length > 0
    ? <UpNext waiting={view.waiting} /> : null;
  const band = dispatch ? <DispatchBand approval={dispatch} busy={state.busy} onDecide={decide} /> : null;
  const also = (split.chips.length > 0 || split.closed.length > 0) && <div className="also-team">
    <span className="also-label">Also on the team</span>
    {split.chips.map((seat) => <SeatChip key={seat.sessionId} onOpen={() =>
      onOpen({ kind: 'seat', sessionId: seat.sessionId })} seat={seat} />)}
    {split.closed.length > 0 && <Fold label={`${split.closed.length} closed`}><span className="also-closed">
      {split.closed.map((seat) => <SeatChip key={seat.sessionId} onOpen={() =>
        onOpen({ kind: 'seat', sessionId: seat.sessionId })} seat={seat} />)}</span></Fold>}
  </div>;
  const needsNow = stateLine(task, state.approvals?.items ?? [])
    .clauses.find(({ tone }) => tone === 'attention');
  return <section aria-label="Team" className={`team-stage${live ? '' : ' past'}`} data-form={form} ref={setStage}
    style={{ '--cards': Math.max(cards.length, 1) } as React.CSSProperties}>
    {!live && view.event && <span className="as-of">As of {clockTime(view.event.at)}</span>}
    {form === 'cards' ? <div className="stage-cards" ref={setBoard}>
      <div className="planner-row">{planner}{chair}</div>
      {band}
      <div aria-hidden="true" className="stage-bracket" />
      <StageLines geometry={geometry} />
      <ol aria-label="Seats" className="stage-seats">{cards.map((seat) => <SeatCard actions={actions(seat)}
        busy={state.busy} dimmed={panelOpen && seat.sessionId !== subjectSeat} key={seat.sessionId}
        onHover={(entered) => setFocus(entered ? { seat: seat.sessionId } : {})}
        onOpen={() => onOpen({ kind: 'seat', sessionId: seat.sessionId })} past={!live} seat={seat}
        selected={seat.sessionId === subjectSeat} />)}</ol>
      <div className={`stage-shelf${geometry ? '' : ' unplaced'}${geometry?.rows === 2 ? ' two-rows' : ''}`}>
        {shelf.map((file) => <FileChip file={file} focused={file.artifactId === (focus.file ?? chosenFile)}
          dimmed={Boolean((focus.file ?? chosenFile) && file.artifactId !== (focus.file ?? chosenFile))}
          hint={focus.file === file.artifactId && chosenFile !== file.artifactId}
          key={file.artifactId} onHover={(entered) => setFocus(entered ? { file: file.artifactId } : {})}
          onOpen={() => onOpen(entrySubject(file))}
          place={geometry?.chips[file.artifactId]} view={shown} />)}
      </div>
      {also}
    </div> : <div className="stage-rows">
      <div className="planner-row">{planner}{chair}</div>
      {band}
      <ol aria-label="Seats" className="stage-seat-rows">{cards.map((seat) => <SeatRow actions={actions(seat)}
        busy={state.busy} key={seat.sessionId} onOpen={() => onOpen({ kind: 'seat', sessionId: seat.sessionId })}
        past={!live} seat={seat} selected={seat.sessionId === subjectSeat} />)}</ol>
      {shelf.length > 0 && <div className="chip-row">{shelf.map((file) => <FileChip file={file}
        focused={file.artifactId === chosenFile} key={file.artifactId}
        maker={view.seats.find(({ sessionId }) => sessionId === file.producer)}
        onOpen={() => onOpen(entrySubject(file))} view={shown} />)}</div>}
      {also}
    </div>}
    {detailed && <StageFoot availability={stopped ? undefined
      : promotedAllowance(team, state.subscriptionResources?.items ?? [], now) ?? 'Who\'s available'} bench={bench}
    latest={latestUnseen(team, view, threadFiles(task.conversation))} liveNow={needsNow?.text}
    onAvailable={() => onOpen({ kind: 'available' })} replay={replay} team={team} waiting={team.waiting} />}
    <div className="stage-details-row"><button aria-expanded={detailed} className="link-button stage-details"
      onClick={onDetails} type="button">{detailed ? 'Hide details' : 'Details'}</button></div>
  </section>;
}

/** The files the answers the thread shows carry. */
function threadFiles(conversation: Task['conversation']): Set<string> {
  return new Set(threadWindow(conversation).shown.flatMap((item) =>
    [...'artifactIds' in item ? item.artifactIds : [], ...item.kind === 'completion' ? item.files : []]));
}

/**
 * The stage's form by fit, measured on the stage itself and decided from the cards the split keeps; the form drawn
 * last holds within the dead band.
 */
function useStageFit(stage: HTMLElement | null, seats: readonly StageSeat[]): ReturnType<typeof stageFit> {
  const [measure, setMeasure] = useState<StageMeasure>();
  const [drawn, setDrawn] = useState<StageForm>();
  useLayoutEffect(() => {
    if (!stage) return undefined;
    const read = () => {
      // Nothing laid out yet: keep drawing the cards.
      if (!(stage.clientWidth > 0)) return;
      const style = getComputedStyle(stage);
      const next = {
        canvas: stage.closest('[data-canvas]')?.clientWidth ?? stage.clientWidth,
        inner: stage.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        gap: parseFloat(style.getPropertyValue('--gap')) || 16,
      };
      setMeasure((previous) => previous && previous.canvas === next.canvas && previous.inner === next.inner
        && previous.gap === next.gap ? previous : next);
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [stage]);
  const fit = stageFit(seats, measure, drawn);
  useLayoutEffect(() => { if (fit.form !== drawn) setDrawn(fit.form); }, [fit.form, drawn]);
  return fit;
}

/** The empty chair: queued work as a waiting place in the team, the first step by its objective, the rest a count. */
function UpNext({ waiting }: { waiting: ReadResults['task']['team']['waiting'] }): React.JSX.Element {
  const [first] = waiting;
  return <div className="up-next" title={first!.objective}>
    <span className="up-next-text"><span className="up-next-label">Up next</span>{' '}{first!.objective}
      {waiting.length > 1 && <span className="up-next-more"> +{waiting.length - 1}</span>}</span>
  </div>;
}

/**
 * The planner asking before it sends a step: Up next, expanded in place into a band that names the step (the approval's
 * summary) on its top row, and the decision as sending it to the product, with its model and effort. The step is not
 * queued yet, so no waiting item stands for it.
 */
function DispatchBand({ approval, busy, onDecide }: {
  approval: ApprovalSummary;
  busy: boolean;
  onDecide(approvalId: string, choice: ApprovalChoice): void;
}): React.JSX.Element {
  const target = approval.target;
  const product = target?.displayName ?? 'the planner\'s choice';
  const send = approval.display?.operation === 'dispatch:continue_session' ? `Send this to ${product}`
    : approval.display?.operation === 'dispatch:cancel' ? `Stop ${product}'s turn` : `Send this step to ${product}`;
  return <div className="dispatch-band needs">
    <div className="dispatch-top"><span className="up-next-label">Up next</span>
      {target && <><Monogram product={target.displayName} providerId={target.providerId} small />
        <span className="dispatch-name">{target.displayName}</span></>}
      <span className="dispatch-step" title={approval.summary}>{approval.summary}</span>
      <Status text="Needs your approval" tone="attention" />
    </div>
    <ApprovalCard approval={{ ...approval, summary: send }} busy={busy} onDecide={onDecide} variant="inline" />
  </div>;
}

/**
 * A file on the stage by name, saying only what is unusual: from you, being written, incomplete, or unavailable. In
 * the rows its maker's monogram stands in for the line. Focus shows who made it, who read it and who works from an
 * older version.
 */
function FileChip({ file, view, place, maker, focused, hint: hinted = false, dimmed = false, onOpen, onHover }: {
  file: StageFile;
  view: StageView;
  place?: { left: number; row: 0 | 1 } | undefined;
  maker?: StageSeat | undefined;
  focused: boolean;
  /** Hovered or focused, and not already open in its panel, which says the same. */
  hint?: boolean;
  dimmed?: boolean;
  onOpen(): void;
  onHover?(entered: boolean): void;
}): React.JSX.Element {
  // A file whose maker stopped moving reads incomplete, never as still being written.
  const moving = writingNow(file, view);
  const word = file.count !== undefined ? `${file.count} files` : file.userSupplied ? 'from you'
    : file.readiness === 'ready' ? undefined
    : file.readiness === 'writing' ? moving ? 'writing…' : 'incomplete'
      : wordFor(READINESS_WORDS, file.readiness)?.toLowerCase();
  const seat = (sessionId: string) => view.seats.find((item) => item.sessionId === sessionId);
  const made = view.edges.find(({ file: id, kind }) => id === file.artifactId && kind === 'made');
  const reads = view.edges.filter(({ file: id, kind }) => id === file.artifactId && kind === 'read');
  const hint = hinted && <span className="file-hint" role="tooltip">
    <strong>{file.name}</strong>
    {made && seat(made.seat) && <span className="hint-row"><Monogram product={seat(made.seat)!.displayName}
      providerId={seat(made.seat)!.providerId} small />Made by {seat(made.seat)!.displayName}
      {file.at ? ` at ${clockTime(file.at)}` : ''}</span>}
    {reads.flatMap(({ id, seat: reader, stale }) => {
      const who = seat(reader);
      return who ? [<span className={stale ? 'hint-row stale' : 'hint-row'} key={id}>
        <Monogram product={who.displayName} providerId={who.providerId} small />
        {stale ? `${who.displayName} is still working from an older version` : `Read by ${who.displayName}`}
      </span>] : [];
    })}
  </span>;
  return <button className={`file-chip${focused ? ' focused' : ''}${dimmed ? ' dimmed' : ''}${
    moving ? ' writing' : ''}`} data-file={file.artifactId} onBlur={() => onHover?.(false)}
  onClick={onOpen} onFocus={() => onHover?.(true)} onMouseEnter={() => onHover?.(true)}
  onMouseLeave={() => onHover?.(false)} style={place ? { left: `${place.left}px`,
    top: place.row ? 'calc(var(--chip-height) + 8px)' : 0 } : undefined} title={file.path} type="button">
    <Glyph name={file.count === undefined ? 'file' : 'folder'} />{file.name}
    {maker && <Monogram product={maker.displayName} providerId={maker.providerId} small />}
    {word && <span className="file-word">{word}</span>}
    {hint}
  </button>;
}
