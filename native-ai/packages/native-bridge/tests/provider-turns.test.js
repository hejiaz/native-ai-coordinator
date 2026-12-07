import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runContentOperation } from '../extension/content-operations.js';
import { uniqueControl } from '../extension/page-reading.js';
import { PROVIDER_CONTRACTS } from '../extension/provider-contracts.js';
import { TURN_NOT_SENT } from '../extension/protocol-contract.js';
import { resolveSurfaceProfile } from '../extension/surface-contract.js';
import { finishProviderResponse, turnRecords } from './content-fixture.js';
import { pageEnvironment } from './page-environment.js';

// One first turn on a new chat, run on each provider's own contract over the markup its signed-in page shows: the
// page mints the conversation on Send, and a reply completes only with its own terminal footer. The test finds the
// page's composer, Send and transcript by attributes of its own, and the extension by the contract alone, so a contract
// that drifts from the page fails here.

const contract = (providerId) => PROVIDER_CONTRACTS.find((entry) => entry.providerId === providerId).contract;
/** A first turn's reply on claude.ai: the assistant row after the user's, numbered by its place in the chat. */
const claudeReply = (html) => '<div data-testid="transcript-row" data-index="1"><article data-perf-row="assistant">' +
  `<div data-testid="assistant-message">${html}</div></article></div>`;
const toggle = (name) => `<div class="ds-toggle-button" aria-pressed="false"><span>${name}</span></div>`;
const PAGES = {
  openai: {
    accountId: 'Owner Name',
    mode: 'chat',
    // A first turn shows a placeholder of the page's own for about a second before the conversation's id.
    placeholder: 'https://chatgpt.com/c/local-chatgpt%3A640c8ded-8015-4922-886e-8a8ecbf0671a',
    minted: 'https://chatgpt.com/c/00000000-0000-4000-8000-000000000001',
    // Another editor and another form's submit button sit outside the composer form.
    html: '<button data-testid="workspace-switcher-trigger"><span>Owner Name</span><span>Plus</span></button>' +
      '<div class="ProseMirror" contenteditable="true"></div>' +
      '<form role="search"><button type="submit" aria-label="Search">Search</button></form>' +
      '<main><div data-fixture="transcript"></div></main>' +
      '<form><div role="group" aria-label="Composer mode"><button aria-pressed="true">Chat</button>' +
      '<button aria-pressed="false">Work</button></div>' +
      '<div data-fixture="composer" class="ProseMirror" contenteditable="true" role="textbox"></div>' +
      '<button type="button" aria-label="Dictate">Dictate</button>' +
      '<button data-fixture="send" type="submit" aria-label="Send">Send</button></form>',
    userTurn: (text) => `<div data-turn-key="1"><div data-user-message-bubble="true">${text}</div></div>`,
    reply: (text) => '<div data-turn-key="2"><div data-chatgpt-selection-message-id="m-1"><div data-markdown-text-style>' +
      `<p>${text}</p></div></div></div>`,
  },
  anthropic: {
    accountId: 'Owner',
    mode: 'cowork',
    minted: 'https://claude.ai/chat/0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9',
    html: '<button data-testid="user-menu-button"><span aria-label="Owner"></span></button>' +
      '<main><div data-fixture="transcript"></div><div data-fixture="composer" contenteditable="true"></div>' +
      '<button data-fixture="send" aria-label="Send message">Send</button></main>',
    userTurn: (text) => `<div data-testid="user-message"><p>${text}</p></div>`,
    reply: (text) => claudeReply(`<div class="standard-markdown"><p>${text}</p></div>`),
  },
  google: {
    accountId: 'owner@example.com',
    mode: 'chat',
    minted: 'https://gemini.google.com/app/1a2b3c4d5e6f',
    html: '<a gem-open-account-menu aria-label="Google Account: Owner (owner@example.com)"></a>' +
      '<button aria-label="Open mode picker, currently Fast">Fast</button>' +
      '<chat-window><div data-fixture="transcript"></div></chat-window>' +
      '<rich-textarea><div data-fixture="composer" class="ql-editor" contenteditable="true"></div></rich-textarea>' +
      '<button data-fixture="send" aria-label="Send message">Send</button>',
    userTurn: (text) => `<user-query><div class="query-text">${text}</div></user-query>`,
    reply: (text) => `<div class="conversation-container" id="reply-1"><model-response><message-content><p>${text}</p>` +
      '</message-content></model-response></div>',
  },
  xai: {
    accountId: '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0',
    mode: 'chat',
    minted: 'https://grok.com/c/0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9',
    html: '<img src="https://assets.grok.com/users/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0/profile.png">' +
      '<button aria-label="Model: Grok 4 Fast">Grok 4 Fast</button>' +
      '<main><div data-fixture="transcript"></div><div data-fixture="composer" contenteditable="true"></div>' +
      '<button data-fixture="send" type="submit">Send</button></main>',
    userTurn: (text) => `<div data-plane-row="gateway:user-1"><div id="response-user-1" data-user-message-row>${text}</div></div>`,
    reply: (text) => '<div data-plane-row="gateway:reply-1"><div id="response-reply-1">' +
      `<div data-testid="assistant-message"><div class="response-content-markdown"><p>${text}</p></div></div></div></div>`,
  },
  moonshot: {
    accountId: 'Owner Name',
    mode: 'chat',
    // A first turn shows a provisional id until its reply begins, then the chat's final id, a hex UUID.
    placeholder: 'https://www.kimi.ai/chat/d3k1m2n3-o4p5-q6r7-s8t9-u0v1w2x3y4z5',
    minted: 'https://www.kimi.ai/chat/11111111-2222-4333-8444-555555555555',
    html: '<div class="user-area"><button data-testid="sidebar-user-menu-trigger">' +
      '<span class="user-name">Owner Name</span></button></div>' +
      '<div data-fixture="transcript"></div>' +
      '<div data-fixture="composer" class="chat-input-editor" contenteditable="true"></div>' +
      '<div data-fixture="send" class="send-button-container"></div>',
    userTurn: (text) => '<div class="chat-content-item chat-content-item-user">' +
      `<div class="user-content">${text}</div></div>`,
    reply: (text) => '<div class="chat-content-item chat-content-item-assistant" data-archer-id="reply-1"><div class="markdown-container">' +
      `<div class="markdown"><p>${text}</p></div></div></div>`,
  },
  zhipu: {
    accountId: 'ACg8ocJ0123456789abcdef',
    mode: 'chat',
    minted: 'https://chat.z.ai/c/0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9',
    html: '<img alt="User profile" src="https://lh3.googleusercontent.com/a/ACg8ocJ0123456789abcdef=s96-c">' +
      '<div data-fixture="transcript"></div><textarea id="chat-input" data-fixture="composer"></textarea>' +
      '<button data-fixture="send" type="submit" class="sendMessageButton">Send</button>',
    userTurn: (text) => `<div class="user-message"><div class="markdown-prose">${text}</div></div>`,
    reply: (text) => `<div id="message-reply-1"><div class="chat-assistant"><div class="markdown-prose"><p>${text}</p></div></div></div>`,
  },
  deepseek: {
    accountId: 'abCd1e2FghIjKl_MnOpQRs-t',
    mode: 'chat',
    minted: 'https://chat.deepseek.com/a/chat/s/0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9',
    // Send shows disabled by its class alone until the composer holds text; a press on it then starts nothing. Another
    // filled button, which is not a circle, sits beside it.
    disabledClass: 'ds-button--disabled',
    html: '<img src="https://static.deepseek.com/user-avatar/abCd1e2FghIjKl_MnOpQRs-t">' +
      '<div class="ds-virtual-list"><div data-fixture="transcript"></div></div>' +
      '<textarea data-fixture="composer"></textarea>' +
      `${toggle('DeepThink')}${toggle('Search')}<input type="file">` +
      '<div role="button" class="ds-button ds-button--primary ds-button--filled ds-button--capsule"></div>' +
      '<div data-fixture="send" role="button" class="ds-button ds-button--primary ds-button--filled ' +
      'ds-button--circle ds-button--disabled"></div>',
    userTurn: (text) => `<div class="ds-message"><div class="ds-collapsible-text">${text}</div></div>`,
    reply: (text) => '<div data-virtual-list-item-key="reply-1"><div class="ds-message"><div class="ds-markdown ds-assistant-message-main-content">' +
      `<p class="ds-markdown-paragraph">${text}</p></div></div></div>`,
  },
};

