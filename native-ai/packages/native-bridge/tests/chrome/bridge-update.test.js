import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { BRIDGE_EXTENSION_RELOAD } from '../../src/errors.ts';
import { browserProfileSockets, invokeBrowserProfile } from '../../src/broker.ts';
import { extensionFilesDigest, publishExtension } from '../../src/extension-files.ts';
import { CLAUDE_ACCOUNT_PAGE } from './harness/bridge.js';
import {
  EXTENSION_DIRECTORY, EXTENSION_ID, NOT_RUN, extensionCopy, launchChrome, registerNativeHost, scratch, until,
} from './harness/chrome.js';
import { serveFixtures } from './harness/fixtures.js';
import { realHost, relayHost } from './harness/host-relay.js';

const UPDATE_WITHIN_MS = 10_000;

/**
 * A build whose worker root stays byte-identical while its imported/page modules change. Marking the root itself
 * differently for every build would omit import-only updates. It does not by itself reproduce Chrome keeping an old
 * module after it updates the manifest.
 * The worker reads its marker from the imported operations module and notes when it started.
 */
function build(space, name) {
  return extensionCopy(join(space.base, `bundle-${name}`), async (folder) => {
    await appendFile(join(folder, 'background.js'),
      '\nglobalThis.testBuild = globalThis.testOperationsBuild;\nglobalThis.testBuildStartedAt = Date.now();\n');
    await appendFile(join(folder, 'content-script.js'), `\nglobalThis.testScriptBuild = '${name}';\n`);
    await appendFile(join(folder, 'content-operations.js'), `\nglobalThis.testOperationsBuild = '${name}';\n`);
  });
}

/** Where the installed app keeps its executable and the extension it bundles. */
const appIn = (space) => ({
  executable: join(space.base, 'app', 'exe'), extensionDirectory: join(space.base, 'app', 'extension'),
});

/** Installs `bundle` as the app, as an update does: the old app moves away and the new one takes its path. */
async function install(app, bundle, name) {
  await mkdir(dirname(app.executable), { recursive: true });
  await rm(`${app.executable}.old`, { force: true });
  await rename(app.executable, `${app.executable}.old`).catch(() => {});
  await writeFile(app.executable, `build ${name}`);
  await rm(app.extensionDirectory, { recursive: true, force: true });
  await cp(bundle, app.extensionDirectory, { recursive: true });
}

/** The builds a provider tab opened now runs its content script and modules from. */
async function tabBuilds(browser) {
  const url = `https://claude.ai/new?probe=${randomUUID()}`;
  const targetId = await browser.openPage(url);
  try {
    const [script, operations] = await browser.inContentScript(url, `(async () => {
      await import(chrome.runtime.getURL('content-operations.js'));
      return [globalThis.testScriptBuild, globalThis.testOperationsBuild];
    })()`);
    return { script, operations };
  } finally {
    await browser.cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  }
}

/**
 * Every instance of the extension's worker that `browser` runs from now on, the running one included, by the target id
 * Chrome reports it under, however soon another replaced it: a load or a reload of the extension starts another.
 */
async function workerInstances(browser, extensionId) {
  const instances = new Set();
  browser.cdp.on(({ method, params }) => {
    const { type, url, targetId } = params?.targetInfo ?? {};
    if (method === 'Target.targetCreated' && type === 'service_worker' &&
      url?.split('?')[0] === `chrome-extension://${extensionId}/background.js`) instances.add(targetId);
  });
  await browser.cdp.send('Target.setDiscoverTargets', { discover: true });
  return instances;
}

/** The extension's identify of claude.ai through the host serving its profile now. */
async function identify(host) {
  const [socket] = await browserProfileSockets(host.socketPath);
  if (!socket) return undefined;
  return invokeBrowserProfile(socket, host.key.privateKey, {
    requestId: `bridge:${randomUUID()}`, operation: 'identify', binding: { providerOrigin: 'https://claude.ai' },
    payload: {},
  }).catch((error) => ({ status: 'error', detail: error.message }));
}

