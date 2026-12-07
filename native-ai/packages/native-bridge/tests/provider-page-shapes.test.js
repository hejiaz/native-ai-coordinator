import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  enabledControl, listedChats, readCanonicalSettingIfPresent, renderedReplies, replyText,
} from '../extension/page-reading.js';
import { readAccountIdentity } from '../extension/page-identity.js';
import { PROVIDER_CONTRACTS } from '../extension/provider-contracts.js';
import { resolveSurfaceProfile } from '../extension/surface-contract.js';
import { SEND_DEADLINE_MS } from '../extension/protocol-contract.js';
import { collectedText, pageAnchor, readTurn, turnOf } from '../extension/turn-observe.js';
import { attachFiles, compact, composerContent, emptyComposer } from '../extension/turn-send.js';
import { finishProviderResponse } from './content-fixture.js';
import { pageEnvironment } from './page-environment.js';

const { openai, anthropic, google, xai, moonshot, zhipu, deepseek } = Object.fromEntries(
  PROVIDER_CONTRACTS.map((entry) => [entry.providerId, entry]));

// The markup of a two-turn chat on each provider, as a signed-in page shows it: the elements and attributes the
// profiles read, with placeholder text. Each message is drawn in the unit its provider keys it by (`unit`): one unit
// per exchange on ChatGPT and Gemini, one per message elsewhere. `exchange(n)` is turn n's markup.
const turn = (user, reply, unit = (html) => html) => ({ user, reply, exchange: unit(user + reply) });
/**
 * A message of claude.ai's transcript, in its row: `role` human or assistant, numbered by its place in the chat. As
 * drawn since 2026-12-03, the row carries the index and an article inside it the role.
 */
const claudeRow = (index, role, html) => `<div data-testid="transcript-row" data-index="${index}">` +
  `<article data-transcript-row="true" data-perf-row="${role}">${role === 'human'
    ? `<div data-testid="user-message">${html}</div>`
    : `<div data-testid="assistant-message">${html}</div>`}</article></div>`;
const PAGES = {
  openai: [openai, (n) => turn(
    `<div data-user-message-bubble="true">Ask ${n}.</div>`,
    `<div data-conversation-role="assistant" data-chatgpt-selection-message-id="m${n}">` +
      `<div data-markdown-text-style><p>Answer ${n}, first part.</p><p>Second part.</p></div></div>`,
    (html) => `<section data-turn-key="request-${n}">${html}</section>`,
  )],
  anthropic: [anthropic, (n) => turn(
    claudeRow(2 * n - 2, 'human', `<p>Ask ${n}.</p>`),
    claudeRow(2 * n - 1, 'assistant', `<div class="standard-markdown"><p>Answer ${n}, first part.</p>` +
      '<p>Second part.</p></div>'),
  )],
  google: [google, (n) => turn(
    `<user-query><user-query-content><div class="query-text">Ask ${n}.</div></user-query-content></user-query>`,
    `<model-response><message-content><p>Answer ${n}, first part.</p><p>Second part.</p></message-content>` +
      '</model-response>',
    (html) => `<div class="conversation-container" id="c0ffee${n}">${html}</div>`,
  )],
  // A reply's bubble holds a screen-reader heading, its thinking line, the answer, and after it a sources chip.
  xai: [xai, (n) => turn(
    `<div data-plane-row="gateway:u${n}"><div id="response-u${n}" data-user-message-row>Ask ${n}.</div></div>`,
    `<div data-plane-row="gateway:r${n}"><div id="response-r${n}"><div data-testid="assistant-message">` +
      '<h2 class="sr-only">Grok</h2><div class="thinking-container"><button>Worked for 19s</button></div>' +
      `<div class="relative"><div class="response-content-markdown"><p>Answer ${n}, first part.</p>` +
      '<p>Second part.</p></div></div><div class="flex gap-2"><button>60 sources</button></div></div></div></div>',
  )],
  // A reply holds a thinking block and then the answer, each a .markdown-container.
  moonshot: [moonshot, (n) => turn(
    `<div class="chat-content-item chat-content-item-user" data-archer-id="u${n}"><div class="user-content">Ask ${n}.` +
      '</div></div>',
    `<div class="chat-content-item chat-content-item-assistant" data-archer-id="r${n}"><div class="segment-content">` +
      '<div class="toolcall-container thinking-container"><div class="toolcall-content"><div class="markdown-container">' +
      '<div class="markdown"><p>Thinking.</p></div></div></div></div>' +
      '<div class="toolcall-rollup"><div class="markdown-container"><div class="markdown">' +
      `<p>Answer ${n}, first part.</p><p>Second part.</p></div></div></div></div></div>`,
  )],
  // The user's own message renders in markdown-prose too, and the reply's markdown-prose wraps the assistant part,
  // which begins with its collapsed thinking chain. Each message's nearest id is its own.
  zhipu: [zhipu, (n) => turn(
    `<div class="user-message" id="message-u${n}"><div class="markdown-prose">Ask ${n}.</div></div>`,
    `<div class="message-${n}" id="message-r${n}"><div class="markdown-prose"><div class="chat-assistant">` +
      '<div class="markdown-prose"><div class="thinking-chain-container"><button><span>Thought Process</span>' +
      `</button></div><p>Answer ${n}, first part.</p><p>Second part.</p></div></div></div></div>`,
  )],
  // Each user message is collapsible text, however short. Each reply holds its thinking steps as markdown blocks, then
  // one main block of paragraphs and citations.
  deepseek: [deepseek, (n) => turn(
    `<div data-virtual-list-item-key="${2 * n - 1}"><div class="ds-message"><div class="fbb737a4">` +
      `<div class="ds-collapsible-text">Ask ${n}.</div></div></div></div>`,
    `<div data-virtual-list-item-key="${2 * n}"><div class="ds-message"><div class="_74c0879"><div class="ds-think">` +
      '<div class="ds-markdown"><p class="ds-markdown-paragraph">Thinking.</p></div></div></div>' +
      '<div class="ds-markdown ds-assistant-message-main-content">' +
      `<p class="ds-markdown-paragraph">Answer ${n}, first part.</p>` +
      '<p class="ds-markdown-paragraph">Second part.<span class="ds-markdown-cite">1</span></p></div></div></div>',
  )],
};
/** A provider's chat page drawing `turns`' exchanges, then `extra` markup. */
const chatPage = (providerId, turns, extra = '') => {
  const [{ contract }, chatTurn] = PAGES[providerId];
  return pageEnvironment(`<html><body><main>${turns.map((n) => chatTurn(n).exchange).join('')}${extra}</main>` +
    '</body></html>', `${contract.providerOrigin}/chat/c`);
};
/** The key of the unit holding turn `n`'s reply, as each provider's markup above keys it. */
const REPLY_UNITS = {
  openai: (n) => `request-${n}`, anthropic: (n) => String(2 * n - 1), google: (n) => `c0ffee${n}`,
  xai: (n) => `gateway:r${n}`, moonshot: (n) => `r${n}`, zhipu: (n) => `message-r${n}`, deepseek: (n) => String(2 * n),
};

for (const [providerId, [entry]] of Object.entries(PAGES)) {
  test(`${providerId}: a chat's user messages and replies are each counted once, and the last reply is read whole`, () => {
    const profile = entry.contract;
    const environment = chatPage(providerId, [1, 2]);
    assert.equal(environment.queryAll(profile.controls.userTurn).length, 2, 'user messages');
    const replies = renderedReplies(profile, environment);
    assert.equal(replies.length, 2, 'replies');
    assert.equal(replyText(profile, replies.at(-1)).replace(/\s+/g, '').replace(/1$/, ''), 'Answer2,firstpart.Secondpart.');
  });
}

test('deepseek: the composer shows one Send, and the Search toggle reads as the mode', () => {
  // The composer of a new chat, with Search on and the composer empty.
  const toggle = (name, on) => `<div class="ds-toggle-button${on ? ' ds-toggle-button--selected' : ''}" ` +
    `aria-pressed="${on}"><span>${name}</span></div>`;
  const capsule = '<div role="button" class="ds-button ds-button--iconLabelPrimary ds-button--icon ds-button--capsule">' +
    '<svg></svg></div>';
  const html = '<html><body><main><div><textarea></textarea>' + toggle('DeepThink', false) + toggle('Search', true) +
    capsule + capsule + '<input type="file">' +
    '<div role="button" class="ds-button ds-button--primary ds-button--filled ds-button--circle ds-button--disabled">' +
    '<svg></svg></div></div></main></body></html>';
  const profile = deepseek.contract;
  const environment = pageEnvironment(html, `${profile.providerOrigin}/`);
  const [send] = environment.queryAll(profile.controls.submit);
  assert.equal(environment.queryAll(profile.controls.submit).length, 1, 'one Send');
  assert.equal(enabledControl(send), false, 'an empty composer\'s Send is disabled by its class alone');
  send.setAttribute('class', send.getAttribute('class').replace(' ds-button--disabled', ''));
  assert.equal(enabledControl(send), true, 'the page enables Send by dropping the class');
  assert.equal(readCanonicalSettingIfPresent(profile.selection.nativeMode, environment), 'search');
});

test('deepseek: a reply with its own native Continue control reports its incomplete result without pressing it', () => {
  const profile = deepseek.contract;
  const page = chatPage('deepseek', [1]);
  const replyUnit = page.queryAll('[data-virtual-list-item-key="2"]')[0];
  const actions = page.documentElement.ownerDocument.createElement('div');
  actions.innerHTML = '<div role="button" class="ds-button--iconLabelTertiary"></div>' +
    '<div role="button" class="ds-button--outlinedNeutral"><span>Continue</span></div>';
  replyUnit.append(actions);
  const turn = turnOf({ attemptId: 'cutoff', nativeAttemptAnchor: 'turn-anchor:none',
    textStart: 'Ask 1.', startedAtMs: 1000 }, page);
  const read = readTurn(profile, page, turn, false);
  assert.equal(read.state, 'completed');
  assert.equal(read.incomplete, true);
  assert.equal(read.detail, undefined, 'the marker is a flag of its own, never a detail');
  assert.match(collectedText(profile, read.response), /Answer 1/);
  const control = actions.lastElementChild;
  control.checkVisibility = () => false;
  assert.equal(readTurn(profile, page, turn, false).incomplete, undefined, 'hidden controls do not qualify a reply');
  control.checkVisibility = () => true;
  const other = page.documentElement.ownerDocument.createElement('div');
  other.setAttribute('data-virtual-list-item-key', 'foreign');
  other.append(control);
  replyUnit.after(other);
  assert.equal(readTurn(profile, page, turn, false).incomplete, undefined,
    'another keyed unit cannot qualify this reply');
  control.remove();
  assert.equal(readTurn(profile, page, turn, false).incomplete, undefined, 'ordinary replies have no limitation');
});

