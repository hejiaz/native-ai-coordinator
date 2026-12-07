import React, { useState } from 'react';

import type { DesktopAppState, ViewProps } from '../../controller.ts';
import { sendDraft } from '../../controller/session-input-draft.ts';
import { ConfirmDialog } from '../../components/confirm-dialog.tsx';
import { Fold } from '../../components/fold.tsx';
import { Lifecycle } from '../../components/lifecycle.tsx';
import type { MenuItem } from '../../components/overflow-menu.tsx';
import { Panel } from '../../components/panel.tsx';
import { Monogram } from '../../components/monogram.tsx';
import { SeatAsk, SeatState } from '../../components/seat-card.tsx';
import { TechnicalDetails } from '../../components/technical-details.tsx';
import { useMinuteClock } from '../../components/use-minute-clock.ts';
import {
  cancelTurnConfirmation, detachConfirmation, replaceConfirmation, type Confirmation,
} from '../../confirmations.ts';
import { clockTime, duration, plural, shortHash } from '../../format.ts';
import { Glyph } from '../../icons.tsx';
import { parsedPolicy } from '../../policy-view-model.ts';
import {
  exactIdentityJson, messageMode, replacementArtifactIds, sessionActionAvailability,
} from '../../sessions-view-model.ts';
import { accountNames, effortLabel, identityRows, modelLabel, targetLabel } from '../../target-display.ts';
import { baseName, nearTurnLimit, type StageView } from './team-model.ts';
import type { StageSubject } from './team-stage.tsx';

type Task = NonNullable<DesktopAppState['task']>;

/** What every side panel of the task screen receives. */
export interface TaskPanelProps extends ViewProps {
  task: Task;
  /** The stage as the screen shows it; rebuilt from records in replay, where a panel's actions wait for Live. */
  view: StageView;
  docked: boolean;
  onClose(): void;
  onOpen(subject: StageSubject): void;
  onPlan?(): void;
  attention?: { text: string; onReview(): void } | undefined;
  opener?: React.RefObject<HTMLElement | null>;
}

type Team = Task['team'];

/** One seat at the moment shown: who holds it, and the files it had received and made by then. */
export interface SeatFacts {
  sessionId: string;
  identity: Team['members'][number]['identity'];
  member?: Team['members'][number] | undefined;
  session?: Task['sessions'][number] | undefined;
  seat?: StageView['seats'][number] | undefined;
  received: Team['handoffs'];
  made: Team['outputs'];
}

/** A seat as its panel and the phone's Seat sheet read it, by the stage's own hand-off lines at the moment shown. */
export function seatFacts(task: Task, view: StageView, sessionId: string): SeatFacts | undefined {
  const member = task.team.members.find((item) => item.sessionId === sessionId);
  const session = task.sessions.find((item) => item.sessionId === sessionId);
  const identity = member?.identity ?? session?.identity;
  if (!identity) return undefined;
  // A line is drawn from the seat that made a file and to the seat that read it, so its id names this seat's files.
  const drawn = new Set(view.edges.filter((edge) => edge.seat === sessionId).map(({ id }) => id));
  return {
    sessionId, identity, member, session, seat: view.seats.find((item) => item.sessionId === sessionId),
    received: task.team.handoffs.filter(({ toAssignmentId, artifactId }) =>
      drawn.has(`read:${toAssignmentId}:${artifactId}`)),
    made: task.team.outputs.filter(({ artifactId }) => drawn.has(`made:${artifactId}`)),
  };
}

/**
 * What a seat's panel and the phone's Seat sheet both say: its state since when, its whole objective, what can be
 * done about it here (`children`), the older file it works from, its model, account and step, the files it received
 * and produced, its earlier steps, and a message box. A file opens its panel where there is one (`onOpenFile`);
 * the phone names it. In replay it shows the moment replayed: no state or open steps, which main keeps no history of,
 * and nothing live.
 */
