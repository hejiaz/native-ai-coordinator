import { NATIVE_OPERATIONS } from '../types.ts';
import { exactly, int, oneOf, record, text, texts, timestamp, v } from '../schema.ts';
import { SurfaceKey } from './target.ts';

/** A list of ids a provider names or built from them (models, efforts, surfaces, targets), of any length. */
const PROVIDER_NAMED = { maxItems: 64, unique: true };
const LIST = { ...PROVIDER_NAMED, maxLength: 512 };

/** Provider-neutral task narrowing. Pins only narrow catalog/policy eligibility. */
export const TaskConstraints = record({
  requiredOps: v.optional(v.pipe(
    v.array(oneOf(NATIVE_OPERATIONS), 'must be an array'),
    v.check((values) => values.length <= LIST.maxItems, `must have at most ${LIST.maxItems} entries`),
    v.check((values) => new Set(values).size === values.length, 'must not repeat a value'),
  )),
  pinProviders: v.optional(texts(LIST)),
  pinSurfaces: v.optional(texts(PROVIDER_NAMED)),
  pinModels: v.optional(texts(PROVIDER_NAMED)),
  pinEfforts: v.optional(texts(PROVIDER_NAMED)),
  /** Existing exact native sessions allowed for this task; never authorizes creation of a replacement. */
  pinSessionIds: v.optional(texts(LIST)),
  /** Exact old sessions excluded by an explicit reconstruction request. */
  excludeSessionIds: v.optional(texts(LIST)),
  /** Artifact references that every replacement/continuation proposal must carry. */
  requiredArtifactIds: v.optional(texts(LIST)),
});
export type TaskConstraints = v.InferOutput<typeof TaskConstraints>;

export const TaskPlanningPreferences = v.pipe(
  record({
    /**
     * The exact chat that plans this task, as the user set it, revisioned with the other planning preferences; none
     * until the user chooses one, and no other target ever plans in its place.
     */
    planner: v.nullable(SurfaceKey),
    /** Seats working at once: how many of the task's planner steps may hold a turn lease at once. */
    maxConcurrentWorkers: int(1, 32),
    /** Soft worker preferences; exact IDs are catalog-addressed and never widen eligibility. */
    preferredTargetIds: texts(PROVIDER_NAMED),
    /** Hard per-task exclusions applied after policy/catalog/grant eligibility. */
    excludedTargetIds: texts(PROVIDER_NAMED),
    /** Total native worker-turn budget captured when the task is created. */
    maxNativeTurns: int(1, 10_000),
    allowance: record({
      unknownBehavior: oneOf(['allow_with_local_budget', 'require_known']),
      reservePercent: int(0, 100),
    }),
  }),
  v.forward(v.check(({ preferredTargetIds, excludedTargetIds }) =>
    !excludedTargetIds.some((targetId) => preferredTargetIds.includes(targetId)),
  'must not include a preferred target'), ['excludedTargetIds']),
);
export type TaskPlanningPreferences = v.InferOutput<typeof TaskPlanningPreferences>;

/** The agent folder that is the workspace folder itself. */
export const AGENT_FOLDER_ROOT = '.';

export const GOAL_STATES = ['active', 'paused', 'stopped', 'completed'] as const;
export type GoalState = (typeof GOAL_STATES)[number];
/** The states of a task that has finished: no more work comes. */
export const FINISHED_GOAL_STATES: ReadonlySet<string> = new Set<GoalState>(['completed', 'stopped']);

export const Task = v.pipe(
  record({
    taskId: text(),
    workspaceId: text(),
    /** Monotonic control-plane revision. */
    controlRevision: int(1),
    goal: text(),
    instructionRevision: int(1),
    policyRevision: int(0),
    state: oneOf(GOAL_STATES),
    /** Why the task is paused, as its owner is told: set by the pause, and gone once it runs or stops again. */
    pauseReason: v.optional(text()),
    /**
     * Set with pauseReason when the owner's own Pause paused the task, the one pause that waits on nothing: the event
     * that paused it came from the user. Gone with pauseReason.
     */
    ownerPaused: v.optional(exactly(true)),
    /** When the stop stopped the task: written once, by the stop, and present exactly while the task is stopped. */
    stoppedAt: v.optional(timestamp()),
    /** How many queued steps that stop cancelled: written with `stoppedAt`. */
    queuedStepsCancelled: v.optional(int(0)),
    remainingTurnBudget: int(0),
    constraints: v.optional(TaskConstraints),
    /**
     * Where the task's official clients start, relative to the workspace root: AGENT_FOLDER_ROOT or a subfolder. Set at
     * creation and never edited; it moves no file, output or tool, which all stay at the root.
     */
    agentFolder: text(),
    planningPreferences: TaskPlanningPreferences,
    planningPreferenceRevision: int(1),
    createdAt: timestamp(),
    updatedAt: timestamp(),
  }),
  v.forward(v.check(({ state, pauseReason }) => (state === 'paused') === (pauseReason !== undefined),
    'must be present exactly while the task is paused'), ['pauseReason']),
  v.forward(v.check(({ state, ownerPaused }) => state === 'paused' || ownerPaused === undefined,
    'must be present only while the task is paused'), ['ownerPaused']),
  v.forward(v.check(({ state, stoppedAt }) => (state === 'stopped') === (stoppedAt !== undefined),
    'must be present exactly while the task is stopped'), ['stoppedAt']),
  v.forward(v.check(({ state, queuedStepsCancelled: cancelled }) => (state === 'stopped') === (cancelled !== undefined),
    'must be present exactly while the task is stopped'), ['queuedStepsCancelled']),
);
export type TaskRecord = v.InferOutput<typeof Task>;

/** Drops what a pause recorded on `task`, as it runs or stops again. */
export function clearPause(task: TaskRecord): void {
  delete task.pauseReason;
  delete task.ownerPaused;
}

export const Instruction = record({
  instructionId: text(),
  taskId: text(),
  revision: int(1),
  text: text(),
  createdAt: timestamp(),
});
export type InstructionRecord = v.InferOutput<typeof Instruction>;
