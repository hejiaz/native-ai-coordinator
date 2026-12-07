// HTTP transport hardening for the workspace MCP bridge: both gates, on every method, plus connection caps.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { WorkspaceMcpServer, createHttpServer, HttpAuthConfigError, HTTP_DEFAULTS } from '../src/mcp-server.ts';
import { workspaceFileToolsForAttemptScope } from '../src/mcp-file-tools.ts';

const TOKEN = 'test-bearer-token-0123456789abcdef';
const SECRET = 'cap-path-secret-0123456789abcdefgh';

async function makeWorkspace(): Promise<{ workspace: string; working: string; outside: string }> {
  const root = await fs.mkdtemp(join(tmpdir(), 'ws-mcp-'));
  const workspace = join(root, 'workspace');
  const working = join(workspace, 'working');
  const outside = join(root, 'outside');
  await fs.mkdir(working, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(join(workspace, 'input.txt'), 'hello inside', 'utf8');
  await fs.writeFile(join(outside, 'secret.txt'), 'SECRET', 'utf8');
  return { workspace, working, outside };
}

interface Reply {
  status: number;
  body: string;
}

async function request(
  port: number,
  opts: { method: string; path: string; token?: string | null; body?: string; headers?: Record<string, string> },
): Promise<Reply> {
  return new Promise((resolvePromise, reject) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    const req = http.request({ host: '127.0.0.1', port, method: opts.method, path: opts.path, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolvePromise({ status: res.statusCode ?? 0, body }));
      // An SSE stream never ends; resolve on the headers instead.
      if (String(res.headers['content-type'] ?? '').includes('text/event-stream')) {
        res.destroy();
        resolvePromise({ status: res.statusCode ?? 0, body: '' });
      }
    });
    req.on('error', reject);
    // A request the server never answers fails the test instead of hanging the whole file.
    req.setTimeout(5_000, () => req.destroy(new Error(`no reply to ${opts.method} ${opts.path}`)));
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

async function withServer(
  fn: (port: number, sink: string[]) => Promise<void>,
  authOverrides: Record<string, unknown> = {},
): Promise<void> {
  const { workspace, working } = await makeWorkspace();
  const sink: string[] = [];
  const mcp = new WorkspaceMcpServer({ workspace, working }, (rec) => { sink.push(rec.relPath); }, 'test');
  const server = createHttpServer(mcp, { bearerToken: TOKEN, pathSecret: SECRET, ...authOverrides });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(port, sink);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const rpc = (method: string, params?: unknown): string => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });

test('construction accepts only the canonical auth object with both mandatory secrets', async () => {
  const { workspace, working } = await makeWorkspace();
  const mcp = new WorkspaceMcpServer({ workspace, working });
  const callWithInvalidAuth = (auth: unknown, pathSecret?: string) =>
    (createHttpServer as unknown as (
      server: WorkspaceMcpServer,
      auth: unknown,
      pathSecret?: string,
    ) => http.Server)(mcp, auth, pathSecret);
  assert.throws(() => callWithInvalidAuth(null), HttpAuthConfigError);
  assert.throws(() => callWithInvalidAuth(''), HttpAuthConfigError);
  assert.throws(() => callWithInvalidAuth('   ', SECRET), HttpAuthConfigError);
  assert.throws(() => callWithInvalidAuth(TOKEN), HttpAuthConfigError);
  assert.throws(() => callWithInvalidAuth(TOKEN, ''), HttpAuthConfigError);
  assert.throws(() => createHttpServer(mcp, { bearerToken: TOKEN }), HttpAuthConfigError);
  assert.throws(() => createHttpServer(mcp, { pathSecret: SECRET }), HttpAuthConfigError);
  assert.throws(
    () => callWithInvalidAuth(TOKEN, SECRET),
    HttpAuthConfigError,
  );
  // Each gate takes only what a saved bridge secret may hold: 32 to 512 letters, digits, _ and -.
  const refused = (field: string) => (error: unknown) => error instanceof HttpAuthConfigError &&
    new RegExp(`^${field} must be 32 to 512 of: letters, digits, _ and -$`).test(error.message);
  for (const weak of ['short', 't'.repeat(31), 't'.repeat(513), `/${SECRET}/`, `${SECRET}?x`]) {
    assert.throws(() => createHttpServer(mcp, { bearerToken: weak, pathSecret: SECRET }), refused('bearerToken'));
    assert.throws(() => createHttpServer(mcp, { bearerToken: TOKEN, pathSecret: weak }), refused('pathSecret'));
  }
  const ok = createHttpServer(mcp, { bearerToken: TOKEN, pathSecret: SECRET });
  assert.equal(ok.maxConnections, HTTP_DEFAULTS.maxConnections);
});

test('every method requires the bearer token and the capability path', async () => {
  await withServer(async (port) => {
    for (const method of ['GET', 'POST', 'DELETE', 'PUT']) {
      const body = method === 'POST' ? rpc('tools/list') : undefined;
      // right path, no token
      assert.equal((await request(port, { method, path: `/${SECRET}`, body })).status, 401, `${method} without token`);
      // right path, wrong token
      assert.equal(
        (await request(port, { method, path: `/${SECRET}`, token: 'nope', body })).status,
        401,
        `${method} with wrong token`,
      );
      // right token, wrong path
      assert.equal(
        (await request(port, { method, path: '/wrong', token: TOKEN, body })).status,
        401,
        `${method} on the wrong path`,
      );
      // right path, wrong token of the SAME byte length: this reaches secretEquals's constant-time byte comparison
      // rather than its length check.
      assert.equal(
        (await request(port, { method, path: `/${SECRET}`, token: 'X'.repeat(TOKEN.length), body })).status,
        401,
        `${method} with an equal-length wrong token`,
      );
      // right token, wrong path of the SAME byte length as the capability secret (same byte comparison, path gate).
      assert.equal(
        (await request(port, { method, path: `/${'y'.repeat(SECRET.length)}`, token: TOKEN, body })).status,
        401,
        `${method} on an equal-length wrong path`,
      );
    }
  });
});

test('DELETE is authenticated exactly like POST and GET', async () => {
  await withServer(async (port) => {
    assert.equal((await request(port, { method: 'DELETE', path: `/${SECRET}` })).status, 401);
    assert.equal((await request(port, { method: 'DELETE', path: `/${SECRET}`, token: TOKEN })).status, 200);
  });
});

test('an unsupported method is rejected 401 unauthenticated, 405 authenticated', async () => {
  await withServer(async (port) => {
    assert.equal((await request(port, { method: 'PUT', path: `/${SECRET}` })).status, 401);
    assert.equal((await request(port, { method: 'PUT', path: `/${SECRET}`, token: TOKEN })).status, 405);
  });
});

test('CORS preflight still requires the capability path', async () => {
  await withServer(async (port) => {
    assert.equal((await request(port, { method: 'OPTIONS', path: '/wrong' })).status, 401);
    assert.equal((await request(port, { method: 'OPTIONS', path: `/${SECRET}` })).status, 204);
  });
});

test('an authorized JSON-RPC round-trip still works end to end', async () => {
  await withServer(async (port, sink) => {
    const list = await request(port, { method: 'POST', path: `/${SECRET}`, token: TOKEN, body: rpc('tools/list') });
    assert.equal(list.status, 200);
    assert.ok(JSON.parse(list.body).result.tools.length >= 5);

    const wrote = await request(port, {
      method: 'POST',
      path: `/${SECRET}`,
      token: TOKEN,
      body: rpc('tools/call', { name: 'workspace_write', arguments: { path: 'blocker.json', content: '{"b":1}' } }),
    });
    assert.equal(wrote.status, 200);
    assert.equal(JSON.parse(wrote.body).result.isError, undefined);
    assert.deepEqual(sink, ['working/blocker.json']);

    const read = await request(port, {
      method: 'POST',
      path: `/${SECRET}`,
      token: TOKEN,
      body: rpc('tools/call', { name: 'workspace_read', arguments: { path: 'input.txt' } }),
    });
    assert.equal(JSON.parse(JSON.parse(read.body).result.content[0].text).text, 'hello inside');
  });
});

test('an authenticated client\'s write is taken whole, whatever its size', async () => {
  await withServer(async (port, sink) => {
    const content = 'x'.repeat(3 * 1024 * 1024);
    const wrote = await request(port, {
      method: 'POST',
      path: `/${SECRET}`,
      token: TOKEN,
      body: rpc('tools/call', { name: 'workspace_write', arguments: { path: 'large.txt', content } }),
    });
    assert.equal(wrote.status, 200, wrote.body);
    const result = JSON.parse(JSON.parse(wrote.body).result.content[0].text) as { sha256: string };
    assert.equal(result.sha256, createHash('sha256').update(content).digest('hex'));
    assert.deepEqual(sink, ['working/large.txt']);
  });
});

test('connection and SSE stream caps are applied', async () => {
  await withServer(
    async (port) => {
      const first = await request(port, { method: 'GET', path: `/${SECRET}`, token: TOKEN });
      assert.equal(first.status, 200); // stream opened (and immediately destroyed by the helper)
    },
    { maxConnections: 4, maxSseStreams: 1 },
  );
  const { workspace, working } = await makeWorkspace();
  const mcp = new WorkspaceMcpServer({ workspace, working });
  const server = createHttpServer(mcp, { bearerToken: TOKEN, pathSecret: SECRET, maxConnections: 4 });
  assert.equal(server.maxConnections, 4);
  assert.equal(server.headersTimeout, HTTP_DEFAULTS.headersTimeoutMs);
  assert.equal(server.requestTimeout, HTTP_DEFAULTS.requestTimeoutMs);
});

test('tool-level guards: reads cannot escape the workspace through a symlink', async () => {
  const { workspace, working, outside } = await makeWorkspace();
  await fs.symlink(join(outside, 'secret.txt'), join(workspace, 'leak.txt'));
  await fs.symlink(outside, join(workspace, 'linkdir'));
  const mcp = new WorkspaceMcpServer({ workspace, working });

  const leak = await mcp.callTool('workspace_read', { path: 'leak.txt' });
  assert.equal(leak.isError, true);
  assert.ok(!leak.content[0].text.includes('SECRET'));

  const through = await mcp.callTool('workspace_read', { path: 'linkdir/secret.txt' });
  assert.equal(through.isError, true);

  const traversal = await mcp.callTool('workspace_read', { path: '../outside/secret.txt' });
  assert.equal(traversal.isError, true);

  const listEscape = await mcp.callTool('workspace_list', { dir: '../outside' });
  assert.equal(listEscape.isError, true);

  const listLink = await mcp.callTool('workspace_list', { dir: 'linkdir' });
  assert.equal(listLink.isError, true);

  // A normal listing/search still works and never surfaces symlinked entries.
  const listed = await mcp.callTool('workspace_list', {});
  assert.equal(listed.isError, undefined);
  const listing = JSON.parse(listed.content[0].text) as { entries: string[] };
  assert.ok(listing.entries.includes('input.txt'));
  assert.ok(!listing.entries.includes('leak.txt'));

  const searched = await mcp.callTool('workspace_search', { query: 'secret' });
  assert.deepEqual(JSON.parse(searched.content[0].text).matches, []);
});

test('file reads are paged and writes require create-only or an exact prior hash', async (t) => {
  const { workspace, working } = await makeWorkspace();
  t.after(() => fs.rm(join(workspace, '..'), { recursive: true, force: true }));
  await fs.writeFile(join(workspace, 'large.txt'), 'a'.repeat(70_000));
  const mcp = new WorkspaceMcpServer({ workspace, working });

  const first = JSON.parse((await mcp.callTool('workspace_read', { path: 'large.txt' })).content[0].text) as {
    cursor: number; nextCursor: number; text: string; complete: boolean;
  };
  assert.equal(first.cursor, 0);
  assert.equal(Buffer.byteLength(first.text), 64 * 1024);
  assert.equal(first.complete, false);
  const second = JSON.parse((await mcp.callTool('workspace_read', {
    path: 'large.txt', cursor: first.nextCursor,
  })).content[0].text) as { text: string; complete: boolean };
  assert.equal(Buffer.byteLength(first.text + second.text), 70_000);
  assert.equal(second.complete, true);

  const created = JSON.parse((await mcp.callTool('workspace_write', {
    path: 'guarded.txt', content: 'one',
  })).content[0].text) as { sha256: string; writeId: string };
  const independent = JSON.parse((await mcp.callTool('workspace_write', {
    path: 'independent.txt', content: 'another write',
  })).content[0].text) as { writeId: string };
  assert.notEqual(created.writeId, independent.writeId, 'each native file mutation needs a durable identity');
  await fs.writeFile(join(working, 'guarded.txt'), 'user edit');
  const stale = await mcp.callTool('workspace_write', {
    path: 'guarded.txt', content: 'two', expectedSha256: created.sha256,
  });
  assert.equal(stale.isError, true);
  assert.equal(await fs.readFile(join(working, 'guarded.txt'), 'utf8'), 'user edit');

  const expected = createHash('sha256').update('user edit').digest('hex');
  const competing = await Promise.all([
    mcp.callTool('workspace_write', { path: 'guarded.txt', content: 'native a', expectedSha256: expected }),
    mcp.callTool('workspace_write', { path: 'guarded.txt', content: 'native b', expectedSha256: expected }),
  ]);
  assert.equal(competing.filter(({ isError }) => isError !== true).length, 1);
  assert.equal(competing.filter(({ isError }) => isError === true).length, 1);
});

test('file and job tools name the exact failing argument path', async (t) => {
  const { workspace, working } = await makeWorkspace();
  t.after(() => fs.rm(join(workspace, '..'), { recursive: true, force: true }));
  const mcp = new WorkspaceMcpServer({ workspace, working }, undefined, 'connection:one', {
    listApprovedJobs: async () => [],
    startApprovedJob: async () => ({ jobId: 'job:one', state: 'running' }),
    inspectJob: async () => assert.fail('invalid job_status arguments must not reach the callback'),
    cancelJob: async () => ({ jobId: 'job:one', state: 'cancelling' }),
  });
  const authority = { attemptId: 'attempt:one', sessionId: 'session:one' };
  const error = async (name: string, args: Record<string, unknown>) => {
    const result = await mcp.callTool(name, args);
    assert.equal(result.isError, true, `${name} ${JSON.stringify(args)} must fail`);
    return result.content[0].text;
  };
  for (const [name, args, message] of [
    ['workspace_list', { dir: '', extra: 1 }, 'workspace_list arguments.extra is not recognized'],
    ['workspace_list', { limit: 0 }, 'workspace_list arguments.limit must be an integer from 1 through'],
    ['workspace_read', { path: 'a.txt', limit: 5 }, 'workspace_read arguments.limit is not recognized'],
    ['workspace_read', {}, 'workspace_read arguments.path is required'],
    ['workspace_read', { path: 'a.txt', cursor: -1 }, 'cursor must be an integer of at least 0'],
    ['workspace_search', { query: 'x', cursor: 1.5 }, 'cursor must be an integer of at least 0'],
    ['workspace_search', { query: 'x', extra: 1 }, 'workspace_search arguments.extra is not recognized'],
    ['workspace_write', { path: 'a.txt', content: 'x', mode: 'append' }, 'workspace_write arguments.mode is not recognized'],
    ['job_list_approved', { ...authority, extra: 1 }, 'job_list_approved arguments.extra is not recognized'],
    ['job_cancel', { jobId: 'job:one', ...authority, force: true }, 'job_cancel arguments.force is not recognized'],
    ['workspace_write', { path: 'a.txt', content: 'x', expectedSha256: 'ABC' },
      'workspace_write arguments.expectedSha256 must be a SHA-256 hex digest'],
    ['workspace_publish', { path: 'working/a.txt' }, 'workspace_publish arguments.expectedSha256 is required'],
    ['job_start', { templateId: 'template:test', ...authority, args: [], executable: '/bin/sh' },
      'job_start arguments.executable is not recognized'],
    ['job_start', { templateId: 'template:test', ...authority, args: Array(65).fill('x') },
      'job_start arguments.args must have at most 64 entries'],
    ['job_status', { ...authority }, 'job_status arguments.jobId is required'],
    ['job_status', { jobId: 'job:one', ...authority, stderrCursor: -1 }, 'stderrCursor must be an integer of at least 0'],
  ] as const) {
    assert.match(await error(name, args), new RegExp(message.replaceAll('.', '\\.')));
  }
});

test('each tool advertises exactly the arguments its call accepts', async (t) => {
  const { workspace, working } = await makeWorkspace();
  t.after(() => fs.rm(join(workspace, '..'), { recursive: true, force: true }));
  const jobs = {
    listApprovedJobs: async () => [],
    startApprovedJob: async () => ({ jobId: 'job:one', state: 'running' as const }),
    inspectJob: async () => assert.fail('not called'),
    cancelJob: async () => assert.fail('not called'),
  };
  const tools = new WorkspaceMcpServer({ workspace, working }, undefined, 'connection:one', jobs).listTools();
  const schema = (name: string) => tools.find((tool) => tool.name === name)!.inputSchema;
  assert.deepEqual(schema('workspace_read'), {
    type: 'object',
    properties: { path: { type: 'string' }, cursor: { type: 'integer', minimum: 0, default: 0 } },
    required: ['path'],
    additionalProperties: false,
  });
  assert.deepEqual(schema('workspace_publish').required, ['path', 'expectedSha256']);
  assert.deepEqual((schema('workspace_publish').properties as Record<string, unknown>).expectedSha256,
    { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'exact revision to publish' });
  assert.deepEqual(schema('job_start'), {
    type: 'object',
    properties: {
      templateId: { type: 'string' }, attemptId: { type: 'string' }, sessionId: { type: 'string' },
      args: { type: 'array', items: { type: 'string' }, maxItems: 64 },
    },
    required: ['templateId', 'attemptId', 'sessionId', 'args'],
    additionalProperties: false,
  });
  const scoped = workspaceFileToolsForAttemptScope().find(({ name }) => name === 'workspace_list')!.inputSchema;
  assert.deepEqual(scoped.required, ['attemptId', 'sessionId']);
  assert.deepEqual(Object.keys(scoped.properties as object), ['attemptId', 'sessionId', 'dir', 'cursor', 'limit']);
});

test('list and search responses are bounded and disclose incomplete traversal', async (t) => {
  const { workspace, working } = await makeWorkspace();
  t.after(() => fs.rm(join(workspace, '..'), { recursive: true, force: true }));
  for (let index = 0; index < 30; index += 1) {
    await fs.writeFile(join(workspace, `item-${String(index).padStart(2, '0')}.txt`), `needle ${index}\n`);
  }
  const mcp = new WorkspaceMcpServer({ workspace, working });

  const listing = JSON.parse((await mcp.callTool('workspace_list', { limit: 5 })).content[0].text) as {
    entries: string[]; nextCursor: number | null; complete: boolean;
  };
  assert.equal(listing.entries.length, 5);
  assert.equal(listing.complete, false);
  assert.equal(listing.nextCursor, 5);
  const search = JSON.parse((await mcp.callTool('workspace_search', {
    query: 'needle', limit: 4,
  })).content[0].text) as { matches: string[]; nextCursor: number | null; complete: boolean };
  assert.equal(search.matches.length, 4);
  assert.equal(search.complete, false);
  assert.equal(search.nextCursor, 4);

  await fs.writeFile(join(workspace, 'wide-line.txt'), `needle ${'x'.repeat(200_000)}\n`);
  const bounded = await mcp.callTool('workspace_search', { query: 'needle', limit: 200 });
  assert.ok(Buffer.byteLength(bounded.content[0].text, 'utf8') < 80 * 1024);
  const boundedBody = JSON.parse(bounded.content[0].text) as {
    complete: boolean;
    omissions: { truncatedMatches: number; responseLimitReached: boolean };
  };
  assert.equal(boundedBody.complete, false);
  assert.ok(boundedBody.omissions.truncatedMatches > 0 || boundedBody.omissions.responseLimitReached);
});

test('empty directory breadth cannot bypass the workspace traversal budget', async (t) => {
  const { workspace, working } = await makeWorkspace();
  t.after(() => fs.rm(join(workspace, '..'), { recursive: true, force: true }));
  for (let index = 0; index < 1_050; index += 1) {
    await fs.mkdir(join(workspace, `empty-${String(index).padStart(4, '0')}`));
  }
  const mcp = new WorkspaceMcpServer({ workspace, working });

  const listing = JSON.parse((await mcp.callTool('workspace_list', {})).content[0].text) as {
    complete: boolean;
    omissions: { traversalLimitReached: boolean };
  };
  assert.equal(listing.complete, false);
  assert.equal(listing.omissions.traversalLimitReached, true);
});

test('workspace search stops at a cumulative byte budget and discloses the omission', async (t) => {
  const { workspace, working } = await makeWorkspace();
  t.after(() => fs.rm(join(workspace, '..'), { recursive: true, force: true }));
  for (let index = 0; index < 40; index += 1) {
    await fs.writeFile(join(workspace, `large-${String(index).padStart(2, '0')}.txt`), 'x'.repeat(240 * 1024));
  }
  const mcp = new WorkspaceMcpServer({ workspace, working });

  const result = JSON.parse((await mcp.callTool('workspace_search', { query: 'absent' })).content[0].text) as {
    complete: boolean;
    omissions: { searchByteLimitReached: boolean };
  };
  assert.equal(result.complete, false);
  assert.equal(result.omissions.searchByteLimitReached, true);
});

test('workspace search reports unsupported binary formats and invalid UTF-8 as unreadable', async (t) => {
  const { workspace, working } = await makeWorkspace();
  t.after(() => fs.rm(join(workspace, '..'), { recursive: true, force: true }));
  await fs.writeFile(join(workspace, 'document.pdf'), Buffer.from('%PDF-1.7\nneedle'));
  await fs.writeFile(join(workspace, 'invalid.txt'), Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0xff]));
  const mcp = new WorkspaceMcpServer({ workspace, working });

  const result = JSON.parse((await mcp.callTool('workspace_search', { query: 'needle' })).content[0].text) as {
    complete: boolean;
    matches: string[];
    omissions: { unreadableFormats: number; parseFailures: number };
  };
  assert.equal(result.complete, false);
  assert.deepEqual(result.matches, []);
  assert.equal(result.omissions.unreadableFormats, 1);
  assert.equal(result.omissions.parseFailures, 1);
});

