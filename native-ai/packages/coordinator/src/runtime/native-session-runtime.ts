import { resolveReadyFileInput, type NativeAdapter } from '@native-ai/endpoint';
import { PENDING_NATIVE_LOCATOR, serializeByKey } from '@native-ai/shared';
import type { NativeSessionRecord, ResolvedTarget } from '@native-ai/shared';

import { CoordinatorInvariantError, type QueueItemRecord } from '../database.ts';
import type { EndpointResolutionContext, SessionReopenResult } from './contracts.ts';
import { CoordinatorProcessorBase, type CoordinatorProcessorState } from './processor-base.ts';
import { requireString } from './queue-payload.ts';
import { isUnavailable } from './native-observations.ts';
import { endpointResolutionContext } from './session-surface.ts';
import { artifactSourceResolver } from './input-artifact-authority.ts';

/** Owns exact-session attachment, revalidation, and reopening. */
export class NativeSessionRuntime extends CoordinatorProcessorBase {
  // This runtime owns in-flight reopen/release ordering; storage alone decides whether the session is held.
  private readonly surfaceOperations = new Map<string, Promise<void>>();

  constructor(runtime: CoordinatorProcessorState) {
    super(runtime);
  }

  /** The session's adapter (see attachedAdapter); a session reattached here is let go once its attach was tried. */
  adapterFor(session: NativeSessionRecord, workspaceId: string): Promise<NativeAdapter> {
    return this.attachedAdapter(session, workspaceId, () => this.releaseUnheld(session.sessionId));
  }

  /**
   * The session's adapter: this process's own, else one resolved now, which reattaches the session's exact conversation;
   * `afterAttach` runs once that attach was tried, whatever it answered. A session not bound to `workspaceId`, or with
   * no conversation at all (never created), is a state no turn or open may reach: the coordinator's own fault
   * (CoordinatorInvariantError), whether or not an adapter is held. One that cannot be resolved is the endpoint's.
   */
  private async attachedAdapter(
    session: NativeSessionRecord, workspaceId: string, afterAttach: () => Promise<void>,
  ): Promise<NativeAdapter> {
    if (!session.workspaceBindingIds.includes(workspaceId)) {
      throw new CoordinatorInvariantError(`session ${session.sessionId} is not bound to workspace ${workspaceId}`);
    }
    const locator = session.nativeLocator;
    if (!locator) {
      throw new CoordinatorInvariantError(
        `native session ${session.sessionId} has no recoverable exact native locator`);
    }
    const cached = this.adapters.get(session.sessionId);
    if (cached) return cached;
    const target: ResolvedTarget = { ...session.requested, key: { ...session.requested.key } };
    const resolved = await this.endpointResolver.resolve(target, await this.resolutionContext(workspaceId, session));
    if (isUnavailable(resolved)) throw new Error(`endpoint ${resolved.status}: ${resolved.detail}`);
    // A created chat still waiting for its first turn has nothing native to reattach; any other session reattaches its
    // exact conversation and records what the provider shows of it. The conversation and its settings are checked where
    // the adapter acts on them (a browser page's own check, an official client's launch flags), never again here. A
    // turn the session was running needs nothing restored: each reading of it carries its record.
    if (locator !== PENDING_NATIVE_LOCATOR) {
      try {
        await resolved.attach(locator);
        Object.assign(session, await this.database.recordSessionReattachment(
          session.sessionId, session.updatedAt, this.instanceId, await resolved.identify(locator), this.clock.now(),
        ));
      } finally {
        await afterAttach();
      }
    }
    this.adapters.set(session.sessionId, resolved);
    return resolved;
  }

  /**
   * A surface holds what an attach or a reopen of the session takes, such as its browser tab, until the app lets the
   * session go: the extension cannot know whether storage still holds the session. So once either has reached the
   * surface, whatever it answered, a session storage no longer holds (SURFACE_HELD: its task ended, or it is closed) is
   * let go once, by the one queued release; a reopen's only once it is recorded or refused (see reopenSession).
   */
  private releaseUnheld(sessionId: string): Promise<void> {
    return this.database.releaseUnheldSurface(sessionId, this.clock.now());
  }

  resolutionContext(workspaceId: string, session?: NativeSessionRecord): Promise<EndpointResolutionContext> {
    return endpointResolutionContext(this.database, workspaceId, session);
  }

