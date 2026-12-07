import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isStale,
  applyRefreshReplies,
  mergeRefreshReply,
  ModelNotes,
  ModelNotesRefresh,
  modelNoteFor,
  readRefreshReply,
  vendorModels,
  refreshSources,
  RefreshSources,
  type ModelNote,
  type RefreshSubject,
} from '../src/model-notes.ts';
import { parse } from '../src/schema.ts';

const AT = '2026-09-23T00:00:00.000Z';
const LATER = '2026-09-24T00:00:00.000Z';
const STATE = { updatedAt: AT, locked: false, origin: 'seed' } as const;

function model(overrides: Partial<ModelNote> = {}): ModelNote {
  return {
    providerId: 'anthropic', modelId: 'opus-5-5', aliases: ['opus'], cliModelId: 'opus', efforts: ['low', 'high'],
    strengths: 'Keeps a long multi-file change consistent', ...STATE, ...overrides,
  };
}

function notes(overrides: Partial<ModelNotes> = {}): ModelNotes {
  return {
    version: 3, plannerInstructions: '', plans: {},
    modes: [{ modeKind: 'deep_research', strengths: 'Cited reports from many sources', ...STATE }],
    vendors: [{ providerId: 'google', weaknesses: 'Declines short, format-bound answers', ...STATE }],
    models: [model()],
    ...overrides,
  };
}

test('notes hold one profile per kind of mode, one per vendor and one per model, each its strengths and weaknesses',
  () => {
    const document = notes({ plans: { anthropic: 'Max 5x' } });
    assert.deepEqual(parse(ModelNotes, structuredClone(document), 'model notes'), document);
  });

test('notes refuse an earlier format, a mode note on a vendor, a repeated subject, a URL, and a fact past its bound', () => {
  const bad: Array<[unknown, RegExp]> = [
    [{ ...notes(), version: 2 }, /model notes\.version must be 3/],
    [{ ...notes(), entries: [] }, /model notes\.entries is not recognized/],
    [notes({ modes: [{ modeKind: 'chat', ...STATE }, { modeKind: 'chat', ...STATE }] }), /modes\[1\] repeats mode chat/],
    [notes({ modes: [{ modeKind: 'research' as never, ...STATE }] }), /modes\[0\]\.modeKind must be one of/],
    [notes({ vendors: [{ providerId: 'google', ...STATE }, { providerId: 'google', ...STATE }] }),
      /vendors\[1\] repeats vendor google/],
    [notes({ models: [model(), model({ modelId: 'Opus 5.5', aliases: undefined, cliModelId: undefined })] }),
      /models\[1\] repeats model anthropic Opus 5.5/],
    [notes({ models: [model(), model({ modelId: 'sonnet-5-5', aliases: ['opus'], cliModelId: undefined })] }),
      /models\[1\] repeats model anthropic sonnet-5-5/],
    [notes({ models: [model({ strengths: 'Per https://vendor.example it leads' })] }),
      /models\[0\]\.strengths must not hold a URL/],
    [notes({ models: [model({ weaknesses: 'x'.repeat(601) })] }), /models\[0\]\.weaknesses must be a non-empty string of at most 600/],
    [notes({ models: [model({ cliModelId: 'other' })] }), /models\[0\]\.cliModelId must name this model or one of its aliases/],
    [notes({ models: [model({ efforts: [] })] }), /models\[0\]\.efforts must not be empty/],
    [notes({ models: [{ ...model(), nativeModeId: 'coding_agent' } as ModelNote] }), /models\[0\]\.nativeModeId is not recognized/],
    [notes({ models: [{ ...model(), speed: 'Fast' } as ModelNote] }), /models\[0\]\.speed is not recognized/],
  ];
  for (const [value, message] of bad) assert.throws(() => parse(ModelNotes, value, 'model notes'), message);
});

