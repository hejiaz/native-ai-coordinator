import { checkoutLocation, type CoordinatorDatabase, type NativeTurnRecord } from '@native-ai/coordinator';
import {
  manifestExpectation, manifestNativeUrl, manifestResumeCommand, manifestSearchesWeb,
} from '@native-ai/endpoint/manifest';
import { join } from 'node:path';
import { AGENT_FOLDER_ROOT, nativeSessionStatus, PENDING_NATIVE_LOCATOR } from '@native-ai/shared';
import type {
  AccountBindingRecord, ArtifactRef, AssignmentRecord, AttemptRecord, NativeSessionRecord,
} from '@native-ai/shared';
import type { CatalogEntry } from '@native-ai/policy';
import {
  catalogEntryForTarget, operationsBySupport, policyPermits, reachesWorkspace, servesAsPlanner,
} from '@native-ai/policy';
import type { ReadResults, SessionSummary } from '../../shared/contracts.ts';
import { assignmentLifecycle, setLatestAttempt } from './attempt-projection-index.ts';
import { sessionIdentity } from './seat-identity.ts';

export function efficiencySummary(
  sessions: NativeSessionRecord[],
  attempts: Awaited<ReturnType<CoordinatorDatabase['listAttempts']>>,
): ReadResults['task']['efficiency'] {
  const attemptsPerSession = new Map<string, number>();
  for (const attempt of attempts) {
    attemptsPerSession.set(attempt.sessionId, (attemptsPerSession.get(attempt.sessionId) ?? 0) + 1);
  }
  const sessionIds = new Set(sessions.map(({ sessionId }) => sessionId));
  const sessionReuseCount = [...attemptsPerSession]
    .filter(([sessionId]) => sessionIds.has(sessionId))
    .reduce((total, [, count]) => total + Math.max(0, count - 1), 0);
  return {
    sessionReuseCount,
    uploadBytesAvoided: { value: null, confidence: 'unknown' },
    setupMaintenanceMs: { value: null, confidence: 'unknown' },
  };
}

export function targetExplanation(
  entry: CatalogEntry,
  effortId: string,
  policy: NonNullable<Awaited<ReturnType<CoordinatorDatabase['readPolicy']>>>['policy'] | undefined,
): Pick<ReadResults['connection_status']['targets'][number],
  'policyStatus' | 'plans' | 'searchesWeb' | 'expectation' | 'reachesWorkspace' | 'supportedOperations' | 'settingEvidence' |
  'confidence'> {
  const permitted = policy ? policyPermits(policy, {
    providerId: entry.providerId,
    accountBindingId: entry.accountBindingId,
    nativeModeId: entry.nativeModeId,
    modelId: entry.modelId,
    effortId,
  }).permitted : false;
  const expectation = manifestExpectation(entry.providerId, entry.nativeModeId);
  return {
    policyStatus: permitted ? 'enabled' : 'disabled',
    plans: servesAsPlanner(entry),
    searchesWeb: manifestSearchesWeb(entry.providerId, entry.nativeModeId),
    ...(expectation ? { expectation } : {}),
    reachesWorkspace: reachesWorkspace(entry),
    supportedOperations: operationsBySupport(entry).supported,
    settingEvidence: entry.source,
    confidence: entry.confidence,
  };
}

/** The session's stored conversation URL, only when it is https on the provider's own browser host. */
export function openableNativeUrl(session: Pick<SessionSummary, 'identity' | 'nativeUrl'>): URL | undefined {
  return session.nativeUrl ? manifestNativeUrl(session.identity.providerId, session.nativeUrl) : undefined;
}

/**
 * A browser session's locator is its conversation URL, which the owner may open on the provider's own site: a session
 * summary and the planner read carry it so, and any other locator not at all.
 */
export function withNativeUrl({ nativeLocator, requested }: NativeSessionRecord): { nativeUrl?: string } {
  return nativeLocator && manifestNativeUrl(requested.key.providerId, nativeLocator)
    ? { nativeUrl: nativeLocator } : {};
}

/** A native-bridge transport is `native-messaging:<browser profile>:<surface>`; any other shape has no profile. */
function bridgeProfileId(transport: string | null, surfaceId: string): string | null {
  const prefix = 'native-messaging:';
  const suffix = `:${surfaceId}`;
  if (!transport?.startsWith(prefix) || !transport.endsWith(suffix)) return null;
  return transport.slice(prefix.length, -suffix.length) || null;
}