test('optional job tools expose approved templates and durable job identity without command authority', async (t) => {
  const { workspace, working } = await makeWorkspace();
  t.after(() => fs.rm(join(workspace, '..'), { recursive: true, force: true }));
  const calls: Array<{ operation: string; input?: unknown }> = [];
  const authority = { attemptId: 'attempt:one', sessionId: 'session:one' };
  const mcp = new WorkspaceMcpServer({ workspace, working }, undefined, 'connection:one', {
    listApprovedJobs: async () => [{ templateId: 'template:test', label: 'Test suite', allowUserArgs: false }],
    startApprovedJob: async (input) => {
      calls.push({ operation: 'start', input });
      return { jobId: 'job:one', state: 'running' };
    },
    inspectJob: async (input) => {
      calls.push({ operation: 'inspect', input });
      return {
        jobId: input.jobId, state: 'succeeded', terminal: true,
        stdout: { cursor: input.stdoutCursor, nextCursor: input.stdoutCursor + 3, text: 'ok\n', complete: true, truncated: false },
        stderr: { cursor: input.stderrCursor, nextCursor: input.stderrCursor, text: '', complete: true, truncated: false },
      };
    },
    cancelJob: async (input) => {
      calls.push({ operation: 'cancel', input });
      return { jobId: input.jobId, state: 'cancelling' };
    },
  });

  assert.deepEqual(mcp.listTools().slice(-4).map(({ name }) => name), [
    'job_list_approved', 'job_start', 'job_status', 'job_cancel',
  ]);
  assert.deepEqual(JSON.parse((await mcp.callTool('job_list_approved', authority)).content[0].text), [{
    templateId: 'template:test', label: 'Test suite', allowUserArgs: false,
  }]);
  assert.equal(JSON.parse((await mcp.callTool('job_start', {
    templateId: 'template:test', ...authority, args: [],
  })).content[0].text).jobId, 'job:one');
  assert.equal(JSON.parse((await mcp.callTool('job_status', {
    jobId: 'job:one', ...authority,
  })).content[0].text).stdout.text, 'ok\n');
  assert.equal(JSON.parse((await mcp.callTool('job_cancel', {
    jobId: 'job:one', ...authority,
  })).content[0].text).state, 'cancelling');
  assert.deepEqual(calls, [
    { operation: 'start', input: { ...authority, templateId: 'template:test', args: [] } },
    { operation: 'inspect', input: {
      ...authority, jobId: 'job:one', stdoutCursor: 0, stderrCursor: 0,
    } },
    { operation: 'cancel', input: { ...authority, jobId: 'job:one' } },
  ]);
  assert.doesNotMatch(JSON.stringify(mcp.listTools()), /executable|environment|shell/i);
});

