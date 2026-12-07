import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { validateOperationPayload } from '../extension/protocol-contract.js';
import { contractAt, PROVIDER_CONTRACTS } from '../extension/provider-contracts.js';

test('extension rejects malformed operation payloads before browser dispatch', () => {
  assert.throws(() => validateOperationPayload('send_turn', { text: 'missing attempt correlation' }), /attemptId/);
});

test('extension is Manifest V3 with a module worker and no network control channel', () => {
  const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.background, { service_worker: 'background.js', type: 'module' });
  // scripting only re-injects the declared content script into provider pages, whose hosts are already granted.
  // background keeps the profile loaded after its last window closes; without it Chrome unloads the profile with this
  // worker and its native host, and nothing reconnects the bridge until the account-holder opens a window again.
  // downloads finds the PDF a Deep research report's card exports, which the app moves beside the reply.
  // system.display reads the primary display's work area, over which the window of this extension's tabs opens.
  // debugger sends one command, focus emulation, to the provider tabs this extension drives (see the test below).
  assert.deepEqual(manifest.permissions, ['alarms', 'background', 'debugger', 'downloads', 'nativeMessaging',
    'scripting', 'storage', 'system.display', 'tabs']);
  // No popup: the app asks for each read it needs. The one extension page is the static page of its window.
  assert.equal(manifest.action, undefined);
  assert.match(manifest.content_security_policy.extension_pages, /connect-src 'none'/);
  // Both content scripts map a report export's point across a frame by the one rule frame-point.js names.
  assert.deepEqual(manifest.content_scripts, [{
    matches: manifest.host_permissions,
    js: ['frame-point.js', 'content-script.js'],
    run_at: 'document_idle',
    all_frames: false,
  }, {
    // ChatGPT's Deep research report, read by its card's host page, a frame of the chat page (see report-frame.test.js).
    matches: ['https://*.web-sandbox.oaiusercontent.com/*'],
    js: ['frame-point.js', 'reply-markdown.js', 'report-frame.js'],
    run_at: 'document_idle',
    all_frames: true,
  }]);
  assert.deepEqual(manifest.web_accessible_resources, [{
    resources: contentModuleGraph(), matches: manifest.host_permissions,
  }]);
});

test('the extension reaches exactly the provider origins its contracts name, each by its own contract', () => {
  const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  const origins = PROVIDER_CONTRACTS.map(({ contract }) => contract.providerOrigin);
  assert.deepEqual(manifest.host_permissions, origins.map((origin) => `${origin}/*`));
  for (const { contract } of PROVIDER_CONTRACTS) assert.equal(contractAt(contract.providerOrigin), contract);
  for (const other of ['https://example.com', 'http://claude.ai', 'https://claude.ai/new', undefined]) {
    assert.equal(contractAt(other), undefined, String(other));
  }
});

