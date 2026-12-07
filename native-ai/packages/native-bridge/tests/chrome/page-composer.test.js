import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { parseHTML } from 'linkedom';

import { TURN_NOT_SENT } from '../../extension/protocol-contract.js';
import { PROVIDER_CONTRACTS } from '../../extension/provider-contracts.js';
import { resolveSurfaceProfile } from '../../extension/surface-contract.js';
import { startBridge } from './harness/bridge.js';
import { EXTENSION_DIRECTORY, NOT_RUN, launchChrome, scratch, sleep } from './harness/chrome.js';
import { serveFixtures } from './harness/fixtures.js';
import { PROVIDERS, pageOf, replyOf } from './pages/providers.js';
import { collectReply, mutant, openChat, pageLog, providerAt, sendTurn, surfaceClient, untilTurn } from './pages/turns.js';

/**
 * chatgpt.com's composer as a turn meets it: a rich editor that keeps its own text, holding a saved draft from load,
 * and takes only typing over the selection it last saw; Send renders only while that text is held.
 */
const chatgpt = () => pageOf('openai', {
  behaviour: {
    editor: 'model', send: 'whenText', draft: 'An earlier draft.',
    replyHtml: replyOf('openai', ['Done.']),
  },
});

/**
 * kimi.ai's composer as its pages draw it: a Lexical editor (it says so on its element) that keeps its own text
 * and takes only typing over the selection it last saw. `draft` is a turn the page refused and put back, which the
 * editor restores at load.
 */
const kimi = (behaviour = {}) => pageOf('moonshot', {
  behaviour: { replyHtml: replyOf('moonshot', ['Done.']), ...behaviour },
});
const REFUSED = 'A planner message the page refused and put back in its composer.';

/**
 * One turn of `text` through the bridge with `extension`, on the page `page` serves for `providerId`; answers what the
 * page sent and received.
 */
async function turnOn(t, providerId, page, text, extension, attachments) {
  const bridge = await startBridge(t, {
    ...extension ? { extension } : {},
    pageFor: ({ host }) => (providerAt(host) === providerId ? page : undefined),
  });
  const modes = Object.keys(PROVIDER_CONTRACTS.find((entry) => entry.providerId === providerId).contract.modes);
  const client = surfaceClient(bridge, providerId, { nativeModeId: modes.includes('chat') ? 'chat' : modes[0] });
  const session = await openChat(client);
  const { turn, sent, error } = await sendTurn(client, session, text, attachments)
    .catch((raised) => ({ error: raised }));
  const log = () => pageLog(bridge, new URL(PROVIDERS[providerId].newChat).origin);
  return { client, session, turn, sent, error, log };
}

// A turn's input files are dropped onto its composer as a person drops them, by Chrome's own drag of the files the app
// wrote for it, each whole under its name, and the page sends them with the turn's text, which holds none of their
// contents; a page that takes no dropped file is never sent to (owner, 2026-11-29: Chrome's own drag carries a submit's files).
const ATTACHED = [{ name: 'model-profiles.md', text: '# Profiles\n\nWhat each mode is good at.\n' },
  { name: 'reply.md', text: 'A step\'s whole reply.' }];

/** The turn's files written where the app writes them, and the send's attachments naming them by path. */
async function written(t, files = ATTACHED) {
  const folder = await mkdtemp(join(tmpdir(), 'attached-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return Promise.all(files.map(async ({ name, text }) => {
    await writeFile(join(folder, name), text);
    return { name, path: join(folder, name) };
  }));
}

async function attachedTurn(t, providerId, behaviour = {}) {
  const page = pageOf(providerId, { behaviour: { replyHtml: replyOf(providerId, ['Done.']), ...behaviour } });
  return turnOn(t, providerId, page, 'Read the attached files.', undefined, await written(t));
}