test('job tools are absent without authority and reject extra or unbounded arguments before callbacks', async (t) => {
  const { workspace, working } = await makeWorkspace();
  t.after(() => fs.rm(join(workspace, '..'), { recursive: true, force: true }));
  let starts = 0;
  const plain = new WorkspaceMcpServer({ workspace, working });
  assert.equal(plain.listTools().some(({ name }) => name.startsWith('job_')), false);
  assert.equal((await plain.callTool('job_start', {})).isError, true);

  const enabled = new WorkspaceMcpServer({ workspace, working }, undefined, 'connection:one', {
    listApprovedJobs: async () => [],
    startApprovedJob: async () => {
      starts += 1;
      return { jobId: 'job:one', state: 'running' };
    },
    inspectJob: async (input) => ({
      jobId: 'job:one', state: 'running', terminal: false,
      stdout: { cursor: input.stdoutCursor, nextCursor: input.stdoutCursor, text: '', complete: false, truncated: false },
      stderr: { cursor: input.stderrCursor, nextCursor: input.stderrCursor, text: '', complete: false, truncated: false },
    }),
    cancelJob: async () => ({ jobId: 'job:one', state: 'cancelling' }),
  });
  const authority = { attemptId: 'attempt:one', sessionId: 'session:one' };
  assert.equal((await enabled.callTool('job_start', {
    templateId: 'template:test', attemptId: 'attempt:one', args: [], executable: '/bin/sh',
  })).isError, true);
  assert.equal((await enabled.callTool('job_start', {
    templateId: 'template:test', ...authority, args: ['x'.repeat(4097)],
  })).isError, true);
  assert.equal((await enabled.callTool('job_status', {
    jobId: 'job:one', ...authority, stdoutCursor: -1,
  })).isError, true);

  // Authority values (attemptId/sessionId) are byte-length bounded: a 512-byte value is accepted but 513 bytes is
  // rejected. Asserting both sides pins the exact cap.
  assert.equal((await enabled.callTool('job_status', {
    jobId: 'job:one', attemptId: 'a'.repeat(512), sessionId: 'session:one',
  })).isError, undefined);
  assert.equal((await enabled.callTool('job_status', {
    jobId: 'job:one', attemptId: 'a'.repeat(513), sessionId: 'session:one',
  })).isError, true);
  assert.equal((await enabled.callTool('job_cancel', {
    jobId: 'job:one', attemptId: 'attempt:one', sessionId: 's'.repeat(513),
  })).isError, true);
  // A null byte in an authority value is rejected by its own clause; the trim, length and byte-length checks all
  // pass for such a value.
  assert.equal((await enabled.callTool('job_status', {
    jobId: 'job:one', attemptId: 'attempt\0one', sessionId: 'session:one',
  })).isError, true);
  assert.equal((await enabled.callTool('job_cancel', {
    jobId: 'job:one', attemptId: 'attempt:one', sessionId: 'session\0one',
  })).isError, true);
  // Template/job IDs that are empty, whitespace-padded, oversized (>512 UTF-8 bytes), null-byte, or not strings are
  // all rejected fail-closed before any operation callback.
  for (const badTemplate of ['', '  spaced  ', 'a'.repeat(513), 'tmpl\0x', 123 as unknown as string]) {
    assert.equal((await enabled.callTool('job_start', {
      templateId: badTemplate, ...authority, args: [],
    })).isError, true, `job_start must reject templateId ${JSON.stringify(badTemplate)}`);
  }
  for (const badJobId of ['', '  spaced  ', 'a'.repeat(513), 'job\0x', 123 as unknown as string]) {
    assert.equal((await enabled.callTool('job_status', {
      jobId: badJobId, ...authority,
    })).isError, true, `job_status must reject jobId ${JSON.stringify(badJobId)}`);
  }
  assert.equal(starts, 0);
});