// ChatGPT's Deep research is a plugin picked from the Chat composer's "+" menu. Picked, it is a mention the composer
// holds before the turn's text, while Chat stays pressed (seen 2026-10-27).
test('openai: Deep research is the mention its "+" menu entry puts in the composer, and no part of the turn text', () => {
  const profile = openai.contract;
  const mention = '<span app-mention-path="app://connector_openai_deep_research" contenteditable="false">' +
    '<span contenteditable="false"><span><img alt="Deep research"></span></span><span>Deep research</span></span>';
  const page = (composer) => '<html><body><main><div role="group" aria-label="Composer mode">' +
    '<button aria-pressed="true">Chat</button><button aria-pressed="false">Work</button></div>' +
    '<form><button type="button" aria-label="Add files and more"></button>' +
    `<div class="ProseMirror" contenteditable="true" role="textbox"><p>${composer}</p></div></form>` +
    '<div data-mention-list-scroll-area=""><button type="button" data-list-navigation-item="true" ' +
    'data-plugin-impression-id="connector_openai_deep_research"><div data-menu-row-content="true">' +
    '<span>Deep research</span><span>Get a detailed report</span></div></button></div></main></body></html>';
  const mode = profile.selection.nativeMode;
  const plain = pageEnvironment(page(''), `${profile.providerOrigin}/`);
  assert.equal(readCanonicalSettingIfPresent(mode, plain), 'chat');
  assert.equal(plain.queryAll(mode.prepare[0]).length, 1, 'the "+" menu button');
  assert.equal(plain.queryAll(mode.options.deep_research.selector).length, 1, 'its Deep research entry');
  const picked = pageEnvironment(page(`${mention} Ask.`), `${profile.providerOrigin}/`);
  assert.equal(readCanonicalSettingIfPresent(mode, picked), 'deep_research');
  const [composer] = picked.queryAll(profile.controls.composer);
  assert.equal(compact(composerContent(composer)), 'Ask.', 'the mention is a setting, not text');
  assert.ok(Object.hasOwn(profile.modes, 'deep_research'));
});

test('deepseek: a reply that has begun without any markdown yet is not a user message', () => {
  // A reply shows a search or thinking status before its first markdown block, so a .ds-message without markdown is
  // not thereby a user message.
  const profile = deepseek.contract;
  const [first] = [1].map(PAGES.deepseek[1]);
  const html = `<html><body><main>${first.user}${first.reply}` +
    '<div class="ds-message"><div class="fbb737a4"><div class="ds-collapsible-text">Ask 2.</div></div></div>' +
    '<div class="ds-message"><div class="_74c0879"><div class="ds-think">Searching.</div></div></div>' +
    '</main></body></html>';
  const environment = pageEnvironment(html, `${profile.providerOrigin}/chat`);
  const users = environment.queryAll(profile.controls.userTurn);
  assert.equal(users.length, 2);
  assert.match(users.at(-1).textContent, /Ask 2\./, 'the newest user message is the user\'s, not the starting reply');
});

test('anthropic: a reply that runs a tool between its text blocks is one reply, read whole without the tool', () => {
  const profile = anthropic.contract;
  const html = `<html><body><main>${claudeRow(0, 'human', '<p>Ask.</p>')}` +
    claudeRow(1, 'assistant', '<div class="standard-markdown"><p>Let me look.</p></div>' +
      '<div class="tool-use"><button>Searched the web</button></div>' +
      '<div class="standard-markdown"><p>Found it.</p></div>') + '</main></body></html>';
  const replies = renderedReplies(profile, pageEnvironment(html, `${profile.providerOrigin}/chat/c`));
  assert.equal(replies.length, 1);
  assert.equal(replyText(profile, replies[0]).replace(/\s+/g, ' ').trim(), 'Let me look. Found it.');
});

// claude.ai moved a message's role from its transcript row to an article inside it (2026-12-03). A finished reply
// drawn that way is found, read whole and read as finished; a user message in the same shape is no reply.
test('anthropic: a reply whose role sits on an article inside its row is found and reads finished', () => {
  const profile = anthropic.contract;
  const reply = '<div data-testid="assistant-message" data-is-streaming="false"><h3><div data-reply-words="true">' +
    '<div class="standard-markdown"><p>A small garden plan.</p></div></div></h3>' +
    '<div role="toolbar" data-testid="message-actions"><button>Copy</button></div></div>';
  const html = '<html><body><main><div data-testid="transcript-row" data-index="0"><article role="article" ' +
    'data-transcript-row="true" data-perf-row="human"><div data-testid="user-message"><p>Ask.</p></div></article>' +
    '</div><div class="shell-turn" data-testid="transcript-row" data-index="1" data-last-message="true">' +
    `<article role="article" data-transcript-row="true" data-perf-row="assistant">${reply}</article></div>` +
    '</main></body></html>';
  const environment = pageEnvironment(html, `${profile.providerOrigin}/chat/c`);
  const replies = renderedReplies(profile, environment);
  assert.equal(replies.length, 1, 'the assistant row is the one reply');
  assert.equal(replies[0].getAttribute('data-index'), '1', 'the reply is the transcript row, keyed by its index');
  assert.equal(replyText(profile, replies[0]).trim(), 'A small garden plan.');
  assert.ok(replies[0].querySelector(profile.controls.response.finished), 'its actions toolbar marks it finished');
  // Until then the role sat on the row itself, and a kept record of that shape holds no inner message id.
  const before = '<html><body><main><div data-testid="transcript-row" data-perf-row="human" data-index="0">' +
    '<div data-testid="user-message"><p>Ask.</p></div></div><div data-testid="transcript-row" ' +
    'data-perf-row="assistant" data-index="1"><div class="standard-markdown"><p>A report.</p></div>' +
    '<div role="toolbar" data-testid="message-actions"></div></div></main></body></html>';
  const [earlier, ...more] = renderedReplies(profile, pageEnvironment(before, `${profile.providerOrigin}/chat/c`));
  assert.equal(more.length, 0, 'the human row is no reply');
  assert.equal(earlier?.getAttribute('data-index'), '1', 'a row marked assistant itself is the reply');
});

test('xai: the model button names the current model in its label', () => {
  // The button's label names the model; a button labelled only "Model select" names none.
  const profile = xai.contract;
  const html = '<html><body><main><button id="model-select-trigger" aria-label="Model: Fast" aria-haspopup="menu">' +
    '<span>Fast</span></button></main></body></html>';
  const environment = pageEnvironment(html, `${profile.providerOrigin}/`);
  const model = { ...profile.selection.model, values: { Fast: 'fast' } };
  assert.equal(readCanonicalSettingIfPresent(model, environment), 'fast');
  const renamed = pageEnvironment(html.replace('Model: Fast', 'Model select'), `${profile.providerOrigin}/`);
  assert.equal(readCanonicalSettingIfPresent(model, renamed), undefined, 'a button without the label reads as absent');
});

// A control that shows its value first and something else after it (a model before its effort, an account's name before
// its plan) is read by its first text, whatever spans a redesign wraps it in: its labels name no model, and no capture
// marks the value's own span by role, name or attribute.
const showing = (providerId, html) => pageEnvironment(`<html><body><main>${html}</main></body></html>`,
  `${PAGES[providerId][0].contract.providerOrigin}/`);
const modelOf = (providerId, offered) => resolveSurfaceProfile(PAGES[providerId][0].contract,
  { browserProfileId: 'browser-profile:1', nativeModeId: 'chat', offeredModelNames: offered }).selection.model;

test('openai: the model button\'s model is its first text, at any depth', () => {
  const model = modelOf('openai', ['Latest', 'GPT-6.1 Sol']);
  // The button as captured on 2026-10-20 (a settings turn on ChatGPT Work, classes left out): an aria-hidden
  // "Select model", the model's name, then its effort with a screen-reader note.
  const label = (name) => `<span><span aria-hidden="true"><span>Select model</span></span><span><span><span><span>` +
    `<span>${name}</span></span></span></span><span><span class="sr-only">Effort</span><span>Medium</span></span>` +
    '</span></span>';
  const button = (inner) => '<button aria-label="Select ChatGPT model" aria-haspopup="menu"><span><span><span>' +
    `<span data-tooltip-overflow-target="true">${inner}</span></span></span></span></button>`;
  assert.equal(readCanonicalSettingIfPresent(model, showing('openai', button(label('GPT-6.1 Sol')))), 'gpt-6-1-sol');
  assert.equal(readCanonicalSettingIfPresent(model, showing('openai', button(`<div><span>${label('GPT-6.1 Sol')}</span>` +
    '</div>'))), 'gpt-6-1-sol', 'a new wrapper changes nothing');
  // As captured on 2026-10-28: the button shows an effort and no model.
  assert.equal(readCanonicalSettingIfPresent(model, showing('openai', button('<span><span><span aria-hidden="true">' +
    '<span><span>Thinking effort</span></span></span><span aria-hidden="false"><span><span><span><span>0.0</span> ' +
    'Medium</span></span></span></span></span></span>'))), null, 'a button showing no model names none');
});

test('zhipu: the "Select a model" button\'s model is its first text, at any depth', () => {
  const model = modelOf('zhipu', ['GLM-5.3', 'GLM-5.2']);
  // As captured on 2026-11-17 (2026-11-17-model-menus/zhipu-model-menu.html): the name, then an icon.
  const button = (inner) => `<button type="button" aria-label="Select a model">${inner}</button>`;
  assert.equal(readCanonicalSettingIfPresent(model, showing('zhipu', button('<div><span>GLM-5.2</span><span></span>' +
    '</div>'))), 'glm-5-2');
  assert.equal(readCanonicalSettingIfPresent(model, showing('zhipu', button('<div><div><span>GLM-5.2</span></div>' +
    '<span></span></div>'))), 'glm-5-2', 'a new wrapper changes nothing');
});

test('openai: the account is the workspace switcher\'s first text, its name before its plan, at any depth', () => {
  const { account } = PAGES.openai[0].contract.identity;
  // As captured on 2026-10-15 (2026-10-15/openai/profile-menu.html): the name, then the plan.
  const switcher = (inner) => `<div role="menuitem"><span data-testid="workspace-switcher-trigger">${inner}</span></div>`;
  assert.equal(readAccountIdentity(account, showing('openai', switcher('<span>Owner Name</span><span>Plus</span>'))),
    'Owner Name');
  assert.equal(readAccountIdentity(account, showing('openai',
    switcher('<span><span>Owner Name</span><span>Plus</span></span>'))), 'Owner Name', 'a new wrapper changes nothing');
});

