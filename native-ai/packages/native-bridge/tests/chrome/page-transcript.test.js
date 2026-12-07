import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { jsonObjects } from '../../../shared/src/strictjson.ts';
import { SEND_DEADLINE_MS, TURN_NOT_SENT } from '../../extension/protocol-contract.js';
import { PROVIDER_CONTRACTS } from '../../extension/provider-contracts.js';
import { resolveSurfaceProfile } from '../../extension/surface-contract.js';
import { startBridge } from './harness/bridge.js';
import { EXTENSION_DIRECTORY, NOT_RUN, launchChrome, scratch, sleep } from './harness/chrome.js';
import { serveFixtures } from './harness/fixtures.js';
import { PROVIDERS, pageOf, replyMarkup, replyOf, transcriptOf } from './pages/providers.js';
import {
  collectReply, mutant, ok, openChat, providerAt, sendTurn, surfaceClient,
} from './pages/turns.js';

/** Each provider's mode for a first turn. */
const MODES = {
  openai: 'chat', anthropic: 'cowork', google: 'chat', xai: 'chat', moonshot: 'chat', zhipu: 'chat', deepseek: 'chat',
};

test('every provider\'s reply is collected as Chrome renders it, its paragraphs on lines of their own',
  { skip: NOT_RUN, timeout: 180_000 }, async (t) => {
    const reply = ['First paragraph.', 'Second paragraph.'];
    const bridge = await startBridge(t, {
      pageFor: ({ host }) => pageOf(providerAt(host), { behaviour: { replyHtml: replyOf(providerAt(host), reply) } }),
    });
    const collected = await Promise.all(Object.entries(MODES).map(async ([providerId, nativeModeId]) => {
      const client = surfaceClient(bridge, providerId, { nativeModeId });
      const session = await openChat(client);
      const { turn } = await sendTurn(client, session, 'Say two things.');
      const minted = { ...session, conversationLocator: PROVIDERS[providerId].minted };
      return [providerId, await collectReply(client, minted, turn, 60_000)];
    }));
    for (const [providerId, text] of collected) {
      assert.equal(text, 'First paragraph.\n\nSecond paragraph.', providerId);
    }
  });

// A reply's code block as each provider draws it: the code under a header of its language label and its buttons, which
// show text on Kimi (a Copy tooltip) and DeepSeek (Copy, Download), each laid out as the provider
// lays it out, the code's text synthetic.
const CODE = '{\n  "kind": "finish",\n  "answer": "Done."\n}';
// Collected as Markdown, the code block fenced (reply-markdown.js).
const FENCED = `\`\`\`\n${CODE}\n\`\`\``;
const CODE_BLOCKS = {
  openai: '<div data-code-block="true" data-markdown-copy="code-block"><div data-markdown-copy="exclude" ' +
    'contenteditable="false" style="display: flex"><div>JSON</div><div><button aria-label="Copy code"></button></div>' +
    `</div><div><div style="display: flex"><pre>${CODE}</pre></div></div></div>`,
  anthropic: '<div data-not-prose><div role="group" aria-label="json code"><div style="position: sticky">' +
    '<button data-testid="code-block-copy" aria-label="Copy to clipboard"></button></div>' +
    `<div data-find-omitted>json</div><div class="overflow-x-auto"><pre class="code-block__code">${CODE}</pre></div>` +
    '</div></div>',
  google: '<code-block><div class="code-block"><div class="code-block-decoration header-formatted" ' +
    'style="display: flex"><span>JSON</span><div class="buttons"><button aria-label="Download code"></button>' +
    `<button aria-label="Copy code"></button></div></div><pre>${CODE}</pre></div></code-block>`,
  xai: '<div class="not-prose"><div data-code-card data-markdown-code><div style="display: flex">' +
    `<bdi>JSON</bdi><button aria-label="Copy code"></button></div><pre><code>${CODE}</code></pre></div></div>`,
  moonshot: '<div class="segment-code"><div class="sticky-release"><div class="sticky-release-header">' +
    '<header class="segment-code-header"><div style="display: flex"><span class="segment-code-lang">JSON</span>' +
    '<span><div class="icon-button"><div role="tooltip">Copy</div></div></span></div></header></div></div>' +
    `<div class="segment-code-content"><pre class="language-json">${CODE}</pre></div></div>`,
  zhipu: '<div dir="ltr" style="position: relative"><div style="position: absolute">json</div>' +
    '<div style="position: sticky; display: flex"><button class="copy-code-button"></button></div>' +
    '<div class="language-json"><div><div class="cm-editor"><div class="cm-scroller">' +
    `<div class="cm-content" contenteditable="false">${CODE.split('\n').map((line) =>
      `<div class="cm-line" style="white-space: pre">${line}</div>`).join('')}</div></div></div></div></div>` +
    '<div></div></div>',
  deepseek: '<div class="md-code-block"><div class="md-code-block-banner-wrap"><div class="md-code-block-banner" ' +
    'style="display: flex"><div><span>json</span></div><div style="display: flex"><div role="button"><span>Copy</span>' +
    `</div><div role="button"><span>Download</span></div></div></div></div><pre>${CODE}</pre></div>`,
};