test('an install over the running app leaves the worker and a new provider tab on the new build within 10 s, '
  + 'after a host restart, a stopped worker and a browser restart', { skip: NOT_RUN, timeout: 240_000 }, async (t) => {
  const space = await scratch(t);
  const fixtures = await serveFixtures(t,
    ({ host }) => (host.startsWith('claude.ai') ? CLAUDE_ACCOUNT_PAGE : undefined));
  const app = appIn(space);
  const builds = Object.fromEntries(await Promise.all(['v1', 'v2', 'v3', 'v4'].map(async (name) =>
    [name, await build(space, name)])));
  await install(app, builds.v1, 'v1');
  const host = await realHost(space, app);
  await registerNativeHost(space, host.launcher);
  // The app's browser setup publishes the extension it bundles where Chrome loads it, which the owner loads.
  await publishExtension(app.extensionDirectory, host.extensionFolder);
  let browser = await launchChrome(space, fixtures.port);
  const extensionId = await browser.loadExtension(host.extensionFolder);

  // Check changed manifest versions alongside executing code. This observes refresh in this fixture; it does not
  // reproduce Chrome keeping old scripts after a reload.
  const registrationVersions = new Set();
  // The new build's worker starts within the bound, and from then on, every provider tab opened runs that build.
  const servesWithin = async (name, installedAt) => {
    const { startedAt, version } = await until(async () => {
      const [worker, started, version] = await browser.inWorker(extensionId,
        '[globalThis.testBuild, globalThis.testBuildStartedAt, chrome.runtime.getManifest().version]').catch(() => []);
      return worker === name && started && { startedAt: started, version };
    }, UPDATE_WITHIN_MS + 30_000, `the worker on build ${name}`);
    assert.equal(registrationVersions.has(version), false,
      `changed code in build ${name} must change Chrome's manifest registration version (${version})`);
    registrationVersions.add(version);
    assert.ok(startedAt - installedAt <= UPDATE_WITHIN_MS,
      `build ${name} started ${startedAt - installedAt} ms after its install`);
    assert.deepEqual(await tabBuilds(browser), { script: name, operations: name }, `a tab opened on build ${name}`);
    const answer = await until(async () => {
      const result = await identify(host);
      return result?.status === 'ok' && result;
    }, 20_000, `an identify served by build ${name}`);
    assert.equal(answer.value.accountId, 'Owner Name');
  };
  await servesWithin('v1', Date.now());

  // The host notices the replaced app and exits; the worker reconnects to a host the new app starts.
  let installedAt = Date.now();
  await install(app, builds.v2, 'v2');
  await servesWithin('v2', installedAt);

  // A stopped worker takes its host with it; the next one Chrome starts still runs the code it loaded.
  await browser.stopWorker(extensionId);
  installedAt = Date.now();
  await install(app, builds.v3, 'v3');
  await servesWithin('v3', installedAt);

  // A browser start reads the folder as the last host left it; the host of the newer install publishes over it. The
  // extension reloaded itself in this profile, so Chrome keeps it and starts it at the next browser start, as it does
  // the one the account-holder loaded: loading it again here would replace whichever instance a tab was just given.
  await browser.close();
  await install(app, builds.v4, 'v4');
  browser = await launchChrome(space, fixtures.port);
  const instances = await workerInstances(browser, extensionId);
  installedAt = Date.now();
  await servesWithin('v4', installedAt);
  assert.equal(await browser.inWorker(extensionId,
    '(async () => (await chrome.storage.local.get(\'native-ai.reloadedFor\'))[\'native-ai.reloadedFor\'])()'),
  await extensionFilesDigest(app.extensionDirectory), 'its one reload was for the installed build');
  assert.equal(instances.size, 2, 'the browser start ran the extension it kept, then the one its reload started');
});

test('in Chrome, the hello names the build loaded, and a reload for one build happens once, across the reload itself',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const space = await scratch(t);
    const fixtures = await serveFixtures(t);
    const folder = join(space.base, 'published');
    const loaded = await publishExtension(EXTENSION_DIRECTORY, folder);
    const relay = await relayHost(t, space);
    await registerNativeHost(space, relay.launcher);
    const browser = await launchChrome(space, fixtures.port);
    await browser.loadExtension(folder);
    const hello = async (index) => {
      const connection = await until(() => relay.connections[index], 20_000, `connection ${index + 1}`);
      return { connection, hello: await until(() => connection.messages[0], 10_000, 'its hello') };
    };
    const first = await hello(0);
    assert.equal(first.hello.kind, 'browser_profile_hello');
    assert.equal(first.hello.build, loaded);

    // The first request for another build reloads the extension, which reconnects as a new worker.
    first.connection.send({ kind: 'reload', build: 'another-build' });
    const second = await hello(1);
    assert.equal(second.hello.build, loaded, 'the folder still holds the build it held');
    // Its local storage outlived the reload, so the same request again is declined, not reloaded.
    second.connection.send({ kind: 'reload', build: 'another-build' });
    await until(() => second.connection.messages.some(({ kind }) => kind === 'reload_declined'), 10_000,
      'the declined reload');
    assert.equal(relay.connections.length, 2);
  });

