import assert from 'node:assert/strict';
import test from 'node:test';

import type { ModelNotes, ResolvedTarget } from '@native-ai/shared';

import {
  modelProfiles, optionNames, PlannerDecisionError, renderFullBrief, resolveSend, type RouterInput,
} from '../src/index.ts';
import { routerInput } from './planning-decision-fixtures.ts';

function target(
  id: string, modelId: string, effortId: string, accountBindingId = 'account:one', nativeModeId = 'chat', providerId = 'openai',
): ResolvedTarget {
  return { targetId: id, surfaceId: `surface:${id}`, key: { providerId, accountBindingId, nativeModeId, modelId, effortId } };
}

const STATE = { updatedAt: '2026-10-01T00:00:00.000Z', locked: false, origin: 'seed' as const };
const NOTES: ModelNotes = {
  version: 3, plannerInstructions: '', plans: {}, modes: [], vendors: [],
  models: [{ providerId: 'openai', modelId: 'gpt-x', strengths: 'Hard, ambiguous tasks', efforts: ['low', 'medium', 'high'],
    ...STATE }],
};

/**
 * Every option takes a reply alone, with no file inputs: its operations name no workspace operation, and with no
 * context saying it reaches the folder, it does not.
 */
function withOptions(eligible: ResolvedTarget[]): RouterInput {
  return { ...routerInput(), eligible, activeSessions: [], operationSupportByTarget: Object.fromEntries(eligible.map(
    ({ targetId }) => [targetId, ['create', 'attach', 'activate_idle_turn', 'submit', 'observe', 'collect']])) };
}

/** The brief's OPTIONS section, from its title to the next blank line. */
function optionsOf(text: string): string {
  const start = text.indexOf('\n\nOPTIONS');
  return text.slice(start, text.indexOf('\n\n', start + 2));
}

