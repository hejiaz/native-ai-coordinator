import type {
  ArtifactRef,
  IntegrationMaturity,
  ModeKind,
  NativeOperation,
  NativeSessionStatus,
  OutcomeRecord,
  OwnerInstruction,
  ResolvedTarget,
  TaskPlanningPreferences,
  TaskConstraints,
} from '@native-ai/shared';

import type { ResourceWindowKind } from './resource-facts.ts';
import type { UnavailableOption } from './target-evidence.ts';

/** A concise summary of a bound native session. No transcript or hidden reasoning. */
export interface ActiveSession {
  sessionId: string;
  target: ResolvedTarget;
  /** Its own lifecycle, or what the turn holding it is doing. */
  state: NativeSessionStatus;
}

export interface TargetAllowance {
  state: 'fresh' | 'stale' | 'unknown' | 'unavailable';
  remainingPercent: number | null;
  /** The quota window with the least remaining allowance, which is the one that limits this target. */
  binding?: { windowId: string; kind: ResourceWindowKind; resetsAt: string | null };
}

/** An option the router may not choose now, why, and when waiting could make it usable (null when unknown). */

/** Catalog facts available to routing. Unknown operational metrics remain explicit instead of inferred. */
export interface TargetDecisionContext {
  /**
   * Whether the mode's sessions reach the task's workspace folder, as `reachesWorkspace` answers it and as their turns
   * are bound to the workspace tools; one that does not is handed its inputs as text and its reply is saved as a file.
   */
  reachesWorkspace: boolean;
  /** Existing native report export, projected from the provider mode. */
  nativeExport?: 'pdf';
  /** How mature the provider package's integration is; absent when it declares none. */
  maturity?: IntegrationMaturity;
  /** The kind of mode it is, as its provider package declares it; absent for a mode no package declares. */
  modeKind?: ModeKind;
  allowance: 'unknown' | TargetAllowance;
}

export interface RouterOutcomeContext {
  assignmentId: string;
  status: OutcomeRecord['reportedStatus'];
  /** The outcome's own words: why a step that left no reply ended as it did, which its result line says. */
  finding: string;
  /** Whether the step answered the latest instruction or an earlier one. */
  relevance: 'current' | 'prior';
  producerTarget: ResolvedTarget;
  failureClassification?: string;
  /** Exact evidence references used for target-specific planner privacy filtering. */
  artifactIds: string[];
  /** Which of artifactIds is the step's reply, as its outcome names it. */
  replyArtifactId?: string;
}

/** An event the brief says in its own words: a refusal REFUSED lists, or a job's end RESULTS lists. */
export interface RouterEvent { id: string; summary: string }
/** A step or a job still under way, which the task waits for before its planner is asked again. */
export interface WaitableDependency {
  dependencyId: string;
  kind: 'assignment' | 'job';
}

/**
 * The brief's clock and the task's turns left at it, which only the brief reads, as TURNS LEFT. Spending a turn is the
 * send start's.
 */
export interface CapacityNow {
  /** When the input was read: the brief's reset countdowns count from it. */
  now: string;
  availableTaskTurns?: number;
}

/** The planner's plan as its latest executed decision that carried one wrote it, and the instruction it was for. */
export interface PlannerPlan {
  text: string;
  instructionRevision: number;
}

/** A plan is stale once the user sent an instruction after the one it was written for. */
export function isPlanStale(plan: PlannerPlan, latestInstructionRevision: number): boolean {
  return plan.instructionRevision < latestInstructionRevision;
}

export interface RouterInput {
  workspaceId: string;
  /** The task's working folder (`TaskRecord.agentFolder`), where its deliverables go; the folder's top when absent. */
  agentFolder?: string;
  /** Every instruction the user sent the task, the goal first; the latest wins where they conflict. */
  instructions: OwnerInstruction[];
  /** The planner's own plan, when an executed decision carried one. */
  plan?: PlannerPlan;
  /** Authoritative task narrowing used only by deterministic guards. */
  taskConstraints?: TaskConstraints;
  constraints?: string[];
  /** Exact targets already filtered by capability, availability, policy, project, and task constraints. */
  eligible: ResolvedTarget[];
  /** Options, including those of open sessions, with no usage left to spend now; absent from `eligible`. */
  unavailable?: UnavailableOption[];
  /**
   * Each eligible target's supported operations, from its catalog entry: the guard holds a dispatch to them, and the
   * brief says by them what each option takes.
   */
  operationSupportByTarget?: Record<string, NativeOperation[]>;
  /** Bounded catalog/runtime facts that help the native router compare eligible targets. */
  targetContextById?: Record<string, TargetDecisionContext>;
  activeSessions: ActiveSession[];
  /**
   * Each step sent so far, oldest first, by the label the brief gives it: a later step names it to take its output as
   * input, or to continue `sessionId`, the session its turn ran in (absent when it had no turn), which the brief names
   * by its latest step (`sessionName`).
   */
  steps: Array<{ label: string; assignmentId: string; sessionId?: string; artifactIds: string[] }>;
  /** Each outcome of the task's steps, labelled current or prior by the instruction it answered. */
  outcomeContext: RouterOutcomeContext[];
  /** The steps and jobs still under way, each of which wakes the task when it ends. */
  waitableDependencies?: WaitableDependency[];
  /** Structured metadata only. Artifact bodies never enter the default routing prompt. */
  artifacts: ArtifactRef[];
  /**
   * The steps' files a turn reading supplied text only cannot carry alone (not text, or past the per-file bound): a step
   * reference leaves them out of a send to a session that does not reach the workspace folder.
   */
  notInlineArtifactIds?: readonly string[];
  /**
   * The task's folder list (in its task folder), naming what the folder holds at its top, which a planner that does not
   * read the folder is attached. Any file in the folder is handed to a step by naming its path in its inputs.
   */
  folderListFile?: string;
  /**
   * The task's instructions file (task.md in its task folder), which renders the instructions above word for word: a
   * step that needs the user's own words is handed it by naming it in its inputs.
   */
  instructionsFile?: string;
  /** Why the planner's last decision or a chat's open was refused, or that the user declined a step: REFUSED's lines. */
  refused?: RouterEvent[];
  /** Each job a step started that ended once that step's turn had: its line in RESULTS. */
  jobResults?: RouterEvent[];
  planningPreferences?: TaskPlanningPreferences;
  /** The user's preference for continuing a session that already holds the task's context over opening a new one. */
  preferExistingSession?: boolean;
  capacityNow: CapacityNow;
}
