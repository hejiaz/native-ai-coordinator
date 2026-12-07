import { manifestAccountGroup, observeSubscriptionResources } from '@native-ai/endpoint';
import type { SubscriptionResourceObservation } from '@native-ai/endpoint';
import {
  catalogTargetId,
  sameResolvedTarget,
  workspacePermitsTarget,
  sha256,
  type ResolvedTarget,
  type SubscriptionResourceEvidence,
  type SubscriptionResourceRecord,
  type SubscriptionResourceWindow,
} from '@native-ai/shared';

import type { CoordinatorDatabase } from '../database.ts';
import type {
  Clock,
  EndpointResolver,
  SubscriptionResourceRefreshResult,
} from '../runtime/contracts.ts';
import { subscriptionQuotaScope, type SubscriptionQuotaScope } from './resource-scope.ts';
import { isUnavailable } from '../runtime/native-observations.ts';
import { artifactSourceResolver } from '../runtime/input-artifact-authority.ts';

export interface ResourceRefreshDependencies {
  database: CoordinatorDatabase;
  endpointResolver: EndpointResolver;
  clock: Clock;
}

export async function refreshSubscriptionResource(
  dependencies: ResourceRefreshDependencies,
  workspaceId: string,
  targetId: string,
  expectedResourceRevision: number,
): Promise<SubscriptionResourceRefreshResult> {
  const [targets, workspace] = await Promise.all([
    dependencies.database.readTargets(),
    dependencies.database.readWorkspace(workspaceId),
  ]);
  if (!workspace) throw new Error(`unknown workspace: ${workspaceId}`);
  const target = exactResourceTarget(targets.map(({ entry }) => entry), targetId);
  if (!workspacePermitsTarget(workspace.accountParticipation, { accountBindingId: target.key.accountBindingId,
    accountGroupId: manifestAccountGroup(target.key.providerId, target.key.nativeModeId).id })) {
    throw new Error('resource target account does not participate in this workspace');
  }
  const adapter = await dependencies.endpointResolver.resolve(target, {
    workspaceId,
    workspaceRoot: workspace.rootPath,
    additionalWorkspaceRoots: [...workspace.additionalRootPaths],
    resolveArtifact: artifactSourceResolver(dependencies.database, workspaceId),
  });
  if (isUnavailable(adapter)) return { status: adapter.status, detail: adapter.detail };
  const [sessions, activeTurns] = await Promise.all([
    dependencies.database.listSessions(workspaceId), dependencies.database.listActiveTurns(),
  ]);
  const busy = new Set(activeTurns.map(({ sessionId }) => sessionId));
  const idleControlSurfaceAvailable = !sessions.some((session) =>
    sameResolvedTarget(session.requested, target) && busy.has(session.sessionId));
  const observed = await observeSubscriptionResources(adapter, { idleControlSurfaceAvailable });
  if (observed.status !== 'supported') return observed;
  const record = await persistSubscriptionResourceObservation(
    dependencies.database, observed.value, expectedResourceRevision,
  );
  return {
    status: 'supported',
    record,
    snapshotRevision: await dependencies.database.subscriptionResourceRevision(),
  };
}

export async function persistSubscriptionResourceObservation(
  database: CoordinatorDatabase,
  observation: SubscriptionResourceObservation,
  expectedResourceRevision: number,
): Promise<SubscriptionResourceRecord> {
  const [resources, accounts] = await Promise.all([
    database.readSubscriptionResourceSnapshot(), database.listSubscriptionAccounts(),
  ]);
  const scope = subscriptionQuotaScope(accounts, observation.providerId, observation.accountBindingId);
  const prior = resources.records.find((candidate) =>
    candidate.providerId === observation.providerId &&
    candidate.quotaScopeId === scope.quotaScopeId &&
    candidate.quotaPoolId === observation.quotaPoolId);
  return database.saveSubscriptionResource(
    subscriptionResourceRecord(observation, prior, scope),
    prior?.revision ?? 0,
    expectedResourceRevision,
  );
}

/**
 * The evidence an observation leaves for its pool in its confirmed scope: the pool's one resource id and next revision,
 * with each window keeping the first reading of its current reset period as the anchor of its burn rate. Which surfaces
 * the pool covers is storage's projection over the current catalog, made on every read.
 */
export function subscriptionResourceRecord(
  observation: SubscriptionResourceObservation,
  prior: SubscriptionResourceEvidence | undefined,
  scope: SubscriptionQuotaScope,
): SubscriptionResourceEvidence {
  const resourceId = `subscription-resource:${sha256(JSON.stringify([
    observation.providerId, scope.quotaScopeId, observation.quotaPoolId,
  ])).slice(0, 40)}`;
  const previous = prior?.providerId === observation.providerId && prior.quotaScopeId === scope.quotaScopeId &&
    prior.quotaPoolId === observation.quotaPoolId ? prior : undefined;
  return {
    ...observation,
    quotaScopeId: scope.quotaScopeId,
    windows: observation.windows.map((window) => anchoredWindow(window, previous, observation.observedAt)),
    resourceId: previous?.resourceId ?? resourceId, revision: (previous?.revision ?? 0) + 1,
  };
}

function anchoredWindow(
  window: SubscriptionResourceWindow,
  prior: SubscriptionResourceEvidence | undefined,
  observedAt: string,
): SubscriptionResourceWindow {
  const { anchor: _ignored, ...reading } = window;
  if (reading.usedPercent === null) return reading;
  const previous = prior?.windows.find((candidate) =>
    candidate.windowId === reading.windowId && candidate.resetsAt === reading.resetsAt);
  const carried = previous?.anchor ??
    (previous?.usedPercent == null ? undefined : { usedPercent: previous.usedPercent, observedAt: prior!.observedAt });
  // Lower usage than the anchor means the period reset without a new reset time being reported.
  const anchor = carried && carried.usedPercent <= reading.usedPercent
    ? carried : { usedPercent: reading.usedPercent, observedAt };
  return { ...reading, anchor };
}

/** A target can report its account's allowance only when its provider package supports the observation. */
export function reportsAllowance(entry: { operations: { subscription_resources?: { support: string } } }): boolean {
  return entry.operations.subscription_resources?.support === 'supported';
}

function exactResourceTarget(
  entries: readonly {
    surfaceId: string;
    providerId: string;
    accountBindingId: string;
    nativeModeId: string;
    modelId: string;
    effortIds: readonly string[];
    operations: { subscription_resources?: { support: string } };
  }[],
  targetId: string,
): ResolvedTarget {
  for (const entry of entries) {
    for (const effortId of entry.effortIds) {
      if (catalogTargetId(entry.surfaceId, effortId) !== targetId) continue;
      if (!reportsAllowance(entry)) {
        throw new Error('subscription resource observation is not supported for this catalog surface');
      }
      return {
        targetId,
        surfaceId: entry.surfaceId,
        key: {
          providerId: entry.providerId,
          accountBindingId: entry.accountBindingId,
          nativeModeId: entry.nativeModeId,
          modelId: entry.modelId,
          effortId,
        },
      };
    }
  }
  throw new Error(`unknown subscription resource target: ${targetId}`);
}
