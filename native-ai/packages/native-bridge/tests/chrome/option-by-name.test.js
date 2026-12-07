import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { EXTENSION_DIRECTORY, NOT_RUN, launchChrome, scratch } from './harness/chrome.js';
import { serveFixtures } from './harness/fixtures.js';
import { PROVIDER_CONTRACTS } from '../../extension/provider-contracts.js';
import { resolveSurfaceProfile } from '../../extension/surface-contract.js';
import { ADDED, plusMenuVariant } from '../fixtures/chatgpt-plus-menu-variants.js';

const profile = resolveSurfaceProfile(PROVIDER_CONTRACTS.find(p => p.providerId === 'openai').contract,
  { browserProfileId: 'owner', nativeModeId: 'deep_research' });
const captured = readFileSync(new URL('../fixtures/chatgpt-conversation-plus-menu.html', import.meta.url), 'utf8');
const VARIANTS = ['unmarked', 'lower', 'more', 'absent', 'absentMore'];
const menus = Object.fromEntries(VARIANTS.map((variant) => [variant, plusMenuVariant(captured, variant)]));

test('real Chrome chooses ChatGPT\'s Deep research by its name from a changed "+" menu, behind "More" too, and ' +
  'fails unsent where no menu offers it, naming every entry', { skip: NOT_RUN, timeout: 180_000 }, async (t) => {
  const space = await scratch(t);
  const fixtures = await serveFixtures(t);
  const browser = await launchChrome(space, fixtures.port);
  const extensionId = await browser.loadExtension(EXTENSION_DIRECTORY);
  await browser.openPage('https://chatgpt.com/');
  // The page's presses and the pointer are trusted input, which the worker sends only to a tab the extension owns.
  await browser.ownPage(extensionId, 'https://chatgpt.com/');
  const results = await browser.inContentScript('https://chatgpt.com/', `(async () => {
    const { selectSettings } = await import(chrome.runtime.getURL('page-open.js'));
    for (let poll = 0; globalThis.nativeAiPageEnvironment === undefined && poll < 100; poll += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
    const profile = ${JSON.stringify(profile)};
    const menus = ${JSON.stringify(menus)};
    const results = {};
    // Each menu is drawn as chatgpt.com draws its "+" menu, in a fixed layer of its own over the page, in view.
    const layer = (left, html) => {
      const drawn = document.createElement('div');
      Object.assign(drawn.style, { position: 'fixed', top: '0', left, width: '360px', fontSize: '10px',
        lineHeight: '12px', background: 'white', zIndex: '10' });
      drawn.innerHTML = html;
      // The page's own stylesheet sizes each row's icons; unsized, an icon draws 300 by 150.
      for (const icon of drawn.querySelectorAll('svg, img')) Object.assign(icon.style, { width: '10px', height: '10px' });
      document.body.append(drawn);
    };
    for (const [variant, { menu, submenu }] of Object.entries(menus)) {
      document.body.innerHTML = '<div>' + ${JSON.stringify(captured)} + '</div>';
      const page = { picked: 0, submenus: 0 };
      const due = [];
      const plus = document.querySelector('form button[aria-label="Add files and more"]');
      plus.addEventListener('pointerdown', () => {
        plus.setAttribute('aria-expanded', 'true');
        due.push(() => layer('0', menu));
      });
      const onOver = (event) => {
        if (!event.target.closest?.('[data-more]') || page.submenus > 0) return;
        page.submenus += 1;
        due.push(() => layer('380px', submenu));
      };
      const onClick = (event) => {
        const row = event.target.closest?.('button');
        if (!row || row.closest('form') || !row.textContent.startsWith('Deep research')) return;
        page.picked += 1;
        document.querySelector('.ProseMirror').innerHTML = '<span contenteditable="false" ' +
          'app-mention-path="app://connector_openai_deep_research">Deep research</span>';
      };
      document.addEventListener('pointerover', onOver);
      document.addEventListener('click', onClick);
      // The content script's own environment (layout, hit test, trusted input), with only its clock and its waits
      // the test's: each wait moves the clock by its length and draws what the page draws next.
      let now = 1000;
      const environment = Object.assign(Object.create(globalThis.nativeAiPageEnvironment), {
        nowMs: () => now,
        wait: async (ms) => {
          now += ms;
          await new Promise((resolve) => { setTimeout(resolve, 0); });
          for (const draw of due.splice(0)) draw();
        },
      });
      const failure = await selectSettings(profile, environment, { nativeMode: 'deep_research' }, true);
      document.removeEventListener('pointerover', onOver);
      document.removeEventListener('click', onClick);
      results[variant] = { failure: failure ?? null, ...page,
        mention: Boolean(document.querySelector('form .ProseMirror [app-mention-path]')) };
    }
    return results;
  })()`);
  for (const variant of ['unmarked', 'lower']) {
    assert.deepEqual(results[variant], { failure: null, picked: 1, submenus: 0, mention: true }, variant);
  }
  assert.deepEqual(results.more, { failure: null, picked: 1, submenus: 1, mention: true }, 'more');
  const names = (list) => list.map((name) => `"${name}"`).join(', ');
  assert.equal(results.absent.picked, 0);
  assert.match(results.absent.failure, new RegExp(`pressable outside its button's layer: "Add photos & files", "Add ` +
    `from library", "Create image", "Add browser tabs", "Web search", ${names(ADDED)}\\)$`));
  assert.equal(results.absentMore.picked, 0);
  assert.equal(results.absentMore.submenus, 1);
  assert.match(results.absentMore.failure, new RegExp(`menu items: ${names(ADDED.slice(0, 3))}`));
});
