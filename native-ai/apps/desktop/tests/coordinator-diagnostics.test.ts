import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { LocalDiagnostics, type CoordinatorDatabase } from '@native-ai/coordinator';
import { coordinatorDiagnosticContext } from '../main/coordinator/diagnostic-context.ts';
import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { TEST_ROOTS } from './canonical-fixtures.ts';

test('an operation failure never borrows the unrelated latest worker attempt as its evidence', async () => {
  const database = {
    async readTask() { return { taskId: 'task:one', instructionRevision: 3, policyRevision: 2 }; },
    async listAttempts() {
      return [{ attemptId: 'unrelated-chatgpt-attempt', sessionId: 'chatgpt', transport: 'browser',
        state: { delivery: 'prepared', turn: 'not_started', artifact: 'pending' } }];
    },
    async readSession() {
      return { requested: { targetId: 'chatgpt', key: { providerId: 'openai', accountBindingId: 'account:openai' } } };
    },
  } as unknown as CoordinatorDatabase;
  assert.deepEqual(await coordinatorDiagnosticContext(database,
    { type: 'operation_failed', taskId: 'task:one', detail: 'Google open_session failed' }, TEST_ROOTS), {
    taskId: 'task:one', failureStage: 'operation_failed', detail: 'Google open_session failed',
    instructionRevision: 3, policyRevision: 2,
  });
});

class FailFirstWriteDiagnostics extends LocalDiagnostics {
  private failed = false;

  override async append(entry: Parameters<LocalDiagnostics['append']>[0]) {
    if (this.failed) return super.append(entry);
    this.failed = true;
    return { ok: false as const, error: 'write_failed' as const };
  }
}

test('a lost diagnostic write stays reported without calling a readable log unavailable', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-lost-diagnostic-'));
  const diagnostics = new FailFirstWriteDiagnostics({ directory: join(userDataDir, 'diagnostics') });
  // The runtime_started entry is the lost write; the log itself stays readable and writable afterwards.
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, { diagnostics });
  t.after(() => runtime.close());
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  await diagnostics.append({ level: 'warn', event: 'later_event', at: new Date().toISOString() });

  const snapshot = await runtime.internal({ kind: 'diagnostics_snapshot' });
  assert.ok('entries' in snapshot);
  assert.deepEqual(snapshot.entries.map(({ event }) => event), ['later_event']);
  assert.equal(snapshot.writeError, 'Some diagnostic entries could not be recorded.');
});

test('close waits for the diagnostic of every event the runtime announced, so none is written after it', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-close-diagnostics-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-desktop-close-diagnostics-workspace-'));
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  let pending = 0;
  class SlowEventDiagnostics extends LocalDiagnostics {
    override async append(entry: Parameters<LocalDiagnostics['append']>[0]) {
      pending += 1;
      try {
        // An event's entry arrives late, as one whose context read waits on a busy machine does.
        if (entry.event.startsWith('coordinator_')) await new Promise((resolve) => setTimeout(resolve, 200));
        return await super.append(entry);
      } finally {
        pending -= 1;
      }
    }
  }
  const diagnostics = new SlowEventDiagnostics({ directory: join(userDataDir, 'diagnostics') });
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, { diagnostics });
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:close', absolutePath: workspaceRoot,
    displayName: 'Close', expectedRevision: 0,
  });

  await runtime.close();
  assert.equal(pending, 0, 'no diagnostic is still being written once close resolves');
  const events = (await diagnostics.read()).map(({ event }) => event);
  assert.deepEqual(events.slice(-2), ['coordinator_workspace_changed', 'runtime_stopped']);
});

