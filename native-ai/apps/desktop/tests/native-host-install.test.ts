import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';

import { validateNativeMessagingManifest } from '@native-ai/native-bridge';
import { sha256 } from '@native-ai/shared';
import {
  NATIVE_AI_EXTENSION_ID, installNativeMessagingHost, nativeHostModeConfigPath, uninstallNativeMessagingHost,
} from '../main/providers/native-host-install.ts';

/** Chromium's extension id: the first 16 bytes of SHA-256 over the manifest key, one letter a-p per nibble. */
function extensionIdFromManifestKey(key: string): string {
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(key)) {
    throw new Error('extension manifest key is invalid');
  }
  const bytes = Buffer.from(key, 'base64');
  if (bytes.length < 32 || bytes.toString('base64') !== key) throw new Error('extension manifest key is invalid');
  return [...Buffer.from(sha256(bytes), 'hex').subarray(0, 16)]
    .flatMap((byte) => [byte >> 4, byte & 15])
    .map((nibble) => String.fromCharCode(97 + nibble))
    .join('');
}

test('packaged extension key deterministically owns the native-host origin', async () => {
  const manifest = JSON.parse(await readFile(
    new URL('../../../packages/native-bridge/extension/manifest.json', import.meta.url), 'utf8',
  ));
  assert.equal(extensionIdFromManifestKey(manifest.key), NATIVE_AI_EXTENSION_ID);
  assert.match(NATIVE_AI_EXTENSION_ID, /^[a-p]{32}$/);

  // Fail-closed guard: a regex-valid base64 key must ALSO decode
  // to >= 32 bytes AND canonically re-encode to itself, or it is rejected rather than mapped
  // to a bogus extension id. Exercise both clauses of the boundary.

  // Boundary lower side: a well-formed >= 32 byte key round-trips and yields a valid id.
  const canonicalKey = Buffer.alloc(32, 1).toString('base64');
  assert.equal(Buffer.from(canonicalKey, 'base64').length, 32);
  assert.match(extensionIdFromManifestKey(canonicalKey), /^[a-p]{32}$/);

  // Length clause: passes the base64 regex and round-trips, but decodes to < 32 bytes.
  assert.equal(Buffer.from('QUJD', 'base64').length, 3);
  assert.equal(Buffer.from('QUJD', 'base64').toString('base64'), 'QUJD');
  assert.throws(
    () => extensionIdFromManifestKey('QUJD'),
    /invalid/,
    'a regex-valid, round-tripping base64 key that decodes to < 32 bytes must be rejected',
  );

  // Round-trip clause: decodes to >= 32 bytes, but the trailing unused bits are non-zero so it
  // does not canonically re-encode to the input.
  const nonCanonicalKey = canonicalKey.replace(/E=$/, 'B=');
  assert.notEqual(nonCanonicalKey, canonicalKey);
  assert.equal(Buffer.from(nonCanonicalKey, 'base64').length, 32);
  assert.notEqual(Buffer.from(nonCanonicalKey, 'base64').toString('base64'), nonCanonicalKey);
  assert.throws(
    () => extensionIdFromManifestKey(nonCanonicalKey),
    /invalid/,
    'a >= 32 byte key whose bytes do not canonically re-encode to the input must be rejected',
  );
});

test('native-host install writes an owner-only launcher and exact Chrome manifest', async (t) => {
  // realpath: the installer pins the canonical executable, and macOS tmpdir() is under the /var -> /private/var link.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-ai-host-install-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homeDir = join(root, 'home');
  const userDataDir = join(root, 'user-data');
  const appExecutable = join(root, "Native AI's App");
  await writeFile(appExecutable, 'binary');
  await chmod(appExecutable, 0o700);

  const installed = await installNativeMessagingHost({
    platform: 'darwin', browser: 'chrome', homeDir, userDataDir, appExecutable,
  });

  const manifest = validateNativeMessagingManifest(JSON.parse(await readFile(installed.manifestPath, 'utf8')));
  assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${NATIVE_AI_EXTENSION_ID}/`]);
  assert.equal(manifest.path, installed.launcherPath);
  assert.equal((await stat(installed.launcherPath)).mode & 0o077, 0);
  const launcher = await readFile(installed.launcherPath, 'utf8');
  // The packaged app's RunAsNode fuse is off, so the host runs as the app's own windowless main-process mode.
  assert.equal(launcher, [
    '#!/bin/sh',
    `exec '${root}/Native AI'\\''s App' --native-messaging-host --config ${userDataDir}/native-bridge/host.json`,
    '',
  ].join('\n'));
  assert.doesNotMatch(launcher, /ELECTRON_RUN_AS_NODE|\$@|pairing|secret/);
});

