import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { makeFifo, settledOn } from '../../shared/test/fifo-support.ts';
import { WorkspaceMcpServer, type NativeWriteRecord } from '../src/mcp-server.ts';

test('workspace writes remain drafts until an exact revision is explicitly published', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-publication-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const records: NativeWriteRecord[] = [];
  const mcp = new WorkspaceMcpServer(
    { workspace: root, working: join(root, 'working') },
    (record) => { records.push(record); },
    'connection:one',
  );

  const written = JSON.parse((await mcp.callTool('workspace_write', {
    path: 'report.md', content: '# Candidate\n',
  })).content[0]!.text) as { sha256: string; readiness: string };
  assert.equal(written.readiness, 'writing');
  assert.equal(records[0]?.readiness, 'writing');

  const missingRevision = await mcp.callTool('workspace_publish', { path: 'report.md' });
  assert.equal(missingRevision.isError, true);

  const published = JSON.parse((await mcp.callTool('workspace_publish', {
    path: 'report.md', expectedSha256: written.sha256,
  })).content[0]!.text) as { sha256: string; readiness: string };
  assert.equal(published.readiness, 'ready');
  assert.equal(records[1]?.readiness, 'ready');
  assert.equal(await readFile(join(root, 'working', 'report.md'), 'utf8'), '# Candidate\n');
});

test('a rejected durable draft record prevents the filesystem mutation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-publication-failure-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mcp = new WorkspaceMcpServer(
    { workspace: root, working: join(root, 'working') },
    () => { throw new Error('database unavailable'); },
    'connection:one',
  );

  const result = await mcp.callTool('workspace_write', { path: 'untracked.md', content: 'must not land' });

  assert.equal(result.isError, true);
  await assert.rejects(() => access(join(root, 'working', 'untracked.md')));
});

test('publishing refuses a stale revision without changing the working file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-publication-stale-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mcp = new WorkspaceMcpServer(
    { workspace: root, working: join(root, 'working') }, undefined, 'connection:one',
  );
  await mcp.callTool('workspace_write', { path: 'report.md', content: 'current' });

  const result = await mcp.callTool('workspace_publish', {
    path: 'report.md', expectedSha256: createHash('sha256').update('stale').digest('hex'),
  });

  assert.equal(result.isError, true);
  assert.equal(await readFile(join(root, 'working', 'report.md'), 'utf8'), 'current');
});

test('reading or publishing a FIFO is refused, not waited on', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-publication-fifo-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'working'));
  const fifo = makeFifo(join(root, 'working', 'pipe.md'));
  const mcp = new WorkspaceMcpServer({ workspace: root, working: join(root, 'working') }, undefined, 'connection:one');
  const call = async (name: string, args: Record<string, unknown>) => {
    if ((await mcp.callTool(name, args)).isError) throw new Error(`${name} refused`);
  };
  assert.equal(await settledOn(fifo, call('workspace_read', { path: 'working/pipe.md' })), 'refused');
  const expectedSha256 = createHash('sha256').update('').digest('hex');
  assert.equal(await settledOn(fifo, call('workspace_publish', { path: 'pipe.md', expectedSha256 })), 'refused');
});
