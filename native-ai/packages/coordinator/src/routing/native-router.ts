import {
  parsePlannerDecision,
  PlannerDecisionError,
  plannerReplySchema,
  modelProfiles,
  plannerTurnFiles,
  renderDelta,
  renderFullBrief,
  type CarriedFiles,
  type PlannerDecision,
  type RouterBrief,
  type RouterInput,
} from '@native-ai/routing';
import { reachesWorkspace } from '@native-ai/policy';
import {
  AdapterOperationError, browserTurn, fitsBrowserTurn, resolveReadyFileInput, resolveReadyFileInputs,
  type ArtifactResolver,
} from '@native-ai/endpoint';
import { PENDING_NATIVE_LOCATOR, recordWorkspaceFile, RefusedFileError, sameSurfaceKey } from '@native-ai/shared';
import type { ModelNotes, NativeSessionRecord, ReadyFileArtifactRef, TaskRecord } from '@native-ai/shared';
import {
  inlinesAlone, receivedEarlier, SNAPSHOT_MAX_ARTIFACTS, SnapshotInputLimitError, WorkspaceBoundaryError,
  type LocatedFileArtifact,
} from '@native-ai/workspace';

import {
  CoordinatorDatabase, holdsTurnLease, type OpenSessionPayload, type RouterTurnRecord,
} from '../database.ts';
import type { CoordinatorRouter, RouterDecisionContext } from '../runtime/contracts.ts';
import { artifactSourceResolver } from '../runtime/input-artifact-authority.ts';
import { message } from '../runtime/queue-payload.ts';
import { newSession, routerTurnRequest } from '../runtime/session-open.ts';
import { receivedInputRevisions } from '../runtime/session-surface.ts';
import { profiledTargets } from './eligibility-context.ts';
import { selectRouterTarget } from './planner-target.ts';
import { writeModelProfiles } from './task-memory.ts';

type RouterOpen = Extract<OpenSessionPayload, { purpose: 'router' }>;

export interface DurableNativeRouterOptions {
  database: CoordinatorDatabase;
  instanceId: string;
  now?: () => string;
  nextId?: (prefix: string) => string;
}

/**
 * The run's router turn is queued to open its chat, reserved, or still open: the queued turn lifecycle opens, sends,
 * observes and collects it, and its settlement wakes the run again. Nothing is resent.
 */
export class RouterTurnPendingError extends Error {
  constructor() {
    super('native router turn is pending');
  }
}

/** Signals that a sent router turn was lost unobservable and failed without being resent; the task routes again. */
export class RouterTurnLostError extends Error {}

/**
 * A router turn its page ended on the provider's usage limit (`usageLimit`, whenever its run reads it): the planner is
 * out of usage, and no decision was made or refused. The task pauses for the owner to choose another planner, and
 * the chat, whose last brief never reached the planner, is given up (`sessionId`).
 */
export class PlannerOutOfUsageError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string, detail: string) {
    super(detail);
    this.sessionId = sessionId;
  }
}

/**
 * A route could not reach its planner: an adapter answered asking it, or reading the usage its choice needs, with
 * `cause`. Nobody else can decide the task, so the route is tried again within the policy, then its task pauses
 * naming why.
 */
export class PlannerUnreachableError extends Error {
  constructor(cause: unknown) {
    super(message(cause), { cause });
  }
}

/**
 * `error`, from asking a route's planner or reading the usage its choice needs, as the route reads it: an adapter's
 * answer (AdapterOperationError) could not reach the planner (PlannerUnreachableError); anything else, the router's
 * own faults and the coordinator's, stands. The durable router asks its planner through queued turns, whose adapter
 * answers end by the turn rules, so only another router's own adapter call, or the usage read, answers here.
 */
export function plannerUnreachable(error: unknown): unknown {
  return error instanceof AdapterOperationError ? new PlannerUnreachableError(error) : error;
}

/** Executes routing judgment in an exact subscription-backed native session, one router chat per task. Local code only
 * selects the eligible router, briefs it (in full once, then with what changed), queues its turn on the chat path every
 * turn takes, and reads the planner decision of the reply that turn collected. */
export class DurableNativeRouter implements CoordinatorRouter {
  private readonly database: CoordinatorDatabase;
  private readonly instanceId: string;
  private readonly now: () => string;
  private readonly nextId: (prefix: string) => string;

