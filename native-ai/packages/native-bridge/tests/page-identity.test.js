import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readAccountAnswer } from '../extension/account-identify.js';
import { executeContentOperation, runContentOperation } from '../extension/content-operations.js';
import { readPageAccount, revealPageAccount } from '../extension/page-open.js';
import { resolveSurfaceProfile } from '../extension/surface-contract.js';
import { PROVIDER_CONTRACTS } from '../extension/provider-contracts.js';
import { readAccountIdentity } from '../extension/page-identity.js';
import { NO_ACCOUNT } from '../extension/protocol-contract.js';
import { pageEnvironment } from './page-environment.js';
import { validateAccountIdentityDescriptor } from './surface-check.js';
import { withTrustedInput } from './trusted-input.js';

/** The profile an identify reads a provider's page with: its contract, in its first mode. */
const providerProfile = ({ contract }) => resolveSurfaceProfile(contract,
  { browserProfileId: 'browser-profile:12345678-1234-4234-8234-123456789012', nativeModeId: Object.keys(contract.modes)[0] });

const element = (tagName, attributes = {}, textContent = '') => ({
  tagName: tagName.toUpperCase(),
  textContent,
  getAttribute: (name) => (Object.hasOwn(attributes, name) ? attributes[name] : null),
});

/** A page whose `elements` map each selector to its matches. */
const page = (href, { elements = {} } = {}) => ({ href, queryAll: (selector) => elements[selector] ?? [] });

const read = (descriptor, environment) => readAccountIdentity(validateAccountIdentityDescriptor(descriptor), environment);

test('an account is read from rendered text or a rendered attribute, optionally through one capture group', () => {
  const button = element('button', {}, '\n  Owner   Name\n');
  assert.equal(read({ source: 'text', selector: 'b' }, page('https://a.example/', { elements: { b: [button] } })), 'Owner Name');
  // Rendered text wins over the raw text a page hides with CSS.
  const styled = { ...element('span', {}, 'Owner Name (hidden plan)'), innerText: 'Owner Name' };
  assert.equal(read({ source: 'text', selector: 's' }, page('https://a.example/', { elements: { s: [styled] } })), 'Owner Name');

  const link = element('a', { 'aria-label': 'Google Account: A (Name) (someone@example.com)' });
  assert.equal(read({ selector: 'a[m]', attribute: 'aria-label', pattern: '\\(([^()\\s]+@[^()\\s]+)\\)$' },
    page('https://a.example/', { elements: { 'a[m]': [link] } })), 'someone@example.com');
});

test('page storage, script data, hidden attributes, and malformed patterns are refused before any read', () => {
  for (const source of ['local_storage', 'json_script', 'session_storage', 'cookie', 'indexed_db']) {
    assert.throws(() => validateAccountIdentityDescriptor({ source, selector: 's', key: 'k' }), /rendered text or a rendered attribute/);
  }
  for (const attribute of ['data-account-id', 'value', 'content', 'data-token', 'id']) {
    assert.throws(() => validateAccountIdentityDescriptor({ selector: 'a', attribute }), /one the page renders/, attribute);
  }
  assert.throws(() => validateAccountIdentityDescriptor({ selector: 'a', attribute: 'alt', pattern: 'no-group' }), /exactly one capture/);
  assert.throws(() => validateAccountIdentityDescriptor({ selector: 'a', attribute: 'alt', pattern: '(a)(b)' }), /exactly one capture/);
  assert.throws(() => validateAccountIdentityDescriptor({ selector: 'a', attribute: 'alt', pattern: '(' }), /pattern is invalid/);
  assert.throws(() => validateAccountIdentityDescriptor({ source: 'location_path', prefix: '/c/' }), /observed from the provider page/);
  assert.throws(() => validateAccountIdentityDescriptor({ source: 'text', selector: 's', attribute: 'alt' }), /unsupported field/);
  assert.throws(() => validateAccountIdentityDescriptor({ selector: 'a', attribute: 'alt', signedOut: ' ' }),
    /signed-out marker selector is invalid/);
});

test('an unrendered, missing, disagreeing, or non-text identity fails instead of guessing', () => {
  const text = { source: 'text', selector: 's' };
  assert.throws(() => read(text, page('https://a.example/')), /missing or ambiguous/);
  for (const hidden of [element('script', { type: 'application/json' }, '{"user":"u"}'), element('template', {}, 'u'),
    element('input', { type: 'hidden', alt: 'u' }, 'u')]) {
    assert.throws(() => read(text, page('https://a.example/', { elements: { s: [hidden] } })), /not rendered/);
  }
  assert.throws(() => read({ selector: 's', attribute: 'alt' }, page('https://a.example/', { elements: { s: [element('img')] } })), /not text/);

  // A marker shown more than once is accepted only when every copy names the same account.
  const avatar = (id) => element('img', { src: `https://cdn.example/users/${id}/a.webp` });
  const descriptor = { selector: 'img', attribute: 'src', pattern: '^https://cdn\\.example/users/([a-z0-9-]+)/' };
  assert.equal(read(descriptor, page('https://a.example/', { elements: { img: [avatar('u-1'), avatar('u-1')] } })), 'u-1');
  assert.throws(() => read(descriptor, page('https://a.example/', { elements: { img: [avatar('u-1'), avatar('u-2')] } })), /ambiguous/);
  assert.throws(() => read(descriptor, page('https://a.example/', { elements: { img: [element('img', { src: 'https://other/x' })] } })), /pattern/);
});

