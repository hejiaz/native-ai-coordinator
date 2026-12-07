import { FINISHED_GOAL_STATES } from '@native-ai/shared/browser';

import type { ApprovalSummary, ReadResults, TaskSummary } from '../shared/contracts.ts';
import { clockTime, PHASE_WORDS, plural, TASK_STATUS_WORDS } from './format.ts';

type Task = ReadResults['task'];

export interface StateClause {
  text: string;
  /** Amber for what needs the owner and a low turn budget, red for a failed step; neutral otherwise. */
  tone: 'attention' | 'failed' | 'neutral';
  /**
   * Where the clause's link goes: the decision, the planner's question (Answer), the unknown outcome's Check again,
   * or the discussion stopped at its round limit.
   */
  action?: 'approval' | 'question' | 'outcome' | 'discussion';
}

export interface StateLineModel {
  phase: string;
  clauses: StateClause[];
}

/** Below this share of its turn budget a task says how many turns are left. */
const LOW_BUDGET = 0.25;

function list(names: readonly string[]): string {
  return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/**
 * A task's state in one line, from its own read: its phase, then each thing it waits on its owner for, once and in
 * the task list's order, by who asks; with nothing waiting, the seats a stop still waits for, the seats waiting for a
 * native turn, or the seats whose step failed while it still matters (the task is neither finished nor being
 * stopped); and the turn budget once it runs low. A healthy task says its phase alone: main's headline is not repeated.
 */
export function stateLine(task: Task, approvals: readonly ApprovalSummary[]): StateLineModel {
  const { phase, headline } = task.progress.summary;
  const uncertain = task.team.members.find(({ activity }) => activity === 'uncertain')?.identity.displayName;
  const clauses: StateClause[] = task.progress.attention.map((need) => {
    const action = LINKS[need.kind];
    return { text: needSentence(need, task.taskId, approvals, { paused: headline, ...uncertain ? { uncertain } : {} }),
      tone: 'attention', ...action ? { action } : {} };
  });
  const named = (activity: string) => [...new Set(task.team.members.filter((member) => member.activity === activity)
    .map(({ identity }) => identity.displayName))];
  if (clauses.length === 0 && phase === 'stopping' && named('stopping').length > 0) {
    clauses.push({ text: `waiting for ${list(named('stopping'))} to stop`, tone: 'neutral' });
  }
  const waiting = named('waiting');
  if (clauses.length === 0 && phase === 'waiting' && waiting.length > 0) {
    clauses.push({ text: `${list(waiting)} ${waiting.length > 1 ? 'are' : 'is'} waiting for a free native turn`,
      tone: 'neutral' });
  }
  const { outOfUsageUntil } = task.progress.summary;
  if (clauses.length === 0 && phase === 'waiting' && outOfUsageUntil) {
    clauses.push({ text: `The planner is out of usage until ${clockTime(outOfUsageUntil)}`, tone: 'neutral' });
  }
  if (clauses.length === 0 && !FINISHED_GOAL_STATES.has(task.status) && phase !== 'stopping'
    && named('failed').length > 0) {
    const failed = named('failed');
    clauses.push({ text: `${list(failed.map((name) => `${name}'s`))} ${failed.length > 1 ? 'steps' : 'step'} failed`,
      tone: 'failed' });
  }
  const { remaining, limit } = task.progress.nativeTurnBudget;
  if (limit > 0 && remaining / limit < LOW_BUDGET) {
    clauses.push({ text: `${remaining} of ${plural(limit, 'turn')} left`, tone: 'attention' });
  }
  return { phase: PHASE_WORDS[phase], clauses };
}

type AttentionKind = TaskSummary['attention'][number]['kind'];

/** Where each thing a task waits on links in its state line; a pause has nothing to link to. */
const LINKS: Readonly<Record<AttentionKind, StateClause['action']>> = {
  approval: 'approval', question: 'question', outcome_unknown: 'outcome', paused: undefined,
};

/**
 * One thing a task waits on its owner for, in one sentence: the planner's request by the target it would send a step
 * to, the question, the unknown outcome by its seat where the caller knows it, or the pause in the caller's words.
 */
function needSentence({ kind, count }: TaskSummary['attention'][number], taskId: string,
  approvals: readonly ApprovalSummary[], { paused, uncertain }: { paused: string; uncertain?: string }): string {
  switch (kind) {
    case 'approval': {
      if (count > 1) return `${count} approvals need you`;
      const approval = approvals.find((item) => item.taskId === taskId && item.decision === 'pending');
      return approval?.target ? `The planner asks before sending a step to ${approval.target.displayName}`
        : 'An approval needs you';
    }
    case 'question': return 'The planner has a question for you';
    case 'outcome_unknown': return uncertain ? `${uncertain}'s outcome is unknown`
      : count > 1 ? `${count} outcomes are unknown` : 'An outcome is unknown';
    case 'paused': return paused;
  }
}

/** What a task waits on its owner for, named in a list of several. */
const NEEDS: Readonly<Record<AttentionKind, (count: number) => string>> = {
  approval: (count) => count > 1 ? `${count} approvals` : 'an approval',
  question: (count) => count > 1 ? `${count} questions` : 'a question',
  outcome_unknown: (count) => count > 1 ? `${count} unknown outcomes` : 'an unknown outcome',
  paused: () => 'a pause',
};

/**
 * What a task waits on its owner for, on one line of a task list that holds no task's team: the one thing in a
 * sentence, or how many things and which. Nothing while it waits on nothing.
 */
export function attentionLine(summary: TaskSummary, approvals: readonly ApprovalSummary[]): string | undefined {
  const { attention } = summary;
  const [first] = attention;
  if (!first) return undefined;
  if (attention.length > 1) {
    const total = attention.reduce((sum, { count }) => sum + count, 0);
    return `${total} things need you: ${list(attention.map(({ kind, count }) => NEEDS[kind](count)))}`;
  }
  return needSentence(first, summary.taskId, approvals, { paused: 'Paused until you look' });
}

/** A task list row's one word: Needs you while it waits on its owner, else its state unless it is working. */
export function taskWord(summary: TaskSummary): { text: string; tone: 'attention' | 'neutral' } | undefined {
  if (summary.attention.length > 0) return { text: 'Needs you', tone: 'attention' };
  if (summary.status === 'active') return undefined;
  return Object.hasOwn(TASK_STATUS_WORDS, summary.status)
    ? { text: TASK_STATUS_WORDS[summary.status as keyof typeof TASK_STATUS_WORDS], tone: 'neutral' } : undefined;
}
