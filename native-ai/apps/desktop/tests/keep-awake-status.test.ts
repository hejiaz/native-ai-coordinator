import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { createBlockingTemplate } from './job-test-support.ts';

test('keep-awake holds while a task is active or local work runs, and never when the policy turns it off', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-keep-awake-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-desktop-keep-awake-workspace-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, { fakeProviderEnabled: true });
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:awake', absolutePath: workspaceRoot,
    displayName: 'Keep awake', expectedRevision: 0,
  });
  assert.deepEqual(await runtime.internal({ kind: 'keep_awake_status' }), { keepAwake: false });

  // Dispatch stays paused, as after a network loss, so the fake provider cannot finish the task at once.
  await runtime.internal({ kind: 'pause_runtime_for_interruption' });
  const bootstrap = await runtime.facade.read({ requestId: 'request:awake:bootstrap', read: 'bootstrap', params: {} });
  const created = await runtime.facade.command({
    requestId: 'request:awake:create', command: 'create_task', expectedRevision: bootstrap.revision,
    payload: { workspaceId: 'workspace:awake', goal: 'Summarize the notes.', agentFolder: '.' },
  });
  assert.deepEqual(await runtime.internal({ kind: 'keep_awake_status' }), { keepAwake: true });

  const policy = await runtime.facade.read({ requestId: 'request:awake:policy', read: 'policy', params: {} });
  const optedOut = JSON.parse(policy.policyJson);
  assert.equal(optedOut.autonomy.keep_awake_while_working, true);
  optedOut.autonomy.keep_awake_while_working = false;
  const saveAwake = async (value: unknown, id: string) => {
    const current = await runtime.facade.read({ requestId: `request:awake:${id}:policy`, read: 'policy', params: {} });
    const policyJson = JSON.stringify(value);
    await runtime.facade.command({
      requestId: `request:awake:${id}:save`, command: 'save_policy', expectedRevision: current.revision,
      payload: { policyJson, cancelAffectedActiveTurns: false },
    });
  };
  await saveAwake(optedOut, 'off');
  assert.deepEqual(await runtime.internal({ kind: 'keep_awake_status' }), { keepAwake: false });
  await saveAwake({ ...optedOut, autonomy: { ...optedOut.autonomy, keep_awake_while_working: true } }, 'on');
  assert.deepEqual(await runtime.internal({ kind: 'keep_awake_status' }), { keepAwake: true });

  const task = await runtime.facade.read({ requestId: 'request:awake:task', read: 'task', params: { taskId: created.taskId } });
  await runtime.facade.command({
    requestId: 'request:awake:pause', command: 'pause_task', expectedRevision: task.revision,
    payload: { taskId: created.taskId },
  });
  assert.deepEqual(await runtime.internal({ kind: 'keep_awake_status' }), { keepAwake: false });

  const blocker = await createBlockingTemplate(runtime, 'workspace:awake');
  await runtime.internal({
    kind: 'start_job_template', workspaceId: 'workspace:awake', templateId: blocker.templateId, args: [],
    jobId: 'job:awake',
  });
  assert.deepEqual(await runtime.internal({ kind: 'keep_awake_status' }), { keepAwake: true });
  await runtime.internal({ kind: 'shutdown_jobs' });
  assert.deepEqual(await runtime.internal({ kind: 'keep_awake_status' }), { keepAwake: false });
});