// Page shapes with synthetic values.
const GROK_USER = '0a1b2c3d-1111-4222-8333-444455556666';
const OBSERVED_PAGES = {
  'https://chatgpt.com': {
    // The name shows only once the profile menu is open (see the reveal tests), the switcher's first text.
    elements: { '[data-testid="workspace-switcher-trigger"]': [{
      ...element('span', {}, 'Owner NamePlus'),
      childNodes: [{ nodeType: 1, getAttribute: () => null, tagName: 'SPAN', childNodes: [{ nodeType: 3, textContent: 'Owner Name' }] },
        { nodeType: 1, getAttribute: () => null, tagName: 'SPAN', childNodes: [{ nodeType: 3, textContent: 'Plus' }] }],
    }] },
    expected: 'Owner Name',
  },
  'https://claude.ai': {
    elements: { 'button[data-testid="user-menu-button"]': [{
      ...element('button'), querySelectorAll: () => [element('span', { role: 'img', 'aria-label': 'Owner Name' })],
    }] },
    expected: 'Owner Name',
  },
  'https://gemini.google.com': {
    elements: {
      'a[gem-open-account-menu]': [element('a', { 'aria-label': 'Google Account: Owner Name (owner@example.com)' })],
    },
    expected: 'owner@example.com',
  },
  'https://grok.com': {
    elements: {
      'img[src^="https://assets.grok.com/users/"]': [element('img', { src: `https://assets.grok.com/users/${GROK_USER}/profile-picture.webp` })],
    },
    expected: GROK_USER,
  },
  'https://www.kimi.ai': {
    elements: { '[data-testid="sidebar-user-menu-trigger"] .user-name': [element('span', {}, 'Owner Name')] },
    expected: 'Owner Name',
  },
  'https://chat.z.ai': {
    // GLM's photo id can run over 1,000 characters; only its first 64 become the account id.
    elements: { 'img[alt="User profile"]': [element('img', { src: `https://lh3.googleusercontent.com/a-/ALV-${'x'.repeat(1100)}=s96-c` })] },
    expected: `ALV-${'x'.repeat(60)}`,
  },
  'https://chat.deepseek.com': {
    elements: { 'img[src^="https://static.deepseek.com/user-avatar/"]': [element('img', { src: 'https://static.deepseek.com/user-avatar/abCd1e2FghIjKl_MnOpQRs-t' })] },
    expected: 'abCd1e2FghIjKl_MnOpQRs-t',
  },
};

test('every shipped provider reads its signed-in account from the page shape it actually has', () => {
  assert.deepEqual(PROVIDER_CONTRACTS.map(({ contract }) => contract.providerOrigin).sort(), Object.keys(OBSERVED_PAGES).sort());
  for (const entry of PROVIDER_CONTRACTS) {
    const { providerOrigin } = entry.contract;
    const observed = OBSERVED_PAGES[providerOrigin];
    const environment = page(`${providerOrigin}/`, observed);
    const profile = providerProfile(entry);
    assert.deepEqual(readPageAccount(profile, environment),
      { providerOrigin, accountId: observed.expected }, entry.providerId);
    // The same page signed out (no marker) is not observed.
    assert.throws(() => readPageAccount(profile, page(`${providerOrigin}/`)), undefined, entry.providerId);
  }
});

test('kimi reads the name its profile button shows, and none from the "Log in" slot a signed-out page shows', () => {
  // Kimi's sidebar user area holds a .user-name either way: signed in, inside the profile button beside the avatar;
  // signed out, inside a login button whose name is "Log in".
  const kimi = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'moonshot');
  const kimiPage = (userArea) => pageEnvironment(
    `<html><body><aside><div class="user-area">${userArea}</div></aside></body></html>`, kimi.contract.newChatUrl);
  const signedIn = kimiPage('<div class="user-info-container user-area__main"><div class="user-info">' +
    '<button type="button" class="user-profile-trigger" data-testid="sidebar-user-menu-trigger">' +
    '<span class="user-avatar-wrap"><img class="user-avatar" src="https://avatar.kimi.ai/a.png" alt="Owner Name">' +
    '</span><span class="user-name">Owner Name</span></button>' +
    '<button type="button" class="membership-upgrade">Upgrade</button></div></div>');
  const signedOut = kimiPage('<button type="button" class="user-info-container user-area__main" ' +
    'aria-haspopup="menu"><div class="user-info"><span class="not-login-icon" aria-hidden="true"><svg></svg></span>' +
    '<span class="user-name">Log in</span></div></button>');
  const profile = providerProfile(kimi);
  assert.equal(readPageAccount(profile, signedIn).accountId, 'Owner Name');
  assert.throws(() => readPageAccount(profile, signedOut), /missing or ambiguous/);
});

