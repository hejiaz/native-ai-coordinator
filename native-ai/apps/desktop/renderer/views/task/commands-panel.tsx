import React, { useState } from 'react';

import { ConfirmDialog } from '../../components/confirm-dialog.tsx';
import { Fold } from '../../components/fold.tsx';
import { Panel } from '../../components/panel.tsx';
import { discardWorktreeConfirmation } from '../../confirmations.ts';
import { JOB_TONES, JOB_WORDS, toneOf, wordFor, WORKTREE_TONES, WORKTREE_WORDS } from '../../format.ts';
import {
  isolatableAssignments, jobCancelable, parseJobArguments, worktreeIntegratable, worktreeRemovable,
} from '../../jobs-view-model.ts';
import { Status } from '../../view-primitives.tsx';
import type { TaskPanelProps } from './seat-panel.tsx';

/**
 * The open task's local commands, from its ⋯ menu: an approved command to run for this task, the task's own runs with
 * their output folded, and Git isolation for steps that must edit the same folder at once, folded. Commands are
 * approved in Settings › Advanced. In replay, its actions wait for Live.
 */
export function CommandsPanel({ app, state, task, view, docked, onClose, attention, opener }: TaskPanelProps):
  React.JSX.Element {
  const [executableId, setExecutableId] = useState('');
  const [argumentsText, setArgumentsText] = useState('');
  const executables = state.jobs?.availableExecutables ?? [];
  const selected = executables.find((item) => item.executableId === executableId);
  const runs = (state.jobs?.items ?? []).filter(({ taskId }) => taskId === task.taskId);
  const idle = state.busy || view.past;
  return <Panel attention={attention} className="side-panel" docked={docked} onClose={onClose} opener={opener}
    title="Local commands">
    <section className="panel-section">
      {executables.length === 0 ? <p className="muted">No command is approved for this folder yet.{' '}
        <button className="link-button accent" onClick={() => app.selectView('advanced')} type="button">
          Approve one in Settings</button></p> : <div className="setting-fields">
        <label className="inline-field">Command<select aria-label="Command" value={executableId}
          onChange={(event) => setExecutableId(event.target.value)}><option value="">Choose…</option>
          {executables.map((item) => <option key={item.executableId} value={item.executableId}>{item.label}</option>)}
        </select></label>
        {selected?.allowUserArgs && <label className="inline-field">Arguments, one per line<textarea
          value={argumentsText} onChange={(event) => setArgumentsText(event.target.value)} /></label>}
        <span><button disabled={!selected || idle} onClick={() => void app.startJob(executableId,
          parseJobArguments(selected, argumentsText)).catch(() => {})} type="button">Run</button></span>
      </div>}
    </section>
    {runs.length > 0 && <section className="panel-section"><Fold count={runs.length} label="Runs">
      <div className="list-rows">{runs.map((job) => <div className="list-row job-run" key={job.jobId}>
        <span className="list-row-main"><span><strong>{job.executableLabel}</strong>
          {job.args.length > 0 && <small>{job.args.join(' ')}</small>}
          {job.error && <small className="error">{job.error}</small>}</span></span>
        <span className="setting-line"><Status text={wordFor(JOB_WORDS, job.status)}
          tone={toneOf(JOB_TONES, job.status)} />
          {jobCancelable(job.status) && <button disabled={view.past} onClick={() =>
            void app.cancelJob(job.jobId).catch(() => {})} type="button">Stop</button>}</span>
        {(job.stdout || job.stderr) && <Fold label="Output">
          {job.stdout && <pre>{job.stdout}</pre>}{job.stderr && <pre className="error">{job.stderr}</pre>}
          {job.outputTruncated && <small className="muted">Output is cut at the local limit.</small>}
        </Fold>}
      </div>)}</div>
    </Fold></section>}
    <GitIsolation app={app} disabled={idle} state={state} task={task} />
  </Panel>;
}

/**
 * Separate working copies, only when two steps must edit the same Git folder at once, folded. A merged copy is removed
 * at once; any other is discarded only after asking.
 */
function GitIsolation({ app, state, task, disabled }: Pick<TaskPanelProps, 'app' | 'state' | 'task'> & {
  disabled: boolean;
}): React.JSX.Element | null {
  const [assignmentId, setAssignmentId] = useState('');
  const [baseline, setBaseline] = useState('HEAD');
  // Each working copy merges only its own result, so each keeps its own commit draft.
  const [resultCommits, setResultCommits] = useState<Record<string, string>>({});
  const [discarding, setDiscarding] = useState<string>();
  const remove = (worktreeId: string) => void app.removeWorktree(worktreeId).catch(() => {});
  const worktrees = (state.jobs?.worktrees ?? []).filter(({ assignmentId }) =>
    task.progress.workItems.some((item) => item.assignmentId === assignmentId));
  const assignments = isolatableAssignments(task, worktrees);
  if (assignments.length === 0 && worktrees.length === 0) return null;
  return <section className="panel-section"><Fold label="Git isolation"><div className="setting-fields">
    <p className="help">Only when two steps must edit the same Git folder at once.</p>
    {assignments.length > 0 && <>
      <label className="inline-field">Step<select value={assignmentId}
        onChange={(event) => setAssignmentId(event.target.value)}><option value="">Choose…</option>
        {assignments.map((assignment) => <option key={assignment.assignmentId} value={assignment.assignmentId}>
          {assignment.objective}</option>)}</select></label>
      <label className="inline-field">Start from<input value={baseline}
        onChange={(event) => setBaseline(event.target.value)} /></label>
      <span><button disabled={disabled || !assignmentId || !baseline.trim()} onClick={() =>
        void app.createWorktree(assignmentId, baseline.trim()).catch(() => {})} type="button">
        Make a working copy</button></span>
    </>}
    {worktrees.length > 0 && <div className="list-rows">{worktrees.map((worktree) => {
      const step = task.progress.workItems.find((item) => item.assignmentId === worktree.assignmentId);
      return <div className="list-row" key={worktree.worktreeId}>
        <span className="list-row-main"><span><strong>{step?.objective ?? 'A step'}</strong>
          <small>from {worktree.baselineCommit}{worktree.resultCommit ? ` · result ${worktree.resultCommit}`
            : ''}</small></span></span>
        <span className="setting-line"><Status text={WORKTREE_WORDS[worktree.state]}
          tone={toneOf(WORKTREE_TONES, worktree.state)} />
          {worktreeIntegratable(worktree.state) && <><input aria-label="Result commit" className="short-field"
            onChange={(event) => setResultCommits((all) => ({ ...all, [worktree.worktreeId]: event.target.value }))}
            placeholder="Result commit" value={resultCommits[worktree.worktreeId] ?? ''} />
            <button disabled={disabled || !resultCommits[worktree.worktreeId]?.trim()} onClick={() =>
              void app.integrateWorktree(worktree.worktreeId, resultCommits[worktree.worktreeId]!.trim())
                .catch(() => {})} type="button">Merge</button></>}
          {worktreeRemovable(worktree.state) && (worktree.state === 'integrated'
            ? <button disabled={disabled} onClick={() => remove(worktree.worktreeId)} type="button">Remove</button>
            : <button disabled={disabled} onClick={() => setDiscarding(worktree.worktreeId)} type="button">
              Remove…</button>)}</span>
      </div>;
    })}</div>}
    {discarding && <ConfirmDialog {...discardWorktreeConfirmation()} onCancel={() => setDiscarding(undefined)}
      onConfirm={() => { setDiscarding(undefined); remove(discarding); }} />}
  </div></Fold></section>;
}
