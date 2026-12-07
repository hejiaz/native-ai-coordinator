import assert from 'node:assert/strict';
import test from 'node:test';

import { deriveTargets } from '@native-ai/endpoint/targets';
import { checkBridgeResult } from '@native-ai/native-bridge/bridge-results';
import { validateBinding } from '@native-ai/native-bridge/protocol';
import { offeredModelId } from '@native-ai/native-bridge/protocol-contract';
import { SEED_MODEL_NOTES } from '@native-ai/policy';
import {
  bindingIdOf, catalogTargetId, parse, ResolvedTarget, TaskConstraints, TaskPlanningPreferences,
  type AccountBindingRecord, type AccountObservationRecord, type SurfaceKey,
} from '@native-ai/shared';

import { SeatIdentity } from '../shared/contracts/read-summaries.ts';
import { validateCommandEnvelope } from '../shared/schema.ts';

// A provider names its models at whatever length it likes: the app enrolls each one it offers and dispatches to it.
const LONG_NAME = `Model ${'Long Name '.repeat(66)}End`.slice(0, 600);
const AT = '2026-11-25T00:00:00.000Z';

function browserAccount(): AccountBindingRecord {
  const identity = { method: 'browser', providerId: 'openai', browserProfileId: 'profile-1', accountId: 'a@b.c' } as const;
  return { ...identity, bindingId: bindingIdOf(identity), createdAt: AT };
}

function codexAccount(): AccountBindingRecord {
  const identity = { method: 'official_client', providerId: 'openai', accountId: 'a@b.c' } as const;
  return {
    ...identity, bindingId: bindingIdOf(identity), createdAt: AT,
    executable: { path: '/usr/local/bin/codex', sha256: 'a'.repeat(64) },
  };
}

/** The resolved target `account` enrolls for `modelId` in `nativeModeId`, at `effortId`. */
function enrolled(
  account: AccountBindingRecord, models: AccountObservationRecord['models'], nativeModeId: string, modelId: string,
  effortId = 'provider_default',
): ResolvedTarget {
  const observation: AccountObservationRecord = {
    bindingId: account.bindingId, observedAt: AT, state: 'signed_in', models,
    ...account.method === 'official_client' ? { billing: 'subscription' as const } : {},
  };
  const derived = deriveTargets(account, observation, { modelNotes: SEED_MODEL_NOTES })
    .find(({ entry }) => entry.nativeModeId === nativeModeId && entry.modelId === modelId);
  assert.ok(derived, `${account.method} enrolls the offered model`);
  assert.equal(derived.unavailable, undefined);
  const { entry } = derived;
  assert.ok(entry.effortIds.includes(effortId), `${account.method} enrolls the offered effort`);
  const key: SurfaceKey = {
    providerId: entry.providerId, accountBindingId: entry.accountBindingId, nativeModeId, modelId: entry.modelId, effortId,
  };
  return { targetId: catalogTargetId(entry.surfaceId, key.effortId), surfaceId: entry.surfaceId, key };
}

function passesTheStoreAndTheDesktop(target: ResolvedTarget): void {
  assert.deepEqual(parse(ResolvedTarget, target, 'target'), target);
  const preferences = {
    planner: target.key, maxConcurrentWorkers: 1, preferredTargetIds: [target.targetId], excludedTargetIds: [],
    maxNativeTurns: 10, allowance: { unknownBehavior: 'require_known', reservePercent: 0 },
  };
  parse(TaskPlanningPreferences, preferences, 'preferences');
  const constraints = {
    pinSurfaces: [target.surfaceId], pinModels: [target.key.modelId], pinEfforts: [target.key.effortId],
  };
  parse(TaskConstraints, constraints, 'constraints');
  validateCommandEnvelope({
    requestId: 'request:create-task:1', command: 'create_task', expectedRevision: 1,
    payload: { workspaceId: 'workspace:1', goal: 'Plan it.', agentFolder: '.', constraints, planningPreferences: preferences },
  });
  validateCommandEnvelope({
    requestId: 'request:refresh:1', command: 'refresh_subscription_resource', expectedRevision: 1,
    payload: { workspaceId: 'workspace:1', targetId: target.targetId },
  });
  parse(SeatIdentity, {
    targetId: target.targetId, displayName: 'ChatGPT', accountGroup: { id: 'chatgpt', label: 'ChatGPT' }, providerId: target.key.providerId,
    accountBindingId: target.key.accountBindingId, nativeModeId: target.key.nativeModeId, modelId: target.key.modelId,
    effortId: target.key.effortId, observedModel: LONG_NAME, observedEffort: null,
  }, 'seat');
}

test('a model a page offers under a 600-character name is enrolled, and a request naming it passes every hop', () => {
  const modelId = offeredModelId(LONG_NAME);
  assert.ok(modelId.length > 512);
  const target = enrolled(browserAccount(), { chat: [{ model: LONG_NAME }] }, 'chat', modelId);

  const binding = validateBinding({
    surfaceKey: target.key, providerOrigin: 'https://chatgpt.com', browserProfileId: 'profile-1', accountId: 'a@b.c',
  });
  assert.equal(binding.surfaceKey.modelId, modelId);
  checkBridgeResult('discover', {
    providerOrigin: 'https://chatgpt.com', accountId: 'a@b.c', observedNativeModeId: 'chat', observedModelId: modelId,
    observedEffortId: null, conversationLocator: null,
  });
  passesTheStoreAndTheDesktop(target);
});

test('a model Codex lists under a 600-character id is enrolled, and a request naming it passes every hop', () => {
  const modelId = offeredModelId(LONG_NAME);
  const target = enrolled(codexAccount(), { coding_agent: [{ model: modelId, efforts: ['high'] }] }, 'coding_agent',
    modelId);
  passesTheStoreAndTheDesktop(target);
});

test('an effort Codex lists under a 600-character id is enrolled, and a request naming it passes every hop', () => {
  const effortId = `high-${'x'.repeat(595)}`;
  const target = enrolled(codexAccount(), { coding_agent: [{ model: 'gpt-5-6-sol', efforts: [effortId] }] },
    'coding_agent', 'gpt-5-6-sol', effortId);
  passesTheStoreAndTheDesktop(target);

  // The bridge carries an effort id by the same rule, whichever surface names it.
  const binding = validateBinding({
    surfaceKey: { ...target.key, nativeModeId: 'chat' }, providerOrigin: 'https://chatgpt.com',
    browserProfileId: 'profile-1', accountId: 'a@b.c',
  });
  assert.equal(binding.surfaceKey.effortId, effortId);
  checkBridgeResult('discover', {
    providerOrigin: 'https://chatgpt.com', accountId: 'a@b.c', observedNativeModeId: 'chat', observedModelId: null,
    observedEffortId: effortId, conversationLocator: null,
  });
});