// Each provider's signed-out page, where it draws a marker that names it: the element and attributes it draws there,
// with placeholder text, at the address it is seen at. Grok's and GLM's signed-out pages say "Sign in" only in their
// text, on controls no attribute names, so they have no marker (null).
const SIGNED_OUT_PAGES = {
  // A login button in the chat stage's header and in its login banner (seen 2026-10-14, 2026-10-15).
  'https://chatgpt.com': ['https://chatgpt.com/', '<header><button type="button" data-login-button="" ' +
    'data-mobile-auth-entry-action="login">Log in</button></header>'],
  // claude.ai/new goes to its login page, which offers Google's sign-in (seen 2026-10-14, 2026-10-15).
  'https://claude.ai': ['https://claude.ai/login', '<form><button type="button" data-testid="login-with-google">' +
    'Continue with Google</button><input type="email" data-testid="email"></form>'],
  // The top bar's and the sidebar footer's sign-in buttons (seen 2026-10-14).
  'https://gemini.google.com': ['https://gemini.google.com/app', '<top-bar-actions><div class="signed-out-buttons">' +
    '<gem-button><button>Sign in</button></gem-button></div></top-bar-actions>'],
  // The sidebar's user area is itself a login button that reads "Log in" (seen 2026-10-14).
  'https://www.kimi.ai': ['https://www.kimi.ai/', '<aside><div class="user-area"><button type="button" ' +
    'class="user-info-container user-area__main" aria-haspopup="menu"><div class="user-info">' +
    '<span class="user-name">Log in</span></div></button></div></aside>'],
  // DeepSeek's sign-in page asks for a password (seen 2026-10-14).
  'https://chat.deepseek.com': ['https://chat.deepseek.com/', '<form><input type="text" placeholder="Phone number">' +
    '<input type="password" placeholder="Password"></form>'],
  'https://grok.com': null,
  'https://chat.z.ai': null,
};

test('an identify reads a provider signed out only from the signed-out page it draws, and any page ' +
  'that draws no account, as a bot-check page, unread', async () => {
  assert.deepEqual(PROVIDER_CONTRACTS.map(({ contract }) => contract.providerOrigin).sort(),
    Object.keys(SIGNED_OUT_PAGES).sort());
  const request = (providerOrigin) => ({
    requestId: 'request-identify', operation: 'account', binding: { providerOrigin }, payload: {},
  });
  for (const entry of PROVIDER_CONTRACTS) {
    const { providerOrigin, newChatUrl } = entry.contract;
    const profile = providerProfile(entry);
    const signedOutPage = SIGNED_OUT_PAGES[providerOrigin];
    assert.equal(profile.identity.account.signedOut !== undefined, signedOutPage !== null,
      `${entry.providerId} declares a signed-out marker exactly where its signed-out page draws one`);
    // Each read is given no time to wait, as by its deadline.
    const read = (html, href) => readAccountAnswer(request(providerOrigin), profile,
      pageEnvironment(`<html><body>${html}</body></html>`, href), Date.now());
    if (signedOutPage) {
      const [href, html] = signedOutPage;
      assert.deepEqual((await read(html, href)).value, { accountId: null, reason: 'the page asks to sign in' },
        entry.providerId);
      // The same marker on another origin's page is no answer about this one.
      const elsewhere = await read(html, 'https://login.example/');
      assert.equal(elsewhere.status, 'unknown', entry.providerId);
    }
    const blank = await read('<main><div class="challenge">Verify you are human</div></main>', newChatUrl);
    assert.equal(blank.status, 'unknown', entry.providerId);
    assert.ok(blank.detail.startsWith(NO_ACCOUNT), `${entry.providerId}: ${blank.detail}`);
  }
});

