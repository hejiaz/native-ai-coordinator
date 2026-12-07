import assert from 'node:assert/strict';
import test from 'node:test';

import { parse } from '@native-ai/shared/browser';

import { COMMAND_RESULTS, READ_RESULTS } from '../shared/contracts.ts';
import { isRemoteCommand, isRemoteRead } from '../shared/contracts/remote.ts';
import { validateCommandEnvelope, validateReadEnvelope } from '../shared/schema.ts';
import { MAIN_ONLY_COMMANDS, MAIN_ONLY_READS } from '../main/coordinator/internal-contracts.ts';
import {
  ChromeOpenError, chromeAuthority, chromeOpener, installsChromeExtension, type RunFile,
} from '../main/privileged/chrome.ts';
import type { DesktopAuthorityAdapter } from '../main/privileged/contracts.ts';
import { command, fakeBackend, privilegedFacade } from './privileged-test-support.ts';

const CHROME_COMMANDS = ['open_chrome', 'install_chrome_extension', 'open_chrome_extensions'] as const;
const FOLDER = '/Users/owner/Library/Application Support/Native AI Coordinator/extension';

/** The coordinator is never asked: opening Chrome is the desktop's own authority. */
const untouched = fakeBackend(async () => { throw new Error('the coordinator must not be asked'); });

function facadeWith(extra: Partial<DesktopAuthorityAdapter>) {
  return privilegedFacade(untouched, extra);
}

test('each Chrome command takes an empty payload and refuses any app, page or path the renderer names', () => {
  for (const name of CHROME_COMMANDS) {
    const envelope = { requestId: 'request:chrome', command: name, expectedRevision: 0, payload: {} };
    assert.doesNotThrow(() => validateCommandEnvelope(envelope), name);
    for (const payload of [{ url: 'chrome://settings' }, { path: '/Applications/Other.app' }, { bundleId: 'x' }]) {
      assert.throws(() => validateCommandEnvelope({ ...envelope, payload }), /payload/u,
        `${name} ${Object.keys(payload).join()}`);
    }
  }
  assert.doesNotThrow(() => validateReadEnvelope({ requestId: 'request:chrome', read: 'chrome', params: {} }));
});

test('the Chrome commands and their read are the desktop\'s alone: not the phone\'s, not the coordinator\'s', () => {
  for (const name of CHROME_COMMANDS) {
    assert.equal(isRemoteCommand(name), false, `${name} is not on the phone's allowlist`);
    assert.equal((MAIN_ONLY_COMMANDS as readonly string[]).includes(name), true, `${name} is main's`);
  }
  assert.equal(isRemoteRead('chrome'), false);
  assert.equal((MAIN_ONLY_READS as readonly string[]).includes('chrome'), true);
});

test('Open Chrome runs the injected opener once and reports it accepted', async () => {
  const opened: string[] = [];
  const facade = facadeWith({ openChrome: async () => { opened.push('chrome'); } });
  const result = await facade.command(command('open_chrome', {}, 0));
  assert.deepEqual(result, { acceptedRevision: 0 });
  assert.deepEqual(parse(COMMAND_RESULTS.open_chrome, result, 'open_chrome'), result);
  assert.deepEqual(opened, ['chrome']);
});

test('Install the extension and its page each run their injected command once, and only that', async () => {
  const calls: string[] = [];
  const facade = facadeWith({
    openChrome: async () => { calls.push('open'); },
    installChromeExtension: async () => { calls.push('install'); },
    openChromeExtensions: async () => { calls.push('page'); },
  });
  for (const name of ['install_chrome_extension', 'open_chrome_extensions'] as const) {
    const result = await facade.command(command(name, {}, 0));
    assert.deepEqual(result, { acceptedRevision: 0 });
    assert.deepEqual(parse(COMMAND_RESULTS[name], result, name), result);
  }
  assert.deepEqual(calls, ['install', 'page']);
});

test('where this desktop cannot open Chrome or install the extension, each command says so', async () => {
  const facade = facadeWith({});
  assert.deepEqual(await facade.command(command('open_chrome', {}, 0)), {
    status: 'unsupported', operation: 'open_chrome', detail: 'Opening Google Chrome is unavailable on this computer.',
  });
  assert.deepEqual(await facade.command(command('install_chrome_extension', {}, 0)), {
    status: 'unsupported', operation: 'install_chrome_extension',
    detail: 'Installing the Chrome extension is unavailable in this build.',
  });
  assert.deepEqual(await facade.command(command('open_chrome_extensions', {}, 0)), {
    status: 'unsupported', operation: 'open_chrome_extensions',
    detail: 'Opening Chrome\'s extensions page is unavailable in this build.',
  });
});