for (const providerId of Object.keys(PROVIDERS)) {
  test(`a ${providerId} turn's files are dropped onto its composer, shown attached, and sent with its text`,
    { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
      const { sent, error, log } = await attachedTurn(t, providerId);
      assert.ok(sent, `the send answered ok: ${error}`);
      const shown = await log();
      assert.deepEqual(shown.dropped.map(({ name, text }) => ({ name, text })), ATTACHED, 'each file whole, by name');
      assert.deepEqual(shown.sentFiles, [['model-profiles.md', 'reply.md']], 'the files went with the one send');
      assert.deepEqual(shown.sent, ['Read the attached files.'], "the message holds no file's contents");
      assert.equal(shown.untrustedDrags, 0, 'no drag event a script made');
    });
}

// Seen live 2026-11-29: gemini.google.com, kimi.ai and claude.ai
// prevented the default of a script-made drag's every event and showed no file. Chrome's own drag reaches the layer
// such a page draws once the drag enters it.
for (const providerId of ['google', 'moonshot', 'anthropic']) {
  test(`a ${providerId} page that takes a drop only on the layer it draws once a person's drag enters is sent the ` +
    'files', { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const { sent, error, log } = await attachedTurn(t, providerId, { takesDrops: 'layer' });
    assert.ok(sent, `the send answered ok: ${error}`);
    const shown = await log();
    assert.deepEqual(shown.dropped.map(({ name, text }) => ({ name, text })), ATTACHED, 'each file whole, by name');
    assert.deepEqual(shown.sentFiles, [['model-profiles.md', 'reply.md']]);
    assert.equal(shown.untrustedDrags, 0, 'no drag event a script made');
  });
}

// Seen live 2026-12-01: chat.z.ai names a dropped file on its card at once, spins while it uploads, and its
// Send refuses meanwhile, keeping the text; four GLM turns pressed Send that soon and were never sent.
test('a page whose dropped files upload a while after they show, spinning, is sent them once, by a press after the ' +
  'upload', { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
  const { sent, error, log } = await attachedTurn(t, 'zhipu', { uploadMs: 4_000 });
  assert.ok(sent, `the send answered ok: ${error}`);
  const shown = await log();
  assert.ok(shown.refusedUploading <= 1, `at most a press per 15 s was refused (${shown.refusedUploading})`);
  assert.deepEqual(shown.sentFiles, [['model-profiles.md', 'reply.md']]);
  assert.deepEqual(shown.sent, ['Read the attached files.']);
});

// Seen live 2026-12-01: GLM's Send refused while its file uploaded, keeping the text. What tells the submit so is the
// page's own answer to the press, the composer still holding the text, not how the page draws the upload.
test('a page whose Send refuses while a dropped file uploads, drawing no spinner, is sent the turn once a later press ' +
  'is taken, once', { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
  const { sent, error, log } = await attachedTurn(t, 'zhipu', { uploadMs: 4_000, uploadSpins: false });
  assert.ok(sent, `the send answered ok: ${error}`);
  const shown = await log();
  assert.deepEqual(shown.sent, ['Read the attached files.'], 'sent once, after the upload');
  assert.deepEqual(shown.sentFiles, [['model-profiles.md', 'reply.md']]);
});

// An upload can outlast the submit's one operation (its deadline is set 3 s before the host's 30 s wait ends). The
// turn's observations press Send while the composer keeps its text, until the send deadline, so a file that takes a
// minute to upload is sent with its turn, once: whether its page disables Send meanwhile (chatgpt.com, 2026-11-29) or
// refuses the press, keeping the text (chat.z.ai, 2026-12-01).
for (const [kind, behaviour] of [['disables Send', { uploadDisablesSend: true }],
  ['refuses Send, keeping the text,', { uploadSpins: false }]]) {
  test(`a page that ${kind} while a dropped file uploads for a minute is sent the turn and its files once, after the ` +
    'upload', { skip: NOT_RUN, timeout: 240_000 }, async (t) => {
    const { client, session, turn, sent, error, log } = await attachedTurn(t, 'zhipu', { uploadMs: 60_000, ...behaviour });
    assert.ok(sent, `the send answered ok: ${error}`);
    await untilTurn(client, session, turn, 'completed', 150_000);
    const shown = await log();
    assert.deepEqual(shown.sent, ['Read the attached files.'], 'sent once, after the upload');
    assert.deepEqual(shown.sentFiles, [['model-profiles.md', 'reply.md']]);
    assert.ok(shown.refusedUploading <= 5, `at most a press per 15 s was refused (${shown.refusedUploading})`);
  });
}

