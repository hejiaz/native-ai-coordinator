import React, { useState } from 'react';

import type { ViewProps } from '../../controller.ts';
import { StateLine } from '../../components/state-line.tsx';
import { Glyph } from '../../icons.tsx';
import { stateLine } from '../../state-line-model.ts';
import { DeleteDialog } from '../settings/data-section.tsx';
import { TaskControls } from './task-controls.tsx';
import { stageFiles } from './team-model.ts';

/**
 * The open task's pinned header: its goal on one line, its state line, the task's files, one Pause or Resume and ⋯
 * with the task's local commands and Delete. In replay the narration of the event shown takes the state line's place.
 */
export function TaskHeader({ app, state, onFiles, onCommands, narration }: ViewProps & {
  onFiles(): void;
  onCommands(): void;
  narration?: React.ReactNode;
}): React.JSX.Element | null {
  const [deleting, setDeleting] = useState(false);
  const task = state.task;
  if (!task) return null;
  const files = stageFiles(task.team, () => true).length;
  return <header className="task-header">
    <div className="task-title-block">
      <h1 className="task-title" title={task.goal}>{task.goal}</h1>
      {narration ? <p className="state-line narration">{narration}</p>
        : <StateLine line={stateLine(task, state.approvals?.items ?? [])} />}
    </div>
    <div className="task-head-actions">
      <button className="ghost" onClick={onFiles} type="button"><Glyph name="file" />Files
        <span className="count">{files}</span></button>
      <TaskControls app={app} more={[{ label: 'Local commands…', onSelect: onCommands }, {
        label: 'Delete…', onSelect: () => {
          setDeleting(true);
          void app.previewDeletion(task.taskId).catch(() => {});
        },
      }]} replaying={narration !== undefined} state={state} />
    </div>
    {deleting && <DeleteDialog app={app} onClose={() => setDeleting(false)} state={state} taskId={task.taskId} />}
  </header>;
}
