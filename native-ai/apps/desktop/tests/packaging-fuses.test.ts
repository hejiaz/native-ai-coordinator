import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

import { FuseV1Options, FuseVersion } from '@electron/fuses';

const require = createRequire(import.meta.url);

test('packaging flips the Electron fuses that would let a local process run code as the app', () => {
  const { plugins } = require('../forge.config.cjs') as { plugins: Array<{ name: string; config: unknown }> };
  const fuses = plugins.filter((plugin) => plugin.name === '@electron-forge/plugin-fuses');
  assert.equal(fuses.length, 1);
  assert.deepEqual(fuses[0]?.config, {
    version: FuseVersion.V1,
    // Each of these otherwise runs arbitrary code with the app's identity and its safeStorage keychain entry.
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    // The app loads only its signed, integrity-checked app.asar.
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    [FuseV1Options.EnableCookieEncryption]: true,
    // Windows load app:// through the main-process protocol handler, so file:// pages need no extra privileges.
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
  });
});

test('fuses are flipped before the ad-hoc signature is applied', () => {
  const { hooks, plugins } = require('../forge.config.cjs') as {
    hooks: Record<string, unknown>; plugins: Array<{ name: string }>;
  };
  // plugin-fuses rewrites the Electron binary in packageAfterCopy; signing must stay in the later postPackage hook.
  assert.ok(plugins.some((plugin) => plugin.name === '@electron-forge/plugin-fuses'));
  assert.deepEqual(Object.keys(hooks), ['postPackage']);
});

test('the packaged app carries its own icon, built from the icon source beside it', async () => {
  const { existsSync, readFileSync } = await import('node:fs');
  const { packagerConfig } = require('../forge.config.cjs') as { packagerConfig: { icon?: string } };
  assert.ok(packagerConfig.icon, 'the packager is given an icon, not the default Electron one');
  // The packager appends the platform's extension to the path it is given.
  const icns = readFileSync(`${packagerConfig.icon}.icns`);
  assert.equal(icns.subarray(0, 4).toString('latin1'), 'icns');
  assert.ok(existsSync(`${packagerConfig.icon}.svg`), 'the icon keeps its source beside it');
});
