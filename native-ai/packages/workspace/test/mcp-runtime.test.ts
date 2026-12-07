import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { WorkspaceMcpRuntimeManager } from '../src/mcp-runtime.ts';

const TOKEN = 't'.repeat(32);
const PATH_SECRET = 'p'.repeat(32);

test('managed workspace MCP lifecycle is exact, authenticated, idempotent, and secret-redacted', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-mcp-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'working'));
  const manager = new WorkspaceMcpRuntimeManager(() => '2026-09-19T00:00:00.000Z');
  t.after(() => manager.stopAll());
  const config = {
    workspaceId: 'workspace:one', workspaceRoot: root, connectionId: 'connection:one',
    bearerToken: TOKEN, pathSecret: PATH_SECRET,
  };

  const started = await manager.start(config);
  assert.equal((await manager.start(config)).endpointUrl, started.endpointUrl);
  // Fail-closed config-drift guard: re-starting the SAME (workspaceId, connectionId) with a
  // different config (here a changed bearerToken -> different fingerprint) must throw rather
  // than silently returning the stale binding bound to old secrets.
  await assert.rejects(
    () => manager.start({ ...config, bearerToken: 'z'.repeat(32) }),
    /already running for workspace:one/,
  );
  // The colliding re-start must not have replaced or duplicated the original binding.
  assert.equal((await manager.start(config)).endpointUrl, started.endpointUrl);
  assert.equal(manager.list().length, 1);
  assert.deepEqual(manager.status('workspace:one', 'connection:one'), {
    workspaceId: 'workspace:one', connectionId: 'connection:one', state: 'running',
    localOrigin: started.localOrigin, startedAt: '2026-09-19T00:00:00.000Z',
  });
  assert.doesNotMatch(JSON.stringify(manager.status('workspace:one', 'connection:one')), new RegExp(`${TOKEN}|${PATH_SECRET}`));

  const denied = await fetch(started.endpointUrl, { method: 'POST', body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/list',
  }) });
  assert.equal(denied.status, 401);
  const allowed = await fetch(started.endpointUrl, {
    method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  });
  assert.equal(allowed.status, 200);

  const other = await manager.start({
    ...config, connectionId: 'connection:other', bearerToken: 'u'.repeat(32), pathSecret: 'q'.repeat(32),
  });
  assert.notEqual(other.endpointUrl, started.endpointUrl);
  assert.equal(manager.list().length, 2);
  assert.equal(await manager.stop('workspace:one', 'connection:one'), true);
  assert.equal(manager.status('workspace:one', 'connection:one'), null);
  assert.equal(manager.status('workspace:one', 'connection:other')?.state, 'running');
  await assert.rejects(() => fetch(started.endpointUrl), /fetch failed/);
});

test('managed workspace MCP startup is loopback-only and recovery rolls back a partial restore', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-mcp-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'working'));
  const manager = new WorkspaceMcpRuntimeManager();
  t.after(() => manager.stopAll());

  const missing = join(root, 'missing');
  await assert.rejects(() => manager.restore([{
    workspaceId: 'workspace:one', workspaceRoot: root, connectionId: 'connection:one',
    bearerToken: TOKEN, pathSecret: PATH_SECRET,
  }, {
    workspaceId: 'workspace:two', workspaceRoot: missing, connectionId: 'connection:two',
    bearerToken: TOKEN, pathSecret: PATH_SECRET,
  }]), (error) => error instanceof Error && error.message.includes(missing));
  assert.deepEqual(manager.list(), []);
  await writeFile(join(root, 'file'), '');
  await assert.rejects(() => manager.start({
    workspaceId: 'workspace:one', workspaceRoot: join(root, 'file'), connectionId: 'connection:one',
    bearerToken: TOKEN, pathSecret: PATH_SECRET,
  }), { message: 'workspace root is not a directory' });
});

