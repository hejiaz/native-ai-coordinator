import React, { useRef, useState } from 'react';

import type { ViewProps } from './controller.ts';
import { useDocked } from './components/panel.tsx';
import { Rail } from './rail.tsx';
import { OperationNotices } from './components/operation-notices.tsx';
import { ChangeTechnicalDetails, TechnicalDetailsOpen } from './components/technical-details.tsx';
import { CoordinatorUnreachable, StartingView } from './launch-states.tsx';
import { pageStorage, readShowTechnicalDetails, writeShowTechnicalDetails } from './technical-details-preference.ts';
import { ApprovalsPanel } from './views/approvals-panel.tsx';
import { AccountsView } from './views/accounts/accounts-view.tsx';
import { GetStarted } from './views/get-started.tsx';
import { TaskView, type PanelSubject } from './views/task/task-view.tsx';
import { SettingsPage } from './views/settings/settings-page.tsx';
import { SETTINGS_VIEWS } from './views/settings/settings-sections.tsx';

/** The one side panel open, and the task it belongs to; Approvals belongs to no task and stays across screens. */
interface OpenPanel { subject: PanelSubject; taskId?: string | undefined }

/**
 * The rail beside the open screen: a task, the accounts page, or a settings page under its section switcher; and the
 * one side panel, which a task's seat, planner, file or bench opens, or the rail's decisions link as Approvals. Before
 * anything is set up, getting started stands alone; while launch reads the coordinator, or cannot reach it, a full
 * state stands in for the whole window.
 */
export function AppShell({ app, state }: ViewProps): React.JSX.Element {
  const [showDetails, setShowDetails] = useState(() => readShowTechnicalDetails(pageStorage()));
  const [panel, setPanel] = useState<OpenPanel>();
  const docked = useDocked();
  const decisions = useRef<HTMLButtonElement>(null);
  const changeDetails = (show: boolean) => {
    writeShowTechnicalDetails(pageStorage(), show);
    setShowDetails(show);
  };
  const taskId = state.task?.taskId;
  // A task's own panel closes with its task; Approvals stays open whatever the screen.
  const subject = panel && (panel.subject.kind === 'approvals' || panel.taskId === taskId) ? panel.subject
    : undefined;
  const approvals = subject?.kind === 'approvals';
  const onSubject = (next: PanelSubject | undefined) => setPanel(next && { subject: next, taskId });
  const screen = !state.bootstrap ? state.error ? <CoordinatorUnreachable app={app} state={state} /> : <StartingView />
    : state.view === 'get_started' ? <GetStarted app={app} state={state} />
    : <div className={`app-shell${approvals && docked ? ' with-panel' : ''}`}>
      <Rail app={app} approvalsOpen={approvals} decisionsLink={decisions} onApprovals={() =>
        onSubject(approvals ? undefined : { kind: 'approvals' })} state={state} />
      <main aria-label="Native AI Coordinator" className="app-main">
        <OperationNotices error={state.error} />
        {/* Keyed by task so the drafts and replay of one task never carry over to another. */}
        {state.view === 'task' ? <TaskView app={app} key={taskId ?? 'new'} onSubject={onSubject} state={state}
          subject={subject} />
          : state.view === 'accounts' ? <AccountsView app={app} state={state} />
          : SETTINGS_VIEWS.includes(state.view) && <SettingsPage app={app} state={state} />}
      </main>
      {approvals && <ApprovalsPanel app={app} docked={docked} onClose={() => onSubject(undefined)}
        opener={decisions} state={state} />}
    </div>;
  return <TechnicalDetailsOpen.Provider value={showDetails}>
    <ChangeTechnicalDetails.Provider value={changeDetails}>{screen}</ChangeTechnicalDetails.Provider>
  </TechnicalDetailsOpen.Provider>;
}