test('a failure is named: the opener\'s own words, else the command\'s, never an error\'s private detail', async () => {
  const notInstalled = facadeWith({
    openChrome: async () => { throw new ChromeOpenError('macOS did not open Google Chrome. Is it installed?'); },
    installChromeExtension: async () => {
      throw new ChromeOpenError('macOS did not open Google Chrome. Is it installed?');
    },
    openChromeExtensions: async () => {
      throw new ChromeOpenError('macOS did not open Google Chrome. Is it installed?');
    },
  });
  for (const name of CHROME_COMMANDS) {
    const result = await notInstalled.command(command(name, {}, 0));
    assert.deepEqual(result, {
      status: 'failed', operation: name, detail: 'macOS did not open Google Chrome. Is it installed?',
      retainedRevision: 0,
    });
    assert.deepEqual(parse(COMMAND_RESULTS[name], result, name), result);
  }
  const broken = facadeWith({
    openChrome: async () => { throw new Error('spawn /usr/bin/open EACCES'); },
    installChromeExtension: async () => { throw new Error('EACCES: /Users/owner/Library/Application Support/x'); },
    openChromeExtensions: async () => { throw new Error('spawn /usr/bin/open EACCES'); },
  });
  assert.deepEqual(await broken.command(command('open_chrome_extensions', {}, 0)), {
    status: 'failed', operation: 'open_chrome_extensions', detail: 'Chrome\'s extensions page did not open.',
    retainedRevision: 0,
  });
  assert.deepEqual(await broken.command(command('open_chrome', {}, 0)), {
    status: 'failed', operation: 'open_chrome', detail: 'Google Chrome did not open.', retainedRevision: 0,
  });
  assert.deepEqual(await broken.command(command('install_chrome_extension', {}, 0)), {
    status: 'failed', operation: 'install_chrome_extension', detail: 'The Chrome extension could not be installed.',
    retainedRevision: 0,
  });
});

test('the chrome read says which of the two this desktop can do, from what it was given', async () => {
  const read = async (extra: Partial<DesktopAuthorityAdapter>) => {
    const value = await facadeWith(extra).read({ requestId: 'request:chrome', read: 'chrome', params: {} });
    return parse(READ_RESULTS.chrome, value, 'chrome');
  };
  const run = async () => {};
  assert.deepEqual(await read({}), { revision: 0, canOpen: false });
  assert.deepEqual(await read({ openChrome: run }), { revision: 0, canOpen: true });
  assert.deepEqual(await read({ openChrome: run, installChromeExtension: run, openChromeExtensions: run,
    extensionFolder: FOLDER }), { revision: 0, canOpen: true, extensionFolder: FOLDER },
  'the folder the steps copy is named where this desktop can install the extension');
});

test('Open Chrome exists only on macOS, and Install the extension only in a packaged app there', async () => {
  const commands = (platform: NodeJS.Platform, packaged: boolean) => chromeAuthority({
    platform, packaged, installExtension: async () => {}, beginOnboarding: async () => {}, run: async () => {},
    extensionFolder: FOLDER, copyText: () => {},
  });
  const exists = (platform: NodeJS.Platform, packaged: boolean) => {
    const { openChrome, installChromeExtension, openChromeExtensions, extensionFolder } = commands(platform, packaged);
    assert.equal(installsChromeExtension(platform, packaged), Boolean(installChromeExtension),
      'the host installed at start follows the same answer');
    assert.equal(Boolean(openChromeExtensions), Boolean(installChromeExtension), 'the page goes with the install');
    assert.equal(extensionFolder, installChromeExtension ? FOLDER : undefined, 'and so does the folder');
    return { open: Boolean(openChrome), install: Boolean(installChromeExtension) };
  };
  assert.deepEqual(exists('darwin', true), { open: true, install: true });
  assert.deepEqual(exists('darwin', false), { open: true, install: false }, 'a development build has no extension');
  for (const platform of ['linux', 'win32'] as const) {
    for (const packaged of [true, false]) {
      assert.deepEqual(exists(platform, packaged), { open: false, install: false }, `${platform} ${packaged}`);
    }
  }
  const read = await facadeWith(commands('darwin', false))
    .read({ requestId: 'request:chrome', read: 'chrome', params: {} });
  assert.deepEqual(parse(READ_RESULTS.chrome, read, 'chrome'),
    { revision: 0, canOpen: true }, 'the strip is offered only what this build can do');
});

