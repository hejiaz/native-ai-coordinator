import assert from 'node:assert/strict';
import test from 'node:test';
import type { CoordinatorDatabase } from '@native-ai/coordinator';
import { bindingIdOf, type AccountBindingRecord } from '@native-ai/shared';

import { connectionSummaries } from '../main/coordinator/connections.ts';
import { targetIdentity } from '../main/coordinator/seat-identity.ts';

test('a target identity carries its mode’s account group independently of its native binding', () => {
  const identities = ['chat', 'deep_research', 'work', 'coding_agent'].map((nativeModeId) => targetIdentity({
    targetId: `surface:${nativeModeId}#default`, key: {
      providerId: 'openai', accountBindingId: nativeModeId === 'coding_agent' ? 'account:client' : 'account:browser',
      nativeModeId, modelId: 'native-default', effortId: 'default',
    },
  }));
  assert.deepEqual(identities.map((identity) => Reflect.get(identity, 'accountGroup')), [
    { id: 'openai-chat', label: 'ChatGPT Chat' }, { id: 'openai-chat', label: 'ChatGPT Chat' },
    { id: 'openai-codex-work', label: 'Codex + Work' }, { id: 'openai-codex-work', label: 'Codex + Work' },
  ]);
});

test('saved connections still project their product groups when no current catalog models can be read', async () => {
  const identity = { providerId: 'openai', method: 'browser' as const, browserProfileId: 'test-profile',
    accountId: 'Synthetic Owner' };
  const binding: AccountBindingRecord = { ...identity, bindingId: bindingIdOf(identity),
    createdAt: '2026-10-29T00:00:00.000Z' };
  const database = {
    listAccountBindings: async () => [binding], readAccountObservation: async () => null,
  } as unknown as CoordinatorDatabase;
  const [connection] = await connectionSummaries(database, []);
  assert.equal(connection!.status, 'not_connected');
  assert.deepEqual(Reflect.get(connection!, 'modes'), [
    { nativeModeId: 'chat', accountGroup: { id: 'openai-chat', label: 'ChatGPT Chat' } },
    { nativeModeId: 'work', accountGroup: { id: 'openai-codex-work', label: 'Codex + Work' } },
    { nativeModeId: 'deep_research', accountGroup: { id: 'openai-chat', label: 'ChatGPT Chat' } },
  ]);
});