/** The provider's page on its new-chat URL; Send takes the composer's text into the transcript and mints the chat. */
function providerPage(providerId, { page = PAGES[providerId] } = {}) {
  const profile = resolveSurfaceProfile(contract(providerId),
    { browserProfileId: 'profile-1', nativeModeId: page.mode });
  const environment = pageEnvironment(`<html><body>${page.html}</body></html>`, profile.newChatUrl);
  const document = environment.documentElement.ownerDocument;
  let nowMs = 1_000;
  const transcript = document.querySelector('[data-fixture="transcript"]');
  Object.assign(environment, {
    visibilityState: 'visible',
    nowMs: () => nowMs,
    wait: async (ms) => { nowMs += ms; },
    createEvent: (type) => new document.defaultView.Event(type, { bubbles: true }),
    // A mention the editor holds (chatgpt.com's Deep research) is kept, as the page's own typing keeps it.
    insertText: (element, text) => { keepMentions(element, () => { element.textContent = text; }); return true; },
  });
  const composer = document.querySelector('[data-fixture="composer"]');
  const send = document.querySelector('[data-fixture="send"]');
  const field = 'value' in composer ? 'value' : 'textContent';
  if (page.disabledClass) {
    composer.addEventListener('input', () => {
      const classes = send.getAttribute('class').split(' ').filter((name) => name !== page.disabledClass);
      send.setAttribute('class', [...classes, ...composer[field] ? [] : [page.disabledClass]].join(' '));
    });
  }
  const render = (html) => { transcript.insertAdjacentHTML('beforeend', html); };
  send.click = () => {
    if (page.disabledClass && send.getAttribute('class').includes(page.disabledClass)) return;
    send.clicks = (send.clicks ?? 0) + 1;
    render(page.userTurn(composer[field]));
    keepMentions(composer, () => { composer[field] = ''; });
    environment.href = page.placeholder ?? page.minted;
  };
  return {
    page, profile, environment, render, send,
    reply: (text) => render(page.reply(text)),
    quiet: () => { nowMs += 5_000; },
    finish: () => finishProviderResponse(providerId, profile, environment),
  };
}