  constructor(options: DurableNativeRouterOptions) {
    if (!options.instanceId.trim()) throw new Error('native router instanceId is required');
    this.database = options.database;
    this.instanceId = options.instanceId;
    this.now = options.now ?? (() => new Date().toISOString());
    this.nextId = options.nextId ?? ((prefix) => `${prefix}-${crypto.randomUUID()}`);
  }

  /**
   * Reads the run's settled router turn, or asks for it: selects the router, chooses the task's router chat for it or
   * records a new one, and queues the open that checks the target and reserves the turn in that chat once it is open.
   * Until the turn settles this throws RouterTurnPendingError.
   */
  async decide(input: RouterInput, context: RouterDecisionContext): Promise<PlannerDecision> {
    const [run, policy, sessions, activeTurns, plannerSessionId, task, workspace, targets] = await Promise.all([
      this.database.readRoutingRun(context.routingRunId),
      this.database.readPolicy(),
      this.database.listSessions(context.workspaceId),
      this.database.listActiveTurns(),
      this.database.readPlannerSessionId(context.taskId),
      this.database.readTask(context.taskId),
      this.database.readWorkspace(context.workspaceId),
      this.database.readTargets(),
    ]);
    if (!run || run.state !== 'running' || run.taskId !== context.taskId || !policy || !task || !workspace) {
      throw new Error('durable router authority is unavailable');
    }
    const prior = await this.database.readRouterTurn(context.routingRunId);
    if (prior) return settledDecision(prior, sessions);
    const chats = sessions.filter((session) =>
      session.purpose === 'router' && session.routerTaskId === context.taskId && session.state !== 'closed');
    const currentChat = chats.find((session) => session.sessionId === plannerSessionId &&
      context.routerEligible.some((candidate) => sameSurfaceKey(candidate.key, session.requested.key)));
    const target = selectRouterTarget(
      context.routerEligible, input.unavailable ?? [], currentChat?.requested.targetId ?? null,
    );
    // The route waits or pauses before it spends a turn unless an eligible router has usage, so none here is a broken
    // invariant, never a question for the user.
    if (!target) throw new Error('no eligible router target has usage to spend');
    const busy = new Set(activeTurns.map(({ sessionId }) => sessionId));
    const chat = policy.policy.router.reuse_session ? chooseChat(
      chats.filter((session) => sameSurfaceKey(session.requested.key, target.key) && !busy.has(session.sessionId)),
      currentChat?.sessionId,
    ) : undefined;
    const at = this.now();
    const session = chat ?? newSession({
      sessionId: `${this.instanceId}:${this.nextId('router-session')}`, workspaceId: context.workspaceId, target,
      controllerInstanceId: this.instanceId, createdAt: at, routerTaskId: context.taskId,
    });
    const { notes } = await this.database.readModelNotes();
    const write = await this.briefWriter(context.taskId, session, notes);
    const briefInput = plannerBriefInput(input);
    // Every turn carries the model profiles last, so a turn too large for all its files keeps them longest; a chat that
    // received them at these bytes holds them, and its turn does not send them again. The folder's tasks share the file,
    // so it is written from the folder's accounts, never this task's options.
    const profiles = await writeModelProfiles(workspace.rootPath, task,
      modelProfiles(profiledTargets(targets, policy.policy, workspace), notes));
    // A planner that reaches the workspace to read it reads the folder itself, so its turn pins every current reply its
    // send takes (sentAs), which its brief names by path; any other is handed its files attached.
    const entry = await this.database.readTargetEntry(target);
    const live = entry !== undefined && reachesWorkspace(entry, ['workspace_read']);
    const payloadFor = (files: readonly ReadyFileArtifactRef[]): RouterOpen => {
      const brief = write(briefInput, { files, attached: !live });
      return {
        purpose: 'router',
        routingRunId: context.routingRunId,
        sessionId: session.sessionId,
        objective: brief.text,
        inputArtifactIds: files.map(({ artifactId }) => artifactId),
        inputArtifactRevisions: Object.fromEntries(files.map(({ artifactId, revisionHash }) => [artifactId, revisionHash])),
        inputHeadings: brief.headings,
        briefing: { mode: brief.mode, snapshot: brief.snapshot },
        replySchema: plannerReplySchema(input),
      };
    };
    let payload: RouterOpen;
    if (live) {
      const recorded = artifactSourceResolver(this.database, task.workspaceId);
      const files: ReadyFileArtifactRef[] = [];
      for (const file of plannerTurnFiles(input, { attached: false })) if (await sentAs(recorded, file)) files.push(file);
      await this.database.putArtifact(task.taskId, profiles, at);
      payload = payloadFor([...files, profiles]);
    } else payload = await this.attachedPayload(task, workspace.rootPath, input, profiles, payloadFor, at);
    await this.database.queueRouterOpen(context.routingRunId, {
      queueItemId: `${this.instanceId}:${this.nextId('open-router')}`, taskId: context.taskId, kind: 'open_session',
      urgency: 60, availableAt: at, leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload,
      createdAt: at, updatedAt: at,
    }, chat ? undefined : { workspaceId: context.workspaceId, session });
    throw new RouterTurnPendingError();
  }

