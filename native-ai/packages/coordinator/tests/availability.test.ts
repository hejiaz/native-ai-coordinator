import assert from 'node:assert/strict';
import test from 'node:test';

import type { ResolvedTarget, SubscriptionResourceRecord } from '@native-ai/shared';
import { availableOptions } from '../src/routing/availability.ts';

function target(id: string, surfaceId = `surface:${id}`): ResolvedTarget {
  return {
    targetId: `target:${id}`, surfaceId,
    key: { providerId: 'provider', accountBindingId: 'account', nativeModeId: id, modelId: 'model', effortId: 'effort' },
  };
}

function resource(surfaceId: string, overrides: Partial<SubscriptionResourceRecord> = {}): SubscriptionResourceRecord {
  return {
    resourceId: `resource:${surfaceId}`, providerId: 'provider', accountBindingId: 'account',
    quotaScopeId: 'account', quotaPoolId: 'pool', surfaceIds: [surfaceId], revision: 1, state: 'fresh',
    ordinaryUsageAllowed: true, planLabel: 'free',
    windows: [{ windowId: 'five-hour', usedPercent: 50, resetsAt: '2026-09-20T05:00:00.000Z' }],
    source: 'native_control_protocol', confidence: 'reported', interactionImpact: 'out_of_band',
    observedAt: '2026-09-20T00:00:00.000Z', expiresAt: '2026-09-20T00:05:00.000Z',
    ...overrides,
  };
}

const NOW = '2026-09-20T00:01:00.000Z';
const ALLOW = { unknownBehavior: 'allow_with_local_budget' as const, reservePercent: 10 };

test('known remaining below the reserve is a hard block until its window resets; at the reserve it is available', () => {
  const [under, at] = [target('under'), target('at')];
  const result = availableOptions([under, at], [
    resource(under.surfaceId, { windows: [{ windowId: 'five-hour', usedPercent: 91, resetsAt: '2026-09-20T05:00:00.000Z' }] }),
    resource(at.surfaceId, { windows: [{ windowId: 'five-hour', usedPercent: 90, resetsAt: '2026-09-20T05:00:00.000Z' }] }),
  ], ALLOW, NOW);
  assert.deepEqual(result.available.map(({ targetId }) => targetId), ['target:at']);
  assert.deepEqual(result.unavailable, [{
    targetId: 'target:under', key: target('under').key, reason: '9% left, below the 10% reserve', until: '2026-09-20T05:00:00.000Z',
  }]);
});

test('stale usage still counts against the reserve because usage only grows until a window resets', () => {
  const stale = target('stale');
  const result = availableOptions([stale], [
    resource(stale.surfaceId, { state: 'stale', windows: [{ windowId: 'week', usedPercent: 95, resetsAt: null }] }),
  ], ALLOW, NOW);
  assert.deepEqual(result.unavailable, [{ targetId: 'target:stale', key: target('stale').key, reason: '5% left, below the 10% reserve', until: null }]);
});

test('a known window below the reserve blocks even when another window is healthy or unknown, or the allowed flag is unknown', () => {
  const [weekHealthy, weekUnknown, flagUnknown] = [target('week-healthy'), target('week-unknown'), target('flag-unknown')];
  const result = availableOptions([weekHealthy, weekUnknown, flagUnknown], [
    resource(weekHealthy.surfaceId, { windows: [
      { windowId: 'five-hour', usedPercent: 95, resetsAt: '2026-09-20T05:00:00.000Z' },
      { windowId: 'week', usedPercent: 40, resetsAt: '2026-09-25T00:00:00.000Z' },
    ] }),
    resource(weekUnknown.surfaceId, { windows: [
      { windowId: 'five-hour', usedPercent: 97, resetsAt: '2026-09-20T05:00:00.000Z' },
      { windowId: 'week', usedPercent: null, resetsAt: null },
    ] }),
    resource(flagUnknown.surfaceId, { ordinaryUsageAllowed: null,
      windows: [{ windowId: 'week', usedPercent: 99, resetsAt: '2026-09-25T00:00:00.000Z' }] }),
  ], ALLOW, NOW);
  assert.deepEqual(result.available, []);
  assert.deepEqual(result.unavailable, [
    { targetId: 'target:week-healthy', key: target('week-healthy').key, reason: '5% left, below the 10% reserve', until: '2026-09-20T05:00:00.000Z' },
    { targetId: 'target:week-unknown', key: target('week-unknown').key, reason: '3% left, below the 10% reserve', until: '2026-09-20T05:00:00.000Z' },
    { targetId: 'target:flag-unknown', key: target('flag-unknown').key, reason: '1% left, below the 10% reserve', until: '2026-09-25T00:00:00.000Z' },
  ]);
});