test('a reply\'s text parts that sit inside one another are read once, from the outermost', () => {
  const profile = { ...anthropic.contract, controls: { ...anthropic.contract.controls,
    response: { ...anthropic.contract.controls.response, text: '.part' } } };
  const html = `<html><body><main>${claudeRow(0, 'human', '<p>Ask.</p>')}` +
    claudeRow(1, 'assistant', '<div class="part"><p>First.</p><div class="part"><p>Quoted.</p></div></div>' +
      '<div class="part"><p>Last.</p></div>') + '</main></body></html>';
  const [reply] = renderedReplies(profile, pageEnvironment(html, `${profile.providerOrigin}/chat/c`));
  assert.equal(replyText(profile, reply).replace(/\s+/g, ' ').trim(), 'First.Quoted. Last.');
});

// A reply's code block is drawn under its header, its language label and, on DeepSeek, its Copy and Download buttons.
// The header is no part of the reply: the code is collected fenced, as the reply's Markdown wrote it.
const CODE = '{\n  "kind": "finish",\n  "answer": "Done."\n}';
/** The code each reply's block draws, fenced; no page's code element names its language. */
const FENCED = `\`\`\`\n${CODE}\n\`\`\``;
const CODE_REPLIES = {
  // The native GLM code view draws complete pre/code under its language header; the header is not code text.
  zhipu: {
    page: (prose) => '<div id="message-r2"><div class="chat-assistant"><div class="markdown-prose"><div>' +
      `<p>${prose}</p><div class="relative my-2 flex flex-col rounded-xl" dir="ltr">` +
      '<div class="absolute pl-2 py-1 text-xs font-medium text-text-300 dark:text-white">json</div>' +
      '<div><button aria-label="Copy" class="copy-code-button"></button></div>' +
      '<div class="language-json rounded-b-lg overflow-hidden"><div class="app-code scrollbar-hidden" ' +
      `data-code-view data-highlighted data-lang="json"><pre class="app-code-pre"><code>${CODE}</code></pre>` +
      '</div></div></div></div></div></div></div>',
    prose: 'The json decision follows.',
  },
  deepseek: {
    page: (prose) => '<div data-virtual-list-item-key="2"><div class="ds-message"><div class="ds-markdown ' +
      `ds-assistant-message-main-content"><p>${prose}</p><div class="md-code-block">` +
      '<div class="md-code-block-banner-wrap"><div class="md-code-block-banner"><span>json</span>' +
      `<div role="button"><span>Copy</span></div><div role="button"><span>Download</span></div></div></div><pre>${CODE}` +
      '</pre></div></div></div></div>',
    prose: 'The json decision follows.',
  },
  openai: {
    page: (prose) => '<section data-turn-key="request-2"><div data-chatgpt-selection-message-id="m2">' +
      `<div data-markdown-text-style><p>${prose}</p><div data-code-block="true"><div data-markdown-copy="exclude">` +
      `<div>JSON</div><button aria-label="Copy code"></button></div><div><pre>${CODE}</pre></div></div></div></div>` +
      '</section>',
    prose: 'The JSON decision follows.',
  },
};

/** `providerId`'s code reply, its prose `prose` (lines broken by <br>), collected. */
function collectedCodeReply(providerId, prose) {
  const { page } = CODE_REPLIES[providerId];
  const { contract: profile } = PROVIDER_CONTRACTS.find((entry) => entry.providerId === providerId);
  const environment = pageEnvironment(`<html><body><main>${page(prose.replaceAll('\n', '<br>'))}</main></body></html>`,
    `${profile.providerOrigin}/`);
  const [reply] = renderedReplies(profile, environment);
  return collectedText(profile, { element: reply });
}

for (const [providerId, { prose }] of Object.entries(CODE_REPLIES)) {
  test(`${providerId}: a code block's header is left out of the collected reply where it stands on lines of its own, ` +
    'the code and its line breaks whole, and prose naming its language kept', () => {
    assert.equal(collectedCodeReply(providerId, prose), `${prose}\n\n${FENCED}`);
  });
}

// A header stands on lines of its own at both ends: its label ending one line of prose, or beginning the next, is the
// reply's own word.
test('openai: a code block label that ends or begins a line of prose stays in the collected reply', () => {
  const prose = 'The decision follows as JSON\nJSON holds its kind and its answer.';
  assert.equal(collectedCodeReply('openai', prose), `${prose}\n\n${FENCED}`);
});

/** A claude.ai chat page drawing `rows`, each [index, role, text]. */
const claudeChat = (rows) => pageEnvironment(`<html><body><main>${rows.map(([index, role, text]) => claudeRow(index,
  role, role === 'human' ? `<p>${text}</p>` : `<div class="standard-markdown"><p>${text}</p></div>`)).join('')}` +
  '</main></body></html>', `${anthropic.contract.providerOrigin}/chat/c`);

// claude.ai draws a long chat's last rows alone, each numbered by its place in the chat (data-index), so a turn's reply
// can leave as many replies drawn as before it: the rows before a turn, 7 to 11, become 9 to 13 once it is answered. The
// turn begins after row 11, the row its prepare saw newest.
test('anthropic: a long chat that draws only its last rows places a turn\'s reply after the row of the reply before it',
  () => {
    const profile = anthropic.contract;
    const before = claudeChat([[7, 'assistant', 'Answer 4.'], [8, 'human', 'Ask 5.'], [9, 'assistant', 'Answer 5.'],
      [10, 'human', 'Ask 6.'], [11, 'assistant', 'Answer 6.']]);
    const answered = claudeChat([[9, 'assistant', 'Answer 5.'], [10, 'human', 'Ask 6.'], [11, 'assistant', 'Answer 6.'],
      [12, 'human', 'Ask 7.'], [13, 'assistant', 'Answer 7.']]);
    let nowMs = 2_000;
    answered.nowMs = () => nowMs;
    const turn = turnOf({ attemptId: 'attempt-windowed', nativeAttemptAnchor: pageAnchor(profile, before),
      textStart: 'Ask 7.', startedAtMs: 1_000 }, answered);
    assert.equal(readTurn(profile, answered, turn, false).state, 'running', 'a reply first seen is running');
    nowMs += 5_000;
    finishProviderResponse('anthropic', profile, answered);
    const read = readTurn(profile, answered, turn, false);
    assert.equal(read.state, 'completed', read.detail);
    assert.equal(collectedText(profile, read.response), 'Answer 7.');
  });

// A turn is placed by the provider's own key: prepare takes the key of the unit holding the newest message, and the
// turn's own message is the first user message after that unit holding its text, its reply the one reply before the
// next user message. No count of messages and no digest of their words.
for (const [providerId, [{ contract: profile }]] of Object.entries(PAGES)) {
  test(`${providerId}: prepare anchors a turn at the key of the unit holding the newest message, and the turn reads ` +
    'its own message and its reply after that unit', () => {
    assert.equal(pageAnchor(profile, chatPage(providerId, [1, 2])), `turn-anchor:${REPLY_UNITS[providerId](2)}`);
    let nowMs = 2_000;
    const at = (environment) => Object.assign(environment, { nowMs: () => nowMs });
    const turn = turnOf({ attemptId: 'attempt-keyed', nativeAttemptAnchor: pageAnchor(profile, chatPage(providerId, [1, 2])),
      textStart: 'Ask 3.', startedAtMs: 1_000 }, at(chatPage(providerId, [1, 2])));
    assert.equal(readTurn(profile, at(chatPage(providerId, [1, 2])), turn, false).state, 'sending',
      'the page shows no message after the anchor');
    const answered = at(chatPage(providerId, [1, 2, 3]));
    assert.equal(readTurn(profile, answered, turn, false).state, 'running', 'its reply first seen');
    nowMs += 5_000;
    const terminalKnown = finishProviderResponse(providerId, profile, answered);
    const read = readTurn(profile, answered, turn, false);
    assert.equal(read.state, terminalKnown ? 'completed' : 'running', read.detail);
    if (!terminalKnown) return;
    assert.equal(collectedText(profile, read.response).replace(/\s+/g, ' ').replace(/1$/, ''),
      'Answer 3, first part. Second part.');
  });
}

// A unit's key is the provider's own, as long as the provider makes it: a turn is anchored at it and its reply read by it.
test('a turn is anchored at, and its reply read by, a unit key of any length', () => {
  const [{ contract: profile }, chatTurn] = PAGES.openai;
  const anchorKey = `request-${'k'.repeat(600)}`;
  const replyKey = `request-${'r'.repeat(600)}`;
  const keyed = (n, key) => chatTurn(n).exchange.replace(`request-${n}`, key);
  let nowMs = 2_000;
  const at = (environment) => Object.assign(environment, { nowMs: () => nowMs });
  const before = at(chatPage('openai', [1], keyed(2, anchorKey)));
  const nativeAttemptAnchor = pageAnchor(profile, before);
  assert.equal(nativeAttemptAnchor, `turn-anchor:${anchorKey}`);
  const turn = turnOf({ attemptId: 'attempt-long-key', nativeAttemptAnchor, textStart: 'Ask 3.', startedAtMs: 1_000 },
    before);
  const answered = at(chatPage('openai', [1], keyed(2, anchorKey) + keyed(3, replyKey)));
  assert.equal(readTurn(profile, answered, turn, false).state, 'running');
  nowMs += 5_000;
  finishProviderResponse('openai', profile, answered);
  const read = readTurn(profile, answered, turn, false);
  assert.equal(read.state, 'completed', read.detail);
  assert.equal(read.response.responseId, replyKey);
});

// A live page draws a turn into the document it already showed, and each reading places what it shows then: one page,
// read before and after it draws the turn's message and reply, never a fresh parse of each.
for (const [providerId, [{ contract: profile }, chatTurn]] of Object.entries(PAGES)) {
  test(`${providerId}: a turn drawn into the page after a reading is placed by the next one`, () => {
    let nowMs = 2_000;
    const page = Object.assign(chatPage(providerId, [1, 2]), { nowMs: () => nowMs });
    const turn = turnOf({ attemptId: 'attempt-drawn', nativeAttemptAnchor: pageAnchor(profile, page), textStart: 'Ask 3.',
      startedAtMs: 1_000 }, page);
    assert.equal(readTurn(profile, page, turn, false).state, 'sending', 'nothing drawn after the anchor yet');
    page.documentElement.querySelector('main').insertAdjacentHTML('beforeend', chatTurn(3).exchange);
    assert.equal(readTurn(profile, page, turn, false).state, 'running', 'its message and reply drawn since');
    nowMs += 5_000;
    finishProviderResponse(providerId, profile, page);
    const read = readTurn(profile, page, turn, false);
    assert.equal(read.state, 'completed', read.detail);
    assert.equal(collectedText(profile, read.response).replace(/\s+/g, ' ').replace(/1$/, ''),
      'Answer 3, first part. Second part.');
  });
}