// Seen live 2026-12-01: claude.ai took the drop, and the app refused both Claude Research turns unsent, reading the
// file's card as still uploading ("still animating"). A card that animates says nothing about whether Send is taken.
test('a page whose file cards animate for good, and whose Send is taken at once, is sent the files', {
  skip: NOT_RUN, timeout: 120_000 }, async (t) => {
  const { sent, error, log } = await attachedTurn(t, 'anthropic', { cardAnimates: true });
  assert.ok(sent, `the send answered ok: ${error}`);
  const shown = await log();
  assert.deepEqual(shown.sent, ['Read the attached files.']);
  assert.deepEqual(shown.sentFiles, [['model-profiles.md', 'reply.md']]);
});

test('a page that takes no dropped file is never sent to, is closed, and the send names what the page offered for files',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const { sent, error, log } = await attachedTurn(t, 'anthropic', { takesDrops: false });
    assert.equal(sent, undefined, 'the send was refused');
    assert.match(String(error), new RegExp(`${TURN_NOT_SENT}.*the page took no dropped file`));
    // The pending chat's page kept whatever it took of the drop, so it is closed, and no later turn is sent from it.
    await assert.rejects(log(), /^Error: 0 pages at /);
  });

test('a ChatGPT turn is typed into its editor over the draft it holds, and sent once by its one Send',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const { client, session, turn, sent, error, log } = await turnOn(t, 'openai', chatgpt(), 'Route this task.');
    assert.ok(sent, `the send answered ok: ${error}`);
    const { sent: texts, sends, writes } = await log();
    assert.deepEqual(texts, ['Route this task.'], 'the page sent the turn text, not the draft');
    assert.equal(sends, 1);
    assert.equal(writes, 1, 'one write took the place of the draft');
    assert.equal(await collectReply(client, session, turn, 30_000), 'Done.');
  });

test('a composer written only as its element\'s text never sends on a rich editor',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const untyped = await mutant(t, 'turn-send.js', 'environment.insertText?.(composer, text) === true', 'false');
    const { sent, log } = await turnOn(t, 'openai', chatgpt(), 'Route this task.', untyped);
    assert.equal(sent, undefined, 'the send was refused');
    assert.equal((await log()).sends, 0);
  });

test('a Kimi turn is written over the draft its editor restored at load, and sent once; an unsent turn is taken ' +
  'back out of it', { skip: NOT_RUN, timeout: 180_000 }, async (t) => {
  const written = await turnOn(t, 'moonshot', kimi({ draft: REFUSED }), 'Route this task.');
  assert.ok(written.sent, `the send answered ok: ${written.error}`);
  const { sent, sends } = await written.log();
  assert.deepEqual(sent, ['Route this task.'], 'the page sent the turn text, not the draft');
  assert.equal(sends, 1);

  // A Send that never shows leaves the turn unsent; its text, written over the draft, is taken back out.
  const unsent = await turnOn(t, 'moonshot', kimi({ draft: REFUSED, send: 'never' }), 'Route this task.');
  assert.match(String(unsent.error), new RegExp(TURN_NOT_SENT));
  let shown = await unsent.log();
  for (let read = 0; read < 50 && shown.composer !== ''; read += 1) {
    await sleep(100);
    shown = await unsent.log();
  }
  assert.equal(shown.composer, '', 'the unsent turn was taken back out of the composer');
  assert.equal(shown.sends, 0);
});

