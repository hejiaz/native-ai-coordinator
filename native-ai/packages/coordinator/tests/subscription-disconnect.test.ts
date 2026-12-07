import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CoordinatorDatabase, persistSubscriptionResourceObservation } from '../src/index.ts';
import { clientBinding } from './account-observer-support.ts';

test('disconnect invalidates singleton quota evidence before reconnecting the same exact native identity', async t => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-singleton-disconnect-'));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(async () => { database.close(); await rm(userDataDir, { recursive: true, force: true }); });
  const binding = clientBinding('single-owner@example.test');
  await database.saveAccountBinding(binding);
  const observation = { bindingId: binding.bindingId, observedAt: '2026-10-29T00:00:00.000Z',
    state: 'signed_in' as const, billing: 'subscription' as const,
    models: { coding_agent: [{ model: 'gpt-5.5', efforts: ['high'] }] } };
  await database.saveAccountObservation(observation);
  await persistSubscriptionResourceObservation(database, {
    providerId: binding.providerId, accountBindingId: binding.bindingId, quotaPoolId: 'openai-codex-work',
    state: 'fresh', ordinaryUsageAllowed: true, planLabel: null, windows: [],
    source: 'native_control_protocol', confidence: 'reported', interactionImpact: 'out_of_band',
    observedAt: observation.observedAt, expiresAt: '2026-10-29T00:30:00.000Z',
  }, 0);
  const before = await database.subscriptionResourceRevision();
  await database.removeAccountBinding(binding.bindingId);
  assert.deepEqual(await database.listSubscriptionResources(), [], 'disconnect removes its latest evidence, not just its coverage');
  assert.equal(await database.subscriptionResourceRevision(), before + 1);
  await database.saveAccountBinding(binding);
  await database.saveAccountObservation(observation);
  assert.deepEqual(await database.listSubscriptionResources(), [], 'reconnection cannot revive the prior reading');
});