test('a reply\'s code block is collected without its header on every provider, its code and line breaks whole',
  { skip: NOT_RUN, timeout: 180_000 }, async (t) => {
    const bridge = await startBridge(t, {
      pageFor: ({ host }) => pageOf(providerAt(host), { behaviour: {
        replyHtml: replyMarkup(providerAt(host), `<p>The decision follows.</p>${CODE_BLOCKS[providerAt(host)]}`),
      } }),
    });
    const collected = await Promise.all(Object.entries(MODES).map(async ([providerId, nativeModeId]) => {
      const client = surfaceClient(bridge, providerId, { nativeModeId });
      const session = await openChat(client);
      const { turn } = await sendTurn(client, session, 'Decide.');
      const minted = { ...session, conversationLocator: PROVIDERS[providerId].minted };
      return [providerId, await collectReply(client, minted, turn, 60_000)];
    }));
    assert.deepEqual(Object.fromEntries(collected),
      Object.fromEntries(Object.keys(MODES).map((providerId) => [providerId, `The decision follows.\n\n${FENCED}`])));
  });

const START = '--- NATIVE OUTCOME RECEIPT V1 ---';
const END = '--- END NATIVE OUTCOME RECEIPT V1 ---';
const RECEIPT = JSON.stringify({ version: 1, reportedStatus: 'completed', conciseFinding: 'Answered {in full}.' });

test('a receipt a reply renders as paragraphs, as lines broken by <br>, or as pre-wrapped text is collected whole',
  { skip: NOT_RUN, timeout: 180_000 }, async (t) => {
    const replies = {
      paragraphs: `<p>Answered.</p><p>${START}</p><p>${RECEIPT}</p><p>${END}</p>`,
      breaks: `<p>Answered.</p><p>${START}<br>${RECEIPT}<br>${END}</p>`,
      preWrapped: `<p>Answered.</p><p style="white-space: pre-wrap">${START}\n${RECEIPT}\n${END}</p>`,
    };
    const shapes = Object.keys(replies);
    const bridge = await startBridge(t, {
      pageFor: ({ host }) => (providerAt(host) === 'openai' ? pageOf('openai', {
        behaviour: { replyHtml: shapes.map((shape) => PROVIDERS.openai.reply(replies[shape])) },
      }) : undefined),
    });
    const client = surfaceClient(bridge, 'openai', { nativeModeId: 'chat' });
    const session = await openChat(client);
    const minted = { ...session, conversationLocator: PROVIDERS.openai.minted };
    const texts = [];
    for (let shape = 0; shape < shapes.length; shape += 1) {
      const { turn } = await sendTurn(client, shape === 0 ? session : minted, 'Answer, then the receipt.');
      texts.push(await collectReply(client, minted, turn, 60_000));
    }
    for (const [index, text] of texts.entries()) {
      const lines = text.split('\n').map((line) => line.trim());
      const [start, end] = [lines.indexOf(START), lines.indexOf(END)];
      assert.ok(start > 0 && end > start, `${shapes[index]}: the markers are on lines of their own: ${text}`);
      const between = lines.slice(start + 1, end).join('\n');
      const objects = jsonObjects(between).map((object) => ({ ...object }));
      assert.deepEqual(objects, [JSON.parse(RECEIPT)], shapes[index]);
      assert.match(text, /^Answered\.\n\n/, `${shapes[index]}: the answer is a paragraph before the receipt`);
    }
  });

