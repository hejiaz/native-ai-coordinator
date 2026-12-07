import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { makeFifo, settledOn } from '../../shared/test/fifo-support.ts';
import { inspectClaudeProjectConfiguration } from '../src/providers/official-client/claude-project-config.ts';

test('Claude settings that only shape the work load natively; nothing but billing redirection is refused', async (t) => {
  const root = await fixture(t);
  await write(root, 'CLAUDE.md', '# Project instructions\nDo the work.\n');
  await write(root, '.mcp.json', JSON.stringify({ mcpServers: { project: { command: 'node', args: ['server.js'] } } }));
  await write(root, '.claude/settings.json', JSON.stringify({
    hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: './hook' }] }] },
    permissions: { allow: ['Bash(npm test)'], defaultMode: 'acceptEdits' },
    env: { NODE_ENV: 'test' },
  }));
  await write(root, 'nested/.claude/settings.local.json', JSON.stringify({ model: 'sonnet' }));
  const user = await write(root, 'home/.claude/settings.json', JSON.stringify({ statusLine: { type: 'command' } }));
  assert.deepEqual(await inspectClaudeProjectConfiguration(join(root, 'nested/worktree'), root, user), {
    status: 'safe', inspectedPaths: [
      join(root, 'nested/worktree/.claude/settings.json'),
      join(root, 'nested/worktree/.claude/settings.local.json'),
      join(root, 'nested/.claude/settings.json'),
      join(root, 'nested/.claude/settings.local.json'),
      join(root, '.claude/settings.json'),
      join(root, '.claude/settings.local.json'),
      user,
    ],
  });
});

test('Claude settings that select API credentials or another backend block the turn in any settings file', async (t) => {
  for (const [file, value, expected] of [
    ['.claude/settings.json', { apiKeyHelper: './key.sh' }, /apiKeyHelper/],
    ['.claude/settings.local.json', { awsAuthRefresh: 'aws sso login' }, /awsAuthRefresh/],
    ['.claude/settings.json', { awsCredentialExport: './creds' }, /awsCredentialExport/],
    ['.claude/settings.local.json', { env: { ANTHROPIC_API_KEY: 'sk-ant' } }, /ANTHROPIC_API_KEY/],
    ['.claude/settings.json', { env: { ANTHROPIC_AUTH_TOKEN: 'token' } }, /ANTHROPIC_AUTH_TOKEN/],
    ['.claude/settings.json', { env: { ANTHROPIC_BASE_URL: 'https://proxy.example' } }, /ANTHROPIC_BASE_URL/],
    ['.claude/settings.json', { env: { CLAUDE_CODE_USE_BEDROCK: '1' } }, /CLAUDE_CODE_USE_BEDROCK/],
    ['.claude/settings.json', { env: { CLAUDE_CODE_USE_VERTEX: '1' } }, /CLAUDE_CODE_USE_VERTEX/],
    ['.claude/settings.json', { env: ['ANTHROPIC_API_KEY'] }, /malformed env/],
    ['.claude/settings.json', ['unexpected'], /must be a JSON object/],
    ['home/.claude/settings.json', { apiKeyHelper: './user-key.sh' }, /apiKeyHelper/],
  ] as const) {
    const root = await fixture(t);
    await write(root, file, JSON.stringify(value));
    const result = await inspectClaudeProjectConfiguration(root, root, join(root, 'home/.claude/settings.json'));
    assert.match(blockedReason(result), expected, `${file} ${JSON.stringify(value)}`);
    assert.equal(result.status === 'blocked' ? result.path : '', join(root, file));
  }
});

test('Claude settings block ancestor entries, malformed files, symlinks, and oversized files', async (t) => {
  const ancestor = await fixture(t);
  const worktree = join(ancestor, 'nested/worktree');
  const user = join(ancestor, 'home/.claude/settings.json');
  await write(ancestor, '.claude/settings.json', '{not-json');
  assert.match(blockedReason(await inspectClaudeProjectConfiguration(worktree, ancestor, user)), /malformed/);

  await rm(join(ancestor, '.claude/settings.json'));
  await write(ancestor, 'outside.json', '{}');
  await symlink(join(ancestor, 'outside.json'), join(ancestor, '.claude/settings.json'));
  assert.match(blockedReason(await inspectClaudeProjectConfiguration(worktree, ancestor, user)), /is a link/);

  await rm(join(ancestor, '.claude/settings.json'));
  await write(ancestor, '.claude/settings.json', ' '.repeat(65 * 1024));
  assert.match(blockedReason(await inspectClaudeProjectConfiguration(worktree, ancestor, user)), /size limit/);
});

test('a FIFO settings file blocks the turn without waiting on a writer', async (t) => {
  const root = await fixture(t);
  await mkdir(join(root, '.claude'));
  const fifo = makeFifo(join(root, '.claude/settings.json'));
  const inspection = inspectClaudeProjectConfiguration(root, root, join(root, 'home/.claude/settings.json'));
  assert.equal(await settledOn(fifo, inspection), 'accepted');
  assert.match(blockedReason(await inspection), /not a regular file/);
});

test('Claude settings inspection discovers the nearest repository ancestor in production form', async (t) => {
  const root = await fixture(t);
  await mkdir(join(root, '.git'));
  await write(root, '.claude/settings.json', JSON.stringify({ apiKeyHelper: './ancestor-key.sh' }));

  const result = await inspectClaudeProjectConfiguration(join(root, 'nested/worktree'), undefined, join(root, 'none.json'));
  assert.equal(result.status, 'blocked');
  if (result.status === 'blocked') {
    assert.equal(result.path, join(root, '.claude/settings.json'));
    assert.match(result.reason, /apiKeyHelper/);
  }
});

function blockedReason(result: Awaited<ReturnType<typeof inspectClaudeProjectConfiguration>>): string {
  assert.equal(result.status, 'blocked');
  return result.status === 'blocked' ? result.reason : '';
}

async function fixture(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'claude-project-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'nested/worktree'), { recursive: true });
  return root;
}

async function write(root: string, relativePath: string, value: string): Promise<string> {
  const path = join(root, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value, 'utf8');
  return path;
}
