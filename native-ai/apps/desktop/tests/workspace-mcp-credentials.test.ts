import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { parse } from '@native-ai/shared';

import {
  createWorkspaceBridgeCredentials,
  loadWorkspaceBridgeCredentials,
  replaceWorkspaceBridgeCredential,
  saveWorkspaceBridgeCredentials,
  WorkspaceBridgeSecretBindings,
} from '../main/workspace/mcp-credentials.ts';
import { removeWorkspaceBridgeAuthority } from '../main/workspace/mcp-authority-cleanup.ts';
import { safeStorage, unprotected } from './safe-storage-stand-in.ts';

const validateBindings = (input: unknown) => parse(WorkspaceBridgeSecretBindings, input, 'workspace bridge credentials');

test('workspace bridge credentials are OS-protected, exact-pair bound, and restart-loadable', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-workspace-mcp-credentials-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const first = createWorkspaceBridgeCredentials('workspace:one', 'connection:one');
  const second = createWorkspaceBridgeCredentials('workspace:one', 'connection:two');
  assert.notEqual(first.bearerToken, second.bearerToken);
  assert.notEqual(first.pathSecret, second.pathSecret);

  await saveWorkspaceBridgeCredentials(userDataDir, safeStorage, [first, second]);
  assert.deepEqual(await loadWorkspaceBridgeCredentials(userDataDir, safeStorage), [first, second]);
  const raw = await readFile(join(userDataDir, 'workspace-bridges/credentials.safe'), 'utf8');
  assert.doesNotMatch(raw, new RegExp(first.bearerToken));
  assert.doesNotMatch(raw, new RegExp(first.pathSecret));

  const retained = replaceWorkspaceBridgeCredential(
    [first, second], undefined, first.workspaceId, first.connectionId,
  );
  assert.deepEqual(retained, [second]);
});

test('workspace bridge credentials fail closed without OS-backed protection', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-workspace-mcp-unprotected-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  // No stored credentials means no bridge to protect: startup must not fail on this optional feature.
  assert.deepEqual(await loadWorkspaceBridgeCredentials(userDataDir, unprotected), []);
  await assert.rejects(
    () => saveWorkspaceBridgeCredentials(userDataDir, unprotected, [
      createWorkspaceBridgeCredentials('workspace:one', 'connection:one'),
    ]),
    /OS-backed credential protection/,
  );
  // Stored credentials that cannot be decrypted with OS protection still fail closed.
  await saveWorkspaceBridgeCredentials(userDataDir, safeStorage, [
    createWorkspaceBridgeCredentials('workspace:one', 'connection:one'),
  ]);
  await assert.rejects(
    () => loadWorkspaceBridgeCredentials(userDataDir, unprotected),
    /OS-backed credential protection/,
  );

  // Present-but-malformed secrets must be rejected by the charset/length guard, not just
  // the earlier non-empty trim check. Each case keeps every other field valid and mutates
  // exactly one secret to a value the trim check accepts but the regex must reject.
  const valid = createWorkspaceBridgeCredentials('workspace:one', 'connection:one');
  assert.throws(
    () => validateBindings([{ ...valid, bearerToken: 'abc' }]),
    /workspace bridge credentials\[0\]\.bearerToken must be 32 to 512 of: letters, digits, _ and -/,
  );
  assert.throws(
    () => validateBindings([{ ...valid, bearerToken: 'a'.repeat(513) }]),
    /workspace bridge credentials\[0\]\.bearerToken must be 32 to 512 of: letters, digits, _ and -/,
  );
  assert.throws(
    () => validateBindings([
      { ...valid, pathSecret: `${'a'.repeat(20)} ${'a'.repeat(20)}` },
    ]),
    /workspace bridge credentials\[0\]\.pathSecret must be 32 to 512 of: letters, digits, _ and -/,
  );

  // Saved secrets name their workspace and connection by the same durable ids the bridge starts with.
  for (const field of ['workspaceId', 'connectionId']) {
    assert.throws(() => validateBindings([{ ...valid, [field]: 'workspace/one' }]),
      new RegExp(`credentials\\[0\\]\\.${field} must be a durable identifier`));
  }

  // A bindings array with two entries sharing the same (workspaceId, connectionId) key
  // must be rejected rather than silently accepting duplicate authority records.
  const duplicate = createWorkspaceBridgeCredentials('workspace:one', 'connection:one');
  assert.throws(
    () => validateBindings([duplicate, duplicate]),
    /must not repeat a workspace and connection/,
  );
});

