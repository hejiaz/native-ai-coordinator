// Each provider's fixture page, in the markup its shipped contract reads: the account, the mode and model controls,
// the composer and Send, the transcript, a user message and a reply, each drawn in the unit its provider keys it by.
// Account names, ids and texts are synthetic; a `{unit}` in an attribute is each drawn message's own key (see
// provider-page.js).
import { TERMINAL_MARKUP } from '../../content-fixture.js';
import { providerPage } from './provider-page.js';

export const OWNER = 'Owner Name';
export const OWNER_EMAIL = 'owner@example.com';
export const AVATAR_ID = 'abCd1e2FghIjKl_MnOpQRs-t';
export const GROK_USER = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
export const GLM_PHOTO = 'ACg8ocJ0123456789abcdef';
export const CONVERSATION = '0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9';

/** The page's transcript, its user message template, and a reply template's slot for text. */
const user = (html) => `<template data-user-template>${html}</template>`;
const send = (html) => `<span data-send-slot></span><template data-send-template>${html}</template>`;
const menu = (name) => `<div data-menu="${name}"></div>`;

/**
 * Each provider's page: `account` (shown, or none when signed out), `parts` of the app around it, and the reply's
 * markup for a text of paragraphs. `newChat` is its contract's new-chat URL and `minted` the chat a first turn mints.
 */