test('an extension loaded from another folder reloads once, then remains refused for its build mismatch',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const space = await scratch(t);
    const fixtures = await serveFixtures(t);
    const app = appIn(space);
    await install(app, await build(space, 'v1'), 'v1');
    const host = await realHost(space, app);
    await registerNativeHost(space, host.launcher);
    const browser = await launchChrome(space, fixtures.port);
    // The owner loaded the package's own folder, not the one the app publishes to.
    const extensionId = await browser.loadExtension(EXTENSION_DIRECTORY);
    const refused = await until(async () => {
      const result = await identify(host);
      return result?.status === 'error' && result.detail === BRIDGE_EXTENSION_RELOAD && result;
    }, 60_000, 'the instruction to load the app\'s folder');
    assert.equal(refused.detail, BRIDGE_EXTENSION_RELOAD);
    assert.equal(await browser.inWorker(extensionId,
      '(async () => (await chrome.storage.local.get(\'native-ai.reloadedFor\'))[\'native-ai.reloadedFor\'])()'),
    await extensionFilesDigest(app.extensionDirectory));
  });

test('after an install over the running app, the extension\'s reload into the new build starts a host again, '
  + 'with nothing but the reload to start its worker', { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
  const space = await scratch(t);
  const fixtures = await serveFixtures(t,
    ({ host }) => (host.startsWith('claude.ai') ? CLAUDE_ACCOUNT_PAGE : undefined));
  const app = appIn(space);
  const v1 = await build(space, 'v1');
  await install(app, v1, 'v1');
  const v2 = await build(space, 'v2');
  assert.equal(await readFile(join(v1, 'background.js'), 'utf8'),
    await readFile(join(v2, 'background.js'), 'utf8'), 'an import-only update must not change the worker root');
  const host = await realHost(space, app);
  await registerNativeHost(space, host.launcher);
  await publishExtension(app.extensionDirectory, host.extensionFolder);
  const browser = await launchChrome(space, fixtures.port);
  await browser.loadExtension(host.extensionFolder);
  // Only the host's socket is asked: attaching to the worker's target would start a worker the reload left stopped.
  const served = (what) => until(async () => (await identify(host))?.status === 'ok', 30_000, what);
  await served('an identify served by build v1');

  // The host notices the replaced app and exits; the worker reconnects to a host that publishes v2 and asks for a
  // reload, which Chrome runs; the reloaded worker connects to a host that serves v2.
  await install(app, v2, 'v2');
  await until(async () => (await identify(host))?.status !== 'ok', 30_000, 'the host of v1 to stop serving');
  await served('an identify served after the reload into v2');
  assert.equal(await browser.inWorker(EXTENSION_ID, 'globalThis.testBuild'), 'v2');
});