// New-chat composers with synthetic values. DeepSeek's Search and DeepThink are unlabelled
// aria-pressed toggles named by their text; Grok's composer has no tool chips, only its model menu button.
const toggle = (name, pressed) => element('div', { 'aria-pressed': String(pressed) }, name);
const NEW_CHAT_PAGES = {
  'https://chat.deepseek.com': [
    { pressed: ['Search'], expected: { observedNativeModeId: 'search' } },
    { pressed: [], expected: { observedNativeModeId: 'chat' } },
    { pressed: ['DeepThink'], expected: { observedNativeModeId: 'chat' } },
  ].map(({ pressed, expected }) => ({
    elements: {
      '[aria-pressed="true"]': ['DeepThink', 'Search'].filter((name) => pressed.includes(name)).map((name) => toggle(name, true)),
      '[aria-pressed="false"]': ['DeepThink', 'Search'].filter((name) => !pressed.includes(name)).map((name) => toggle(name, false)),
    },
    expected,
  })),
  // Grok's model button is labelled "Model: <model>"; it names a model only among those its menu offered.
  'https://grok.com': [
    { offered: ['Fast', 'Expert'], expected: { observedNativeModeId: 'chat', observedModelId: 'fast' } },
    { offered: [], expected: { observedNativeModeId: 'chat', observedModelId: null } },
  ].map(({ offered, expected }) => ({
    offered, expected,
    elements: { 'button[aria-label^="Model: "]': [element('button', { 'aria-label': 'Model: Fast' })] },
  })),
  'https://www.kimi.ai': [{ elements: {}, expected: { observedNativeModeId: 'chat' } }],
  // ChatGPT's Chat and Work are pressed buttons in one group, which a conversation page does not show, so it shows no
  // mode; Deep research, picked from Chat's "+" menu, is a mention in the composer while Chat stays pressed. Its model
  // button names the model by its first text. Before its menu was read, a model the button names is not yet one it
  // offers.
  'https://chatgpt.com': [
    { pressed: 'Work', model: 'GPT-6 Sol', expected: { observedNativeModeId: 'work', observedModelId: null } },
    { pressed: 'Chat', model: 'GPT-6 Nova', expected: { observedNativeModeId: 'chat', observedModelId: null } },
    { pressed: 'Chat', research: true, model: 'GPT-6 Nova',
      expected: { observedNativeModeId: 'deep_research', observedModelId: null } },
    { pressed: null, model: 'Medium', expected: { observedNativeModeId: null, observedModelId: null } },
  ].map(({ pressed, research, model, expected }) => ({
    elements: {
      // The page matcher here is keyed by selector, so the marker that holds only without the mention is unmatched.
      'body:not(:has(form [app-mention-path="app://connector_openai_deep_research"])) [role="group"][aria-label="Composer mode"] button[aria-pressed="true"]':
        pressed && !research ? [element('button', { 'aria-pressed': 'true' }, pressed)] : [],
      'form div.ProseMirror [app-mention-path="app://connector_openai_deep_research"]':
        research ? [element('span', { contenteditable: 'false' }, 'Deep research')] : [],
      'button[aria-label="Select ChatGPT model"]': [{
        ...element('button', { 'aria-label': 'Select ChatGPT model' }), childNodes: [{ nodeType: 3, textContent: model }],
      }],
    },
    expected,
  })),
  // Claude's composer is Cowork, with Research turned on from its "+" menu; the model button's label ends in the effort.
  'https://claude.ai': [
    { research: false, expected: { observedNativeModeId: 'cowork', observedModelId: null } },
    { research: true, expected: { observedNativeModeId: 'research', observedModelId: null } },
  ].map(({ research, expected }) => ({
    elements: {
      '[data-testid="model-selector-dropdown"]': [element('button', { 'aria-label': 'Model: Opus 5.5 Medium' })],
      'button[aria-label*="Research mode"]': research ? [element('button', { 'aria-label': 'Research mode' })] : [],
    },
    expected,
  })),
};

test('discovery identifies the account and its mode on each new-chat page as its page shows them', () => {
  const entries = PROVIDER_CONTRACTS.filter(({ contract }) => Object.hasOwn(NEW_CHAT_PAGES, contract.providerOrigin));
  assert.deepEqual(entries.map(({ contract }) => contract.providerOrigin).sort(), Object.keys(NEW_CHAT_PAGES).sort());
  for (const entry of entries) {
    const { providerOrigin, newChatUrl } = entry.contract;
    const nativeModeId = Object.keys(entry.contract.modes)[0];
    const account = OBSERVED_PAGES[providerOrigin];
    for (const shape of NEW_CHAT_PAGES[providerOrigin]) {
      const profile = resolveSurfaceProfile(entry.contract,
        { browserProfileId: 'browser-profile:1', nativeModeId, offeredModelNames: shape.offered ?? [] });
      const environment = page(newChatUrl, { elements: { ...account.elements, ...shape.elements } });
      const result = executeContentOperation({
        requestId: 'discover-1', operation: 'identify', payload: {},
        binding: {
          surfaceKey: {
            providerId: entry.providerId, accountBindingId: 'account-binding-1', nativeModeId,
            modelId: 'provider_default', effortId: 'provider_default',
          },
          providerOrigin,
          browserProfileId: profile.browserProfileId,
          accountId: account.expected,
          browserTargetId: 'tab:1',
        },
      }, profile, environment);
      const label = `${entry.providerId} ${JSON.stringify(shape.expected)}`;
      assert.equal(result.status, 'ok', `${label}: ${result.detail}`);
      assert.equal(result.value.accountId, account.expected, label);
      assert.deepEqual({
        observedNativeModeId: result.value.observedNativeModeId,
        observedModelId: result.value.observedModelId,
        observedEffortId: result.value.observedEffortId,
      }, { observedModelId: null, observedEffortId: null, ...shape.expected }, label);
    }
  }
});