/** Runs `change` on an editor's contents, then puts back the non-editable mentions it held, first. */
function keepMentions(element, change) {
  const mentions = [...element.querySelectorAll?.('[contenteditable="false"]') ?? []];
  change();
  element.prepend?.(...mentions);
}

/** The operations of a first turn on a provider's new chat; `run` answers each operation's response. */
function firstTurn(providerId, options) {
  const opened = providerPage(providerId, options);
  const { page, profile, environment } = opened;
  const binding = {
    surfaceKey: {
      providerId, accountBindingId: `account-binding-${providerId}`, nativeModeId: page.mode,
      modelId: 'provider_default', effortId: 'provider_default',
    },
    providerOrigin: profile.providerOrigin, browserProfileId: 'profile-1', accountId: page.accountId,
    browserTargetId: 'tab:7',
  };
  const sent = turnRecords();
  const run = (operation, payload, sentBinding = { ...binding, conversationLocator: page.minted }) => {
    const request = sent({ requestId: `request-${operation}`, operation, binding: sentBinding, payload }, environment);
    return runContentOperation(request, profile, environment);
  };
  const create = { mode: 'create' };
  return { ...opened, binding, run, create };
}

/** A first turn sent on the provider's new chat; `run` then reads the chat the page minted for it. */
async function sentTurn(providerId, options) {
  const turn = firstTurn(providerId, options);
  const { binding, create } = turn;
  const run = async (operation, payload, sentBinding) => {
    const response = await turn.run(operation, payload, sentBinding);
    assert.equal(response.status, 'ok', `${operation}: ${response.detail}`);
    return response;
  };
  await run('create_or_attach', create, binding);
  const attemptId = 'attempt-1';
  const prepared = await run('prepare', { attemptId }, binding);
  await run('submit', { attemptId, text: 'Say hello.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor },
    binding);
  const observed = await run('observe', { attemptId }, binding);
  return { ...turn, run, raw: turn.run, sent: observed, attemptId };
}

// A completed Grok turn draws keyed rows with these user/assistant markers, without items-end/start. The composer
// accepts the message either way, so a user selector that misses these markers reads a sent turn as unsent.
test('xai: native keyed markers acknowledge one send and collect its complete JSON without the code label',
  async () => {
    const code = '{\n  "kind": "send",\n  "steps": [{ "to": "openai/work", "instruction": "Add 12 + 7 + 5." }]\n}';
    const page = {
      ...PAGES.xai,
      userTurn: (text) => '<div data-plane-row="gateway:user-1"><div id="response-user-1" ' +
        `data-user-message-row><h2 data-no-copy="true">You</h2><div>${text}</div></div></div>`,
      reply: (text) => '<div data-plane-row="gateway:reply-1"><div id="response-reply-1">' +
        '<div role="article" data-testid="assistant-message"><h2 data-no-copy="true">Grok</h2>' +
        '<div class="response-content-markdown"><div data-markdown-row><div data-markdown-code data-code-card>' +
        `<div><bdi>JSON</bdi><button aria-label="Copy code"></button></div><pre><code>${text}</code></pre>` +
        '</div></div></div></div></div></div>',
    };
    const current = await sentTurn('xai', { page });
    assert.equal(current.sent.value.state, 'running', 'the native user marker acknowledges this turn');
    current.reply(code);
    assert.equal((await current.run('observe', { attemptId: current.attemptId })).value.state, 'running');
    current.environment.queryAll('#response-reply-1')[0].insertAdjacentHTML('beforeend',
      '<div data-testid="response-footer-actions"><button aria-label="Copy response"></button></div>');
    const done = (await current.run('observe', { attemptId: current.attemptId })).value;
    assert.equal(done.state, 'completed');
    assert.equal(done.responseId, 'gateway:reply-1');
    const collected = await current.run('collect', { attemptId: current.attemptId, responseId: done.responseId });
    assert.equal(collected.value.text, `\`\`\`\n${code}\n\`\`\``);
    assert.equal(current.send.clicks, 1);
  });

for (const providerId of Object.keys(PAGES)) {
  test(`${providerId}: a first turn is sent on a new chat, requires its own terminal evidence to collect the reply`,
    async () => {
      const { page, environment, run, sent, attemptId, reply, quiet, finish, send } = await sentTurn(providerId);
      assert.equal(send.clicks, 1);
      assert.equal(sent.value.state, 'running');
      if (page.placeholder) {
        assert.equal(sent.identity.conversationLocator, null, 'a placeholder is not yet the conversation');
        environment.href = page.minted;
      }
      reply('Hello.');
      const first = await run('observe', { attemptId });
      assert.equal(first.identity.conversationLocator, page.minted, 'the minted chat is the session\'s conversation');
      assert.equal(first.value.state, 'running', 'a reply first seen is running');
      quiet();
      assert.equal((await run('observe', { attemptId })).value.state, 'running', 'silence cannot finish a turn');
      finish();
      const done = (await run('observe', { attemptId })).value;
      assert.equal(done.state, 'completed');
      const collected = await run('collect', { attemptId, responseId: done.responseId });
      assert.equal(collected.value.text.trim(), 'Hello.');
    });
}

// The worker sends a submit's Send press only while it waits for that submit's answer, so the page names the
// submit its Send belongs to; no other press names one.
test('a submit\'s press of Send names its submit, and no other press does', async () => {
  for (const providerId of Object.keys(PAGES)) {
    const { environment, send } = await sentTurn(providerId);
    const presses = environment.trusted.inputs.filter(({ kind }) => kind === 'press');
    assert.deepEqual(presses.filter(({ target }) => target === send).map(({ send: named }) => named),
      ['request-submit'], providerId);
    assert.ok(presses.every(({ target, send: named }) => target === send || named === undefined), providerId);
  }
});

// Whether the page took a turn is what the page shows of it: the turn's own message after its anchor (ownMessage,
// turn-observe.js). A submit that saw it says so; one whose page did not show it says nothing more than it sent; and a
// reading that found it, then failed, says the turn was sent.
test('a submit whose page showed its turn says it was seen; one whose page did not says nothing of it', async () => {
  for (const providerId of Object.keys(PAGES)) {
    const turn = firstTurn(providerId);
    const { binding, create, run } = turn;
    await run('create_or_attach', create, binding);
    const prepared = await run('prepare', { attemptId: 'attempt-1' }, binding);
    const payload = { attemptId: 'attempt-1', text: 'Say hello.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor };
    const submitted = await run('submit', payload, binding);
    assert.equal(submitted.status, 'ok', `${providerId}: ${submitted.detail}`);
    assert.equal(submitted.value.seen, true, providerId);

    const unseen = firstTurn(providerId);
    await unseen.run('create_or_attach', unseen.create, unseen.binding);
    const ready = await unseen.run('prepare', { attemptId: 'attempt-1' }, unseen.binding);
    // Send is pressed, and the page takes the text but draws nothing of the turn: pressed once.
    unseen.send.click = () => {
      unseen.send.clicks = (unseen.send.clicks ?? 0) + 1;
      const composer = uniqueControl(unseen.profile, unseen.environment, 'composer');
      if ('value' in composer) composer.value = ''; else composer.textContent = '';
    };
    const pressed = await unseen.run('submit',
      { ...payload, nativeAttemptAnchor: ready.value.nativeAttemptAnchor }, unseen.binding);
    assert.equal(pressed.status, 'ok', `${providerId}: ${pressed.detail}`);
    assert.equal(unseen.send.clicks, 1, providerId);
    assert.equal(pressed.value.seen, undefined, providerId);
  }
});

// A page that keeps the text refused the Send (one still uploading a dropped file does): it is pressed again, a few
// seconds apart, and never once the page has taken it.
test('a submit whose page keeps its text is pressed again 15 s apart until the page takes it, and then no more',
  async () => {
    for (const providerId of Object.keys(PAGES)) {
      const turn = firstTurn(providerId);
      await turn.run('create_or_attach', turn.create, turn.binding);
      const ready = await turn.run('prepare', { attemptId: 'attempt-1' }, turn.binding);
      const take = turn.send.click.bind(turn.send);
      const pressedAt = [];
      turn.send.click = () => {
        pressedAt.push(turn.environment.nowMs());
        if (pressedAt.length === 2) take();
      };
      const pressed = await turn.run('submit', { attemptId: 'attempt-1', text: 'Say hello.',
        nativeAttemptAnchor: ready.value.nativeAttemptAnchor }, turn.binding);
      assert.equal(pressed.status, 'ok', `${providerId}: ${pressed.detail}`);
      assert.equal(pressedAt.length, 2, providerId);
      assert.ok(pressedAt[1] - pressedAt[0] >= 15_000, `${providerId}: pressed again after ${pressedAt[1] - pressedAt[0]} ms`);
      assert.equal(pressed.value.seen, true, providerId);
    }
  });

test('an observe that found the turn\'s own message and then could not read its reply says the turn was sent',
  async () => {
    const { raw, attemptId, render, page, binding } = await sentTurn('openai');
    // Two replies in two units after the turn's message: the page shows the turn, and no one answer to it.
    render(page.reply('First.'));
    render(page.reply('Second.').replace('data-turn-key="2"', 'data-turn-key="3"'));
    const observed = await raw('observe', { attemptId }, binding);
    assert.equal(observed.status, 'unknown');
    assert.match(observed.detail, /more than one reply follows the turn message/);
    assert.equal(observed.sent, true, 'the page showed the turn\'s own message');
  });

// A provider that redraws its user message in markup its contract no longer reads hides the turn's own message
// from the reading, yet the page still shows the turn taken: a keyed turn unit, or a reply, after the turn's anchor.
// Either is delivery evidence, so the turn is read as delivered (never as not sent), its state still unknown.
test('a turn whose message the contract no longer reads is delivered by a keyed unit or a reply after its anchor',
  async () => {
    const stale = { ...PAGES.openai,
      userTurn: (text) => `<div data-turn-key="1"><div data-message-author="user">${text}</div></div>` };
    for (const [name, keepDraft, replies] of [
      ['a keyed unit', false, false], ['a reply', false, true], ['a keyed unit, the composer still holding its text',
        true, false],
    ]) {
      const turn = firstTurn('openai', { page: stale });
      const { binding, create, run, environment, send, render, page } = turn;
      await run('create_or_attach', create, binding);
      const prepared = await run('prepare', { attemptId: 'attempt-1' }, binding);
      if (keepDraft) {
        const composer = environment.documentElement.ownerDocument.querySelector('[data-fixture="composer"]');
        send.click = () => { render(page.userTurn(composer.textContent)); };
      }
      const submitted = await run('submit',
        { attemptId: 'attempt-1', text: 'Say hello.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor }, binding);
      assert.equal(submitted.status, 'ok', `${name}: ${submitted.detail}`);
      if (replies) render(page.reply('Hello.'));
      const sending = await run('observe', { attemptId: 'attempt-1' }, binding);
      assert.deepEqual([sending.value?.state, sending.value?.seen], ['sending', true], `${name}: ${sending.detail}`);
      const startedAt = environment.nowMs();
      environment.nowMs = () => startedAt + 4 * 60_000;
      const later = await run('observe', { attemptId: 'attempt-1' }, binding);
      assert.equal(later.status, 'ok', `${name}: never read as not sent: ${later.detail}`);
      assert.deepEqual([later.value.state, later.value.seen], ['unknown', true], name);
      assert.match(later.value.detail, replies ? /shows a reply/ : /shows a turn unit/, name);
    }
  });

// DeepSeek's hidden page draws a streamed reply no further than its first drawing, print drawing or not (seen
// 2026-10-29), so a turn is sent only from its page shown, as Gemini's. A submit refused so wrote and pressed nothing,
// so its turn was not sent; a read of a turn on a hidden page still cannot say whether its turn exists.
for (const provider of ['google', 'deepseek']) test(`${provider}: a page left hidden refuses the send by name and presses nothing`, async () => {
  const { binding, create, run, send, environment } = firstTurn(provider);
  assert.equal((await run('create_or_attach', create, binding)).status, 'ok');
  const prepared = await run('prepare', { attemptId: 'attempt-1' }, binding);
  assert.equal(prepared.status, 'ok', prepared.detail);
  environment.visibilityState = 'hidden';
  const submitted = await run('submit',
    { attemptId: 'attempt-1', text: 'Say hello.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor }, binding);
  assert.equal(submitted.status, 'unknown');
  assert.match(submitted.detail, new RegExp(`^${TURN_NOT_SENT}: page is hidden`));
  assert.deepEqual([submitted.stage, submitted.sent], ['locate', false], 'refused before writing, it sent nothing');
  assert.equal(send.clicks, undefined);
  const composer = environment.documentElement.ownerDocument.querySelector('[data-fixture="composer"]');
  assert.equal(composer.textContent, '', 'the hidden page is refused before writing a draft');
  const reading = { attemptId: 'attempt-1', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
    textStart: 'Say hello.', startedAtMs: 1_000 };
  for (const operation of ['observe', 'collect']) {
    const read = await run(operation, reading, binding);
    assert.equal(read.sent, 'unknown', `a hidden page's ${operation} cannot say whether the turn exists`);
    assert.ok(!read.detail.startsWith(TURN_NOT_SENT), operation);
  }
});

// A chat is loaded again after its turn was sent when the extension updates, a closed tab reopens or the browser
// restarts. The DeepSeek page loaded again draws the turn's reply in the list item it was drawn in before, under the
// same key, so the reply is the turn's own on any page.
test('deepseek: a page loaded after the turn started reads and collects the turn\'s reply by its list item\'s key',
  async () => {
    const page = PAGES.deepseek;
    const profile = resolveSurfaceProfile(contract('deepseek'), { browserProfileId: 'profile-1', nativeModeId: 'chat' });
    const transcript = readFileSync(new URL('./fixtures/deepseek-reloaded-reply.html', import.meta.url), 'utf8');
    const html = page.html.replace('<div class="ds-virtual-list"><div data-fixture="transcript"></div></div>', transcript);
    const environment = Object.assign(pageEnvironment(`<html><body>${html}</body></html>`, page.minted), {
      visibilityState: 'visible', loadedAtMs: 90_000, nowMs: () => 95_000, wait: async () => {},
    });
    const binding = {
      surfaceKey: {
        providerId: 'deepseek', accountBindingId: 'account-binding-deepseek', nativeModeId: 'chat',
        modelId: 'provider_default', effortId: 'provider_default',
      },
      providerOrigin: profile.providerOrigin, browserProfileId: 'profile-1', accountId: page.accountId,
      browserTargetId: 'tab:7', conversationLocator: page.minted,
    };
    const userMessage = environment.queryAll(profile.controls.userTurn)[0].textContent;
    const turn = {
      attemptId: 'attempt-1', nativeAttemptAnchor: 'turn-anchor:none', textStart: userMessage.slice(0, 200),
      startedAtMs: 1_000,
    };
    const run = (operation, payload) =>
      runContentOperation({ requestId: `request-${operation}`, operation, binding, payload }, profile, environment);

    const observed = await run('observe', turn);
    assert.equal(observed.status, 'ok', observed.detail);
    assert.deepEqual([observed.value.state, observed.value.responseId], ['completed', '2']);
    const collected = await run('collect', { ...turn, responseId: observed.value.responseId });
    assert.equal(collected.status, 'ok', collected.detail);
    // The whole reply: its code block fenced, the block's banner (its language, Copy and Download) left out.
    assert.match(collected.value.text, /^```\n\{\n {2}"xxxx": "xxxx",\n[\s\S]*\n\}\n```$/);
    assert.equal(collected.value.text.length, 1766);
  });

test('a page that sent the turn still reads it as sent here after the machine slept', async () => {
  const { environment, run, attemptId, reply, finish } = await sentTurn('xai');
  // A sleep moves the clock an hour on, and performance.now() not at all; the document's time origin stays put.
  const before = environment.nowMs();
  environment.nowMs = () => before + 60 * 60_000;
  const waiting = (await run('observe', { attemptId })).value;
  assert.equal(waiting.state, 'running');
  assert.doesNotMatch(waiting.detail, /loaded after the turn started/, 'the page that sent the turn says it sent it');
  reply('Hello.');
  assert.equal((await run('observe', { attemptId })).value.state, 'running');
  environment.nowMs = () => before + 60 * 60_000 + 5_000;
  assert.equal((await run('observe', { attemptId })).value.state, 'running');
  finish();
  const done = (await run('observe', { attemptId })).value;
  assert.equal(done.state, 'completed');
  assert.equal(done.responseId, 'gateway:reply-1', 'its reply is known by its row\'s key');
});

// Seen 2026-11-30 at the turn-time limit: a grok.com turn read "sent; no reply or busy control seen 7214 s after the
// turn started (this page loaded after the turn started)" for two hours. Whether the page drew an error of its own, a
// reply in markup its contract does not read, or nothing at all after the turn's message, the reading did not say. A
// turn that shows no reply names what the page draws after its message, until the next one.
test('xai: a turn that shows no reply names what the page draws after its message', async () => {
  const { run, attemptId, render } = await sentTurn('xai');
  const silent = (await run('observe', { attemptId })).value;
  assert.match(silent.detail, /^sent; no reply or busy control seen \d+ s after the turn started; page /,
    'a page that draws nothing after the message names nothing');
  render('<div data-plane-row="gateway:reply-1"><div class="error-row"><span>Something went wrong.</span>' +
    '<span>Try again.</span><button aria-label="Retry"></button></div></div>');
  const shown = (await run('observe', { attemptId })).value;
  assert.equal(shown.state, 'running');
  assert.match(shown.detail, new RegExp('^sent; no reply or busy control seen; after its message the page shows ' +
    '"Something went wrong\\.", "Try again\\.", "Retry" \\d+ s after the turn started; page '));
});

// Seen 2026-12-04: a free-tier grok.com account drew, in place of its reply, a notice row whose reply element holds
// only the notice, with no busy control. The turn read as running until the owner cancelled it an hour later. It ends
// at once on the provider's usage limit, saying what the notice says.
test('xai: a reply row that shows Grok\'s usage-limit notice ends the turn on the account\'s usage limit', async () => {
  const { raw, attemptId, render, binding } = await sentTurn('xai');
  render('<div data-plane-row="gateway:reply-1"><div id="response-reply-1">' +
    '<div data-testid="usage-limit-notice" role="status" data-slot="alert"><div data-slot="alert-content">' +
    '<p data-slot="alert-title">Free tier limit reached</p>' +
    '<p data-slot="alert-description">Try again later or upgrade for much higher limits.</p></div>' +
    '<div data-slot="alert-actions"><button type="button"><span>Upgrade</span></button></div></div></div></div>');
  for (const operation of ['observe', 'collect']) {
    const answer = await raw(operation, { attemptId }, binding);
    assert.notEqual(answer.status, 'ok', operation);
    assert.match(answer.detail, new RegExp('^the provider reports the account\'s usage limit reached: the reply ' +
      'shows the provider\'s usage-limit notice and says "Free tier limit reached Try again later'), operation);
  }
});

// chat.z.ai's message unit is any element with an id holding an assistant reply, so the page's own wrappers (#app, a
// container holding the transcript and the composer) read as units once a reply is drawn (seen in GLM page captures).
// What a turn's message unit is the one the message itself is drawn in, or a unit holding it, is no message's.
test('zhipu: a turn that shows no reply names only what its message units draw, never the page around them', async () => {
  const page = {
    ...PAGES.zhipu,
    html: '<div id="app"><img alt="User profile" src="https://lh3.googleusercontent.com/a/ACg8ocJ0123456789abcdef=s96-c">' +
      '<div id="c13"><div data-fixture="transcript"></div><div class="hint">Shift Enter for a new line</div>' +
      '<textarea id="chat-input" data-fixture="composer"></textarea>' +
      '<button data-fixture="send" type="submit" class="sendMessageButton">Send</button></div>' +
      '<section>Upgrade your plan</section></div>',
  };
  const { run, attemptId, render } = await sentTurn('zhipu', { page });
  render('<div id="message-reply-1"><div class="chat-assistant"><div class="error-row">Network error</div></div></div>');
  const shown = (await run('observe', { attemptId })).value;
  assert.equal(shown.state, 'running');
  assert.match(shown.detail, /^sent; no reply or busy control seen; after its message the page shows "Network error" \d+ s /);
});

test('anthropic: a reply that runs a tool between its text blocks is collected as its text blocks alone', async () => {
  const { run, attemptId, render, quiet, finish } = await sentTurn('anthropic');
  render(claudeReply('<div class="standard-markdown"><p>Let me look.</p></div>' +
    '<div class="tool-use"><button>Searched the web</button></div>' +
    '<div class="standard-markdown"><p>Found it.</p></div>'));
  assert.equal((await run('observe', { attemptId })).value.state, 'running');
  quiet();
  assert.equal((await run('observe', { attemptId })).value.state, 'running');
  finish();
  const done = (await run('observe', { attemptId })).value;
  assert.equal(done.state, 'completed');
  const collected = await run('collect', { attemptId, responseId: done.responseId });
  assert.equal(collected.value.text, 'Let me look.\n\nFound it.');
});

// ChatGPT's Deep research is Chat with the "+" menu's mention in the composer. Its turn's reply is a note of a few
// seconds that says the research goes on; the report is drawn in the Deep research card's frame, from another origin,
// which first reads "Research completed in" once the report is done (seen 2026-10-28).
const DEEP_RESEARCH_PAGE = {
  ...PAGES.openai,
  mode: 'deep_research',
  html: PAGES.openai.html.replace('<div data-fixture="composer" class="ProseMirror" contenteditable="true" role="textbox">',
    '<div data-fixture="composer" class="ProseMirror" contenteditable="true" role="textbox">' +
    '<span contenteditable="false" app-mention-path="app://connector_openai_deep_research">Deep research</span>'),
  reply: (text) => '<div data-turn-key="2"><div data-chatgpt-search-message-ids="r-1">' +
    '<div data-mcp-app-portal-target="true"><div data-mcp-app-frame="true">' +
    '<iframe title="Deep research" src="https://mcp-app-1.web-sandbox.oaiusercontent.com/"></iframe>' +
    '</div></div></div>' +
    `<div data-chatgpt-selection-message-id="m-1"><div data-markdown-text-style><p>${text}</p></div></div></div>`,
};

test('openai: a Deep research turn completes with the report its frame draws, not the note that starts it',
  async () => {
    const { run, attemptId, reply, quiet, environment } = await sentTurn('openai', { page: DEEP_RESEARCH_PAGE });
    environment.href = DEEP_RESEARCH_PAGE.minted;
    const frame = { status: '', text: '' };
    const asked = [];
    environment.frameReport = (element, report) => {
      asked.push({ title: element.getAttribute('title'), report });
      return frame.status === '' ? undefined : { ...frame };
    };
    reply('Deep research has started; the report will be given in the research interface.');
    await run('observe', { attemptId });
    quiet();
    const started = (await run('observe', { attemptId })).value;
    assert.equal(started.state, 'running', 'the note that starts the research is no answer');
    assert.equal(asked.at(-1).title, 'Deep research');
    Object.assign(frame, { status: 'Researching', text: 'Searching sources' });
    await run('observe', { attemptId });
    quiet();
    assert.equal((await run('observe', { attemptId })).value.state, 'running', 'a report not done is running');
    Object.assign(frame, { status: 'Research completed in 9m · 14 citations · 138 searches', text: 'The report.' });
    const done = (await run('observe', { attemptId })).value;
    assert.equal(done.state, 'completed');
    assert.equal(done.responseId, '2', 'the report is known by the unit of the reply it was drawn for');
    // A plain collect reads the report; it never asks the page for an export target (frameExportTarget is unset here).
    const collected = await run('collect', { attemptId, responseId: done.responseId });
    assert.equal(collected.value.text, 'The report.');
  });

// A reply the page draws in more than one part inside the turn's own unit (ChatGPT drew two while searching, and keeps
// both once done) is one answer, read in page order; a unit of another turn is still another turn's.
test('openai: a done turn whose unit draws its reply in two parts is collected as one answer, in page order',
  async () => {
    const { environment, render, run, attemptId, send } = await sentTurn('openai');
    environment.href = PAGES.openai.minted;
    render('<div data-turn-key="2"><div data-talvt-turn-state="complete">' +
      '<div data-chatgpt-selection-message-id="m-1"><div data-markdown-text-style><p>Searched three sources.</p>' +
      '</div></div><div data-chatgpt-selection-message-id="m-2"><div data-markdown-text-style><p>The answer is 24.</p>' +
      '</div></div></div></div>');
    const done = await run('observe', { attemptId });
    assert.equal(done.value.state, 'completed', done.detail);
    const collected = await run('collect', { attemptId, responseId: done.value.responseId });
    const { text } = collected.value;
    assert.ok(text.includes('Searched three sources.') && text.includes('The answer is 24.'), text);
    assert.ok(text.indexOf('Searched three sources.') < text.indexOf('The answer is 24.'), 'in page order');
    assert.equal(send.clicks, 1);
  });

// A ChatGPT reply that wrote a document draws it as a card below its text, with its own "Download file" control; the
// file a turn's step needs is that document, not the note beside it (seen 2026-12-02, Work).
const workDocumentReply = (name) => '<div data-turn-key="2"><div data-talvt-turn-state="complete">' +
  '<div data-chatgpt-selection-message-id="m-1"><div data-markdown-text-style><p>I wrote the plan.</p></div>' +
  '<div><div><div id="card"><span><button aria-busy="false" aria-label="Open preview of ' + name + '" type="button">' +
  '</button><span><span><span title="' + name + '">' + name + '</span><span><span>Document</span>' +
  '<span data-markdown-copy="exclude">Open file</span></span></span><span><span>' +
  '<button type="button" aria-label="Download file" data-state="closed"></button></span></span></span></span></div>' +
  '</div></div></div></div></div>';

test('openai: the collect of a reply that wrote a document presses that document\'s own download once, and says so',
  async () => {
    const { environment, render, run, attemptId } = await sentTurn('openai');
    environment.href = PAGES.openai.minted;
    render(workDocumentReply('plan.md'));
    const document = environment.documentElement.ownerDocument;
    const pressed = { download: 0, preview: 0 };
    document.querySelector('[aria-label="Download file"]').addEventListener('click', () => { pressed.download += 1; });
    document.querySelector('[aria-label^="Open preview"]').addEventListener('click', () => { pressed.preview += 1; });
    const done = await run('observe', { attemptId });
    assert.equal(done.value.state, 'completed', done.detail);
    const collected = await run('collect', { attemptId, responseId: done.value.responseId });
    assert.equal(collected.value.downloadsDocument, 'plan.md', 'the page names the document it downloads');
    assert.match(collected.value.text, /I wrote the plan\./);
    assert.deepEqual(pressed, { download: 1, preview: 0 });
  });

// The card's preview button is an empty layer drawn over the whole card, a sibling of the download control, which the
// page draws above it only while the pointer is on the card (seen 2026-12-05, Work: the press was refused as covered by
// "Open preview of …"). A person moves the pointer onto the card first.
test('openai: a document card\'s download, covered by its preview layer until the card is hovered, is pressed once',
  async () => {
    const { environment, render, run, attemptId } = await sentTurn('openai');
    environment.href = PAGES.openai.minted;
    render(workDocumentReply('plan.md'));
    const document = environment.documentElement.ownerDocument;
    const download = document.querySelector('[aria-label="Download file"]');
    const preview = document.querySelector('[aria-label^="Open preview"]');
    const pressed = { download: 0, preview: 0 };
    download.addEventListener('click', () => { pressed.download += 1; });
    preview.addEventListener('click', () => { pressed.preview += 1; });
    let hovered = false;
    document.querySelector('#card').addEventListener('mouseover', () => { hovered = true; });
    const hitTest = environment.elementFromPoint;
    environment.elementFromPoint = (x, y) => {
      const hit = hitTest(x, y);
      return !hovered && hit && download.contains(hit) ? preview : hit;
    };
    const done = await run('observe', { attemptId });
    assert.equal(done.value.state, 'completed', done.detail);
    const collected = await run('collect', { attemptId, responseId: done.value.responseId });
    assert.equal(collected.value.downloadsDocument, 'plan.md');
    assert.deepEqual(pressed, { download: 1, preview: 0 });
  });

test('openai: the collect of a reply whose document card shows no file name fails, pressing nothing', async () => {
  const { environment, render, run, attemptId } = await sentTurn('openai');
  environment.href = PAGES.openai.minted;
  render(workDocumentReply('plan.md').replace(/ title="plan\.md"/, ''));
  const document = environment.documentElement.ownerDocument;
  let pressed = 0;
  document.querySelector('[aria-label="Download file"]').addEventListener('click', () => { pressed += 1; });
  const done = await run('observe', { attemptId });
  assert.equal(done.value.state, 'completed', done.detail);
  await assert.rejects(run('collect', { attemptId, responseId: done.value.responseId }),
    /the reply's document card shows no file name/);
  assert.equal(pressed, 0);
});

test('openai: the collect of a reply that wrote no document presses nothing, not a document drawn outside the reply',
  async () => {
    const { environment, render, run, attemptId } = await sentTurn('openai');
    environment.href = PAGES.openai.minted;
    render('<div data-turn-key="2"><div data-talvt-turn-state="complete"><div data-chatgpt-selection-message-id="m-1">' +
      '<div data-markdown-text-style><p>The answer is 24.</p></div></div></div></div>');
    // Another reply's document, as a panel beside the transcript draws it.
    const document = environment.documentElement.ownerDocument;
    document.body.insertAdjacentHTML('beforeend',
      '<aside><button type="button" aria-label="Download file" data-state="closed"></button></aside>');
    let pressed = 0;
    document.querySelector('aside button').addEventListener('click', () => { pressed += 1; });
    const done = await run('observe', { attemptId });
    const collected = await run('collect', { attemptId, responseId: done.value.responseId });
    assert.equal(collected.value.downloadsDocument, undefined);
    assert.equal(collected.value.text, 'The answer is 24.');
    assert.equal(pressed, 0);
  });
