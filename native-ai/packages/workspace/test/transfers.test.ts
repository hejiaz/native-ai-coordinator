import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { sha256, type GrantOfKind, type ReadyFileArtifactRef } from '@native-ai/shared';
import { transferArtifactAcrossWorkspaces } from '../src/transfers.ts';

test('an exact active transfer grant copies only the pinned artifact revision into a separate workspace', async (t) => {
  const source = await mkdtemp(join(tmpdir(), 'native-ai-transfer-source-'));
  const destination = await mkdtemp(join(tmpdir(), 'native-ai-transfer-destination-'));
  t.after(() => Promise.all([rm(source, { recursive: true, force: true }), rm(destination, { recursive: true, force: true })]));
  await writeFile(join(source, 'private-summary.md'), 'reviewed deidentified question');
  const artifact = sourceArtifact('private-summary.md', 'reviewed deidentified question');
  const grant = transferGrant(artifact, 'working/transfers/question.md');

  const result = await transferArtifactAcrossWorkspaces({
    sourceWorkspaceId: 'workspace:private', sourceWorkspaceDir: source, sourceArtifact: artifact,
    destinationWorkspaceId: 'workspace:public', destinationWorkspaceDir: destination,
    destinationArtifactId: 'artifact:public-question', destinationRelativePath: 'working/transfers/question.md',
    transferGrant: grant,
  });

  assert.equal(await readFile(join(destination, 'working/transfers/question.md'), 'utf8'), 'reviewed deidentified question');
  assert.equal(result.artifact.workspaceId, 'workspace:public');
  assert.equal(result.sourceArtifactId, artifact.artifactId);
  assert.equal(result.transferGrantId, grant.grantId);
});

test('cross-workspace transfer fails closed on a revoked, widened, or stale grant before writing', async (t) => {
  const source = await mkdtemp(join(tmpdir(), 'native-ai-transfer-source-'));
  const destination = await mkdtemp(join(tmpdir(), 'native-ai-transfer-destination-'));
  t.after(() => Promise.all([rm(source, { recursive: true, force: true }), rm(destination, { recursive: true, force: true })]));
  await writeFile(join(source, 'private-summary.md'), 'exact source');
  const artifact = sourceArtifact('private-summary.md', 'exact source');
  const base = {
    sourceWorkspaceId: 'workspace:private', sourceWorkspaceDir: source, sourceArtifact: artifact,
    destinationWorkspaceId: 'workspace:public', destinationWorkspaceDir: destination,
    destinationArtifactId: 'artifact:public-question', destinationRelativePath: 'working/transfers/question.md',
  };
  for (const grant of [
    { ...transferGrant(artifact, base.destinationRelativePath), state: 'revoked' as const },
    { ...transferGrant(artifact, base.destinationRelativePath), subjectId: 'workspace:other' },
    { ...transferGrant(artifact, base.destinationRelativePath), payload: {
      ...transferGrant(artifact, base.destinationRelativePath).payload, sourceRevisionHash: '0'.repeat(64),
    } },
  ]) {
    await assert.rejects(() => transferArtifactAcrossWorkspaces({ ...base, transferGrant: grant }), /grant/);
  }
  await assert.rejects(() => stat(join(destination, base.destinationRelativePath)), /ENOENT/);

  await writeFile(join(source, 'private-summary.md'), 'changed after approval');
  await assert.rejects(
    () => transferArtifactAcrossWorkspaces({ ...base, transferGrant: transferGrant(artifact, base.destinationRelativePath) }),
    /changed since it was referenced/,
  );
  await assert.rejects(() => stat(join(destination, base.destinationRelativePath)), /ENOENT/);
});

test('cross-workspace transfer never overwrites an existing destination file', async (t) => {
  const source = await mkdtemp(join(tmpdir(), 'native-ai-transfer-source-'));
  const destination = await mkdtemp(join(tmpdir(), 'native-ai-transfer-destination-'));
  t.after(() => Promise.all([rm(source, { recursive: true, force: true }), rm(destination, { recursive: true, force: true })]));
  await writeFile(join(source, 'private-summary.md'), 'approved source');
  await writeFile(join(destination, 'existing.md'), 'user-owned destination');
  const artifact = sourceArtifact('private-summary.md', 'approved source');

  await assert.rejects(() => transferArtifactAcrossWorkspaces({
    sourceWorkspaceId: 'workspace:private', sourceWorkspaceDir: source, sourceArtifact: artifact,
    destinationWorkspaceId: 'workspace:public', destinationWorkspaceDir: destination,
    destinationArtifactId: 'artifact:public-question', destinationRelativePath: 'existing.md',
    transferGrant: transferGrant(artifact, 'existing.md'),
  }), /EEXIST/);
  assert.equal(await readFile(join(destination, 'existing.md'), 'utf8'), 'user-owned destination');
});

test('cross-workspace transfer fails closed when source and destination workspaces are identical', async (t) => {
  const source = await mkdtemp(join(tmpdir(), 'native-ai-transfer-same-source-'));
  const destination = await mkdtemp(join(tmpdir(), 'native-ai-transfer-same-destination-'));
  t.after(() => Promise.all([rm(source, { recursive: true, force: true }), rm(destination, { recursive: true, force: true })]));
  await writeFile(join(source, 'private-summary.md'), 'in-place content');
  // An otherwise fully valid request whose only defect is that both workspace IDs match:
  // the artifact lives in that workspace and the active transfer grant's workspaceId/subjectId both equal it.
  const artifact = { ...sourceArtifact('private-summary.md', 'in-place content'), workspaceId: 'workspace:same' };
  const grant = { ...transferGrant(artifact, 'working/transfers/copy.md'), workspaceId: 'workspace:same', subjectId: 'workspace:same' };

  await assert.rejects(() => transferArtifactAcrossWorkspaces({
    sourceWorkspaceId: 'workspace:same', sourceWorkspaceDir: source, sourceArtifact: artifact,
    destinationWorkspaceId: 'workspace:same', destinationWorkspaceDir: destination,
    destinationArtifactId: 'artifact:same-copy', destinationRelativePath: 'working/transfers/copy.md',
    transferGrant: grant,
  }), /two distinct workspaces/);
  await assert.rejects(() => stat(join(destination, 'working/transfers/copy.md')), /ENOENT/);
});

function sourceArtifact(relativePath: string, bytes: string): ReadyFileArtifactRef {
  return {
    artifactId: 'artifact:private-summary', workspaceId: 'workspace:private', relativePath,
    revisionHash: sha256(bytes), producerAttemptId: 'attempt:source', producerAssignmentId: 'assignment:source',
    readiness: 'ready', provenance: 'native_write', accessMethod: 'live', sourceTimestamp: '2026-09-19T00:00:00.000Z',
  };
}

function transferGrant(artifact: ReadyFileArtifactRef, destinationRelativePath: string): GrantOfKind<'transfer'> {
  return {
    grantId: 'grant:transfer', workspaceId: 'workspace:private', kind: 'transfer', subjectId: 'workspace:public',
    state: 'active', revision: 1, updatedAt: '2026-09-19T00:01:00.000Z',
    payload: {
      sourceArtifactId: artifact.artifactId,
      sourceRevisionHash: artifact.revisionHash,
      destinationRelativePath,
    },
  };
}
