import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { EXTENSION_DIRECTORY, NOT_RUN, launchChrome, scratch } from './harness/chrome.js';
import { serveFixtures } from './harness/fixtures.js';
import { PROVIDER_CONTRACTS } from '../../extension/provider-contracts.js';
import { resolveSurfaceProfile } from '../../extension/surface-contract.js';

const profile = resolveSurfaceProfile(PROVIDER_CONTRACTS.find(p => p.providerId === 'openai').contract,
  { browserProfileId: 'owner', nativeModeId: 'deep_research' });

const captured = readFileSync(new URL('../fixtures/chatgpt-conversation-plus-menu.html', import.meta.url), 'utf8');

test('real Chrome resolves the retired native menu control and leaves an open replacement alone',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const space = await scratch(t);
    const fixtures = await serveFixtures(t);
    const browser = await launchChrome(space, fixtures.port);
    const extensionId = await browser.loadExtension(EXTENSION_DIRECTORY);
    await browser.openPage('https://chatgpt.com/');
    // The page's presses are trusted input, which the worker sends only to a tab the extension owns.
    await browser.ownPage(extensionId, 'https://chatgpt.com/');
    const result = await browser.inContentScript('https://chatgpt.com/', `(async () => {
      const { selectSettings } = await import(chrome.runtime.getURL('page-open.js'));
      for (let poll = 0; globalThis.nativeAiPageEnvironment === undefined && poll < 100; poll += 1) {
        await new Promise((resolve) => { setTimeout(resolve, 50); });
      }
      const profile = ${JSON.stringify(profile)};
      const results = [];
      for (const expanded of ['false', 'true']) {
        document.body.innerHTML = ${JSON.stringify(captured)};
        const original = document.querySelector('form button');
        original.addEventListener('pointerdown', () => original.setAttribute('aria-expanded', 'true'));
        let polls = 0, presses = 0;
        const showMenu = () => {
          document.body.insertAdjacentHTML('beforeend', document.querySelector('template').innerHTML);
          document.querySelector('[data-plugin-impression-id="connector_openai_deep_research"]')
            .addEventListener('click', () => {
              document.querySelector('.ProseMirror').innerHTML = '<span contenteditable="false" ' +
                'app-mention-path="app://connector_openai_deep_research">Deep research</span>';
            });
        };
        // The content script's own environment (layout, hit test, trusted input), with only its clock and its waits
        // the test's: each wait moves the clock by its length and draws what the page draws next.
        let now = 1000;
        const environment = Object.assign(Object.create(globalThis.nativeAiPageEnvironment), {
          nowMs: () => now,
          wait: async (ms) => {
            now += ms;
            await new Promise((resolve) => { setTimeout(resolve, 0); });
            polls += 1;
            if (polls === 1) {
              const replacement = original.cloneNode(true);
              replacement.setAttribute('aria-expanded', expanded);
              replacement.addEventListener('pointerdown', () => {
                presses += 1;
                replacement.setAttribute('aria-expanded', 'true');
                showMenu();
              });
              original.replaceWith(replacement);
            } else if (polls === 2 && expanded === 'true') showMenu();
          },
        });
        const failure = await selectSettings(profile, environment, { nativeMode: 'deep_research' }, true);
        results.push({ failure: failure ?? null, presses, retired: !original.isConnected });
      }
      return results;
    })()`);
    assert.deepEqual(result, [
      { failure: null, presses: 1, retired: true }, { failure: null, presses: 0, retired: true },
    ]);
  });
