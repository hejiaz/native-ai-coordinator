import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { PROVIDER_CONTRACTS } from '../../extension/provider-contracts.js';
import {
  EXTENSION_DIRECTORY, EXTENSION_ID, NOT_RUN, PROVIDER_HOSTS, extensionCopy, launchChrome, scratch,
} from './harness/chrome.js';
import { serveFixtures } from './harness/fixtures.js';

/** What the content script's world reports: that the script installed, and how each module it needs imported. */
const IMPORTS = `(async () => ({
  installed: globalThis.nativeAiContentScript === true,
  modules: await Promise.all(['content-operations.js', 'account-identify.js'].map((name) =>
    import(chrome.runtime.getURL(name)).then(() => 'imported', (error) => error.message))),
}))()`;

test('every provider origin\'s page runs the content script, which imports every module it needs',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const space = await scratch(t);
    const fixtures = await serveFixtures(t);
    const browser = await launchChrome(space, fixtures.port);
    assert.equal(await browser.loadExtension(EXTENSION_DIRECTORY), EXTENSION_ID);
    for (const { contract } of PROVIDER_CONTRACTS) {
      await browser.openPage(contract.newChatUrl);
      assert.deepEqual(await browser.inContentScript(contract.newChatUrl, IMPORTS),
        { installed: true, modules: ['imported', 'imported'] }, contract.providerOrigin);
    }
    assert.ok(fixtures.requests.length >= PROVIDER_CONTRACTS.length);
    assert.ok(fixtures.requests.every(({ host }) => PROVIDER_HOSTS.includes(host.replace(/:\d+$/, ''))),
      'every request stayed at the local fixture server');
  });

test('a module left off the manifest\'s web-accessible list fails the content script\'s import in Chrome',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const space = await scratch(t);
    const fixtures = await serveFixtures(t);
    const mutant = await extensionCopy(join(space.base, 'mutant'), async (folder) => {
      const manifest = JSON.parse(await readFile(join(folder, 'manifest.json'), 'utf8'));
      const [accessible] = manifest.web_accessible_resources;
      accessible.resources = accessible.resources.filter((name) => name !== 'page-open.js');
      await writeFile(join(folder, 'manifest.json'), JSON.stringify(manifest));
    });
    const browser = await launchChrome(space, fixtures.port);
    await browser.loadExtension(mutant);
    const { contract } = PROVIDER_CONTRACTS[1];
    await browser.openPage(contract.newChatUrl);
    const { modules } = await browser.inContentScript(contract.newChatUrl, IMPORTS);
    assert.ok(modules.every((outcome) => outcome !== 'imported'), JSON.stringify(modules));
  });
