import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { CoordinatorDatabase } from '@native-ai/coordinator';
import type { ReadyFileArtifactRef } from '@native-ai/shared';
import { WorkspaceTransferService } from '../main/workspace/transfers.ts';

test('workspace transfer execution rejects a preview revision not explicitly approved', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-transfer-revision-'));
  const sourceRoot = join(root, 'source');
  const destinationRoot = join(root, 'destination');
  const bytes = 'revision-pinned source';
  await mkdir(sourceRoot);
  await mkdir(destinationRoot);
  await writeFile(join(sourceRoot, 'result.txt'), bytes, 'utf8');

  const sourceArtifact: ReadyFileArtifactRef = {
    artifactId: 'artifact:source',
    workspaceId: 'workspace:source',
    relativePath: 'result.txt',
    revisionHash: createHash('sha256').update(bytes).digest('hex'),
    producerAttemptId: 'attempt:source',
    readiness: 'ready',
    provenance: 'native_write',
    accessMethod: 'live',
    sourceTimestamp: new Date().toISOString(),
  };
  let persisted: { artifact?: ReadyFileArtifactRef; grantState?: string } = {};
  const database = {
    readArtifact: async () => sourceArtifact,
    readTask: async () => ({ workspaceId: 'workspace:destination', instructionRevision: 1 }),
    readWorkspace: async (workspaceId: string) => workspaceId === 'workspace:source'
      ? { workspaceId, rootPath: sourceRoot }
      : { workspaceId, rootPath: destinationRoot },
    putGrant: async () => undefined,
    completeArtifactTransfer: async (_taskId: string, artifact: ReadyFileArtifactRef, grant: { state: string }) => {
      persisted = { artifact, grantState: grant.state };
    },
  } as unknown as CoordinatorDatabase;

  try {
    const service = new WorkspaceTransferService(database);
    const preview = await service.preview({
      sourceArtifactId: sourceArtifact.artifactId,
      destinationTaskId: 'task:destination',
      destinationRelativePath: 'copied.txt',
    });

    await assert.rejects(
      service.execute(preview.previewToken, preview.revision + 1),
      /workspace transfer preview is missing or stale/,
    );

    const approved = await service.preview({
      sourceArtifactId: sourceArtifact.artifactId,
      destinationTaskId: 'task:destination',
      destinationRelativePath: 'copied.txt',
    });
    const result = await service.execute(approved.previewToken, approved.revision);
    assert.equal(result.artifactId, persisted.artifact?.artifactId);
    assert.equal(persisted.artifact?.derivedFromArtifactId, sourceArtifact.artifactId);
    assert.equal(persisted.artifact?.provenance, 'native_write');
    assert.equal(persisted.artifact?.sourceTimestamp, sourceArtifact.sourceTimestamp);
    assert.equal(persisted.grantState, 'revoked');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('workspace transfer preview refuses a same-workspace transfer fail-closed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-transfer-same-'));
  const workspaceRoot = join(root, 'shared');
  const bytes = 'revision-pinned source';
  await mkdir(workspaceRoot);
  await writeFile(join(workspaceRoot, 'result.txt'), bytes, 'utf8');

  const sourceArtifact: ReadyFileArtifactRef = {
    artifactId: 'artifact:source',
    workspaceId: 'workspace:shared',
    relativePath: 'result.txt',
    revisionHash: createHash('sha256').update(bytes).digest('hex'),
    producerAttemptId: 'attempt:source',
    readiness: 'ready',
    provenance: 'native_write',
    accessMethod: 'live',
    sourceTimestamp: new Date().toISOString(),
  };

  // Source artifact and destination task resolve to the SAME workspaceId, so the
  // distinct-workspace guard must fire before any one-use token or grant exists.
  let putGrantCalls = 0;
  const database = {
    readArtifact: async () => sourceArtifact,
    readTask: async () => ({ workspaceId: 'workspace:shared', instructionRevision: 1 }),
    readWorkspace: async (workspaceId: string) => ({ workspaceId, rootPath: workspaceRoot }),
    putGrant: async () => { putGrantCalls += 1; },
    completeArtifactTransfer: async () => undefined,
  } as unknown as CoordinatorDatabase;

  try {
    const service = new WorkspaceTransferService(database);
    await assert.rejects(
      service.preview({
        sourceArtifactId: sourceArtifact.artifactId,
        destinationTaskId: 'task:destination',
        destinationRelativePath: 'copied.txt',
      }),
      /workspace transfer requires two distinct workspaces/,
    );
    // Fail-closed: a rejected same-workspace preview persists no transfer grant.
    assert.equal(putGrantCalls, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
