import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { PROVIDER_CONTRACTS } from '../extension/provider-contracts.js';

// ChatGPT's Deep research card draws its report in a frame of another origin: the card's iframe (a host page on
// https://mcp-app-<hash>.web-sandbox.oaiusercontent.com) holds one about:blank frame of its own, iframe#root, which draws
// the report (seen 2026-10-28). Chrome runs the frame script in the host page but not in iframe#root: asked from the
// chat page, the host answers and iframe#root does not, even asked directly. The host reads iframe#root, which shares
// its origin.
const source = readFileSync(new URL('../extension/report-frame.js', import.meta.url), 'utf8');
// Declared before the frame script in the same world, it names the rule a report export's point crosses a frame by.
const framePoint = readFileSync(new URL('../extension/frame-point.js', import.meta.url), 'utf8');
// Declared before the frame script too, it names the rule a reply is read as the Markdown its page drew by.
const replyMarkdown = readFileSync(new URL('../extension/reply-markdown.js', import.meta.url), 'utf8');
const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));

const PAGE = 'https://chatgpt.com';
const SANDBOX = 'https://mcp-app-2d0290d5.web-sandbox.oaiusercontent.com';
// The report frame's markup, cut down: its first line, the card with its Export and Expand buttons, and the report.
const REPORT = '<html><body><div id="root"><main><div><div><div>Research completed in 9m · ' +
  '<span role="img" aria-label="14"><span aria-hidden="true">0123456789</span></span> citations · searches</div>' +
  '<div><div title="26 Oct • 14 sources"><div title="Report title">Report title</div>' +
  '<button aria-label="Export" type="button" aria-haspopup="menu"></button>' +
  '<button aria-label="Expand" type="button"></button></div>' +
  '<div><div role="button" tabindex="0"><h1>Report title</h1><p>The report.</p></div></div></div></div></div></main>' +
  '</div></body></html>';
const HOST = '<html><body><iframe id="root" src="about:blank"></iframe></body></html>';
const ASKED = { type: 'native-ai.report-request', status: 'main', text: 'main div[role="button"]' };

/** One frame of the card running the frame script: its document, origin, and the messages it posts and forwards. */
function frame(html, { origin = SANDBOX, top, parent, children = [], script = true } = {}) {
  const { document, Event } = parseHTML(html);
  // linkedom has no mouse events; a press reads only their type and button.
  class MouseEvent extends Event {
    constructor(type, init = {}) { super(type, init); this.button = init.button; }
  }
  const listeners = [];
  const posted = [];
  const timers = [];
  const window = {
    document, origin, frames: children, listeners, Event, MouseEvent, PointerEvent: MouseEvent, timers,
    setTimeout: (run) => { timers.push(run); },
    addEventListener: (type, listener) => { if (type === 'message') listeners.push(listener); },
    postMessage: (data, targetOrigin) => { posted.push({ data, targetOrigin }); },
    posted,
  };
  window.top = top ?? window;
  window.parent = parent ?? window.top;
  if (script) {
    const world = vm.createContext(window);
    vm.runInContext(framePoint, world);
    vm.runInContext(replyMarkdown, world);
    vm.runInContext(source, world);
  }
  return {
    window,
    receive: (event) => { for (const listener of listeners) listener(event); },
    // Runs the timers the script set, as the frame's event loop would, until it sets no more.
    tick: () => { while (timers.length > 0) timers.shift()(); },
  };
}

test('the frame script runs in the report card\'s host page, a frame of the chat page', () => {
  const entry = manifest.content_scripts.find(({ js }) => js.includes('report-frame.js'));
  assert.deepEqual(entry.matches, ['https://*.web-sandbox.oaiusercontent.com/*']);
  assert.equal(entry.all_frames, true);
  for (const script of [framePoint, replyMarkdown, source]) {
    assert.doesNotMatch(script, /^\s*(import|export)\s/m, 'a declared content script is a classic script');
  }
});

test('asked by the chat page, the host page answers with the first line and the report its own frame draws',
  () => {
    const answers = [];
    const top = { postMessage: (data, targetOrigin) => { answers.push({ data, targetOrigin }); } };
    const report = frame(REPORT, { top, script: false });
    const host = frame(HOST, { top, children: [report.window] });

    host.receive({ origin: PAGE, source: top, data: ASKED });
    assert.deepEqual(report.window.posted, [], 'nothing is asked of a frame Chrome runs no script in');
    assert.equal(answers.length, 1);
    assert.equal(answers[0].targetOrigin, PAGE, 'the answer goes to the chat page alone');
    assert.equal(answers[0].data.type, 'native-ai.report');
    assert.match(answers[0].data.status, /^Research completed in 9m/);
    assert.match(answers[0].data.text, /The report\./);
  });