test('a long multi-line Kimi turn is typed over the long draft its editor restored, never pasted, and sent once with '
  + 'its line breaks', { skip: NOT_RUN, timeout: 180_000 }, async (t) => {
  // Sizes seen on Kimi: a 47,776-character message restored at load, and a 5,460-character brief of 58 lines, whose
  // paste kimi.ai appears to take as an attachment (see pages/providers.js).
  const draft = 'A planner message the page refused and put back. '.repeat(1000).slice(0, 47_776);
  const text = Array.from({ length: 58 }, (_, line) => `Line ${line + 1}: ${'route this task '.repeat(5)}`.trim())
    .join('\n');
  assert.ok(text.length > 4000);
  const { sent, error, log } = await turnOn(t, 'moonshot', kimi({ draft }), text);
  assert.ok(sent, `the send answered ok: ${error}`);
  const shown = await log();
  assert.equal(shown.attachments, 0, 'nothing became an attachment');
  assert.deepEqual(shown.sent, [text], 'the editor held the turn in its lines, not the draft');
  assert.equal(shown.sends, 1);
});

test('a multi-line Kimi turn reaches its editor with its line breaks',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const text = 'Route this task.\nReport back in two lines.';
    const { sent, error, log } = await turnOn(t, 'moonshot', kimi(), text);
    assert.ok(sent, `the send answered ok: ${error}`);
    assert.deepEqual((await log()).sent, [text], 'the editor held the turn in its lines, not as one paragraph');
  });

/**
 * ChatGPT's composer holding a Deep research turn its submit refuses to send (seen 2026-11-04): a planner prompt the
 * page restored into the new chat as a draft, the Deep research mention picked at the draft's end, inside its last
 * paragraph, and the worker's brief written after the mention.
 */
const RESTORED = readFileSync(new URL('../fixtures/chatgpt-restored-draft-composer.html', import.meta.url), 'utf8');

/** The brief that follows the mention in a composer fixture, a line per paragraph. */
function briefOf(kept) {
  const { document } = parseHTML(`<html><body>${kept}</body></html>`);
  const mention = document.querySelector('[app-mention-name="deep-research"]');
  let first = '';
  for (let node = mention.nextSibling; node; node = node.nextSibling) first += node.textContent;
  const lines = [first];
  for (let paragraph = mention.parentElement.nextElementSibling; paragraph; paragraph = paragraph.nextElementSibling) {
    lines.push(paragraph.textContent);
  }
  return lines.join('\n');
}

const BRIEF = briefOf(RESTORED);

/**
 * Runs in the content script's world of a page holding a composer: takes `turn` back out of it as an unsent turn is
 * (`write` false), or writes it as a submit does and then takes it back (`write` true), through the page's own
 * environment. Answers what the composer showed after each step: whether it held the turn, its text without the mention
 * and without white space, and its mentions.
 */
