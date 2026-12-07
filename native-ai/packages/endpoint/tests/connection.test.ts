import assert from 'node:assert/strict';
import test from 'node:test';

import { BINDING_METHODS } from '@native-ai/shared';

import { ConnectionService, PROVIDER_MANIFEST, providerConnectionManifests } from '../src/index.ts';

test('provider-owned onboarding launches only the registered HTTPS origin', async () => {
  const opened: string[] = [];
  const service = new ConnectionService({
    providers: [{
      providerId: 'acme', method: 'browser', label: 'Acme browser', signInUrl: 'https://account.acme.example/login',
    }],
    launcher: { openExternal: async (url) => { opened.push(url); } },
  });
  assert.deepEqual(await service.beginOnboarding('acme', 'browser'), {
    status: 'launched', providerId: 'acme', method: 'browser', origin: 'https://account.acme.example',
  });
  assert.deepEqual(opened, ['https://account.acme.example/login']);
  await assert.rejects(() => service.beginOnboarding('missing', 'browser'), /not registered/);
  await assert.rejects(() => service.beginOnboarding('acme', 'official_client'), /not registered/);
});

test('provider setup methods are derived from the canonical manifest, in the binding\'s method values', () => {
  const methods = providerConnectionManifests(PROVIDER_MANIFEST);
  assert.deepEqual(methods.filter(({ providerId }) => ['openai', 'anthropic', 'google'].includes(providerId)).map(
    ({ providerId, method }) => ({ providerId, method }),
  ), [
    { providerId: 'anthropic', method: 'browser' },
    { providerId: 'anthropic', method: 'official_client' },
    { providerId: 'google', method: 'browser' },
    { providerId: 'google', method: 'official_client' },
    { providerId: 'openai', method: 'browser' },
    { providerId: 'openai', method: 'official_client' },
  ]);
  assert.ok(methods.every(({ method }) => (BINDING_METHODS as readonly string[]).includes(method)));
});

test('every provider with a supported surface family can be connected through that family', () => {
  const methods = new Set(providerConnectionManifests(PROVIDER_MANIFEST)
    .map(({ providerId, method }) => `${providerId}/${method}`));
  const required = Object.values(PROVIDER_MANIFEST).flatMap((provider) => Object.values(provider.surfaces)
    .flatMap(({ family }) => family === 'unsupported' ? [] : [`${provider.providerId}/${family}`]));
  assert.deepEqual([...new Set(required)].filter((method) => !methods.has(method)), []);
  for (const providerId of ['xai', 'moonshot', 'zhipu', 'deepseek']) assert.ok(methods.has(`${providerId}/browser`));
});

test('onboarding refuses non-HTTPS or credential-bearing provider URLs', () => {
  for (const signInUrl of ['http://account.example/login', 'https://user:secret@account.example/login']) {
    assert.throws(() => new ConnectionService({
      providers: [{ providerId: 'bad', method: 'browser', label: 'Bad', signInUrl }],
      launcher: { openExternal: async () => {} },
    }), /HTTPS|credentials/);
  }
});
