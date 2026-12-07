import assert from 'node:assert/strict';
import test from 'node:test';

import { PROVIDER_CONTRACTS } from '@native-ai/native-bridge/provider-contracts';
import { resolveSurfaceProfile } from '@native-ai/native-bridge/surface-contract';

// This file owns a fresh module process. Change the shipped source before either consumer reads it, as a provider
// package would when it adds a mode; a second hand-maintained catalog must not be needed to make it routable.
test('one browser mode declaration supplies its endpoint metadata and extension behavior', async () => {
  const contract = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'openai')!.contract;
  const metadata = {
    capacityPoolId: 'openai-fixture', label: 'openai/Fixture', displayName: 'Fixture mode',
    dataPath: 'reply' as const,
    planner: true as const, searchesWeb: true as const,
    termsStance: { label: 'ambiguous' as const, clauseRef: 'fixture', personalUseRationale: 'fixture only' },
  };
  Object.assign(contract.modes, {
    fixture: { metadata, runLength: 'short', oneTurn: true },
  });
  Object.assign(contract.modes.chat!, { metadata: { ...metadata, displayName: 'Changed chat' } });
  const { PROVIDER_MANIFEST, manifestSurfaceDisplayName, manifestSearchesWeb } =
    await import('../src/providers/manifest.ts');
  const fixture = PROVIDER_MANIFEST.openai!.surfaces.fixture!;
  assert.equal(fixture.family, 'browser');
  assert.equal(fixture.capacityPoolId, metadata.capacityPoolId);
  assert.equal(fixture.label, metadata.label);
  assert.equal(fixture.dataPath, 'reply');
  assert.equal(fixture.planner, true);
  assert.equal(manifestSearchesWeb('openai', 'fixture'), true);
  assert.equal(manifestSurfaceDisplayName('openai', 'chat'), 'Changed chat');
  const profile = resolveSurfaceProfile(contract, {
    browserProfileId: 'browser-profile:test', nativeModeId: 'fixture', offeredModelNames: ['Fixture model'],
  });
  assert.deepEqual(Object.keys(profile.selection.model!.values!), ['Fixture model']);
  const { trustedCapabilities } = await import('../src/providers/targets.ts');
  assert.equal(trustedCapabilities(contract, 'fixture', 'reply').activate_idle_turn.support, 'unknown');
});
