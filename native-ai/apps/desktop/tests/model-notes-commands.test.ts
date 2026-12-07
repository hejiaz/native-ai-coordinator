import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CoordinatorDatabase } from '@native-ai/coordinator';
import { SEED_MODEL_NOTES } from '@native-ai/policy';
import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { fakeDevelopmentPolicy } from '../main/development/fake-provider.ts';
import { validateUtilityResponse } from '../main/ipc/utility-protocol.ts';
import type { AnyDesktopEventEnvelope, ReadResults } from '../shared/contracts.ts';

const CHAT = {
  providerId: 'openai', accountBindingId: 'openai-account', nativeModeId: 'chat', modelId: 'gpt-6', effortId: 'high',
};

test('model notes are read, saved with optimistic revisions, and undone through desktop commands', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-notes-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const events: AnyDesktopEventEnvelope[] = [];
  t.after(runtime.subscribe((event) => { if (event.event === 'state_changed') events.push(event); }));
  let request = 0;
  const read = async () => {
    const result = await runtime.facade.read({ requestId: `request:notes:${request++}`, read: 'model_notes', params: {} });
    validateUtilityResponse({ id: 1, ok: true, value: result }, { kind: 'read', operation: 'model_notes' });
    return result as ReadResults['model_notes'];
  };
  const command = (name: 'save_model_notes' | 'undo_model_notes', expectedRevision: number, payload: object) =>
    runtime.facade.command({ requestId: `request:notes:${request++}`, command: name, expectedRevision, payload } as never);

  assert.deepEqual(await read(), { revision: 0, notes: SEED_MODEL_NOTES, refresh: null });
  const edited = { ...SEED_MODEL_NOTES, plannerInstructions: 'Keep research in the browser chat.' };
  assert.deepEqual(await command('save_model_notes', 0, { notesJson: JSON.stringify(edited) }), { acceptedRevision: 1 });
  assert.deepEqual(await read(), { revision: 1, notes: edited, refresh: null });
  assert.deepEqual(events.map(({ payload }) => payload), [{ scope: 'bootstrap' }]);

  await assert.rejects(() => command('save_model_notes', 0, { notesJson: JSON.stringify(edited) }), /revision conflict/);
  await assert.rejects(() => command('save_model_notes', 1, { notesJson: '{"version":1,"version":1}' }), /duplicate object key/);
  await assert.rejects(() => command('save_model_notes', 1, { notesJson: JSON.stringify({ ...edited, models: 'none' }) }),
    /model notes\.models must be an array/);
  assert.equal((await read()).revision, 1, 'rejected saves write nothing');

  assert.deepEqual(await command('undo_model_notes', 1, {}), { acceptedRevision: 2 });
  assert.deepEqual(await read(), { revision: 2, notes: SEED_MODEL_NOTES, refresh: null });
});

test('refresh starts one pinned task in the chosen workspace at the notes revision the user saw', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-notes-refresh-'));
  const workspaceRoot = join(userDataDir, 'workspace');
  await mkdir(workspaceRoot);
  // The user set a chat no saved account offers, so the refresh task waits and its refresh stays running.
  const seeding = await CoordinatorDatabase.open({ userDataDir });
  await seeding.savePolicy({ ...fakeDevelopmentPolicy(), model_notes: { refresh_target: CHAT } }, 0);
  seeding.close();
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, { fakeProviderEnabled: true });
  t.after(() => runtime.close());
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:notes', absolutePath: workspaceRoot,
    displayName: 'Notes', expectedRevision: 0,
  });
  let request = 0;
  const refresh = (expectedRevision: number) => runtime.facade.command({
    requestId: `request:refresh:${request++}`, command: 'refresh_model_notes', expectedRevision,
    payload: { workspaceId: 'workspace:notes', everything: false },
  });

  await assert.rejects(() => refresh(1), /model notes revision conflict/);
  const started = await refresh(0);
  validateUtilityResponse({ id: 1, ok: true, value: started }, { kind: 'command', operation: 'refresh_model_notes' });
  const notes = await runtime.facade.read({ requestId: `request:refresh:${request++}`, read: 'model_notes', params: {} });
  validateUtilityResponse({ id: 2, ok: true, value: notes }, { kind: 'read', operation: 'model_notes' });
  assert.equal(notes.refresh?.taskId, started.taskId);
  assert.equal(notes.refresh?.state, 'running');
  const task = await runtime.facade.read({
    requestId: `request:refresh:${request++}`, read: 'task', params: { taskId: started.taskId },
  });
  assert.deepEqual(task.constraints, { pinProviders: ['openai'], pinSurfaces: ['chat'], pinModels: ['gpt-6'],
    pinEfforts: ['high'] }, 'the chat set to refresh the notes');
  // The refresh routes by itself: its task is queued, and nothing else would wake the coordinator.
  const activity = await runtime.facade.read({
    requestId: `request:refresh:${request++}`, read: 'activity', params: { taskId: started.taskId },
  }) as ReadResults['activity'];
  assert.ok(activity.entries.some(({ source }) => source === 'coordinator'), 'the refresh task was routed');
  await assert.rejects(() => refresh(0), /already running/);
});