test('Install the extension runs a browser sign-in\'s install, then copies its folder\'s path; it opens nothing',
  async () => {
  const calls: string[] = [];
  const run: RunFile = async (file, args) => { calls.push([file, ...args].join(' ')); };
  const installed = chromeAuthority({
    platform: 'darwin', packaged: true, installExtension: async () => { calls.push('install'); }, run,
    beginOnboarding: async () => {}, extensionFolder: FOLDER, copyText: (text) => { calls.push(`copy ${text}`); },
  });
  await installed.installChromeExtension!();
  assert.deepEqual(calls, ['install', `copy ${FOLDER}`], 'no Finder window, no Chrome page');
  calls.length = 0;
  await installed.openChromeExtensions!();
  assert.deepEqual(calls, ['/usr/bin/open -b com.google.Chrome chrome://extensions'], 'the page installs nothing');
  calls.length = 0;
  await installed.openChrome!();
  assert.deepEqual(calls, ['/usr/bin/open -b com.google.Chrome'], 'Open Chrome installs nothing');

  calls.length = 0;
  const refused = chromeAuthority({
    platform: 'darwin', packaged: true, run, beginOnboarding: async () => {}, extensionFolder: FOLDER,
    copyText: (text) => { calls.push(`copy ${text}`); },
    installExtension: async () => { throw new Error('EACCES: /Users/owner/Library/Application Support/x'); },
  });
  assert.deepEqual(await facadeWith(refused).command(command('install_chrome_extension', {}, 0)), {
    status: 'failed', operation: 'install_chrome_extension', detail: 'The Chrome extension could not be installed.',
    retainedRevision: 0,
  });
  assert.deepEqual(calls, [], 'no path is copied for an extension that was not installed');
});

// A browser Add account installs and publishes the extension first. Only where Install exists can it: a packaged app on
// macOS. Elsewhere it installs nothing and says so in Install's words.
test('a browser sign-in installs the extension only where this desktop can install it, and says so elsewhere',
  async () => {
    const calls: string[] = [];
    const authority = (platform: NodeJS.Platform, packaged: boolean) => chromeAuthority({
      platform, packaged, run: async (file, args) => { calls.push([file, ...args].join(' ')); },
      installExtension: async () => { calls.push('install'); }, extensionFolder: FOLDER,
      copyText: (text) => { calls.push(`copy ${text}`); },
      beginOnboarding: async (providerId, method) => { calls.push(`sign in ${providerId} ${method}`); },
    });
    await authority('darwin', true).beginProviderOnboarding('openai', 'browser');
    assert.deepEqual(calls, ['install', 'sign in openai browser'], 'nothing is copied, Chrome is sent to no page');
    for (const [platform, packaged] of [['linux', true], ['win32', true], ['darwin', false]] as const) {
      calls.length = 0;
      await assert.rejects(() => authority(platform, packaged).beginProviderOnboarding('openai', 'browser'),
        { message: 'Installing the Chrome extension is unavailable in this build.' }, `${platform} ${packaged}`);
      assert.deepEqual(calls, [], `${platform} ${packaged}: nothing is installed, published or opened`);
      await authority(platform, packaged).beginProviderOnboarding('openai', 'official_client');
      assert.deepEqual(calls, ['sign in openai official_client'], 'an official client needs no extension');
    }
  });

test('on macOS Chrome opens through Launch Services by its bundle id, never as a new or fresh instance', async () => {
  const runs: Array<[string, readonly string[]]> = [];
  const opener = chromeOpener('darwin', async (file, args) => { runs.push([file, args]); });
  assert.ok(opener);
  await opener.openChrome();
  await opener.openExtensionsPage();
  assert.deepEqual(runs, [
    ['/usr/bin/open', ['-b', 'com.google.Chrome']],
    ['/usr/bin/open', ['-b', 'com.google.Chrome', 'chrome://extensions']],
  ]);
  for (const [, args] of runs) {
    assert.equal(args.some((arg) => ['-n', '-F', '--fresh', '--new'].includes(arg)), false,
      'a running Chrome is handed the request, never restarted beside or instead of it');
  }
});

test('when Launch Services cannot open Chrome, the opener names it; no other platform gets an opener', async () => {
  const opener = chromeOpener('darwin', async () => {
    throw Object.assign(new Error('Command failed: /usr/bin/open -b com.google.Chrome'), { code: 1 });
  });
  await assert.rejects(() => opener!.openChrome(), (error: unknown) => error instanceof ChromeOpenError &&
    error.message === 'macOS did not open Google Chrome. Is it installed on this Mac?');
  for (const platform of ['linux', 'win32'] as const) {
    assert.equal(chromeOpener(platform, async () => { throw new Error('must not run'); }), undefined, platform);
  }
});
