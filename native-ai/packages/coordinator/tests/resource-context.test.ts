import assert from 'node:assert/strict';
import test from 'node:test';

import type { ResolvedTarget, SubscriptionResourceRecord } from '@native-ai/shared';
import { allowanceForTarget, effectiveResourceRecords, resourceResetAt } from '../src/routing/resource-context.ts';

const TARGET: ResolvedTarget = {
  targetId: 'target:one', surfaceId: 'surface:one',
  key: {
    providerId: 'provider', accountBindingId: 'account', nativeModeId: 'mode',
    modelId: 'model', effortId: 'effort',
  },
};

function resource(overrides: Partial<SubscriptionResourceRecord> = {}): SubscriptionResourceRecord {
  return {
    resourceId: 'resource:one', providerId: 'provider', accountBindingId: 'account',
    quotaScopeId: 'account', quotaPoolId: 'provider/mode', surfaceIds: ['surface:one'], revision: 1, state: 'fresh',
    ordinaryUsageAllowed: true, planLabel: 'personal',
    windows: [{ windowId: 'five-hour', usedPercent: 34, resetsAt: null }],
    source: 'native_control_protocol', confidence: 'reported', interactionImpact: 'out_of_band',
    observedAt: '2026-09-20T00:00:00.000Z', expiresAt: '2026-09-20T00:05:00.000Z',
    ...overrides,
  };
}

test('expired resource evidence is presented as stale without rewriting durable evidence', () => {
  const original = resource();
  const effective = effectiveResourceRecords([original], '2026-09-20T00:06:00.000Z');
  assert.equal(effective[0]?.state, 'stale');
  assert.equal(original.state, 'fresh');
});

test('historical fresh resource evidence without an expiry fails closed as stale', () => {
  const undated = resource({ expiresAt: undefined });
  assert.equal(effectiveResourceRecords([undated], '2026-09-20T00:01:00.000Z')[0]?.state, 'stale');
});

test('target allowance uses exact provider and canonical surface coverage', () => {
  assert.deepEqual(allowanceForTarget([resource()], TARGET), {
    state: 'fresh', remainingPercent: 66, binding: { windowId: 'five-hour', kind: 'other', resetsAt: null },
  });
  assert.equal(allowanceForTarget([resource({ surfaceIds: ['surface:other'] })], TARGET), 'unknown');
  assert.deepEqual(allowanceForTarget([resource({ ordinaryUsageAllowed: false })], TARGET), {
    state: 'unavailable', remainingPercent: 0,
  });
  assert.deepEqual(allowanceForTarget([resource({ ordinaryUsageAllowed: null })], TARGET), {
    state: 'unknown', remainingPercent: null,
  });
  assert.deepEqual(allowanceForTarget([resource({ windows: [
    { windowId: 'five-hour', usedPercent: 34, resetsAt: null },
    { windowId: 'weekly', usedPercent: null, resetsAt: null },
  ] })], TARGET), { state: 'fresh', remainingPercent: null });
});

test('target allowance names the binding window: the one with the least remaining allowance', () => {
  assert.deepEqual(allowanceForTarget([resource({ windows: [
    { windowId: 'five-hour', usedPercent: 30, resetsAt: '2026-09-20T03:00:00.000Z' },
    { windowId: 'weekly', usedPercent: 88, resetsAt: '2026-09-22T04:00:00.000Z' },
  ] })], TARGET), {
    state: 'fresh', remainingPercent: 12,
    binding: { windowId: 'weekly', kind: 'other', resetsAt: '2026-09-22T04:00:00.000Z' },
  });
});

test('the binding window carries its kind, read from the window duration', () => {
  const allowance = allowanceForTarget([resource({ observedAt: '2026-09-20T01:00:00.000Z', windows: [
    { windowId: 'codex:primary:300', usedPercent: 50, resetsAt: '2026-09-20T05:00:00.000Z', durationMinutes: 300 },
    { windowId: 'codex:secondary:10080', usedPercent: 10, resetsAt: '2026-09-25T00:00:00.000Z', durationMinutes: 10_080 },
  ] })], TARGET);
  assert.deepEqual(allowance !== 'unknown' && allowance.binding, {
    windowId: 'codex:primary:300', kind: '5h', resetsAt: '2026-09-20T05:00:00.000Z',
  });
});

test('a window whose reset has passed no longer reports its old usage, so the reserve is not judged on it', () => {
  const record = resource({ windows: [
    { windowId: 'five-hour', usedPercent: 95, resetsAt: '2026-09-20T00:02:00.000Z' },
    { windowId: 'weekly', usedPercent: 40, resetsAt: '2026-09-25T00:00:00.000Z' },
  ] });
  const effective = effectiveResourceRecords([record], '2026-09-20T00:03:00.000Z');
  assert.equal(effective[0]?.state, 'stale');
  assert.equal(effective[0]?.windows[0]?.usedPercent, null);
  assert.equal(record.windows[0]?.usedPercent, 95, 'durable evidence is not rewritten');
  assert.deepEqual(allowanceForTarget(effective, TARGET), { state: 'stale', remainingPercent: null });
  assert.deepEqual(effectiveResourceRecords([record], '2026-09-20T00:01:00.000Z')[0]?.windows, record.windows);
});

test('a resource can be waited on until the time its block lapses or every window under the reserve resets', () => {
  const now = '2026-09-20T00:00:00.000Z';
  assert.equal(resourceResetAt(resource({
    ordinaryUsageAllowed: false, expiresAt: '2026-09-20T02:00:00.000Z',
  }), 15, now), '2026-09-20T02:00:00.000Z');
  assert.equal(resourceResetAt(resource({ state: 'stale', ordinaryUsageAllowed: false, expiresAt: undefined }), 15, now),
    null, 'a block with no known end has no reset to wait for');
  const windows = (fiveHour: number, weekly: number) => resource({ windows: [
    { windowId: 'five-hour', usedPercent: fiveHour, resetsAt: '2026-09-20T03:00:00.000Z' },
    { windowId: 'weekly', usedPercent: weekly, resetsAt: '2026-09-23T00:00:00.000Z' },
  ] });
  assert.equal(resourceResetAt(windows(90, 40), 15, now), '2026-09-20T03:00:00.000Z');
  assert.equal(resourceResetAt(windows(90, 86), 15, now), '2026-09-23T00:00:00.000Z', 'both windows must reset');
  assert.equal(resourceResetAt(windows(85, 40), 15, now), null, 'exactly at the reserve is usable, so nothing to wait for');
  assert.equal(resourceResetAt(windows(90, 40), 15, '2026-09-20T03:00:00.000Z'), null, 'a passed reset is not a wait');
  assert.equal(resourceResetAt(resource({ windows: [{ windowId: 'five-hour', usedPercent: 99, resetsAt: null }] }), 15, now),
    null, 'an unknown reset time cannot be scheduled');
  assert.equal(resourceResetAt(resource({ windows: [
    { windowId: 'five-hour', usedPercent: 90, resetsAt: '2026-09-20T03:00:00.000Z' },
    { windowId: 'weekly', usedPercent: 90, resetsAt: null },
  ] }), 15, now), null, 'one known reset is not enough while another tight window has none');
});
