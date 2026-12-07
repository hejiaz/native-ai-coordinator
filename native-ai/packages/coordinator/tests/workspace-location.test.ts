import assert from 'node:assert/strict';
import test from 'node:test';

import type { ReadyFileArtifactRef, WorktreeRecord } from '@native-ai/shared';
import { artifactMatchesExecutionLocation } from '@native-ai/shared';
import {
  assignmentExecutionLocationFromSnapshot,
} from '../src/runtime/workspace-location.ts';

const artifact: ReadyFileArtifactRef = {
  artifactId: 'artifact:one', workspaceId: 'workspace:one', relativePath: 'working/result.md',
  revisionHash: 'a'.repeat(64), readiness: 'ready', producerAttemptId: 'attempt:one',
  producerAssignmentId: 'assignment:one', provenance: 'native_write', accessMethod: 'live',
  sourceTimestamp: '2026-09-19T00:00:00.000Z', worktreeId: 'worktree:producer', baseCommit: 'b'.repeat(40),
};
const producer: WorktreeRecord = {
  worktreeId: 'worktree:producer', workspaceId: 'workspace:one', assignmentId: 'assignment:one',
  rootPath: '/tmp/producer', baselineCommit: 'b'.repeat(40), state: 'active',
  createdAt: '2026-09-19T00:00:00.000Z', updatedAt: '2026-09-19T00:00:00.000Z',
};

test('artifact resolution never reinterprets a path under another checkout', () => {
  assert.equal(artifactMatchesExecutionLocation(artifact, { rootPath: '/tmp/producer', worktree: producer }), true);
  assert.equal(artifactMatchesExecutionLocation(artifact, { rootPath: '/tmp/main' }), false);
  // Fail-closed against the main checkout: a partially-stamped artifact (exactly one of
  // worktreeId/baseCommit set) must NOT match. Both fields must be unset to bind to main.
  assert.equal(
    artifactMatchesExecutionLocation({ ...artifact, baseCommit: undefined }, { rootPath: '/tmp/main' }),
    false,
  );
  assert.equal(
    artifactMatchesExecutionLocation({ ...artifact, worktreeId: undefined }, { rootPath: '/tmp/main' }),
    false,
  );
  assert.equal(
    artifactMatchesExecutionLocation(
      { ...artifact, worktreeId: undefined, baseCommit: undefined },
      { rootPath: '/tmp/main' },
    ),
    true,
  );
  assert.equal(artifactMatchesExecutionLocation(artifact, {
    rootPath: '/tmp/other', worktree: { ...producer, worktreeId: 'worktree:other', rootPath: '/tmp/other' },
  }), false);
  assert.equal(artifactMatchesExecutionLocation({ ...artifact, worktreeId: undefined, baseCommit: undefined }, {
    rootPath: '/tmp/producer', worktree: producer,
  }), false);
});

test('a copy a Merge or a Remove holds is still where its session and its outputs are found, until it is removed',
  () => {
    // A Remove takes its copy before it reads whether a session still works there, and gives the copy back if one
    // does; it deletes the folder only once none does. Meanwhile the session and its outputs are where they were.
    const workspace = { workspaceId: 'workspace:one', rootPath: '/tmp/main' };
    for (const state of ['integrating', 'removing'] as const) {
      const copy = { ...producer, state };
      assert.equal(assignmentExecutionLocationFromSnapshot(workspace, [copy], copy).rootPath, '/tmp/producer');
    }
    const removed = { ...producer, state: 'removed' as const };
    assert.throws(() => assignmentExecutionLocationFromSnapshot(workspace, [removed], removed),
      /worktree is unavailable: worktree:producer/);
  });
