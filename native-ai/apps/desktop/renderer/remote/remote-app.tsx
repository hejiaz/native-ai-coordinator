import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { AGENT_FOLDER_ROOT } from '@native-ai/shared/browser';
import type { NativeAIAPI } from '../../shared/contracts.ts';
import { PAIRING_CODE_LENGTH, PAIRING_CODE_PATTERN } from '../../shared/contracts/remote.ts';
import { approvalsInView } from '../approvals-model.ts';
import { createDesktopAppController, type ViewProps } from '../controller.ts';
import { createEventRefreshScheduler } from '../controller/event-refresh-model.ts';
import { ApprovalsList } from '../components/approvals-list.tsx';
import { Fold } from '../components/fold.tsx';
import { TechnicalDetailsOpen } from '../components/technical-details.tsx';
import { Glyph } from '../icons.tsx';
import { taskGroups } from '../rail-model.ts';
import { pageStorage, readShowTechnicalDetails } from '../technical-details-preference.ts';
import { TaskControls } from '../views/task/task-controls.tsx';
import { type Away, awayOf, DesktopUnreachable, type HttpTransport } from './http-transport.ts';
import { type Link, watchLink } from './link.ts';
import { AWAY, Offline, PhoneHome } from './phone-home.tsx';
import { AllowanceSheet, SeatSheet } from './phone-sheets.tsx';
import { PhoneTask, type TaskSheet } from './phone-task.tsx';
import { PullToRefresh } from './pull-to-refresh.tsx';
import { phoneTitle, remoteWorkspaceName } from './remote-tasks.ts';

type Pairing = 'checking' | Away | 'unpaired' | 'paired';
type Screen = 'tasks' | 'approvals' | 'task' | 'new';
type PhoneSheet = TaskSheet | { kind: 'allowance' };
/** The only transport calls the remote shell makes itself; everything else goes through `window.nativeAI`. */
export type RemotePairing = Pick<HttpTransport, 'session' | 'pair' | 'onUnpaired' | 'onReconnect' | 'onRefused'>;

/**
 * The phone: Connecting… while the pairing is checked, why when it cannot be (the desktop out of reach, or refusing
 * this phone at this address), pairing when this phone holds none, then the task list, a task, Approvals and New task.
 */
export function RemoteApp({ transport, api }: { transport: RemotePairing; api: NativeAIAPI }): React.JSX.Element {
  const [pairing, setPairing] = useState<Pairing>('checking');
  const check = useCallback(() => {
    setPairing('checking');
    transport.session().then((session) => setPairing(session ? 'paired' : 'unpaired'),
      (error: unknown) => setPairing(awayOf(error) ?? 'unpaired'));
  }, [transport]);
  useEffect(() => {
    check();
    return transport.onUnpaired(() => setPairing('unpaired'));
  }, [check, transport]);
  if (pairing === 'checking') {
    return <main className="remote remote-connecting"><span aria-hidden="true" className="connecting-mark" />
      <p>Connecting to your desktop…</p><span aria-label="Connecting" className="spinner" role="progressbar" />
    </main>;
  }
  if (pairing === 'unreachable' || pairing === 'refused') {
    return <main className="remote remote-alone"><Offline link={pairing} onRetry={check} /></main>;
  }
  if (pairing === 'unpaired') return <PairingForm onPaired={() => setPairing('paired')} transport={transport} />;
  return <RemoteShell api={api} onReconnect={transport.onReconnect} onRefused={transport.onRefused} />;
}

/** A refused or expired code, in words; a desktop out of reach says so. */
function pairingError(reason: unknown): string {
  return reason instanceof DesktopUnreachable ? 'Can\'t reach your desktop. It may be asleep or the app may be closed.'
    : 'That code didn\'t work or has expired. Show a new code on your desktop.';
}