  /**
   * Writes the brief of this task's next turn in this chat, for the reports the turn carries: a delta when the task's
   * previous turn in this chat completed with a parseable reply, so the chat is known to have read its brief; the full
   * brief on a new chat, after a failed or unparseable turn, or when what it saw is unknown. A full brief's files are
   * sent with it again (the session surface's received revisions start at it); a delta's carried files the chat holds
   * are left out of its send, so its brief says none of them follows.
   */
  private async briefWriter(
    taskId: string,
    session: NativeSessionRecord,
    notes: ModelNotes,
  ): Promise<(input: RouterInput, carried: CarriedFiles) => RouterBrief & { mode: 'full' | 'delta' }> {
    const previous = await this.database.latestRouterTurn(taskId, session.sessionId);
    const seen = previous?.state.turn === 'completed' && previous.reply !== undefined &&
      parsesAsDecision(previous.reply) && previous.briefing !== undefined
      ? previous.briefing.snapshot
      : undefined;
    if (!seen) return (input, carried) => ({ mode: 'full', ...renderFullBrief(input, notes, carried) });
    const received = await receivedInputRevisions(this.database, session);
    return (input, carried) => ({ mode: 'delta', ...renderDelta(input, notes, seen, {
      ...carried, held: carried.files.flatMap((file) => receivedEarlier(received, file) ? [file.artifactId] : []),
    }) });
  }

  /**
   * The open of a turn whose planner takes its files attached, as a chat does: it carries the user's folder files and
   * each current outcome's files that the snapshot transport attaches, while its text and attachments, briefed for them
   * as if the chat held none yet, fit one browser turn. Files go from the front of the list, so the folder files go first and then
   * the oldest outcome's, and the newest outcome's files are kept longer, its reply going before the files its step
   * wrote; the model profiles (`profiles`) go last, kept longest, as the planner picks a model by them. A folder file left out is listed by its path under FILES, and a file a step wrote is still named on the
   * step's result line by its path, without "attached"; a reply left out is named nowhere, its result
   * line saying only that the step replied. A recorded file, a selected required file or a step's, is carried only
   * while its send takes it at its pinned revision (sentAs); once its file changed, went or can no longer be read as a
   * regular file, it is left out as any file the turn does not carry, so the planner can still decide: a required file
   * named by its path, a file a step wrote by its path on its step's result line, and a reply only as replied. The
   * folder files the turn carries are recorded as the task's at `at`, so its send resolves them.
   */
  private async attachedPayload(
    task: TaskRecord,
    workspaceRoot: string,
    input: RouterInput,
    profiles: ReadyFileArtifactRef,
    payloadFor: (files: readonly ReadyFileArtifactRef[]) => RouterOpen,
    at: string,
  ): Promise<RouterOpen> {
    const folderFiles = await userFolderFiles(task, workspaceRoot, input);
    // The profiles are read where they were written until a turn carries them, as a folder file is.
    const written = [...folderFiles, profiles];
    const recorded = artifactSourceResolver(this.database, task.workspaceId);
    // A folder file is recorded only once a turn carries it; until then it is read where it was recorded from.
    const resolve: ArtifactResolver = async (artifactId) => {
      const file = written.find((candidate) => candidate.artifactId === artifactId);
      return file ? { artifact: file, sourceRoot: workspaceRoot } : recorded(artifactId);
    };
    let files: ReadyFileArtifactRef[] = [];
    for (const file of plannerTurnFiles(input, { attached: true, folderFiles })) {
      // The folder files were read as they were recorded; any other file goes only as its send takes it.
      const located = folderFiles.includes(file) ? undefined : await sentAs(recorded, file);
      if (located ? await inlinesAlone(located) : folderFiles.includes(file)) files.push(file);
    }
    files.push(profiles);
    // No turn carries more files than one snapshot takes, so the loop starts from the newest that many.
    files = files.slice(-SNAPSHOT_MAX_ARTIFACTS);
    let payload = payloadFor(files);
    while (files.length > 0 && !(await this.fitsOneBrowserTurn(task, workspaceRoot, payload, resolve))) {
      files = files.slice(1);
      payload = payloadFor(files);
    }
    for (const file of written) if (files.includes(file)) await this.database.putArtifact(task.taskId, file, at);
    return payload;
  }

