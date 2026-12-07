import { FINISHED_GOAL_STATES } from '@native-ai/shared/browser';

import type { Lifecycle, ReadResults, TeamActivity, TeamEvent, TeamMember } from '../../../shared/contracts.ts';
import { AT_WORK } from '../../../shared/contracts/team.ts';
import { allowanceLine, allowanceView } from '../../allowance.ts';
import { backText } from '../../format.ts';
import { modelLabel, namesAccount, targetRow, type TargetRow } from '../../target-display.ts';
import { cardCapacity, stageForm, type StageForm } from './stage-layout.ts';

type Task = ReadResults['task'];
type Team = Task['team'];
type Resource = ReadResults['subscription_resources']['items'][number];
type Session = ReadResults['task']['sessions'][number];

export interface StageSeat {
  sessionId: string;
  role: TeamMember['role'];
  displayName: string;
  providerId: string;
  model: string;
  accountAlias?: string;
  activity: TeamActivity;
  objective?: string;
  /** When its current step began. */
  since?: string;
  /** When the turn it is taking began, as main records it: a worker's from its send. Live only. */
  turnStartedAt?: string;
  /** When it joined the task: its earliest recorded work. */
  joinedAt: string;
  completed: number;
  active: number;
  /** The files this seat works from an older version of: live, or by the replayed moment where records prove it. */
  staleInputs: string[];
}

export interface StageFile {
  artifactId: string;
  name: string;
  path: string;
  userSupplied: boolean;
  /** Its recorded readiness: ready, writing or unavailable. */
  readiness: string;
  /** The seat that made it, when a seat did. */
  producer: string | null;
  /** When it was made, when that was recorded. */
  at: string | null;
  /** A folder the page lists as one entry: how many files it holds (`file-groups.ts`). */
  count?: number;
}

/** One hand-off between a seat and a file: the seat made it, or read an exact version of it. */
export interface StageEdge {
  id: string;
  seat: string;
  file: string;
  kind: 'made' | 'read';
  /** It read a version that is no longer the file's, live or by the replayed moment (`staleBy`). */
  stale: boolean;
}

export interface StageView {
  planner?: StageSeat;
  seats: StageSeat[];
  waiting: Team['waiting'];
  files: StageFile[];
  edges: StageEdge[];
  /** The replay position's event, when replaying. */
  event?: TeamEvent;
  /** Rebuilt from the records of an earlier moment. */
  past: boolean;
}

/** A seat at work or stopping its turn. */
const moving = (activity: TeamActivity) => AT_WORK.has(activity) || activity === 'stopping';
/** What stands for the planner before it has chosen the first step, on the desktop and the phone. */
export const CHOOSING = 'Choosing the first step…';

/**
 * What the planner's pill says in place of its activity: a question it asks the owner, a chat that is not the chosen
 * planner, Waiting while the task waits on the owner for something the planner holds (its own request to send a step, a
 * discussion at its round limit, an outcome nobody knows), or nothing while it idles as its team works or once the task
 * is over.
 */
export type PlannerWord = 'question' | 'pinned' | 'waiting' | 'silent';

/**
 * The planner's word, for the desktop's pill and the phone's roster alike, from the task, the stage drawn, what the
 * task waits on its owner for (its summary's attention kinds) and its pending approvals. Replayed, it has none: what it
 * asked of its owner is live, and its state then is not kept.
 */
export function plannerWord(task: Task, view: StageView, attention: ReadonlySet<string>, live: boolean,
  approvals: readonly unknown[] = []): PlannerWord | undefined {
  if (!live) return undefined;
  const idle = view.planner?.activity === 'idle';
  if (attention.has('question')) return 'question';
  if (task.planning.planner?.pinnedUnavailable) return 'pinned';
  if (!idle) return undefined;
  if (FINISHED_GOAL_STATES.has(task.status)) return 'silent';
  if (approvals.length > 0 || attention.has('outcome_unknown')) return 'waiting';
  return view.seats.some(({ activity }) => moving(activity)) ? 'silent' : undefined;
}
/** Seats in the order of what they ask of the owner: an unknown outcome, a failure, then the work. */
const SEAT_ORDER: Record<TeamActivity, number> = {
  uncertain: 0, failed: 1, disconnected: 1, working: 2, planning: 2, stopping: 2, waiting: 3, idle: 4, done: 4,
  stopped: 4, closed: 5,
};