  /**
   * Releases what a session's native surface holds once storage no longer holds it (surfaceHeld): a closed session's
   * whole surface, such as its tab, and an open one's hold on staying loaded. A release the surface does not take is
   * tried again by the one wait rule until it does; a session held again by then has nothing to release. A release
   * never pauses a task.
   */
  async releaseSurface(item: QueueItemRecord): Promise<boolean> {
    const sessionId = requireString(item.payload.sessionId, 'release sessionId');
    // A reopen can run beside the drain with an older close already queued. Wait without holding up other work.
    if (this.surfaceOperations.has(sessionId)) return this.waitForTurn(item);
    return serializeByKey(this.surfaceOperations, sessionId, async () => {
      const session = await this.database.readSession(sessionId);
      const workspaceId = session?.workspaceBindingIds[0];
      if (!session || !workspaceId || await this.database.surfaceHeld(session.sessionId)) return false;
      const context = await this.resolutionContext(workspaceId, session);
      try {
        if (session.state === 'closed') await this.endpointResolver.releaseSession?.(session.requested, context);
        else await this.endpointResolver.releaseHold?.(session.requested, context);
      } catch {
        return this.waitForTurn(item);
      }
      return false;
    });
  }

  async reconcileRecordedArtifacts(): Promise<void> {
    const tasks = await this.database.listTasks();
    for (const task of tasks) {
      const resolver = artifactSourceResolver(this.database, task.workspaceId);
      const stale: string[] = [];
      for (const artifact of await this.database.listArtifacts(task.taskId)) {
        if (artifact.readiness !== 'ready') continue;
        await resolveReadyFileInput(resolver, artifact.artifactId, artifact.revisionHash)
          .catch(() => stale.push(artifact.artifactId));
      }
      if (stale.length > 0) await this.database.markArtifactsUnavailable(task.workspaceId, stale, this.clock.now());
    }
  }

  reopenSession(sessionId: string, expectedUpdatedAt?: string): Promise<SessionReopenResult> {
    return serializeByKey(this.surfaceOperations, sessionId, () => this.reopen(sessionId, expectedUpdatedAt));
  }

  private async reopen(sessionId: string, expectedUpdatedAt?: string): Promise<SessionReopenResult> {
    const session = await this.requireSession(sessionId);
    if (expectedUpdatedAt !== undefined && session.updatedAt !== expectedUpdatedAt) {
      throw new Error('session changed before exact-session reopen');
    }
    const locator = session.nativeLocator;
    const workspaceId = session.workspaceBindingIds[0];
    const entry = await this.database.readTargetEntry(session.requested);
    if (entry?.operations.reopen_closed_session?.support !== 'supported') {
      return { status: 'unsupported', detail: 'exact-session reopen is not verified for this native surface' };
    }
    if (!locator || locator === PENDING_NATIVE_LOCATOR || !workspaceId) {
      return { status: 'unknown', detail: 'session has no recoverable exact native identity' };
    }
    let updated: NativeSessionRecord;
    try {
      // The owner's reopen runs beside the queue's drain, so it lets the session go once, after the reopen and any
      // attach it made were recorded or refused, never before. A release queued sooner reaches nothing under the reopen
      // (surfaceOperations defers it) but arrives late, after the wait rule's next wake, and the reopen's own release
      // could be queued beside it while the drain holds it.
      const adapter = await this.attachedAdapter(session, workspaceId, async () => {});
      if (!adapter.reopen) return { status: 'unsupported', detail: 'adapter has no exact-session reopen operation' };
      const reopened = await adapter.reopen(locator);
      if (reopened.status !== 'supported') return reopened;
      const identity = await adapter.identify(locator);
      updated = {
        ...session,
        observedAccountAlias: identity.observed.accountAlias,
        nativeVersion: identity.nativeVersion,
        observedModel: identity.observed.modelId,
        observedEffort: identity.observed.effortId,
        evidence: identity.evidence,
        state: session.state === 'closed' || session.state === 'disconnected' ? 'ready' : session.state,
        controllerInstanceId: this.instanceId,
        updatedAt: this.clock.now(),
      };
      await this.database.recordSessionReopen(updated, session.updatedAt);
    } finally {
      await this.releaseUnheld(sessionId);
    }
    this.emit({ type: 'session_reopened' });
    return { status: 'supported', value: { session: updated } };
  }
}
