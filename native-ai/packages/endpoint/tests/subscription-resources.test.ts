import assert from 'node:assert/strict';
import test from 'node:test';

import {
  defineAdapterCapabilities,
  observeSubscriptionResources,
  parseCodexRateLimitsResponse,
  type NativeAdapter,
} from '../src/index.ts';
import type { ResolvedTarget } from '@native-ai/shared';

const TARGET: ResolvedTarget = {
  targetId: 'openai/codex/model#high', surfaceId: 'openai/codex/model',
  key: {
    providerId: 'openai', accountBindingId: 'account:one', nativeModeId: 'coding_agent',
    modelId: 'model', effortId: 'high',
  },
};

test('Codex rate-limit control response becomes a scoped non-inference resource observation', () => {
  const observation = parseCodexRateLimitsResponse({
    accountId: 'native-account',
    ordinaryUsageAllowed: true,
    rateLimits: {
      limitId: 'codex', planType: 'plus',
      primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1_800_000_000 },
      secondary: { usedPercent: 10, windowDurationMins: 10_080, resetsAt: null },
    },
    rateLimitsByLimitId: null,
  }, {
    target: TARGET, quotaPoolId: 'openai-codex-work',
    observedAt: '2026-09-20T00:00:00.000Z', expiresAt: '2026-09-20T00:05:00.000Z',
  });

  assert.equal(observation.accountBindingId, 'account:one');
  assert.equal(observation.quotaPoolId, 'openai-codex-work');
  assert.equal(observation.interactionImpact, 'out_of_band');
  assert.deepEqual(observation.windows, [
    { windowId: 'codex:primary:300', usedPercent: 40, resetsAt: '2027-01-15T08:00:00.000Z', durationMinutes: 300 },
    { windowId: 'codex:secondary:10080', usedPercent: 10, resetsAt: null, durationMinutes: 10_080 },
  ]);
});

test('resource parsing accepts a response without an account id and rejects invalid percentages', () => {
  // The response need not carry an account id; the caller's verified account/read scopes it.
  const update = parseCodexRateLimitsResponse({ rateLimits: { limitId: 'codex', primary: { usedPercent: 20 } } }, {
    target: TARGET, quotaPoolId: 'openai-codex-work',
    observedAt: '2026-09-20T00:00:00.000Z', expiresAt: '2026-09-20T00:05:00.000Z',
  });
  assert.equal(update.windows[0]?.usedPercent, 20);
  assert.equal(update.ordinaryUsageAllowed, null);

  assert.throws(() => parseCodexRateLimitsResponse({
    accountId: 'native-account', ordinaryUsageAllowed: true,
    rateLimits: { primary: { usedPercent: 101 } },
  }, {
    target: TARGET, quotaPoolId: 'openai-codex-work',
    observedAt: '2026-09-20T00:00:00.000Z', expiresAt: '2026-09-20T00:05:00.000Z',
  }), /usedPercent/);
});