test('workspace record cleanup stops exact listeners, removes secrets, and can roll back', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-workspace-mcp-cleanup-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const first = createWorkspaceBridgeCredentials('workspace:one', 'connection:one');
  const second = createWorkspaceBridgeCredentials('workspace:two', 'connection:two');
  await saveWorkspaceBridgeCredentials(userDataDir, safeStorage, [first, second]);
  const states: string[] = [];

  const cleanup = await removeWorkspaceBridgeAuthority(
    userDataDir,
    safeStorage,
    'workspace:one',
    { set: async (binding, enabled) => { states.push(`${binding.connectionId}:${enabled}`); } },
  );

  assert.equal(cleanup.removed, 1);
  assert.deepEqual(states, ['connection:one:false']);
  assert.deepEqual(await loadWorkspaceBridgeCredentials(userDataDir, safeStorage), [second]);
  await cleanup.rollback();
  assert.deepEqual(states, ['connection:one:false', 'connection:one:true']);
  assert.deepEqual(await loadWorkspaceBridgeCredentials(userDataDir, safeStorage), [first, second]);
});

test('workspace record cleanup fails closed and restores prior authority when a listener stop fails', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-workspace-mcp-cleanup-fail-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const first = createWorkspaceBridgeCredentials('workspace:one', 'connection:one');
  const second = createWorkspaceBridgeCredentials('workspace:one', 'connection:two');
  const other = createWorkspaceBridgeCredentials('workspace:two', 'connection:three');
  await saveWorkspaceBridgeCredentials(userDataDir, safeStorage, [first, second, other]);
  const states: string[] = [];

  // Stopping the first listener succeeds, but stopping the second throws mid-cleanup.
  await assert.rejects(
    () => removeWorkspaceBridgeAuthority(userDataDir, safeStorage, 'workspace:one', {
      set: async (binding, enabled) => {
        if (!enabled && binding.connectionId === 'connection:two') {
          throw new Error('listener stop failed');
        }
        states.push(`${binding.connectionId}:${enabled}`);
      },
    }),
    // The original cause must propagate so the caller learns cleanup did not complete.
    /listener stop failed/,
  );

  // restoreStopped re-enabled the one listener it had stopped ...
  assert.deepEqual(states, ['connection:one:false', 'connection:one:true']);
  // ... and re-saved the full prior credential set.
  assert.deepEqual(
    await loadWorkspaceBridgeCredentials(userDataDir, safeStorage),
    [first, second, other],
  );
});

test('workspace record cleanup surfaces an AggregateError when rollback also fails', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-workspace-mcp-cleanup-agg-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const first = createWorkspaceBridgeCredentials('workspace:one', 'connection:one');
  const second = createWorkspaceBridgeCredentials('workspace:one', 'connection:two');
  await saveWorkspaceBridgeCredentials(userDataDir, safeStorage, [first, second]);

  await assert.rejects(
    () => removeWorkspaceBridgeAuthority(userDataDir, safeStorage, 'workspace:one', {
      set: async (binding, enabled) => {
        // Re-enabling any listener during rollback fails; stopping the second fails first.
        if (enabled) throw new Error('rollback re-enable failed');
        if (binding.connectionId === 'connection:two') throw new Error('listener stop failed');
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.message, /prior authority could not be fully restored/);
      assert.deepEqual(
        error.errors.map((cause) => (cause as Error).message),
        ['listener stop failed', 'rollback re-enable failed'],
      );
      return true;
    },
  );
});