// The content script imports its modules from the provider page's context, where Chrome loads every module in their
// import graph only if it is web accessible; a missing one fails the whole import.
function contentModuleGraph() {
  const script = readFileSync(new URL('../extension/content-script.js', import.meta.url), 'utf8');
  const entries = [...script.matchAll(/moduleUrl\('([^']+)'\)/g)].map(([, name]) => name);
  assert.deepEqual(entries, ['content-operations.js', 'account-identify.js', 'page-reading.js']);
  const found = new Set();
  const visit = (name) => {
    if (found.has(name)) return;
    found.add(name);
    const source = readFileSync(new URL(`../extension/${name}`, import.meta.url), 'utf8');
    for (const [, from, bare] of source.matchAll(/^(?:import|export)\b[^;]*?\bfrom\s+'\.\/([^']+)'|^import\s+'\.\/([^']+)'/gm)) {
      visit(from ?? bare);
    }
  };
  for (const entry of entries) visit(entry);
  return [...found].sort();
}

test('identify reads a page only as rendered, through the profile\'s declared identity reader and model menu', () => {
  const identify = readFileSync(new URL('../extension/account-identify.js', import.meta.url), 'utf8');
  assert.doesNotMatch(identify,
    /active\s*:\s*true|focused\s*:\s*true|cookies|authorization|bearer|api[_-]?key|storage|tabs\./i);
});

test('the extension reads pages only as rendered, never storage, cookies or script data, and sends no request', () => {
  const directory = new URL('../extension/', import.meta.url);
  const sources = readdirSync(directory, { recursive: true }).filter((name) => name.endsWith('.js'))
    // Comments are stripped so prose can neither trip nor hide the check.
    .map((name) => [name, readFileSync(new URL(name, directory), 'utf8').replace(/\/\*[\s\S]*?\*\/|(^|[^:'"\\])\/\/.*$/gm, '$1')]);
  assert.ok(sources.length > 15);
  for (const [name, source] of sources) {
    assert.doesNotMatch(source,
      /localStorage|sessionStorage|indexedDB|cookie|caches\.|__NEXT_DATA__|application\/json|\.innerHTML|\.outerHTML/i, name);
    assert.doesNotMatch(source,
      /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts/, name);
  }
});

test('background accepts only native-host requests and drives only tabs it opened, behind its window\'s own page', () => {
  const background = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
  const dispatcher = readFileSync(new URL('../extension/dispatcher.js', import.meta.url), 'utf8');
  assert.match(dispatcher, /chromeApi\.tabs\.get\(tabId\)/);
  const backgroundTab = readFileSync(new URL('../extension/background-tab.js', import.meta.url), 'utf8');
  assert.match(dispatcher, /openPlacedTab\(chromeApi, url, await ownedTabs\.tabIds\(\)\)/);
  assert.match(backgroundTab, /windows\.create\(\{[^}]*focused: false, state: 'normal', type: 'normal',?\s*\}\)/);
  assert.doesNotMatch(backgroundTab, /state\s*:\s*['"]minimized['"]/);
  // No window is ever focused, raised, flashed, moved or restored, and no tab is ever made active: a provider tab opens
  // behind the page of the window that holds just this extension's tabs, and focus emulation keeps it drawing.
  assert.doesNotMatch(`${background}\n${dispatcher}\n${backgroundTab}`,
    /focused\s*:\s*true|drawAttention|active\s*:\s*true|windows\.update/);
  assert.match(backgroundTab, /tabs\.create\(\{ url, active: false, windowId \}\)/);
  // The one look beyond this extension's own tabs adopts a tab at a session's exact conversation URL, never a
  // discarded one.
  assert.equal(`${background}\n${dispatcher}`.match(/\.tabs\.query/g).length, 1);
  assert.match(dispatcher, /\.find\(\(\{ url, discarded \}\) => url === locator && !discarded\)/);
  // Owned tab ids outlive an extension reload; a pending chat's claim lives only as long as the browser session.
  assert.match(background,
    /createOwnedTabStore\(chrome\.storage\.local, chrome\.storage\.session, ownedTabRestorer\(chrome, boot\)\)/);
  assert.match(background, /connectNative\(NATIVE_HOST\)/);
  // Each request from the host is checked once, here, before anything runs; nothing registers grants or profiles.
  assert.match(background, /const request = validateBrowserRequest\(input, browserProfileId\);/);
  assert.doesNotMatch(background, /\[request\?\.binding\]|register_grants|extension_files/);
  assert.doesNotMatch(background, /nativeAiPairing|onMessageExternal/);
  // The one runtime listener times a page's bounded wait and sends its owned tab's checked input; it never reaches an
  // operation.
  assert.equal(background.match(/runtime\.onMessage/g).length, 1);
  const listener = background.slice(background.indexOf('runtime.onMessage'), background.indexOf('if (typeof'));
  assert.doesNotMatch(listener, /dispatchBrowserOperation|forwardBrowserOperation/);
  assert.match(listener, /PAGE_WAIT_MESSAGE/);
  assert.match(listener, /PAGE_PRESS_MESSAGE[\s\S]*pageInput\(chrome, /);
  assert.match(background, /getOrCreateBrowserProfileId\(chrome\.storage\.local\)/);
});

// Focus emulation keeps owned pages drawing. Every press and key on an owned page is trusted input the worker sends to
// that tab: a mouse press at a point, or a listed key; no other input command, Runtime userGesture, navigation or
// automation override.
// Owner, 2026-11-29: Chrome's own drag carries a submit's files.
test('debugger commands are focus emulation, the work area\'s layout width and the worker\'s checked mouse, key and '
  + 'file drag input only', () => {
  const directory = new URL('../extension/', import.meta.url);
  // Comments are stripped so prose can neither trip nor hide the check.
  const source = readdirSync(directory, { recursive: true }).filter((name) => name.endsWith('.js'))
    .map((name) => readFileSync(new URL(name, directory), 'utf8').replace(/\/\*[\s\S]*?\*\/|(^|[^:'"\\])\/\/.*$/gm, '$1'))
    .join('\n');
  assert.deepEqual([...new Set([...source.matchAll(/\bdebugger\.(\w+)/g)].map(([, member]) => member))].sort(),
    ['attach', 'detach', 'sendCommand']);
  const methods = [...source.matchAll(/\bdebugger\.sendCommand\([^,]*,\s*([^,)]*)/g)].map(([, method]) => method);
  assert.deepEqual(methods.sort(), [
    '\'Emulation.setDeviceMetricsOverride\'', '\'Emulation.setFocusEmulationEnabled\'', '\'Input.dispatchDragEvent\'',
    '\'Input.dispatchKeyEvent\'', '\'Input.dispatchMouseEvent\'',
  ], 'five named call sites, never a caller-supplied debugger command');
  assert.doesNotMatch(source,
    /'(Page|Runtime|Network|Target|DOM)\.\w+'|setAutomationOverride|Input\.(?!dispatchMouseEvent|dispatchKeyEvent|dispatchDragEvent)\w+/);
});

// A page tells an event a script dispatched from a person's input, and may ignore it: no content module dispatches a
// pointer, mouse, keyboard or drag event or calls click(); every press and drop goes through the worker's trusted input.
test('the content modules fire no synthetic input', () => {
  const directory = new URL('../extension/', import.meta.url);
  for (const name of readdirSync(directory).filter((file) => file.endsWith('.js'))) {
    const source = readFileSync(new URL(name, directory), 'utf8').replace(/\/\*[\s\S]*?\*\/|(^|[^:'"\\])\/\/.*$/gm, '$1');
    assert.doesNotMatch(source, /createPointerEvent|createKeyboardEvent|new (Pointer|Mouse|Keyboard|Drag)Event\(|\.click\(\)/,
      `${name} fires no synthetic input`);
    // A control is found by its whole accessible name, never by a part of it.
    assert.doesNotMatch(source, /normalizedName\([^;]*\)\.includes\(/, `${name} matches no name by a part of it`);
  }
});