/** A provider page whose account button opens a menu that shows the account, as ChatGPT's does. */
function menuPage({ opener = true, showsAccount = true, alreadyOpen = false, reportsExpanded = false, dropsPresses = 0 } = {}) {
  const events = [];
  const elements = {};
  const state = { showsAccount, expanded: 'false', dropsPresses };
  const name = () => [element('span', {}, 'Owner Name')];
  const button = {
    ...element('button', { 'aria-label': 'Open profile menu' }),
    dispatchEvent(event) {
      events.push(event.type === 'keydown' ? `keydown:${event.key}` : event.type);
      // Like a real menu trigger, only a primary-button pointer press opens it, and a page still starting up
      // drops the press without reacting.
      if (event.type === 'pointerdown' && event.button === 0) {
        if (state.dropsPresses > 0) state.dropsPresses -= 1;
        else {
          state.expanded = 'true';
          if (state.showsAccount) elements['#name'] = name();
        }
      }
      if (event.type === 'keydown' && event.key === 'Escape') {
        state.expanded = 'false';
        delete elements['#name'];
      }
      return true;
    },
    ...(reportsExpanded ? { getAttribute: (name) => (name === 'aria-expanded' ? state.expanded : null) } : {}),
  };
  if (opener) elements['#open'] = [button];
  if (alreadyOpen) elements['#name'] = name();
  let now = 0;
  const environment = {
    elements,
    href: 'https://chatgpt.com/',
    queryAll: (selector) => elements[selector] ?? [],
    nowMs: () => now,
    wait: async (ms) => { now += ms; },
  };
  // A press or a key reaches the element drawn at its point, or the one a press focused, as trusted input does.
  environment.trusted = withTrustedInput(environment);
  return { events, state, environment };
}

const openaiDescriptor = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'openai');
const menuProfile = (account = { source: 'text', selector: '#name', reveal: '#open' }) => {
  const profile = providerProfile(openaiDescriptor);
  return { ...profile, identity: { ...profile.identity, account } };
};

test('an account shown only in its menu is read by pressing the page account button once, then closing the menu', async () => {
  const { events, environment } = menuPage();
  assert.deepEqual(await revealPageAccount(menuProfile(), environment),
    { providerOrigin: 'https://chatgpt.com', accountId: 'Owner Name' });
  assert.deepEqual(events, ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'keydown:Escape', 'keyup']);
});

test('a plain account read never presses anything, and a revealed read presses nothing it does not need', async () => {
  const closed = menuPage();
  assert.throws(() => readPageAccount(menuProfile(), closed.environment), /missing or ambiguous/);
  assert.deepEqual(closed.events, []);

  const open = menuPage({ alreadyOpen: true });
  assert.equal((await revealPageAccount(menuProfile(), open.environment)).accountId, 'Owner Name');
  assert.deepEqual(open.events, []);

  // A descriptor that declares no account button is never revealed.
  const undeclared = menuPage();
  await assert.rejects(revealPageAccount(menuProfile({ source: 'text', selector: '#name' }), undeclared.environment),
    /missing or ambiguous/);
  assert.deepEqual(undeclared.events, []);
});