export function SeatDetails({ app, state, task, facts, live, busy, onOpenFile, children }: ViewProps & {
  task: Task;
  facts: SeatFacts;
  live: boolean;
  busy: boolean;
  onOpenFile?(artifactId: string): void;
  children?: React.ReactNode;
}): React.JSX.Element {
  const [message, setMessage] = useState('');
  const { sessionId, identity, member, session, seat, received, made } = facts;
  const name = identity.displayName;
  const mode = session && messageMode(session);
  const account = [identity.accountAlias, accountNames(state.connections).get(identity.accountBindingId)]
    .filter(Boolean).join(' · ');
  const current = member?.current;
  const stale = live ? received.filter(({ state: pin }) => pin === 'stale') : [];
  // Its open steps are main's to count now; replay keeps only those it had finished by then.
  const steps = seat?.objective && [
    live && (seat.active > 0 ? `${plural(seat.active, 'step')} open` : 'no step open'),
    seat.completed > 0 && `${seat.completed} finished`,
  ].filter(Boolean).join(', ');
  const send = (how: 'ask' | 'queue') => {
    const text = message;
    void sendDraft(() => app.sendSessionInput(sessionId, text, how), setMessage);
  };
  const file = (key: string, artifactId: string, label: string) => onOpenFile
    ? <li key={key}><button className="file-row" onClick={() => onOpenFile(artifactId)} type="button">
      <Glyph name="file" />{baseName(label)}</button></li>
    : <li className="file-row" key={key}><Glyph name="file" />{baseName(label)}</li>;
  return <>
    <section className="panel-section">
      {live && seat && <p className="panel-state"><SeatState activity={seat.activity} />
        {seat.since && <span className="since">since {clockTime(seat.since)}</span>}</p>}
      {seat?.objective && <p className="drawer-only">{seat.objective}</p>}
      {children}
    </section>
    {stale.map((pin) => <StaleNote key={`${pin.toAssignmentId}:${pin.artifactId}`} pin={pin} task={task}
      since={current?.since} />)}
    <section className="panel-section">
      <dl className="key-values">
        <dt>Model</dt><dd>{modelLabel(identity)} · {effortLabel(identity)}</dd>
        {account && <><dt>Account</dt><dd>{account}</dd></>}
        {steps && <><dt>Steps</dt><dd>{steps}</dd></>}
      </dl>
    </section>
    {(received.length > 0 || made.length > 0) && <section className="panel-section">
      {received.length > 0 && <><h3>Received</h3><ul className="file-rows">{received.map((pin) =>
        file(`${pin.toAssignmentId}:${pin.artifactId}`, pin.artifactId, pin.label))}</ul></>}
      {made.length > 0 && <><h3>Produced</h3><ul className="file-rows">{made.map((output) =>
        file(output.artifactId, output.artifactId, output.label))}</ul></>}
    </section>}
    {live && session && session.assignments.length > 1 && <section className="panel-section">
      <Fold count={session.assignments.length - 1} label="Earlier steps"><ul className="earlier-steps">
        {session.assignments.filter(({ assignmentId }) => assignmentId !== current?.assignmentId)
          .map(({ assignmentId, objective }) => <li key={assignmentId}>{objective}</li>)}</ul></Fold>
    </section>}
    {mode && <section className="panel-section">
      <textarea aria-label={`Message ${name}`} className="message-box" disabled={busy}
        onChange={(event) => setMessage(event.target.value)} placeholder={`Message ${name}…`} rows={2}
        value={message} />
      <div className="message-actions">
        <small>{mode === 'ask' ? `${name} answers in its own chat, and the answer comes back here.`
          : `${name} is mid-turn, so this waits for its next turn.`}</small>
        <button className={message.trim() ? 'primary' : ''} disabled={busy || !message.trim()} onClick={() =>
          send(mode)} type="button">Send</button>
      </div>
    </section>}
  </>;
}

/**
 * One seat, opened from its card: its state and since when, when the task pauses once its turn nears the longest turn,
 * Open in its product, the older file it works from, its model, account and step, the files it received and made, a
 * message box, the resume command (in ⋯ while it is mid-turn), its rarer actions in ⋯ and technical details last. As a
 * drawer it shows what the covered card shows; docked, the card is beside it. In replay it shows the seat at the
 * replayed moment, and its actions wait for Live.
 */
