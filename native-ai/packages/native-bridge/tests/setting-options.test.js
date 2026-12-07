import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runContentOperation } from '../extension/content-operations.js';
import { PROVIDER_CONTRACTS } from '../extension/provider-contracts.js';
import { resolveSurfaceProfile } from '../extension/surface-contract.js';
import { pageEnvironment } from './page-environment.js';

const google = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'google').contract;
// The account's model menu offered 4 Neon in Deep Research, as an identify read it; the mode names no model itself.
const deepResearch = resolveSurfaceProfile(google, {
  browserProfileId: 'work-profile', nativeModeId: 'deep_research', offeredModelNames: ['4 Neon'],
});
const ACCOUNT = 'owner@example.invalid';
const MORE_TOOLS = '<div role="menu"><button aria-label="More tools" aria-haspopup="menu"></button></div>';

/**
 * A gemini.google.com new chat in Neon, as its contract reads it. "Upload & tools" opens its menu only on a primary
 * press, holding "More tools", whose press opens the tools listing Deep research; each menu is drawn at the first wait
 * after its press, not inside it. A click on Deep research closes the menus, and where `chip` the composer draws its
 * "Deselect Deep research" chip at the first wait after the click, as Angular draws it after the click returns.
 * `tools` is the menu "Upload & tools" draws.
 */
function geminiNewChat({ chip, tools: drawn = MORE_TOOLS }) {
  const environment = Object.assign(pageEnvironment('<html><body>' +
    `<a gem-open-account-menu aria-label="Google Account: Owner Name (${ACCOUNT})"></a>` +
    '<button aria-label="Open mode picker, currently Neon"></button><div data-drawer></div>' +
    '<button aria-label="Upload &amp; tools" aria-haspopup="menu" aria-expanded="false"></button>' +
    '<div data-menus></div></body></html>', google.newChatUrl), { nowMs: () => 1_000 });
  const document = environment.documentElement.ownerDocument;
  const menus = document.querySelector('[data-menus]');
  const tools = document.querySelector('[aria-haspopup="menu"]');
  const page = { pressed: [], deepResearch: 0 };
  const due = [];
  const later = (draw) => due.push(draw);
  environment.createPointerEvent = (type) => new document.defaultView.Event(type, { bubbles: true });
  environment.wait = async () => {
    for (const draw of due.splice(0)) draw();
  };
  const opens = (button, draw) => button.addEventListener('pointerdown', () => {
    page.pressed.push(button.getAttribute('aria-label'));
    later(draw);
  });
  opens(tools, () => {
    tools.setAttribute('aria-expanded', 'true');
    menus.innerHTML = drawn;
    const more = menus.querySelector('[aria-label="More tools"]');
    if (more) opens(more, () => {
      menus.insertAdjacentHTML('beforeend',
        '<div role="menu"><div role="menuitemcheckbox" aria-checked="false">Deep research</div></div>');
      menus.querySelector('[role="menuitemcheckbox"]').addEventListener('click', () => {
        page.deepResearch += 1;
        later(() => {
          menus.innerHTML = '';
          tools.setAttribute('aria-expanded', 'false');
          if (!chip) return;
          document.querySelector('[data-drawer]').innerHTML = '<button aria-label="Deselect Deep research"></button>';
        });
      });
    });
  });
  return { environment, page };
}

const create = {
  requestId: 'request-deep-research', operation: 'create_or_attach',
  binding: {
    surfaceKey: {
      providerId: 'google', accountBindingId: 'account-binding-1', nativeModeId: 'deep_research', modelId: '4-neon',
      effortId: 'provider_default',
    },
    providerOrigin: google.providerOrigin, browserProfileId: 'work-profile', accountId: ACCOUNT,
    browserTargetId: 'tab:8',
  },
  payload: { mode: 'create' },
};

test('the shipped Gemini contract turns Deep research on in Neon when its Deselect chip is drawn after the click ' +
  'returns', async () => {
    const { environment, page } = geminiNewChat({ chip: true });
    const result = await runContentOperation(create, deepResearch, environment);
    assert.equal(result.status, 'ok', result.detail);
    assert.equal(result.value.observedNativeModeId, 'deep_research');
    assert.equal(result.value.observedModelId, '4-neon');
    assert.deepEqual(page.pressed, ['Upload & tools', 'More tools'], 'each menu is pressed open once');
    assert.equal(page.deepResearch, 1, 'Deep research is clicked once');
  });

test('a Deep research chip the page never draws still fails the create, Deep research clicked once', async () => {
  const { environment, page } = geminiNewChat({ chip: false });
  const result = await runContentOperation(create, deepResearch, environment);
  assert.equal(result.status, 'unknown');
  assert.equal(result.detail, 'browser operation could not be verified: native mode selection could not be verified');
  assert.equal(result.identity.observedNativeModeId, 'chat');
  assert.equal(page.deepResearch, 1, 'a checkbox is never clicked again, which would clear it');
});

test('a menu step that fails with its menu open names every entry that menu listed', async () => {
  // Gemini's tools menu drawn without "More tools": the failure says what the menu offered in its place.
  const entries = ['<button role="menuitem" aria-label="Upload files"></button>',
    '<div role="menuitemcheckbox" aria-checked="false"><span>Canvas</span><span>Write and code together</span></div>',
    '<div role="menuitemradio" aria-checked="false">Deep research</div>',
    ...Array.from({ length: 9 }, (_, index) => `<div role="menuitemcheckbox">Tool ${index + 4}</div>`)];
  const { environment, page } = geminiNewChat({ chip: false, tools: `<div role="menu">${entries.join('')}</div>` });
  const result = await runContentOperation(create, deepResearch, environment);
  assert.equal(result.status, 'unknown');
  assert.equal(result.detail, 'browser operation could not be verified: native mode selection could not be verified ' +
    '(menu step: nativeMode prepare control must resolve to one element (page shows 0; candidates: "Open mode ' +
    'picker, currently Neon", "Upload & tools", "Upload files") (menu expanded: false then true, 1 press over 0 s, ' +
    'its menu drawn, page visible, page age 1 s, menu items: "Upload files", "Canvas", "Deep research", "Tool 4", ' +
    '"Tool 5", "Tool 6", "Tool 7", "Tool 8", "Tool 9", "Tool 10", "Tool 11", "Tool 12"))');
  assert.deepEqual(page.pressed, ['Upload & tools'], 'the open menu is pressed once');
});

test('a menu whose entries carry menu roles names only them, not what the page offers to press beside it', async () => {
  const { environment } = geminiNewChat({ chip: false,
    tools: '<div role="menu"><button role="menuitem" aria-label="Upload files"></button></div>' });
  const result = await runContentOperation(create, deepResearch, environment);
  assert.match(result.detail,
    /\(menu expanded: false then true, 1 press over 0 s, its menu drawn, page visible, page age 1 s, menu items: "Upload files"\)\)$/);
});