/** The lifecycle of a seat's current assignment, from its session's summary, which keeps every assignment. */
export function seatLifecycle(member: TeamMember | undefined, session: Session | undefined): Lifecycle | undefined {
  const current = member?.current?.assignmentId;
  return current === undefined ? undefined
    : session?.assignments.find(({ assignmentId }) => assignmentId === current)?.lifecycle;
}

export function baseName(path: string): string {
  return path.split('/').filter(Boolean).at(-1) ?? path;
}

/**
 * Whether a hand-off was of an older version by `moment` (live when absent): main says it is now, and that the file's
 * newer version was recorded by then. Without that time replay says nothing; versions are not rebuilt.
 */
function staleBy(handoff: Team['handoffs'][number], moment?: string): boolean {
  if (handoff.state !== 'stale') return false;
  return moment === undefined || (handoff.newerRecordedAt !== undefined && handoff.newerRecordedAt <= moment);
}

function seat(member: TeamMember, team: Team, handoffs: Team['handoffs'] = team.handoffs, moment?: string):
  StageSeat {
  const { identity } = member;
  const visible = team.members.map((other) => other.identity);
  return {
    sessionId: member.sessionId,
    role: member.role,
    displayName: identity.displayName,
    providerId: identity.providerId,
    model: modelLabel(identity),
    ...(identity.accountAlias && namesAccount(identity, { visible }) ? { accountAlias: identity.accountAlias } : {}),
    activity: member.activity,
    joinedAt: member.joinedAt,
    ...(member.current ? { objective: member.current.objective,
      since: member.current.since } : {}),
    ...(member.turnStartedAt ? { turnStartedAt: member.turnStartedAt } : {}),
    completed: member.assignments.completed,
    active: member.assignments.active,
    staleInputs: [...new Set(handoffs.filter((handoff) => handoff.toSessionId === member.sessionId
      && staleBy(handoff, moment)).map(({ label }) => baseName(label)))],
  };
}

/** The task's files: what its seats made, then each other file a seat was handed, once each. */
export function stageFiles(team: Team, include: (artifactId: string) => boolean): StageFile[] {
  const files = new Map<string, StageFile>();
  for (const output of team.outputs) {
    if (!include(output.artifactId)) continue;
    files.set(output.artifactId, {
      artifactId: output.artifactId, name: baseName(output.label), path: output.label,
      userSupplied: output.userSupplied, readiness: output.readiness, producer: output.producerSessionId,
      at: output.at,
    });
  }
  for (const handoff of team.handoffs) {
    if (files.has(handoff.artifactId) || !include(handoff.artifactId)) continue;
    files.set(handoff.artifactId, {
      artifactId: handoff.artifactId, name: baseName(handoff.label), path: handoff.label,
      userSupplied: handoff.fromSessionId === null, readiness: 'ready', producer: handoff.fromSessionId, at: null,
    });
  }
  return [...files.values()];
}

function edgesFor(team: Team, seats: readonly StageSeat[], files: readonly StageFile[], handoffs: Team['handoffs'],
  moment?: string): StageEdge[] {
  const seated = new Set(seats.map(({ sessionId }) => sessionId));
  const shown = new Set(files.map(({ artifactId }) => artifactId));
  const edges: StageEdge[] = [];
  for (const output of team.outputs) {
    if (!output.producerSessionId || !seated.has(output.producerSessionId) || !shown.has(output.artifactId)) continue;
    edges.push({ id: `made:${output.artifactId}`, seat: output.producerSessionId, file: output.artifactId,
      kind: 'made', stale: false });
  }
  for (const handoff of handoffs) {
    if (!seated.has(handoff.toSessionId) || !shown.has(handoff.artifactId)) continue;
    edges.push({ id: `read:${handoff.toAssignmentId}:${handoff.artifactId}`, seat: handoff.toSessionId,
      file: handoff.artifactId, kind: 'read', stale: staleBy(handoff, moment) });
  }
  return edges;
}

