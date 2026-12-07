import { AdapterOperationError, type NativeAdapter } from '@native-ai/endpoint';
import { PENDING_NATIVE_LOCATOR } from '@native-ai/shared';
import { taskFolder } from '@native-ai/workspace';
import type { NativeSessionRecord, ResolvedTarget, RouterTurnRequest, TaskRecord } from '@native-ai/shared';

import type { CoordinatorDatabase, OpenSessionPayload } from '../database.ts';

/**
 * The request of the router turn `task`'s open reserves: the brief, the files its payload pins and the headings it
 * carries them under.
 */
export function routerTurnRequest(
  task: Pick<TaskRecord, 'taskId' | 'agentFolder' | 'createdAt'>,
  payload: Extract<OpenSessionPayload, { purpose: 'router' }>,
  attemptId: string,
): RouterTurnRequest {
  return {
    version: 1,
    requestKind: 'router',
    attemptId,
    taskId: task.taskId,
    assignmentId: `routing:${payload.routingRunId}`,
    agentFolder: task.agentFolder,
    taskFolder: taskFolder(task),
    objective: payload.objective,
    inputArtifactIds: [...payload.inputArtifactIds],
    inputArtifactRevisions: { ...payload.inputArtifactRevisions },
    inputHeadings: { ...payload.inputHeadings },
    ...(payload.replySchema ? { replySchema: payload.replySchema } : {}),
  };
}

type SessionOpenResult =
  | { status: 'opened'; session: NativeSessionRecord }
  | { status: 'rejected'; reason: string };

/** The intent to open a new chat: a worker's for its assignment, or a router's for its task. */
export function newSession(input: {
  sessionId: string;
  workspaceId: string;
  target: ResolvedTarget;
  controllerInstanceId: string;
  createdAt: string;
  routerTaskId?: string;
  worktree?: { worktreeId: string; baselineCommit: string };
}): NativeSessionRecord {
  return {
    sessionId: input.sessionId,
    controlRevision: 1,
    ...(input.routerTaskId ? { purpose: 'router', routerTaskId: input.routerTaskId } : { purpose: 'worker' }),
    requested: { ...input.target, key: { ...input.target.key } },
    nativeLocator: null,
    observedModel: null,
    observedEffort: null,
    evidence: 'unknown',
    workspaceBindingIds: [input.workspaceId],
    ...(input.worktree ? {
      worktreeId: input.worktree.worktreeId,
      worktreeBaseCommit: input.worktree.baselineCommit,
    } : {}),
    state: 'disconnected',
    controllerInstanceId: input.controllerInstanceId,
    updatedAt: input.createdAt,
  };
}

/**
 * Creates or attaches the exact chat `session` for the leased open_session item `queueItemId`. A create that made
 * nothing, or opened a new chat whose conversation only its first turn mints, returns the chat to never-created when
 * the open fails, so the next open creates it again; a create whose outcome is unknown is marked before it starts and
 * never repeated.
 */
export async function openSession(input: {
  database: CoordinatorDatabase;
  adapter: NativeAdapter;
  session: NativeSessionRecord;
  queueItemId: string;
  createSupported: boolean;
  now: () => string;
}): Promise<SessionOpenResult> {
  const { database, adapter, queueItemId, session, createSupported, now } = input;
  // The create or attach checked the page it opened; what the provider shows of the chat is kept for display.
  const complete = async (opened: NativeSessionRecord, locator: string): Promise<SessionOpenResult> => {
    const identity = await adapter.identify(locator);
    const completed: NativeSessionRecord = {
      ...opened,
      nativeLocator: locator,
      observedAccountAlias: identity.observed.accountAlias,
      nativeVersion: identity.nativeVersion,
      observedModel: identity.observed.modelId,
      observedEffort: identity.observed.effortId,
      evidence: identity.evidence,
      state: 'ready',
      updatedAt: now(),
    };
    await database.completeSessionOpen(completed);
    return { status: 'opened', session: completed };
  };

  if (createSupported) {
    const begun = await database.beginSessionOpenSideEffect(
      queueItemId, session.sessionId, 'create', PENDING_NATIVE_LOCATOR, now(),
    );
    if (begun.status === 'rejected') return begun;
    let created: string | undefined;
    try {
      created = (await adapter.create()).locator;
      if (!created?.trim()) throw new Error('native session returned no locator');
      return await complete(begun.session, created);
    } catch (error) {
      // A create that failed having made nothing, or that opened a new chat its first turn has not minted yet, left
      // nothing another create could duplicate, so the next open may create again.
      if (created === undefined
        ? error instanceof AdapterOperationError && error.madeNothing
        : created === PENDING_NATIVE_LOCATOR) {
        await database.abandonUnmadeCreate(session.sessionId, begun.session.updatedAt, now());
      }
      throw error;
    }
  }
  const locator = session.nativeLocator ?? await identifyAttachLocator(adapter);
  const begun = await database.beginSessionOpenSideEffect(queueItemId, session.sessionId, 'attach', locator, now());
  if (begun.status === 'rejected') return begun;
  await adapter.attach(locator);
  return complete(begun.session, locator);
}

async function identifyAttachLocator(adapter: NativeAdapter): Promise<string> {
  const observed = await adapter.identify();
  if (!observed.nativeLocator?.trim()) {
    throw new Error('native session supports attach but exposed no exact existing locator');
  }
  return observed.nativeLocator;
}
