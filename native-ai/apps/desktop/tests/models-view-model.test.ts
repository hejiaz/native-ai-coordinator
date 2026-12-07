import assert from 'node:assert/strict';
import test from 'node:test';

import { ModelNotes, parse } from '@native-ai/shared';

import type { ReadResults } from '../shared/contracts.ts';
import { seatIdentity } from './canonical-fixtures.ts';
import {
  editNote, noteRowKey, notesChanges, notesView, refreshSourceLines, refreshStatus, removeNote, setNoteLocked,
  setProviderPlan,
} from '../renderer/models-view-model.ts';

type Target = ReadResults['connection_status']['targets'][number];
const at = '2026-09-20T00:00:00.000Z';
const later = '2026-09-23T12:00:00.000Z';

const PRODUCTS: Record<string, string> = {
  codex: 'Codex', chat: 'ChatGPT', claude_code: 'Claude Code', deep_research: 'Gemini Deep Research', gemini: 'Gemini',
};

function target(providerId: string, nativeModeId: string, modelId: string, effortId = 'provider_default'): Target {
  const surfaceId = `surface:${providerId}:${nativeModeId}:${modelId}`;
  return {
    identity: seatIdentity({ targetId: `${surfaceId}#${effortId}`, providerId, displayName: PRODUCTS[nativeModeId],
      accountBindingId: `${providerId}-personal`, nativeModeId, modelId, effortId }),
    surfaceId, availability: 'available', policyStatus: 'disabled', plans: false, searchesWeb: false,
    reachesWorkspace: false, supportedOperations: [],
    settingEvidence: 'product_doc', confidence: 'medium',
  } as Target;
}

const seed = { updatedAt: at, locked: false, origin: 'seed' as const };

const notes: ModelNotes = {
  version: 3,
  plannerInstructions: 'Prefer the browser chat for research.',
  plans: {},
  modes: [{ modeKind: 'chat', strengths: 'Answers at once.', ...seed }],
  vendors: [{ providerId: 'openai', strengths: 'Broadest tools.', ...seed }],
  models: [
    { providerId: 'openai', modelId: 'gpt-5-6-sol', aliases: ['gpt-5.6'], strengths: 'Long refactors.', ...seed },
    { providerId: 'openai', modelId: 'gpt-x', weaknesses: 'Retired.', ...seed },
    { providerId: 'anthropic', modelId: 'sonnet', strengths: 'Careful prose.', updatedAt: later, locked: true,
      origin: 'user' },
  ],
};

const shown = ({ title, caption, badge }: { title: string; caption?: string; badge?: string }) =>
  [title, caption, badge];

test('the notes read in the planner\'s tiers: one row per kind of mode, then a fold per vendor, connected ones first',
  () => {
    const view = notesView(notes, '2026-09-24T12:00:00.000Z', [target('openai', 'codex', 'gpt-5.6', 'high'),
      target('xai', 'chat', 'provider_default')]);
    assert.deepEqual(view.modes.map(shown), [
      ['Chat', undefined, 'Shipped notes · updated 4 d ago'], ['Work', undefined, undefined],
      ['Deep research', undefined, undefined], ['Coding agent', undefined, undefined],
    ], 'every kind has its row, the same at every vendor, noted or not');
    assert.deepEqual(view.vendors.map(({ providerId, products }) => [providerId, products]),
      [['openai', 'Codex'], ['xai', 'ChatGPT'], ['anthropic', '']]);
    const [openai] = view.vendors;
    assert.deepEqual(shown(openai!.vendor), ['All of its models and modes', undefined, 'Shipped notes · updated 4 d ago']);
    assert.deepEqual(view.vendors[1]!.models, [], 'a vendor offering only its default model lists no model');
  });