function PairingForm({ transport, onPaired }: { transport: RemotePairing; onPaired(): void }): React.JSX.Element {
  const [code, setCode] = useState('');
  const [label, setLabel] = useState('Phone');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  return <main className="remote remote-alone"><section className="remote-pairing">
    <h1 className="remote-title">Pair this phone</h1>
    <p>On your desktop, open Settings › Phone to show a pairing code.</p>
    {error && <p className="remote-error" role="alert">{error}</p>}
    <label>Pairing code<input autoCapitalize="characters" autoComplete="one-time-code" maxLength={PAIRING_CODE_LENGTH}
      type="text" value={code}
      onChange={(event) => setCode(event.target.value.toUpperCase())} /></label>
    <Fold label="Name this phone"><label>Name<input maxLength={64} type="text" value={label}
      onChange={(event) => setLabel(event.target.value)} /></label></Fold>
    <button className="primary wide" disabled={busy || !PAIRING_CODE_PATTERN.test(code.trim())} onClick={() => {
      setBusy(true);
      setError(undefined);
      transport.pair(code.trim(), label.trim()).then(onPaired, (reason: unknown) => setError(pairingError(reason)))
        .finally(() => setBusy(false));
    }} type="button">Pair</button>
  </section></main>;
}

function RemoteShell({ api, onReconnect, onRefused }: {
  api: NativeAIAPI;
  onReconnect: RemotePairing['onReconnect'];
  onRefused: RemotePairing['onRefused'];
}): React.JSX.Element {
  // Unknown until the desktop first answers or fails to: the header claims no live link before then.
  const [link, setLink] = useState<Link>();
  const [seenAt, setSeenAt] = useState<string>();
  const watched = useMemo(() => watchLink(api, (next) => {
    setLink(next);
    if (next === 'live') setSeenAt(new Date().toISOString());
  }), [api]);
  const controller = useMemo(() => createDesktopAppController(watched, undefined, 'remote'), [watched]);
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  const [screen, setScreen] = useState<Screen>('tasks');
  // The task opened from the list; until its read arrives the task screen draws its skeleton, not the last one.
  const [opened, setOpened] = useState<string>();
  const [sheet, setSheet] = useState<PhoneSheet>();
  useEffect(() => {
    const wakeUps = createEventRefreshScheduler(controller);
    // Wake-ups sent while the stream was down (phone locked, desktop restarted) are lost, so both a reconnect and
    // the page becoming visible again re-read everything. That read answers the lost link as Try again does, so it is
    // the owner's refresh, which clears the error a read made while away left.
    const refreshAll = (): void => { void controller.refresh().catch(() => {}); };
    const onVisible = (): void => { if (document.visibilityState === 'visible') refreshAll(); };
    document.addEventListener('visibilitychange', onVisible);
    const unsubscribe = [
      watched.subscribe('state_changed', wakeUps.request),
      onReconnect(refreshAll),
      // The stream's own session check has no read to fail, so the transport says when the desktop refuses it.
      onRefused(() => setLink('refused')),
      () => document.removeEventListener('visibilitychange', onVisible),
    ];
    void controller.start().catch(() => {});
    return () => {
      wakeUps.dispose();
      for (const remove of unsubscribe) remove();
    };
  }, [controller, onReconnect, onRefused, watched]);
  const [showDetails] = useState(() => readShowTechnicalDetails(pageStorage()));
  const away = link === 'live' ? undefined : link;
  const retry = () => void (state.bootstrap ? controller.refresh() : controller.start()).catch(() => {});
  const { approvals, goals } = approvalsInView(state.approvals?.items ?? [], state.bootstrap?.tasks ?? []);
  const decide = (approvalId: string, choice: Parameters<ViewProps['app']['decideApproval']>[1]) =>
    void controller.decideApproval(approvalId, choice).catch(() => {});
  const mark = away ? <span aria-label={AWAY[away].title} className="link-mark away" role="img">
    <Glyph name="offline" /></span> : link ? <span aria-label="Live" className="link-mark live" role="img" />
    : <span className="link-mark" />;
  const title = phoneTitle(state.bootstrap);
  // The task screen and its sheets read the task opened, once its read has arrived.
  const opening = state.task?.taskId === opened ? state : { ...state, task: undefined };
  const top = screen === 'task' || screen === 'new' ? <header className="remote-top">
    <button className="back" onClick={() => setScreen('tasks')} type="button"><Glyph name="chevron-left" />Tasks
    </button>{mark}{screen === 'task' && !away && <TaskControls app={controller} sheet state={opening} />}
  </header> : <header className="remote-top">
    <span className="remote-brand">{title && <span aria-hidden="true" className="workspace-mark"
      data-letter={title.charAt(0).toUpperCase()} />}{title ?? 'Native AI'}</span>
    {mark}{!away && state.bootstrap?.workspaceId && <button aria-label="New task" className="icon-button ghost"
      onClick={() => setScreen('new')} type="button"><Glyph name="plus" /></button>}
  </header>;
  // Counted as the desktop's rail counts its workspace's decisions, across every task the phone lists.
  const waiting = taskGroups(state.bootstrap?.tasks ?? []).decisions;
  return <TechnicalDetailsOpen.Provider value={showDetails}><main className="remote">
    {top}
    {(screen === 'tasks' || screen === 'approvals') && <nav aria-label="Phone views" className="remote-tabs">
      {(['tasks', 'approvals'] as const).map((id) => <button aria-current={screen === id ? 'page' : undefined}
        key={id} onClick={() => setScreen(id)} type="button">{id === 'tasks' ? 'Tasks' : <>Approvals
          {waiting > 0 && <span className="count">{waiting}</span>}</>}</button>)}
    </nav>}
    {state.error && !away && <p className="remote-error" role="alert">That didn't go through.
      <button className="link-button" onClick={retry} type="button">Try again</button></p>}
    {state.notice && !away && <p aria-live="polite" className="remote-notice">{state.notice}</p>}
    {screen === 'tasks' && <PullToRefresh onRefresh={retry}><PhoneHome app={controller} link={link ?? 'live'}
      onAllowance={() => setSheet({ kind: 'allowance' })} onOpen={(taskId) => {
        setOpened(taskId);
        setScreen('task');
        void controller.selectTask(taskId).catch(() => {});
      }} onRetry={retry} seenAt={seenAt} state={state} /></PullToRefresh>}
    {screen === 'approvals' && <PullToRefresh onRefresh={retry}>{away && <Offline link={away} onRetry={retry} />}
      <ApprovalsList approvals={approvals} busy={state.busy || !!away} goals={goals} onDecide={decide} phone />
    </PullToRefresh>}
    {screen === 'task' && <PhoneTask app={controller} away={away} onRetry={retry} onSheet={setSheet} seenAt={seenAt}
      state={opening} />}
    {screen === 'new' && <NewTask app={controller} onStarted={() => {
      setOpened(controller.getState().task?.taskId);
      setScreen('task');
    }} state={state} />}
    {sheet?.kind === 'allowance' && <AllowanceSheet app={controller} onClose={() => setSheet(undefined)}
      state={state} />}
    {sheet?.kind === 'seat' && <SeatSheet app={controller} busy={state.busy || !!away}
      onClose={() => setSheet(undefined)} sessionId={sheet.sessionId} state={opening} />}
  </main></TechnicalDetailsOpen.Provider>;
}

/** A goal from the phone, planned on Auto, in the workspace of the task opened last. */
function NewTask({ app, state, onStarted }: ViewProps & { onStarted(): void }): React.JSX.Element {
  const [goal, setGoal] = useState('');
  const multiple = (state.bootstrap?.workspaces.length ?? 0) > 1;
  const workspace = remoteWorkspaceName(state.bootstrap);
  return <div className="remote-scroll remote-new">
    <h1 className="remote-title">New task{multiple && workspace ? ` in ${workspace}` : ''}</h1>
    <label>What should the team accomplish?<textarea onChange={(event) => setGoal(event.target.value)} rows={4}
      value={goal} /></label>
    <p className="remote-hint">The planner you set on your desktop chooses who works on it.</p>
    <button className="primary wide" disabled={state.busy || !state.bootstrap?.workspaceId || !goal.trim()}
      onClick={() => void app.createTask(goal.trim(), AGENT_FOLDER_ROOT).then(() => {
        setGoal('');
        onStarted();
      }, () => {})} type="button">Start task</button>
  </div>;
}