test('a failed internal operation\'s diagnostic entry says why, never the private folder its message names',
  async (t) => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-private-detail-'));
    const runtime = await createDesktopCoordinatorRuntime(userDataDir);
    t.after(() => runtime.close());
    t.after(() => rm(userDataDir, { recursive: true, force: true }));
    // A folder chosen and gone before it was added: the failure's message names its absolute path.
    const missing = join(userDataDir, 'home', 'someone', 'private-project');
    await assert.rejects(runtime.internal({
      kind: 'register_workspace', workspaceId: 'workspace:gone', absolutePath: missing, displayName: 'Gone',
      expectedRevision: 0,
    }), (error: Error) => error.message.includes(missing), 'the caller still receives the whole message');

    const snapshot = await runtime.internal({ kind: 'diagnostics_snapshot' });
    assert.ok('entries' in snapshot);
    const failed = snapshot.entries.filter(({ event }) => event === 'internal_operation_failed');
    assert.deepEqual(failed.map(({ fields }) => fields?.operation), ['register_workspace']);
    assert.match(String(failed[0]!.fields!.detail), /no such file or directory/, 'the reason is kept');
    assert.doesNotMatch(JSON.stringify(snapshot.entries), /private-project|someone/, 'the folder is not');
  });

test('an announced event\'s diagnostic keeps its reason without a private path or a secret its message holds',
  async () => {
    // An event with no task reads nothing from the database.
    const fields = await coordinatorDiagnosticContext({} as CoordinatorDatabase, {
      type: 'operation_failed',
      detail: "EACCES: permission denied, open '/home/user/private-project/notes.md' with token=abc123",
    }, TEST_ROOTS);
    assert.deepEqual(fields, { failureStage: 'operation_failed',
      detail: "EACCES: permission denied, open '[private path]' with token=[REDACTED]" });
  });

test('a routing block\'s diagnostic names the planner by its whole id, as the pause does', async () => {
  const detail = 'The planner openai/chat/gpt-6/high is offered by no saved account.';
  const fields = await coordinatorDiagnosticContext({} as CoordinatorDatabase, { type: 'routing_blocked', detail },
    TEST_ROOTS);
  assert.deepEqual(fields, { failureStage: 'routing_blocked', detail });
});

test('a failed internal operation\'s diagnostic entry names the data folder a path with spaces is in, and no more',
  async (t) => {
    const parent = await mkdtemp(join(tmpdir(), 'native-ai-desktop-known-folder-'));
    t.after(() => rm(parent, { recursive: true, force: true }));
    // Electron's data folder on macOS has spaces: "Application Support", then the app's name.
    const userDataDir = join(parent, 'Application Support', 'Native AI Coordinator');
    await mkdir(userDataDir, { recursive: true });
    const runtime = await createDesktopCoordinatorRuntime(userDataDir);
    t.after(() => runtime.close());
    await assert.rejects(runtime.internal({
      kind: 'register_workspace', workspaceId: 'workspace:gone', displayName: 'Gone', expectedRevision: 0,
      absolutePath: join(userDataDir, 'My Projects', 'secret plan'),
    }));

    const snapshot = await runtime.internal({ kind: 'diagnostics_snapshot' });
    assert.ok('entries' in snapshot);
    const [failed] = snapshot.entries.filter(({ event }) => event === 'internal_operation_failed');
    assert.match(String(failed?.fields?.detail), /^ENOENT: no such file or directory, \w+ '\[user-data\]\/…'$/);
    assert.doesNotMatch(JSON.stringify(snapshot.entries),
      /known-folder|Application|Support|Coordinator|My Projects|secret plan/);
  });

test('an announced event\'s diagnostic names the home folder a path with spaces is in, and no more of it', async () => {
  const fields = await coordinatorDiagnosticContext({} as CoordinatorDatabase, {
    type: 'operation_failed', detail: "EACCES: permission denied, open '/Users/John Smith/My Projects/notes.md'",
  }, { home: '/Users/John Smith', userData: '/Users/John Smith/Library/Application Support/Native AI Coordinator' });
  assert.deepEqual(fields, { failureStage: 'operation_failed', detail: "EACCES: permission denied, open '[home]/…'" });
});