async function composeIn({ profile, turn, write }) {
  /* eslint-disable no-undef -- this runs in the page's content-script world, not in Node. */
  const { compact, composerContent, composerHolds, takeBack, writeUntilHeld } =
    await import(chrome.runtime.getURL('turn-send.js'));
  const { composerShows } = await import(chrome.runtime.getURL('turn-observe.js'));
  for (let poll = 0; globalThis.nativeAiPageEnvironment === undefined && poll < 100; poll += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  const environment = globalThis.nativeAiPageEnvironment;
  const composer = () => document.querySelector(profile.controls.composer);
  const shown = () => ({
    text: compact(composerContent(composer())),
    held: composerHolds(profile, environment, turn),
    mentions: composer().querySelectorAll('[app-mention-name="deep-research"]').length,
  });
  const steps = [];
  if (write) {
    await writeUntilHeld(profile, environment, turn);
    steps.push(shown());
    await takeBack(profile, environment, () => composerHolds(profile, environment, turn));
  } else {
    await takeBack(profile, environment, () => composerShows(profile, environment, { textStart: turn }));
  }
  steps.push(shown());
  return steps;
  /* eslint-enable no-undef */
}

test('a draft ChatGPT restored before a Deep research mention, in the composer seen 2026-11-04, is never ' +
  'deleted in front of the mention: the composer never holds the turn written after it, so its submit refuses it ' +
  'unsent, and an unsent turn is taken back from after the mention alone',
{ skip: NOT_RUN, timeout: 120_000 }, async (t) => {
  const { contract } = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'openai');
  const profile = resolveSurfaceProfile(contract, { browserProfileId: 'profile-1', nativeModeId: 'deep_research' });
  const space = await scratch(t);
  const fixtures = await serveFixtures(t, ({ host }) => (providerAt(host) === 'openai'
    ? `<!doctype html><html><head><title>fixture</title></head><body><form>${RESTORED}` +
      '<button type="submit" aria-label="Send">Send</button></form></body></html>'
    : undefined));
  const browser = await launchChrome(space, fixtures.port);
  await browser.loadExtension(EXTENSION_DIRECTORY);
  const inPage = async (url, write) => {
    await browser.openPage(url);
    return browser.inContentScript(url, `(${composeIn})(${JSON.stringify({ profile, turn: BRIEF, write })})`);
  };
  const draft = parseHTML(`<html><body>${restoredDraft(RESTORED).composer}</body></html>`).document.body.textContent
    .replace(/\s+/g, '');
  const kept = { text: draft + BRIEF.replace(/\s+/g, ''), held: false, mentions: 1 };

  assert.deepEqual(await inPage('https://chatgpt.com/?written', true), [kept, kept],
    'the draft stayed before the mention, so the composer never held the brief alone, and nothing was taken back');
  assert.deepEqual(await inPage('https://chatgpt.com/?unsent', false), [{ text: draft, held: false, mentions: 1 }],
    'an unsent turn shown after the mention was taken back, the draft before it and the mention kept');
});

/**
 * ChatGPT's new-chat composer holding a Deep research worker's turn (two pages, seen 2026-11-06): the planner brief the
 * account's planner sent from its own tab a minute before, which ChatGPT restores into the worker's new chat as a
 * draft, a paragraph per line; the Deep research mention the open picked at the draft's end, inside its last
 * paragraph; and the worker's brief written after the mention. Taking the draft away with a change the editor reads as
 * Enter makes the page send the draft and the mention, without the brief, as the chat's first message.
 */
