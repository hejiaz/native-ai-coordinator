import type { GoalState } from '@native-ai/shared/browser';

import type {
  ApprovalSummary, ReadResults, TaskConversationItem, TaskProgressProjection, TeamActivity,
} from '../shared/contracts.ts';

/**
 * Every time, count, size, hash and state word the desktop and the phone show, in one place and without React. A state
 * word table holds one word per value its contract allows, and a tone table the colour of each word that has one; a
 * value no table names shows no word.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A revision hash as people read it: four characters each side, with no algorithm prefix. */
export function shortHash(hash: string | null | undefined): string | null {
  if (!hash) return null;
  const value = hash.replace(/^sha256:/, '');
  return value.includes('…') || value.length <= 10 ? value : `${value.slice(0, 4)}…${value.slice(-4)}`;
}

/** A feed's clock time, hours and minutes on a 24-hour clock, never seconds: 09:29. */
export function clockTime(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? ''
    : date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = (date: Date) => `${date.getDate()} ${MONTHS[date.getMonth()]}`;

/** The exact time, for a hint: 20 Sep 2026, 09:30. */
export function exactTime(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? '' : `${day(date)} ${date.getFullYear()}, ${clockTime(at)}`;
}

/** How long ago, while recent: just now, 5 min ago, 3 h ago, 2 d ago; after a week the date: 20 Sep. */
export function relativeTime(at: string, now: string): string {
  const elapsed = Date.parse(now) - Date.parse(at);
  if (!Number.isFinite(elapsed)) return '';
  if (elapsed < MINUTE) return 'just now';
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} min ago`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)} h ago`;
  if (elapsed < 7 * DAY) return `${Math.floor(elapsed / DAY)} d ago`;
  const date = new Date(at);
  return date.getFullYear() === new Date(now).getFullYear() ? day(date) : `${day(date)} ${date.getFullYear()}`;
}

/** A length of time in the one unit style countdowns and durations share: 42 s, 35 min, 1 h 5 min, 2 d 4 h. */
function span(ms: number): string {
  if (ms < MINUTE) {
    const seconds = ms / 1000;
    return `${Number(seconds.toFixed(seconds < 10 ? 1 : 0))} s`;
  }
  const minutes = Math.round(ms / MINUTE);
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
  const hours = Math.round(minutes / 60);
  return `${Math.floor(hours / 24)} d${hours % 24 ? ` ${hours % 24} h` : ''}`;
}

/** How long until `until`: in 2 d 4 h, in 1 h, in 35 min; undefined once it has passed or is unknown. */
export function countdown(until: string | null | undefined, now: string): string | undefined {
  const left = until ? Date.parse(until) - Date.parse(now) : Number.NaN;
  return left > 0 ? `in ${span(Math.max(left, MINUTE))}` : undefined;
}

/** A pairing code's remaining time: expires in 5 min, or expired. */
export function expiresIn(at: string, now: string): string {
  const left = countdown(at, now);
  return left ? `expires ${left}` : 'expired';
}

/** When something out of usage is back: back in 35 min, or that its reset passed and it waits for a check. */
export function backText(until: string, now: string): string {
  const left = countdown(until, now);
  return left ? `back ${left}` : 'reset time passed, awaiting recheck';
}