export function SeatPanel({ app, state, task, view, sessionId, docked, onClose, onOpen, attention, opener }:
  TaskPanelProps & { sessionId: string }): React.JSX.Element | null {
  const [confirming, setConfirming] = useState<Confirmation & { run(text: string): void; asks?: string }>();
  const [continuation, setContinuation] = useState('');
  const [copied, setCopied] = useState<'copied' | 'refused'>();
  const now = useMinuteClock();
  const facts = seatFacts(task, view, sessionId);
  if (!facts) return null;
  const { identity, session, seat, received } = facts;
  const live = !view.past;
  const name = identity.displayName;
  const busy = state.busy || !live;
  const can = session ? sessionActionAvailability(session, 'message') : undefined;
  const confirm = (confirmation: Confirmation, run: (text: string) => void, asks?: string) =>
    setConfirming({ ...confirmation, run, ...asks ? { asks } : {} });
  // Mid-turn, a message waits for the next turn, and the resume command waits in ⋯.
  const midTurn = session !== undefined && messageMode(session) === 'queue';
  const copyResume = () => void navigator.clipboard?.writeText(session!.resumeCommand!).catch(() => {});
  const menu: MenuItem[] = !session || !can ? [] : [
    ...can.revalidate ? [{ label: 'Check again', disabled: busy,
      onSelect: () => void app.openSession(sessionId).catch(() => {}) }] : [],
    ...midTurn && session.resumeCommand ? [{ label: 'Copy the resume command', onSelect: copyResume }] : [],
    ...can.cancel ? [{ label: 'Cancel this turn…', disabled: busy, onSelect: () => confirm(cancelTurnConfirmation(name),
      () => void app.cancelSession(sessionId).catch(() => {})) }] : [],
    ...session.replacementSupported && replacementArtifactIds(session).length > 0 ? [{ label: 'Replace from files…',
      disabled: busy, onSelect: () => confirm(replaceConfirmation(name), (text) => void app.replaceSession(sessionId,
        text, replacementArtifactIds(session)).catch(() => {}), 'First message for the new session') }] : [],
    ...can.detach ? [{ label: 'Detach…', disabled: busy, onSelect: () => confirm(detachConfirmation(name),
      () => void app.closeSession(sessionId).catch(() => {})) }] : [],
  ];
  const identityJson = session ? exactIdentityJson(session) : undefined;
  // Past four fifths of the saved longest turn, an active task is told when this turn pauses it.
  const limit = state.policy && parsedPolicy(state.policy.policyJson)?.autonomy.max_native_turn_minutes;
  const nearLimit = live && limit !== undefined && task.status === 'active' && seat?.activity === 'working'
    && seat.turnStartedAt !== undefined && nearTurnLimit(seat.turnStartedAt, limit, now);
  return <Panel attention={attention} className="side-panel" docked={docked}
    heading={<Monogram product={name} providerId={identity.providerId} />} menu={menu} onClose={onClose}
    opener={opener} title={targetLabel(identity, { visible: task.team.members.map((item) => item.identity) })}>
    <SeatDetails app={app} busy={busy} facts={facts} live={live}
      onOpenFile={(artifactId) => onOpen({ kind: 'file', artifactId })} state={state} task={task}>
      {nearLimit && <p className="seat-note near-limit"><Glyph name="warn" small />
        <span>The task pauses at {duration(limit * 60_000)}; Longest turn in Settings raises it.</span></p>}
      {session?.nativeUrl && <button disabled={busy} onClick={() => void app.openNativeUrl(sessionId).catch(() => {})}
        type="button"><Glyph name="external" small />Open in {name}</button>}
      {live && seat && (seat.activity === 'uncertain' || seat.activity === 'failed')
        && <div className="drawer-only"><SeatAsk actions={{ busy, session,
          onCheck: (id) => void app.openSession(id).catch(() => {}) }} seat={seat} /></div>}
    </SeatDetails>
    {session?.resumeCommand && !midTurn && <section className="panel-section"><div className="command-row">
      <code>{session.resumeCommand}</code>
      <button aria-label="Copy the resume command" className="icon-button ghost" onClick={copyResume} type="button">
        <Glyph name="copy" small /></button>
    </div></section>}
    <section className="panel-section last">
      <TechnicalDetails rows={[...identityRows(identity), ['Session', sessionId],
        ...received.map(({ label, revisionHash }): [string, string] =>
          [`Received ${baseName(label)}`, shortHash(revisionHash) ?? ''])]}>
        {(session?.assignments ?? []).map((item) => <Lifecycle key={item.assignmentId} lifecycle={item.lifecycle}
          step={item.objective} />)}
        {identityJson && <div className="copy-identity"><button onClick={() => {
          void (navigator.clipboard?.writeText(identityJson) ?? Promise.reject(new Error('no clipboard')))
            .then(() => setCopied('copied'), () => setCopied('refused'));
        }} type="button"><Glyph name="copy" small />Copy identity</button>
          {copied === 'copied' && <small>Copied</small>}
          {copied === 'refused' && <pre>{identityJson}</pre>}</div>}
      </TechnicalDetails>
    </section>
    {confirming && <ConfirmDialog {...confirming} {...confirming.asks ? { field: { label: confirming.asks,
      value: continuation, onChange: setContinuation } } : {}} onCancel={() => setConfirming(undefined)}
    onConfirm={() => {
      setConfirming(undefined);
      confirming.run(continuation);
      setContinuation('');
    }} />}
  </Panel>;
}

/** The older version a seat works from, said once: who saved the newer one, and when, against when its step began. */
function StaleNote({ pin, task, since }: {
  pin: Task['team']['handoffs'][number]; task: Task; since?: string | undefined;
}): React.JSX.Element {
  const output = task.team.outputs.find(({ artifactId }) => artifactId === pin.artifactId);
  const maker = task.team.members.find(({ sessionId }) => sessionId === output?.producerSessionId)?.identity
    .displayName;
  const recorded = pin.newerRecordedAt;
  const after = recorded && since && recorded > since ? ', after this step began' : '';
  return <section className="panel-section"><p className="note-attention"><Glyph name="warn" />
    <span>Working from an older {baseName(pin.label)}.{maker && recorded && <span className="note-detail">
      {' '}{maker} saved a newer version at {clockTime(recorded)}{after}.</span>}</span></p></section>;
}
