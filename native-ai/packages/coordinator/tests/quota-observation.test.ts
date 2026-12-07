import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { CatalogEntry } from '@native-ai/policy';
import { everyOperation, type SubscriptionResourceRecord } from '@native-ai/shared';
import { persistSubscriptionResourceObservation, subscriptionResourceRecord } from '../src/routing/resource-observer.ts';
import { asTargets, offerTargets, openCoordinatorDatabase } from './target-support.ts';

const OBSERVED_AT = '2026-09-20T00:00:00.000Z';

function entry(nativeModeId: string, accountBindingId = 'account-1', modelId = 'provider_default'): CatalogEntry {
  return {
    surfaceId: `anthropic/${nativeModeId}/${accountBindingId}/${modelId}`,
    providerId: 'anthropic', accountBindingId, nativeModeId, modelId,
    effortIds: ['provider_default'],
    operations: everyOperation(() => ({ support: 'unknown', evidence: 'policy_assessment' })),
    source: 'maintainer_experiment',
    confidence: 'unknown', timestamp: OBSERVED_AT,
  };
}

test('every persisted resource observation covers each offered surface of its account and pool', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-resource-pool-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const database = await openCoordinatorDatabase({ userDataDir: root });
  t.after(() => database.close());
  // One pool spans modes (cowork, research) and models; another account and another pool stay untouched.
  offerTargets(database, asTargets([
    entry('cowork'), entry('cowork', 'account-1', 'opus-5.5'), entry('research'), entry('coding_agent'),
    entry('research', 'account-2'),
  ]));

  // A provider notification names only its account and pool.
  const notified = await persistSubscriptionResourceObservation(database, {
    providerId: 'anthropic', accountBindingId: 'account-1', quotaPoolId: 'anthropic-cowork',
    state: 'fresh', ordinaryUsageAllowed: true, planLabel: null, windows: [], source: 'native_control_protocol',
    confidence: 'reported', interactionImpact: 'out_of_band', observedAt: OBSERVED_AT, expiresAt: '2026-09-20T00:05:00.000Z',
  }, 0);
  const pool = [entry('cowork').surfaceId, entry('cowork', 'account-1', 'opus-5.5').surfaceId, entry('research').surfaceId].sort();
  assert.deepEqual(notified.surfaceIds, pool);
});

test('each window keeps the first reading of its current reset period as the anchor of its burn rate', () => {
  const observation = (observedAt: string, windows: SubscriptionResourceRecord['windows']) => ({
    providerId: 'anthropic', accountBindingId: 'account-1', quotaPoolId: 'anthropic-cowork',
    state: 'fresh' as const, ordinaryUsageAllowed: true, planLabel: null, windows, source: 'native_control_protocol' as const,
    confidence: 'reported' as const, interactionImpact: 'out_of_band' as const, observedAt, expiresAt: '2026-09-21T00:00:00.000Z',
  });
  const reset = '2026-09-20T05:00:00.000Z';
  const first = subscriptionResourceRecord(observation('2026-09-20T00:00:00.000Z', [
    { windowId: 'five-hour', usedPercent: 20, resetsAt: reset },
    { windowId: 'unknown-usage', usedPercent: null, resetsAt: reset },
  ]), undefined, { quotaScopeId: 'account-1', accountBindingIds: ['account-1'] });
  assert.deepEqual(first.windows[0]?.anchor, { usedPercent: 20, observedAt: '2026-09-20T00:00:00.000Z' });
  assert.equal(first.windows[1]?.anchor, undefined, 'an unknown reading anchors nothing');

  const later = subscriptionResourceRecord(observation('2026-09-20T01:00:00.000Z', [
    { windowId: 'five-hour', usedPercent: 50, resetsAt: reset },
    { windowId: 'unknown-usage', usedPercent: 5, resetsAt: reset },
  ]), first, { quotaScopeId: 'account-1', accountBindingIds: ['account-1'] });
  assert.deepEqual(later.windows[0]?.anchor, { usedPercent: 20, observedAt: '2026-09-20T00:00:00.000Z' });
  assert.deepEqual(later.windows[1]?.anchor, { usedPercent: 5, observedAt: '2026-09-20T01:00:00.000Z' });

  const third = subscriptionResourceRecord(observation('2026-09-20T02:00:00.000Z', [
    { windowId: 'five-hour', usedPercent: 60, resetsAt: reset },
  ]), later, { quotaScopeId: 'account-1', accountBindingIds: ['account-1'] });
  assert.deepEqual(third.windows[0]?.anchor, { usedPercent: 20, observedAt: '2026-09-20T00:00:00.000Z' },
    'the anchor stays at the period start rather than moving to the previous reading');

  const nextPeriod = subscriptionResourceRecord(observation('2026-09-20T05:30:00.000Z', [
    { windowId: 'five-hour', usedPercent: 70, resetsAt: '2026-09-20T10:00:00.000Z' },
  ]), third, { quotaScopeId: 'account-1', accountBindingIds: ['account-1'] });
  assert.deepEqual(nextPeriod.windows[0]?.anchor, { usedPercent: 70, observedAt: '2026-09-20T05:30:00.000Z' },
    'a new reset time starts a new anchor even when usage is higher');

  const silentReset = subscriptionResourceRecord(observation('2026-09-20T02:30:00.000Z', [
    { windowId: 'five-hour', usedPercent: 4, resetsAt: reset },
  ]), third, { quotaScopeId: 'account-1', accountBindingIds: ['account-1'] });
  assert.deepEqual(silentReset.windows[0]?.anchor, { usedPercent: 4, observedAt: '2026-09-20T02:30:00.000Z' },
    'usage below the anchor means the period reset, so it starts a new anchor');
});
