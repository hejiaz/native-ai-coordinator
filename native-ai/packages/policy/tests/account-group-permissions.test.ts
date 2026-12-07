import assert from 'node:assert/strict';
import test from 'node:test';
import type { SurfaceKey } from '@native-ai/shared';

import { createDefaultPolicy, policyPermits, updatePolicyToggle, validatePolicy,
  type PolicyTogglePath, type UserPolicy } from '../src/policy.ts';

const browser = { providerId: 'openai', accountBindingId: 'account:browser' };
const chat: SurfaceKey = { ...browser, nativeModeId: 'chat', modelId: 'chat-model', effortId: 'default' };
const research: SurfaceKey = { ...browser, nativeModeId: 'deep_research', modelId: 'research-model', effortId: 'default' };
const work: SurfaceKey = { ...browser, nativeModeId: 'work', modelId: 'work-model', effortId: 'default' };
const codex: SurfaceKey = { providerId: 'openai', accountBindingId: 'account:client', nativeModeId: 'coding_agent',
  modelId: 'coding-model', effortId: 'high' };
const kindOf = (id: string) => id === browser.accountBindingId ? 'browser' as const : 'official_client' as const;

/** Remembered choices beneath a disabled browser account; its separate Codex connection remains enabled. */
function rememberedPolicy(): UserPolicy {
  const enabled = [chat, research, work, codex].reduce((policy, key) =>
    updatePolicyToggle(policy, key, true, kindOf), createDefaultPolicy());
  return updatePolicyToggle(enabled, browser, false, kindOf);
}

for (const [label, path] of [
  ['mode', { ...browser, nativeModeId: work.nativeModeId }],
  ['model', { ...browser, nativeModeId: work.nativeModeId, modelId: work.modelId }],
  ['effort', work],
] satisfies Array<[string, PolicyTogglePath]>) {
  test(`enabling a Work ${label} does not revive Chat permissions under their disabled shared binding`, () => {
    const before = rememberedPolicy();
    const snapshot = JSON.stringify(before);
    assert.equal(policyPermits(before, chat).permitted, false);
    assert.equal(policyPermits(before, research).permitted, false);
    assert.equal(policyPermits(before, work).permitted, false);
    assert.equal(policyPermits(before, codex).permitted, true);

    const after = updatePolicyToggle(before, path, true, kindOf);
    assert.equal(policyPermits(after, work).permitted, true, 'the selected product becomes usable');
    assert.equal(policyPermits(after, chat).permitted, false, 'the other product stays denied');
    assert.equal(policyPermits(after, research).permitted, false, 'its research choice also stays denied');
    assert.equal(policyPermits(after, codex).permitted, true, 'the separate exact client binding is unchanged');
    assert.deepEqual(after.providers.openai!.accounts[browser.accountBindingId]!.modes.chat!.models,
      before.providers.openai!.accounts[browser.accountBindingId]!.modes.chat!.models,
      'remembered model and effort choices are retained for a later explicit Chat enable');
    assert.equal(JSON.stringify(before), snapshot, 'the saved policy is not mutated by editing a draft');
    assert.doesNotThrow(() => validatePolicy(after));
  });
}

test('explicitly reopening an account restores the child choices that account was told to remember', () => {
  const before = rememberedPolicy();
  const after = updatePolicyToggle(before, browser, true, kindOf);
  for (const target of [chat, research, work, codex]) assert.equal(policyPermits(after, target).permitted, true);
  assert.deepEqual(after.providers.openai!.accounts[browser.accountBindingId]!.modes,
    before.providers.openai!.accounts[browser.accountBindingId]!.modes);
});

test('editing Work under an already enabled account preserves the independently permitted Chat choices', () => {
  const before = updatePolicyToggle(rememberedPolicy(), browser, true, kindOf);
  const disabled = updatePolicyToggle(before, { ...browser, nativeModeId: work.nativeModeId }, false, kindOf);
  assert.equal(policyPermits(disabled, work).permitted, false);
  for (const target of [chat, research, codex]) assert.equal(policyPermits(disabled, target).permitted, true);
  const restored = updatePolicyToggle(disabled, { ...browser, nativeModeId: work.nativeModeId }, true, kindOf);
  for (const target of [chat, research, work, codex]) assert.equal(policyPermits(restored, target).permitted, true);
});
