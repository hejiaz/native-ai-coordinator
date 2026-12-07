// Public publication helpers enforce the workspace boundary themselves. They may be called without an MCP
// bridge in front of them, so traversal and symlink escapes must be rejected at this layer too.

import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  publishArtifact,
  isFresh,
  readReferenced,
} from '../src/publish.ts';
import { sha256, type ReadyFileArtifactRef } from '@native-ai/shared';
import { makeFifo, settledOn } from '../../shared/test/fifo-support.ts';

async function dirs(): Promise<{ workspace: string; outside: string }> {
  const root = await fs.mkdtemp(join(tmpdir(), 'ws-publish-'));
  const workspace = join(root, 'workspace');
  const outside = join(root, 'outside');
  await fs.mkdir(join(workspace, 'working'), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  return { workspace, outside };
}

test('ordinary publish/read stays stable inside the workspace', async () => {
  const { workspace } = await dirs();
  const ref = await publishArtifact({
    artifactId: 'artifact-result',
    workspaceDir: workspace,
    workspaceId: 'workspace-1',
    relPath: 'working/result.json',
    bytes: '{"ok":true}',
    producerAttemptId: 'attempt-1',
  });
  assert.equal(await readReferenced(workspace, ref), '{"ok":true}');
  assert.equal(await isFresh(workspace, ref), true);
});

test('publication helpers reject parent traversal', async () => {
  const { workspace } = await dirs();
  const escaped: ReadyFileArtifactRef = {
    artifactId: 'escaped', workspaceId: 'workspace-1',
    relativePath: '../outside/result.json',
    revisionHash: '00',
    producerAttemptId: 'attacker', readiness: 'ready', provenance: 'controller_authored', accessMethod: 'controller',
    sourceTimestamp: new Date().toISOString(),
  };
  await assert.rejects(
    () => publishArtifact({ artifactId: 'x', workspaceDir: workspace, workspaceId: 'workspace-1', relPath: escaped.relativePath, bytes: 'x', producerAttemptId: 'test' }),
    /parent traversal|escapes/,
  );
  await assert.rejects(() => isFresh(workspace, escaped), /parent traversal|escapes/);
  await assert.rejects(() => readReferenced(workspace, escaped), /parent traversal|escapes/);
});

test('publication helpers reject symlinked directories that escape the workspace', async () => {
  const { workspace, outside } = await dirs();
  await fs.writeFile(join(outside, 'existing.json'), '{"outside":true}', 'utf8');
  await fs.symlink(outside, join(workspace, 'escape'));
  const escaped: ReadyFileArtifactRef = {
    artifactId: 'escaped', workspaceId: 'workspace-1',
    relativePath: 'escape/existing.json',
    revisionHash: '00',
    producerAttemptId: 'attacker', readiness: 'ready', provenance: 'controller_authored', accessMethod: 'controller',
    sourceTimestamp: new Date().toISOString(),
  };
  await assert.rejects(
    () => publishArtifact({ artifactId: 'x', workspaceDir: workspace, workspaceId: 'workspace-1', relPath: 'escape/new.json', bytes: 'x', producerAttemptId: 'test' }),
    /symlink escape|escapes/,
  );
  await assert.rejects(() => isFresh(workspace, escaped), /symlink escape|escapes/);
  await assert.rejects(() => readReferenced(workspace, escaped), /symlink escape|escapes/);
});

test('a freshness check or referenced read of a FIFO is refused, not waited on', async () => {
  const { workspace } = await dirs();
  const fifo = makeFifo(join(workspace, 'working', 'result.json'));
  const ref: ReadyFileArtifactRef = {
    artifactId: 'artifact-result', workspaceId: 'workspace-1', relativePath: 'working/result.json',
    revisionHash: sha256(''), producerAttemptId: 'attempt-1', readiness: 'ready', provenance: 'controller_authored',
    accessMethod: 'controller', sourceTimestamp: new Date().toISOString(),
  };
  assert.equal(await settledOn(fifo, isFresh(workspace, ref)), 'refused');
  assert.equal(await settledOn(fifo, readReferenced(workspace, ref)), 'refused');
});
