import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../extension/content-script.js', import.meta.url), 'utf8');
// Declared before the content script in the same world, it names the rule a report export's point crosses a frame by.
const framePoint = readFileSync(new URL('../extension/frame-point.js', import.meta.url), 'utf8');
const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
const pageReading = new URL('../extension/page-reading.js', import.meta.url).href;
// A page whose document never changes: a wait installs its observer and disconnects it, and nothing wakes it early.
class QuietObserver { observe() {} disconnect() {} }

// Stands in for every module the content script imports: content-operations.js, account-identify.js and
// page-reading.js (whose own waits a report export's test reads, from the module itself).
const contentOperations = `data:text/javascript,${encodeURIComponent(`
  export const CONTENT_MESSAGE_TYPE = 'native-ai.content';
  export const PAGE_WAIT_MESSAGE = 'native-ai.page-wait';
  export const ACCOUNT_OPERATION = 'account';
  export async function runContentOperation(request, _profile, environment, deadlineMs) {
    globalThis.reads.push('operation');
    globalThis.environments = [...(globalThis.environments ?? []), environment];
    return { requestId: request.requestId, deadlineMs: deadlineMs ?? null, href: environment.href };
  }
  export async function readAccountAnswer(request, _profile, environment, deadlineMs) {
    globalThis.reads.push('account');
    globalThis.environments = [...(globalThis.environments ?? []), environment];
    return { requestId: request.requestId, operation: request.operation, deadlineMs: deadlineMs ?? null };
  }
`)}`;

test('the worker re-injects the declared classic content script, which installs once per page', async () => {
  // scripting.executeScript({files}) runs a classic script, so the declared content script must not be a module.
  // The worker re-injects the first entry, the provider pages' (the second runs in report frames, report-frame.js).
  assert.deepEqual(manifest.content_scripts.map(({ js }) => js),
    [['frame-point.js', 'content-script.js'], ['frame-point.js', 'reply-markdown.js', 'report-frame.js']]);
  assert.equal(manifest.content_scripts[0].world, undefined, 'the content script runs in the extension\'s isolated world');
  assert.doesNotMatch(source, /^\s*(import|export)\s/m);
  assert.doesNotMatch(framePoint, /^\s*(import|export)\s/m);
  assert.equal(manifest.permissions.includes('scripting'), true);

  const listeners = [];
  const chrome = {
    runtime: {
      id: 'extension-id',
      getURL: () => contentOperations,
      onMessage: { addListener: (listener) => { listeners.push(listener); } },
      sendMessage: async () => ({}),
    },
  };
  const page = vm.createContext({ chrome, location: { href: 'https://claude.ai/chat/c-1' } });
  // The stand-in module runs in the main context, so it records its reads there.
  globalThis.reads = [];
  const script = new vm.Script(source, { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER });
  const settled = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };

  // The manifest injects the script at load; a later re-injection into the same page must be a no-op.
  script.runInContext(page);
  await settled();
  script.runInContext(page);
  await settled();

  assert.equal(listeners.length, 1, 'one content listener per page');
});