  /**
   * Whether one browser turn carries the router turn `payload` opens, its files, as `resolve` locates them, attached
   * as if the chat held none yet: its text and attachments within the bridge's limits and its files within the
   * snapshot transport's bounds. A turn its send refuses for anything else is carried as it is, so that send refuses it and says why.
   */
  private async fitsOneBrowserTurn(
    task: TaskRecord, workspaceRoot: string, payload: RouterOpen, resolve: ArtifactResolver,
  ): Promise<boolean> {
    // The text a router turn sends names no attempt, so it is measured before one is reserved.
    const request = routerTurnRequest(task, payload, `${payload.routingRunId}:unreserved`);
    try {
      const inputs = await resolveReadyFileInputs(request, resolve);
      return fitsBrowserTurn(await browserTurn(request, inputs, { tier: 'snapshot', workspaceRoot }), request,
        workspaceRoot);
    } catch (error) {
      if (error instanceof AdapterOperationError) return !(error.cause instanceof SnapshotInputLimitError);
      throw error;
    }
  }
}

/**
 * The input a planner brief is written for: a new native planner send spends one task turn before its decision can
 * dispatch work, so the brief shows the turns left after that charge. The charge is projected in the brief only;
 * send-start remains the sole spending owner, and a settled turn spends none.
 */
export function plannerBriefInput(input: RouterInput): RouterInput {
  return input.capacityNow.availableTaskTurns === undefined ? input : {
    ...input,
    capacityNow: { ...input.capacityNow, availableTaskTurns: Math.max(0, input.capacityNow.availableTaskTurns - 1) },
  };
}

/**
 * The folder files that are the user's own, each recorded at the bytes it holds whenever it is handed on (to a step a
 * decision names it for, or on a planner turn that carries it): every file the folder inventory lists but one another
 * source produced (a step's file, a transferred file) or the task requires at its recorded identity and revision.
 */
export function userFolderPaths(input: RouterInput): string[] {
  const others = new Set(input.artifacts.flatMap(({ artifactId, producerAttemptId, relativePath }) =>
    producerAttemptId !== undefined || input.taskConstraints?.requiredArtifactIds?.includes(artifactId)
      ? [relativePath] : []));
  return (input.workspaceFiles ?? []).filter((path) => !others.has(path));
}

/**
 * The user's own files in the task's folder (userFolderPaths) that the snapshot transport attaches, each recorded at the
 * bytes it holds now. A file that cannot be read as a regular file now (unreadableNow) stays listed by path: one the
 * folder's writers remove, replace or change while it is read, or one this process may not read, such as one whose
 * name has a backslash or a leading drive letter. Any other error is the route's.
 */
async function userFolderFiles(task: TaskRecord, root: string, input: RouterInput): Promise<ReadyFileArtifactRef[]> {
  const files: ReadyFileArtifactRef[] = [];
  for (const path of userFolderPaths(input)) {
    const file = await inlinesAlone({ sourceRoot: root, relativePath: path })
      .then((inlined) => inlined ? recordWorkspaceFile(root, task.workspaceId, task.taskId, path) : undefined)
      .catch((error: unknown) => {
        if (unreadableNow(error)) return undefined;
        throw error;
      });
    if (file) files.push(file);
  }
  return files;
}

/**
 * Whether `error` says a file cannot be read as a regular file now: a file system error (gone, or not readable by this
 * process), the reader's refusal (not a regular file, a link, or changed while it was read), or the workspace's refusal
 * of its path (an unsafe name, or a link out of the folder).
 */
function unreadableNow(error: unknown): boolean {
  return error instanceof RefusedFileError || error instanceof WorkspaceBoundaryError ||
    typeof (error as NodeJS.ErrnoException).errno === 'number';
}