const PLANNER_DRAFTS = ['chatgpt-restored-planner-brief-composer.html',
  'chatgpt-restored-planner-brief-composer-2.html']
  .map((name) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'));

/** A composer fixture as its new chat opened, before the mention: the restored draft alone, and the mention. */
function restoredDraft(kept) {
  const { document } = parseHTML(`<html><body>${kept}</body></html>`);
  const mention = document.querySelector('[app-mention-name="deep-research"]');
  while (mention.parentElement.nextElementSibling) mention.parentElement.nextElementSibling.remove();
  while (mention.nextSibling) mention.nextSibling.remove();
  const picked = mention.outerHTML;
  mention.remove();
  return { composer: document.querySelector('[contenteditable="true"]').outerHTML, mention: picked };
}

/**
 * The "+" menu as chatgpt.com draws it, in the page's own world: it lists Deep research a moment after a primary press,
 * and the entry picked puts its mention at the caret, the end of the composer's text, inside its last paragraph.
 */
function plusMenu() {
  /* eslint-disable no-undef -- this runs in the fixture page, not in Node. */
  const menu = document.querySelector('[data-menu]');
  document.querySelector('[aria-label="Add files and more"]').addEventListener('pointerdown', () => {
    setTimeout(() => {
      menu.innerHTML = '<button type="button" data-plugin-impression-id="connector_openai_deep_research">' +
        'Deep research</button>';
      menu.firstElementChild.addEventListener('click', () => {
        menu.replaceChildren();
        const editor = document.querySelector('form [contenteditable="true"]');
        const last = editor.lastElementChild ?? editor.appendChild(document.createElement('p'));
        last.append(document.querySelector('template[data-mention]').content.cloneNode(true));
      });
    }, 50);
  });
  /* eslint-enable no-undef */
}

/** A signed-in new chat in Chat mode showing `composer`, with the "+" menu that picks `mention`. */
const newChatHolding = ({ composer, mention }) => '<!doctype html><html><head><title>fixture</title></head><body>' +
  '<button data-testid="workspace-switcher-trigger"><span>account-1</span></button>' +
  '<div role="group" aria-label="Composer mode"><button aria-pressed="true">Chat</button>' +
  '<button aria-pressed="false">Work</button></div>' +
  `<form><button type="button" aria-label="Add files and more"></button>${composer}` +
  '<button type="submit" aria-label="Send">Send</button></form><div data-menu></div>' +
  `<template data-mention>${mention}</template><script>(${plusMenu})();</script></body></html>`;

/**
 * Runs in the content script's world of such a new chat: opens the session there as a create does, then writes `turn`
 * as its submit does, through the page's own environment. ChatGPT's editor (ProseMirror: prosemirror-view's
 * readDOMChange) reads a change to its paragraphs that adds a paragraph break and no text as an Enter key, and
 * chatgpt.com sends on Enter what the editor held: each such change the editor showed in the meantime is a message the
 * page sent, named by the first and last words of what it held. Answers whether the open was ok, what the page sent,
 * whether the composer then held the turn, and its mentions.
 */
async function openThenWrite({ profile, request, turn }) {
  /* eslint-disable no-undef -- this runs in the page's content-script world, not in Node. */
  const { runContentOperation } = await import(chrome.runtime.getURL('content-operations.js'));
  const { composerHolds, writeUntilHeld } = await import(chrome.runtime.getURL('turn-send.js'));
  for (let poll = 0; globalThis.nativeAiPageEnvironment === undefined && poll < 100; poll += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  const environment = globalThis.nativeAiPageEnvironment;
  const editor = document.querySelector(profile.controls.composer);
  // The editor's content as it reads its paragraphs: their text, a mark for each mention, a break between them.
  const MENTION = '\uFFFC';
  const content = () => [...editor.children].map((paragraph) => [...paragraph.childNodes].map((node) =>
    (node.getAttribute?.('contenteditable') === 'false' ? MENTION : node.textContent)).join('')).join('\n');
  const readAsEnter = (before, after) => {
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
    let end = 0;
    while (end < before.length - start && end < after.length - start &&
      before[before.length - 1 - end] === after[after.length - 1 - end]) end += 1;
    const added = after.slice(start, after.length - end);
    return added.includes('\n') && !/\S/.test(added.replaceAll(MENTION, ''));
  };
  const sent = [];
  let shown = content();
  const observer = new MutationObserver(() => {
    const now = content();
    if (readAsEnter(shown, now)) sent.push(shown.replaceAll(MENTION, '[Deep research]'));
    shown = now;
  });
  observer.observe(editor, { childList: true, characterData: true, subtree: true });
  const opened = await runContentOperation(request, profile, environment, Date.now() + 20_000);
  await writeUntilHeld(profile, environment, turn);
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  observer.disconnect();
  return {
    opened: opened.status === 'ok' ? 'ok' : opened.detail,
    pageSent: sent.map((held) => `${held.slice(0, 40)} … ${held.slice(-40)}`),
    held: composerHolds(profile, environment, turn),
    mentions: editor.querySelectorAll('[app-mention-name="deep-research"]').length,
  };
  /* eslint-enable no-undef */
}

/** The create request of a ChatGPT session in `nativeModeId`, and that mode's profile. */
function chatgptCreate(nativeModeId) {
  const { contract } = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'openai');
  const profile = resolveSurfaceProfile(contract, { browserProfileId: 'profile-1', nativeModeId });
  const request = {
    requestId: 'request-open', operation: 'create_or_attach', payload: { mode: 'create' },
    binding: {
      surfaceKey: {
        providerId: 'openai', accountBindingId: 'account-binding-1', nativeModeId,
        modelId: 'provider_default', effortId: 'provider_default',
      },
      providerOrigin: contract.providerOrigin, browserProfileId: 'profile-1', accountId: 'account-1',
      browserTargetId: 'tab:1',
    },
  };
  return { profile, request };
}

/**
 * Real Chrome serving `pages` by name (`?page=`, any other load the first) as ChatGPT's new chat; answers a page's
 * openThenWrite of `turn`.
 */
async function newChatsIn(t, pages, { profile, request }) {
  const space = await scratch(t);
  const fixtures = await serveFixtures(t, ({ host, path }) => (providerAt(host) === 'openai'
    ? newChatHolding(pages[new URL(path, 'https://chatgpt.com').searchParams.get('page')] ?? Object.values(pages)[0])
    : undefined));
  const browser = await launchChrome(space, fixtures.port);
  const extensionId = await browser.loadExtension(EXTENSION_DIRECTORY);
  return async (name, turn) => {
    const url = `https://chatgpt.com/?page=${name}`;
    await browser.openPage(url);
    // The page is driven as the extension drives its own tab: its presses are trusted input to an owned tab.
    await browser.ownPage(extensionId, url);
    return browser.inContentScript(url, `(${openThenWrite})(${JSON.stringify({ profile, request, turn })})`);
  };
}

test('a Deep research turn opened on the planner brief ChatGPT restored into its new chat (seen 2026-11-06), ' +
  'or on the draft it restored (seen 2026-11-04), is written without a change its editor reads as Enter, so the page ' +
  'sends nothing, and the composer holds the brief alone after the mention',
{ skip: NOT_RUN, timeout: 180_000 }, async (t) => {
  const [first, second] = PLANNER_DRAFTS.map(restoredDraft);
  // A restored draft can also be one paragraph: taking it away leaves no paragraph.
  const oneParagraph = {
    composer: '<div contenteditable="true" role="textbox" class="ProseMirror"><p>A draft the page restored,<br>' +
      'on two lines of one paragraph.</p></div>',
    mention: first.mention,
  };
  const inPage = await newChatsIn(t, { oneParagraph, first, second, earlier: restoredDraft(RESTORED) },
    chatgptCreate('deep_research'));
  const wanted = { opened: 'ok', pageSent: [], held: true, mentions: 1 };

  assert.deepEqual(await inPage('oneParagraph', BRIEF), wanted,
    'a one-paragraph draft is taken away as text, and the brief written after the mention');
  for (const [index, name] of ['first', 'second'].entries()) {
    assert.deepEqual(await inPage(name, briefOf(PLANNER_DRAFTS[index])), wanted,
      `the ${name} page's planner brief was taken away without a change the editor reads as Enter, and the ` +
      'brief alone was then written after the mention');
  }
  assert.deepEqual(await inPage('earlier', BRIEF), wanted,
    'the draft restored on 2026-11-04 was taken away without a change the editor reads as Enter, and the brief alone ' +
    'was then written after the mention');
});

test('a Chat planner opened on the new-chat draft a Deep research worker left (seen 2026-11-06) opens in ' +
  'Chat, the draft and its mention gone without a change the editor reads as Enter, and holds its own turn alone',
{ skip: NOT_RUN, timeout: 120_000 }, async (t) => {
  // A worker's write leaves its brief after the mention in ChatGPT's new-chat composer, which the page keeps as the
  // account's next new-chat draft: the planner's new chat opens holding the planner brief, the mention, and the brief.
  const inPage = await newChatsIn(t, { inherited: { composer: PLANNER_DRAFTS[0], mention: '' } },
    chatgptCreate('chat'));

  assert.deepEqual(await inPage('inherited', 'Plan this task.\nReply with one JSON object.'),
    { opened: 'ok', pageSent: [], held: true, mentions: 0 },
    'the inherited draft went with its mention, so the new chat showed Chat chosen and held the planner turn alone');
});