test('an identify read from this extension reads the page\'s account by its deadline; any other sender is ignored',
  async () => {
  const listeners = [];
  const chrome = {
    runtime: {
      id: 'extension-id',
      getURL: () => contentOperations,
      onMessage: { addListener: (listener) => { listeners.push(listener); } },
      sendMessage: async () => ({}),
    },
  };
  globalThis.reads = [];
  globalThis.environments = [];
  const page = vm.createContext({ chrome, location: { href: 'https://chatgpt.com/' }, sessionStorage: {} });
  new vm.Script(source, { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInContext(page);
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));

  const identify = (sender = { id: 'extension-id' }) => new Promise((resolve) => {
    const message = { type: 'native-ai.content', request: { requestId: 'r-0', operation: 'account' }, profile: {},
      deadlineMs: 28_000 };
    const async = listeners[0](message, sender, resolve);
    if (!async) resolve(undefined);
  });
  assert.deepEqual(await identify(), { requestId: 'r-0', operation: 'account', deadlineMs: 28_000 });
  assert.equal(await identify({ id: 'other-extension' }), undefined);
  assert.deepEqual(globalThis.reads, ['account']);
  globalThis.reads = ['read', 'read', 'reveal'];

  // An operation may reveal a menu-only account first (see runContentOperation), so it answers asynchronously.
  const operated = await new Promise((resolve) => {
    const async = listeners[0]({ type: 'native-ai.content', request: { requestId: 'r-1' }, profile: {} },
      { id: 'extension-id' }, resolve);
    assert.equal(async, true);
  });
  assert.deepEqual(operated, { requestId: 'r-1', deadlineMs: null, href: 'https://chatgpt.com/' });
  assert.deepEqual(globalThis.reads, ['read', 'read', 'reveal', 'operation']);

  // An operation's waits end by the deadline its worker set, while the page is still read live.
  page.location.href = 'https://chatgpt.com/c/c-1';
  const bounded = await new Promise((resolve) => {
    listeners[0]({ type: 'native-ai.content', request: { requestId: 'r-2' }, profile: {}, deadlineMs: 28_000 },
      { id: 'extension-id' }, resolve);
  });
  assert.deepEqual(bounded, { requestId: 'r-2', deadlineMs: 28_000, href: 'https://chatgpt.com/c/c-1' });
  // Every message reads the page's one environment, which keeps what the page remembers between messages.
  assert.equal(globalThis.environments.length, 3);
  assert.ok(globalThis.environments.every((environment) => environment === globalThis.environments[0]));
  // A script run in the extension's own world reads the page through that same environment, never a copy of it.
  assert.equal(page.nativeAiPageEnvironment, globalThis.environments[0]);
});