// Seen 2026-11-17: a model offered in Codex under its CLI id showed "No connected account offers this" beside its own
// note, as the label matched one spelling of one product. A model is one id in any spelling, offered or not.
test('a model is one row however many products offer it in whatever spelling, and only a noted model no account offers '
  + 'reads as not offered', () => {
  const view = notesView(notes, later, [target('openai', 'codex', 'gpt-5.6', 'high'),
    target('openai', 'chat', 'GPT-5.6 Sol'), target('openai', 'chat', 'gpt-new'),
    target('openai', 'chat', 'provider_default')]);
  const [openai] = view.vendors;
  assert.deepEqual(openai!.models.map(shown), [
    ['gpt-5-6-sol (also gpt-5.6)', 'In Codex, ChatGPT', 'Shipped notes · updated 3 d ago'],
    ['gpt-new', 'In ChatGPT', undefined],
  ]);
  assert.deepEqual(openai!.notOffered.map(shown), [['gpt-x', undefined, 'Shipped notes · updated 3 d ago']]);
  assert.deepEqual(openai!.models.map(noteRowKey), ['openai model gpt-5-6-sol', 'openai model gpt-new']);
});

// The owner, 2026-11-17: Gemini Deep Research requires "Pro", which is the 3.1 Pro the chat offers, never a model of
// its own.
test('a short name a mode requires is the one model whose name ends with it, shown once with both products', () => {
  const view = notesView({ ...notes, models: [] }, later, [target('google', 'gemini', '3-1-pro'),
    target('google', 'gemini', '3-5-flash'), target('google', 'deep_research', 'pro')]);
  const google = view.vendors.find(({ providerId }) => providerId === 'google')!;
  assert.deepEqual(google.models.map(shown), [
    ['3-1-pro (also pro)', 'In Gemini, Gemini Deep Research', undefined], ['3-5-flash', 'In Gemini', undefined],
  ]);
});

test('editing a note makes it your locked note, dated now, at any tier; lock and remove change only what they name',
  () => {
    const model = { providerId: 'openai', modelId: 'GPT-5.6' };
    const edited = editNote(notes, model, { strengths: 'Long refactors and proofs.', weaknesses: ' ' }, later);
    assert.deepEqual(edited.models[0], { providerId: 'openai', modelId: 'gpt-5-6-sol', aliases: ['gpt-5.6'],
      strengths: 'Long refactors and proofs.', origin: 'user', locked: true, updatedAt: later },
    'found by any spelling; a refresh must not overwrite what the user wrote, and a fact cleared is unknown');
    assert.deepEqual(edited.models.slice(1), notes.models.slice(1));
    assert.equal(notes.models[0]!.strengths, 'Long refactors.', 'the current document is not mutated');

    const added = editNote(editNote(notes, { modeKind: 'coding_agent' }, { weaknesses: 'Slow to start.' }, later),
      { providerId: 'xai' }, { strengths: 'Live posts.' }, later);
    assert.deepEqual(added.modes.at(-1), { modeKind: 'coding_agent', weaknesses: 'Slow to start.', updatedAt: later,
      locked: true, origin: 'user' });
    assert.deepEqual(added.vendors.at(-1), { providerId: 'xai', strengths: 'Live posts.', updatedAt: later,
      locked: true, origin: 'user' });
    assert.doesNotThrow(() => parse(ModelNotes, structuredClone(added), 'model notes'));

    const unlocked = setNoteLocked(edited, model, false);
    assert.deepEqual(unlocked.models[0], { ...edited.models[0], locked: false }, 'unlocking keeps the text and author');
    assert.deepEqual(setNoteLocked(notes, { modeKind: 'chat' }, true).modes, [{ ...notes.modes[0]!, locked: true }]);

    assert.deepEqual(removeNote(notes, { providerId: 'openai', modelId: 'gpt-5.6' }).models, notes.models.slice(1));
    assert.deepEqual(removeNote(notes, { providerId: 'openai' }).vendors, []);
    assert.deepEqual(removeNote(notes, { modeKind: 'chat' }).modes, []);
    assert.deepEqual(removeNote(notes, { modeKind: 'chat' }).models, notes.models);
  });

test('the plan you hold with a provider is set by name, and cleared to unknown', () => {
  const planned = setProviderPlan(notes, 'openai', 'Max 5x');
  assert.deepEqual(planned.plans, { openai: 'Max 5x' });
  assert.deepEqual(setProviderPlan(planned, 'openai', ' ').plans, {});
  assert.doesNotThrow(() => parse(ModelNotes, structuredClone(planned), 'model notes'));
});

