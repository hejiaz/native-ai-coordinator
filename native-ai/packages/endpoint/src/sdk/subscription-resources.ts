import {
  SubscriptionResourceObservation as SubscriptionResourceObservationSchema, isRecord, parse, type ResolvedTarget,
} from '@native-ai/shared';

import {
  AdapterOperationError,
  adapterChecked,
  type NativeAdapter,
  type OptionalOperationResult,
  type SubscriptionResourceObservation,
} from './adapter.ts';

export async function observeSubscriptionResources(
  adapter: NativeAdapter,
  options: { idleControlSurfaceAvailable?: boolean } = {},
): Promise<OptionalOperationResult<SubscriptionResourceObservation>> {
  const capability = adapter.capabilities().operations.subscription_resources;
  if (capability.support === 'unsupported' || !adapter.observeResources) {
    return {
      status: capability.support === 'unsupported' ? 'unsupported' : 'unknown',
      detail: capability.limitations ??
        'subscription resource observation is not established for this native surface',
    };
  }
  const impact = adapter.resourceObservationImpact;
  if (!impact) {
    return { status: 'unknown', detail: 'subscription resource observation impact is not declared' };
  }
  if (impact === 'requires_idle_control_surface' && options.idleControlSurfaceAvailable !== true) {
    return { status: 'unknown', detail: 'subscription resource observation requires an idle control surface' };
  }
  const result = await adapter.observeResources();
  if (result.status !== 'supported') return result;
  const value = validateResourceObservation(result.value);
  if (value.interactionImpact !== impact) {
    throw new AdapterOperationError('subscription resource observation impact differs from the declared operation');
  }
  return { status: 'supported', value };
}

export interface CodexRateLimitContext {
  target: ResolvedTarget;
  quotaPoolId: string;
  observedAt: string;
  expiresAt: string;
}

/**
 * Maps the Codex App Server account/rateLimits/read response without issuing a model turn. The payload's optional
 * backend `accountId` is not the binding's identity: callers prove the exact login through account/read on the same
 * app-server first.
 */
export function parseCodexRateLimitsResponse(
  raw: unknown,
  context: CodexRateLimitContext,
): SubscriptionResourceObservation {
  const root = object(raw, 'Codex rate-limit response');
  const buckets = resourceBuckets(root);
  const windows = buckets.flatMap(([limitId, snapshot]) => {
    const normalized = object(snapshot, `rate limit ${limitId}`);
    return (['primary', 'secondary'] as const).flatMap((name) => {
      if (normalized[name] === null || normalized[name] === undefined) return [];
      const window = object(normalized[name], `${limitId}.${name}`);
      const usedPercent = percent(window.usedPercent, `${limitId}.${name}.usedPercent`);
      const duration = nullableInteger(window.windowDurationMins, `${limitId}.${name}.windowDurationMins`);
      return [{
        windowId: `${limitId}:${name}:${duration ?? 'unknown'}`,
        usedPercent,
        resetsAt: epochSeconds(window.resetsAt, `${limitId}.${name}.resetsAt`),
        durationMinutes: duration,
      }];
    });
  });
  const primary = object(buckets[0]?.[1] ?? {}, 'rateLimits');
  const planLabel = typeof primary.planType === 'string' && primary.planType.trim() ? primary.planType : null;
  const ordinaryUsageAllowed = root.ordinaryUsageAllowed === null || root.ordinaryUsageAllowed === undefined
    ? null
    : boolean(root.ordinaryUsageAllowed, 'ordinaryUsageAllowed');
  return {
    providerId: context.target.key.providerId,
    accountBindingId: context.target.key.accountBindingId,
    quotaPoolId: required(context.quotaPoolId, 'quotaPoolId'),
    state: 'fresh',
    ordinaryUsageAllowed,
    planLabel,
    windows,
    source: 'native_control_protocol',
    confidence: 'reported',
    interactionImpact: 'out_of_band',
    observedAt: timestamp(context.observedAt, 'observedAt'),
    expiresAt: timestamp(context.expiresAt, 'expiresAt'),
  };
}

/** `value` as the observation schema describes it; its scope is the adapter's own report, not compared again. */
export function validateResourceObservation(value: unknown): SubscriptionResourceObservation {
  return adapterChecked(() => parse(SubscriptionResourceObservationSchema, value, 'subscription resource observation'));
}

function resourceBuckets(root: Record<string, unknown>): Array<[string, unknown]> {
  if (root.rateLimitsByLimitId && typeof root.rateLimitsByLimitId === 'object' &&
      !Array.isArray(root.rateLimitsByLimitId)) {
    const entries = Object.entries(root.rateLimitsByLimitId as Record<string, unknown>);
    if (entries.length > 0) return entries.sort(([left], [right]) => left.localeCompare(right));
  }
  if (!root.rateLimits) throw new AdapterOperationError('Codex rate-limit response is missing rateLimits');
  const fallback = object(root.rateLimits, 'rateLimits');
  const limitId = typeof fallback.limitId === 'string' && fallback.limitId.trim() ? fallback.limitId : 'default';
  return [[limitId, fallback]];
}

function object(value: unknown, name: string): Record<string, unknown> {
  if (!isRecord(value)) throw new AdapterOperationError(`${name} must be an object`);
  return value;
}

function required(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new AdapterOperationError(`${name} is required`);
  return value.trim();
}

function boolean(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new AdapterOperationError(`${name} must be boolean`);
  return value;
}

function percent(value: unknown, name: string): number {
  if (!Number.isFinite(value) || (value as number) < 0 || (value as number) > 100) {
    throw new AdapterOperationError(`${name} must be from 0 through 100`);
  }
  return value as number;
}

function nullableInteger(value: unknown, name: string): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new AdapterOperationError(`${name} must be a non-negative integer or null`);
  }
  return value as number;
}

function epochSeconds(value: unknown, name: string): string | null {
  const seconds = nullableInteger(value, name);
  return seconds === null ? null : new Date(seconds * 1000).toISOString();
}

function timestamp(value: string, name: string): string {
  if (!value || !Number.isFinite(Date.parse(value))) throw new AdapterOperationError(`${name} must be a timestamp`);
  return value;
}