export const PROVIDERS = {
  openai: {
    newChat: 'https://chatgpt.com/',
    minted: `https://chatgpt.com/c/${CONVERSATION}`,
    placeholder: 'https://chatgpt.com/c/local-chatgpt%3A640c8ded-8015-4922-886e-8a8ecbf0671a',
    account: `<button data-testid="workspace-switcher-trigger"><span>${OWNER}</span><span>Plus</span></button>`,
    // The profile button whose menu shows the account, as on a page that shows it nowhere else.
    menuAccount: '<button aria-label="Open profile menu" data-menu-button="profile">P</button>' +
      '<div data-menu="profile"></div>',
    app: (account, { mode = 'Chat' } = {}) => `${account}
      <button aria-label="Select ChatGPT model" data-menu-button="model"><div data-tooltip-overflow-target><span>
        <span><span>Thinking effort</span></span></span></div></button>${menu('model')}
      <main><div data-transcript></div></main>
      <form><div role="group" aria-label="Composer mode">
        <button type="button" aria-pressed="${mode === 'Chat'}">Chat</button>
        <button type="button" aria-pressed="${mode === 'Work'}">Work</button></div>
        <div class="ProseMirror" contenteditable="true" role="textbox" data-editor></div>
        ${send('<button type="submit" aria-label="Send">Send</button>')}</form>
      ${user('<div data-turn-key="{unit}"><div data-user-message-bubble="true" data-slot></div></div>')}`,
    reply: (html) => '<div data-turn-key="{unit}"><div data-talvt-turn-state="complete" ' +
      'data-fixture-terminal-state="data-talvt-turn-state"><div data-chatgpt-selection-message-id="m-{unit}">' +
      `<div data-markdown-text-style>${html}</div></div></div></div>`,
  },
  anthropic: {
    newChat: 'https://claude.ai/new',
    minted: `https://claude.ai/chat/${CONVERSATION}`,
    // As drawn on 2026-12-03: an initial hidden from assistive technology, the name as text, then the plan; nothing in
    // the button is labelled (until then an avatar inside it was labelled with the name).
    account: '<button type="button" aria-haspopup="menu" data-testid="user-menu-button"><b aria-hidden="true">O</b>' +
      `<span dir="auto">${OWNER}</span><small><bdi>Max</bdi></small><span aria-hidden="true">v</span></button>`,
    app: (account) => `${account}
      <button data-testid="model-selector-dropdown" aria-label="Model: Opus 5.5 High" data-menu-button="model">
        Opus 5.5</button>${menu('model')}
      <main><div data-transcript></div><div contenteditable="true" data-editor></div>
        ${send('<button aria-label="Send message">Send</button>')}</main>
      ${user('<div data-testid="transcript-row" data-index="{unit}"><article data-perf-row="human">' +
        '<div data-testid="user-message"><p data-slot></p></div></article></div>')}`,
    // Claude draws each message in a transcript row that carries its index in the chat, and its role on an article
    // inside the row (as drawn since 2026-12-03); a reply is an assistant row.
    reply: (html) => '<div data-testid="transcript-row" data-index="{unit}"><article data-perf-row="assistant">' +
      `<div data-testid="assistant-message"><div class="standard-markdown">${html}</div></div></article></div>`,
  },
  google: {
    newChat: 'https://gemini.google.com/app',
    minted: 'https://gemini.google.com/app/1a2b3c4d5e6f',
    account: `<a gem-open-account-menu aria-label="Google Account: ${OWNER} (${OWNER_EMAIL})">G</a>`,
    app: (account) => `${account}
      <button aria-label="Open mode picker, currently Flash" data-menu-button="model">Flash</button>${menu('model')}
      <chat-window><div data-transcript></div></chat-window>
      <rich-textarea><div class="ql-editor" contenteditable="true" data-editor></div></rich-textarea>
      ${send('<button aria-label="Send message">Send</button>')}
      ${user('<div class="conversation-container" id="c{unit}"><user-query><div class="query-text" data-slot></div>' +
        '</user-query></div>')}`,
    reply: (html) => '<div class="conversation-container" id="c{unit}"><model-response>' +
      `<message-content>${html}</message-content></model-response></div>`,
  },
  xai: {
    newChat: 'https://grok.com/',
    minted: `https://grok.com/c/${CONVERSATION}`,
    account: `<img alt="" src="https://assets.grok.com/users/${GROK_USER}/profile-picture.webp">`,
    app: (account) => `${account}
      <button aria-label="Model: Fast" data-menu-button="model">Fast</button>${menu('model')}
      <main><div data-transcript></div><div contenteditable="true" data-editor></div>
        ${send('<button type="submit">Send</button>')}</main>
      ${user('<div data-plane-row="gateway:{unit}"><div id="response-{unit}" data-user-message-row data-slot></div></div>')}`,
    reply: (html) => '<div data-plane-row="gateway:{unit}"><div id="response-{unit}"><div data-testid="assistant-message">' +
      `<div class="response-content-markdown">${html}</div></div></div></div>`,
  },
  moonshot: {
    newChat: 'https://www.kimi.ai/',
    minted: 'https://www.kimi.ai/chat/11111111-2222-4333-8444-555555555555',
    // A first turn shows a provisional id until its reply begins, then the chat's final id, a hex UUID.
    placeholder: 'https://www.kimi.ai/chat/d3k1m2n3-o4p5-q6r7-s8t9-u0v1w2x3y4z5',
    account: '<div class="user-area"><button class="user-profile-trigger" data-testid="sidebar-user-menu-trigger">' +
      `<img class="user-avatar" alt="${OWNER}"><span class="user-name">${OWNER}</span></button></div>`,
    // Its model button shows the model's .name and its effort (2026-11-17 capture).
    app: (account) => `${account}<div data-transcript></div>
      <div class="current-model" data-testid="model-select-trigger" aria-haspopup="menu" data-menu-button="model">
        <div class="model-name"><span class="name">K3.1 Pro</span> <span>High</span></div></div>${menu('model')}
      <div class="chat-input-editor" contenteditable="true" data-lexical-editor="true" role="textbox" data-editor></div>
      ${send('<div class="send-button-container">Send</div>')}
      ${user('<div class="chat-content-item chat-content-item-user" data-archer-id="{unit}">' +
        '<div class="user-content" data-slot></div></div>')}`,
    // A reply holds a thinking block and then the answer, each a markdown container.
    reply: (html) => '<div class="chat-content-item chat-content-item-assistant" data-archer-id="{unit}">' +
      '<div class="segment-content">' +
      '<div class="thinking-container"><div class="markdown-container"><div class="markdown"><p>Thinking.</p>' +
      `</div></div></div><div class="markdown-container"><div class="markdown">${html}</div></div></div></div>`,
  },
  zhipu: {
    newChat: 'https://chat.z.ai/',
    minted: `https://chat.z.ai/c/${CONVERSATION}`,
    account: `<img alt="User profile" src="https://lh3.googleusercontent.com/a/${GLM_PHOTO}=s96-c">`,
    // Its "Select a model" button shows the model's name first, then an icon (2026-11-17 capture).
    app: (account) => `${account}<button type="button" aria-label="Select a model" data-menu-button="model"><div>
      <span>GLM-5.2</span><span></span></div></button>${menu('model')}
      <div data-transcript></div><textarea id="chat-input" data-editor></textarea>
      ${send('<button type="submit" class="sendMessageButton">Send</button>')}
      ${user('<div class="user-message" id="message-{unit}"><div class="markdown-prose" data-slot></div></div>')}`,
    reply: (html) => `<div id="message-{unit}"><div class="chat-assistant"><div class="markdown-prose">${html}</div></div></div>`,
  },
  deepseek: {
    newChat: 'https://chat.deepseek.com/',
    minted: `https://chat.deepseek.com/a/chat/s/${CONVERSATION}`,
    account: `<img alt="" src="https://static.deepseek.com/user-avatar/${AVATAR_ID}">`,
    app: (account, { search = false } = {}) => `${account}
      <div class="ds-virtual-list"><div data-transcript></div></div><textarea data-editor></textarea>
      <div class="ds-toggle-button" role="button" aria-pressed="false" data-toggle><span>DeepThink</span></div>
      <div class="ds-toggle-button" role="button" aria-pressed="${search}" data-toggle><span>Search</span></div>
      <input type="file">
      ${send('<div role="button" class="ds-button ds-button--primary ds-button--filled ds-button--circle" ' +
        'style="display: inline-block; width: 32px; height: 32px; border-radius: 50%"></div>')}
      ${user('<div data-virtual-list-item-key="{unit}"><div class="ds-message"><div class="ds-collapsible-text" data-slot>' +
        '</div></div></div>')}`,
    reply: (html) => '<div data-virtual-list-item-key="{unit}"><div class="ds-message">' +
      `<div class="ds-markdown ds-assistant-message-main-content">${html}</div></div></div>`,
  },
};