test('an operation reads an account shown only in its menu: afresh before acting on the page, once for a read', async () => {
  const { events, environment, state } = menuPage();
  const profile = menuProfile();
  const identify = { requestId: 'identify-1', operation: 'identify', payload: {}, binding: {
    surfaceKey: {
      providerId: 'openai', accountBindingId: 'account-binding-1', nativeModeId: 'chat',
      modelId: 'provider_default', effortId: 'provider_default',
    },
    providerOrigin: 'https://chatgpt.com',
    browserProfileId: profile.browserProfileId,
    accountId: 'Owner Name',
    browserTargetId: 'tab:1',
  } };
  const create = { ...identify, requestId: 'create-1', operation: 'create_or_attach', payload: { mode: 'create' } };
  const press = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'keydown:Escape', 'keyup'];
  environment.elements['#mode'] = [element('button', { 'aria-pressed': 'true' }, 'Chat')];
  profile.selection = { nativeMode: { source: 'text', selector: '#mode', values: { Chat: 'chat' } } };

  assert.equal(executeContentOperation(identify, profile, environment).status, 'unknown', 'no read without the reveal');
  assert.deepEqual(events, []);

  const identified = await runContentOperation(identify, profile, environment);
  assert.equal(identified.status, 'ok', identified.detail);
  assert.equal(identified.value.accountId, 'Owner Name');
  assert.deepEqual(events, press);
  assert.equal((await runContentOperation(identify, profile, environment)).status, 'ok');
  assert.deepEqual(events, press, 'a read reuses the account this page already revealed');
  const unrevealed = { ...profile, identity: { ...profile.identity, account: { source: 'text', selector: '#name' } } };
  assert.equal(executeContentOperation(identify, unrevealed, environment).status, 'unknown',
    'only a descriptor that declares the reveal may use the revealed account');

  assert.equal((await runContentOperation(create, profile, environment)).status, 'ok');
  assert.deepEqual(events, [...press, ...press], 'an operation that acts on the page reveals the account again');

  // A fresh reveal that fails is never covered by the account an earlier one showed.
  state.showsAccount = false;
  assert.equal((await runContentOperation(create, profile, environment)).status, 'unknown');
  assert.equal((await runContentOperation(identify, profile, environment)).status, 'unknown');

  // The operation that then cannot read the account also says why the account button did not show it, and the page's
  // state then, within what an operation's detail may carry.
  delete environment.elements['#open'];
  Object.assign(environment, { visibilityState: 'visible', readyState: 'complete', wasDiscarded: true });
  assert.equal((await runContentOperation(create, profile, environment)).detail, `${NO_ACCOUNT}: account identity `
    + 'marker is missing or ambiguous (account reveal: account button must resolve to one element (page shows 0 after 8 s, ' +
    'page visible, document complete, discarded before this load))');
  Object.assign(environment, { visibilityState: undefined, readyState: undefined, wasDiscarded: undefined });

  // A page on another origin is never pressed.
  const elsewhere = menuPage();
  elsewhere.environment.href = 'https://evil.example/';
  assert.equal((await runContentOperation(identify, menuProfile(), elsewhere.environment)).status, 'unknown');
  assert.deepEqual(elsewhere.events, []);
});

test('an operation that cannot read a menu-only account says all its reveal saw, however long that is', async () => {
  // A visible tab loaded two minutes before drops three presses, then draws its menu without the account until
  // the operation's time runs out. A hidden tab is refused before this reveal can run.
  const { environment } = menuPage({ reportsExpanded: true, showsAccount: false, dropsPresses: 3 });
  Object.assign(environment, { visibilityState: 'visible', loadedAtMs: -120_000 });
  const profile = menuProfile();
  const create = { requestId: 'create-1', operation: 'create_or_attach', binding: {
    surfaceKey: {
      providerId: 'openai', accountBindingId: 'account-binding-1', nativeModeId: 'chat',
      modelId: 'provider_default', effortId: 'provider_default',
    },
    providerOrigin: 'https://chatgpt.com',
    browserProfileId: profile.browserProfileId,
    accountId: 'Owner Name',
    browserTargetId: 'tab:1',
  }, payload: { mode: 'create' } };
  const reveal = 'account identity marker is missing or ambiguous (menu expanded: false then true, 4 presses over 8 s, ' +
    'out of time, page visible, page age 128 s, menu items: none)';
  const answered = await runContentOperation(create, profile, environment, 8_000);
  assert.deepEqual([answered.status, answered.detail], ['unknown',
    `${NO_ACCOUNT}: account identity marker is missing or ambiguous (account reveal: ${reveal})`]);
});

test('a press the page dropped while starting up is repeated until its menu opens, and an opened menu is never pressed again', async () => {
  const press = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
  const late = menuPage({ reportsExpanded: true, dropsPresses: 2 });
  assert.equal((await revealPageAccount(menuProfile(), late.environment)).accountId, 'Owner Name');
  assert.deepEqual(late.events, [...press, ...press, ...press, 'keydown:Escape', 'keyup']);

  // A menu that opened without the account stays one press, and the failure says it opened.
  const opened = menuPage({ reportsExpanded: true, showsAccount: false });
  opened.environment.visibilityState = 'hidden';
  await assert.rejects(revealPageAccount(menuProfile(), opened.environment),
    { message: 'account identity marker is missing or ambiguous (menu expanded: true, 1 press over 8 s, page hidden, '
      + 'menu items: none)' });
  assert.deepEqual(opened.events, [...press, 'keydown:Escape', 'keyup']);

  // A page that never reacts is pressed about once a second for a bounded time and says the menu never opened.
  const inert = menuPage({ reportsExpanded: true, dropsPresses: Infinity });
  await assert.rejects(revealPageAccount(menuProfile(), inert.environment),
    /missing or ambiguous \(menu expanded: false, 8 presses over 8 s, page unknown\)$/);
  assert.ok(inert.events.filter((type) => type === 'pointerdown').length <= 8);
});

