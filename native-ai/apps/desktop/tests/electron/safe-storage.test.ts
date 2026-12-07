// The credential store in real Electron. On macOS, under Chromium's mock keychain so nothing asks the user's keychain:
// the store's own write reads back. On Linux with no secret service, it refuses the only key on offer, Chromium's
// fixed one.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { NOT_RUN, bundleMainProcess, runElectron } from './electron-harness.ts';

test('under the mock keychain the credential store reads its own write back',
  { skip: process.platform !== 'darwin' ? 'NOT_RUN: the mock keychain is macOS\'s' : NOT_RUN, timeout: 120_000 },
  async (t) => {
    const space = await mkdtemp(join(tmpdir(), 'native-ai-electron-'));
    t.after(() => rm(space, { recursive: true, force: true }));
    const main = await bundleMainProcess('tests/electron/safe-storage-scenario.ts', join(space, 'build'),
      'safe-storage-scenario.cjs');
    const run = await runElectron(main, {
      HOME: space, PATH: process.env.PATH ?? '/usr/bin:/bin', NATIVE_AI_CHECK_USER_DATA: space,
    }, 60_000, ['--use-mock-keychain']);
    assert.deepEqual(run.steps, [
      { step: 'read_written', value: { bridge: 'written' } },
    ], run.stderr);
    assert.equal(run.code, 0, run.stderr);
  });

// With no secret service answering, Chromium's asynchronous encryption on Linux still reports itself available and
// encrypts under a fixed, publicly known key, whichever backend it selected: basic_text where it recognises no desktop,
// gnome_libsecret where it is told to use a keyring no session bus offers.
for (const [backend, switches] of [['basic_text', []], ['gnome_libsecret', ['--password-store=gnome-libsecret']]] as const) {
  test(`with no secret service on Linux (${backend}), the credential store saves nothing and reads nothing`,
    { skip: process.platform !== 'linux' ? 'NOT_RUN: Chromium\'s fixed-key fallback is Linux\'s' : NOT_RUN, timeout: 120_000 },
    async (t) => {
      const space = await mkdtemp(join(tmpdir(), 'native-ai-electron-'));
      t.after(() => rm(space, { recursive: true, force: true }));
      const main = await bundleMainProcess('tests/electron/fixed-key-scenario.ts', join(space, 'build'),
        'fixed-key-scenario.cjs');
      const run = await runElectron(main, {
        HOME: space, PATH: '/usr/bin:/bin', NATIVE_AI_CHECK_USER_DATA: space,
      }, 60_000, switches);
      const unavailable = 'OS-backed credential protection is unavailable';
      assert.deepEqual(run.steps, [
        { step: 'backend', backend },
        { step: 'save', refused: unavailable, written: false },
        { step: 'load', refused: unavailable },
      ], run.stderr);
      assert.equal(run.code, 0, run.stderr);
    });
}