test('native-host uninstall removes the installed Chrome manifest and launcher and nothing else', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-host-install-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homeDir = join(root, 'home');
  const userDataDir = join(root, 'user-data');
  const appExecutable = join(root, 'app');
  await writeFile(appExecutable, 'binary', { mode: 0o700 });
  const location = { platform: 'linux' as const, browser: 'chrome' as const, homeDir, userDataDir };
  const installed = await installNativeMessagingHost({ ...location, appExecutable });
  const unrelatedHost = join(homeDir, '.config', 'google-chrome', 'NativeMessagingHosts', 'com.other.host.json');
  await writeFile(unrelatedHost, '{}');

  await uninstallNativeMessagingHost(location);
  await assert.rejects(() => stat(installed.manifestPath), { code: 'ENOENT' });
  await assert.rejects(() => stat(installed.launcherPath), { code: 'ENOENT' });
  assert.equal(await readFile(unrelatedHost, 'utf8'), '{}');
  await uninstallNativeMessagingHost(location);
});

test('reinstalling leaves the mode of the browser\'s own NativeMessagingHosts directory alone', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-host-install-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const appExecutable = join(root, 'app');
  await writeFile(appExecutable, 'binary', { mode: 0o700 });
  for (const platform of ['darwin', 'linux'] as const) {
    const options = { platform, browser: 'chrome' as const, homeDir: join(root, platform), userDataDir: root };
    const hosts = dirname((await installNativeMessagingHost({ ...options, appExecutable })).manifestPath);
    await chmod(hosts, 0o755);
    const { manifestPath } = await installNativeMessagingHost({ ...options, appExecutable });
    assert.equal((await stat(hosts)).mode & 0o777, 0o755, platform);
    assert.equal((await stat(manifestPath)).mode & 0o777, 0o600, platform);
  }
});

test('reinstalling at startup repoints the launcher at the app\'s current path', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-host-install-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const location = {
    platform: 'darwin' as const, browser: 'chrome' as const, homeDir: join(root, 'home'), userDataDir: join(root, 'data'),
  };
  const paths = async (name: string) => {
    await mkdir(join(root, name), { recursive: true });
    const appExecutable = join(root, name, 'Native AI');
    await writeFile(appExecutable, 'binary', { mode: 0o700 });
    return { ...location, appExecutable };
  };
  const translocated = await paths('AppTranslocation');
  const applications = await paths('Applications');

  await installNativeMessagingHost(translocated);
  const installed = await installNativeMessagingHost(applications);
  const launcher = await readFile(installed.launcherPath, 'utf8');
  assert.match(launcher, /Applications\/Native AI' --native-messaging-host --config /);
  assert.doesNotMatch(launcher, /AppTranslocation/);
});

test('native-host installer rejects untrusted executable inputs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-host-install-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const appExecutable = join(root, 'not-executable');
  await writeFile(appExecutable, 'binary', { mode: 0o600 });
  await assert.rejects(() => installNativeMessagingHost({
    platform: 'darwin', browser: 'chrome', homeDir: join(root, 'home'), userDataDir: join(root, 'data'),
    appExecutable,
  }), /executable/);
});

