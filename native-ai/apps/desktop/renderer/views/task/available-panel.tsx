import React from 'react';

import { allowanceChecks } from '../../allowance.ts';
import { Panel } from '../../components/panel.tsx';
import { Glyph } from '../../icons.tsx';
import { accountNames } from '../../target-display.ts';
import { AvailableList } from './available-list.tsx';
import type { TaskPanelProps } from './seat-panel.tsx';
import { benchEntries, seatedEntries } from './team-model.ts';

/**
 * Who the planner can call on: the task's own planner and seats, then everyone else it was offered, each as a target
 * row with its allowance, healthy shares included since this is where they belong; and one check of every allowance,
 * which uses no model turn.
 */
export function AvailablePanel({ app, state, task, view, docked, onClose, attention, opener }:
  TaskPanelProps): React.JSX.Element {
  const now = new Date().toISOString();
  const resources = state.subscriptionResources?.items ?? [];
  const accounts = accountNames(state.connections);
  const onTask = seatedEntries(task.team, resources, now, accounts);
  const others = benchEntries(task.team, resources, now, accounts);
  const checks = allowanceChecks(state.subscriptionResources);
  const checkAll = async () => {
    for (const targetId of checks) await app.refreshSubscriptionResource(targetId).catch(() => {});
  };
  return <Panel attention={attention} className="side-panel" docked={docked} onClose={onClose} opener={opener}
    title="Who's available">
    {onTask.length > 0 && <section className="panel-section"><h3>On this task</h3>
      <AvailableList entries={onTask} /></section>}
    {others.length > 0 && <section className="panel-section"><h3>Also available to the planner</h3>
      <AvailableList entries={others} /></section>}
    {checks.length > 0 && <section className="panel-section last check-all">
      <button disabled={state.busy || view.past} onClick={() => void checkAll()} type="button">
        <Glyph name="refresh" small />Check all</button>
      <small>Uses no model turn.</small>
    </section>}
  </Panel>;
}
