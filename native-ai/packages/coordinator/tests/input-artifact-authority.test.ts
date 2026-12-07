import assert from 'node:assert/strict';
import test from 'node:test';

import type { ArtifactRef, ReadyFileArtifactRef, WorktreeRecord } from '@native-ai/shared';

import type { CoordinatorDatabase } from '../src/index.ts';
import { artifactSourceResolver } from '../src/runtime/input-artifact-authority.ts';

const WORKSPACE_ROOT = '/workspace';
const WORKTREE_ROOT = '/worktrees/copy';
const BASELINE = 'a'.repeat(40);
const READY: ReadyFileArtifactRef = {
  artifactId: 'artifact:report', workspaceId: 'workspace-1', relativePath: 'report.md', revisionHash: 'f'.repeat(64),
  readiness: 'ready', producerAttemptId: 'attempt:producer', provenance: 'native_write', accessMethod: 'live',
  sourceTimestamp: '2026-10-30T00:00:00.000Z',
};
const IN_WORKTREE: ReadyFileArtifactRef = { ...READY, worktreeId: 'copy', baseCommit: BASELINE };

function worktree(overrides: Partial<WorktreeRecord> = {}): WorktreeRecord {
  return {
    worktreeId: 'copy', workspaceId: 'workspace-1', assignmentId: 'assignment:copy', rootPath: WORKTREE_ROOT,
    baselineCommit: BASELINE, state: 'active', createdAt: READY.sourceTimestamp, updatedAt: READY.sourceTimestamp,
    ...overrides,
  };
}

/** The resolver over one stored row and the workspace's worktrees, as storage would return them. */
function resolve(artifact: ArtifactRef, worktrees: WorktreeRecord[] = [worktree()]) {
  const database = {
    readArtifact: async (artifactId: string) => artifactId === artifact.artifactId ? artifact : undefined,
    readWorkspace: async (workspaceId: string) => workspaceId === 'workspace-1' ? {
      workspaceId, rootPath: WORKSPACE_ROOT, additionalRootPaths: [], displayName: 'Fixture', accountParticipation: [],
    } : undefined,
    listWorktrees: async () => worktrees,
  } as unknown as CoordinatorDatabase;
  return artifactSourceResolver(database, 'workspace-1')(artifact.artifactId);
}

test('a ready file of the workspace resolves with the root of the checkout recorded on it', async () => {
  assert.deepEqual(await resolve(READY), { artifact: READY, sourceRoot: WORKSPACE_ROOT });
  assert.deepEqual(await resolve(IN_WORKTREE), { artifact: IN_WORKTREE, sourceRoot: WORKTREE_ROOT });
});

// A refusal names the file by its path, the name the planner's brief shows; another workspace's path is not shown.
test('a row of this workspace that is not a ready file in its own checkout resolves to its path alone', async () => {
  const refused: Array<[string, ArtifactRef, WorktreeRecord[]?]> = [
    ['being written', { ...READY, readiness: 'writing' }],
    ['superseded', { ...READY, readiness: 'superseded' }],
    ['unavailable', { ...READY, readiness: 'unavailable' }],
    ['in a copy whose baseline moved', IN_WORKTREE, [worktree({ baselineCommit: 'b'.repeat(40) })]],
    ['in a removed copy', IN_WORKTREE, [worktree({ state: 'removed' })]],
    ['in a copy of another workspace', IN_WORKTREE, [worktree({ workspaceId: 'workspace-other' })]],
  ];
  for (const [why, artifact, worktrees] of refused) {
    assert.deepEqual(await resolve(artifact, worktrees), { unresolvedPath: 'report.md' }, `a row ${why}`);
  }
  assert.equal(await resolve({ ...READY, workspaceId: 'workspace-other' }), undefined, 'a row of another workspace');
});
