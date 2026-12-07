import assert from 'node:assert/strict';
import test from 'node:test';
import { accountSurfaceId, catalogTargetId, type SubscriptionResourceEvidence } from '@native-ai/shared';
import { manifestCapacityPoolId, PROVIDER_MANIFEST } from '@native-ai/endpoint';
import { subscriptionResourceRecord } from '../src/routing/resource-observer.ts';
import { resourceCoverage, type SubscriptionQuotaScope } from '../src/routing/resource-scope.ts';
import { allowanceForTarget } from '../src/routing/resource-context.ts';

// Synthetic account-holder-confirmed association. Native bindings remain distinct; no identity is inferred.
const browser = 'account:browser';
const client = 'official_client:codex';
const outsider = 'account:unrelated-browser';
const scope = { quotaScopeId: 'subscription-account:confirmed', accountBindingIds: [browser, client] };
const target = (accountBindingId: string, nativeModeId: string) => {
  const surfaceId = accountSurfaceId(accountBindingId, `${nativeModeId}/fixture-model`);
  return { surfaceId, targetId: catalogTargetId(surfaceId, 'default'),
    key: { providerId: 'openai', accountBindingId, nativeModeId, modelId: 'fixture-model', effortId: 'default' } };
};
const chat = target(browser, 'chat');
const research = target(browser, 'deep_research');
const work = target(browser, 'work');
const codex = target(client, 'coding_agent');
const otherWork = target(outsider, 'work');
const catalog = [chat, research, work, codex, otherWork].map(({ surfaceId, key }) => ({ surfaceId, ...key }));
const observedAt = '2026-10-29T00:00:00.000Z';
const expiresAt = '2026-10-29T00:30:00.000Z';
const observation = (on = codex) => ({
  providerId: 'openai', accountBindingId: on.key.accountBindingId, quotaPoolId: 'openai-codex-work',
  state: 'fresh' as const, ordinaryUsageAllowed: false,
  planLabel: 'fixture subscription', windows: [], source: 'native_control_protocol' as const,
  confidence: 'reported' as const, interactionImpact: 'out_of_band' as const, observedAt, expiresAt,
});
/** Evidence as storage reads it back: covering what resourceCoverage projects over the catalog then current. */
const stored = (evidence: SubscriptionResourceEvidence, current = catalog, quotaScope: SubscriptionQuotaScope = scope) =>
  ({ ...evidence, surfaceIds: resourceCoverage(evidence, current, quotaScope) });

test('a Codex quota block covers associated Work, while Chat, research and another subscription remain independent', () => {
  const record = stored(subscriptionResourceRecord(observation(), undefined, scope));
  const blocked = { state: 'unavailable', remainingPercent: 0 };
  assert.deepEqual(allowanceForTarget([record], codex), blocked);
  assert.deepEqual(allowanceForTarget([record], work), blocked, 'Work cannot reuse the exhausted Codex allowance');
  for (const independent of [chat, research, otherWork]) {
    assert.equal(allowanceForTarget([record], independent), 'unknown', 'unknown independent usage is not exhaustion');
  }
  assert.deepEqual(record.surfaceIds, [codex.surfaceId, work.surfaceId].sort());
  assert.equal(record.accountBindingId, client, 'the exact observing native binding remains provenance');
  assert.equal(record.quotaScopeId, scope.quotaScopeId);
});

test('either associated native product updates the same quota record', () => {
  const fromCodex = subscriptionResourceRecord(observation(), undefined, scope);
  const fromWork = subscriptionResourceRecord(observation(work), fromCodex, scope);
  assert.equal(fromWork.resourceId, fromCodex.resourceId);
  assert.equal(fromWork.revision, 2);
  assert.equal(fromWork.accountBindingId, browser, 'latest evidence names its own observer');
  assert.deepEqual(stored(fromWork).surfaceIds, stored(fromCodex).surfaceIds);
});

test('a new singleton scope never carries another binding forward from prior resource coverage', () => {
  const singletonScope = { quotaScopeId: client, accountBindingIds: [client] };
  const linked = subscriptionResourceRecord(observation(), undefined, scope);
  const singleton = stored(subscriptionResourceRecord(observation(), linked, singletonScope), catalog,
    singletonScope);
  assert.deepEqual(singleton.surfaceIds, [codex.surfaceId]);
  assert.notEqual(singleton.resourceId, linked.resourceId, 'a different scope is not the same latest reading');
  assert.equal(singleton.revision, 1);
  assert.equal(allowanceForTarget([singleton], work), 'unknown');
});

test('sharing subscription allowance does not merge Codex and Work concurrency leases', () => {
  assert.equal(manifestCapacityPoolId('openai', 'chat'), 'openai-chat');
  assert.equal(manifestCapacityPoolId('openai', 'work'), 'openai-work');
  assert.equal(manifestCapacityPoolId('openai', 'coding_agent'), 'openai-coding');
});

test('canonical mode metadata declares the two policy entries independently from concurrency and quota pools', () => {
  const modes = PROVIDER_MANIFEST.openai!.surfaces;
  for (const mode of ['chat', 'deep_research']) {
    assert.deepEqual(modes[mode]!.accountGroup, { id: 'openai-chat', label: 'ChatGPT Chat' });
  }
  for (const mode of ['work', 'coding_agent']) {
    assert.deepEqual(modes[mode]!.accountGroup, { id: 'openai-codex-work', label: 'Codex + Work' });
    assert.equal(modes[mode]!.quotaPoolId, 'openai-codex-work');
  }
  assert.equal(modes.chat!.quotaPoolId, 'openai-chat');
  assert.equal(modes.deep_research!.quotaPoolId, 'openai-research');
});

test('coverage is freshly derived from the current catalog without retaining removed models', () => {
  const prior = subscriptionResourceRecord(observation(), undefined, scope);
  const replacement = { ...work, surfaceId: accountSurfaceId(browser, 'work/replacement-model') };
  const changed = catalog.filter(entry => entry.surfaceId !== work.surfaceId)
    .concat({ ...replacement.key, surfaceId: replacement.surfaceId });
  const next = stored(subscriptionResourceRecord(observation(), prior, scope), changed);
  assert.deepEqual(next.surfaceIds, [codex.surfaceId, replacement.surfaceId].sort());
  assert.equal(allowanceForTarget([next], work), 'unknown');
});

test('a different quota pool cannot inherit the prior identity, revision or window anchor', () => {
  const window = { windowId: 'primary', usedPercent: 70, resetsAt: null };
  const prior = subscriptionResourceRecord({ ...observation(), windows: [window] }, undefined, scope);
  const next = subscriptionResourceRecord({ ...observation(chat), quotaPoolId: 'openai-chat', windows: [window],
    observedAt: '2026-10-29T00:01:00.000Z' }, prior, scope);
  assert.notEqual(next.resourceId, prior.resourceId);
  assert.equal(next.revision, 1);
  assert.equal(next.windows[0]!.anchor!.observedAt, '2026-10-29T00:01:00.000Z');
});
