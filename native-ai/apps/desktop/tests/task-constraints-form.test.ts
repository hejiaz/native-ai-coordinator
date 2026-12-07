import assert from 'node:assert/strict';
import test from 'node:test';

import {
  emptyTaskConstraintDraft, offeredPins, taskConstraintsFromDraft, withPin,
} from '../renderer/task-constraints-model.ts';

test('task constraint form keeps every independent pin, operation, and artifact, and asks for no data scope', () => {
  assert.deepEqual(emptyTaskConstraintDraft(), {
    providerId: '', modeId: '', modelId: '', effortId: '', sessionId: '', requiredOps: [], requiredArtifactIds: [],
  });
  assert.deepEqual(taskConstraintsFromDraft({
    ...emptyTaskConstraintDraft(),
    providerId: 'provider:one', modeId: 'work', modelId: 'model:one', effortId: 'high',
    sessionId: 'session:exact', requiredOps: ['workspace_write', 'submit'], requiredArtifactIds: ['artifact:one'],
  }), {
    pinProviders: ['provider:one'], pinSurfaces: ['work'], pinModels: ['model:one'], pinEfforts: ['high'],
    pinSessionIds: ['session:exact'], requiredOps: ['workspace_write', 'submit'], requiredArtifactIds: ['artifact:one'],
  });
  assert.equal(taskConstraintsFromDraft(emptyTaskConstraintDraft()), undefined, 'no hidden defaults');
});

const targets = [
  { providerId: 'chatgpt', nativeModeId: 'agent', modelId: 'gpt', effortId: 'high' },
  { providerId: 'chatgpt', nativeModeId: 'chat', modelId: 'gpt', effortId: 'low' },
  { providerId: 'claude', nativeModeId: 'chat', modelId: 'opus', effortId: 'high' },
];

test('changing a broader hard pin clears the narrower pins it may no longer offer', () => {
  const pinned = { ...emptyTaskConstraintDraft(), providerId: 'chatgpt', modeId: 'agent', modelId: 'gpt', effortId: 'high' };
  assert.deepEqual(withPin(pinned, 'providerId', 'claude'),
    { ...emptyTaskConstraintDraft(), providerId: 'claude' });
  assert.deepEqual(withPin(pinned, 'modelId', 'opus'),
    { ...pinned, modelId: 'opus', effortId: '' });
  assert.deepEqual(withPin(pinned, 'effortId', 'low'), { ...pinned, effortId: 'low' });
});

test('a pin no longer offered by the targets is shown as Auto and never submitted', () => {
  // A stale mode left from another provider (or a target that disappeared) must not narrow the lists or the task.
  const stale = { ...emptyTaskConstraintDraft(), providerId: 'claude', modeId: 'agent', effortId: 'high' };
  const offered = offeredPins(targets, stale);
  assert.deepEqual(offered.options, {
    providerId: ['chatgpt', 'claude'], modeId: ['chat'], modelId: ['opus'], effortId: ['high'],
  });
  assert.deepEqual(offered.draft, { ...stale, modeId: '' });
  assert.deepEqual(taskConstraintsFromDraft(offered.draft), { pinProviders: ['claude'], pinEfforts: ['high'] });
  assert.deepEqual(offeredPins([], stale).draft, emptyTaskConstraintDraft());
});