test('managed endpoint binds optional job tools to the exact workspace and connection', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-mcp-jobs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'working'));
  const requested: Array<{ workspaceId: string; connectionId: string }> = [];
  const manager = new WorkspaceMcpRuntimeManager(undefined, (binding) => {
    requested.push(binding);
    return {
      listApprovedJobs: async () => [],
      startApprovedJob: async () => ({ jobId: 'job:one', state: 'running' }),
      inspectJob: async (input) => ({
        jobId: 'job:one', state: 'running', terminal: false,
        stdout: { cursor: input.stdoutCursor, nextCursor: input.stdoutCursor, text: '', complete: false, truncated: false },
        stderr: { cursor: input.stderrCursor, nextCursor: input.stderrCursor, text: '', complete: false, truncated: false },
      }),
      cancelJob: async () => ({ jobId: 'job:one', state: 'cancelling' }),
    };
  });
  t.after(() => manager.stopAll());
  const started = await manager.start({
    workspaceId: 'workspace:one', workspaceRoot: root, connectionId: 'connection:one',
    bearerToken: TOKEN, pathSecret: PATH_SECRET,
  });

  const response = await fetch(started.endpointUrl, {
    method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  const body = await response.json() as { result: { tools: Array<{ name: string }> } };
  assert.equal(body.result.tools.some(({ name }) => name === 'job_start'), true);
  assert.deepEqual(requested, [{ workspaceId: 'workspace:one', connectionId: 'connection:one' }]);
});

test('managed file tools resolve every call through its exact attempt working root', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-mcp-attempt-root-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  const worktreeRoot = join(root, 'worktree');
  const otherWorktreeRoot = join(root, 'other-worktree');
  await mkdir(join(workspaceRoot, 'working'), { recursive: true });
  await mkdir(join(worktreeRoot, 'working'), { recursive: true });
  await mkdir(join(otherWorktreeRoot, 'working'), { recursive: true });
  await writeFile(join(workspaceRoot, 'identity.txt'), 'main checkout');
  await writeFile(join(worktreeRoot, 'identity.txt'), 'assignment worktree');
  await writeFile(join(otherWorktreeRoot, 'identity.txt'), 'other assignment worktree');
  const resolved: string[] = [];
  const writes: Array<{ attemptId?: string; relPath: string }> = [];
  const manager = new WorkspaceMcpRuntimeManager(
    undefined,
    undefined,
    undefined,
    {
      resolveRoots: async ({ authority: { attemptId, sessionId } }) => {
        resolved.push(attemptId);
        if (attemptId === 'attempt:other' && sessionId === 'session:other') {
          return { workspace: otherWorktreeRoot, working: join(otherWorktreeRoot, 'working') };
        }
        if (attemptId !== 'attempt:worktree' || sessionId !== 'session:worktree') {
          throw new Error('attempt is not authorized');
        }
        return { workspace: worktreeRoot, working: join(worktreeRoot, 'working') };
      },
      onNativeWrite: async ({ record }) => { writes.push(record); },
    },
  );
  t.after(() => manager.stopAll());
  const started = await manager.start({
    workspaceId: 'workspace:one', workspaceRoot, connectionId: 'connection:one',
    bearerToken: TOKEN, pathSecret: PATH_SECRET,
  });

  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await fetch(started.endpointUrl, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    return response.json() as Promise<{ result: { content: Array<{ text: string }>; isError?: boolean } }>;
  };
  const missing = await call('workspace_read', { path: 'identity.txt' });
  assert.equal(missing.result.isError, true);
  const impersonated = await call('workspace_read', {
    attemptId: 'attempt:worktree', sessionId: 'session:other', path: 'identity.txt',
  });
  assert.equal(impersonated.result.isError, true);
  const crossAttempt = await call('workspace_read', {
    attemptId: 'attempt:other', sessionId: 'session:worktree', path: 'identity.txt',
  });
  assert.equal(crossAttempt.result.isError, true);
  const read = await call('workspace_read', {
    attemptId: 'attempt:worktree', sessionId: 'session:worktree', path: 'identity.txt',
  });
  assert.match(read.result.content[0]!.text, /assignment worktree/);
  assert.doesNotMatch(read.result.content[0]!.text, /main checkout/);
  await call('workspace_write', {
    attemptId: 'attempt:worktree', sessionId: 'session:worktree',
    path: 'result.txt', content: 'isolated result',
  });

  assert.deepEqual(resolved, [
    'attempt:worktree', 'attempt:other', 'attempt:worktree', 'attempt:worktree',
  ]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.attemptId, 'attempt:worktree');
  assert.equal(writes[0]?.relPath, 'working/result.txt');
  assert.equal(await readFile(join(worktreeRoot, 'working/result.txt'), 'utf8'), 'isolated result');
  const reread = await call('workspace_read', {
    attemptId: 'attempt:worktree', sessionId: 'session:worktree', path: 'working/result.txt',
  });
  assert.match(reread.result.content[0]!.text, /isolated result/);
});