test('the page load time is the document\'s time origin, which a sleep of the machine does not move', async () => {
  const listeners = [];
  const chrome = {
    runtime: {
      id: 'extension-id',
      getURL: () => contentOperations,
      onMessage: { addListener: (listener) => { listeners.push(listener); } },
      sendMessage: async () => ({}),
    },
  };
  globalThis.reads = [];
  globalThis.environments = [];
  const performance = { timeOrigin: 1_700_000_000_000.5, now: () => 2_000 };
  const page = vm.createContext({ chrome, location: { href: 'https://claude.ai/chat/c-1' }, performance });
  new vm.Script(source, { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInContext(page);
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  const message = { type: 'native-ai.content', request: { requestId: 'r-1' }, profile: {} };
  await new Promise((resolve) => { listeners[0](message, { id: 'extension-id' }, resolve); });
  const [environment] = globalThis.environments;
  assert.equal(environment.loadedAtMs, 1_700_000_000_000.5);
  // A sleep stops performance.now() for its length; the document's time origin stays where it was.
  performance.now = () => 3_000;
  assert.equal(environment.loadedAtMs, 1_700_000_000_000.5);
});

test('the page\'s viewport is its window\'s, read when asked: a tab loaded again in the background can lay out at 0x0',
  async () => {
  const listeners = [];
  const chrome = {
    runtime: {
      id: 'extension-id',
      getURL: () => contentOperations,
      onMessage: { addListener: (listener) => { listeners.push(listener); } },
      sendMessage: async () => ({}),
    },
  };
  globalThis.reads = [];
  globalThis.environments = [];
  const page = vm.createContext({ chrome, location: { href: 'https://chatgpt.com/' }, innerWidth: 0, innerHeight: 0 });
  new vm.Script(source, { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInContext(page);
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  const message = { type: 'native-ai.content', request: { requestId: 'r-1' }, profile: {} };
  await new Promise((resolve) => { listeners[0](message, { id: 'extension-id' }, resolve); });
  const [environment] = globalThis.environments;
  assert.deepEqual([environment.innerWidth, environment.innerHeight], [0, 0]);
  Object.assign(page, { innerWidth: 1280, innerHeight: 800 });
  assert.deepEqual([environment.innerWidth, environment.innerHeight], [1280, 800]);
});

test('a page\'s waits are timed by the worker, whose timers a long-hidden tab does not throttle', async () => {
  const listeners = [];
  const sent = [];
  let workerAnswers = true;
  const chrome = {
    runtime: {
      id: 'extension-id',
      getURL: () => contentOperations,
      onMessage: { addListener: (listener) => { listeners.push(listener); } },
      sendMessage: async (message) => {
        sent.push(message);
        if (message.type === 'native-ai.page-wait' && !workerAnswers) throw new Error('Could not establish connection');
        return {};
      },
    },
  };
  const pageTimers = [];
  globalThis.reads = [];
  globalThis.environments = [];
  const page = vm.createContext({
    chrome, location: { href: 'https://gemini.google.com/app' }, sessionStorage: {}, MutationObserver: QuietObserver,
    document: {}, setTimeout: (callback, ms) => { pageTimers.push(ms); callback(); },
  });
  new vm.Script(source, { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInContext(page);
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => {
    listeners[0]({ type: 'native-ai.content', request: { requestId: 'r-1' }, profile: {} }, { id: 'extension-id' }, resolve);
  });
  const [environment] = globalThis.environments;

  await environment.wait(250);
  assert.deepEqual(sent.filter(({ type }) => type === 'native-ai.page-wait').map(({ ms }) => ms), [250]);
  assert.deepEqual(pageTimers, [], 'no page timer, which Chrome may hold for up to a minute in a hidden tab');

  // A worker that cannot be reached leaves the page's own timer, so a wait still ends.
  workerAnswers = false;
  await environment.wait(40);
  assert.deepEqual(pageTimers, [40]);
});

test('a page\'s wait ends once its document changes, never sooner than 50 ms, and leaves no observer behind',
  async () => {
  const listeners = [];
  // Each wait the worker times stays pending until the test answers it.
  const asked = [];
  const chrome = {
    runtime: {
      id: 'extension-id',
      getURL: () => contentOperations,
      onMessage: { addListener: (listener) => { listeners.push(listener); } },
      sendMessage: (message) => new Promise((resolve) => { asked.push({ ms: message.ms, answer: () => resolve({}) }); }),
    },
  };
  const observers = [];
  class Observer {
    constructor(callback) { Object.assign(this, { callback, connected: false }); observers.push(this); }
    observe(target, options) { Object.assign(this, { target, options, connected: true }); }
    disconnect() { this.connected = false; }
  }
  const document = {};
  // The page's clock stands still, so a change while a wait runs comes before its 50 ms.
  const page = vm.createContext({ chrome, location: { href: 'https://chatgpt.com/' }, MutationObserver: Observer,
    document, Date: { now: () => 5_000 } });
  globalThis.reads = [];
  globalThis.environments = [];
  new vm.Script(source, { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInContext(page);
  const settled = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
  await settled();
  await new Promise((resolve) => {
    listeners[0]({ type: 'native-ai.content', request: { requestId: 'r-1' }, profile: {} }, { id: 'extension-id' }, resolve);
  });
  const [environment] = globalThis.environments;

  // The document changes: the wait ends once the rest of its 50 ms has passed, before its 250 ms.
  let ended = false;
  const changed = environment.wait(250).then(() => { ended = true; });
  assert.equal(observers.length, 1);
  assert.equal(observers[0].target, document);
  assert.deepEqual({ ...observers[0].options },
    { subtree: true, childList: true, attributes: true, characterData: true });
  observers[0].callback([]);
  await settled();
  assert.deepEqual(asked.map(({ ms }) => ms), [250, 50]);
  assert.equal(ended, false, 'never sooner than 50 ms');
  assert.equal(observers[0].connected, false);
  asked[1].answer();
  await changed;
  asked[0].answer();
  await settled();

  // A document that does not change waits the whole time, and its observer is disconnected then.
  const quiet = environment.wait(250);
  assert.equal(observers[1].connected, true);
  asked[2].answer();
  await quiet;
  assert.equal(observers[1].connected, false);

  // A wait no longer than 50 ms observes nothing.
  const short = environment.wait(40);
  assert.equal(observers.length, 2);
  assert.equal(asked[3].ms, 40);
  asked[3].answer();
  await short;
});

test('an editor is written a task after its contents are selected, the task timed by the worker: typed, typed line by ' +
  'line into a Lexical editor with a line break asked between them, or cleared by typing nothing; only the text ' +
  'after a mention it holds is replaced, the mention and any text before it kept; its whole contents, a mention ' +
  'included, are deleted', async () => {
  const listeners = [];
  const steps = [];
  // The editor's text before its first mention, as a range up to that mention reads it.
  let draft = '';
  const chrome = {
    runtime: {
      id: 'extension-id',
      getURL: () => contentOperations,
      onMessage: { addListener: (listener) => { listeners.push(listener); } },
      sendMessage: async (message) => {
        if (message.type === 'native-ai.page-wait') steps.push(['wait', message.ms]);
        return {};
      },
    },
  };
  const document = {
    createRange: () => ({
      selectNodeContents: () => steps.push(['select']),
      setStartAfter: (node) => steps.push(['after', node.name]),
      setEndBefore: (node) => steps.push(['before', node.name]),
      toString: () => draft,
    }),
    getSelection: () => ({ removeAllRanges: () => {}, addRange: () => steps.push(['selected']) }),
    execCommand: (command, _ui, value) => {
      steps.push([command, value]);
      return true;
    },
  };
  class InputEvent {
    constructor(type, init) { Object.assign(this, { type }, init); }
  }
  // A Lexical editor takes a line break it is asked for by cancelling the beforeinput. ChatGPT's editor holds a picked
  // Deep research as a non-editable mention.
  const editor = (lexical, mentions = []) => ({
    focus: () => steps.push(['focus']),
    querySelectorAll: (selector) =>
      (selector === '[contenteditable="false"]:not([contenteditable="false"] *)' ? mentions : []),
    getAttribute: (name) => (name === 'data-lexical-editor' && lexical ? 'true' : null),
    dispatchEvent: (event) => {
      steps.push([event.type, event.inputType, event.cancelable]);
      return false;
    },
  });
  const pageTimers = [];
  globalThis.reads = [];
  globalThis.environments = [];
  const page = vm.createContext({
    chrome, document, InputEvent, location: { href: 'https://www.kimi.ai/' },
    setTimeout: (callback, ms) => { pageTimers.push(ms); callback(); },
  });
  new vm.Script(source, { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInContext(page);
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => {
    listeners[0]({ type: 'native-ai.content', request: { requestId: 'r-1' }, profile: {} }, { id: 'extension-id' }, resolve);
  });
  const [environment] = globalThis.environments;
  const written = async (lexical, text, mentions, before = '') => {
    steps.length = 0;
    draft = before;
    return { took: await environment.insertText(editor(lexical, mentions), text), steps: [...steps] };
  };
  const selected = [['focus'], ['select'], ['selected'], ['wait', 0]];

  assert.deepEqual(await written(false, 'Route\nthis task.'),
    { took: true, steps: [...selected, ['insertText', 'Route\nthis task.']] });
  assert.deepEqual(await written(true, 'Route\nthis task.'),
    { took: true, steps: [...selected, ['insertText', 'Route'], ['wait', 0], ['beforeinput', 'insertLineBreak', true],
      ['wait', 0], ['insertText', 'this task.'], ['wait', 0]] });
  assert.deepEqual(await written(true, ''), { took: true, steps: [...selected, ['insertText', '']] });
  assert.deepEqual(await written(false, ''), { took: true, steps: [...selected, ['insertText', '']] });
  const mentions = [{ name: 'plugin' }, { name: 'Deep research' }];
  const afterMentions = [['focus'], ['select'], ['after', 'Deep research'], ['selected'], ['wait', 0]];
  // Text before the first mention (a draft chatgpt.com restored, the mention picked at its end) is never deleted in
  // front of the mention: the write, and a turn taken back, replace only the text after the last mention.
  assert.deepEqual(await written(false, 'Ask.', mentions, 'A restored draft.'),
    { took: true, steps: [...afterMentions, ['insertText', 'Ask.']] },
    'the text after the last mention is replaced, never the mention or the draft before it');
  assert.deepEqual(await written(false, '', mentions, 'A restored draft.'),
    { took: true, steps: [...afterMentions, ['insertText', '']] });
  // A new chat's composer is emptied whole, its mentions with it, by one deletion a task after all of it is selected.
  steps.length = 0;
  assert.deepEqual({ took: await environment.deleteContents(editor(false, mentions)), steps },
    { took: true, steps: [...selected, ['delete', undefined]] });
  assert.deepEqual(pageTimers, [], 'no page timer, which Chrome may hold for up to a minute in a hidden tab');
});

test('a report frame\'s answer is kept for its card when it comes from the card\'s own origin, and only then',
  async () => {
    const chrome = {
      runtime: {
        id: 'extension-id', getURL: () => contentOperations, onMessage: { addListener() {} },
        sendMessage: async () => ({}),
      },
    };
    const listeners = [];
    globalThis.environments = [];
    const page = vm.createContext({
      chrome, location: { href: 'https://chatgpt.com/c/c-1' }, URL,
      addEventListener: (type, listener) => { if (type === 'message') listeners.push(listener); },
    });
    page.top = page;
    new vm.Script(source, { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInContext(page);
    for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    const environment = page.nativeAiPageEnvironment;

    // The card's iframe is a host page of the sandbox origin, which answers for the about:blank frame inside it that
    // draws the report (see report-frame.test.js).
    const sandbox = 'https://mcp-app-2d0290d5.web-sandbox.oaiusercontent.com';
    const asked = [];
    const host = { postMessage: (data, targetOrigin) => { asked.push({ data, targetOrigin }); } };
    host.parent = page;
    const drawer = { parent: host };
    const card = { src: `${sandbox}/?app=deep-research`, contentWindow: host };
    const report = { frame: 'iframe[title="Deep research"]', status: 'main', done: 'Research completed in',
      text: 'main div[role="button"]' };

    assert.equal(environment.frameReport(card, report), undefined, 'nothing is known before the frame answers');
    // The question is made in the page's context, so it is compared by its fields.
    assert.deepEqual(JSON.parse(JSON.stringify(asked)), [{
      data: { type: 'native-ai.report-request', status: 'main', text: 'main div[role="button"]' },
      targetOrigin: sandbox,
    }], 'the question goes to the card\'s frame, by its origin, with the contract\'s selectors');
    const answer = (origin, source, status) => {
      for (const listener of listeners) {
        listener({ origin, source, data: { type: 'native-ai.report', status, text: 'The report.' } });
      }
    };
    answer('https://example.com', host, 'forged');
    answer(sandbox, { parent: page }, 'another frame');
    answer(sandbox, drawer, 'a frame inside the card');
    assert.equal(environment.frameReport(card, report), undefined,
      'another origin, another frame, or a frame inside the card is not the card');
    answer(sandbox, host, 'Research completed in 9m');
    assert.deepEqual({ ...environment.frameReport(card, report) },
      { status: 'Research completed in 9m', text: 'The report.' });
    assert.equal(listeners.length, 1, 'one listener however often the page is asked');
  });

test('a report export target is one fresh answer from its owning frame and origin, never a remembered point', async (t) => {
  for (const forged of ['origin', 'window', 'request']) await t.test(forged, async () => {
    const listeners = new Set();
    let request, waits = 0;
    const origin = 'https://local.web-sandbox.oaiusercontent.com';
    const host = { postMessage: data => {
      request = data;
      for (const listener of listeners) listener({ origin: forged === 'origin' ? 'https://example.com' : origin,
        source: forged === 'window' ? {} : host,
        data: { type: 'native-ai.report-export-target', requestId: forged === 'request' ? 'old-probe' : data.requestId,
          x: 999, y: 999 } });
    } };
    const frame = { src: `${origin}/report`, contentWindow: host, isConnected: true, offsetWidth: 100,
      offsetHeight: 100, clientLeft: 0, clientTop: 0, parentElement: null,
      getRootNode: () => ({}), checkVisibility: () => true,
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 100 }) };
    const chrome = { runtime: { id: 'extension-id',
      getURL: (name) => name === 'page-reading.js' ? pageReading : contentOperations,
      onMessage: { addListener() {} }, sendMessage: async () => {
        waits++;
        for (const listener of listeners) listener({ origin, source: host,
          data: { type: 'native-ai.report-export-target', requestId: request.requestId, x: 20, y: 30 } });
      } } };
    class Matrix { constructor() { Object.assign(this, { is2D: true, a: 1, b: 0, c: 0, d: 1 }); } }
    const page = vm.createContext({ chrome, URL, crypto: { randomUUID: () => 'fresh-probe' },
      location: { href: 'https://chatgpt.com/c/local' }, DOMMatrixReadOnly: Matrix, requestAnimationFrame: setImmediate,
      getComputedStyle: () => ({ transform: 'none' }),
      document: { elementFromPoint: (x, y) => x === 30 && y === 50 ? frame : null },
      MutationObserver: QuietObserver,
      addEventListener: (type, listener) => { if (type === 'message') listeners.add(listener); },
      removeEventListener: (type, listener) => { if (type === 'message') listeners.delete(listener); } });
    frame.ownerDocument = { defaultView: page };
    vm.runInContext(framePoint, page);
    new vm.Script(source, { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInContext(page);
    for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
    const target = await page.nativeAiPageEnvironment.frameExportTarget(frame,
      { menu: 'button', item: '[role="menu"] > button', name: 'Export to PDF' }, 'menu', Date.now() + 1000);
    assert.deepEqual({ ...target }, { x: 30, y: 50 });
    assert.equal(waits, 1, 'forged answer was ignored until the real current frame answered');
    assert.equal(listeners.size, 0, 'one-shot listener is removed');
    await assert.rejects(page.nativeAiPageEnvironment.frameExportTarget(frame,
      { menu: 'button', item: 'button', name: 'Export to PDF' }, 'menu', Date.now() + 1000,
      { x: 90, y: 90 }), /target moved/);
    assert.equal(listeners.size, 0);
    frame.isConnected = false;
    await assert.rejects(page.nativeAiPageEnvironment.frameExportTarget(frame,
      { menu: 'button', item: 'button', name: 'Export to PDF' }, 'menu', Date.now() + 1000), /frame changed/);
    assert.equal(listeners.size, 0, 'failure removes its listener too');
  });
});

test('a report frame something else is drawn over at the mapped point gives no point to press', async () => {
  const listeners = new Set();
  const origin = 'https://local.web-sandbox.oaiusercontent.com';
  let request;
  const host = { postMessage: (data) => { request = data; } };
  const frame = { src: `${origin}/report`, contentWindow: host, isConnected: true, offsetWidth: 100,
    offsetHeight: 100, clientLeft: 0, clientTop: 0, parentElement: null, getRootNode: () => ({}),
    checkVisibility: () => true, getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 100 }) };
  const overlay = {};
  const chrome = { runtime: { id: 'extension-id',
    getURL: (name) => name === 'page-reading.js' ? pageReading : contentOperations,
    onMessage: { addListener() {} }, sendMessage: async () => {
      for (const listener of listeners) listener({ origin, source: host,
        data: { type: 'native-ai.report-export-target', requestId: request.requestId, x: 20, y: 30 } });
    } } };
  class Matrix { constructor() { Object.assign(this, { is2D: true, a: 1, b: 0, c: 0, d: 1 }); } }
  const page = vm.createContext({ chrome, URL, crypto: { randomUUID: () => 'fresh-probe' },
    location: { href: 'https://chatgpt.com/c/local' }, DOMMatrixReadOnly: Matrix, requestAnimationFrame: setImmediate,
    getComputedStyle: () => ({ transform: 'none' }),
    // A dialog of the chat page lies over the frame where the control's point maps to.
    document: { elementFromPoint: (x, y) => x === 30 && y === 50 ? overlay : frame },
    MutationObserver: QuietObserver,
    addEventListener: (type, listener) => { if (type === 'message') listeners.add(listener); },
    removeEventListener: (type, listener) => { if (type === 'message') listeners.delete(listener); } });
  frame.ownerDocument = { defaultView: page };
  vm.runInContext(framePoint, page);
  new vm.Script(source, { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInContext(page);
  for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
  const press = { menu: 'button', item: '[role="menu"] > button', name: 'Export to PDF' };
  await assert.rejects(page.nativeAiPageEnvironment.frameExportTarget(frame, press, 'menu', Date.now() + 1000),
    /covered or outside its viewport/);
  assert.equal(listeners.size, 0);
});

test('a control the report frame has not drawn is answered as no target, for the worker to read again or refuse',
  async () => {
    const listeners = new Set();
    const origin = 'https://local.web-sandbox.oaiusercontent.com';
    let request;
    const host = { postMessage: (data) => { request = data; } };
    const frame = { src: `${origin}/report`, contentWindow: host, isConnected: true, offsetWidth: 100,
      offsetHeight: 100, clientLeft: 0, clientTop: 0, parentElement: null, getRootNode: () => ({}),
      checkVisibility: () => true, getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 100 }) };
    const chrome = { runtime: { id: 'extension-id',
      getURL: (name) => name === 'page-reading.js' ? pageReading : contentOperations,
      onMessage: { addListener() {} }, sendMessage: async () => {
        for (const listener of listeners) listener({ origin, source: host,
          data: { type: 'native-ai.report-export-target', requestId: request.requestId, missing: true } });
      } } };
    class Matrix { constructor() { Object.assign(this, { is2D: true, a: 1, b: 0, c: 0, d: 1 }); } }
    const page = vm.createContext({ chrome, URL, crypto: { randomUUID: () => 'fresh-probe' },
      location: { href: 'https://chatgpt.com/c/local' }, DOMMatrixReadOnly: Matrix, requestAnimationFrame: setImmediate,
      getComputedStyle: () => ({ transform: 'none' }), document: { elementFromPoint: () => frame },
      MutationObserver: QuietObserver,
      addEventListener: (type, listener) => { if (type === 'message') listeners.add(listener); },
      removeEventListener: (type, listener) => { if (type === 'message') listeners.delete(listener); } });
    frame.ownerDocument = { defaultView: page };
    vm.runInContext(framePoint, page);
    new vm.Script(source, { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInContext(page);
    for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
    const press = { menu: 'button', item: '[role="menu"] > button', name: 'Export to PDF' };
    assert.equal(await page.nativeAiPageEnvironment.frameExportTarget(frame, press, 'item', Date.now() + 1000), null);
    assert.equal(await page.nativeAiPageEnvironment.frameExportTarget(frame, press, 'item', Date.now() + 1000,
      { x: 30, y: 50 }), null, 'a verification read that finds it gone answers the same');
    assert.equal(listeners.size, 0);
  });

test('a report frame that does not answer is waited for only within the operation\'s deadline, 50 reads at most',
  async () => {
    const listeners = new Set();
    const origin = 'https://local.web-sandbox.oaiusercontent.com';
    const frame = { src: `${origin}/report`, contentWindow: { postMessage() {} }, isConnected: true };
    // Each page wait is a message to the worker, which times it (see wait), and the page's clock moves by it; the
    // frame answers none of the reads.
    const waits = [];
    let clock = 1_000_000;
    const chrome = { runtime: { id: 'extension-id',
      getURL: (name) => name === 'page-reading.js' ? pageReading : contentOperations,
      onMessage: { addListener() {} },
      sendMessage: async (message) => {
        if (message.type !== 'native-ai.page-wait') return;
        waits.push(message.ms);
        clock += message.ms;
      } } };
    const page = vm.createContext({ chrome, URL, crypto: { randomUUID: () => 'fresh-probe' },
      location: { href: 'https://chatgpt.com/c/local' }, MutationObserver: QuietObserver, document: {},
      addEventListener: (type, listener) => { if (type === 'message') listeners.add(listener); },
      removeEventListener: (type, listener) => { if (type === 'message') listeners.delete(listener); } });
    new vm.Script(source, { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInContext(page);
    for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
    const press = { menu: 'button', item: '[role="menu"] > button', name: 'Export to PDF' };
    page.nativeAiPageEnvironment.nowMs = () => clock;

    // A read that arrives past the deadline ends at once, with no wait.
    await assert.rejects(page.nativeAiPageEnvironment.frameExportTarget(frame, press, 'menu', clock - 1),
      /^Error: report export target frame did not answer$/);
    assert.deepEqual(waits, [], 'no page wait past the operation\'s deadline');
    assert.equal(listeners.size, 0);

    // Within the deadline the frame is read 50 times, 100 ms apart, and then it has not answered.
    await assert.rejects(page.nativeAiPageEnvironment.frameExportTarget(frame, press, 'menu', clock + 60_000),
      /^Error: report export target frame did not answer$/);
    assert.deepEqual(waits, Array(49).fill(100));
    assert.equal(listeners.size, 0);
  });
