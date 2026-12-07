// App-owned capability catalog. This records what the interfaces and the connected
// account CURRENTLY expose — nothing about what the user permits (that is policy.ts, a separate input; neither
// can manufacture the other).
//
// Operation support is a THREE-valued fact per operation (supported/unsupported/unknown), each carrying its own
// evidence. A successful connection does NOT promote every operation to supported, so only an explicit 'supported'
// record counts — 'unknown' fails closed.

import {
  bool, CAPABILITY_EVIDENCE_SOURCES, catalogTargetId, INTEGRATION_MATURITIES, OperationCapabilities, oneOf, record,
  text, texts, timestamp, v, type NativeOperation, type OperationSupport, type ResolvedTarget,
} from '@native-ai/shared';

export type { CapabilityEvidenceSource, OperationSupport } from '@native-ai/shared';

/** A list that, like every catalog record, is read and never edited. */
const frozen = <const T extends v.GenericSchema<unknown, unknown[]>>(items: T) => v.pipe(items, v.readonly());

/** One discovered execution surface: a real combination the native product offers to the account.
 *  Not a Cartesian product of every model×mode — only combinations discovery actually reported. */
const CatalogEntry = record({
  surfaceId: text(),
  providerId: text(),
  accountBindingId: text(),
  nativeModeId: text(),
  modelId: text(),
  /** Selectable effort ids. A surface without selectable effort exposes only ['provider_default']. */
  effortIds: frozen(texts({ nonEmpty: true, unique: true })),
  /** Every operation, each with its own support and evidence. */
  operations: OperationCapabilities,
  /**
   * Whether its native session reaches the workspace itself, its data path being on the live tier. A surface handed a
   * step's files inline, on the snapshot tier, supports workspace read and write and never reaches the folder.
   */
  liveWorkspace: v.optional(bool()),
  /** Projection of the mode's existing native report export; never an arbitrary conversion promise. */
  nativeExport: v.optional(v.literal('pdf')),
  /**
   * Whether this surface can plan, copied from its provider package's planner flag, which marks each plain chat and
   * each official client's coding mode; absent, as there, means it cannot (see `servesAsPlanner`).
   */
  planner: v.optional(v.literal(true)),
  /** How mature its provider package's integration is, read from the package; absent when it declares none. */
  maturity: v.optional(oneOf(INTEGRATION_MATURITIES)),
  /** Provenance of THIS catalog entry: where the combination itself was discovered. */
  source: oneOf(CAPABILITY_EVIDENCE_SOURCES),
  /** Confidence in the discovered combination, independent of provenance and surface maturity. */
  confidence: oneOf(['high', 'medium', 'low', 'unknown']),
  timestamp: timestamp(),
});
export type CatalogEntry = v.InferOutput<typeof CatalogEntry>;

/** Resolve a catalog row using every identity axis; partial matches are never authoritative. */
export function catalogEntryForTarget(
  entries: readonly CatalogEntry[],
  target: ResolvedTarget,
): CatalogEntry | undefined {
  if (target.targetId !== catalogTargetId(target.surfaceId, target.key.effortId)) return undefined;
  return entries.find((entry) => entry.surfaceId === target.surfaceId &&
    entry.providerId === target.key.providerId &&
    entry.accountBindingId === target.key.accountBindingId &&
    entry.nativeModeId === target.key.nativeModeId &&
    entry.modelId === target.key.modelId &&
    entry.effortIds.includes(target.key.effortId));
}

/** Whether a surface may be chosen as a planner: only one its provider package marks as able to plan. */
export function servesAsPlanner(entry: Pick<CatalogEntry, 'planner'>): boolean {
  return entry.planner === true;
}

/**
 * Whether a target reaches the workspace itself for `operations`: it supports each, on the live tier. Only such a
 * target's account may take the workspace bridge; a chat that takes a step's files inline does not reach the folder.
 */
export function reachesWorkspace(
  entry: Pick<CatalogEntry, 'operations' | 'liveWorkspace'>,
  operations: readonly NativeOperation[] = ['workspace_read', 'workspace_write'],
): boolean {
  return entry.liveWorkspace === true &&
    operations.every((operation) => entry.operations[operation]?.support === 'supported');
}

/** An entry's operations by their support, in catalog order; only an explicit 'supported' counts as supported. */
export function operationsBySupport(
  entry: Pick<CatalogEntry, 'operations'>,
): Record<OperationSupport, NativeOperation[]> {
  const split: Record<OperationSupport, NativeOperation[]> = { supported: [], unsupported: [], unknown: [] };
  for (const [operation, capability] of Object.entries(entry.operations)) {
    split[capability.support].push(operation as NativeOperation);
  }
  return split;
}