// KaTeX's markup with its own style for the MathML copy, which keeps the copy out of view while the page's text lays it
// out as a block, one token per line.
const MATHML_COPY = 'position: absolute; clip: rect(1px, 1px, 1px, 1px); width: 1px; height: 1px; overflow: hidden';
const katex = (tex, tokens, html) => `<span class="katex"><span class="katex-mathml" style="${MATHML_COPY}"><math>` +
  `<semantics><mrow>${tokens}</mrow><annotation encoding="application/x-tex">${tex}</annotation></semantics></math>` +
  `</span><span class="katex-html" aria-hidden="true">${html}</span></span>`;

test('each formula is collected once as its TeX: inline in its sentence, and on its own line where it starts one',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const square = katex('O(n^2)', '<mi>O</mi><mo>(</mo><msup><mi>n</mi><mn>2</mn></msup><mo>)</mo>',
      'O(n<sup>2</sup>)');
    const first = katex('n', '<mi>n</mi>', 'n');
    const sum = katex('x+1', '<mi>x</mi><mo>+</mo><mn>1</mn>', 'x+1');
    const reply = `<p>It runs in ${square} time.</p><ul><li>${first} at worst</li></ul>` +
      `<div class="katex-display" style="display: block">${sum}</div><p>Done.</p>`;
    const bridge = await startBridge(t, {
      pageFor: ({ host }) => (providerAt(host) === 'openai'
        ? pageOf('openai', { behaviour: { replyHtml: PROVIDERS.openai.reply(reply) } }) : undefined),
    });
    const client = surfaceClient(bridge, 'openai', { nativeModeId: 'chat' });
    const session = await openChat(client);
    const { turn } = await sendTurn(client, session, 'Give the bound.');
    const text = await collectReply(client, { ...session, conversationLocator: PROVIDERS.openai.minted }, turn, 60_000);
    assert.deepEqual(text.split('\n').filter((line) => line.trim() !== ''),
      ['It runs in O(n^2) time.', '- n at worst', 'x+1', 'Done.'], text);
  });

/** Collects the report a Deep Research panel draws, in the content script's world of the page, as collect does. */
async function collectReportIn({ profile }) {
  /* eslint-disable no-undef -- this runs in the page's content-script world, not in Node. */
  const { collectedText } = await import(chrome.runtime.getURL('turn-observe.js'));
  const [report] = document.querySelectorAll(`${profile.controls.run.panel} ${profile.controls.run.report}`);
  return collectedText(profile, { element: report });
  /* eslint-enable no-undef */
}

// A finished Deep Research run's panel as Gemini draws it (see provider-page-shapes.test.js): its footnotes hold no
// text, so where each stands is read against the text Chrome lays out. That text lays out a subscript's formula as
// table rows, which leave a line break after it, so each footnote's place is compared without white space.
test('a Deep Research report is collected in Chrome with each footnote as its number where the page draws it, then ' +
  'the sources it used', { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
  const { contract } = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'google');
  const profile = resolveSurfaceProfile(contract, { browserProfileId: 'profile-1', nativeModeId: 'deep_research' });
  const panel = readFileSync(new URL('../fixtures/gemini-research-panel.html', import.meta.url), 'utf8');
  const space = await scratch(t);
  const fixtures = await serveFixtures(t, ({ host }) => (providerAt(host) === 'google'
    ? '<!doctype html><html><head><title>fixture</title></head><body><chat-window><immersive-panel>' +
      `${panel}</immersive-panel></chat-window></body></html>` : undefined));
  const browser = await launchChrome(space, fixtures.port);
  await browser.loadExtension(EXTENSION_DIRECTORY);
  const url = 'https://gemini.google.com/app/report';
  await browser.openPage(url);
  const collected = await browser.inContentScript(url, `(${collectReportIn})(${JSON.stringify({ profile })})`);
  assert.deepEqual(collected.match(/\[\d+\]/g), ['[1]', '[3]', '[2]', '[3]', '[1]', '[2]', '[3]', '[4]'], collected);
  const unspaced = (text) => text.replace(/\s+/g, '');
  for (const cited of ['its regional threshold[1]. A watch', 'three days ahead[3], and',
    '32.0^\\circ\\text{C} on the day\'s maximum T_1[2].', 'Three days[3]']) {
    assert.ok(unspaced(collected).includes(unspaced(cited)), `${cited} in ${JSON.stringify(collected)}`);
  }
  assert.ok(collected.endsWith('Each agency reviews its warnings after the season.\n\n' +
    '[1] Regional Warning Criteria - Weather Service https://www.weather.example/criteria\n' +
    '[2] Heat-Health Alert Thresholds https://health.example/heat-alerts\n' +
    '[3] Watch, Warning and Advisory Lead Times https://www.weather.example/watch-warning\n' +
    '[4] https://climate.example/heat-index-notes'), JSON.stringify(collected));
});