/**
 * Where a planner turn's send reads the recorded `file`, by the send's per-file rule (`resolveReadyFileInput`): the
 * ready file at the revision the turn pins, its bytes still that revision. None for a file the send would refuse for
 * what it is now: one that rule refuses (AdapterOperationError: its row no longer resolves, or its file changed or
 * gone), or one that cannot be read as a regular file now (unreadableNow), which the send, refusing a turn on any error
 * reading its files, refuses too. A planner turn carries no such file: that refusal would be the planner's own turn,
 * which gives no decision, so the planner, asked again on the same files, would never be reached, and the task would
 * pause as routing_rejected after three. Any other error, not the file's, is the route's.
 */
function sentAs(resolver: ArtifactResolver, file: ReadyFileArtifactRef): Promise<LocatedFileArtifact | undefined> {
  return resolveReadyFileInput(resolver, file.artifactId, file.revisionHash).catch((error: unknown) => {
    if (error instanceof AdapterOperationError || unreadableNow(error)) return undefined;
    throw error;
  });
}

/**
 * The ids of the steps' files a turn reading supplied text only cannot carry alone (inlinesAlone), each read as its
 * send takes it (sentAs); a file its send would refuse is left for that send to refuse. A step reference leaves these
 * out of a send to a session that does not reach the workspace folder (RouterInput.notInlineArtifactIds).
 */
export async function stepFilesNotInline(
  database: CoordinatorDatabase, workspaceId: string, input: RouterInput,
): Promise<string[]> {
  const recorded = artifactSourceResolver(database, workspaceId);
  const stepFiles = new Set(input.steps.flatMap(({ artifactIds }) => artifactIds));
  const notInline: string[] = [];
  for (const file of input.artifacts) {
    if (!stepFiles.has(file.artifactId) || file.readiness !== 'ready') continue;
    const located = await sentAs(recorded, file as ReadyFileArtifactRef);
    if (located && !(await inlinesAlone(located))) notInline.push(file.artifactId);
  }
  return notInline;
}

/**
 * The task's router chat for the chosen target that its next turn goes to, or none for a new chat: of its idle chats,
 * the chat the task routed in last comes first, then the newest whose conversation is named, then the newest still
 * waiting for its first turn. A chat whose create's outcome is unknown, or whose turn may have reached the product
 * before its conversation was named, is closed and never chosen.
 */
function chooseChat(
  idle: readonly NativeSessionRecord[],
  currentChatId: string | undefined,
): NativeSessionRecord | undefined {
  const named = ({ nativeLocator }: NativeSessionRecord) =>
    nativeLocator !== null && nativeLocator !== PENDING_NATIVE_LOCATOR;
  return idle.find((chat) => named(chat) && chat.sessionId === currentChatId) ?? idle.filter(named).at(-1) ??
    idle.at(-1);
}

/**
 * The decision a settled router turn returned. A turn still open is pending, a lost one (its reply never read
 * among them) routes again, and one ended on its planner's usage limit pauses for another planner. Any other turn
 * that gives no decision, because it failed, was refused at its send, or its reply does not parse as one, is a reply
 * that holds no decision, which goes back to the planner. A turn whose send made nothing is none of these: it is no
 * longer its run's turn, its successor is (passUnsentTurn).
 */
function settledDecision(turn: RouterTurnRecord, sessions: readonly NativeSessionRecord[]): PlannerDecision {
  if (holdsTurnLease(turn.state)) throw new RouterTurnPendingError();
  if (turn.lost) throw new RouterTurnLostError(turn.ambiguityReason ?? 'native router turn lost; never resent');
  if (turn.usageLimit) {
    const planner = sessions.find(({ sessionId }) => sessionId === turn.sessionId)?.requested.targetId;
    throw new PlannerOutOfUsageError(turn.sessionId, `The planner${planner ? ` (${planner})` : ''} reached its usage ` +
      `limit: ${turn.ambiguityReason}. Choose another planner with Change planner…, then resume the task.`);
  }
  if (turn.state.turn !== 'completed' || turn.reply === undefined) {
    throw new PlannerDecisionError(turn.ambiguityReason ?? 'native router turn failed');
  }
  return parsePlannerDecision(turn.reply);
}

function parsesAsDecision(reply: string): boolean {
  try {
    parsePlannerDecision(reply);
    return true;
  } catch {
    return false;
  }
}
