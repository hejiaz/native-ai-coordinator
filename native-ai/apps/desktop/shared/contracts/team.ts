import { bool, oneOf, record, timestamp, v } from '@native-ai/shared/browser';

import { count, items, providerNamedId, prose, recordId } from './fields.ts';
import { SeatIdentity } from './read-summaries.ts';

/** What a seat is doing right now, derived only from recorded session and attempt state. */
export const TEAM_ACTIVITIES = [
  'planning', 'working', 'uncertain', 'idle', 'disconnected', 'closed',
  /** Its step is queued in an active task and no turn of the task holds it: it waits for a native turn. */
  'waiting',
  /** Its latest turn was asked to stop, and the product has not acknowledged it yet. */
  'stopping',
  /** The product acknowledged the stop, or the turn had already ended. */
  'stopped',
  /** Nothing is running, and its latest assignment completed. */
  'done',
  /** Nothing is running, and its latest assignment failed. */
  'failed',
] as const;
export type TeamActivity = (typeof TEAM_ACTIVITIES)[number];
/** A seat at work on its turn, not asked to stop. */
export const AT_WORK: ReadonlySet<TeamActivity> = new Set(['planning', 'working']);
/** A seat whose turn is under way and not asked to stop: at work, or its outcome unknown. */
export const TURN_UNDER_WAY: ReadonlySet<TeamActivity> = new Set([...AT_WORK, 'uncertain']);

/** One native session taking part in the task: the planner chat or a worker. */
export const TeamMember = record({
  sessionId: recordId(),
  identity: SeatIdentity,
  role: oneOf(['planner', 'worker']),
  activity: oneOf(TEAM_ACTIVITIES),
  /** The newest unfinished assignment, else the newest assignment this seat held. */
  current: v.optional(record({
    assignmentId: recordId(), objective: prose(), state: prose(), since: timestamp(),
  })),
  assignments: record({ total: count(), active: count(), completed: count() }),
  /** Earliest recorded work on this seat. */
  joinedAt: timestamp(),
  /**
   * When the turn it is taking began: on the planner, its router turn; on a worker, the send of this task's turn, the
   * moment the longest-turn limit counts from. Absent once no such turn holds the seat.
   */
  turnStartedAt: v.optional(timestamp()),
});
export type TeamMember = v.InferOutput<typeof TeamMember>;

/** A file or native result recorded in the task, with who produced it. */
export const TeamOutput = record({
  artifactId: recordId(),
  label: prose(),
  revisionHash: v.nullable(prose()),
  readiness: prose(),
  producerSessionId: v.nullable(recordId()),
  producerAssignmentId: v.nullable(recordId()),
  userSupplied: bool(),
  at: v.nullable(timestamp()),
});
export type TeamOutput = v.InferOutput<typeof TeamOutput>;

/** One exact artifact revision pinned as input to an assignment. */
export const TeamHandoff = record({
  artifactId: recordId(),
  label: prose(),
  revisionHash: prose(),
  /** Null when the input was supplied by the user rather than produced by a seat. */
  fromSessionId: v.nullable(recordId()),
  toSessionId: recordId(),
  toAssignmentId: recordId(),
  purpose: prose(),
  /** Whether the pinned revision is still the artifact's recorded revision. */
  state: oneOf(['current', 'stale', 'unknown']),
  at: timestamp(),
  /**
   * On a stale hand-off, when the file's current version was recorded: by then the version handed off was no longer
   * the file's. Absent where that version records no time.
   */
  newerRecordedAt: v.optional(timestamp()),
});
export type TeamHandoff = v.InferOutput<typeof TeamHandoff>;

export const TEAM_EVENT_KINDS = [
  'assigned', 'handed_off', 'produced', 'finished', 'failed', 'cancelled',
] as const;
export type TeamEventKind = (typeof TEAM_EVENT_KINDS)[number];

export const TeamEvent = record({
  at: timestamp(),
  kind: oneOf(TEAM_EVENT_KINDS),
  sessionId: v.nullable(recordId()),
  assignmentId: v.optional(recordId()),
  artifactId: v.optional(recordId()),
  summary: prose(),
});
export type TeamEvent = v.InferOutput<typeof TeamEvent>;

/** A target the planner was shown in its latest decision, seated or not. */
export const TeamRosterEntry = record({
  identity: SeatIdentity,
  /** Known for an offered target; the router is shown an unavailable one's account, mode, model and effort only. */
  surfaceId: v.optional(providerNamedId()),
  status: oneOf(['seated', 'offered', 'unavailable']),
  reason: v.optional(prose()),
  until: v.optional(timestamp()),
});
export type TeamRosterEntry = v.InferOutput<typeof TeamRosterEntry>;

export const TaskTeamProjection = record({
  members: items(TeamMember),
  /** Unfinished assignments that are not yet bound to a native session. */
  waiting: items(record({ assignmentId: recordId(), objective: prose(), since: timestamp() })),
  outputs: items(TeamOutput),
  handoffs: items(TeamHandoff),
  /** Oldest first; reconstructed from records, not a recording of the screen. */
  timeline: items(TeamEvent),
  timelineTruncated: bool(),
  roster: items(TeamRosterEntry),
});
export type TaskTeamProjection = v.InferOutput<typeof TaskTeamProjection>;