test('a model note is found by its id or an alias in any spelling, within its vendor only', () => {
  const document = notes();
  assert.equal(modelNoteFor(document, 'anthropic', 'Opus 5.5'), document.models[0]);
  assert.equal(modelNoteFor(document, 'anthropic', 'OPUS'), document.models[0]);
  assert.equal(modelNoteFor(document, 'openai', 'opus-5-5'), undefined);
  assert.equal(modelNoteFor(document, 'anthropic', 'sonnet-5-5'), undefined);
});

test('a note is stale once it is more than 30 days old', () => {
  assert.equal(isStale({ updatedAt: '2026-10-01T00:00:00.000Z' }, '2026-10-31T00:00:00.000Z'), false);
  assert.equal(isStale({ updatedAt: '2026-10-01T00:00:00.000Z' }, '2026-11-01T00:00:00.000Z'), true);
});

const REPLY = [
  'Here is the section for Google.',
  '',
  '## vendor google',
  '- strengths: Long-context reading across a whole folder ([Gemini models](https://ai.google.dev/models), 2026-11-18)',
  '- **weaknesses:** Declines short answers in Deep Research',
  '  and asks to start a plan first. https://support.google.com/gemini/answer/1',
  '',
  '### model 3.1 Pro',
  'CLI: `gemini-3.1-pro` · efforts: low, high',
  '- strengths: Beats 3.5 Flash-Lite on multi-step math (<https://ai.google.dev/pro>)',
  '- weaknesses: Slower to first token than the Flash models (https://ai.google.dev/speed)',
  '',
  '### model 4 Hydrogen',
  '- strengths: coding, writing and reasoning',
  '',
  '### model 4 Argon',
  'Nothing new on this one.',
  '',
  '## Modes',
  '### mode deep_research',
  '- strengths: A cited report drawn from dozens of pages; best for a question that compares sources ' +
    '(https://gemini.google/overview/deep-research/)',
  '### mode research',
  '- strengths: Same as deep research',
].join('\n');

test('a Markdown reply is read by its headings: each fact its text, the pages it cites its sources, and a CLI line', () => {
  const { reply, refused } = readRefreshReply(REPLY);
  assert.deepEqual(reply.vendors, [{
    providerId: 'google', strengths: 'Long-context reading across a whole folder',
    weaknesses: 'Declines short answers in Deep Research and asks to start a plan first.',
  }]);
  assert.deepEqual(reply.models, [{
    providerId: 'google', modelId: '3.1 Pro', aliases: ['gemini-3.1-pro'], cliModelId: 'gemini-3.1-pro',
    efforts: ['low', 'high'], strengths: 'Beats 3.5 Flash-Lite on multi-step math',
    weaknesses: 'Slower to first token than the Flash models',
  }]);
  assert.deepEqual(reply.modes, [{
    modeKind: 'deep_research',
    strengths: 'A cited report drawn from dozens of pages; best for a question that compares sources',
  }]);
  assert.deepEqual(reply.sources, [
    { providerId: 'google', fact: 'strengths', url: 'https://ai.google.dev/models' },
    { providerId: 'google', fact: 'weaknesses', url: 'https://support.google.com/gemini/answer/1' },
    { providerId: 'google', modelId: '3.1 Pro', fact: 'strengths', url: 'https://ai.google.dev/pro' },
    { providerId: 'google', modelId: '3.1 Pro', fact: 'weaknesses', url: 'https://ai.google.dev/speed' },
    { modeKind: 'deep_research', fact: 'strengths', url: 'https://gemini.google/overview/deep-research/' },
  ]);
  assert.deepEqual(refused, [
    'google model 4 Hydrogen: its strengths list subject areas; say what it does better or worse than its siblings ' +
      'or a peer',
    'google model 4 Argon: it states no strengths or weaknesses',
    'mode research: names no kind of mode; the kinds are chat, work, deep_research, coding_agent',
  ]);
});

