import { isSafeRelativePath } from '../path.ts';
import { PROVENANCES } from '../types.ts';
import { digest, int, oneOf, record, text, timestamp, v } from '../schema.ts';
import type { WorktreeRecord } from './jobs.ts';

/** A file revision's readiness: superseded once a newer revision lands at its path, unavailable once found missing. */
export const ARTIFACT_READINESS = ['writing', 'ready', 'superseded', 'unavailable'] as const;
export type ArtifactReadiness = (typeof ARTIFACT_READINESS)[number];

export const Artifact = v.pipe(
  record({
    artifactId: text(),
    readiness: oneOf(ARTIFACT_READINESS),
    /** Absent for files explicitly supplied by the user rather than produced by a native attempt. */
    producerAttemptId: v.optional(text()),
    producerAssignmentId: v.optional(text()),
    workspaceId: text(),
    relativePath: v.pipe(text(), v.check(isSafeRelativePath, 'must be a safe relative path')),
    revisionHash: v.optional(digest()),
    /** Size of the recorded revision, when the recorder measured it. */
    byteSize: v.optional(int()),
    provenance: oneOf([...PROVENANCES, 'user_supplied']),
    accessMethod: oneOf(['live', 'snapshot', 'controller']),
    sourceTimestamp: v.optional(timestamp()),
    /** Exact source artifact when bytes were explicitly copied across a workspace boundary. */
    derivedFromArtifactId: v.optional(text()),
    /** Present together for files whose relative path is scoped to an assignment worktree. */
    worktreeId: v.optional(text()),
    baseCommit: v.optional(text()),
  }),
  v.forward(v.check((file) => (file.worktreeId === undefined) === (file.baseCommit === undefined),
    'must be present together with worktreeId'), ['baseCommit']),
  v.forward(v.check((file) => file.readiness !== 'ready' ||
    (file.revisionHash !== undefined && file.sourceTimestamp !== undefined),
  'is required, with sourceTimestamp, once the file is ready'), ['revisionHash']),
);
export type ArtifactRef = v.InferOutput<typeof Artifact>;

/** A relative path is meaningful only inside the checkout recorded on the artifact itself. */
export function artifactMatchesExecutionLocation(
  artifact: Pick<ArtifactRef, 'worktreeId' | 'baseCommit'>,
  location: { rootPath?: string; worktree?: WorktreeRecord },
): boolean {
  if (!location.worktree) return artifact.worktreeId === undefined && artifact.baseCommit === undefined;
  return artifact.worktreeId === location.worktree.worktreeId &&
    artifact.baseCommit === location.worktree.baselineCommit;
}

export type ReadyFileArtifactRef = ArtifactRef & {
  readiness: 'ready';
  revisionHash: string;
  sourceTimestamp: string;
};
