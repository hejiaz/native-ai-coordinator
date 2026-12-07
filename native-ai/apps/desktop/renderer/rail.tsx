import React from 'react';

import type { ViewProps } from './controller.ts';
import { accountsNeedingAttention, openWorkspace } from './app-shell-model.ts';
import { Fold } from './components/fold.tsx';
import { OverflowMenu, type MenuItem } from './components/overflow-menu.tsx';
import { plural } from './format.ts';
import { Glyph } from './icons.tsx';
import { railGroups, type RailRow } from './rail-model.ts';
import { SETTINGS_VIEWS } from './views/settings/settings-sections.tsx';

/**
 * The rail on every screen: the workspace switcher, New task, the workspace's tasks grouped by what they need, with
 * the decisions waiting across them opening the Approvals panel and a task that ended unseen marked new, then the
 * app's own notices, Accounts and Settings.
 */
export function Rail({ app, state, approvalsOpen, decisionsLink, onApprovals }: ViewProps & {
  approvalsOpen: boolean;
  /** The decisions link, which takes focus back when the Approvals panel closes. */
  decisionsLink: React.RefObject<HTMLButtonElement | null>;
  onApprovals(): void;
}): React.JSX.Element {
  const bootstrap = state.bootstrap;
  const groups = bootstrap ? railGroups(bootstrap) : { needs: [], working: [], finished: [], decisions: 0 };
  const open = state.view === 'task' ? state.task?.taskId : undefined;
  const unopened = state.newlyFinished ?? new Set<string>();
  // Needs you takes the attention dot; a task that ended unseen, a quiet ring of its own.
  const row = (task: RailRow, attention = false) => <button aria-current={task.taskId === open ? 'page' : undefined}
    className="rail-row" key={task.taskId} onClick={() => void app.selectTask(task.taskId).catch(() => {})}
    title={task.goal} type="button">
    {attention ? <span aria-hidden="true" className="rail-dot attention" />
      : unopened.has(task.taskId) ? <span aria-label="New" className="rail-dot new" role="img" />
      : <span aria-hidden="true" className="rail-dot" />}
    <span className="rail-title">{task.goal}</span>
    {task.word && <span className="rail-word">{task.word}</span>}
  </button>;
  const attention = accountsNeedingAttention(state);
  const settings = SETTINGS_VIEWS.includes(state.view);
  return <aside aria-label="Workspace" className="rail">
    <WorkspaceSwitcher app={app} state={state} />
    <button className={`rail-new-task${state.view === 'task' && !state.task ? ' selected' : ''}`}
      disabled={!bootstrap?.workspaceId} onClick={() => app.newTask()} type="button">
      <Glyph name="plus" />New task</button>
    <nav aria-label="Tasks" className="rail-tasks">
      {groups.needs.length > 0 && <><p className="rail-group">Needs you
        {groups.decisions > 0 && <button aria-expanded={approvalsOpen} className="link-button rail-decisions"
          onClick={onApprovals} ref={decisionsLink} type="button">{plural(groups.decisions, 'decision')} ›</button>}
      </p>
        {groups.needs.map((task) => row(task, true))}</>}
      {groups.working.length > 0 && <><p className="rail-group">Working</p>{groups.working.map((task) => row(task))}</>}
      {groups.finished.length > 0 && <Fold className="fold rail-finished" count={groups.finished.length}
        defaultOpen={groups.finished.some(({ taskId }) => taskId === open)} label="Finished"
        summary={newCount(groups.finished, unopened)}>
        {groups.finished.map((task) => row(task))}
      </Fold>}
    </nav>
    <div className="rail-health">
      {bootstrap?.developmentMode && <p className="banner development" role="status">
        {bootstrap.developmentMode} — synthetic results are not native-provider evidence.</p>}
      {state.notice && <p aria-live="polite" className="rail-notice">{state.notice}</p>}
    </div>
    <nav aria-label="Accounts and settings" className="rail-foot">
      <button aria-current={state.view === 'accounts' ? 'page' : undefined}
        onClick={() => app.selectView('accounts')} type="button">
        <Glyph name="person" />Accounts{attention > 0 && <span className="rail-count">
          <Glyph name="warn" small />{attention}</span>}</button>
      <button aria-current={settings ? 'page' : undefined} onClick={() => app.selectView('planner')} type="button">
        <Glyph name="sliders" />Settings</button>
    </nav>
  </aside>;
}

/** How many finished rows ended unseen, for the fold's summary: 1 new. */
function newCount(rows: readonly RailRow[], unopened: ReadonlySet<string>): string | undefined {
  const count = rows.filter(({ taskId }) => unopened.has(taskId)).length;
  return count > 0 ? `${count} new` : undefined;
}

/** The open workspace by name, with a menu of the others, a folder to add, and a temporary folder to use. */
function WorkspaceSwitcher({ app, state }: ViewProps): React.JSX.Element {
  const workspaces = state.bootstrap?.workspaces ?? [];
  const current = openWorkspace(state);
  const items: MenuItem[] = [
    ...workspaces.filter((workspace) => workspace !== current).map((workspace) => ({
      label: workspace.displayName, disabled: state.busy,
      onSelect: () => void app.selectWorkspace(workspace.workspaceId).catch(() => {}),
    })),
    { label: 'Add folder…', disabled: state.busy, onSelect: () => void app.chooseWorkspace().catch(() => {}) },
    { label: 'Use a temporary folder', disabled: state.busy,
      onSelect: () => void app.createTemporaryWorkspace().catch(() => {}) },
  ];
  // With no folder, a folder glyph stands where its letter would, and the name offers to choose one.
  const name = current?.displayName ?? 'Choose a folder';
  return <OverflowMenu className="rail-workspace" items={items} label="Choose a workspace" trigger={<>
    {current ? <span aria-hidden="true" className="workspace-mark" data-letter={name.charAt(0).toUpperCase()} />
      : <Glyph name="folder" />}
    <span className="workspace-name">{name}</span><Glyph name="chevron-down" small /></>} />;
}
