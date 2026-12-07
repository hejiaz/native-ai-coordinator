import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import {
  appAssetPath,
  buildBrowserWindowSecurityPolicy,
  buildContentSecurityPolicy,
  decideNavigation,
  decidePermission,
  decidePopup,
} from '../main/security/window-policy.ts';
import { fakeProviderStatus } from '../main/development/fake-provider-gate.ts';
import { createTemporaryWorkspace } from '../main/workspace/file-access.ts';

test('a temporary workspace is an owner-only folder under an owner-only parent, never under a link', async (t) => {
  const userData = await mkdtemp(join(tmpdir(), 'native-ai-temporary-workspaces-'));
  t.after(() => rm(userData, { recursive: true, force: true }));
  const parent = join(userData, 'temporary-workspaces');
  await mkdir(parent, { mode: 0o755 });
  await chmod(parent, 0o755);
  const workspace = await createTemporaryWorkspace(userData);
  assert.equal(dirname(workspace), parent);
  assert.equal((await stat(parent)).mode & 0o777, 0o700, 'a loose parent is made owner-only');
  assert.equal((await stat(workspace)).mode & 0o777, 0o700);
  const linked = await mkdtemp(join(tmpdir(), 'native-ai-temporary-workspaces-linked-'));
  t.after(() => rm(linked, { recursive: true, force: true }));
  await symlink(parent, join(linked, 'temporary-workspaces'));
  await assert.rejects(createTemporaryWorkspace(linked), /temporary workspaces is not a directory/);
});

test('an app:// request serves only a file whose real path is inside the renderer folder', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'native-ai-app-assets-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const rendererRoot = join(base, 'renderer');
  await mkdir(join(base, 'outside'));
  await mkdir(rendererRoot);
  await writeFile(join(rendererRoot, 'index.html'), '<!doctype html>');
  await writeFile(join(base, 'outside', 'secret.txt'), 'secret');
  await symlink(join(base, 'outside'), join(rendererRoot, 'linked'));
  assert.equal(await appAssetPath(rendererRoot, 'app://native-ai/index.html'), join(rendererRoot, 'index.html'));
  for (const url of [
    'app://native-ai/linked/secret.txt', 'app://native-ai/..%2Foutside%2Fsecret.txt', 'app://native-ai/',
    'app://native-ai/%E0%A4%A', 'app://native-ai/index.html%00', 'app://other/index.html',
  ]) assert.equal(await appAssetPath(rendererRoot, url), undefined, url);
});

test('BrowserWindow policy always isolates and sandboxes the renderer', () => {
  const policy = buildBrowserWindowSecurityPolicy('/opt/native-ai/preload.js', { development: true });
  assert.deepEqual(policy.webPreferences, {
    preload: '/opt/native-ai/preload.js',
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    webviewTag: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    experimentalFeatures: false,
    devTools: true,
  });
  assert.equal(Object.isFrozen(policy.webPreferences), true);
  assert.throws(() => buildBrowserWindowSecurityPolicy('relative/preload.js'), /absolute/);
});

test('production policy disables devtools and CSP has no inline/eval or remote execution sources', () => {
  const policy = buildBrowserWindowSecurityPolicy('/opt/native-ai/preload.js', { development: false });
  assert.equal(policy.webPreferences.devTools, false);

  const csp = buildContentSecurityPolicy();
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /frame-src 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|https?:\/\//);
});

test('navigation, popup, and permission decisions fail closed', () => {
  assert.equal(decideNavigation('app://native-ai/settings', 'app://native-ai'), 'allow');
  for (const url of [
    'https://native-ai.example/',
    'app://native-ai.attacker.example/',
    'app://user:secret@native-ai/settings',
    'file:///etc/passwd',
    'not a URL',
  ]) {
    assert.equal(decideNavigation(url, 'app://native-ai'), 'deny', url);
  }
  assert.deepEqual(decidePopup('https://example.com'), { action: 'deny' });
  assert.equal(decidePermission('notifications'), false);
  assert.equal(decidePermission('clipboard-read'), false);
});

test('fake provider can only run in an unpackaged development build with an explicit launch flag', () => {
  const enabled = fakeProviderStatus({
    buildFlavor: 'development',
    isPackaged: false,
    argv: ['native-ai', '--enable-fake-provider'],
  });
  assert.deepEqual(enabled, { enabled: true, label: 'FAKE PROVIDER — DEVELOPMENT ONLY' });

  for (const status of [
    fakeProviderStatus({ buildFlavor: 'production', isPackaged: false, argv: ['--enable-fake-provider'] }),
    fakeProviderStatus({ buildFlavor: 'production', isPackaged: true, argv: ['--enable-fake-provider'] }),
    fakeProviderStatus({ buildFlavor: 'development', isPackaged: true, argv: ['--enable-fake-provider'] }),
    fakeProviderStatus({ buildFlavor: 'development', isPackaged: false, argv: [] }),
  ]) {
    assert.deepEqual(status, { enabled: false });
  }
});