test('a reply to a brief reads only the subjects the brief listed, in any spelling of a model id, and refuses a repeat', () => {
  const listed = (subject: RefreshSubject) => 'modeKind' in subject ? false
    : subject.modelId === undefined || subject.modelId.toLowerCase().replace(/[^a-z0-9]+/g, '-') === '3-1-pro';
  const { reply, refused } = readRefreshReply(`${REPLY}\n## vendor google\n- strengths: Again https://again.example`, listed);
  assert.deepEqual(reply.models.map(({ modelId }) => modelId), ['3.1 Pro']);
  assert.deepEqual(refused.slice(0, 2), [
    'google model 4 Hydrogen: the brief did not list this subject',
    'google model 4 Argon: the brief did not list this subject',
  ]);
  assert.match(refused.at(-1)!, /^vendor google: it repeats a subject this reply already gave$/);
});

test('a fact past 600 characters refuses its section alone, and a section outside any vendor or Modes is passed over', () => {
  const { reply, refused } = readRefreshReply([
    '### model stray', '- strengths: Under no vendor',
    '## vendor xai', `- strengths: ${'x'.repeat(601)}`,
    '## vendor zhipu', '- weaknesses: Text-only input, unlike GLM-5V https://docs.z.ai/',
  ].join('\n'));
  assert.deepEqual(reply.vendors, [{ providerId: 'zhipu', weaknesses: 'Text-only input, unlike GLM-5V' }]);
  assert.deepEqual(refused, ['vendor xai: its strengths run past 600 characters']);
});

test('a refresh replaces an unlocked note\'s facts whole, keeps no URL, adds new subjects and leaves locked ones', () => {
  const current = notes({
    vendors: [
      { providerId: 'google', strengths: 'Old', weaknesses: 'Old weakness', ...STATE },
      { providerId: 'xai', strengths: 'Mine', ...STATE, locked: true, origin: 'user' },
    ],
  });
  const { reply } = readRefreshReply([
    '## vendor google', '- strengths: New (https://vendor.example)',
    '## vendor xai', '- strengths: Theirs https://x.ai/',
    '## vendor moonshot', '- strengths: Agent swarm for wide searches https://kimi.com/',
    '## Modes', '### mode deep_research', '- weaknesses: Ten minutes or more per report https://gemini.google/',
  ].join('\n'));
  const merged = mergeRefreshReply(current, reply, LATER);
  assert.deepEqual(merged.vendors, [
    { providerId: 'google', strengths: 'New', updatedAt: LATER, locked: false, origin: 'refresh' },
    current.vendors[1],
    { providerId: 'moonshot', strengths: 'Agent swarm for wide searches', updatedAt: LATER, locked: false, origin: 'refresh' },
  ]);
  assert.deepEqual(merged.modes, [
    { modeKind: 'deep_research', weaknesses: 'Ten minutes or more per report', updatedAt: LATER, locked: false, origin: 'refresh' },
  ]);
  assert.equal(JSON.stringify(merged).includes('https://'), false);
  parse(ModelNotes, merged, 'model notes');
});

test('a refreshed model keeps its own id, adds the reply\'s other names, and keeps its facts when only its CLI line is given',
  () => {
    const current = notes({ models: [model({ aliases: undefined, cliModelId: undefined, efforts: undefined })] });
    const { reply } = readRefreshReply('## vendor anthropic\n### model Opus 5.5\nCLI: claude-opus-5-5 · efforts: low, max');
    const merged = mergeRefreshReply(current, reply, LATER);
    assert.deepEqual(merged.models, [{
      providerId: 'anthropic', modelId: 'opus-5-5', strengths: 'Keeps a long multi-file change consistent',
      aliases: ['claude-opus-5-5'], cliModelId: 'claude-opus-5-5', efforts: ['low', 'max'],
      updatedAt: LATER, locked: false, origin: 'refresh',
    }]);
    parse(ModelNotes, merged, 'model notes');
    const locked = notes({ models: [model({ locked: true })] });
    assert.deepEqual(mergeRefreshReply(locked, readRefreshReply('## vendor anthropic\n### model opus\n- strengths: New https://claude.com/').reply,
      LATER).models, locked.models);
  });

