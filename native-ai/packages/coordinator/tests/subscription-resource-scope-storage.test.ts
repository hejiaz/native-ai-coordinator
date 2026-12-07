import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { stableId } from '@native-ai/shared';
import { CoordinatorDatabase, persistSubscriptionResourceObservation } from '../src/index.ts';
import { browserBinding, clientBinding } from './account-observer-support.ts';

const at = '2026-10-29T00:00:00.000Z';
async function fixture(t: TestContext) {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-resource-scope-'));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(async () => { database.close(); await rm(userDataDir, { recursive: true, force: true }); });
  const browser = browserBinding('Native display name'), client = clientBinding('owner@example.test');
  for (const binding of [browser, client]) await database.saveAccountBinding(binding);
  await database.saveAccountObservation({ bindingId: browser.bindingId, observedAt: at, state: 'signed_in',
    models: { work: [{ model: 'Pro' }], chat: [{ model: 'GPT-5.5' }] } });
  await database.saveAccountObservation({ bindingId: client.bindingId, observedAt: at, state: 'signed_in',
    billing: 'subscription', models: { coding_agent: [{ model: 'gpt-5.5', efforts: ['high'] }] } });
  const members = [browser.bindingId, client.bindingId].sort();
  const association = { subscriptionAccountId: stableId('subscription-account', ['openai', ...members]),
    providerId: 'openai', accountBindingIds: members };
  await database.saveSubscriptionAccount(association);
  const entries = (await database.readTargets()).map(({ entry }) => entry);
  const work = entries.find(entry => entry.nativeModeId === 'work' && entry.modelId !== 'provider_default')!;
  const codex = entries.find(entry => entry.nativeModeId === 'coding_agent' && entry.modelId !== 'provider_default')!;
  assert.ok(work && codex, 'synthetic native model observations expose both exact surfaces');
  const observation = (entry = codex) => ({ providerId: 'openai', accountBindingId: entry.accountBindingId,
    quotaPoolId: 'openai-codex-work', state: 'fresh' as const,
    ordinaryUsageAllowed: false, planLabel: null, windows: [], source: 'native_control_protocol' as const,
    confidence: 'reported' as const, interactionImpact: 'out_of_band' as const,
    observedAt: at, expiresAt: '2026-10-29T00:30:00.000Z' });
  const covered = entries.filter(entry => ['work', 'coding_agent'].includes(entry.nativeModeId)).map(entry => entry.surfaceId).sort();
  return { database, userDataDir, browser, client, association, work, codex, covered, observation };
}

test('either exact associated binding updates one durable allowance row and a forged scope write fails closed', async t => {
  const { database, userDataDir, association, work, covered, observation } = await fixture(t);
  const first = await persistSubscriptionResourceObservation(database, observation(), 0);
  const next = await persistSubscriptionResourceObservation(database, observation(work), 1);
  assert.equal(first.resourceId, next.resourceId);
  assert.equal(next.quotaScopeId, association.subscriptionAccountId);
  assert.equal(next.accountBindingId, work.accountBindingId);
  assert.equal(next.revision, 2);
  assert.deepEqual(next.surfaceIds, covered);
  assert.deepEqual(await database.listSubscriptionResources(), [next]);
  const raw = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'));
  try {
    const saved = raw.prepare('SELECT payload_json FROM subscription_resources WHERE resource_id=?')
      .get(next.resourceId) as { payload_json: string };
    assert.equal(Object.hasOwn(JSON.parse(saved.payload_json), 'surfaceIds'), false,
      'derived current catalog coverage is never a second persisted fact');
  } finally { raw.close(); }
  const { surfaceIds: _covered, ...evidence } = next;
  await assert.rejects(database.saveSubscriptionResource({ ...evidence, revision: 3, quotaScopeId: 'unconfirmed' }, 2),
    /scope|subscription|association/i);
  assert.equal(await database.subscriptionResourceRevision(), 2);
});

test('storage alone says which surfaces an allowance covers: evidence saved without them reads back over the current catalog', async t => {
  const { database, association, codex, covered } = await fixture(t);
  const evidence = {
    resourceId: 'subscription-resource:shared', providerId: 'openai', accountBindingId: codex.accountBindingId,
    quotaPoolId: 'openai-codex-work', quotaScopeId: association.subscriptionAccountId, revision: 1,
    state: 'fresh' as const, ordinaryUsageAllowed: false, planLabel: null, windows: [],
    source: 'native_control_protocol' as const, confidence: 'reported' as const, interactionImpact: 'out_of_band' as const,
    observedAt: at, expiresAt: '2026-10-29T00:30:00.000Z',
  };
  await database.saveSubscriptionResource(evidence, 0);
  assert.deepEqual(await database.listSubscriptionResources(), [{ ...evidence, surfaceIds: covered }]);
});

test('a resource identity cannot be reused to overwrite a different pool', async t => {
  const { database, work, observation } = await fixture(t);
  const { surfaceIds: _covered, ...first } = await persistSubscriptionResourceObservation(database, observation(work), 0);
  await assert.rejects(database.saveSubscriptionResource({ ...first, quotaPoolId: 'openai-chat' }, 0),
    /identity.*(?:pool|scope)|resource.*identity/i);
});

test('model refresh replaces exact coverage while retaining known exhaustion and its original expiry', async t => {
  const { database, client, codex, observation } = await fixture(t);
  const first = await persistSubscriptionResourceObservation(database, observation(), 0);
  await database.saveAccountObservation({ bindingId: client.bindingId, observedAt: at, state: 'signed_in',
    billing: 'subscription', models: { coding_agent: [{ model: 'replacement', efforts: ['high'] }] } });
  const entries = (await database.readTargets()).map(({ entry }) => entry);
  const replacement = entries.find(entry => entry.nativeModeId === 'coding_agent' && entry.modelId === 'replacement')!;
  assert.notEqual(replacement.surfaceId, codex.surfaceId);
  const [current] = await database.listSubscriptionResources();
  assert.equal(current!.resourceId, first.resourceId);
  assert.equal(current!.ordinaryUsageAllowed, false);
  assert.equal(current!.expiresAt, first.expiresAt);
  assert.equal(current!.surfaceIds.includes(codex.surfaceId), false);
  assert.equal(current!.surfaceIds.includes(replacement.surfaceId), true);
  assert.deepEqual(current!.surfaceIds, entries.filter(entry => ['work', 'coding_agent'].includes(entry.nativeModeId))
    .map(entry => entry.surfaceId).sort());
});

test('stored resource scope forgery cannot cross native binding boundaries', async t => {
  const { database, userDataDir, observation } = await fixture(t);
  const first = await persistSubscriptionResourceObservation(database, observation(), 0);
  const { surfaceIds: _derived, ...evidence } = first;
  const forged = { ...evidence, quotaScopeId: 'unconfirmed' };
  const raw = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'));
  try {
    raw.prepare('UPDATE subscription_resources SET quota_scope_id=?, payload_json=? WHERE resource_id=?')
      .run(forged.quotaScopeId, JSON.stringify(forged), first.resourceId);
  } finally { raw.close(); }
  await assert.rejects(database.listSubscriptionResources(), /scope|subscription|association/i);
  await assert.rejects(database.readSubscriptionResource(first.resourceId), /scope|subscription|association/i);
});