test('a reset window lifts the reserve block because its old usage no longer applies', () => {
  const reset = target('reset');
  const records = [resource(reset.surfaceId, {
    windows: [{ windowId: 'five-hour', usedPercent: 99, resetsAt: '2026-09-20T00:30:00.000Z' }],
  })];
  assert.equal(availableOptions([reset], records, ALLOW, '2026-09-20T00:29:59.000Z').available.length, 0);
  assert.deepEqual(availableOptions([reset], records, ALLOW, '2026-09-20T00:30:00.000Z').available, [reset]);
});

test('a reported exhaustion blocks the option, its wake time the end of the reading that reported it', () => {
  const exhausted = target('exhausted');
  const records = [resource(exhausted.surfaceId, {
    ordinaryUsageAllowed: false, windows: [], expiresAt: '2026-09-20T02:00:00.000Z',
  })];
  assert.deepEqual(availableOptions([exhausted], records, ALLOW, NOW).unavailable, [{
    targetId: 'target:exhausted', key: exhausted.key, reason: 'reported exhausted', until: '2026-09-20T02:00:00.000Z',
  }]);
});

// A provider's usage-limit notice blocks its pool for a bounded time (seen on Grok, 2026-12-04): the block must end
// then, or a surface nothing observes again stays unavailable for good.
test('a reported exhaustion lapses at its reported end, and the option is offered again', () => {
  const exhausted = target('exhausted');
  const records = [resource(exhausted.surfaceId, {
    ordinaryUsageAllowed: false, windows: [], expiresAt: '2026-09-20T02:00:00.000Z',
  })];
  assert.equal(availableOptions([exhausted], records, ALLOW, '2026-09-20T01:59:59.000Z').available.length, 0);
  assert.deepEqual(availableOptions([exhausted], records, ALLOW, '2026-09-20T02:00:00.000Z'),
    { available: [exhausted], unavailable: [] });
});

test('an exhaustion with no reported end stays blocked with no wake time', () => {
  const exhausted = target('exhausted');
  const records = [resource(exhausted.surfaceId, { state: 'stale', ordinaryUsageAllowed: false, expiresAt: undefined })];
  assert.deepEqual(availableOptions([exhausted], records, ALLOW, '2030-01-01T00:00:00.000Z').unavailable, [{
    targetId: 'target:exhausted', key: exhausted.key, reason: 'reported exhausted', until: null,
  }]);
});

test('unknown usage is available unless the policy requires known usage', () => {
  const [unmeasured, unreported] = [target('unmeasured'), target('unreported')];
  const records = [resource(unmeasured.surfaceId, { windows: [{ windowId: 'five-hour', usedPercent: null, resetsAt: null }] })];
  assert.deepEqual(availableOptions([unmeasured, unreported], records, ALLOW, NOW).available, [unmeasured, unreported]);
  const strict = availableOptions([unmeasured, unreported], records, { ...ALLOW, unknownBehavior: 'require_known' }, NOW);
  assert.deepEqual(strict.available, []);
  assert.deepEqual(strict.unavailable.map(({ reason }) => reason), ['usage unknown and the policy requires known usage', 'usage unknown and the policy requires known usage']);
});

test('a free plan with room above the reserve is available; the plan is a fact, not a gate', () => {
  const free = target('free');
  assert.deepEqual(availableOptions([free], [resource(free.surfaceId, { planLabel: 'free' })], ALLOW, NOW).available, [free]);
});

test('a window with no usage left blocks until its reset even with a zero reserve', () => {
  const [exhausted, open] = [target('exhausted'), target('open')];
  const result = availableOptions([exhausted, open], [
    resource(exhausted.surfaceId, { ordinaryUsageAllowed: null,
      windows: [{ windowId: 'five-hour', usedPercent: 100, resetsAt: '2026-09-20T03:00:00.000Z' }] }),
    resource(open.surfaceId, { windows: [{ windowId: 'five-hour', usedPercent: 99, resetsAt: '2026-09-20T03:00:00.000Z' }] }),
  ], { ...ALLOW, reservePercent: 0 }, NOW);
  assert.deepEqual(result.available, [open]);
  assert.deepEqual(result.unavailable, [
    { targetId: 'target:exhausted', key: target('exhausted').key, reason: 'no usage left', until: '2026-09-20T03:00:00.000Z' },
  ]);
});
