import { createDefaultPolicy, type UserPolicy } from '@native-ai/policy/policy';

import type { DesktopAppState } from '../../controller.ts';
import { clockTime, plural } from '../../format.ts';
import { parsedPolicy } from '../../policy-view-model.ts';
import { entryOf } from './file-groups.ts';
import { stageFiles } from './team-model.ts';

type Task = NonNullable<DesktopAppState['task']>;
type TaskSummary = NonNullable<DesktopAppState['bootstrap']>['tasks'][number];

// Reading the policy draft is defensive: a malformed or partial JSON draft (the policy text field can be edited
// mid-keystroke) must fall back to the default policy rather than throw, so the conversation view always has a
// usable policy from which to derive task planning defaults.
export function readPolicy(json: string): UserPolicy {
  return parsedPolicy(json) ?? createDefaultPolicy();
}

/** A new instruction needs text, an idle controller, and a task that has not been stopped. */
export function canSendInstruction(state: Pick<DesktopAppState, 'busy' | 'task'>, text: string): boolean {
  return !state.busy && Boolean(text.trim()) && state.task?.status !== 'stopped';
}

/** The planner's question waits for the owner's answer, as the task's attention says. */
function plannerAsks(summary: TaskSummary | undefined): boolean {
  return summary?.attention.some(({ kind }) => kind === 'question') ?? false;
}

/**
 * The composer's mode: disabled with its reason in replay and once the task is stopping or stopped, and a reply to
 * the planner while the planner's question waits for the owner.
 */
export function composerMode(task: Task, summary: TaskSummary | undefined, replaying: boolean):
  { replying: boolean; disabled?: string } {
  const replying = plannerAsks(summary);
  const disabled = replaying ? 'Replaying. Return to Live to act.'
    : task.progress.summary.phase === 'stopping' ? 'This task is stopping. Start a new task to continue the work.'
      : task.status === 'stopped' ? 'This task is stopped. Start a new task to continue the work.' : undefined;
  return disabled ? { replying, disabled } : { replying };
}

/**
 * What the thread reads from the task beside its messages: who holds its sessions, the planner, what each step was asked, the entry each file shows as (itself, or its project's folder), the
 * planner's waiting question, the seat whose unknown outcome holds new instructions, and the owner's stop.
 */
export function threadContext(task: Task, summary: TaskSummary | undefined) {
  const folder = summary?.folder;
  return {
    sessions: task.sessions,
    planner: task.planning.planner?.identity ?? task.team.members.find(({ role }) => role === 'planner')?.identity,
    files: entryOf(stageFiles(task.team, () => true), folder,
      new Set(task.conversation.flatMap((item) => item.kind === 'completion' ? item.files : []))),
    steps: new Map(task.sessions.flatMap(({ assignments }) =>
      assignments.map(({ assignmentId, objective }) => [assignmentId, objective] as const))),
    asking: plannerAsks(summary),
    heldBy: task.team.members.find(({ activity }) => activity === 'uncertain')?.identity.displayName,
    stopLine: stopLine(task),
  };
}

/**
 * The owner's stop as the thread's system line: when it stopped the task and how many queued steps it cancelled, as
 * the stop recorded them, and that files made so far are kept. A stop asked of a running task's turns has no stop
 * time; a task neither stopped nor stopping has no line.
 */
export function stopLine(task: Pick<Task, 'status' | 'progress' | 'stoppedAt' | 'queuedStepsCancelled'>):
  string | undefined {
  if (task.status !== 'stopped' && task.progress.summary.phase !== 'stopping') return undefined;
  const cancelled = task.queuedStepsCancelled ?? 0;
  return [
    task.stoppedAt ? `You stopped the task at ${clockTime(task.stoppedAt)}.` : 'You stopped the task.',
    ...cancelled > 0 ? [`${plural(cancelled, 'queued step was', 'queued steps were')} cancelled.`] : [],
    'Files made so far are kept.',
  ].join(' ');
}