// A content script can be handed its message with its deadline already reached (a reopened tab's load took the
// operation's time). The worker stops waiting for its answer soon after, so a press then is input whose answer nobody
// reads: the reveal presses nothing and answers at once, out of time.
test('an account reveal whose operation is already out of time presses nothing and says so', async () => {
  const { events, environment } = menuPage({ reportsExpanded: true });
  environment.deadlineMs = environment.nowMs();
  await assert.rejects(revealPageAccount(menuProfile(), environment),
    /missing or ambiguous \(menu expanded: false, 0 presses over 0 s, out of time, page unknown\)$/);
  assert.deepEqual(events, []);
});

// A menu the reveal opened is closed even when its time ran out reading it: its Escape is sent at once, waiting for
// nothing, so the page is left as found and the answer is not held past the worker's margin.
test('a menu the reveal opened is closed by Escape though the operation ran out of time reading it', async () => {
  const { events, environment } = menuPage({ reportsExpanded: true, showsAccount: false });
  environment.deadlineMs = environment.nowMs() + 2_000;
  let awaited = 0;
  const key = environment.key;
  environment.key = (name) => { key(name); return new Promise((resolve) => { awaited += 1; setTimeout(resolve, 5_000); }); };
  const started = Date.now();
  await assert.rejects(revealPageAccount(menuProfile(), environment), /menu expanded: true, 1 press over 2 s, out of time/);
  assert.deepEqual(events.slice(-2), ['keydown:Escape', 'keyup']);
  assert.equal(awaited, 1);
  assert.ok(Date.now() - started < 4_000, 'the Escape past the deadline is not waited for');
});

test('a page slow to start reacting is pressed about once a second for eight seconds, and a failure says how long', async () => {
  // Presses are dropped until the page reacts to input; the clock moves only as the reveal waits.
  const clocked = (readyAtMs) => {
    const page = menuPage({ reportsExpanded: true, dropsPresses: Infinity });
    const { nowMs, wait } = page.environment;
    page.environment.wait = async (ms) => { await wait(ms); if (nowMs() >= readyAtMs) page.state.dropsPresses = 0; };
    page.environment.loadedAtMs = nowMs() - 12_000;
    return page;
  };
  const slow = clocked(5_000);
  assert.equal((await revealPageAccount(menuProfile(), slow.environment)).accountId, 'Owner Name');
  assert.equal(slow.events.filter((type) => type === 'pointerdown').length, 6);

  const never = clocked(Infinity);
  never.environment.visibilityState = 'hidden';
  await assert.rejects(revealPageAccount(menuProfile(), never.environment),
    /missing or ambiguous \(menu expanded: false, 8 presses over 8 s, page hidden, page age 20 s\)$/);
});

test('a reveal in a tab whose timers run late stops by its operation deadline and says it ran out of time', async () => {
  const page = menuPage({ reportsExpanded: true, dropsPresses: Infinity });
  let now = 0;
  // A hidden tab's timers fire about a second late; the clock moves only as the reveal waits.
  page.environment.nowMs = () => now;
  page.environment.wait = async (ms) => { now += Math.max(ms, 1_000); };
  page.environment.deadlineMs = 3_000;
  await assert.rejects(revealPageAccount(menuProfile(), page.environment),
    /missing or ambiguous \(menu expanded: false, 3 presses over 3 s, out of time, page unknown\)$/);
  assert.equal(now, 3_000);
});

// A step sent just after the app restarts can find no account button in a background tab that later shows a signed-in
// page: a page still drawing after a load has no button yet, so the reveal waits for it within its own bound.
test('a page that has not drawn its account button yet is waited for, within the reveal\'s bound', async () => {
  const drawnAt = (drawnAtMs) => {
    const page = menuPage();
    const button = page.environment.elements['#open'];
    delete page.environment.elements['#open'];
    const { nowMs, wait } = page.environment;
    page.environment.wait = async (ms) => {
      await wait(ms);
      if (nowMs() >= drawnAtMs) page.environment.elements['#open'] = button;
    };
    return page;
  };
  const late = drawnAt(3_000);
  assert.equal((await revealPageAccount(menuProfile(), late.environment)).accountId, 'Owner Name');
  assert.deepEqual(late.events, ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'keydown:Escape', 'keyup']);

  const never = drawnAt(Infinity);
  await assert.rejects(revealPageAccount(menuProfile(), never.environment),
    { message: 'account button must resolve to one element (page shows 0 after 8 s, page unknown)' });
  assert.deepEqual(never.events, []);
  assert.equal(never.environment.nowMs(), 8_000, 'the wait is the reveal\'s own bound');
});