/** A count with its noun in the right number: 1 file, 2 files; never file(s). */
export function plural(count: number, noun: string, pluralNoun = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : pluralNoun}`;
}

/** A large count shortened: 940, 18.4k, 2.1M. */
export function compactCount(value: number): string {
  if (Math.abs(value) < 1_000) return String(value);
  const [scaled, unit] = Math.abs(value) < 1_000_000 ? [value / 1_000, 'k'] : [value / 1_000_000, 'M'];
  return `${Number(scaled.toFixed(Math.abs(scaled) < 100 ? 1 : 0))}${unit}`;
}

/** A size with its unit: 512 bytes, 84 KB, 2.5 MB. */
export function bytes(value: number): string {
  if (value < 1024) return plural(value, 'byte');
  const units = ['KB', 'MB', 'GB', 'TB'];
  let scaled = value / 1024;
  let unit = 0;
  while (scaled >= 1024 && unit < units.length - 1) { scaled /= 1024; unit += 1; }
  return `${Number(scaled.toFixed(scaled < 10 ? 1 : 0))} ${units[unit]}`;
}

/** A duration with its unit: 0.4 s, 9.4 s, 42 s, 3 min, 1 h 5 min, 2 d 1 h. */
export function duration(ms: number): string {
  return span(ms);
}

/** How a state word is coloured: teal while it moves, amber when it needs the owner, green once done, red if failed. */
export type Tone = 'moving' | 'attention' | 'done' | 'failed' | 'neutral';

/** The tone `tones` gives `value`; a value it does not list reads neutral. */
export function toneOf(tones: Readonly<Record<string, Tone>>, value: string): Tone {
  return Object.hasOwn(tones, value) ? tones[value]! : 'neutral';
}

type Phase = TaskProgressProjection['summary']['phase'];
type Delivery = Extract<TaskConversationItem, { kind: 'user_instruction' }>['delivery'];
type Relevance = Extract<TaskConversationItem, { kind: 'native_outcome' }>['relevance'];
type SideQuestionState = Extract<TaskConversationItem, { kind: 'side_question' }>['state'];

/** A task's goal state, as the task list names it. */
export const TASK_STATUS_WORDS: Readonly<Record<GoalState, string>> = {
  active: 'Working', paused: 'Paused', stopped: 'Stopped', completed: 'Finished',
};

/** A task's phase, the first word of its state line. */
export const PHASE_WORDS: Readonly<Record<Phase, string>> = {
  planning: 'Planning', queued: 'Queued', working: 'Working', waiting: 'Waiting', collecting: 'Collecting results',
  reply_ready: 'Answer ready', recovering: 'Recovering', paused: 'Paused', stopping: 'Stopping…', stopped: 'Stopped',
  completed: 'Finished',
};

/** A seat's activity, from recorded session and attempt state. */
export const ACTIVITY_WORDS: Readonly<Record<TeamActivity, string>> = {
  planning: 'Planning…', working: 'Working…', uncertain: 'Outcome unknown', idle: 'Idle', disconnected: 'Disconnected',
  closed: 'Closed', waiting: 'Waiting for a turn', stopping: 'Stopping…', stopped: 'Stopped', done: 'Finished',
  failed: 'Failed',
};

export const ACTIVITY_TONES: Readonly<Partial<Record<TeamActivity, Tone>>> = {
  planning: 'moving', working: 'moving', uncertain: 'attention', disconnected: 'failed', failed: 'failed', done: 'done',
};

/** A seat's state word. Its objective describes the work itself. */
export function activityWord(activity: TeamActivity): string {
  return ACTIVITY_WORDS[activity];
}

/** How long a working seat's turn has run since `startedAt`, a minute at least: Working · 41 min. */
export function workingFor(startedAt: string, now: string): string {
  const ran = span(Math.max(Date.parse(now) - Date.parse(startedAt), MINUTE));
  return `${activityWord('working').replace(/…$/, '')} · ${ran}`;
}

/** A step's state: its assignment's, or a cancel step's request. */
export const STEP_STATE_WORDS: Readonly<Record<string, string>> = {
  queued: 'Queued', running: 'Working…', blocked: 'Blocked', candidate_ready: 'Answer ready', partial: 'Partly done',
  needs_review: 'Needs review', completed: 'Finished', cancelled: 'Cancelled', failed: 'Failed',
  requested: 'Cancel requested', refused: 'Refused', denied: 'Denied',
};

export const STEP_STATE_TONES: Readonly<Record<string, Tone>> = {
  running: 'moving', completed: 'done', failed: 'failed',
};

/** A step's state word; a running step says what it is doing, as its seat does. */
export function stepWord(status: string): string | undefined {
  return status === 'running' ? activityWord('working') : wordFor(STEP_STATE_WORDS, status);
}

/** What the planner looks again on, by the trigger's kind (the part before its colon). */
export const RECONSIDER_WORDS: Readonly<Record<string, string>> = {
  attempt_terminal: 'A turn ends', instruction_revision_changed: 'You change the instructions',
  task_stopped: 'You stop the task',
};

/** What kind of reply an answer with no named product is. */
export const ATTRIBUTION_WORDS: Readonly<Record<
  'native_answer' | 'progress_report' | 'requested_synthesis', string
>> = {
  native_answer: 'Answer', progress_report: 'Progress report', requested_synthesis: 'Combined answer',
};

/** Where an instruction went, naming the product that holds it when one does. */
export function deliveryWords(delivery: Delivery, product = 'the session'): string {
  switch (delivery) {
    case 'future_routing': return 'The planner will use this for the next step';
    case 'used_for_routing': return 'Used by the planner';
    case 'queued_for_native_turn': return `Queued for ${product}'s next turn`;
    case 'delivered_as_new_turn': return `Sent to ${product}`;
    case 'delivery_unknown': return `Not sure it reached ${product}`;
  }
}