/**
 * A DeepSeek turn whose window brings another tab to its front after the send is acknowledged, through `extension`:
 * DeepSeek draws its transcript only while the page is visible. Answers the reply collected.
 */
async function coveredDeepseekTurn(t, extension) {
  const bridge = await startBridge(t, {
    ...extension ? { extension } : {},
    pageFor: ({ host }) => (providerAt(host) === 'deepseek'
      ? pageOf('deepseek', { behaviour: { replyHtml: replyOf('deepseek', ['Done.']) } }) : undefined),
  });
  const client = surfaceClient(bridge, 'deepseek', { nativeModeId: 'chat' });
  const session = await openChat(client);
  const { turn, sent } = await sendTurn(client, session, 'Say done.');
  const tabId = Number(sent.session.browserTargetId.slice('tab:'.length));
  const inWorker = (expression) => bridge.browser.inWorker(bridge.extensionId, expression);
  const visibility = () => inWorker(`chrome.scripting.executeScript({ target: { tabId: ${tabId} },
    func: () => document.visibilityState }).then(([reading]) => reading.result)`);
  assert.equal(await visibility(), 'visible', 'the send was acknowledged in a page that reads visible');
  await inWorker(`(async () => {
    const tab = await chrome.tabs.get(${tabId});
    await chrome.tabs.create({ windowId: tab.windowId, url: 'about:blank', active: true });
  })()`);
  await sleep(1_000);
  assert.equal(await visibility(), 'visible', 'the turn holds its tab, whose focus emulation keeps it visible');
  return collectReply(client, { ...session, conversationLocator: PROVIDERS.deepseek.minted }, turn, 30_000);
}

test('a DeepSeek page whose window brings another tab to its front after the send still draws its reply, collected',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    assert.equal(await coveredDeepseekTurn(t), 'Done.');
  });

test('without focus emulation, a page behind its window\'s own page reads hidden and is refused',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const unemulated = await mutant(t, 'dispatcher.js', 'await emulateFocus(chromeApi, tabId);', '');
    await assert.rejects(coveredDeepseekTurn(t, unemulated), /open_session:.*"status":"unknown".*page is hidden/);
  });

/**
 * A first turn of `providerId`, whose page shows a placeholder conversation of its own for a second before it names the
 * conversation, through `extension`; answers each conversation the observations named until then.
 */
async function mintedChat(t, providerId, extension) {
  const { placeholder, minted } = PROVIDERS[providerId];
  const bridge = await startBridge(t, {
    ...extension ? { extension } : {},
    pageFor: ({ host }) => (providerAt(host) === providerId
      ? pageOf(providerId, { behaviour: { placeholder, mintDelayMs: 1_500 } })
      : undefined),
  });
  const client = surfaceClient(bridge, providerId, { nativeModeId: 'chat' });
  const session = await openChat(client);
  const { turn } = await sendTurn(client, session, 'Start a chat.');
  const named = [];
  for (let reading = 0; reading < 20 && named.at(-1) !== minted; reading += 1) {
    named.push((await ok(client, 'observe', turn, session)).session.conversationLocator ?? null);
    await new Promise((resolve) => { setTimeout(resolve, 250); });
  }
  return { bridge, client, session, turn, named };
}

// ChatGPT names a first turn's chat by a placeholder of its own, and Kimi by a provisional id, before the chat's id.
for (const [providerId, name] of [['openai', 'ChatGPT'], ['moonshot', 'Kimi']]) {
  test(`a ${name} chat is named only once the page names it, and is found again by that name in its one tab`,
    { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
      const { minted, newChat } = PROVIDERS[providerId];
      const { bridge, client, session, turn, named } = await mintedChat(t, providerId);
      assert.equal(named.at(-1), minted);
      assert.ok(named.length > 1 && named.slice(0, -1).every((locator) => locator === null), JSON.stringify(named));
      const bound = { sessionClaim: session.sessionClaim, conversationLocator: minted };
      assert.equal((await ok(client, 'observe', turn, bound)).session.conversationLocator, minted);
      const tabs = await bridge.browser.tabs(bridge.extensionId);
      assert.equal(tabs.filter(({ url }) => url.startsWith(new URL(newChat).origin)).length, 1);
    });
}