/** What a seat asks of the owner first; seats that ask the same stand in the order they joined the task. */
const bySeatOrder = (left: StageSeat, right: StageSeat) =>
  SEAT_ORDER[left.activity] - SEAT_ORDER[right.activity] || left.joinedAt.localeCompare(right.joinedAt);

/**
 * Whether a file is being written now: its readiness says so and the seat that makes it is still at work. A maker asked
 * to stop will not finish it, so its file reads incomplete while the stop is acknowledged.
 */
export function writingNow(file: StageFile, view: StageView): boolean {
  const maker = view.seats.find(({ sessionId }) => sessionId === file.producer);
  return file.readiness === 'writing' && maker !== undefined && AT_WORK.has(maker.activity);
}

/** The stage as recorded now. */
export function liveStage(team: Team): StageView {
  const plannerMember = team.members.find(({ role }) => role === 'planner');
  const planner = plannerMember ? seat(plannerMember, team) : undefined;
  const seats = team.members.filter(({ role }) => role === 'worker').map((member) => seat(member, team))
    .sort(bySeatOrder);
  const files = stageFiles(team, () => true);
  return { ...(planner ? { planner } : {}), seats, waiting: team.waiting, files,
    edges: edgesFor(team, seats, files, team.handoffs), past: false };
}

/**
 * The stage reconstructed from the first `position + 1` timeline events: the seats, files and hand-offs they name and
 * the steps each seat finished, each hand-off stale only once main records its file's newer version by then. What a seat
 * was doing and the steps it had open are main's derivation, which keeps no history: a replayed seat carries idle with
 * none open, which the views do not show, and the event the stage narrates says what happened then. Nothing live is
 * carried over.
 */
export function replayStage(team: Team, position: number): StageView {
  const events = team.timeline.slice(0, Math.max(0, position) + 1);
  const event = events.at(-1);
  const members = new Map(team.members.map((member) => [member.sessionId, member]));
  const state = new Map<string, Pick<StageSeat, 'objective'> & { completed: number }>();
  const artifacts = new Set<string>();
  const handedOff = new Set<string>();
  for (const item of events) {
    if (item.artifactId) artifacts.add(item.artifactId);
    if (item.kind === 'handed_off' && item.assignmentId && item.artifactId) {
      handedOff.add(`${item.assignmentId}\u0000${item.artifactId}`);
    }
    if (!item.sessionId || !members.has(item.sessionId)) continue;
    const next = { ...state.get(item.sessionId) ?? { completed: 0 } };
    if (item.kind === 'assigned') next.objective = item.summary;
    else if (item.kind === 'finished') next.completed += 1;
    state.set(item.sessionId, next);
  }
  const handoffs = team.handoffs.filter(({ toAssignmentId, artifactId }) =>
    handedOff.has(`${toAssignmentId}\u0000${artifactId}`));
  const moment = event?.at ?? '';
  const reconstruct = (member: TeamMember): StageSeat => {
    const recorded = state.get(member.sessionId);
    const { since: _since, turnStartedAt: _turn, ...base } = seat(member, team, handoffs, moment);
    return {
      ...base,
      activity: 'idle',
      completed: recorded?.completed ?? 0,
      active: 0,
      ...(recorded?.objective ? { objective: recorded.objective } : {}),
    };
  };
  const plannerMember = team.members.find(({ role }) => role === 'planner');
  const planner = plannerMember ? reconstruct(plannerMember) : undefined;
  const seats = team.members
    .filter(({ role, sessionId }) => role === 'worker' && state.has(sessionId))
    .map(reconstruct).sort(bySeatOrder);
  const files = stageFiles(team, (artifactId) => artifacts.has(artifactId));
  const waiting = team.waiting.filter(({ since }) => event !== undefined && since <= event.at);
  return {
    ...(planner ? { planner } : {}), seats, waiting, files,
    edges: edgesFor(team, seats, files, handoffs, moment), past: true,
    ...(event ? { event } : {}),
  };
}

