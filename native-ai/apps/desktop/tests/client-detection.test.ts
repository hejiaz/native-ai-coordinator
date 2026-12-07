import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { minimalChildEnvironment } from '@native-ai/shared';
import {
  defaultClientDetectionEnvironment, detectOfficialClient, type ClientDetectionEnvironment,
} from '../main/providers/client-detection.ts';
import { readLoginShellPath, utilityEnvironment } from '../main/providers/login-shell-path.ts';
import { forks, paths } from './electron-stand-in.ts';

function environment(executables: string[], shellPath?: string): ClientDetectionEnvironment & { probed: string[] } {
  const probed: string[] = [];
  return {
    probed,
    home: '/Users/owner',
    loginShellPath: async () => shellPath,
    isExecutableFile: async (path) => { probed.push(path); return executables.includes(path); },
  };
}

const BUNDLED_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex';

test('a codex on the PATH or in a standard directory wins over the one bundled with the ChatGPT app', async () => {
  const onPath = environment([BUNDLED_CODEX, '/Users/owner/bin/codex'], '/usr/bin:/Users/owner/bin');
  assert.equal(await detectOfficialClient('openai', onPath), '/Users/owner/bin/codex');
  assert.equal(await detectOfficialClient('openai', environment([BUNDLED_CODEX, '/opt/homebrew/bin/codex'])),
    '/opt/homebrew/bin/codex');
});

test('the codex bundled with the ChatGPT app is looked for last, and found when it is the only one', async () => {
  const env = environment([BUNDLED_CODEX], '/usr/bin:/Users/owner/bin');
  assert.equal(await detectOfficialClient('openai', env), BUNDLED_CODEX);
  assert.equal(env.probed[0], '/usr/bin/codex');
  assert.equal(env.probed.at(-1), BUNDLED_CODEX);
});

test('a bare default name is found on the login-shell PATH before the standard directories', async () => {
  const env = environment(['/Users/owner/bin/claude', '/Users/owner/.local/bin/claude'], '/usr/bin:relative/bin:/Users/owner/bin');
  assert.equal(await detectOfficialClient('anthropic', env), '/Users/owner/bin/claude');
  assert.equal(env.probed.some((path) => path.startsWith('relative')), false);
});

test('without a login-shell PATH the standard install directories are searched', async () => {
  assert.equal(await detectOfficialClient('anthropic', environment(['/opt/homebrew/bin/claude'])), '/opt/homebrew/bin/claude');
  const failingShell = { ...environment(['/Users/owner/.local/bin/claude']), loginShellPath: async () => { throw new Error('no shell'); } };
  assert.equal(await detectOfficialClient('anthropic', failingShell), '/Users/owner/.local/bin/claude');
});

/**
 * A home holding an npm-style client (a script whose interpreter is found on PATH) in a directory that only the login
 * shell's profile adds to PATH, and that shell.
 */
async function loginShellHome(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'native-ai-login-path-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'claude'), '#!/usr/bin/env npm-style-node\n', { mode: 0o755 });
  await writeFile(join(bin, 'npm-style-node'), '#!/bin/sh\necho "client ran"\n', { mode: 0o755 });
  // Like zsh on macOS, the shell reads the profile that puts the client directory on PATH only as a login shell.
  const shell = join(home, 'login-shell');
  await writeFile(shell, [
    '#!/bin/sh',
    'for script; do :; done',
    `case "$1" in -*l*) echo "profile noise"; PATH="${bin}:/usr/bin:/bin";; esac`,
    'exec /bin/sh -c "$script"',
  ].join('\n'), { mode: 0o755 });
  return { home, bin, shell };
}

test('the utility and its children see the login shell\'s PATH', async (t) => {
  const { home, bin, shell } = await loginShellHome(t);
  const loginPath = await readLoginShellPath(shell);
  assert.equal(loginPath, `${bin}:/usr/bin:/bin`);

  // A Finder launch inherits launchd's PATH; the utility is forked with the login shell's instead.
  const launchd = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, NATIVE_AI_UNRELATED_SECRET: 'x' };
  const utility = utilityEnvironment(launchd, join(home, 'app-data'), loginPath);
  assert.deepEqual(utility, { PATH: loginPath, HOME: home, NATIVE_AI_USER_DATA_DIR: join(home, 'app-data') });
  // Its children inherit that PATH, so the client runs instead of exiting 127.
  const run = (environment: NodeJS.ProcessEnv) =>
    spawnSync(join(bin, 'claude'), { env: minimalChildEnvironment(environment) });
  assert.equal(run(utility).stdout.toString(), 'client ran\n');
  assert.equal(run(launchd).status, 127);
  // Detection searches the same PATH.
  const detected = await detectOfficialClient('anthropic', {
    home, loginShellPath: async () => loginPath, isExecutableFile: defaultClientDetectionEnvironment().isExecutableFile,
  });
  assert.equal(detected, join(bin, 'claude'));
  assert.equal(utilityEnvironment(launchd, join(home, 'app-data'), undefined).PATH, launchd.PATH);
});

test('the app forks its utility with the login shell\'s PATH', async (t) => {
  const { home, bin, shell } = await loginShellHome(t);
  const standIn = new URL('./electron-stand-in.ts', import.meta.url).href;
  registerHooks({
    resolve: (specifier, context, nextResolve) =>
      specifier === 'electron' ? { url: standIn, shortCircuit: true } : nextResolve(specifier, context),
  });
  // The values the bundler defines for the main-process entry, and the CommonJS directory it is built to run in.
  Object.assign(globalThis, {
    __dirname: home, MAIN_WINDOW_VITE_DEV_SERVER_URL: undefined, MAIN_WINDOW_VITE_NAME: 'main_window',
    NATIVE_AI_UPDATE_FEED_URL: '',
  });
  Object.assign(paths, { home, userData: join(home, 'app-data') });
  const inherited = process.env.SHELL;
  t.after(() => { if (inherited === undefined) delete process.env.SHELL; else process.env.SHELL = inherited; });
  process.env.SHELL = shell;

  const { createWindow } = await import('../main/electron-entry.ts');
  await createWindow();
  assert.equal(forks.length, 1);
  assert.equal(forks[0]!.options.env?.PATH, `${bin}:/usr/bin:/bin`);
  assert.equal(forks[0]!.options.env?.NATIVE_AI_USER_DATA_DIR, join(home, 'app-data'));
});

test('a provider with no installed client, or no official client at all, detects nothing', async () => {
  assert.equal(await detectOfficialClient('google', environment([])), undefined);
  const env = environment(['/Users/owner/.local/bin/grok']);
  assert.equal(await detectOfficialClient('xai', env), undefined);
  assert.deepEqual(env.probed, []);
});
