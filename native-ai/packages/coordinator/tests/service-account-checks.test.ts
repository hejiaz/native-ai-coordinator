import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { AccountBindingRecord, AccountObservationRecord } from '@native-ai/shared';
import { CoordinatorDatabase, CoordinatorService, type AccountObserver } from '../src/index.ts';
import { browserBinding, clientBinding, FakeAccountObserver } from './account-observer-support.ts';
import { FakeClock, finishDecision, SequentialIds } from './service-test-support.ts';

async function harness(t: TestContext, accountObserver?: AccountObserver) {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-account-checks-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => { throw new Error('no endpoint in this test'); } },
    router: { decide: async () => finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'account-checks',
    ...accountObserver ? { accountObserver } : {},
  });
  return { database, service };
}

test('a check asks each saved account\'s owner and keeps each answer as its latest observation', async (t) => {
  const observer = new FakeAccountObserver(() => '2026-10-13T00:05:00.000Z');
  const { database, service } = await harness(t, observer);
  const browser = await database.saveAccountBinding(browserBinding());
  const client = await database.saveAccountBinding(clientBinding('c@d.e'));
  observer.answer(browser.bindingId, { state: 'signed_in', models: { chat: [{ model: 'GPT-5.6 Sol' }] } });
  observer.answer(client.bindingId, { state: 'signed_out', reason: 'not logged in', billing: 'unknown', models: {} });

  const observations = await service.checkAccounts();

  assert.deepEqual(observer.observed, [browser.bindingId, client.bindingId]);
  assert.deepEqual(observations.map(({ bindingId, state }) => [bindingId, state]),
    [[browser.bindingId, 'signed_in'], [client.bindingId, 'signed_out']]);
  assert.deepEqual(await database.readAccountObservation(browser.bindingId), observations[0]);
  assert.deepEqual(await database.readAccountObservation(client.bindingId), observations[1]);
});

test('a check of named accounts asks only their owners', async (t) => {
  const observer = new FakeAccountObserver();
  const { database, service } = await harness(t, observer);
  const browser = await database.saveAccountBinding(browserBinding());
  const client = await database.saveAccountBinding(clientBinding('c@d.e'));

  await service.checkAccounts([client.bindingId]);

  assert.deepEqual(observer.observed, [client.bindingId]);
  assert.equal(await database.readAccountObservation(browser.bindingId), null);
});

test('an owner that cannot answer leaves its account unreachable, with why, and the other accounts checked', async (t) => {
  const failing: AccountObserver = {
    observe: async (binding: AccountBindingRecord): Promise<AccountObservationRecord> => {
      if (binding.method === 'browser') throw new Error('The Chrome extension is not connected to the app.');
      return { bindingId: binding.bindingId, observedAt: '2026-10-13T00:05:00.000Z', state: 'signed_in', billing: 'subscription', models: {} };
    },
  };
  const { database, service } = await harness(t, failing);
  const browser = await database.saveAccountBinding(browserBinding());
  const client = await database.saveAccountBinding(clientBinding('c@d.e'));

  await service.checkAccounts();

  const unreachable = await database.readAccountObservation(browser.bindingId);
  assert.equal(unreachable?.state, 'unreachable');
  assert.equal(unreachable?.reason, 'The Chrome extension is not connected to the app.');
  assert.equal((await database.readAccountObservation(client.bindingId))?.state, 'signed_in');
});

test('a check that cannot reach the account keeps every mode\'s models', async (t) => {
  const models = { chat: [{ model: 'GPT-5.6 Sol' }], work: [{ model: 'GPT-5.6 Sol' }] };
  let connected = true;
  const { database, service } = await harness(t, {
    observe: async (binding: AccountBindingRecord): Promise<AccountObservationRecord> => {
      if (!connected) throw new Error('The Chrome extension is not connected to the app.');
      return { bindingId: binding.bindingId, observedAt: '2026-10-13T00:05:00.000Z', state: 'signed_in', models };
    },
  });
  const browser = await database.saveAccountBinding(browserBinding());
  await service.checkAccounts();

  connected = false;
  const [unreachable] = await service.checkAccounts();

  assert.deepEqual([unreachable?.state, unreachable?.reason, unreachable?.models],
    ['unreachable', 'The Chrome extension is not connected to the app.', models]);
  assert.deepEqual(await database.readAccountObservation(browser.bindingId), unreachable);
});

test('an answer that names another account is not kept as this account\'s observation', async (t) => {
  const { database, service } = await harness(t, {
    observe: async (binding: AccountBindingRecord): Promise<AccountObservationRecord> => ({
      bindingId: binding.bindingId === browserBinding().bindingId ? clientBinding('c@d.e').bindingId : binding.bindingId,
      observedAt: '2026-10-13T00:05:00.000Z', state: 'signed_in', billing: 'subscription', models: {},
    }),
  });
  const browser = await database.saveAccountBinding(browserBinding());
  const client = await database.saveAccountBinding(clientBinding('c@d.e'));

  await service.checkAccounts([browser.bindingId]);

  assert.equal((await database.readAccountObservation(browser.bindingId))?.state, 'unreachable');
  assert.equal(await database.readAccountObservation(client.bindingId), null);
});

test('checking accounts without an owner to ask fails by name', async (t) => {
  const { service } = await harness(t);
  await assert.rejects(() => service.checkAccounts(), /account observation is not configured/);
});
