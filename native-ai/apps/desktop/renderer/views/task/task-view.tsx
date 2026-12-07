import React, { useEffect, useMemo, useRef, useState } from 'react';

import { AGENT_FOLDER_ROOT } from '@native-ai/shared/browser';
import type { DesktopAppState, ViewProps } from '../../controller.ts';
import { Composer } from '../../components/composer.tsx';
import { useDocked } from '../../components/panel.tsx';
import { draftKey } from '../../drafts.ts';
import { focusOnPage } from '../../components/state-line.tsx';
import { TechnicalDetails } from '../../components/technical-details.tsx';
import { Thread } from '../../components/thread.tsx';
import { clockTime } from '../../format.ts';
import { stateLine } from '../../state-line-model.ts';
import { AvailablePanel } from './available-panel.tsx';
import { CommandsPanel } from './commands-panel.tsx';
import {
  canSendInstruction, composerMode, threadContext,
} from './conversation-model.ts';
import { entrySubject } from './file-groups.ts';
import { FilePanel } from './file-panel.tsx';
import { NewTask } from './new-task.tsx';
import { PlanDialog } from './plan-dialog.tsx';
import { PlannerPanel } from './planner-panel.tsx';
import { SeatPanel, type TaskPanelProps } from './seat-panel.tsx';
import { TaskHeader } from './task-header.tsx';
import { eventSentence, liveStage, replayStage, type StageView } from './team-model.ts';
import { TeamStage, type StageSubject } from './team-stage.tsx';
import { useReplay } from './use-replay.ts';

type Task = NonNullable<DesktopAppState['task']>;

const EMPTY_TEAM: Task['team'] = {
  members: [], waiting: [], outputs: [], handoffs: [], timeline: [], timelineTruncated: false, roster: [],
};
/**
 * What the one side panel holds: a seat, the planner, a file, who is available, the task's local commands, or every
 * approval waiting.
 */
export type PanelSubject = StageSubject | { kind: 'approvals' };

/**
 * The open task: its pinned header, the team stage, a discussion's band and the thread scrolling under it, and the
 * composer pinned below. A seat, the planner, a file, who is available or the task's local commands opens in the one
 * side panel the shell holds, docked beside the canvas in a wide window and a drawer over it otherwise; the plan opens
 * in the Plan dialog. With no task open, a new task.
 */
export function TaskView({ app, state, subject: held, onSubject }: ViewProps & {
  /** The shell's open panel; this screen draws it when it is one of the task's own. */
  subject: PanelSubject | undefined;
  onSubject(subject: PanelSubject | undefined): void;
}): React.JSX.Element {
  const subject = held?.kind === 'approvals' ? undefined : held;
  const [planning, setPlanning] = useState(false);
  // The map and its controls, Replay among them, open on request; closing them returns to live.
  const [detailed, setDetailed] = useState(false);
  const team = state.task?.team ?? EMPTY_TEAM;
  const replay = useReplay(team);
  // The stage as the screen shows it, live or at the replayed moment: the stage and every panel read this one view.
  const view: StageView = useMemo(() => replay.position === undefined ? liveStage(team)
    : replayStage(team, replay.position), [replay.position, team]);
  const docked = useDocked();
  // A click need not focus the control it lands on, so the control a panel or dialog opened from is recorded here,
  // on the screen itself, before any control's own handler opens it.
  const screen = useRef<HTMLDivElement>(null);
  const lastControl = useRef<HTMLElement | null>(null);
  const panelOpener = useRef<HTMLElement | null>(null);
  const planOpener = useRef<HTMLElement | null>(null);
  const hasTask = state.task !== undefined;
  useEffect(() => {
    const element = screen.current;
    if (!element) return undefined;
    const record = (click: Event) => { lastControl.current = (click.target as HTMLElement).closest('button'); };
    element.addEventListener('click', record, true);
    return () => element.removeEventListener('click', record, true);
  }, [hasTask]);
  if (!state.task) return <NewTask app={app} state={state} />;
  const task = state.task;
  const event = replay.position === undefined ? undefined : task.team.timeline[replay.position];
  const open = (next: StageSubject) => {
    panelOpener.current = lastControl.current;
    onSubject(JSON.stringify(subject) === JSON.stringify(next) && next.kind !== 'file' ? undefined : next);
  };
  const plan = () => {
    planOpener.current = lastControl.current;
    setPlanning(true);
  };
  const close = () => onSubject(undefined);
  const summary = state.bootstrap?.tasks.find(({ taskId }) => taskId === task.taskId);
  const details: Array<readonly [string, string]> = [];
  if (task.agentFolder !== AGENT_FOLDER_ROOT) details.push(['Claude Code and Codex start in', `${task.agentFolder}/`]);
  if (task.constraints) details.push(['Constraints and pins', JSON.stringify(task.constraints)]);
  const clause = stateLine(task, state.approvals?.items ?? []).clauses.find(({ action }) => action);
  const panel: TaskPanelProps = {
    app, state, task, view, docked, onClose: close, onOpen: open, onPlan: plan, opener: panelOpener,
    // In replay the stage holds no decision for Review to go to.
    ...clause?.action && !docked && !view.past ? { attention: { text: clause.text, onReview: () => {
      close();
      // After the closing drawer has given focus back, so the decision keeps it.
      requestAnimationFrame(() => requestAnimationFrame(() => focusOnPage(clause.action!)));
    } } } : {},
  };
  return <div className={`task-screen${subject && docked ? ' with-panel' : ''}`} ref={screen}>
    <div className="task-main" data-canvas="">
      <TaskHeader app={app} narration={event && <><time>{clockTime(event.at)}</time>
        {eventSentence(event, task.team)}</>} onCommands={() => open({ kind: 'commands' })}
      onFiles={() => open({ kind: 'file' })} state={state} />
      <div className="task-canvas">
        <TeamStage app={app} detailed={detailed} onDetails={() => {
          if (detailed) replay.stop();
          setDetailed(!detailed);
        }} onOpen={open} onPlan={plan} replay={replay} selected={subject} state={state} task={task} view={view} />
        <Thread {...threadContext(task, summary)} items={event ? task.conversation.filter(({ timestamp }) =>
          timestamp <= event.at) : task.conversation} onFile={(entry) => open(entrySubject(entry))}
        {...event ? { stopLine: undefined } : { onCheck: (sessionId: string) =>
          void app.openSession(sessionId).catch(() => {}) }} />
        <TechnicalDetails rows={details} />
      </div>
      <div className="composer-dock">
        <Composer {...composerMode(task, summary, event !== undefined)} canSend={(text) =>
          canSendInstruction(state, text)} draftKey={draftKey(task.workspaceId, task.taskId)} key={task.taskId}
        onSend={(text) => app.addInstruction(text)} />
      </div>
    </div>
    {subject?.kind === 'seat' && <SeatPanel {...panel} key={subject.sessionId} sessionId={subject.sessionId} />}
    {subject?.kind === 'planner' && <PlannerPanel {...panel} />}
    {subject?.kind === 'file' && <FilePanel {...panel} artifactId={subject.artifactId} folder={subject.folder}
      key={subject.artifactId ?? subject.folder} />}
    {subject?.kind === 'available' && <AvailablePanel {...panel} />}
    {subject?.kind === 'commands' && <CommandsPanel {...panel} />}
    {planning && <PlanDialog app={app} onClose={() => setPlanning(false)} opener={planOpener} state={state}
      task={task} />}
  </div>;
}
