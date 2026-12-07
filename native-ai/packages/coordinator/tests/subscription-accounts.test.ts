import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { stableId } from '@native-ai/shared';
import { CoordinatorDatabase } from '../src/index.ts';
import { browserBinding, clientBinding } from './account-observer-support.ts';

async function fixture(t: TestContext) {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-subscription-account-'));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(async () => { database.close(); await rm(userDataDir, { recursive: true, force: true }); });
  const browser = browserBinding('Native display name');
  const client = clientBinding('owner@example.test');
  await database.saveAccountBinding(browser);
  await database.saveAccountBinding(client);
  return { database, browser, client, userDataDir };
}

function association(providerId: string, accountBindingIds: string[]) {
  return { subscriptionAccountId: stableId('subscription-account', [providerId, ...accountBindingIds.toSorted()]),
    providerId, accountBindingIds: accountBindingIds.toSorted() };
}

test('an explicit same-subscription association preserves exact bindings and grants no policy or workspace access', async t => {
  const { database, browser, client } = await fixture(t);
  const beforeBindings = await database.listAccountBindings();
  const beforePolicy = await database.readPolicy();
  const linked = association('openai', [browser.bindingId, client.bindingId]);
  assert.deepEqual(await database.listSubscriptionAccounts(), [], 'matching provider never auto-associates identities');
  assert.deepEqual(await database.saveSubscriptionAccount(linked), linked);
  assert.deepEqual(await database.listSubscriptionAccounts(), [linked]);
  assert.deepEqual(await database.listAccountBindings(), beforeBindings);
  assert.deepEqual(await database.readPolicy(), beforePolicy);
  assert.deepEqual(await database.listWorkspaces(), []);
  assert.deepEqual(await database.saveSubscriptionAccount(linked), linked, 'same exact relation is idempotent');
});

test('a subscription association refuses unknown, cross-provider, duplicate and already-associated bindings', async t => {
  const { database, browser, client } = await fixture(t);
  const other = browserBinding('Other account', undefined, 'anthropic');
  const anotherClient = clientBinding('another@example.test');
  await database.saveAccountBinding(other);
  await database.saveAccountBinding(anotherClient);
  for (const ids of [
    [browser.bindingId, 'account:missing'], [browser.bindingId, other.bindingId],
    [browser.bindingId, browser.bindingId], [browser.bindingId],
  ]) {
    await assert.rejects(() => database.saveSubscriptionAccount(association('openai', ids)),
      /binding|member|provider|repeat|two|2/i);
  }
  const first = association('openai', [browser.bindingId, client.bindingId]);
  await database.saveSubscriptionAccount(first);
  await assert.rejects(() => database.saveSubscriptionAccount(association('openai', [browser.bindingId, anotherClient.bindingId])),
    /already|associated|subscription/i);
  assert.deepEqual(await database.listSubscriptionAccounts(), [first]);
});

test('disconnect removes a confirmed relation and a replacement native identity never inherits it', async t => {
  const { database, browser, client } = await fixture(t);
  await database.saveSubscriptionAccount(association('openai', [browser.bindingId, client.bindingId]));
  assert.equal(await database.removeAccountBinding(browser.bindingId), true);
  assert.deepEqual(await database.listSubscriptionAccounts(), []);
  const replacement = browserBinding('Different native identity');
  await database.saveAccountBinding(replacement);
  assert.notEqual(replacement.bindingId, browser.bindingId);
  assert.deepEqual(await database.listSubscriptionAccounts(), []);
  assert.equal((await database.listAccountBindings()).find(b => b.bindingId === client.bindingId)?.accountId,
    client.accountId, 'the remaining client identity is unchanged');
});

test('an association joins one browser and one client, never several native accounts of the same method', async t => {
  const { database, browser, client } = await fixture(t);
  const anotherClient = clientBinding('second-owner@example.test');
  await database.saveAccountBinding(anotherClient);
  for (const ids of [[client.bindingId, anotherClient.bindingId],
    [browser.bindingId, client.bindingId, anotherClient.bindingId]]) {
    await assert.rejects(() => database.saveSubscriptionAccount(association('openai', ids)), /browser|client|pair|two/i);
  }
  assert.deepEqual(await database.listSubscriptionAccounts(), []);
});

test('a shape-valid persisted association cannot pool two official-client identities', async t => {
  const { database, client, userDataDir } = await fixture(t);
  const anotherClient = clientBinding('second-owner@example.test');
  await database.saveAccountBinding(anotherClient);
  const forged = association('openai', [client.bindingId, anotherClient.bindingId]);
  const raw = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'));
  try {
    raw.prepare('INSERT INTO subscription_accounts(subscription_account_id, payload_json) VALUES (?, ?)')
      .run(forged.subscriptionAccountId, JSON.stringify(forged));
  } finally { raw.close(); }
  await assert.rejects(() => database.listSubscriptionAccounts(), /browser|client|pair|two/i);
});

test('a stored association cannot forge cross-provider membership even with a valid derived record identity', async t => {
  const { database, browser, userDataDir } = await fixture(t);
  const other = browserBinding('Different provider', undefined, 'anthropic');
  await database.saveAccountBinding(other);
  const forged = association('openai', [browser.bindingId, other.bindingId]);
  const raw = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'));
  try {
    raw.prepare('INSERT INTO subscription_accounts(subscription_account_id, payload_json) VALUES (?, ?)')
      .run(forged.subscriptionAccountId, JSON.stringify(forged));
  } finally { raw.close(); }
  await assert.rejects(() => database.listSubscriptionAccounts(), /provider/);
});