test('a refresh cites, per subject, the pages of the last reply that states its facts, bounded to fit one read', () => {
  const first = readRefreshReply('## vendor google\n- strengths: A https://one.example').reply;
  const second = readRefreshReply('## vendor google\n- strengths: B https://two.example\n### model 3.1 Pro\n' +
    '- strengths: C https://three.example').reply;
  assert.deepEqual(refreshSources([first, second]).map(({ url }) => url), ['https://two.example', 'https://three.example']);
  const big = Array.from({ length: 800 }, (_, index) => ({ providerId: 'p', fact: 'strengths', url: `https://e.example/${index}` }));
  assert.throws(() => parse(RefreshSources, big, 'sources'), /must serialize to at most 49152 bytes/);
  parse(ModelNotesRefresh, { taskId: 't', startedAt: AT, state: 'applied', sources: first.sources }, 'refresh');
});

// Each fact the planner reads came from a page the refresh read, so a fact that cites none is no note: the reader
// refuses its section, as it refused an uncited fact before the notes were read in tiers.
test('a fact that cites no page refuses its section alone', () => {
  const { reply, refused } = readRefreshReply([
    '## vendor openai', '- strengths: Broadest tool use, unlike Google\'s chats',
    '## vendor xai', '- strengths: Live posts in its answers (https://x.ai/grok)',
    '- weaknesses: Fewer file types than ChatGPT',
  ].join('\n'));
  assert.deepEqual([reply.vendors, reply.sources], [[], []]);
  assert.deepEqual(refused, ['vendor openai: its strengths cite no page', 'vendor xai: its weaknesses cite no page']);
});

// A CLI line names the model a section is about; one that names another section's model, or lists more efforts than a
// note keeps, is that section's fault alone, never the reply's. A CLI id is as long as the client makes it.
test('a CLI line listing too many efforts, or naming a model an earlier section gave, refuses its section alone', () => {
  const cited = '- strengths: Fast edits (https://openai.com/codex)';
  const { reply, refused } = readRefreshReply([
    '## vendor openai',
    '### model gpt-5-6-luna', cited,
    '### model gpt-5-6-terra', 'CLI: gpt-5-6-luna', cited,
    '### model gpt-5-6-sol', `CLI: ${'g'.repeat(600)}`, cited,
    '### model gpt-5-6-nova', `CLI: nova · efforts: ${Array.from({ length: 21 }, (_, index) => `e${index}`).join(', ')}`,
    cited,
  ].join('\n'));
  assert.deepEqual(reply.models.map(({ modelId }) => modelId), ['gpt-5-6-luna', 'gpt-5-6-sol']);
  assert.deepEqual(refused, [
    'openai model gpt-5-6-terra: it repeats a subject this reply already gave',
    'openai model gpt-5-6-nova: it lists more than 20 efforts',
  ]);
});