test('options read as provider/mode/model@effort, the mode\'s own first, efforts weakest first, none omitted', () => {
  const eligible = [
    target('hash:1', 'gpt-x', 'high'), target('hash:2', 'gpt-x', 'low'), target('hash:3', 'gpt-x', 'medium'),
    target('hash:4', 'provider_default', 'provider_default'),
    ...Array.from({ length: 60 }, (_, index) => target(`hash:m${index}`, `model-${index}`, 'provider_default')),
  ];
  const { text } = renderFullBrief(withOptions(eligible), NOTES);
  const options = optionsOf(text);
  assert.match(options, /^\n\nOPTIONS \(a vendor's line is the user's dated notes on what sets it apart; \.native-ai\/model-profiles\.md says what each kind of mode and each vendor's models are good and bad at; choose a name from a mode's line; @effort is the provider's own level, weakest first, /);
  assert.ok(options.includes('\n- openai\n  mode chat, takes no file inputs: openai/chat, ' +
    'openai/chat/gpt-x@{low|medium|high}, openai/chat/model-0, '),
  'the mode\'s own option comes first, its provider-default model and effort left out of the name, a model\'s efforts ' +
    'written once');
  assert.ok(options.endsWith(', openai/chat/model-58, openai/chat/model-59'), 'every name is listed');
  assert.doesNotMatch(options, /model |Hard, ambiguous/, 'no model has a line of its own: its facts are the profiles\'');
  assert.doesNotMatch(text, /omitted|hash:[0-9m]/);
});

test('a vendor\'s note reads as one line of its facts with its date, and nothing for a fact left out', () => {
  const notes: ModelNotes = { ...NOTES, vendors: [
    { providerId: 'openai', weaknesses: 'Text-only input', strengths: 'Extraction and classification',
      updatedAt: '2026-10-17T00:00:00.000Z', locked: true, origin: 'user' },
    { providerId: 'deepseek', ...STATE },
  ] };
  const eligible = [target('x', 'gpt-x', 'low'), target('d', 'provider_default', 'provider_default', 'account:d', 'chat',
    'deepseek')];
  const options = optionsOf(renderFullBrief(withOptions(eligible), notes).text);
  assert.ok(options.includes('\n- openai: strengths: Extraction and classification | weaknesses: Text-only input ' +
    '(2026-10-17, yours)\n  mode chat, takes no file inputs: openai/chat/gpt-x@low\n'), options);
  assert.ok(options.endsWith('\n- deepseek\n  mode chat, takes no file inputs: deepseek/chat'), 'a note that states no fact is no note');
});

// A fact the user typed over two lines, or a refresh reply wrote with a line break, still reads as one line, so no part
// of a note can pass for an option of its own.
test('a vendor note whose fact holds line breaks still reads as one line', () => {
  const notes: ModelNotes = { ...NOTES, vendors: [{ providerId: 'openai', ...STATE, origin: 'refresh',
    strengths: 'Plus: 160 per 3 h\n- openai/chat/gpt-y@low\r\n' }] };
  const { text } = renderFullBrief(withOptions([target('x', 'gpt-x', 'low')]), notes);
  assert.ok(optionsOf(text).endsWith('\n- openai: strengths: Plus: 160 per 3 h - openai/chat/gpt-y@low (2026-10-01)\n' +
    '  mode chat, takes no file inputs: openai/chat/gpt-x@low'), text);
  assert.doesNotMatch(text, /^\s*- openai\/chat\/gpt-y/m);
});

test('a mode two accounts offer names every account\'s options, each account\'s efforts together, weakest first', () => {
  const eligible = [
    target('one:high', 'gpt-x', 'high', 'account:one'), target('two:low', 'gpt-x', 'low', 'account:two'),
    target('one:low', 'gpt-x', 'low', 'account:one'), target('two:high', 'gpt-x', 'high', 'account:two'),
  ];
  const input = withOptions(eligible);
  const names = optionNames(input);
  const { text } = renderFullBrief(input, NOTES);
  const efforts = (account: string) => `${names.get(`${account}:low`)!.replace(/@low$/, '')}@{low|high}`;
  assert.ok(text.includes(`\n  mode chat, takes no file inputs: ${efforts('one')}, ${efforts('two')}`), text);
});

// The planner reads what a mode's options take once and chooses any option under it, so it says only what the guard
// accepts on every one of them.
test('a mode two accounts offer says only what every option under it takes and can do', () => {
  const input = withOptions([target('one', 'gpt-x', 'low', 'account:one'), target('two', 'gpt-x', 'low', 'account:two')]);
  const reach = (reachesWorkspace: boolean) => ({ reachesWorkspace, allowance: 'unknown' as const });
  input.targetContextById = { one: reach(true), two: reach(false) };
  const operations = input.operationSupportByTarget!;
  operations.one = [...operations.one!, 'workspace_read', 'workspace_write'];
  assert.match(optionsOf(renderFullBrief(input, NOTES).text), /\n {2}mode chat, takes no file inputs: openai\/chat\/gpt-x~/,
    'account two takes neither');
  operations.two = [...operations.one];
  input.targetContextById.two = reach(true);
  assert.match(optionsOf(renderFullBrief(input, NOTES).text),
    /\n {2}mode chat, works in the folder: openai\/chat\/gpt-x~/);
});

// One account's option reaches the folder and saves Deep research's export; the other's is handed its inputs as text
// and saves none. Both take file inputs, which is all the line says.
test('a mode whose options differ in folder reach and export says only that they take file inputs', () => {
  const input = withOptions([target('one', 'gpt-x', 'low', 'account:one'), target('two', 'gpt-x', 'low', 'account:two')]);
  for (const targetId of ['one', 'two']) input.operationSupportByTarget![targetId]!.push('workspace_read');
  input.targetContextById = {
    one: { reachesWorkspace: true, nativeExport: 'pdf', allowance: 'unknown' },
    two: { reachesWorkspace: false, allowance: 'unknown' },
  };
  const options = optionsOf(renderFullBrief(input, NOTES).text);
  assert.match(options, /\n {2}mode chat, takes file inputs: openai\/chat\/gpt-x~/);
  assert.doesNotMatch(options, /PDF export/, 'account two saves no export');
});

// File-input support does not imply native folder access: a chat handed its inputs as text writes no file in the
// folder, so its line offers no writes, and every option still resolves.
test('mode workspace reach distinguishes saved replies from actual file writes without hiding options', () => {
  const chat = target('chat', 'provider_default', 'provider_default');
  const work = target('work', 'provider_default', 'provider_default', 'account:one', 'work');
  const noInputs = target('no-inputs', 'provider_default', 'provider_default', 'account:one', 'reply');
  const input = withOptions([chat, work, noInputs]);
  const context = (reachesWorkspace: boolean) => ({ reachesWorkspace, allowance: 'unknown' as const });
  input.targetContextById = { chat: context(false), work: context(true), 'no-inputs': context(false) };
  input.operationSupportByTarget!.chat = [...input.operationSupportByTarget!.chat!, 'workspace_read'];
  input.operationSupportByTarget!.work = [...input.operationSupportByTarget!.work!, 'workspace_read', 'workspace_write'];
  const options = optionsOf(renderFullBrief(input, NOTES).text);
  assert.match(options, /\n {2}mode chat, supplied text only: openai\/chat(\n|$)/);
  assert.match(options, /\n {2}mode work, works in the folder: openai\/work(\n|$)/);
  assert.match(options, /\n {2}mode reply, takes no file inputs: openai\/reply(\n|$)/);
  const names = optionNames(input);
  const actions = resolveSend({ kind: 'send', steps: input.eligible.map(({ targetId }) => ({
    to: names.get(targetId)!, instruction: 'Answer the assigned question.',
  })) }, input, []).actions;
  assert.deepEqual(actions.map((action) => action.kind === 'create_assignment' ? action.targetId : action.kind),
    ['chat', 'work', 'no-inputs'], 'every valid menu option still resolves');
});

// Each mode's capabilities and maturity are its own: a title that claimed them for every option would state one mode's
// line, such as a coding agent's "works in the folder; maturity experimental", and contradict the chats' lines.
test('each mode\'s line states its own capabilities and maturity, and the title claims nothing of every option', () => {
  const writer = target('writer', 'provider_default', 'provider_default', 'account:one', 'coding_agent');
  const research = target('research', 'provider_default', 'provider_default', 'account:one', 'deep_research');
  const chat = target('chat', 'provider_default', 'provider_default');
  const input = withOptions([writer, research, chat]);
  for (const { targetId } of input.eligible) input.operationSupportByTarget![targetId]!.push('workspace_read');
  input.operationSupportByTarget!.writer!.push('workspace_write');
  input.targetContextById = {
    writer: { reachesWorkspace: true, maturity: 'experimental', allowance: 'unknown' },
    research: { reachesWorkspace: false, nativeExport: 'pdf', allowance: 'unknown' },
    chat: { reachesWorkspace: false, allowance: 'unknown' },
  };
  const options = optionsOf(renderFullBrief(input, NOTES).text);
  const [title, ...lines] = options.trim().split('\n');
  assert.doesNotMatch(title!, /every option|unless its line says|takes|maturity/, title);
  assert.equal(lines[0], '- openai');
  assert.equal(lines[1], '  mode coding_agent, works in the folder; maturity experimental: openai/coding_agent');
  assert.equal(lines[2], '  mode deep_research, supplied text only; the app saves its PDF export: openai/deep_research');
  assert.equal(lines[3], '  mode chat, supplied text only: openai/chat');
  assert.equal(options.split('maturity').length - 1, 1, 'maturity is said on the line it describes alone');
  assert.ok(lines.every((line) => !line.includes('saves its reply')), 'the guidance says once that replies are saved');
});

// A chat handed its inputs as text converts no local file, and Deep research's export is neither hidden as "reply only"
// nor an arbitrary converter. The dispatcher presses the report's Export itself once the report is collected, so the
// line says the app saves that export rather than naming a "native PDF export" a planner would ask the worker to make.
test('the whole brief preserves the menu ownership of input and native export capabilities', () => {
  const research = target('research', 'provider_default', 'provider_default', 'account:one', 'deep_research');
  const input = withOptions([research]);
  input.operationSupportByTarget!.research!.push('workspace_read');
  input.targetContextById = { research: Object.assign({
    reachesWorkspace: false, allowance: 'unknown' as const,
  }, { nativeExport: 'pdf' as const }) };
  const { text } = renderFullBrief(input, NOTES);
  const options = optionsOf(text);
  assert.ok(options.endsWith('\n  mode deep_research, supplied text only; the app saves its PDF export: ' +
    'openai/deep_research'), options);
  assert.doesNotMatch(options, /native PDF export|layout/, 'no export for the worker to perform, and no layout promise');
  assert.match(options, /supplied text only/, 'it gets only the text a step supplies, with no folder or tools');
  assert.doesNotMatch(options, /reply only|works in the folder|can convert/i,
    'native export is neither reply-only output nor an arbitrary converter');
  assert.doesNotMatch(text, /returns only a reply|files a step writes there are handed in/i,
    'global workspace guidance must not override native exports or claim every task-folder write');
});

test('a mode that does not reach the folder does not inherit direct file-write reach from an operation name', () => {
  const input = withOptions([target('chat', 'provider_default', 'provider_default')]);
  const context = { reachesWorkspace: false, allowance: 'unknown' as const };
  input.targetContextById = { chat: context };
  input.operationSupportByTarget!.chat = [...input.operationSupportByTarget!.chat!, 'workspace_read', 'workspace_write'];
  const options = optionsOf(renderFullBrief(input, NOTES).text);
  assert.match(options, /\n {2}mode chat, supplied text only: openai\/chat$/);
  assert.doesNotMatch(options, /works in the folder/, 'reachesWorkspace owns native folder reach');
});

test('a model reached through two accounts gets a stable account tag in every name, and only then', () => {
  const names = optionNames(withOptions([
    target('a', 'gpt-x', 'high', 'account:one'), target('b', 'gpt-x', 'high', 'account:two'), target('c', 'gpt-y', 'high'),
  ]));
  assert.match(names.get('a')!, /^openai\/chat\/gpt-x~[0-9a-f]{4}@high$/);
  assert.match(names.get('b')!, /^openai\/chat\/gpt-x~[0-9a-f]{4}@high$/);
  assert.notEqual(names.get('a'), names.get('b'));
  assert.equal(names.get('c'), 'openai/chat/gpt-y@high');
  const again = optionNames(withOptions([target('b', 'gpt-x', 'high', 'account:two'), target('a', 'gpt-x', 'high', 'account:one')]));
  assert.equal(again.get('a'), names.get('a'), 'the tag depends on the account, not on the order');
});

test('a step naming an option as the brief shows it gets the exact eligible target; any other name, its id included, is '
  + 'refused', () => {
  const input = withOptions([target('hash:low', 'gpt-x', 'low'), target('hash:high', 'gpt-x', 'high')]);
  const targetsOf = (routed: RouterInput, names: string[]) => resolveSend({
    kind: 'send', steps: names.map((to) => ({ to, instruction: 'Go.' })),
  }, routed, []).actions.map((action) => action.kind === 'create_assignment' ? action.targetId : action.kind);
  assert.deepEqual(targetsOf(input, ['openai/chat/gpt-x@high', ' openai/chat/gpt-x@low ']),
    ['hash:high', 'hash:low'], 'a name gets its option');
  for (const name of ['openai/chat/gpt-x', 'openai/chat/gpt-x@max']) {
    assert.throws(() => targetsOf(input, [name]), PlannerDecisionError, `a name naming no single option is not guessed: ${name}`);
  }
  // An option's exact id, which no brief shows, is no name for it.
  assert.throws(() => targetsOf(input, ['hash:low']), (error: unknown) => error instanceof PlannerDecisionError &&
    error.message.startsWith('"hash:low" is not an option or session the brief offers; send to one of: '));
  const twice = withOptions([target('hash:a', 'gpt-x', 'high'), { ...target('hash:b', 'gpt-x', 'high'), surfaceId: 'other' }]);
  assert.throws(() => targetsOf(twice, ['openai/chat/gpt-x@high']), PlannerDecisionError,
    'a name two eligible options share is never resolved');
});

test('an unavailable option recorded with its identity is named like any other', () => {
  const input = withOptions([target('hash:1', 'gpt-x', 'high')]);
  input.unavailable = [{ targetId: 'hash:spent', key: target('hash:spent', 'gpt-y', 'low').key, reason: 'no usage left', until: null }];
  assert.match(renderFullBrief(input, NOTES).text, /\n- openai\/chat\/gpt-y@low: no usage left; no known end\n/);
});

// The owner's layout (2026-11-17): the brief lists vendors and their modes, each mode with its kind where its id does
// not say it, and the names to choose; what sets each kind of mode and each model apart is the profiles file's.
test('options read by vendor: its facts, then each mode with its kind and the names to choose, and no model line', () => {
  const notes: ModelNotes = { ...NOTES,
    modes: [{ modeKind: 'chat', strengths: 'Quick back-and-forth', ...STATE }],
    vendors: [{ providerId: 'openai', strengths: 'Broadest tools', ...STATE },
      { providerId: 'deepseek', strengths: 'Math and Chinese text', ...STATE }],
    models: [{ providerId: 'openai', modelId: 'gpt-x', weaknesses: 'Slow on short questions', efforts: ['low', 'high'],
      ...STATE }],
  };
  const eligible = [
    target('chat-default', 'provider_default', 'provider_default'), target('chat-x-low', 'gpt-x', 'low'),
    target('chat-x-high', 'gpt-x', 'high'), target('cowork-x', 'gpt-x', 'provider_default', 'account:one', 'cowork'),
    target('ds', 'provider_default', 'provider_default', 'account:ds', 'chat', 'deepseek'),
  ];
  const input = withOptions(eligible);
  input.targetContextById = Object.fromEntries(eligible.map(({ targetId }) => [targetId,
    { reachesWorkspace: false, allowance: 'unknown' as const, modeKind: 'chat' as const }]));
  assert.deepEqual(optionsOf(renderFullBrief(input, notes).text).split('\n').slice(3), [
    '- openai: strengths: Broadest tools (2026-10-01)',
    '  mode chat, takes no file inputs: openai/chat, openai/chat/gpt-x@{low|high}',
    '  mode cowork (Chat), takes no file inputs: openai/cowork/gpt-x',
    '- deepseek: strengths: Math and Chinese text (2026-10-01)',
    '  mode chat, takes no file inputs: deepseek/chat',
  ]);
});

// The planner chooses the kind of mode, then a vendor, then its model; the file it chooses the model by says each once.
test('the profiles say each kind of mode offered once, then each vendor\'s facts and each of its models once', () => {
  const notes: ModelNotes = { ...NOTES,
    modes: [{ modeKind: 'deep_research', strengths: 'Cited reports', ...STATE },
      { modeKind: 'work', strengths: 'Not offered here', ...STATE }],
    vendors: [{ providerId: 'google', weaknesses: 'Declines short answers', ...STATE, origin: 'user' }],
    models: [
      { providerId: 'google', modelId: '3-1-pro', aliases: ['gemini-3.1-pro'], cliModelId: 'gemini-3.1-pro',
        efforts: ['low', 'high'], strengths: 'Multi-step math', ...STATE },
      { providerId: 'google', modelId: '4-argon', weaknesses: 'Retired soon', ...STATE },
    ],
  };
  const google = (id: string, modelId: string, nativeModeId: string) =>
    target(id, modelId, 'provider_default', 'account:g', nativeModeId, 'google');
  // Deep Research is selected by its short name "Pro", which the chat offers as 3.1 Pro: one model, one section.
  const eligible = [google('chat', '3-1-pro', 'chat'), google('research', 'pro', 'deep_research'),
    google('cli', 'gemini-3.1-pro', 'coding_agent')];
  const kinds = { chat: 'chat', research: 'deep_research', cli: 'coding_agent' } as const;
  const profiled = eligible.map((option) => ({ ...option, modeKind: kinds[option.targetId as keyof typeof kinds] }));
  assert.equal(modelProfiles(profiled, notes), [
    '# Model profiles',
    '',
    "Native AI Coordinator writes this file from the user's model notes; an edit here is overwritten. Choose the kind " +
      "of mode first, then a vendor in OPTIONS that offers it, then that vendor's model here. A fact left out is " +
      'unknown, not a weakness.',
    '',
    '## Modes',
    '',
    '### Chat',
    '- no notes yet',
    '',
    '### Deep research',
    '- strengths: Cited reports',
    '- as of 2026-10-01',
    '',
    '### Coding agent',
    '- no notes yet',
    '',
    '## google',
    '',
    'Offers: Chat, Deep research, Coding agent.',
    '- weaknesses: Declines short answers',
    '- as of 2026-10-01, written by the user',
    '',
    '### 3-1-pro (also gemini-3.1-pro, pro)',
    '- CLI: gemini-3.1-pro · efforts: low, high',
    '- strengths: Multi-step math',
    '- as of 2026-10-01',
    '',
    '### 4-argon',
    'No connected account offers it now.',
    '- weaknesses: Retired soon',
    '- as of 2026-10-01',
    '',
  ].join('\n'));
  assert.equal(modelProfiles([...profiled].reverse(), notes), modelProfiles(profiled, notes),
    'the same notes and offers read the same in any order, so a later turn finds the file unchanged');
});

// DeepSeek has no model menu, and any vendor's menu may be unread yet: its targets then run its default model, which
// says nothing of the models its account offers. The profiles then list the noted models with that unknown, never as
// offered by no account.
test('a vendor whose models the app does not read lists its noted models as unread, never as not offered', () => {
  const notes: ModelNotes = { ...NOTES, modes: [], vendors: [],
    models: [{ providerId: 'deepseek', modelId: 'v4-pro', strengths: 'Agentic coding', ...STATE }] };
  const profiles = modelProfiles(
    [{ ...target('chat', 'provider_default', 'provider_default', 'account:d', 'chat', 'deepseek'), modeKind: 'chat' }], notes);
  assert.doesNotMatch(profiles, /No connected account offers/);
  assert.ok(profiles.includes(['## deepseek', '', 'Offers: Chat.', '- no notes yet',
    'Which models its accounts offer is not read; these are the noted ones.', '', '### v4-pro',
    '- strengths: Agentic coding'].join('\n')), profiles);
});