test('an unsaved draft names the parts of the notes it changes', () => {
  assert.deepEqual(notesChanges(notes, undefined), []);
  assert.deepEqual(notesChanges(notes, notes), []);
  assert.deepEqual(notesChanges(notes, setProviderPlan(editNote(notes, { modeKind: 'work' }, { strengths: 'Files.' },
    later), 'openai', 'Plus')), ['your plans', 'the notes on modes']);
  assert.deepEqual(notesChanges(notes, removeNote(notes, { providerId: 'openai' })), ['the notes on vendors and models']);
  assert.deepEqual(notesChanges(undefined, notes), ['planner instructions', 'your plans', 'the notes on modes',
    'the notes on vendors and models']);
});

test('the last refresh\'s sources read as each fact\'s subject, as its row names it, and page; none before one applies',
  () => {
    const started = { taskId: 'task-1', startedAt: '2026-09-23T10:00:00.000Z' };
    const targets = [target('openai', 'chat', 'gpt-x'), target('openai', 'codex', 'gpt-x')];
    assert.deepEqual(refreshSourceLines(null, targets), []);
    assert.deepEqual(refreshSourceLines({ ...started, state: 'running' }, targets), []);
    assert.deepEqual(refreshSourceLines({ ...started, state: 'applied', appliedRevision: 2, sources: [
      { providerId: 'openai', modelId: 'gpt-x', fact: 'strengths', url: 'https://vendor.example/models' },
      { providerId: 'openai', fact: 'weaknesses', url: 'https://vendor.example/openai' },
      { providerId: 'xai', fact: 'strengths', url: 'https://vendor.example/xai' },
      { modeKind: 'deep_research', fact: 'strengths', url: 'https://vendor.example/research' },
    ] }, targets), [
      'ChatGPT, Codex gpt-x, strengths: https://vendor.example/models',
      'ChatGPT, Codex, weaknesses: https://vendor.example/openai',
      'xai, strengths: https://vendor.example/xai',
      'Deep research mode, strengths: https://vendor.example/research',
    ]);
  });

test('the refresh status says whether the latest refresh is running, applied, or changed nothing and why', () => {
  const started = { taskId: 'task-1', startedAt: '2026-09-23T10:00:00.000Z' };
  assert.equal(refreshStatus(null, 4), undefined);
  assert.equal(refreshStatus({ ...started, state: 'running' }, 4), 'Refresh running as a task. If that task is paused or waiting, stop it to start another refresh.');
  const applied = { ...started, state: 'applied' as const, appliedRevision: 4, finishedAt: '2026-09-23T10:05:00.000Z' };
  assert.equal(refreshStatus(applied, 4), 'The last refresh was applied as revision 4. Undo reverts it.');
  // Once Undo makes revision 5, the line no longer offers to undo the refresh.
  assert.equal(refreshStatus(applied, 5), 'The last refresh was applied as revision 4; the notes have changed since.');
  const detail = 'vendor google: the brief did not list this subject';
  assert.equal(refreshStatus({ ...applied, detail }, 4), 'The last refresh was applied as revision 4. Undo reverts it. '
    + `It left out what broke the refresh rules: ${detail}.`);
  assert.equal(refreshStatus({ ...started, state: 'failed', detail: 'the refresh replies hold no section' }, 4),
    'The last refresh changed nothing: the refresh replies hold no section.');
});

// The independent review of 2026-11-18: a connected vendor whose model list the app does not read (DeepSeek has no
// model menu; any vendor before its menu is first read) offers only its default, and Settings then filed every noted
// model under "offered by no connected account", stating as fact what is unknown.
test('a connected vendor whose model list the app does not read lists its noted models as unread, never as not offered',
  () => {
    const view = notesView({ ...notes, models: [
      { providerId: 'deepseek', modelId: 'v4-pro', aliases: ['Expert'], strengths: 'Long proofs.', ...seed },
    ] }, later, [target('deepseek', 'chat', 'provider_default'), target('deepseek', 'search', 'provider_default')]);
    const deepseek = view.vendors.find(({ providerId }) => providerId === 'deepseek')!;
    assert.equal(deepseek.offeredKnown, false);
    assert.deepEqual(deepseek.models.map(shown), [['v4-pro (also Expert)', undefined, 'Shipped notes · updated 3 d ago']]);
    assert.deepEqual(deepseek.notOffered, []);
    assert.equal(view.vendors.find(({ providerId }) => providerId === 'openai')!.offeredKnown, true,
      'a vendor no account connects is known to be offered by none');
  });
