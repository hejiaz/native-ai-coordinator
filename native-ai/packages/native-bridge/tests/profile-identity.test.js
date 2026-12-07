import assert from 'node:assert/strict';
import test from 'node:test';

import { getOrCreateBrowserProfileId } from '../extension/profile-identity.js';

test('browser profile identity is generated once and remains scoped to extension local storage', async () => {
  const values = {};
  const storage = {
    async get(key) { return { [key]: values[key] }; },
    async set(next) { Object.assign(values, next); },
  };

  const first = await getOrCreateBrowserProfileId(storage, () => '11111111-2222-4333-8444-555555555555');
  const second = await getOrCreateBrowserProfileId(storage, () => 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');

  assert.equal(first, 'browser-profile:11111111-2222-4333-8444-555555555555');
  assert.equal(second, first);
});

test('invalid stored browser profile identity is replaced instead of trusted', async () => {
  const values = { nativeAiBrowserProfileId: '../other-profile' };
  const storage = {
    async get(key) { return { [key]: values[key] }; },
    async set(next) { Object.assign(values, next); },
  };

  assert.equal(
    await getOrCreateBrowserProfileId(storage, () => '11111111-2222-4333-8444-555555555555'),
    'browser-profile:11111111-2222-4333-8444-555555555555',
  );
});
