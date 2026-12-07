import { atomicCreate, nowIso, sha256, type GrantRecord, type ReadyFileArtifactRef } from '@native-ai/shared';
import { readReferenced } from './publish.ts';
import { WorkspaceBridge } from './bridge.ts';

export interface CrossWorkspaceTransferRequest {
  sourceWorkspaceId: string;
  sourceWorkspaceDir: string;
  sourceArtifact: ReadyFileArtifactRef;
  destinationWorkspaceId: string;
  destinationWorkspaceDir: string;
  destinationArtifactId: string;
  destinationRelativePath: string;
  transferGrant: GrantRecord;
}

export interface CrossWorkspaceTransferResult {
  artifact: ReadyFileArtifactRef;
  sourceArtifactId: string;
  transferGrantId: string;
}

/**
 * Copy one exact text artifact revision into a distinct workspace after an explicit, artifact-scoped grant.
 * The caller persists the returned artifact and grant evidence transactionally with its task state.
 */
export async function transferArtifactAcrossWorkspaces(
  request: CrossWorkspaceTransferRequest,
): Promise<CrossWorkspaceTransferResult> {
  const { sourceArtifact, transferGrant } = request;
  if (request.sourceWorkspaceId === request.destinationWorkspaceId) {
    throw new Error('cross-workspace transfer requires two distinct workspaces');
  }
  if (sourceArtifact.workspaceId !== request.sourceWorkspaceId || sourceArtifact.readiness !== 'ready') {
    throw new Error('source artifact is not a ready artifact in the declared source workspace');
  }
  if (
    transferGrant.kind !== 'transfer' || transferGrant.state !== 'active' ||
    transferGrant.workspaceId !== request.sourceWorkspaceId ||
    transferGrant.subjectId !== request.destinationWorkspaceId ||
    transferGrant.payload.sourceArtifactId !== sourceArtifact.artifactId ||
    transferGrant.payload.sourceRevisionHash !== sourceArtifact.revisionHash ||
    transferGrant.payload.destinationRelativePath !== request.destinationRelativePath
  ) {
    throw new Error('exact cross-workspace transfer grant is missing, revoked, or stale');
  }
  const bytes = await readReferenced(request.sourceWorkspaceDir, sourceArtifact);
  const destination = await new WorkspaceBridge({
    workspace: request.destinationWorkspaceDir,
    working: request.destinationWorkspaceDir,
  }).resolveInsideWorkspace(request.destinationRelativePath, 'cross-workspace transfer');
  await atomicCreate(destination, bytes, { fileMode: 0o600 });
  const artifact: ReadyFileArtifactRef = {
    artifactId: request.destinationArtifactId,
    workspaceId: request.destinationWorkspaceId,
    relativePath: request.destinationRelativePath,
    revisionHash: sha256(bytes),
    producerAttemptId: `transfer:${transferGrant.grantId}`,
    readiness: 'ready',
    provenance: sourceArtifact.provenance,
    accessMethod: 'controller',
    sourceTimestamp: sourceArtifact.sourceTimestamp ?? nowIso(),
    derivedFromArtifactId: sourceArtifact.artifactId,
  };
  return {
    artifact,
    sourceArtifactId: sourceArtifact.artifactId,
    transferGrantId: transferGrant.grantId,
  };
}
