// The two-tier local-folder <-> endpoint model.
//
// Native surfaces offer several "access methods", but for the purpose of moving bytes between the local
// workspace and a native session they collapse into exactly TWO tiers, distinguished by WHO moves the bytes:
//
//   Tier LIVE     — the native session reaches the CURRENT workspace itself (it works in the workspace
//                   folder) and writes its artifact back directly. The result carries `native_write`
//                   provenance and is fresh by construction (it read current bytes).
//
//   Tier SNAPSHOT — the coordinator moves the bytes: it inlines a designated SNAPSHOT of the source into the
//                   session's message and later collects and validates the exported result back onto disk.
//                   The result carries `native_export_to_local` provenance and its freshness must be tracked.
//
// A provider surface therefore does NOT need bespoke file code. Each mode declares its one data path; this
// module owns the actual movement for both tiers. That is the whole point: byte movement is generic and
// two-tier, not vendor-by-vendor.

import type { DataPath, Provenance } from '@native-ai/shared';

export type { DataPath } from '@native-ai/shared';

/** Who moves the bytes. This is the universal seam callers reason about. */
export type Tier = 'live' | 'snapshot';

/** The provenance a tier's landed artifact carries when it lands successfully. */
export const TIER_PROVENANCE: Record<Tier, Provenance> = {
  live: 'native_write',
  snapshot: 'native_export_to_local',
};

/** Map a concrete data-path mechanism to its tier. The only place this mapping lives. */
export function tierOf(dataPath: DataPath): Tier {
  return dataPath === 'folder' ? 'live' : 'snapshot';
}