// Applied to the notes, a section whose names belong to two notes would merge them into one model; it is left out
// and reported, and the rest of the reply applies.
test('a refreshed section whose names belong to two notes is left out, said why, and the rest applies', () => {
  const current = notes({ models: [
    model({ providerId: 'openai', modelId: 'gpt-5-6-sol', aliases: ['gpt-5.6'], cliModelId: undefined, efforts: undefined }),
    model({ providerId: 'openai', modelId: 'gpt-5-6-terra', aliases: undefined, cliModelId: undefined, efforts: undefined }),
  ] });
  const { reply } = readRefreshReply(['## vendor openai', '- strengths: Broadest tools https://openai.com/',
    '### model gpt-5-6-terra', 'CLI: gpt-5.6', '- strengths: Cheap https://openai.com/terra'].join('\n'));
  // A page is saved only for a section applied, so the left-out terra cites none, and an earlier reply's page for it
  // is not replaced by this one's.
  const earlier = readRefreshReply('## vendor openai\n### model gpt-5-6-terra\n- strengths: Fast https://openai.com/a')
    .reply;
  const leftOut: string[] = [];
  const { notes: merged, sources } = applyRefreshReplies(current, [reply], LATER, leftOut);
  assert.deepEqual(merged.models, current.models);
  assert.equal(merged.vendors.find(({ providerId }) => providerId === 'openai')?.strengths, 'Broadest tools');
  assert.deepEqual(leftOut, ['openai model gpt-5-6-terra: its names belong to two notes, gpt-5-6-sol and gpt-5-6-terra']);
  assert.deepEqual(sources, [{ providerId: 'openai', fact: 'strengths', url: 'https://openai.com/' }]);
  parse(ModelNotes, merged, 'model notes');
  const both = applyRefreshReplies(current, [earlier, reply], LATER, []);
  assert.deepEqual(both.sources.filter(({ modelId }) => modelId === 'gpt-5-6-terra').map(({ url }) => url),
    ['https://openai.com/a']);
});

// The owner, 2026-11-17: Gemini Deep Research requires "Pro", which is the 3.1 Pro the chat offers. While the chat's
// menu is unread, the noted 3.1 Pro is the one model "Pro" can name, so it is one model, offered, not a second row.
test('a short name a mode requires names the one noted model ending with it when no offered model does', () => {
  const pro = notes({ models: [model({ providerId: 'google', modelId: 'gemini-3-1-pro', aliases: undefined,
    cliModelId: undefined, efforts: undefined })] });
  assert.deepEqual(vendorModels(pro, 'google', ['pro']).map(({ modelId, offered }) => [modelId, offered]),
    [['gemini-3-1-pro', ['pro']]]);
  const two = notes({ models: [...pro.models, model({ providerId: 'google', modelId: 'gemini-2-5-pro', aliases: undefined,
    cliModelId: undefined, efforts: undefined })] });
  assert.deepEqual(vendorModels(two, 'google', ['pro']).map(({ modelId, offered }) => [modelId, offered]),
    [['gemini-2-5-pro', []], ['gemini-3-1-pro', []], ['pro', ['pro']]], 'a name two notes end with names itself');
});

test('a citation parenthetical is stripped from the fact text after the URL is extracted', () => {
  const { reply } = readRefreshReply([
    '## vendor openai',
    '- strengths: Native tool use and function calling across all models ([ChatGPT release notes](https://help.openai.com/en/articles/release-notes), 2026-07-09)',
    '- weaknesses: Expensive at scale ([OpenAI pricing](https://openai.com/api/pricing), 2026-11-01)',
  ].join('\n'));
  assert.equal(reply.vendors[0]!.strengths,
    'Native tool use and function calling across all models');
  assert.equal(reply.vendors[0]!.weaknesses, 'Expensive at scale');
});

// A note names a model by the provider's own id, of whatever length the provider gives it, and so its other names.
test('a note and a refresh name a model, its CLI id, its other names and its efforts at any length', () => {
  const long = (start: string) => `${start}-${'x'.repeat(600)}`;
  const document = notes({ models: [model({
    modelId: long('opus'), aliases: [long('alias')], cliModelId: long('alias'), efforts: [long('effort')],
  })] });
  assert.deepEqual(parse(ModelNotes, structuredClone(document), 'model notes'), document);
  const { reply, refused } = readRefreshReply([
    '## vendor openai', `### model ${long('gpt')}`, `CLI: ${long('gpt')} · efforts: ${long('effort')}`,
    '- strengths: Fast edits (https://openai.com/codex)',
  ].join('\n'));
  assert.deepEqual(refused, []);
  assert.deepEqual(reply.models.map(({ modelId, cliModelId, efforts }) => ({ modelId, cliModelId, efforts })),
    [{ modelId: long('gpt'), cliModelId: long('gpt'), efforts: [long('effort')] }]);
});