test('only the exact launcher argv selects native-host mode, with an absolute config path', () => {
  const app = '/Applications/Native AI Coordinator.app/Contents/MacOS/Native AI Coordinator';
  const config = '/Users/me/Library/Application Support/Native AI Coordinator/native-bridge/host.json';
  assert.equal(nativeHostModeConfigPath([app, '--native-messaging-host', '--config', config]), config);
  assert.equal(nativeHostModeConfigPath([app]), undefined, 'an ordinary launch is the desktop app');
  assert.equal(nativeHostModeConfigPath([app, '--remote-debugging-port=9333']), undefined);
  for (const argv of [
    [app, '--native-messaging-host'],
    [app, '--native-messaging-host', '--config'],
    [app, '--native-messaging-host', '--config', 'host.json'],
    [app, '--native-messaging-host', '--config', config, 'chrome-extension://abc/'],
    [app, '--native-messaging-host', '--other', config],
  ]) {
    assert.throws(() => nativeHostModeConfigPath(argv), /native-messaging-host/, argv.join(' '));
  }
});

test('Forge packaging includes the extension and no separate Node-mode native-host bundle', async () => {
  const forge = await readFile(new URL('../forge.config.cjs', import.meta.url), 'utf8');
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const { packagerConfig } = createRequire(import.meta.url)('../forge.config.cjs');
  const entry = await readFile(new URL('../main/electron-entry.ts', import.meta.url), 'utf8');
  // @electron/packager copies each extraResource string under its basename; it rejects {from,to} objects.
  assert.ok(packagerConfig.extraResource.every((resource: unknown) => typeof resource === 'string'));
  assert.deepEqual(packagerConfig.extraResource.map((resource: string) => basename(resource)), ['extension']);
  assert.match(packagerConfig.extraResource[0], /native-bridge[\\/]extension$/);
  assert.match(entry, /publishExtension\(join\(process\.resourcesPath, 'extension'\), folder\)/);
  // The host is the app's own main-process mode; a standalone bundle could only run through ELECTRON_RUN_AS_NODE.
  assert.doesNotMatch(forge, /native-host/);
  assert.doesNotMatch(packageJson.scripts.build, /native-host/);
});

test('the product name and the macOS bundle paths the release build checks agree', async () => {
  const { productName } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(productName, 'Native AI Coordinator');
  const packaging = await readFile(new URL('../../../../validation/macos-package.sh', import.meta.url), 'utf8');
  assert.ok(packaging.includes(`test -x "$app_path/Contents/MacOS/${productName}"`));
  assert.ok(packaging.includes(`codesign --verify --deep --strict --verbose=2 "$mount/${productName}.app"`),
    'the app copy inside the DMG must verify, not only the out/ build');
  assert.ok(packaging.includes(`NATIVE_AI_PACKAGED_APP="$PWD/$app_path/Contents/MacOS/${productName}"`),
    'the real-Electron checks run the packaged executable');
});

test('macOS packaging is download-and-run: every packaged app is ad-hoc signed, with no Developer ID step', async (t) => {
  const forge = await readFile(new URL('../forge.config.cjs', import.meta.url), 'utf8');
  const packaging = await readFile(new URL('../../../../validation/macos-package.sh', import.meta.url), 'utf8');
  const { adHocSignApps } = createRequire(import.meta.url)('../build/ad-hoc-sign.cjs');

  assert.doesNotMatch(forge, /osxSign|osxNotarize|APPLE_/);
  assert.match(forge, /postPackage/);
  assert.doesNotMatch(packaging, /APPLE_|stapler|spctl|notarytool/);

  const root = await mkdtemp(join(tmpdir(), 'nai-adhoc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'arm64/Native AI Coordinator.app/Contents'), { recursive: true });
  await mkdir(join(root, 'x64/Native AI Coordinator.app'), { recursive: true });
  await writeFile(join(root, 'arm64/LICENSE'), '');
  const calls: string[][] = [];
  const run = (bin: string, args: string[]) => { calls.push([bin, ...args]); };
  adHocSignApps('darwin', [join(root, 'arm64'), join(root, 'x64')], run);
  assert.deepEqual(calls, [
    ['codesign', '--force', '--deep', '--sign', '-', join(root, 'arm64/Native AI Coordinator.app')],
    ['codesign', '--force', '--deep', '--sign', '-', join(root, 'x64/Native AI Coordinator.app')],
  ]);
  adHocSignApps('linux', [join(root, 'arm64')], run);
  assert.equal(calls.length, 2, 'other platforms are not signed');
  assert.throws(() => adHocSignApps('darwin', [join(root, 'empty-missing')], run));
});