test('a retained worker registration with a changed published manifest must not serve the previous graph',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const space = await scratch(t);
    const fixtures = await serveFixtures(t,
      ({ host }) => (host.startsWith('claude.ai') ? CLAUDE_ACCOUNT_PAGE : undefined));
    const app = appIn(space);
    const initial = await build(space, 'initial');
    const v1 = await build(space, 'v1');
    const v2 = await build(space, 'v2');
    await install(app, initial, 'initial');
    const host = await realHost(space, app);
    await registerNativeHost(space, host.launcher);
    await publishExtension(app.extensionDirectory, host.extensionFolder);
    let browser = await launchChrome(space, fixtures.port);
    await browser.loadExtension(host.extensionFolder);
    await until(async () => (await identify(host))?.status === 'ok', 30_000, 'the initial installation');
    // Like the lifecycle test above, complete one host-driven update so Chrome persists the CDP-loaded extension
    // across browser restarts. This prepares the old installation, before the state under test.
    await install(app, v1, 'v1');
    await until(async () => (await identify(host))?.status !== 'ok', 30_000, 'the initial host to stop serving');
    await until(async () => (await identify(host))?.status === 'ok', 30_000, 'persisted v1 before the stale state');
    assert.equal(await browser.inWorker(EXTENSION_ID, 'globalThis.testBuild'), 'v1');

    // Reproduce the stale-registration branch, not the unknown event that can abort Chrome's unregister: a persistent
    // old graph, with the one reload attempt already used for v2. Chrome's old registration metadata differs from the
    // prepublished new manifest, which takes the same activation branch as absent metadata does.
    const currentBuild = await extensionFilesDigest(v2);
    await browser.inWorker(EXTENSION_ID,
      `chrome.storage.local.set({ 'native-ai.reloadedFor': ${JSON.stringify(currentBuild)} })`);
    await browser.close();
    // Chrome keeps an extension's settings in Secure Preferences on macOS and Windows, and in Preferences on Linux.
    const settingsIn = async (file) => JSON.parse(await readFile(join(space.profile, 'Default', file), 'utf8'))
      .extensions?.settings?.[EXTENSION_ID];
    const entry = await settingsIn('Secure Preferences') ?? await settingsIn('Preferences');
    assert.ok(entry, 'the existing persistent extension remains registered');
    t.diagnostic(`registration metadata before replay: ${JSON.stringify(entry.service_worker_registration_info)}`);
    await install(app, v2, 'v2');
    await publishExtension(app.extensionDirectory, host.extensionFolder);
    browser = await launchChrome(space, fixtures.port);
    let lastResult;
    try {
      await until(async () => {
        lastResult = await identify(host);
        return lastResult?.status === 'ok';
      }, 30_000, 'current graph after restarting the persisted stale state');
    } catch (error) {
      t.diagnostic(`last socket answer: ${JSON.stringify(lastResult)}`);
      t.diagnostic(`native host stderr: ${await readFile(host.log, 'utf8')}`);
      // Diagnosis after the automatic-start deadline: inWorker may wake a stopped worker, so these facts cannot
      // turn the startup failure into a pass. They distinguish a stale graph from an unloaded scratch extension.
      t.diagnostic(`after inspection: ${JSON.stringify(await browser.inWorker(EXTENSION_ID,
        `(async () => ({ version: chrome.runtime.getManifest().version, loaded: globalThis.testBuild,
          reloadedFor: (await chrome.storage.local.get('native-ai.reloadedFor'))['native-ai.reloadedFor'] }))()`)
        .catch((inspectionError) => ({ error: inspectionError.message })))}`);
      t.diagnostic(`after inspection socket: ${JSON.stringify(await until(() => identify(host), 10_000,
        'a socket answer after diagnostic inspection').catch((socketError) => ({ error: socketError.message })))}`);
      throw error;
    }
    assert.equal(await browser.inWorker(EXTENSION_ID, 'globalThis.testBuild'), 'v2');
  });

test('an extension Chrome keeps on an old manifest while its worker runs the installed files reloads into the '
  + 'published manifest, then serves', { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
  const space = await scratch(t);
  const fixtures = await serveFixtures(t,
    ({ host }) => (host.startsWith('claude.ai') ? CLAUDE_ACCOUNT_PAGE : undefined));
  const app = appIn(space);
  await install(app, await build(space, 'v1'), 'v1');
  const host = await realHost(space, app);
  await registerNativeHost(space, host.launcher);
  // The folder holds the installed build's files under an earlier install's manifest: another registration version, and
  // a module the content script imports not web-accessible yet, as the owner's Chrome showed after an update
  // (2026-11-23). Chrome loads that manifest; the host that starts publishes the current one over it on disk, which
  // Chrome does not read again until the extension reloads.
  await publishExtension(app.extensionDirectory, host.extensionFolder);
  const manifestPath = join(host.extensionFolder, 'manifest.json');
  const published = JSON.parse(await readFile(manifestPath, 'utf8'));
  const [resources] = published.web_accessible_resources;
  await writeFile(manifestPath, `${JSON.stringify({
    ...published, version: '17401.16773.54199.18872',
    web_accessible_resources: [{ ...resources, resources: resources.resources.filter((name) =>
      name !== 'account-identify.js') }],
  }, null, 2)}\n`);
  const browser = await launchChrome(space, fixtures.port);
  const extensionId = await browser.loadExtension(host.extensionFolder);

  let last;
  try {
    await until(async () => {
      last = await identify(host);
      return last?.status === 'ok';
    }, 60_000, 'an identify served after the reload into the published manifest');
  } catch (error) {
    t.diagnostic(`last socket answer: ${JSON.stringify(last)}`);
    throw error;
  }
  assert.equal(await browser.inWorker(extensionId, 'chrome.runtime.getManifest().version'), published.version,
    'the extension runs the manifest the host published');
  assert.equal(await browser.inWorker(extensionId, 'globalThis.testBuild'), 'v1');
});