// ChatGPT and Gemini draw an exchange, the user's message and its reply, in one unit: a turn begins after the whole of
// its anchor unit, so the message inside it is never the turn's, though a resend holds the same words.
for (const providerId of ['openai', 'google']) {
  test(`${providerId}: a resend of the message in the anchor's own exchange is not the turn's until a new exchange ` +
    'shows it', () => {
    const [{ contract: profile }, chatTurn] = PAGES[providerId];
    const at = (environment) => Object.assign(environment, { nowMs: () => 2_000 });
    const before = chatPage(providerId, [1, 2]);
    const turn = turnOf({ attemptId: 'attempt-resend', nativeAttemptAnchor: pageAnchor(profile, before),
      textStart: 'Ask 2.', startedAtMs: 1_000 }, before);
    assert.equal(readTurn(profile, at(before), turn, false).state, 'sending');
    const resent = chatTurn(2).exchange.replace(REPLY_UNITS[providerId](2), 'resent');
    assert.equal(readTurn(profile, at(chatPage(providerId, [1, 2], resent)), turn, false).state, 'running');
  });
}

// A turn anchor has the one form prepare gives; a record of any other form (counts and a digest, say) names no turn.
test('a reading whose anchor is not a turn anchor is refused, never placed', () => {
  const page = claudeChat([[0, 'human', 'Ask 1.'], [1, 'assistant', 'Answer 1.']]);
  for (const nativeAttemptAnchor of ['response-anchor:1:1:53c16125:1', 'turn-anchor:', 'anchor']) {
    assert.throws(() => turnOf({ attemptId: 'attempt-old', nativeAttemptAnchor, textStart: 'Ask 1.', startedAtMs: 1 },
      page), /native attempt anchor is invalid/, nativeAttemptAnchor);
  }
});

test('an empty chat anchors a turn at none, and its first message is the first holding its text', () => {
  const profile = anthropic.contract;
  const empty = pageEnvironment('<html><body><main></main></body></html>', `${profile.providerOrigin}/new`);
  assert.equal(pageAnchor(profile, empty), 'turn-anchor:none');
  const answered = Object.assign(claudeChat([[0, 'human', 'Ask 1.'], [1, 'assistant', 'Answer 1.']]), { nowMs: () => 9_000 });
  const turn = turnOf({ attemptId: 'attempt-first', nativeAttemptAnchor: 'turn-anchor:none', textStart: 'Ask 1.',
    startedAtMs: 1_000 }, answered);
  assert.equal(readTurn(profile, answered, turn, false).state, 'running');
});

test('moonshot: Kimi\'s capacity refusal ends this submission without waiting for a reply', () => {
  // Kimi's capacity-refusal dialog as its page draws it (seen 2026-10-29), sanitized.
  const dialog = readFileSync(new URL('./fixtures/kimi-capacity-dialog.html', import.meta.url), 'utf8');
  const profile = moonshot.contract;
  const page = (notice = dialog, composer = 'Ask 1.', extra = '') => Object.assign(pageEnvironment(
    `<html><body><main><div class="chat-input-editor">${composer}</div>${extra}</main>${notice}</body></html>`,
    `${profile.providerOrigin}/`), { nowMs: () => 2_000 });
  const observed = page();
  const turn = turnOf({ attemptId: 'attempt-capacity', nativeAttemptAnchor: 'turn-anchor:none', textStart: 'Ask 1.',
    startedAtMs: 1_000 }, observed);
  const refused = readTurn(profile, observed, turn, false);
  assert.equal(refused.state, 'failed', 'a native refusal is terminal before any user message or reply exists');
  assert.equal(refused.usageLimit, true, 'the account is held, never asked again at once');
  assert.equal(refused.response, undefined, 'the refusal does not invent an accepted message or reply');
  assert.match(refused.detail, /Too many people are chatting with Kimi/);

  const hidden = page();
  hidden.queryAll('[data-testid="confirm-dialog"] .body')[0].checkVisibility = () => false;
  const controls = [
    ['another dialog', page(dialog.replace('Too many people are chatting with Kimi;', 'Delete this conversation;'))],
    ['hidden dialog', hidden],
    ['another draft', page(dialog, 'A different question.')],
    ['running provider', page(dialog, 'Ask 1.', '<div class="send-button-container loading"></div>')],
    ['unplaced reply', page(dialog, 'Ask 1.', PAGES.moonshot[1](1).reply)],
    ['reloaded page', Object.assign(page(), { loadedAtMs: 1_500 })],
  ];
  for (const [label, environment] of controls) {
    const current = turnOf({ attemptId: 'attempt-capacity', nativeAttemptAnchor: 'turn-anchor:none',
      textStart: 'Ask 1.', startedAtMs: 1_000 }, environment);
    assert.notEqual(readTurn(profile, environment, current, false).state, 'failed', label);
  }
});