/** Whether a turn begun at `startedAt` has run four fifths of the longest turn, `limitMinutes`, by `now`. */
export function nearTurnLimit(startedAt: string, limitMinutes: number, now: string): boolean {
  return Date.parse(now) - Date.parse(startedAt) >= 0.8 * limitMinutes * 60_000;
}

/** Finished, idle and stopped seats step back into chips when more seats exist than cards fit. */
const SETTLED: ReadonlySet<TeamActivity> = new Set(['idle', 'done', 'stopped']);

/**
 * Which seats keep cards: all of them while `capacity` cards fit; otherwise the engaged ones, with finished, idle and
 * stopped ones stepping back into chips. Closed seats always fold away.
 */
export function stageSplit(seats: readonly StageSeat[], capacity: number):
  { cards: StageSeat[]; chips: StageSeat[]; closed: StageSeat[] } {
  const closed = seats.filter(({ activity }) => activity === 'closed');
  const open = seats.filter(({ activity }) => activity !== 'closed');
  if (open.length <= capacity) return { cards: open, chips: [], closed };
  const engaged = (item: StageSeat) => !SETTLED.has(item.activity);
  const cards = open.filter(engaged);
  return cards.length === 0 ? { cards: open, chips: [], closed }
    : { cards, chips: open.filter((item) => !engaged(item)), closed };
}

/** What the stage measured of itself: the canvas, the width inside the stage, and the gap between cards. */
export interface StageMeasure { canvas: number; inner: number; gap: number }

/**
 * The stage's form and which seats keep a place on it, decided from the cards the split keeps: cards while each of them
 * gets 200 px and the canvas keeps 720 px, else rows. Before the stage is measured it draws cards, four across.
 */
export function stageFit(seats: readonly StageSeat[], measure: StageMeasure | undefined, previous?: StageForm):
  { form: StageForm; split: ReturnType<typeof stageSplit> } {
  const split = stageSplit(seats, measure ? cardCapacity(measure.inner, measure.gap) : 4);
  if (!measure) return { form: previous ?? 'cards', split };
  return { form: stageForm({ ...measure, cards: Math.max(split.cards.length, 1) }, previous), split };
}

/**
 * The newest event the screen does not already show: a step still waiting for its turn and a failure its seat still
 * shows are on its card, and a file an answer in the thread carries is there.
 */
export function latestUnseen(team: Team, view: StageView, threadFiles: ReadonlySet<string> = new Set()):
  TeamEvent | undefined {
  const activity = (sessionId: string | null) => view.seats.find((item) => item.sessionId === sessionId)?.activity;
  return [...team.timeline].reverse().find(({ kind, sessionId, artifactId }) =>
    !(kind === 'assigned' && activity(sessionId) === 'waiting')
    && !(kind === 'failed' && activity(sessionId) === 'failed')
    && !(kind === 'produced' && artifactId !== undefined && threadFiles.has(artifactId)));
}

/**
 * The allowance worth naming in the stage foot: a product off the team main held back at the planner's last decision,
 * by when main says it returns, then an offered one out of date. A product on the team is never named, and a healthy
 * one is silent; the Available panel gives main's reason.
 */
export function promotedAllowance(team: Team, resources: readonly Resource[], now: string): string | undefined {
  // A seat that closed is still on the team, though the planner may offer its target again.
  const members = new Set(team.members.map(({ identity }) => identity.targetId));
  const off = team.roster.filter(({ status, identity }) => status !== 'seated' && !members.has(identity.targetId));
  const notes = off.flatMap(({ identity, status, until }) => {
    const name = identity.displayName;
    if (status === 'unavailable') return until ? [{ rank: 0, text: `${name} ${backText(until, now)}` }] : [];
    const resource = resources.find(({ targets }) => targets.some(({ targetId }) => targetId === identity.targetId));
    return resource?.state === 'stale' ? [{ rank: 1, text: `${name} out of date` }] : [];
  });
  return notes.sort((left, right) => left.rank - right.rank)[0]?.text;
}