// A reveal that finds no account button names the page's state then, each part the page reports: hidden or shown,
// still loading or loaded, discarded and loaded again, and how long since it loaded, so a tab still loading is told
// from one that never draws its button.
test('a reveal that finds no account button names the page\'s state as it was then', async () => {
  const page = menuPage({ opener: false });
  Object.assign(page.environment, {
    visibilityState: 'hidden', readyState: 'complete', wasDiscarded: true, loadedAtMs: -120_000,
  });
  await assert.rejects(revealPageAccount(menuProfile(), page.environment), { message: 'account button must resolve ' +
    'to one element (page shows 0 after 8 s, page hidden, document complete, discarded before this load, ' +
    'page age 128 s)' });

  const loading = menuPage({ opener: false });
  Object.assign(loading.environment, { visibilityState: 'visible', readyState: 'loading', wasDiscarded: false });
  await assert.rejects(revealPageAccount(menuProfile(), loading.environment),
    { message: 'account button must resolve to one element (page shows 0 after 8 s, page visible, document loading)' });
});

// A discarded background tab loaded again in place can lay its page out at 0x0, and a provider draws no account rail
// at that width, while the tab reads visible and its document complete. The failure names the size the page is laid
// out at, so a page with no width is told from a page still drawing.
test('a reveal that fails names the size its page is laid out at', async () => {
  const page = menuPage({ opener: false });
  Object.assign(page.environment, {
    visibilityState: 'visible', readyState: 'complete', wasDiscarded: true, loadedAtMs: -120_000, innerWidth: 0,
    innerHeight: 0,
  });
  await assert.rejects(revealPageAccount(menuProfile(), page.environment), { message: 'account button must resolve ' +
    'to one element (page shows 0 after 8 s, page visible, viewport 0x0, document complete, discarded before this ' +
    'load, page age 128 s)' });

  const opened = menuPage({ reportsExpanded: true, showsAccount: false });
  Object.assign(opened.environment, { visibilityState: 'visible', innerWidth: 1280, innerHeight: 800 });
  await assert.rejects(revealPageAccount(menuProfile(), opened.environment), { message: 'account identity marker ' +
    'is missing or ambiguous (menu expanded: true, 1 press over 8 s, page visible, viewport 1280x800, menu items: ' +
    'none)' });
});

test('a control already reading open before its press is never sent Escape when its press draws nothing', async () => {
  // The button reads expanded before the reveal presses it, with no menu behind it (stale); its presses draw nothing.
  const stale = menuPage({ reportsExpanded: true, showsAccount: false });
  stale.state.expanded = 'true';
  await assert.rejects(revealPageAccount(menuProfile(), stale.environment),
    /missing or ambiguous \(menu expanded: true \(stale before the first press\), \d+ presses over 8 s/);
  assert.ok(stale.events.includes('pointerdown'), 'the stale control is pressed');
  assert.deepEqual(stale.environment.trusted.keys(), [], 'no Escape goes to a menu no press is known to have opened');
});

test('a missing account button or a menu that never shows the account fails closed after one press', async () => {
  const noButton = menuPage({ opener: false });
  await assert.rejects(revealPageAccount(menuProfile(), noButton.environment), /account button/);
  assert.deepEqual(noButton.events, []);

  const noAccount = menuPage({ showsAccount: false });
  noAccount.environment.visibilityState = 'hidden';
  // The failure says whether the press opened the menu and whether the tab was shown, so a hidden tab that never
  // renders its menu can be told from a menu that renders without the account.
  await assert.rejects(revealPageAccount(menuProfile(), noAccount.environment),
    { message: 'account identity marker is missing or ambiguous (menu expanded: unreported, 1 press over 8 s, page hidden)' });
  // The press drew no menu, so nothing is closed (Escape goes only to a menu the press opened).
  assert.deepEqual(noAccount.events, ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);

  const foreign = menuPage();
  foreign.environment.href = 'https://evil.example/';
  await assert.rejects(revealPageAccount(menuProfile(), foreign.environment), /origin/);
  assert.deepEqual(foreign.events, [], 'a page on another origin is never pressed');

  assert.throws(() => validateAccountIdentityDescriptor({ source: 'text', selector: '#name', reveal: '' }), /reveal selector/);
});

// claude.ai's account button held an avatar labelled with the name (the 2026-10-20 captures); on 2026-12-03 it holds
// the name as text after an initial hidden from assistive technology, then the plan, and nothing labelled.
test('claude.ai\'s account is read from the labelled avatar in its account button or, with none, from its text', () => {
  const account = providerProfile(PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'anthropic')).identity.account;
  for (const button of [
    '<span data-cds="Avatar" role="img" aria-label="Owner Name">ON</span>',
    '<b aria-hidden="true">O</b><span dir="auto">Owner Name</span><small><bdi>Max</bdi></small><span aria-hidden="true">v</span>',
  ]) {
    const environment = pageEnvironment('<html><body><footer><button type="button" data-testid="user-menu-button">' +
      `${button}</button></footer></body></html>`);
    assert.equal(readAccountIdentity(account, environment), 'Owner Name', button);
  }
});