test('resource refresh calls only the dedicated control operation and never submits a turn', async () => {
  let submissions = 0;
  let observations = 0;
  const adapter: NativeAdapter = {
    target: TARGET, transportId: 'test', capacityPoolId: 'openai-coding',
    resourceObservationImpact: 'out_of_band',
    capabilities: () => defineAdapterCapabilities({ subscription_resources: {
      support: 'supported', evidence: 'maintainer_experiment',
    } }),
    identify: async () => ({
      observed: { accountAlias: 'one', nativeModeId: 'coding_agent', modelId: 'model', effortId: 'high' },
      nativeLocator: null,
      evidence: 'control_observed',
    }),
    create: async () => ({ locator: 'unused' }),
    attach: async () => {},
    submit: async (_locator, { attemptId }) => {
      submissions++;
      return {
        attemptId,
        state: { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' },
        attemptStartedAtMs: 0,
      };
    },
    observe: async (_locator, { attemptId }) => ({
      attemptId, state: { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' },
      attemptStartedAtMs: 0,
    }),
    collect: async () => ({ provenance: 'unknown' }),
    cancel: async () => ({ status: 'unsupported', detail: 'unused' }),
    observeResources: async () => {
      observations++;
      return { status: 'supported', value: {
        providerId: 'openai', accountBindingId: 'account:one', quotaPoolId: 'openai-codex-work',
        state: 'fresh', ordinaryUsageAllowed: true, planLabel: 'plus', windows: [],
        source: 'native_control_protocol', confidence: 'reported', interactionImpact: 'out_of_band',
        observedAt: '2026-09-20T00:00:00.000Z', expiresAt: '2026-09-20T00:05:00.000Z',
      } };
    },
  };

  const result = await observeSubscriptionResources(adapter);
  assert.equal(result.status, 'supported');
  assert.equal(observations, 1);
  assert.equal(submissions, 0);
});

test('resource observation requires a declared non-disruptive path before invocation', async () => {
  let observations = 0;
  const adapter = {
    target: TARGET,
    transportId: 'test',
    capacityPoolId: 'openai-coding',
    capabilities: () => defineAdapterCapabilities({ subscription_resources: {
      support: 'supported', evidence: 'maintainer_experiment',
    } }),
    observeResources: async () => {
      observations++;
      throw new Error('must not run while impact is unknown or the control surface is busy');
    },
  } as unknown as NativeAdapter;
  assert.equal((await observeSubscriptionResources(adapter)).status, 'unknown');
  const idleOnlyAdapter = { ...adapter, resourceObservationImpact: 'requires_idle_control_surface' as const };
  assert.equal((await observeSubscriptionResources(idleOnlyAdapter)).status, 'unknown');
  assert.equal(observations, 0);
});

test('an idle-only resource observation runs only after the caller proves the exact surface is idle', async () => {
  let observations = 0;
  const adapter = {
    target: TARGET,
    transportId: 'test',
    capacityPoolId: 'openai-coding',
    resourceObservationImpact: 'requires_idle_control_surface',
    capabilities: () => defineAdapterCapabilities({ subscription_resources: {
      support: 'supported', evidence: 'maintainer_experiment',
    } }),
    observeResources: async () => {
      observations++;
      return { status: 'supported' as const, value: {
        providerId: 'openai', accountBindingId: 'account:one', quotaPoolId: 'openai-codex-work',
        state: 'fresh' as const, ordinaryUsageAllowed: true,
        planLabel: 'plus', windows: [], source: 'provider_usage_ui' as const,
        confidence: 'reported' as const, interactionImpact: 'requires_idle_control_surface' as const,
        observedAt: '2026-09-20T00:00:00.000Z', expiresAt: '2026-09-20T00:05:00.000Z',
      } };
    },
  } as unknown as NativeAdapter;

  assert.equal((await observeSubscriptionResources(adapter)).status, 'unknown');
  assert.equal(observations, 0);
  assert.equal((await observeSubscriptionResources(adapter, { idleControlSurfaceAvailable: true })).status, 'supported');
  assert.equal(observations, 1);
});

test('a resource observation is checked by its schema, and its scope is what the adapter reports', async () => {
  const adapterReporting = (changes: Record<string, unknown>) => ({
    target: TARGET,
    transportId: 'test',
    capacityPoolId: 'openai-coding',
    resourceObservationImpact: 'out_of_band',
    capabilities: () => defineAdapterCapabilities({ subscription_resources: {
      support: 'supported', evidence: 'maintainer_experiment',
    } }),
    observeResources: async () => ({ status: 'supported' as const, value: {
      providerId: 'openai', accountBindingId: 'account:one', quotaPoolId: 'openai-codex-work',
      state: 'fresh' as const, ordinaryUsageAllowed: true,
      planLabel: 'plus', windows: [], source: 'native_control_protocol' as const,
      confidence: 'reported' as const, interactionImpact: 'out_of_band' as const,
      observedAt: '2026-09-20T00:00:00.000Z', expiresAt: '2026-09-20T00:05:00.000Z', ...changes,
    } }),
  } as unknown as NativeAdapter);
  const observed = await observeSubscriptionResources(adapterReporting({ accountBindingId: 'account:two' }));
  assert.equal(observed.status === 'supported' && observed.value.accountBindingId, 'account:two');
  await assert.rejects(() => observeSubscriptionResources(adapterReporting({ note: 'unexpected' })),
    /subscription resource observation\.note is not recognized/);
});

test('fresh resource evidence requires a bounded expiry', async () => {
  const adapter = {
    target: TARGET,
    transportId: 'test',
    capacityPoolId: 'openai-coding',
    resourceObservationImpact: 'out_of_band',
    capabilities: () => defineAdapterCapabilities({ subscription_resources: {
      support: 'supported', evidence: 'maintainer_experiment',
    } }),
    observeResources: async () => ({ status: 'supported' as const, value: {
      providerId: 'openai', accountBindingId: 'account:one', quotaPoolId: 'openai-codex-work',
      state: 'fresh' as const, ordinaryUsageAllowed: true,
      planLabel: 'plus', windows: [], source: 'native_control_protocol' as const,
      confidence: 'reported' as const, interactionImpact: 'out_of_band' as const,
      observedAt: '2026-09-20T00:00:00.000Z',
    } }),
  } as unknown as NativeAdapter;
  await assert.rejects(() => observeSubscriptionResources(adapter), /observation\.expiresAt is required/);
});

test('an adapter reports window durations but cannot supply the coordinator-recorded burn anchor', async () => {
  const adapterReporting = (window: Record<string, unknown>) => ({
    target: TARGET,
    transportId: 'test',
    capacityPoolId: 'openai-coding',
    resourceObservationImpact: 'out_of_band',
    capabilities: () => defineAdapterCapabilities({ subscription_resources: {
      support: 'supported', evidence: 'maintainer_experiment',
    } }),
    observeResources: async () => ({ status: 'supported' as const, value: {
      providerId: 'openai', accountBindingId: 'account:one', quotaPoolId: 'openai-codex-work',
      state: 'fresh' as const, ordinaryUsageAllowed: true,
      planLabel: 'plus', windows: [{ windowId: 'primary', usedPercent: 10, resetsAt: null, ...window }],
      source: 'native_control_protocol' as const, confidence: 'reported' as const,
      interactionImpact: 'out_of_band' as const,
      observedAt: '2026-09-20T00:00:00.000Z', expiresAt: '2026-09-20T00:05:00.000Z',
    } }),
  } as unknown as NativeAdapter);
  const observed = await observeSubscriptionResources(adapterReporting({ durationMinutes: 300 }));
  assert.equal(observed.status === 'supported' && observed.value.windows[0]?.durationMinutes, 300);
  await assert.rejects(() => observeSubscriptionResources(adapterReporting({ durationMinutes: -5 })), /durationMinutes/);
  await assert.rejects(() => observeSubscriptionResources(adapterReporting({
    anchor: { usedPercent: 0, observedAt: '2026-09-19T00:00:00.000Z' },
  })), /windows\[0\]\.anchor is not recognized/);
});