test('the host page answers the chat page alone: not another origin, another chatgpt.com window, or its own frame',
  () => {
    const answers = [];
    const top = { postMessage: (data) => { answers.push(data); } };
    const host = frame(HOST, { top, children: [frame(REPORT, { top, script: false }).window] });
    host.receive({ origin: 'https://example.com', source: top, data: ASKED });
    host.receive({ origin: SANDBOX, source: host.window.frames[0], data: ASKED });
    host.receive({ origin: PAGE, source: { postMessage() {} }, data: ASKED });
    host.receive({ origin: PAGE, source: top, data: { ...ASKED, status: '<invalid' } });
    assert.deepEqual(answers, []);
  });

test('a report-export message posted to the host page presses no report control; native export input owns the action',
  () => {
    const top = { postMessage() {} };
    const report = frame(REPORT, { top, script: false });
    const host = frame(HOST, { top, children: [report.window] });
    const { document } = report.window;
    const pressed = [];
    const menu = document.querySelector('button[aria-label="Export"]');
    // The menu opens on a press and draws its items a moment later: buttons in a role="menu" element, no menuitem
    // roles (seen 2026-10-28).
    menu.addEventListener('pointerdown', (event) => {
      pressed.push(`menu ${event.type}`);
      const list = document.createElement('div');
      list.setAttribute('role', 'menu');
      for (const name of ['Copy contents', 'Export to Markdown', 'Export to Word', 'Export to PDF']) {
        const item = document.createElement('button');
        item.textContent = name;
        item.addEventListener('click', () => { pressed.push(name); });
        list.append(item);
      }
      document.body.append(list);
    });
    const { contract } = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'openai');
    const EXPORT = { type: 'native-ai.report-export', ...contract.modes.deep_research.report.export };

    host.receive({ origin: PAGE, source: top, data: EXPORT });
    host.tick();
    assert.deepEqual(pressed, [], 'a posted export message presses nothing');
    assert.deepEqual(report.window.posted, []);

    host.receive({ origin: 'https://example.com', source: top, data: EXPORT });
    host.tick();
    assert.equal(pressed.length, 0, 'no one else may press it');
  });

test('report export geometry resolves one enabled visible control and refuses incomplete target authority', async (t) => {
  for (const scenario of ['current', 'missing', 'ambiguous', 'disabled', 'covered'])
    await t.test(scenario, () => {
      const answers = [];
      const top = { postMessage: data => { answers.push(data); } };
      const host = frame(REPORT, { top });
      const document = host.window.document;
      const menu = document.querySelector('button[aria-label="Export"]');
      let scrolls = 0;
      for (const element of document.querySelectorAll('button')) {
        element.getBoundingClientRect = () => ({ left: 10, top: 10, width: 20, height: 20 });
        element.checkVisibility = () => true;
        element.scrollIntoView = () => { scrolls++; };
      }
      document.elementFromPoint = () => scenario === 'covered' ? document.body : menu;
      if (scenario === 'missing') menu.remove();
      if (scenario === 'ambiguous') {
        const clone = menu.cloneNode(true);
        clone.getBoundingClientRect = menu.getBoundingClientRect;
        clone.checkVisibility = menu.checkVisibility;
        document.body.append(clone);
      }
      if (scenario === 'disabled') menu.disabled = true;
      const descriptor = PROVIDER_CONTRACTS.find(p => p.providerId === 'openai').contract.modes.deep_research.report.export;
      host.receive({ origin: PAGE, source: top, data: { type: 'native-ai.report-export-target', requestId: 'current-probe',
        phase: 'menu', ...descriptor } });
      assert.equal(answers.length, 1);
      assert.equal(answers[0].requestId, 'current-probe');
      if (scenario === 'current') {
        assert.equal(answers[0].x, 20);
        assert.equal(answers[0].y, 20);
        assert.equal(scrolls, 1);
      } else if (scenario === 'missing') {
        // A control not drawn yet is no refusal: the answer says so by its field, which the worker reads (a PDF item
        // the menu draws a moment after its press is read again), never by the wording of an error.
        assert.equal(answers[0].missing, true);
        assert.equal(answers[0].error, undefined);
        assert.equal(answers[0].x, undefined);
        assert.equal(scrolls, 0, 'no attention to a control not drawn');
      } else {
        assert.match(answers[0].error, new RegExp(scenario));
        if (scenario !== 'covered') assert.equal(scrolls, 0, 'no attention before an ambiguous or disabled refusal');
      }
    });
});
