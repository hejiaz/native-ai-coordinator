// @native-ai/workspace — local-folder <-> endpoint management.
//
// The generic, provider-neutral home for moving bytes between the local workspace and a native session.
// It owns the TWO-TIER transport model (live/bridge vs snapshot/transfer), provenance stamping,
// publication guards, and the authorized workspace/tool bridge. Each mode declares its one data path,
// whose tier tierOf names, and adapters delegate the actual movement here, so file handling is not
// reimplemented vendor-by-vendor.
//
//   import { presentSource, landArtifact, tierOf } from '@native-ai/workspace';
//   const tier = tierOf(dataPath);
//   const prompt = await presentSource({ tier, workspaceDir, body, artifacts });
//   // ... submit prompt, wait for completion ...
//   const landed = await landArtifact({ tier, workspaceDir, outRel, reply });
//
// The bridge (Tier-LIVE transport for cloud sessions) is exported separately for the connector/tunnel path.

export * from './tiers.ts';
export * from './app-folder.ts';
export * from './transport.ts';
export { publishArtifact, isFresh, readReferenced, resolvePublishPath, StaleReferenceError } from './publish.ts';
export * from './bridge.ts';
export * from './mcp-server.ts';
export * from './mcp-attempt-authority.ts';
export * from './mcp-file-tools.ts';
export * from './mcp-job-tools.ts';
export * from './mcp-runtime.ts';
export * from './jobs.ts';
export * from './worktrees.ts';
export * from './transfers.ts';
export * from './workspace-tree.ts';
export type { ArtifactRef, ReadyFileArtifactRef } from '@native-ai/shared';
