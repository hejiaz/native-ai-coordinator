import { int, num, oneOf, percent, record, text, texts, timestamp, v, variant } from '../schema.ts';

const CONFIDENCE = ['reported', 'derived', 'unknown'] as const;

export const Usage = record({
  usageId: text(),
  taskId: text(),
  attemptId: v.optional(text()),
  providerMeasurement: text(),
  units: text(),
  value: v.nullable(num(0)),
  scope: text(),
  observedAt: timestamp(),
  confidence: oneOf(CONFIDENCE),
});
export type UsageRecord = v.InferOutput<typeof Usage>;

export const SUBSCRIPTION_RESOURCE_SOURCES = [
  'native_control_protocol', 'provider_usage_ui', 'completion_metadata', 'local_ledger',
] as const;
export type SubscriptionResourceSource = (typeof SUBSCRIPTION_RESOURCE_SOURCES)[number];

const windowEntries = {
  windowId: text(),
  usedPercent: v.nullable(percent()),
  resetsAt: v.nullable(timestamp()),
  /** The provider-reported length of the window; absent or null when the provider does not say. */
  durationMinutes: v.optional(v.nullable(int(1))),
};
export const SubscriptionResourceWindow = record({
  ...windowEntries,
  /** The first known reading in the current reset period, from which a burn rate is measured. */
  anchor: v.optional(record({ usedPercent: percent(), observedAt: timestamp() })),
});
export type SubscriptionResourceWindow = v.InferOutput<typeof SubscriptionResourceWindow>;

const windowList = <const W extends v.GenericSchema<{ windowId: string }>>(window: W) => v.pipe(
  v.array(window, 'must be an array'),
  v.check((windows) => new Set(windows.map(({ windowId }) => windowId)).size === windows.length,
    'must not repeat a window id'),
);

const observedEntries = {
  providerId: text(),
  accountBindingId: text(),
  quotaPoolId: text(),
  ordinaryUsageAllowed: v.nullable(v.boolean('must be a boolean or null')),
  planLabel: v.nullable(text()),
  windows: windowList(record(windowEntries)),
  source: oneOf(SUBSCRIPTION_RESOURCE_SOURCES),
  confidence: oneOf(CONFIDENCE),
  interactionImpact: oneOf(['out_of_band', 'requires_idle_control_surface']),
  observedAt: timestamp(),
};

/** Fresh evidence is always bounded. */
const byFreshness = <const E extends v.ObjectEntries>(entries: E) => variant('state', [
  record({ ...entries, state: v.literal('fresh'), expiresAt: timestamp() }),
  record({ ...entries, state: oneOf(['stale', 'unknown']), expiresAt: v.optional(timestamp()) }),
]);

/** Account/quota-pool state as an adapter observes it, without starting an inference turn. */
export const SubscriptionResourceObservation = byFreshness(observedEntries);
export type SubscriptionResourceObservation = v.InferOutput<typeof SubscriptionResourceObservation>;

const resourceEntries = {
  resourceId: text(),
  ...observedEntries,
  quotaScopeId: text(),
  revision: int(1),
  windows: windowList(SubscriptionResourceWindow),
};

/** Durable evidence keeps the observing binding and quota scope; catalog coverage is never persisted. */
export const SubscriptionResourceEvidence = byFreshness(resourceEntries);
export type SubscriptionResourceEvidence = v.InferOutput<typeof SubscriptionResourceEvidence>;

/** Current exact catalog coverage is projected when the stored evidence is read. */
export const SubscriptionResource = byFreshness({ ...resourceEntries, surfaceIds: texts({ unique: true }) });
export type SubscriptionResourceRecord = v.InferOutput<typeof SubscriptionResource>;
