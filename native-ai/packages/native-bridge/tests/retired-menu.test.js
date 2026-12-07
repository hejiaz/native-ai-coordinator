import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { selectSettings } from '../extension/page-open.js';
import { PROVIDER_CONTRACTS } from '../extension/provider-contracts.js';
import { resolveSurfaceProfile } from '../extension/surface-contract.js';
import { pageEnvironment } from './page-environment.js';

const captured = readFileSync(new URL('./fixtures/chatgpt-conversation-plus-menu.html', import.meta.url), 'utf8');
const contract = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'openai').contract;
const profile = resolveSurfaceProfile(contract, { browserProfileId: 'owner', nativeModeId: 'deep_research' });
const selector = 'form button[aria-label="Add files and more"]';

// chatgpt.com can draw its "Add files and more" button again once pressed: the pressed button leaves the page still
// reading aria-expanded true, with no menu item drawn, and its replacement may read open or closed. These variants pair
// that retirement with the page's native menu markup; they test current-DOM ownership, not the provider's React event.
function replacementPage(expanded, copies = 1) {
  const environment = pageEnvironment(`<html><body><div>${captured}</div></body></html>`, 'https://chatgpt.com/');
  const document = environment.documentElement.ownerDocument;
  let retired;
  let replacementPresses = 0;
  let replaced = false;
  let polls = 0;
  // The page's clock moves with each wait, so a press the page dropped is made again a second later.
  let now = 1_000;
  const showMenu = () => {
    document.body.insertAdjacentHTML('beforeend', document.querySelector('template').innerHTML);
    document.querySelector('[data-plugin-impression-id="connector_openai_deep_research"]')
      .addEventListener('click', () => {
        document.querySelector('.ProseMirror').innerHTML = '<span contenteditable="false" ' +
          'app-mention-path="app://connector_openai_deep_research">Deep research</span>';
      });
  };
  const original = document.querySelector(selector);
  original.addEventListener('pointerdown', () => {
    original.setAttribute('aria-expanded', 'true');
  });
  Object.assign(environment, {
    nowMs: () => now,
    wait: async (ms) => {
      now += ms;
      polls += 1;
      if (replaced) {
        if (expanded === 'true' && polls === 2) showMenu();
        return;
      }
      replaced = true;
      retired = original;
      original.remove();
      for (let at = 0; at < copies; at += 1) {
        const replacement = original.cloneNode(true);
        replacement.setAttribute('aria-expanded', expanded);
        replacement.addEventListener('pointerdown', () => {
          replacementPresses += 1;
          replacement.setAttribute('aria-expanded', 'true');
          showMenu();
        });
        document.querySelector('form').prepend(replacement);
      }

    },
  });
  return { environment, retired: () => retired, presses: () => replacementPresses };
}

test('a retired open menu control cannot suppress the current closed control', async () => {
  const page = replacementPage('false');
  assert.equal(await selectSettings(profile, page.environment, { nativeMode: 'deep_research' }, true), undefined);
  assert.equal(page.retired().isConnected, false);
  assert.equal(page.retired().getAttribute('aria-expanded'), 'true');
  assert.equal(page.presses(), 1);
});

test('an already open replacement is read without toggling it closed', async () => {
  const page = replacementPage('true');
  assert.equal(await selectSettings(profile, page.environment, { nativeMode: 'deep_research' }, true), undefined);
  assert.equal(page.presses(), 0);
});

test('missing or ambiguous replacement controls cannot be pressed', async () => {
  for (const copies of [0, 2]) {
    const page = replacementPage('false', copies);
    assert.ok((await selectSettings(profile, page.environment, { nativeMode: 'deep_research' }, true))
      .includes(`nativeMode prepare control must resolve to one element (page shows ${copies})`));
    assert.equal(page.presses(), 0);
  }
});