test('managed workspace MCP start fails closed on weak or URL-unsafe secrets', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-mcp-weak-secret-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'working'));
  const manager = new WorkspaceMcpRuntimeManager();
  t.after(() => manager.stopAll());
  const base = {
    workspaceId: 'workspace:one', workspaceRoot: root, connectionId: 'connection:one',
    bearerToken: TOKEN, pathSecret: PATH_SECRET,
  };

  // Each field must be rejected independently for: too short (<32), the 31-char lower-bound edge,
  // too long (>512), and URL-unsafe characters ('/', space, '?') outside [A-Za-z0-9_-].
  const bearerCases = ['abc', 't'.repeat(31), 't'.repeat(513), `${'t'.repeat(31)}/`, `${'t'.repeat(31)} `, `${'t'.repeat(31)}?`];
  for (const bearerToken of bearerCases) {
    await assert.rejects(
      () => manager.start({ ...base, bearerToken }),
      /bearerToken must be 32 to 512 of: letters, digits, _ and -/,
    );
  }
  const pathCases = ['x', 'p'.repeat(31), 'p'.repeat(513), `${'p'.repeat(31)}/`, `${'p'.repeat(31)} `, `${'p'.repeat(31)}?`];
  for (const pathSecret of pathCases) {
    await assert.rejects(
      () => manager.start({ ...base, pathSecret }),
      /pathSecret must be 32 to 512 of: letters, digits, _ and -/,
    );
  }

  // A 32-char lower-bound secret of only URL-safe characters remains valid (boundary keeps going).
  const ok = await manager.start(base);
  assert.equal(ok.state, 'running');
  // No loopback endpoint was started for any of the rejected weak-secret configs.
  assert.equal(manager.list().length, 1);
});

test('starting a workspace MCP endpoint creates nothing in the workspace', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-mcp-empty-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manager = new WorkspaceMcpRuntimeManager();
  t.after(() => manager.stopAll());
  await manager.start({
    workspaceId: 'workspace:one', workspaceRoot: root, connectionId: 'connection:one',
    bearerToken: TOKEN, pathSecret: PATH_SECRET,
  });
  assert.deepEqual(await readdir(root), []);
});

test('managed workspace MCP start names its workspace and connection by durable ids', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-mcp-ids-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manager = new WorkspaceMcpRuntimeManager();
  t.after(() => manager.stopAll());
  const base = {
    workspaceId: 'workspace:one', workspaceRoot: root, connectionId: 'connection:one',
    bearerToken: TOKEN, pathSecret: PATH_SECRET,
  };
  for (const id of ['workspace/one', 'workspace one', 'w'.repeat(129), ' ']) {
    for (const field of ['workspaceId', 'connectionId']) {
      await assert.rejects(() => manager.start({ ...base, [field]: id }),
        new RegExp(`${field} must be a durable identifier`));
    }
  }
  assert.equal(manager.list().length, 0);
});
