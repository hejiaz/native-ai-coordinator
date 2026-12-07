// The coordinator utility in real Electron: its parentPort delivers message events, its process is Electron's own
// utility process, and quitting must not wait on it once it stops answering.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  ELECTRON_PATH, NOT_RUN, assertUtilityScenario, buildCoordinatorWorker, bundleMainProcess, pinnedElectronVersion,
  runElectron,
} from './electron-harness.ts';

test('the Electron under test is the version the lock file pins', { skip: NOT_RUN }, () => {
  const result = spawnSync(ELECTRON_PATH!, ['-p', 'process.versions.electron'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8',
  });
  assert.equal(result.stdout.trim(), pinnedElectronVersion(), result.stderr);
});

test('the built utility answers in real Electron, and a quit asks without its report once it stops, then ends it',
  { skip: NOT_RUN, timeout: 180_000 }, async (t) => {
    const space = await mkdtemp(join(tmpdir(), 'native-ai-electron-'));
    t.after(() => rm(space, { recursive: true, force: true }));
    const out = join(space, 'build');
    const worker = buildCoordinatorWorker(out);
    const main = await bundleMainProcess('tests/electron/utility-scenario.ts', out, 'utility-scenario.cjs');
    const run = await runElectron(main, {
      HOME: space, PATH: process.env.PATH ?? '/usr/bin:/bin',
      NATIVE_AI_CHECK_WORKER: worker, NATIVE_AI_CHECK_USER_DATA: join(space, 'user-data'),
    }, 120_000);
    assertUtilityScenario(run);
  });

test('real Electron declines app quit in native-host mode, relays afterward, and exits when its browser pipe closes',
  { skip: NOT_RUN, timeout: 30_000 }, async (t) => {
    // Keep the isolated home short enough for macOS's Unix socket path limit.
    const space = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'nhq-'));
    t.after(() => rm(space, { recursive: true, force: true }));
    const main = await bundleMainProcess('tests/electron/utility-scenario.ts', join(space, 'build'), 'native-host-quit.cjs');
    const run = await runElectron(main, {
      HOME: space, PATH: process.env.PATH ?? '/usr/bin:/bin',
      NATIVE_AI_CHECK_USER_DATA: join(space, 'data'), NATIVE_AI_CHECK_NATIVE_HOST_QUIT: '1',
    }, 15_000);
    assert.equal(run.steps.find(({ step }) => step === 'failed'), undefined, JSON.stringify(run));
    assert.deepEqual(run.steps.find(({ step }) => step === 'application_quit'),
      { step: 'application_quit', cancelled: true }, JSON.stringify(run));
    assert.deepEqual(run.steps.find(({ step }) => step === 'after_application_quit'),
      { step: 'after_application_quit', result: { status: 'ok', value: 'still connected' } }, JSON.stringify(run));
    assert.ok(run.steps.some(({ step }) => step === 'browser_pipe_ending'), JSON.stringify(run));
    assert.equal(run.code, 0, JSON.stringify(run));
  });
