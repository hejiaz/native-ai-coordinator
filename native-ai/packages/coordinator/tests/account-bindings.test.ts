import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';

import type { AccountObservationRecord } from '@native-ai/shared';

import { CoordinatorDatabase } from '../src/index.ts';
import { browserBinding, clientBinding, FakeAccountObserver } from './account-observer-support.ts';

const later = '2026-10-13T00:05:00.000Z';

async function openDatabase(t: TestContext): Promise<CoordinatorDatabase> {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-bindings-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  return database;
}

test('saved bindings list in the order they were connected and are removed with their observation', async (t) => {
  const database = await openDatabase(t);
  const observer = new FakeAccountObserver(() => later);
  const browser = browserBinding();
  const client = clientBinding('a@b.c', later);

  assert.deepEqual(await database.listAccountBindings(), []);
  assert.deepEqual(await database.saveAccountBinding(client), client);
  await database.saveAccountBinding(browser);
  assert.deepEqual(await database.listAccountBindings(), [browser, client]);

  await database.saveAccountObservation(await observer.observe(browser));
  assert.equal(await database.removeAccountBinding(browser.bindingId), true);
  assert.deepEqual(await database.listAccountBindings(), [client]);
  assert.equal(await database.readAccountObservation(browser.bindingId), null);
  assert.equal(await database.removeAccountBinding(browser.bindingId), false);
  await assert.rejects(() => database.saveAccountObservation(
    { bindingId: browser.bindingId, observedAt: later, state: 'signed_in', models: {} },
  ), { message: `unknown account binding: ${browser.bindingId}` }, 'its observation did not outlive it');
});

test('a binding is saved only as the schema describes it', async (t) => {
  const database = await openDatabase(t);
  await assert.rejects(() => database.saveAccountBinding({ ...browserBinding(), bindingId: 'account:chosen' }),
    { message: 'account binding.bindingId must be the id its identity derives' });
  assert.deepEqual(await database.listAccountBindings(), []);
});

test('an observation is refused for a binding that is not saved', async (t) => {
  const database = await openDatabase(t);
  const observation = await new FakeAccountObserver(() => later).observe(browserBinding());
  await assert.rejects(() => database.saveAccountObservation(observation),
    { message: `unknown account binding: ${observation.bindingId}` });
  assert.equal(await database.readAccountObservation(observation.bindingId), null);
});

test('each check replaces the binding\'s latest observation with the owner\'s answer', async (t) => {
  const database = await openDatabase(t);
  const binding = clientBinding();
  await database.saveAccountBinding(binding);
  const observer = new FakeAccountObserver(() => later);
  assert.equal(await database.readAccountObservation(binding.bindingId), null, 'not checked yet');

  const unreachable = await observer.observe(binding);
  await database.saveAccountObservation(unreachable);
  assert.deepEqual(await database.readAccountObservation(binding.bindingId), unreachable);

  observer.answer(binding.bindingId, {
    state: 'signed_in', billing: 'subscription', models: { coding_agent: [{ model: 'gpt-5.5', efforts: ['high'] }] },
  });
  const signedIn = await observer.observe(binding);
  assert.deepEqual(await database.saveAccountObservation(signedIn), signedIn);
  assert.deepEqual(await database.readAccountObservation(binding.bindingId), signedIn);
  assert.deepEqual(observer.observed, [binding.bindingId, binding.bindingId]);
});

test('checks in chat, with the menu unread, and on a Work page keep chat\'s models and add Work\'s', async (t) => {
  const database = await openDatabase(t);
  const binding = await database.saveAccountBinding(browserBinding());
  const check = async (models: AccountObservationRecord['models']) => (await database.saveAccountObservation(
    { bindingId: binding.bindingId, observedAt: later, state: 'signed_in', models },
  )).models;
  const chat = [{ model: 'Latest' }, { model: 'GPT-5.6 Sol' }];
  const work = [{ model: 'GPT-5.6 Sol' }];

  assert.deepEqual(await check({ chat }), { chat });
  assert.deepEqual(await check({ chat: { unread: 'the model menu did not open' } }), { chat });
  assert.deepEqual(await check({ work }), { chat, work });
  assert.deepEqual((await database.readAccountObservation(binding.bindingId))?.models, { chat, work });
  assert.deepEqual(await check({ chat: [], deep_research: { unread: 'no menu shown' } }),
    { chat: [], work, deep_research: { unread: 'no menu shown' } }, 'a mode read again is what its menu offers now');
});

test('billing is observed for an official client only', async (t) => {
  const database = await openDatabase(t);
  const browser = browserBinding();
  const client = clientBinding();
  await database.saveAccountBinding(browser);
  await database.saveAccountBinding(client);
  const signedIn = { observedAt: later, state: 'signed_in', models: {} } as const;
  const billingRule = 'account observation.billing must be present exactly when the account is an official client';

  await assert.rejects(() => database.saveAccountObservation(
    { ...signedIn, bindingId: browser.bindingId, billing: 'subscription' },
  ), { message: billingRule });
  await assert.rejects(() => database.saveAccountObservation({ ...signedIn, bindingId: client.bindingId }),
    { message: billingRule });
  await assert.rejects(() => database.saveAccountObservation(
    { ...signedIn, bindingId: client.bindingId, billing: 'subscription', reason: 'fine' },
  ), { message: 'account observation.reason must be present exactly when the account is not signed in' });
  assert.equal(await database.readAccountObservation(browser.bindingId), null);
  assert.equal(await database.readAccountObservation(client.bindingId), null);
});

test('a binding saved again replaces the earlier one and waits for its next check', async (t) => {
  const database = await openDatabase(t);
  const binding = clientBinding();
  await database.saveAccountBinding(binding);
  await database.saveAccountObservation(await new FakeAccountObserver(() => later).observe(binding));
  const replaced = {
    ...binding, executable: { path: '/opt/codex', sha256: 'b'.repeat(64) }, createdAt: later,
  } as typeof binding;

  await database.saveAccountBinding(replaced);
  assert.deepEqual(await database.listAccountBindings(), [replaced]);
  assert.equal(await database.readAccountObservation(binding.bindingId), null);
});

test('a stored observation that names another binding is refused', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-bindings-corrupt-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  const binding = browserBinding();
  await database.saveAccountBinding(binding);
  await database.saveAccountObservation(await new FakeAccountObserver(() => later).observe(binding));
  database.close();
  const raw = new DatabaseSync(database.databasePath);
  raw.prepare("UPDATE account_bindings SET observation_json=json_set(observation_json, '$.bindingId', 'account:other')")
    .run();
  raw.close();

  await assert.rejects(() => CoordinatorDatabase.open({ userDataDir }),
    /record \(persisted account observation does not match its binding\) at .*; it was left unmodified/);
});