test('every MCP tool revalidates current authority before file or job side effects', async (t) => {
  const { workspace, working } = await makeWorkspace();
  t.after(() => fs.rm(join(workspace, '..'), { recursive: true, force: true }));
  const checked: string[] = [];
  let allowed = true;
  const mcp = new WorkspaceMcpServer(
    { workspace, working }, undefined, 'connection:one', undefined,
    async (tool) => {
      checked.push(tool);
      if (!allowed) throw new Error('workspace authority was revoked');
    },
  );

  assert.equal((await mcp.callTool('workspace_read', { path: 'input.txt' })).isError, undefined);
  allowed = false;
  const denied = await mcp.callTool('workspace_write', { path: 'denied.txt', content: 'must not exist' });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /authority was revoked/);
  assert.equal(await fs.stat(join(working, 'denied.txt')).then(() => true, () => false), false);
  assert.deepEqual(checked, ['workspace_read', 'workspace_write']);
});

test('a multibyte UTF-8 character split across body chunks decodes intact', async () => {
  await withServer(async (port, sink) => {
    const content = 'naïve — 日本語';
    const bytes = Buffer.from(rpc('tools/call', { name: 'workspace_write', arguments: { path: 'utf8.txt', content } }), 'utf8');
    const split = bytes.indexOf(Buffer.from('日', 'utf8')) + 1; // inside the 3-byte sequence
    const reply = await new Promise<Reply>((resolvePromise, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, method: 'POST', path: `/${SECRET}`,
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c));
        res.on('end', () => resolvePromise({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', reject);
      req.write(bytes.subarray(0, split));
      req.flushHeaders();
      setTimeout(() => req.end(bytes.subarray(split)), 50);
    });
    assert.equal(reply.status, 200);
    assert.deepEqual(sink, ['working/utf8.txt']);
    const read = await request(port, {
      method: 'POST', path: `/${SECRET}`, token: TOKEN,
      body: rpc('tools/call', { name: 'workspace_read', arguments: { path: 'working/utf8.txt' } }),
    });
    assert.equal(JSON.parse(JSON.parse(read.body).result.content[0].text).text, content);
  });
});

test('a JSON body that is not a request object gets -32600', async () => {
  await withServer(async (port) => {
    for (const body of ['null', '[]', '1', '"x"']) {
      const reply = await request(port, { method: 'POST', path: `/${SECRET}`, token: TOKEN, body });
      assert.equal(reply.status, 400, `http ${body}`);
      assert.equal(JSON.parse(reply.body).error.code, -32600, `http ${body}`);
    }
    assert.equal((await request(port, { method: 'POST', path: `/${SECRET}`, token: TOKEN, body: rpc('tools/list') })).status, 200);
  });
});