/** What a session summary reads beside the session: the records of its work and what its target offers now. */
export interface SessionSummaryContext {
  /** The turn holding the session now, if any. */
  activeTurn?: NativeTurnRecord;
  assignments: readonly AssignmentRecord[];
  attempts: readonly AttemptRecord[];
  artifacts: readonly ArtifactRef[];
  entries?: readonly CatalogEntry[];
  /** The session's account binding, while it is connected. */
  binding?: AccountBindingRecord;
  /** The root of the session's checkout: its worktree's, or its workspace's; absent once its worktree is gone. */
  checkoutRoot?: string;
  /** Why the store would refuse to close the session now (readSessionCloseRefusals), if it would. */
  closeRefusal?: string;
}

/** Where each session of `workspaceId` has its checkout, as the coordinator launches it there. */
export async function checkoutRoots(
  database: CoordinatorDatabase, workspaceId: string,
): Promise<(session: NativeSessionRecord) => string | undefined> {
  const [workspace, worktrees] = await Promise.all([
    database.readWorkspace(workspaceId), database.listWorktrees(workspaceId),
  ]);
  return (session) => workspace ? checkoutLocation(workspace, worktrees, session)?.rootPath : undefined;
}

/** `session` as shown, with each of its assignments' independent lifecycles. */
export function sessionSummary(
  session: NativeSessionRecord,
  {
    activeTurn, assignments, attempts, artifacts, entries = [], binding, checkoutRoot, closeRefusal,
  }: SessionSummaryContext,
): SessionSummary {
  const sessionAssignments = assignments.filter((assignment) => assignment.sessionId === session.sessionId);
  const latestAttempts = new Map<string, AttemptRecord>();
  const latestBySession = new Map<string, AttemptRecord>();
  for (const attempt of attempts) {
    setLatestAttempt(latestAttempts, attempt.request.assignmentId, attempt);
    setLatestAttempt(latestBySession, attempt.sessionId, attempt);
  }
  const entry = catalogEntryForTarget(entries, session.requested);
  const { providerId, nativeModeId } = session.requested.key;
  const conversationId = session.nativeLocator && session.nativeLocator !== PENDING_NATIVE_LOCATOR
    ? session.nativeLocator : null;
  const latest = latestBySession.get(session.sessionId);
  const transport = latest?.transport ?? null;
  // An official-client session reopens in the client its account was connected with, where its latest turn started:
  // a client started below the root keeps its sessions there, so the command enters that folder in its checkout first.
  const folder = latest?.request.agentFolder ?? AGENT_FOLDER_ROOT;
  const directory = folder === AGENT_FOLDER_ROOT ? undefined : checkoutRoot && join(checkoutRoot, folder);
  const resumeCommand = conversationId && binding?.method === 'official_client' &&
    (folder === AGENT_FOLDER_ROOT || directory)
    ? manifestResumeCommand(providerId, nativeModeId, conversationId, binding.executable.path, session.permissionMode,
      directory)
    : undefined;
  const status = nativeSessionStatus(session, activeTurn);
  return {
    sessionId: session.sessionId,
    revision: session.controlRevision,
    identity: sessionIdentity(session),
    ...withNativeUrl(session),
    ...(resumeCommand ? { resumeCommand } : {}),
    ...(session.nativeVersion ? { nativeVersion: session.nativeVersion } : {}),
    status,
    ...(activeTurn ? { currentTurnId: activeTurn.attemptId } : {}),
    ...(closeRefusal ? { detachRefusal: closeRefusal } : {}),
    replacementSupported: !activeTurn && entry?.operations.create?.support === 'supported',
    revalidateSupport: entry?.operations.reopen_closed_session?.support ?? 'unknown',
    nextTurnSupport: entry?.operations.activate_idle_turn?.support ?? 'unknown',
    exactIdentity: {
      transport,
      profileId: bridgeProfileId(transport, session.requested.surfaceId),
      conversationId,
      controllerInstanceId: session.controllerInstanceId,
    },
    assignments: sessionAssignments.map((assignment) => {
      const attempt = latestAttempts.get(assignment.assignmentId);
      const producedArtifacts = artifacts.filter(
        (artifact) => artifact.producerAssignmentId === assignment.assignmentId,
      );
      return {
        assignmentId: assignment.assignmentId,
        objective: assignment.objective,
        lifecycle: assignmentLifecycle(assignment, attempt),
        artifactIds: producedArtifacts.map(({ artifactId }) => artifactId),
        artifacts: producedArtifacts.map((artifact) => ({
          artifactId: artifact.artifactId, relativePath: artifact.relativePath,
        })),
      };
    }),
  };
}
