import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PROVIDER_CONTRACTS } from '../../extension/provider-contracts.js';
import { resolveSurfaceProfile } from '../../extension/surface-contract.js';
import { EXTENSION_DIRECTORY, NOT_RUN, launchChrome, scratch } from './harness/chrome.js';
import { serveFixtures } from './harness/fixtures.js';

const profile = resolveSurfaceProfile(PROVIDER_CONTRACTS.find(p => p.providerId === 'openai').contract,
  { browserProfileId: 'owner', nativeModeId: 'deep_research' });
const captured = name => readFileSync(new URL(`../fixtures/${name}.html`, import.meta.url), 'utf8');
const pairs = [
  { name: 'collapsed activity', before: captured('chatgpt-research-collapsed'), after: captured('chatgpt-research-expanded') },
  { name: 'expanded held activity', before: captured('chatgpt-research-held-expanded'), after: captured('chatgpt-research-held-collapsed') },
  { name: 'loading viewport', before: captured('chatgpt-research-viewport-before'), after: captured('chatgpt-research-viewport-after') },
];

// Each pair is a ChatGPT research page before and after. Native CSS and runtime are absent: named layout scaffolding
// supplies geometry only, and the after-state is installed directly, never by a click handler.
for (const pair of pairs)
test(`real Chrome attends actual own app surface in ${pair.name}; after-frame is an independent state`,
  { skip: NOT_RUN, timeout: 120_000 }, async t => {
    const space = await scratch(t), fixtures = await serveFixtures(t);
    const browser = await launchChrome(space, fixtures.port);
    await browser.loadExtension(EXTENSION_DIRECTORY);
    await browser.openPage('https://chatgpt.com/');
    const result = await browser.inContentScript('https://chatgpt.com/', `(async () => {
      const { readTurn } = await import(chrome.runtime.getURL('turn-observe.js'));
      const pair = ${JSON.stringify(pair)}, profile = ${JSON.stringify(profile)};
      const SURFACE = '[data-mcp-app-inline-surface="standalone"]';
      const ACTIVITY = '[data-chatgpt-agent-turn-start] + div button[aria-expanded]';
      document.body.innerHTML = new DOMParser().parseFromString(pair.before, 'text/html').body.innerHTML;
      const turn = { textStart: document.querySelector('[data-user-message-bubble]').textContent,
        startedAtMs: 1000, sentHere: true };
      const app = document.querySelector(SURFACE);
      // Sanitizer drops native height and native CSS is unavailable: this is explicit isolated layout scaffolding.
      const spacer = document.createElement('div'); spacer.style.height = '2400px'; app.before(spacer);
      app.style.cssText = 'display:block;height:364px;width:500px';
      for (let e = app.parentElement; e && e !== document.body; e = e.parentElement)
        e.style.cssText = 'display:block;position:static;overflow:visible';
      document.documentElement.style.scrollBehavior = 'auto';
      document.body.style.cssText = 'margin:0;overflow:visible'; window.scrollTo(0, 0);
      const foreign = document.createElement('div'); foreign.setAttribute('data-turn-key', 'foreign-later');
      foreign.innerHTML = '<div data-user-message-bubble>Later request</div><div data-mcp-app-inline-surface="standalone" style="height:100px">Foreign app</div>';
      document.body.append(foreign);
      let clicks = 0, scrolls = [], frameReads = 0;
      for (const e of document.querySelectorAll(ACTIVITY)) e.addEventListener('click', () => clicks += 1);
      for (const e of document.querySelectorAll(SURFACE)) {
        const nativeScroll = e.scrollIntoView.bind(e);
        e.scrollIntoView = options => { scrolls.push(e === app ? 'own' : 'foreign'); nativeScroll(options); };
      }
      const before = app.getBoundingClientRect().top;
      let frame = { status: 'Researching', text: 'Partial body' };
      const environment = { documentElement: document.documentElement, queryAll: s => [...document.querySelectorAll(s)],
        nowMs: () => 2000, frameReport: () => { frameReads += 1; return frame; } };
      const collect = readTurn(profile, environment, turn, false).state, collectScrolls = scrolls.length;
      const observed = readTurn(profile, environment, turn, true).state;
      const rect = app.getBoundingClientRect();
      const attention = { before, after: rect.top, bottom: rect.bottom, viewport: innerHeight,
        scrolls: [...scrolls], framePresent: !!document.querySelector('iframe[title="Deep research"]'), frameReads, clicks };
      // No scroll/click handler installs this after-state. It is a separate captured reader-boundary check.
      document.body.innerHTML = new DOMParser().parseFromString(pair.after, 'text/html').body.innerHTML;
      for (const e of document.querySelectorAll(ACTIVITY)) e.addEventListener('click', () => clicks += 1);
      for (const e of document.querySelectorAll(SURFACE)) e.scrollIntoView = () => scrolls.push('after');
      for (const e of document.querySelectorAll('iframe[title="Deep research"]'))
        e.style.cssText = 'display:block;width:500px;height:300px';
      const partial = readTurn(profile, environment, turn, true).state;
      frame = undefined; const unread = readTurn(profile, environment, turn, true).state;
      frame = { status: 'Research completed in 2m', text: '' };
      const blank = readTurn(profile, environment, turn, true).state;
      frame = { status: 'Research completed in 2m', text: 'The report body.' };
      const done = readTurn(profile, environment, turn, true);
      return { collect, collectScrolls, observed, attention, partial, unread, blank,
        done: done.state, text: done.response.text, scrolls, clicks };
    })()`);
    assert.equal(result.collect, 'running');
    assert.equal(result.collectScrolls, 0);
    assert.equal(result.observed, 'running');
    assert.deepEqual([result.partial, result.unread, result.blank, result.done],
      ['running', 'running', 'running', 'completed'], 'separate after-state preserves native frame reader boundary');
    assert.equal(result.text, 'The report body.');
    assert.ok(result.attention.before > result.attention.viewport, JSON.stringify(result.attention));
    assert.ok(result.attention.after < result.attention.viewport && result.attention.bottom > 0,
      `own native surface should intersect viewport: ${JSON.stringify(result.attention)}`);
    assert.deepEqual(result.attention.scrolls, ['own']);
    assert.equal(result.attention.framePresent, false);
    assert.equal(result.attention.frameReads, 0);
    assert.equal(result.attention.clicks, 0);
    assert.deepEqual(result.scrolls, ['own'], 'existing frame remains sole read surface even when incomplete');
    assert.equal(result.clicks, 0);
  });