/**
 * One recorded event in words, the product that acted first, so a sentence cut short keeps its name whole. `brief`
 * leaves out a step's objective, which the seat's card already says, as the stage foot does; Activity and the replay
 * narration say it.
 */
export function eventSentence(event: TeamEvent, team: Team, brief = false): string {
  const name = event.sessionId
    ? team.members.find(({ sessionId }) => sessionId === event.sessionId)?.identity.displayName ?? 'A seat'
    : 'The planner';
  switch (event.kind) {
    case 'assigned': return event.sessionId
      ? `${name} began working${brief ? '' : `: ${event.summary}`}` : `Queued ${event.summary}`;
    case 'handed_off': return `${name} received ${baseName(event.summary)}`;
    case 'produced': return `${name} produced ${baseName(event.summary)}`;
    case 'finished': return `${name} finished ${event.summary}`;
    case 'failed': return `${name} could not finish ${event.summary}`;
    case 'cancelled': return `Cancelled ${event.summary}`;
  }
}

export interface BenchEntry {
  targetId: string;
  providerId: string;
  /** The target row, its note the allowance or when an unavailable target returns. */
  row: TargetRow;
  status: 'offered' | 'unavailable';
  tone: 'ok' | 'warning' | 'muted';
}

/**
 * Targets the planner could use but has not seated: an offered one joined to the exact account's reported allowance,
 * an unavailable one with main's reason and when it returns, as of the planner's last decision.
 */
export function benchEntries(
  team: Team, resources: readonly Resource[], now: string, accounts?: ReadonlyMap<string, string>,
): BenchEntry[] {
  return team.roster.filter(({ status }) => status !== 'seated').map(({ identity, status, reason, until }) => {
    if (status !== 'unavailable') {
      return allowanceEntry(identity,
        resources.find(({ targets }) => targets.some(({ targetId }) => targetId === identity.targetId)), now, accounts);
    }
    const said = reason ? reason.charAt(0).toUpperCase() + reason.slice(1) : 'Unavailable';
    const note = `${said}${until ? ` · ${backText(until, now)}` : ''}`;
    return { targetId: identity.targetId, providerId: identity.providerId, status: 'unavailable' as const,
      tone: 'muted' as const, row: targetRow(identity, { note, ...(accounts ? { accounts } : {}) }) };
  });
}

/** The task's own planner and seats, open ones only, each joined to its exact account's reported allowance. */
export function seatedEntries(
  team: Team, resources: readonly Resource[], now: string, accounts?: ReadonlyMap<string, string>,
): BenchEntry[] {
  return [...team.members].sort((left, right) => Number(right.role === 'planner') - Number(left.role === 'planner'))
    .filter(({ activity }) => activity !== 'closed').map(({ identity }) => allowanceEntry(identity,
      resources.find(({ targets }) => targets.some(({ targetId }) => targetId === identity.targetId)), now, accounts));
}

function allowanceEntry(identity: TeamMember['identity'], resource: Resource | undefined, now: string,
  accounts: ReadonlyMap<string, string> | undefined): BenchEntry {
  const base = { targetId: identity.targetId, providerId: identity.providerId, status: 'offered' as const };
  const row = (note: string) => targetRow(identity, { note, ...(accounts ? { accounts } : {}) });
  if (!resource) return { ...base, tone: 'muted', row: row('Not checked yet') };
  const allowance = allowanceView(resource, now, accounts);
  // Out of date reads in amber; out of usage, like any other state, is neutral.
  const tone = resource.spent ? 'muted' : resource.state === 'stale' ? 'warning' : allowance.state ? 'muted' : 'ok';
  return { ...base, tone, row: row(allowanceLine(allowance)) };
}