test('a page whose placeholder is taken for a conversation fails the first turn\'s reading',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const noPlaceholder = await mutant(t, 'provider-contracts.js', ", placeholderPrefix: 'local-chatgpt%3A'", '');
    await assert.rejects(mintedChat(t, 'openai', noPlaceholder), /observed conversation id is invalid/);
  });

// A turn whose delivery stayed unknown is read once on its conversation loaded again, where the page draws the
// transcript the provider keeps (here, what the fixture serves at each load): the turn's message there is the turn
// delivered, and neither it nor a reply after its anchor proves it unsent. Only from the send deadline on: each read
// here is of a turn its record says started that long ago.
const sentLongAgo = (turn) => ({ ...turn, startedAtMs: turn.startedAtMs - SEND_DEADLINE_MS - 1_000 });

/** A bound chat of `providerId` whose page draws `kept()` as its transcript at each load, and `late()` later. */
async function keptConversation(t, providerId, kept, late = () => ({})) {
  const bridge = await startBridge(t, {
    pageFor: ({ host }) => (providerAt(host) === providerId
      ? pageOf(providerId, { behaviour: { transcriptHtml: kept(), ...late() } }) : undefined),
  });
  const client = surfaceClient(bridge, providerId, { nativeModeId: MODES[providerId] });
  const session = { sessionClaim: `session:${providerId}-kept`, conversationLocator: PROVIDERS[providerId].minted };
  await ok(client, 'open_session', { mode: 'attach' }, session);
  return { client, session };
}

test('a turn read on its conversation loaded again is delivered where the provider kept it, and unsent where it did not',
  { skip: NOT_RUN, timeout: 180_000 }, async (t) => {
    const providerId = 'anthropic';
    const earlier = transcriptOf(providerId, [['Ask 1.', ['Answer 1.']]]);
    let kept = earlier;
    const { client, session } = await keptConversation(t, providerId, () => kept);

    // The provider never kept this turn, though the sending page drew it.
    const { turn: lost } = await sendTurn(client, session, 'Lost turn.');
    assert.equal((await ok(client, 'observe', lost, session)).value.state, 'running', 'the sending page drew it');
    const unsent = await client.invoke('observe', { ...sentLongAgo(lost), reload: true }, session);
    assert.equal(unsent.status, 'unknown', JSON.stringify(unsent));
    assert.ok(unsent.detail.startsWith(`${TURN_NOT_SENT}: `), unsent.detail);
    assert.equal(unsent.sent, false, 'the conversation loaded again proves it unsent');

    // The provider kept this one and its reply.
    const { turn: delivered } = await sendTurn(client, session, 'Kept turn.');
    kept = earlier + transcriptOf(providerId, [['Kept turn.', ['Kept answer.']]]);
    const read = await ok(client, 'observe', { ...sentLongAgo(delivered), reload: true }, session);
    assert.equal(read.value.state, 'completed', JSON.stringify(read.value));
    assert.equal(await collectReply(client, session, delivered, 30_000), 'Kept answer.');
  });

// A conversation loaded again may draw its newest turns a few seconds after its account: the read waits for the turn's
// own message, so a turn the provider kept is never read as unsent while its page is still drawing it.
test('a turn whose conversation loaded again draws it late is read delivered, never unsent',
  { skip: NOT_RUN, timeout: 180_000 }, async (t) => {
    const providerId = 'anthropic';
    const earlier = transcriptOf(providerId, [['Ask 1.', ['Answer 1.']]]);
    let late = {};
    const { client, session } = await keptConversation(t, providerId, () => earlier, () => late);
    const { turn } = await sendTurn(client, session, 'Late turn.');
    late = { lateTranscriptHtml: transcriptOf(providerId, [['Late turn.', ['Late answer.']]]), lateTranscriptMs: 3_000 };
    const read = await client.invoke('observe', { ...sentLongAgo(turn), reload: true }, session);
    assert.equal(read.status, 'ok', JSON.stringify(read));
    assert.equal(read.value.state, 'completed', JSON.stringify(read.value));
  });