/** How a step went, as its outcome reports it. */
export const OUTCOME_WORDS: Readonly<Record<string, string>> = {
  completed: 'Done', candidate_ready: 'Ready to review', partial: 'Incomplete', blocked: 'Blocked',
  needs_review: 'Needs review', cancelled: 'Cancelled',
};

/** An answer's relevance to the current instruction; current and incorporated answers say nothing. */
export const RELEVANCE_WORDS: Readonly<Record<Relevance, string | null>> = {
  current: null, incorporated: null, late: 'Late', superseded: 'Answers an earlier instruction',
};

/** A question asked of one session, where it stands. */
export const SIDE_QUESTION_WORDS: Readonly<Record<SideQuestionState, string>> = {
  queued: 'Waiting to be asked', started: 'Asked', acknowledged: 'Received', answered: 'Answered',
  unknown: 'Not sure it arrived', failed: 'Could not ask', superseded: 'Replaced by a later question',
  cancelled: 'Cancelled',
};

/** An approval's decision. */
export function approvalWords(decision: ApprovalSummary['decision']): string {
  switch (decision) {
    case 'pending': return 'Waiting';
    case 'approved': return 'Allowed once';
    case 'denied': return 'Denied';
    case 'expired': return 'Expired';
  }
}

/** An account, by its latest check: connected, or signed out and needing its owner to sign in again. */
export const ACCOUNT_WORDS: Readonly<Record<'connected' | 'not_connected', string>> = {
  connected: 'Connected', not_connected: 'Needs sign-in',
};

export const ACCOUNT_TONES: Readonly<Record<string, Tone>> = { connected: 'done', not_connected: 'attention' };

/** A browser account while the extension is not connected: its latest check may be out of date. */
export const CANT_CHECK_WORD = 'Can\'t check now';

/** What the planner does with an account whose allowance is not reported. */
export const UNKNOWN_ALLOWANCE_WORDS: Readonly<Record<'allow_with_local_budget' | 'require_known', string>> = {
  allow_with_local_budget: 'Use it within the task\'s own limits', require_known: 'Skip it until it is reported',
};

/** How a product's terms read for personal automation; a route its terms allow says nothing. */
export const TERMS_WORDS: Readonly<Record<'compatible' | 'ambiguous' | 'incompatible', string | null>> = {
  incompatible: 'Conflicts with terms', ambiguous: 'Unclear', compatible: null,
};

export const TERMS_TONES: Readonly<Record<string, Tone>> = { incompatible: 'attention' };

/** How an account signs in. */
export const METHOD_WORDS: Readonly<Record<'browser' | 'official_client', string>> = {
  browser: 'In the browser', official_client: 'Official app',
};

/** How an account is paid for; an unknown basis says nothing. */
export const BILLING_WORDS: Readonly<Record<string, string>> = {
  subscription: 'On your subscription', api: 'Billed per use',
};

/** An allowance's freshness; a fresh one says nothing, and a spent one reads Out of usage instead. */
export const ALLOWANCE_WORDS: Readonly<Record<ReadResults['subscription_resources']['items'][number]['state'],
  string | null>> = {
  fresh: null, stale: 'Out of date', unknown: 'Not checked yet',
};

/** Where an allowance figure came from. */
export const ALLOWANCE_SOURCE_WORDS: Readonly<Record<string, string>> = {
  native_control_protocol: 'reported by the app', provider_usage_ui: 'read from the usage page',
  completion_metadata: 'read from the last answer', local_ledger: 'counted on this computer',
};

