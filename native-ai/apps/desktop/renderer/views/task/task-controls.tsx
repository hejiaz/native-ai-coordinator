import React, { useState } from 'react';
import { FINISHED_GOAL_STATES } from '@native-ai/shared/browser';

import type { ViewProps } from '../../controller.ts';
import { ConfirmDialog } from '../../components/confirm-dialog.tsx';
import { OverflowMenu, type MenuItem } from '../../components/overflow-menu.tsx';
import { Sheet } from '../../components/sheet.tsx';
import { stopTaskConfirmation } from '../../confirmations.ts';
import { Glyph } from '../../icons.tsx';

/**
 * One Pause or Resume for the selected task, and Stop task… in its ⋯ menu, asking first, in a dialog on the desktop
 * and a sheet on the phone (`sheet`); the desktop and the phone remote gate them identically. Every paused task offers
 * Resume, and the coordinator's refusal reaches the owner as any refused command does; a stopped or finished task
 * offers neither. `replaying` keeps the toggle in view but unusable. `more` adds the desktop's own items before Stop
 * task….
 */
export function TaskControls({ app, state, replaying = false, sheet = false, more = [] }: ViewProps & {
  replaying?: boolean;
  sheet?: boolean;
  more?: readonly MenuItem[];
}): React.JSX.Element | null {
  const [stopping, setStopping] = useState(false);
  const task = state.task;
  if (!task) return null;
  const { status } = task;
  const toggle = status === 'active' ? 'pause_task' as const : status === 'paused' ? 'resume_task' as const : undefined;
  const stoppable = !FINISHED_GOAL_STATES.has(status);
  const confirm = stopTaskConfirmation(task, state.approvals?.items ?? []);
  // The controller already records a failure in state.error; the catch only stops an unhandled rejection.
  const stop = () => {
    setStopping(false);
    void app.stopTask().catch(() => {});
  };
  return <div className="actions task-controls">
    {toggle && <button disabled={state.busy || replaying}
      onClick={() => void app.changeTaskState(toggle).catch(() => {})} type="button">
      <Glyph name={toggle === 'pause_task' ? 'pause' : 'resume'} />{toggle === 'pause_task' ? 'Pause' : 'Resume'}
    </button>}
    {(stoppable || more.length > 0) && <OverflowMenu label="More for this task" items={[...more,
      ...stoppable ? [{ label: 'Stop task…', disabled: replaying, onSelect: () => setStopping(true) }] : []]} />}
    {stopping && !sheet && <ConfirmDialog {...confirm} onCancel={() => setStopping(false)} onConfirm={stop} />}
    {stopping && sheet && <Sheet onClose={() => setStopping(false)} title={confirm.title}>
      <p>{confirm.body}</p>
      <div className="sheet-actions">
        <button className="destructive" onClick={stop} type="button">{confirm.confirmLabel}</button>
        <button onClick={() => setStopping(false)} type="button">Cancel</button>
      </div>
    </Sheet>}
  </div>;
}
