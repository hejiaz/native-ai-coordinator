import assert from 'node:assert/strict';
import test from 'node:test';

import { offeredModelId } from '@native-ai/native-bridge/protocol-contract';
import { modelIdKey, modelNoteFor, NOTE_FACTS, readRefreshReply } from '@native-ai/shared';

import { SEED_MODEL_NOTES } from '../src/index.ts';

test('every seed fact keeps the rules a refresh reply is read by, and the seed keeps no page', () => {
  assert.doesNotMatch(JSON.stringify(SEED_MODEL_NOTES), /https?:/, 'no source is kept in the notes');
  const facts = (note: Partial<Record<(typeof NOTE_FACTS)[number], string>>) =>
    NOTE_FACTS.flatMap((key) => note[key] ? [`- ${key}: ${note[key]}`] : []);
  const markdown = [
    '## Modes', ...SEED_MODEL_NOTES.modes.flatMap((mode) => [`### mode ${mode.modeKind}`, ...facts(mode)]),
    ...[...new Set([...SEED_MODEL_NOTES.vendors, ...SEED_MODEL_NOTES.models].map(({ providerId }) => providerId))]
      .flatMap((providerId) => [`## vendor ${providerId}`,
        ...facts(SEED_MODEL_NOTES.vendors.find((vendor) => vendor.providerId === providerId) ?? {}),
        ...SEED_MODEL_NOTES.models.filter((model) => model.providerId === providerId && NOTE_FACTS.some((key) => model[key]))
          .flatMap((model) => [`### model ${model.modelId}`, ...facts(model)])]),
  ].join('\n');
  // The seed cites no page, so only the citation rule is set aside.
  assert.deepEqual(readRefreshReply(markdown).refused.filter((reason) => !reason.startsWith('vendor ') &&
    !reason.endsWith('cite no page')), []);
});

test('the seed names each model by the id its menu label gives, with its other names, CLI ones included, as aliases',
  () => {
    const sol = modelNoteFor(SEED_MODEL_NOTES, 'openai', 'gpt-5-6-sol');
    assert.deepEqual(sol?.aliases, ['gpt-5.6'], 'a respelling of its id is no other name');
    assert.equal(sol?.cliModelId, 'gpt-5.6');
    assert.equal(modelNoteFor(SEED_MODEL_NOTES, 'anthropic', 'opus-5-5')?.cliModelId, 'claude-opus-5-5');
    // `claude --help` (2.1.323) names 'fable' as the alias Claude Code accepts for the latest Fable.
    assert.equal(SEED_MODEL_NOTES.models.find(({ modelId }) => modelId.startsWith('fable'))?.cliModelId, 'fable');
    for (const { modelId } of SEED_MODEL_NOTES.models) assert.equal(modelId, offeredModelId(modelId), `${modelId} is a detection id`);
    assert.deepEqual(SEED_MODEL_NOTES.plans, {}, 'no plan is assumed');
  });

test('a seed note for a model Codex reported on 2026-11-17 answers to the id Codex gives it', () => {
  // The models `codex` listed for the cold-start account, 2026-11-17 (account_bindings observation); those the seed has
  // no note for yet are the refresh's to add.
  const reported = ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6.1-terra', 'gpt-6-sol',
    'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'];
  assert.deepEqual(reported.filter((modelId) => modelNoteFor(SEED_MODEL_NOTES, 'openai', modelId)),
    ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']);
});

// The extension reads menu names into ids in a browser, where it cannot load the notes' code; both are one form.
test('the notes and the extension put every model name in the same id form', () => {
  const names = ['GPT-6.1 Sol', 'GPT-5.6 Sol', 'Opus 5.5', '3.5 Flash-Lite', '4 Hydrogen', 'K3.1 Pro', 'gpt-6.1-sol',
    'claude-opus-5-5', ' Kimi K3 (Thinking) '];
  assert.deepEqual(names.map(modelIdKey), names.map(offeredModelId));
});