/**
 * A provider's page: signed in unless `signedOut`, showing its account only in its profile menu where `menuAccount`,
 * its app drawn with `options`, and `behaviour` (see provider-page.js) merged over the provider's own, which mints its
 * conversation on a first turn.
 */
export function pageOf(providerId, { signedOut = false, menuAccount = false, options = {}, behaviour = {} } = {}) {
  const provider = PROVIDERS[providerId];
  const shown = signedOut ? '' : menuAccount ? provider.menuAccount : provider.account;
  // An account drawn late is held in a part the page unwraps as it draws it (see provider-page.js).
  const account = behaviour.accountDelaysMs ? `<div data-late-account>${shown}</div>` : shown;
  const menus = menuAccount || behaviour.menus ? {
    ...menuAccount ? { profile: { html: provider.account } } : {},
    ...behaviour.menus,
  } : undefined;
  return providerPage({
    app: provider.app(account, options),
    behaviour: {
      minted: provider.minted, ...OWN_BEHAVIOUR[providerId], ...behaviour, ...menus ? { menus } : {},
    },
  });
}

/**
 * Each provider's model menu as its contract reads it: an entry of each of `names`, `checked` the one chosen, drawn as
 * the provider draws an entry (`entryHtml`, see provider-page.js), and what its button shows of the chosen one, as its
 * captures show (`button`). chatgpt.com's button shows no model ("Thinking effort"), and DeepSeek has no model menu.
 */
export function modelMenuOf(providerId, names, checked) {
  return { model: { checked, entries: names.map((name) => ({ name })), ...MODEL_MENUS[providerId] } };
}

const MODEL_MENUS = {
  openai: {},
  anthropic: { button: { attribute: 'aria-label', template: 'Model: {name} High' } },
  google: {
    entryHtml: '<gem-menu-item role="menuitemradio" data-mode-id="m{index}" aria-checked="{checked}">' +
      '<gem-menu-item-content><div></div><div><span> Everyday help </span><div>{name}</div></div><div></div>' +
      '</gem-menu-item-content></gem-menu-item>',
    button: { attribute: 'aria-label', template: 'Open mode picker, currently {short}' },
  },
  xai: { button: { attribute: 'aria-label', template: 'Model: {name}' } },
  moonshot: {
    entryHtml: '<button type="button" role="menuitemradio" aria-checked="{checked}" data-testid="model-option">' +
      '<span class="model-item-content"><span class="model-name"><span class="name">{name}</span></span>' +
      '<span class="desc">For everyday tasks</span></span></button>',
    button: { part: '.name', template: '{name}' },
  },
  zhipu: {
    entryHtml: '<button type="button" aria-label="model-item" data-selected="{checked}"><span>{name}</span></button>',
    button: { part: 'span', template: '{name}' },
  },
};

/**
 * What a provider's page does of its own: DeepSeek's Send shows disabled by class until the composer holds text, and
 * its transcript draws only when shown; Kimi's composer is a Lexical editor, which keeps its own text.
 */
const OWN_BEHAVIOUR = {
  deepseek: { sendDisabledClass: 'ds-button--disabled', paintGated: true },
  // A 5,460-character paste into kimi.ai's composer leaves the turn unsent while the page's text grows at each
  // re-paste, which is read as kimi.ai attaching the paste beside the composer. That is the one length seen, so the
  // threshold sits below it; whether, and from what length, kimi.ai attaches a paste is not known.
  moonshot: { editor: 'model', pasteAttachOver: 4000 },
};

/** A conversation's earlier turns: each a user message of `asks[i]` and a reply of `answers[i]`'s paragraphs. */
export function transcriptOf(providerId, turns) {
  const template = PROVIDERS[providerId].app('', {}).match(/<template data-user-template>(.*?)<\/template>/s)[1];
  return turns.map(([ask, paragraphs]) => template.replace(/(data-slot[^>]*>)/, `$1${ask}`) +
    replyOf(providerId, paragraphs)).join('');
}

/** A reply of `paragraphs`, each its own block, as the provider renders it. */
export function replyOf(providerId, paragraphs) {
  return replyMarkup(providerId, paragraphs.map((text) => `<p>${text}</p>`).join(''));
}

/** A finished reply whose answer is the markup `answer`, as the provider renders it, with its terminal marker. */
export function replyMarkup(providerId, answer) {
  const html = PROVIDERS[providerId].reply(answer);
  const marker = TERMINAL_MARKUP[providerId];
  return marker ? html.replace(/<\/[^>]+>$/, `<span data-fixture-terminal>${marker}</span>$&`) : html;
}
