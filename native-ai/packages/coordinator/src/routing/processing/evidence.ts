import { resolveReadyFileInput } from '@native-ai/endpoint';
import type { ArtifactRef, TaskRecord } from '@native-ai/shared';
import type { CoordinatorDatabase } from '../../database.ts';
import { artifactSourceResolver } from '../../runtime/input-artifact-authority.ts';

/** The file artifacts among these whose bytes no longer match the revision collected from their producer. */
export async function changedArtifacts(
  database: CoordinatorDatabase,
  task: TaskRecord,
  artifacts: readonly ArtifactRef[],
  artifactIds: readonly string[],
): Promise<ArtifactRef[]> {
  const resolver = artifactSourceResolver(database, task.workspaceId);
  const changed: ArtifactRef[] = [];
  for (const artifactId of artifactIds) {
    const artifact = artifacts.find((candidate) => candidate.artifactId === artifactId);
    if (!artifact) continue;
    await resolveReadyFileInput(resolver, artifactId, artifact.revisionHash).catch(() => changed.push(artifact));
  }
  return changed;
}