/** Whether a file a seat received is still the file's version; a current one says nothing. */
export const PIN_WORDS: Readonly<Record<'current' | 'stale' | 'unknown', string | null>> = {
  current: null, stale: 'older version', unknown: 'version not known',
};

/** A file's readiness. */
export const READINESS_WORDS: Readonly<Record<'writing' | 'ready' | 'superseded' | 'unavailable', string>> = {
  writing: 'Writing…', ready: 'Ready', superseded: 'Older version', unavailable: 'Unavailable',
};

export const READINESS_TONES: Readonly<Record<string, Tone>> = { writing: 'moving' };

/** A local job. */
export const JOB_WORDS: Readonly<Record<
  'starting' | 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'orphaned', string
>> = {
  starting: 'Starting…', running: 'Running…', cancelling: 'Stopping…', succeeded: 'Finished', failed: 'Failed',
  cancelled: 'Stopped', timed_out: 'Timed out', orphaned: 'May still be running',
};

export const JOB_TONES: Readonly<Record<string, Tone>> = {
  starting: 'moving', running: 'moving', cancelling: 'moving', succeeded: 'done', failed: 'failed', timed_out: 'failed',
};

/** A step's separate working copy. */
export const WORKTREE_WORDS: Readonly<Record<
  'active' | 'integrating' | 'integrated' | 'cleanup_blocked' | 'removing' | 'removed', string
>> = {
  active: 'In use', integrating: 'Merging…', integrated: 'Merged', cleanup_blocked: 'Cleanup blocked',
  removing: 'Removing…', removed: 'Removed',
};

export const WORKTREE_TONES: Readonly<Record<string, Tone>> = {
  integrating: 'moving', integrated: 'done', removing: 'moving',
};

/** Phone access. */
export const REMOTE_WORDS: Readonly<Record<'stopped' | 'running' | 'failed', string>> = {
  stopped: 'Off', running: 'On', failed: 'Could not start',
};

export const REMOTE_TONES: Readonly<Record<string, Tone>> = { running: 'done', failed: 'failed' };

/** The app's own update. */
export const UPDATE_WORDS: Readonly<Record<'disabled' | 'idle' | 'ready' | 'deferred' | 'installing', string>> = {
  disabled: 'Updates off', idle: 'Up to date', ready: 'Update ready', deferred: 'Update deferred',
  installing: 'Installing…',
};

export const UPDATE_TONES: Readonly<Record<string, Tone>> = { ready: 'moving', installing: 'moving' };

/** Whether the app's diagnostic log is being written. */
export const DIAGNOSTICS_WORDS: Readonly<Record<'healthy' | 'failed', string>> = {
  healthy: 'Writing normally', failed: 'Writes failing',
};

export const DIAGNOSTICS_TONES: Readonly<Record<string, Tone>> = { healthy: 'done', failed: 'failed' };

/** What a deletion covers. */
export const SCOPE_WORDS: Readonly<Record<'application_records' | 'generated_files' | 'provider_content', string>> = {
  application_records: 'App records', generated_files: 'Generated files',
  provider_content: 'Content in the providers\' apps',
};

/** What a native operation lets the planner ask of a product. */
export const OPERATION_WORDS: Readonly<Record<string, string>> = {
  connect: 'Connect an account', create: 'Start a new chat', attach: 'Open an existing chat',
  select_model_effort: 'Choose the model and effort', workspace_write: 'Write files in the workspace folder',
  submit: 'Send a turn', observe: 'Watch a turn', collect: 'Collect answers',
  activate_idle_turn: 'Wake an idle chat', reopen_closed_session: 'Reopen a closed chat', cancel: 'Cancel a turn',
  native_data_access: 'Use connected data', usage_telemetry: 'Report usage',
  subscription_resources: 'Report the allowance',
};

/** The word for a value in `table`; a value the table does not name, or names as silent, has none. */
export function wordFor(table: Readonly<Record<string, string | null>>, value: string): string | undefined {
  return Object.hasOwn(table, value) ? table[value] ?? undefined : undefined;
}