test('moonshot: Kimi\'s capacity refusal ends a turn it drew first, its draft put back in a new chat', () => {
  // Kimi drew the planner turn, then showed its capacity dialog over a new chat whose composer held the turn's text
  // (seen 2026-12-05): the app's record holds the turn acknowledged.
  const dialog = readFileSync(new URL('./fixtures/kimi-capacity-dialog.html', import.meta.url), 'utf8');
  const profile = moonshot.contract;
  const page = (notice = dialog, composer = 'Ask 1.', extra = '') => Object.assign(pageEnvironment(
    `<html><body><main><div class="chat-input-editor">${composer}</div>${extra}</main>${notice}</body></html>`,
    `${profile.providerOrigin}/`), { nowMs: () => 300_000 });
  const turnIn = (environment) => turnOf({ attemptId: 'attempt-capacity', nativeAttemptAnchor: 'turn-anchor:none',
    textStart: 'Ask 1.', startedAtMs: 1_000, acknowledged: true }, environment);
  const observed = page();
  const refused = readTurn(profile, observed, turnIn(observed), false);
  assert.equal(refused.state, 'failed', 'the provider\'s refusal names this submission, drawn or not');
  assert.equal(refused.usageLimit, true, 'the account is held, never asked again at once');
  assert.match(refused.detail, /usage-limit notice and says "Too many people are chatting with Kimi/);

  const controls = [
    ['no dialog', page('')],
    ['another draft', page(dialog, 'A different question.')],
    ['running provider', page(dialog, 'Ask 1.', '<div class="send-button-container loading"></div>')],
    ['unplaced reply', page(dialog, 'Ask 1.', PAGES.moonshot[1](1).reply)],
  ];
  for (const [label, environment] of controls) {
    assert.notEqual(readTurn(profile, environment, turnIn(environment), false).state, 'failed', label);
  }
});

// Each provider's composer as its contract reads it, holding a draft.
const COMPOSERS = {
  openai: (text) => `<form><div class="ProseMirror" contenteditable="true" role="textbox">${text}</div></form>`,
  anthropic: (text) => `<div contenteditable="true">${text}</div>`,
  google: (text) => `<rich-textarea><div class="ql-editor">${text}</div></rich-textarea>`,
  xai: (text) => `<div contenteditable="true">${text}</div>`,
  moonshot: (text) => `<div class="chat-input-editor">${text}</div>`,
  zhipu: (text) => `<textarea id="chat-input">${text}</textarea>`,
  deepseek: (text) => `<textarea>${text}</textarea>`,
};

// One rule on every provider's page, whatever the app's record says of the turn: a notice the provider draws over the
// page that it turned the account away ends the turn on the account's limit while the composer holds the turn's draft
// and nothing works on or answers it. Without the notice, a drawn turn whose draft is back is never read unsent.
for (const [providerId, composer] of Object.entries(COMPOSERS)) {
  test(`${providerId}: a page-wide usage-limit notice over the turn's own draft ends it on the account's limit, ` +
    'drawn or not', () => {
    const [{ contract }] = PAGES[providerId];
    const profile = { ...contract, controls: { ...contract.controls, limited: '[data-limit-notice]' } };
    const notice = '<div role="dialog"><p data-limit-notice="">Too many requests on this plan.</p></div>';
    const page = (draft, extra) => Object.assign(chatPage(providerId, [1, 2], composer(draft) + extra),
      { nowMs: () => 300_000 });
    const anchor = pageAnchor(profile, chatPage(providerId, [1, 2]));
    const read = (environment, acknowledged) => readTurn(profile, environment, turnOf({ attemptId: 'attempt-limit',
      nativeAttemptAnchor: anchor, textStart: 'Ask 3.', startedAtMs: 1_000, acknowledged }, environment), false);
    for (const acknowledged of [false, true]) {
      const limited = read(page('Ask 3.', notice), acknowledged);
      assert.deepEqual([limited.state, limited.usageLimit], ['failed', true], `${acknowledged}: ${limited.detail}`);
      assert.match(limited.detail, /usage-limit notice and says "Too many requests on this plan\."/);
      assert.notEqual(read(page('Another draft.', notice), acknowledged).state, 'failed', `${acknowledged}: another draft`);
    }
    const [, chatTurn] = PAGES[providerId];
    for (const acknowledged of [false, true]) {
      const answered = read(page('Ask 3.', notice + chatTurn(3).exchange), acknowledged);
      assert.notEqual(answered.state, 'failed', `${acknowledged}: its message and reply drawn: ${answered.detail}`);
    }
    assert.equal(read(page('Ask 3.', ''), false).state, 'not_sent', 'an untaken draft, no notice');
    const drawn = read(page('Ask 3.', ''), true);
    assert.ok(!['failed', 'not_sent'].includes(drawn.state), `a drawn turn's draft back, no notice: ${drawn.detail}`);
  });
}

// Gemini lists the account's chats, newest first, while its sidebar is closed, each entry keyed by its chat's id and
// holding no title (read 2026-12-04). A chat's page is /app/ and its id without c_.
test('google: the recent-chats list names each chat by its page, newest first, while the sidebar is closed', () => {
  const entry = (id) => `<gem-nav-list-item data-test-id="conversation" data-conversation-id="${id}">` +
    '<a class="conversation"></a></gem-nav-list-item>';
  const sidebar = '<conversations-list data-test-id="all-conversations"><mat-nav-list aria-label="Recent chats">' +
    `${entry('c_ca2657603eb8b8f3')}${entry('c_92696c6534f7092b')}${entry('c_c42607808c3e8d8c')}</mat-nav-list>` +
    '</conversations-list><gem-nav-list-item data-test-id="conversation" data-conversation-id="c_0000000000000000">' +
    '</gem-nav-list-item>';
  const environment = chatPage('google', [], sidebar);
  assert.deepEqual(listedChats(google.contract, environment),
    ['/app/ca2657603eb8b8f3', '/app/92696c6534f7092b', '/app/c42607808c3e8d8c'], 'only the recent list\'s entries');
});

// Kimi keys a user message only once its reply begins, and Gemini's pending message carries no id: a page whose newest
// message is not keyed yet cannot place a turn after it.
test('a newest message whose unit carries no key refuses prepare by name', () => {
  const kimi = chatPage('moonshot', [1], '<div class="chat-content-item chat-content-item-user">' +
    '<div class="user-content">Ask 2.</div></div>');
  assert.throws(() => pageAnchor(moonshot.contract, kimi), /the newest message on the page carries no provider key/);
  const gemini = chatPage('google', [1], '<div class="conversation-container"><user-query><div class="query-text">' +
    'Ask 2.</div></user-query></div>');
  assert.throws(() => pageAnchor(google.contract, gemini), /the newest message on the page carries no provider key/);
});

// Kimi can draw its answer before data-archer-id arrives, and the same turn then completes without another send. A
// shown answer without native identity is still pending, even if its completion controls have already appeared.
test('a sent Kimi reply waits for its native key without inventing an identity or requiring another send', () => {
  const environment = chatPage('moonshot', [1], '<div class="send-button-container loading"></div>');
  const reply = environment.queryAll('.chat-content-item-assistant')[0];
  reply.removeAttribute('data-archer-id');
  const turn = turnOf({ attemptId: 'await-key', nativeAttemptAnchor: 'turn-anchor:none',
    textStart: 'Ask 1.', startedAtMs: 1000 }, environment);
  const waiting = () => {
    const observed = readTurn(moonshot.contract, environment, turn, false);
    assert.equal(observed.state, 'running');
    assert.equal(Boolean(observed.response), false, 'unkeyed text is never a collectable result');
  };
  waiting();
  environment.queryAll('.send-button-container')[0].remove();
  reply.insertAdjacentHTML('beforeend', '<div class="segment-assistant-actions"></div>');
  waiting();
  reply.setAttribute('data-archer-id', 'r1');
  const completed = readTurn(moonshot.contract, environment, turn, false);
  assert.equal(completed.state, 'completed');
  assert.equal(completed.response.responseId, 'r1');
  assert.match(collectedText(moonshot.contract, completed.response), /Answer 1, first part\./);
  assert.equal(environment.queryAll(moonshot.contract.controls.userTurn).length, 1, 'the original send suffices');
});

// Seen 2026-12-05: Kimi drew a pending chat's first turn, with three files, then showed no message at all by the
// send deadline, twice. Whether Kimi moved the turn into a chat of its own (the tab back at its new chat), put it back
// for another try (the composer holding its text, a file card failed) or left the tab on another chat is told apart
// by where the page is, what its composer holds and its failed file cards, so a reading of a turn taken back names
// them, with the chat id left out.
test('moonshot: a turn taken back once shown names where the page is, whether its composer holds the turn\'s text, ' +
  'and its failed file cards', () => {
  const editor = (text) => '<div class="chat-editor"><div data-testid="input-attachment-list">' +
    '<div class="file-card-container normal error"><p class="file-card-info-name">step-1</p></div></div>' +
    `<div class="chat-input-editor" contenteditable="true" role="textbox">${text}</div></div>`;
  const read = (path, text, html = editor(text)) => {
    const environment = Object.assign(pageEnvironment(`<html><body><main>${html}</main></body></html>`,
      `${moonshot.contract.providerOrigin}${path}`), { nowMs: () => 1_000 + SEND_DEADLINE_MS + 33_000 });
    const turn = turnOf({ attemptId: 'taken-back', nativeAttemptAnchor: 'turn-anchor:none', textStart: 'Ask 1.',
      startedAtMs: 1_000, acknowledged: true }, environment);
    return readTurn(moonshot.contract, environment, turn, false);
  };
  const atNewChat = read('/', '');
  assert.equal(atNewChat.state, 'unknown', atNewChat.detail);
  assert.match(atNewChat.detail, /^the page showed this turn's message, then took it back 213 s after the turn started/);
  assert.match(atNewChat.detail, /; page at \/; the composer does not hold this turn's text; 1 failed file card$/);
  const atChat = read('/chat/19af07e2-5c1d-8a4e-8000-09d1b3f2c7aa', 'Ask 1.');
  assert.match(atChat.detail, /; page at \/chat\/<id>; the composer holds this turn's text; 1 failed file card$/);
  assert.ok(!atChat.detail.includes('19af07e2'), 'the chat id is left out');
  // A page that shows no composer, or two, proves nothing of what a composer holds, and says so.
  assert.match(read('/', '', '').detail, /; page at \/; the page shows no composer; 0 failed file cards$/);
  assert.match(read('/', '', editor('') + editor('')).detail,
    /; page at \/; the composer cannot be read \(.*\); 2 failed file cards$/);
});

// A long chat may unload the unit a turn was anchored at, and a page whose units repeat a key cannot say which is the
// anchor. Either way the turn is never read as sent, and its page never proves it unsent.
test('a turn whose anchor unit the page does not show, or shows twice, is never sent: it reads unknown, never not_sent',
  () => {
    const profile = anthropic.contract;
    const composer = '<div contenteditable="true">Ask 3.</div>';
    const page = (rows) => Object.assign(pageEnvironment(`<html><body><main>${rows.map(([index, role, text]) =>
      claudeRow(index, role, role === 'human' ? `<p>${text}</p>` : `<div class="standard-markdown"><p>${text}</p></div>`))
      .join('')}${composer}</main></body></html>`, `${profile.providerOrigin}/chat/c`), { nowMs: () => 10 * 60_000 });
    const turn = turnOf({ attemptId: 'attempt-unplaced', nativeAttemptAnchor: 'turn-anchor:3', textStart: 'Ask 3.',
      startedAtMs: 1_000 }, page([]));
    const unloaded = page([[4, 'human', 'Ask 3.'], [5, 'assistant', 'Answer 3.']]);
    assert.equal(readTurn(profile, unloaded, turn, false).state, 'unknown', 'the anchor row unloaded');
    const twice = page([[3, 'assistant', 'Answer 2.'], [3, 'assistant', 'Answer 2.'], [4, 'human', 'Ask 3.']]);
    assert.equal(readTurn(profile, twice, turn, false).state, 'unknown', 'two rows with the anchor\'s key');
    const unsent = page([[2, 'human', 'Ask 2.'], [3, 'assistant', 'Answer 2.']]);
    assert.equal(readTurn(profile, unsent, turn, false).state, 'not_sent',
      'with its anchor shown, a composer still holding the turn past the send deadline proves it unsent');
  });

// Gemini on 2026-12-02 drew a turn's message, then took it back into its composer, with nothing in its transcript to
// say why. What a page announces in its live regions outside its messages and composer is what it told the owner, so
// a turn read unsent names it; what a message or the composer announces is not the page's notice.
test('a turn read unsent names what the page announces outside its messages and composer', () => {
  const profile = google.contract;
  const environment = Object.assign(chatPage('google', [1],
    '<div class="cdk-live-announcer-element cdk-visually-hidden" aria-live="polite">Xxxx xxxxx xxx xxx xxxxx.</div>' +
    '<div role="alert"><span>Xxxxxxxxx xxxxx</span></div><div aria-live="off">Muted text</div>' +
    '<rich-textarea><div class="ql-editor" contenteditable="true">Ask 2.<span role="status">Typing</span></div>' +
    '</rich-textarea>'), { nowMs: () => 10 * 60_000 });
  environment.queryAll('model-response')[0].insertAdjacentHTML('beforeend', '<span aria-live="polite">Reply note</span>');
  const turn = turnOf({ attemptId: 'attempt-withdrawn', nativeAttemptAnchor: 'turn-anchor:c0ffee1', textStart: 'Ask 2.',
    startedAtMs: 1_000 }, environment);
  const read = readTurn(profile, environment, turn, false);
  assert.equal(read.state, 'not_sent', read.detail);
  assert.match(read.detail, /the page announces "Xxxx xxxxx xxx xxx xxxxx\.", "Xxxxxxxxx xxxxx"$/);
  for (const own of ['Muted text', 'Typing', 'Reply note']) assert.ok(!read.detail.includes(own), own);
});

// A turn whose delivery stayed unknown is read once on its conversation loaded again (`reload`), where the page
// draws the transcript the provider keeps: its own message there is the turn delivered, and neither it nor anything
// after its anchor, with no reply in progress, proves it unsent. Anything less (a reply or a unit after the anchor, a
// busy control, an anchor not drawn, a turn begun on an empty chat, or a page loaded again for any other read) cannot
// tell, and reads unknown.
test('a turn read on its conversation loaded again is unsent only where the transcript shows nothing after its anchor',
  () => {
    const profile = anthropic.contract;
    const row = ([index, role, text]) => claudeRow(index, role,
      role === 'human' ? `<p>${text}</p>` : `<div class="standard-markdown"><p>${text}</p></div>`);
    const page = (rows, extra = '') => Object.assign(pageEnvironment(`<html><body><main>${rows.map(row).join('')}` +
      `${extra}<div contenteditable="true"></div></main></body></html>`, `${profile.providerOrigin}/chat/c`),
    { nowMs: () => 10 * 60_000, loadedAtMs: 9 * 60_000 });
    const reading = { attemptId: 'attempt-reloaded', nativeAttemptAnchor: 'turn-anchor:3', textStart: 'Ask 3.',
      startedAtMs: 1_000 };
    const read = (environment, fields = { reload: true }) =>
      readTurn(profile, environment, turnOf({ ...reading, ...fields }, environment), false);
    const before = [[2, 'human', 'Ask 2.'], [3, 'assistant', 'Answer 2.']];

    const absent = read(page(before));
    assert.equal(absent.state, 'not_sent', 'the transcript shows neither the turn nor a reply after its anchor');
    assert.match(absent.detail, /loaded again shows neither this turn's message nor a reply/);
    assert.equal(read(page([...before, [4, 'human', 'Ask 3.']])).state, 'running', 'its own message: delivered');
    assert.equal(read(page([...before, [4, 'human', 'Ask 3.'], [5, 'assistant', 'Answer 3.']])).state, 'running');
    const cannotTell = [
      ['a reply after the anchor', page([...before, [5, 'assistant', 'Answer 3.']])],
      ['a reply in progress', page(before, '<button data-testid="chat-input-stop">Stop</button>')],
      ['the anchor not drawn', page([[2, 'human', 'Ask 2.']])],
      ['a keyed unit after the anchor, no reply and no busy control', page(before,
        '<div data-testid="transcript-row" data-index="4"><article data-perf-row="human"><p>Uploading.</p></article></div>')],
      // A provider may take a turn and draw or keep it a while later: before the send deadline nothing proves it unsent.
      ['a read 3 s after the turn started', Object.assign(page(before), { nowMs: () => 4_000, loadedAtMs: 3_000 })],
      ['a read a moment before the send deadline', Object.assign(page(before),
        { nowMs: () => 1_000 + SEND_DEADLINE_MS - 1, loadedAtMs: 2_000 })],
    ];
    for (const [label, environment] of cannotTell) assert.equal(read(environment).state, 'unknown', label);
    const atDeadline = Object.assign(page(before), { nowMs: () => 1_000 + SEND_DEADLINE_MS, loadedAtMs: 2_000 });
    assert.equal(read(atDeadline).state, 'not_sent', 'from the send deadline on, the transcript may prove it unsent');
    assert.equal(read(page([]), { reload: true, nativeAttemptAnchor: 'turn-anchor:none' }).state, 'unknown',
      'a turn begun on an empty chat');
    assert.equal(read(page(before), {}).state, 'unknown', 'a page loaded again for any other read');
    const sending = Object.assign(page(before), { loadedAtMs: 0 });
    assert.notEqual(read(sending).state, 'not_sent', 'a page loaded before the turn is no conversation loaded again');
  });

test('a turn followed by more than one reply before the next user message is unreadable', () => {
  const profile = anthropic.contract;
  const page = Object.assign(claudeChat([[0, 'human', 'Ask 1.'], [1, 'assistant', 'Answer 1.'],
    [2, 'assistant', 'Another answer.']]), { nowMs: () => 9_000 });
  const turn = turnOf({ attemptId: 'attempt-two-replies', nativeAttemptAnchor: 'turn-anchor:none', textStart: 'Ask 1.',
    startedAtMs: 1_000 }, page);
  assert.throws(() => readTurn(profile, page, turn, false),
    /more than one reply follows the turn message \(reply 1: unit 1, 9 chars, 0 report frame\(s\); reply 2: unit 2, 15 chars, 0 report frame\(s\)\)/,
    'the failure tells the replies\' units, sizes and report frames apart, never their text');
});

// ChatGPT drew two replies in one turn's unit while a searching answer was written, and keeps both once done.
test('openai: a turn that shows two replies in its unit is running while its page is busy, and until they finish',
  () => {
    const profile = openai.contract;
    const reply = (id, text) => `<div data-conversation-role="assistant" data-chatgpt-selection-message-id="${id}">` +
      `<div data-markdown-text-style><p>${text}</p></div></div>`;
    const page = (busy) => Object.assign(pageEnvironment('<html><body><main><section data-turn-key="request-1">' +
      `<div data-user-message-bubble="true">Ask 1.</div>${reply('m1a', 'Searching.')}${reply('m1b', 'Answer 1.')}` +
      `</section><form>${busy ? '<button aria-label="Stop">Stop</button>' : ''}</form></main></body></html>`,
    `${profile.providerOrigin}/c/c`), { nowMs: () => 9_000 });
    const turn = turnOf({ attemptId: 'attempt-two-running', nativeAttemptAnchor: 'turn-anchor:none', textStart: 'Ask 1.',
      startedAtMs: 1_000 }, page(true));
    assert.equal(readTurn(profile, page(true), turn, false).state, 'running');
    assert.equal(readTurn(profile, page(false), turn, false).state, 'running',
      'two replies in one unit are one answer in parts, which no finished marker ends yet');
  });

// Gemini's Deep Research report is drawn in a panel beside the chat, in a message-content of its own: no chat reply.
test('google: a reply is a model response\'s message content, never the Deep Research panel\'s report', () => {
  const profile = google.contract;
  const environment = chatPage('google', [1], '<chat-window><immersive-panel><deep-research-immersive-panel>' +
    '<message-content><p>The report.</p></message-content></deep-research-immersive-panel></immersive-panel></chat-window>');
  assert.equal(environment.queryAll(profile.controls.response.selector).length, 1);
});

// A report that cites nothing draws no footnote, and its panel lists no source: it is collected as a chat reply's text
// is, with nothing after it.
test('google: a Deep Research report that cites nothing is collected as a reply\'s text is, with no source after ' +
  'it', () => {
  const profile = resolveSurfaceProfile(google.contract, { browserProfileId: 'profile-1', nativeModeId: 'deep_research' });
  const panel = readFileSync(new URL('./fixtures/gemini-research-panel.html', import.meta.url), 'utf8')
    .replace(/<source-footnote\b.*?<\/source-footnote>/gs, '')
    .replace(/<deep-research-source-lists\b.*<\/deep-research-source-lists>/s, '');
  const environment = chatPage('google', [1], `<chat-window><immersive-panel>${panel}</immersive-panel></chat-window>`);
  const [report] = environment.queryAll(`${profile.controls.run.panel} ${profile.controls.run.report}`);
  const collected = collectedText(profile, { element: report });
  assert.equal(collected, collectedText(google.contract, { element: report }), 'read as a chat reply is read');
  assert.ok(collected.endsWith('Each agency reviews its warnings after the season.'), JSON.stringify(collected));
});

// A finished Deep Research run's panel, its markup as Gemini draws it: the report cites its sources by footnotes, each a
// superscript holding no text, numbered by its data-turn-source-index, and below the report the panel lists the sources
// used in it, which those numbers count from 1, each by its site's name and its title, or its site's name alone, and,
// collapsed, the sources read but not used.
test('google: a collected Deep Research report keeps each footnote as its number where the page draws it, and the ' +
  'sources the report used, each by that number with its title, where it shows one, and its link', () => {
  const profile = resolveSurfaceProfile(google.contract, { browserProfileId: 'profile-1', nativeModeId: 'deep_research' });
  const panel = readFileSync(new URL('./fixtures/gemini-research-panel.html', import.meta.url), 'utf8');
  const environment = chatPage('google', [1], `<chat-window><immersive-panel>${panel}</immersive-panel></chat-window>`);
  const [report] = environment.queryAll(`${profile.controls.run.panel} ${profile.controls.run.report}`);
  const collected = collectedText(profile, { element: report });
  assert.deepEqual(collected.match(/\[\d+\]/g), ['[1]', '[3]', '[2]', '[3]', '[1]', '[2]', '[3]', '[4]'], collected);
  for (const cited of ['its regional threshold[1]. A watch', 'three days ahead[3], and',
    '32.0^\\circ\\text{C} on the day\'s maximum T_1[2].', 'Three days[3]']) {
    assert.ok(collected.includes(cited), `${cited} in ${JSON.stringify(collected)}`);
  }
  assert.ok(collected.endsWith('Each agency reviews its warnings after the season.\n\n' +
    '[1] Regional Warning Criteria - Weather Service https://www.weather.example/criteria\n' +
    '[2] Heat-Health Alert Thresholds https://health.example/heat-alerts\n' +
    '[3] Watch, Warning and Advisory Lead Times https://www.weather.example/watch-warning\n' +
    '[4] https://climate.example/heat-index-notes'), JSON.stringify(collected));
  assert.ok(!collected.includes('news.example'), 'a source read but not used is no source of the report');
});

// A used source's title is the text of a web page's title, which the panel may draw with line breaks and padding in it:
// the report still ends with a line per source, the title's white space read as one space.
test('google: a used source whose title the panel draws over two lines stays one line of the collected report', () => {
  const profile = resolveSurfaceProfile(google.contract, { browserProfileId: 'profile-1', nativeModeId: 'deep_research' });
  const panel = readFileSync(new URL('./fixtures/gemini-research-panel.html', import.meta.url), 'utf8')
    .replace('>Heat-Health Alert Thresholds<', '>\n  Heat-Health Alert\n  Thresholds\n<');
  const environment = chatPage('google', [1], `<chat-window><immersive-panel>${panel}</immersive-panel></chat-window>`);
  const [report] = environment.queryAll(`${profile.controls.run.panel} ${profile.controls.run.report}`);
  const collected = collectedText(profile, { element: report });
  assert.ok(collected.split('\n').includes('[2] Heat-Health Alert Thresholds https://health.example/heat-alerts'),
    JSON.stringify(collected));
});

// Seen live 2026-12-01: a run sent with a file attached cites that file as its first source ("DeepSeek's reply supplies
// three numbers[1]"), and its web sources count on from 2, so the report's numbers count every source the panel lists,
// not only those with a link. Which element the panel draws a file in is not on any kept page: here an entry of its own
// in the list, holding the file's name and no link.
test('google: a source the panel lists with no link, as a file attached to the run, keeps its number, and the ' +
  'sources after it keep theirs', () => {
  const profile = resolveSurfaceProfile(google.contract, { browserProfileId: 'profile-1', nativeModeId: 'deep_research' });
  const footnote = (n) => '<span><response-element class="no-md"><source-footnote><sup class="superscript" ' +
    `data-turn-source-index="${n}"></sup></source-footnote></response-element></span>`;
  const web = (href, title) => `<browse-web-item><a href="${href}"><div class="title-container">` +
    `<div data-test-id="domain-name">${new URL(href).hostname}</div>` +
    `<div data-test-id="sub-title">${title}</div></div></a></browse-web-item>`;
  const panel = '<deep-research-immersive-panel><message-content><div class="markdown">' +
    `<p><span>DeepSeek's reply supplies three numbers: 101, 103, and 107</span>${footnote(1)}<span>.</span></p>` +
    `<p><span>They are the 26th, 27th and 28th primes</span>${footnote(2)}<span>, by the definition</span>` +
    `${footnote(3)}<span>.</span></p></div></message-content><deep-research-source-lists>` +
    '<div class="source-list used-sources"><source-entry><div class="title-container">' +
    '<div data-test-id="sub-title">step-1-e50aa9c6.md</div></div></source-entry>' +
    `${web('https://oeis.org/A000040/list', 'A000040 - OEIS')}` +
    `${web('https://mathworld.wolfram.com/PrimeNumber.html', 'Prime Number -- from Wolfram MathWorld')}` +
    '</div></deep-research-source-lists></deep-research-immersive-panel>';
  const environment = chatPage('google', [1], `<chat-window><immersive-panel>${panel}</immersive-panel></chat-window>`);
  const [report] = environment.queryAll(`${profile.controls.run.panel} ${profile.controls.run.report}`);
  const collected = collectedText(profile, { element: report });
  assert.ok(collected.endsWith('by the definition[3].\n\n[1] step-1-e50aa9c6.md\n' +
    '[2] A000040 - OEIS https://oeis.org/A000040/list\n' +
    '[3] Prime Number -- from Wolfram MathWorld https://mathworld.wolfram.com/PrimeNumber.html'), collected);
  // An entry that shows no title is named by the text it shows.
  const untitled = panel.replace('<div data-test-id="sub-title">step-1-e50aa9c6.md</div>',
    '<span>step-1-e50aa9c6.md</span> <span>PDF</span>');
  const page = chatPage('google', [1], `<chat-window><immersive-panel>${untitled}</immersive-panel></chat-window>`);
  const [shown] = page.queryAll(`${profile.controls.run.panel} ${profile.controls.run.report}`);
  assert.ok(collectedText(profile, { element: shown }).includes('\n\n[1] step-1-e50aa9c6.md PDF\n[2] A000040'));
});

// A report's code block is drawn under its header, its language label and its buttons, as Gemini's reports draw it in a
// response element of its own, and the collected report leaves the header out. A footnote after the block is placed by
// where the page draws it: in a paragraph with text after it, and ending a table cell.
test('google: a footnote after a code block in a Deep Research report keeps its place, the block\'s header left out',
  () => {
    const profile = resolveSurfaceProfile(google.contract, { browserProfileId: 'profile-1', nativeModeId: 'deep_research' });
    const footnote = (n) => '<span><response-element class="no-md"><source-footnote><sup class="superscript" ' +
      `data-turn-source-index="${n}"></sup></source-footnote></response-element></span>`;
    const source = (href, title) => `<a href="${href}"><div data-test-id="sub-title">${title}</div></a>`;
    const panel = '<deep-research-immersive-panel><message-content><div class="markdown">' +
      '<p><span>The check runs as follows.</span></p><response-element class="no-md md-has-block-component">' +
      '<code-block><div class="code-block"><div class="code-block-decoration header-formatted"><span>Python</span>' +
      '<div class="buttons"><button aria-label="Download code"></button><button aria-label="Copy code"></button></div>' +
      '</div><pre><code>alert = forecast &gt; threshold</code></pre></div></code-block></response-element>' +
      `<p><span>A watch comes first</span>${footnote(1)}<span>, and a warning follows.</span></p>` +
      `<table><tbody><tr><td><p><span>Three days</span>${footnote(2)}</p></td></tr></tbody></table></div>` +
      '</message-content><deep-research-source-lists><div class="source-list used-sources">' +
      `${source('https://www.weather.example/watch', 'Watch Lead Times')}` +
      `${source('https://health.example/heat', 'Heat Alerts')}</div></deep-research-source-lists>` +
      '</deep-research-immersive-panel>';
    const environment = chatPage('google', [1], `<chat-window><immersive-panel>${panel}</immersive-panel></chat-window>`);
    const [report] = environment.queryAll(`${profile.controls.run.panel} ${profile.controls.run.report}`);
    assert.equal(collectedText(profile, { element: report }), 'The check runs as follows.\n\n' +
      '```\nalert = forecast > threshold\n```\n\nA watch comes first[1], and a warning follows.\n\n' +
      '| Three days[2] |\n| --- |\n\n' +
      '[1] Watch Lead Times https://www.weather.example/watch\n[2] Heat Alerts https://health.example/heat');
  });

// Seen 2026-12-03: a Gemini reply to a turn with four attached files draws the files' chip at the end of its
// last paragraph, as the batch read it in the owner's Chrome (classes, styles and long labels dropped; the chip's own
// text kept). It carries no mark; the collected reply leaves it out.
test('google: the chip of a reply\'s files at its last paragraph\'s end is no part of the collected reply', () => {
  const profile = resolveSurfaceProfile(google.contract, { browserProfileId: 'profile-1', nativeModeId: 'chat' });
  const chip = '<sources-carousel-inline><source-inline-chip><div><button cdkoverlayorigin="" aria-label="Sources" ' +
    'aria-expanded="false" aria-haspopup="dialog" data-hveid="3"><div dir="auto" class="source-label-container ' +
    'gds-body-s"><span class="source-title">plan-alder.md</span><span class="source-count">+ 3</span></div></button>' +
    '</div></source-inline-chip></sources-carousel-inline>';
  const environment = chatPage('google', [1], '<model-response><message-content><div class="markdown">' +
    '<p dir="ltr">plan-alder.md: A raised-bed garden.</p>' +
    `<p dir="ltr" data-path-to-node="0">plan-dogwood.md: A shade garden.${chip}</p></div></message-content>` +
    '</model-response>');
  const [reply] = environment.queryAll(profile.controls.response.selector).slice(-1);
  assert.equal(collectedText(profile, { element: reply }),
    'plan-alder.md: A raised-bed garden.\n\nplan-dogwood.md: A shade garden.');
});

// Claude's row index is the one key of its rows: a reply is known by the key of the row it is drawn in.
test('anthropic: a reply is known by its row\'s index, the key of its unit', () => {
  const profile = anthropic.contract;
  const answered = Object.assign(claudeChat([[0, 'human', 'Ask 1.'], [1, 'assistant', 'Answer 1.']]), { nowMs: () => 9_000 });
  const turn = turnOf({ attemptId: 'attempt-row', nativeAttemptAnchor: 'turn-anchor:none', textStart: 'Ask 1.',
    startedAtMs: 1_000 }, answered);
  assert.equal(readTurn(profile, answered, turn, false).response.responseId, '1');
  assert.equal(profile.controls.turnUnit.key, 'data-index');
});

// Seen 2026-11-30 in kimi.com: a file set on Kimi's file input is drawn as a card in the attachment list above its
// editor, named by its stem alone, with a status line; a card whose upload failed takes the class error and reads
// "Upload failed". A failed card does not show its file attached.
test('moonshot: a file Kimi shows by its stem on a card is attached, and one on a card whose upload failed is not',
  async () => {
    const card = (state, status) => `<div class="file-card-container normal${state}"><img class="file-card-icon">` +
      '<div class="file-card-info"><p class="file-card-info-name">step-1-94f6a638</p>' +
      `<div class="file-card-info-status${state}">${status}</div></div>` +
      '<div class="file-card-delete toggle-icon"><div class="delete-icon"></div></div></div>';
    for (const [state, status, attached] of [['', '', true], [' error', 'Upload failed', false]]) {
      const environment = pageEnvironment('<div class="chat-editor" data-testid="chat-editor">' +
        '<div class="chat-editor-content"><div class="editor-top-area"><div class="chat-editor-attachment-area" ' +
        'data-testid="input-attachment-list"></div></div><div class="chat-editor-input-wrap"><div class="chat-input">' +
        '<div class="chat-input-editor" contenteditable="true" data-lexical-editor="true" role="textbox"></div>' +
        '</div></div></div></div>', 'https://www.kimi.com/');
      let now = 0;
      environment.nowMs = () => now;
      environment.wait = async (ms) => { now += ms; };
      const [list] = environment.queryAll('[data-testid="input-attachment-list"]');
      environment.drop = async () => {
        list.innerHTML = `<div class="carousel-container"><div class="carousel-scroll">${card(state, status)}</div></div>`;
        return ['dragenter', 'dragover', 'drop'];
      };
      const attaching = attachFiles(moonshot.contract, environment,
        [{ name: 'step-1-94f6a638.md', path: '/w/.native-ai/tasks/t/attached-1/step-1-94f6a638.md' }], 'request-1');
      if (attached) await attaching;
      else await assert.rejects(attaching, /the page does not show step-1-94f6a638\.md attached .*Upload failed/);
    }
  });

/** A kimi.com new-chat composer with its attachment list, as seen 2026-11-30; `drop` draws what the drop leaves. */
function kimiAttachPage(drop) {
  const environment = pageEnvironment('<div class="chat-editor" data-testid="chat-editor">' +
    '<div class="chat-editor-content"><div class="editor-top-area"><div class="chat-editor-attachment-area" ' +
    'data-testid="input-attachment-list"></div></div><div class="chat-editor-input-wrap"><div class="chat-input">' +
    '<div class="chat-input-editor" contenteditable="true" data-lexical-editor="true" role="textbox"></div>' +
    '</div></div></div></div>', 'https://www.kimi.com/');
  let now = 0;
  environment.nowMs = () => now;
  environment.wait = async (ms) => { now += ms; };
  const [list] = environment.queryAll('[data-testid="input-attachment-list"]');
  const [composer] = environment.queryAll('.chat-input-editor');
  environment.drop = async () => {
    drop({ list, composer });
    return ['dragenter', 'dragover', 'drop'];
  };
  return environment;
}

const kimiCard = (stem, state = '', status = '') => `<div class="file-card-container normal${state}">` +
  `<div class="file-card-info"><p class="file-card-info-name">${stem}</p>` +
  `<div class="file-card-info-status${state}">${status}</div></div></div>`;
const attachedAt = (name) => ({ name, path: `/w/.native-ai/tasks/t/attached-1/${name}` });

// Found by independent verification, 2026-11-30: the elements that hold the composer, or a failed card, read the
// same whole text as what they hold, so a name the page writes into the composer, or a failed card whose status line
// is empty, counted through them. A page shows a file attached only by the innermost element that names it.
test('moonshot: a name only the composer holds, or only a failed card shows, never shows a file attached through ' +
  'the elements that hold them', async () => {
    for (const [what, drop] of [
      ['the composer', ({ composer }) => { composer.innerHTML = '<p>step-1-94f6a638</p>'; }],
      ['the composer, whole', ({ composer }) => { composer.innerHTML = '<p>step-1-94f6a638.md</p>'; }],
      ['a failed card with no status', ({ list }) => { list.innerHTML = kimiCard('step-1-94f6a638', ' error'); }],
    ]) {
      const environment = kimiAttachPage(drop);
      await assert.rejects(attachFiles(moonshot.contract, environment, [attachedAt('step-1-94f6a638.md')], 'r1'),
        /the page does not show step-1-94f6a638\.md attached/, what);
    }
  });

// Found by independent verification, 2026-11-30: a turn may attach two files that share a stem (README.md and
// README.txt are unique names); one card naming that stem does not show both.
test('moonshot: one card naming a stem two of a turn\'s files share does not show both attached', async () => {
  const environment = kimiAttachPage(({ list }) => { list.innerHTML = kimiCard('README'); });
  await assert.rejects(
    attachFiles(moonshot.contract, environment, [attachedAt('README.md'), attachedAt('README.txt')], 'r1'),
    /the page does not show README\.md, README\.txt attached/);
});

// Seen 2026-12-05 in kimi.ai: a new chat restored the account's last draft, the brief of a turn taken back and its
// file cards, one of them an earlier task's step result, and each new chat sent them again with its own files. A new
// chat's files go by their cards' remove controls (the card markup of 2026-11-30), a failed card's too; the draft's
// text is left for the turn's write to replace (see composerHolds).
test('moonshot: a new chat removes every file card the page restored from its last draft, and fails while one stays',
  async () => {
    const restored = (removes) => {
      const environment = kimiAttachPage(() => {});
      const [list] = environment.queryAll('[data-testid="input-attachment-list"]');
      const card = (stem, state = '') => kimiCard(stem, state).replace(/<\/div>$/,
        '<div class="file-card-delete toggle-icon"><div class="delete-icon"></div></div></div>');
      list.innerHTML = '<div class="carousel-container"><div class="carousel-scroll">' +
        card('step-1-caee165b') + card('plan-alder') + card('plan-birch', ' error') + '</div></div>';
      for (const remove of environment.queryAll('.file-card-delete')) {
        remove.addEventListener('click', () => { if (removes) remove.closest('.file-card-container').remove(); });
      }
      const [composer] = environment.queryAll('.chat-input-editor');
      composer.innerHTML = '<p>A brief taken back.</p>';
      return environment;
    };
    const cleared = restored(true);
    await emptyComposer(moonshot.contract, cleared);
    assert.equal(cleared.queryAll('.file-card-container').length, 0, 'every card is removed, the failed one too');
    assert.deepEqual(cleared.trusted.inputs.filter(({ kind }) => kind === 'press')
      .map(({ target }) => target.className), Array(3).fill('file-card-delete toggle-icon'),
    'each card is removed by a trusted press of its own remove control');

    await assert.rejects(emptyComposer(moonshot.contract, restored(false)),
      /^Error: the new chat keeps 3 files from its last draft \(/);
  });

// Seen 2026-12-05 on each provider's new chat with a placeholder file attached: its card and remove control as drawn,
// the four whose control takes no pointer until the card is under it marked `gated`. Each contract's remove control finds that card's
// control and nothing on the empty new chat, and a create's emptying removes the card by a trusted press.
const RESTORED_FILE_CARDS = {
  openai: { gated: true, html: '<form><div data-composer-body=""><div data-composer-attachments="" ' +
    'data-visible-attachments=""><div><span><span><span><span></span></span><span><span>notes.md</span></span>' +
    '<span></span><button type="button" aria-label="notes.md"></button></span>' +
    '<button type="button" aria-label="Remove notes.md"></button></span></div></div>' +
    '<div class="ProseMirror" contenteditable="true" role="textbox"></div></div>' +
    // Work's tool pill, picked from +, is itself a "Remove <tool>" button and no file.
    '<div data-composer-leading-controls="true"><div><button type="button" aria-label="Add files and more"></button>' +
    '</div><div></div><button type="button" aria-label="Remove Web search"><span></span><span>Web search</span>' +
    '</button></div></form>' },
  anthropic: { html: '<div data-cds="MessageAttachments" data-cds-composer-attachments-row=""><div tabindex="-1" ' +
    'data-cds="MessageAttachmentsFile" data-testid="file-thumbnail" data-cds-attachment=""><div data-cds="Card" ' +
    'data-size="xs"><span></span><div data-cds-card-body=""><span data-cds="CardLink" role="button" tabindex="0">' +
    '<span>notes.md</span></span></div></div><button type="button" aria-label="Remove notes.md" ' +
    'data-cds-attachment-remove=""><span data-cds="Icon"></span></button></div></div>' },
  google: { gated: true, html: '<uploader-file-preview class="file-preview-chip"><div class="file-preview-container">' +
    '<gem-attachment class="gem-attachment gem-attachment-tile"><mat-basic-chip class="mat-mdc-chip"><span ' +
    'class="gem-attachment-content"><span>notes</span><gem-icon-button class="gem-attachment-close-button">' +
    '<button class="mdc-icon-button" aria-label="close notes"><mat-icon></mat-icon></button></gem-icon-button>' +
    '</span></mat-basic-chip></gem-attachment></div></uploader-file-preview>' },
  xai: { html: '<div role="region" aria-label="Attachments" data-horizontal-scroll-viewport=""><div role="presentation">' +
    '<div><div data-attachment="" data-state="ready" data-variant="file"><span aria-hidden="true"></span>' +
    '<span>notes.md</span>' +
    '<button aria-label="Open notes.md"></button><button aria-label="Remove notes.md"></button></div></div></div></div>' },
  moonshot: { gated: true, html: '<div data-testid="input-attachment-list"><div class="file-card-container normal">' +
    '<img class="file-card-icon"><div class="file-card-info"><p class="file-card-info-name">notes</p>' +
    '<div class="file-card-info-status"></div></div><div class="file-card-delete toggle-icon"><div class="delete-icon">' +
    '</div></div></div></div>' },
  zhipu: { gated: true, html: '<div class="overflow-hidden relative"><div class="_upload-files-scope chip-scroll">' +
    '<div class="group relative"><button type="button" data-slot="button"><div>notes.md</div><div><span>MD</span>' +
    '</div></button><div class="absolute -top-2 -right-2 z-10"><button type="button" aria-label="Remove file">' +
    '</button></div></div></div></div>' },
  deepseek: { html: '<div class="ds-animated-size-item"><div class="_25c7358" tabindex="0"><div class="cd314545">' +
    '<div class="_1c3b90b"></div><div class="_158cea4"><div>notes.md</div><div>MD 1KB</div></div>' +
    '<div class="_8402d8c" tabindex="0"><div class="ds-icon"></div><div class="ds-focus-ring"></div></div></div>' +
    '<div class="ds-focus-ring"></div></div></div>' +
    // A sidebar row as drawn, its "…" control shown under the pointer or while selected, which no remove control is.
    '<nav><div><a tabindex="0" href="/a/chat/s/1"><div>A chat</div><div></div><div><div tabindex="0" role="button">' +
    '<div></div><div><div class="ds-icon"></div></div></div></div></a></div></nav>' },
};

for (const [providerId, { gated, html }] of Object.entries(RESTORED_FILE_CARDS)) {
  test(`${providerId}: a new chat's restored file card goes by a trusted press of its own remove control` +
    `${gated ? ', hovered first' : ''}`, async () => {
      const { contract } = PROVIDER_CONTRACTS.find((entry) => entry.providerId === providerId);
      const environment = pageEnvironment(`<html><body>${html}</body></html>`, contract.newChatUrl);
      let now = 0;
      environment.nowMs = () => now;
      environment.wait = async (ms) => { now += ms; };
      const named = () => environment.queryAll('body *').filter((element) =>
        [...element.childNodes].some((node) => node.nodeType === 3 && /^notes/.test(node.textContent)));
      const [name] = named();
      const removes = environment.queryAll(contract.controls.attachmentRemove);
      assert.equal(removes.length, 1, 'one remove control, the card\'s own');
      const [remove] = removes;
      // The card: the innermost element holding both the file's name and the remove control.
      let holder = remove.parentElement;
      while (!holder.contains(name)) holder = holder.parentElement;
      let hovered = !gated;
      holder.addEventListener('mouseover', () => { hovered = true; });
      const hitTest = environment.elementFromPoint;
      environment.elementFromPoint = (x, y) => {
        const hit = hitTest(x, y);
        return !hovered && hit && remove.contains(hit) ? holder : hit;
      };
      remove.addEventListener('click', () => holder.remove());
      await emptyComposer(contract, environment);
      assert.deepEqual(named(), [], 'the card is gone');
      assert.deepEqual(environment.trusted.pressed(), [remove]);
      holder.remove();
      assert.equal(environment.queryAll(contract.controls.attachmentRemove).length, 0,
        'nothing else on the page is a remove control');
    });
}

test('xai: a reply drawn in the 2026-12 layout, its answer under data-response-markdown, reads completed', () => {
  // Grok's markup on 2026-12-01 (a finished reply, read once, text replaced): the answer sits in a
  // [data-response-markdown] block with no .response-content-markdown, so the reply read as empty and its turn stayed
  // running although the page had finished it.
  const html = '<html><body><main>' +
    '<div data-plane-row="gateway:u1"><div id="response-u1" data-user-message-row>Ask 1.</div></div>' +
    '<div data-plane-row="gateway:r1"><div id="response-r1">' +
    '<div dir="auto" role="article" data-testid="assistant-message" data-message-bubble="">' +
    '<h2 dir="auto" data-no-copy="true">Grok</h2>' +
    '<div data-testid="conversation-trace-slot" data-trace-slot=""></div>' +
    '<div><div><div data-response-markdown="true"><div data-streamdown-chat-markdown=""><div>' +
    '<div data-markdown-row=""><div><p dir="auto">Answer 1, first part.<br>Second part.</p></div>' +
    '<span hidden=""></span></div></div></div></div></div></div>' +
    '<section data-pdf-exclude="true"><div></div></section></div>' +
    '<div data-testid="response-footer-actions"><div role="toolbar" aria-label="Response actions">' +
    '<button type="button" aria-label="Copy response"></button></div></div>' +
    '</div></div></main></body></html>';
  const profile = xai.contract;
  const page = pageEnvironment(html, `${profile.providerOrigin}/c/c`);
  const turn = turnOf({ attemptId: 'grok-2026-12', nativeAttemptAnchor: 'turn-anchor:none',
    textStart: 'Ask 1.', startedAtMs: 1000 }, page);
  const read = readTurn(profile, page, turn, false);
  assert.equal(read.state, 'completed', read.detail);
  assert.match(collectedText(profile, read.response), /Answer 1, first part\.\s*Second part\./);
  assert.doesNotMatch(collectedText(profile, read.response), /Grok/, 'the screen-reader heading is no part of it');
});
