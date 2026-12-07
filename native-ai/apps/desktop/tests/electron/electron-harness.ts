// Real Electron for the desktop app's main-process checks. ELECTRON_PATH names the Electron binary the lock file pins,
// unpacked from its verified release zip (see install-electron.mjs); without it each test skips with a NOT_RUN note.
// Electron runs headless, so no display is needed, and its main process is bundled as Forge bundles the app's.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'vite';

import { QUIT_INSPECTION_TIMEOUT_MS } from '../../main/lifecycle/electron-lifecycle.ts';

export const ELECTRON_PATH = process.env.ELECTRON_PATH;
/** Why these tests cannot run here, reported as NOT_RUN; false when an Electron binary is named and present. */
export const NOT_RUN = ELECTRON_PATH && existsSync(ELECTRON_PATH) ? false
  : 'NOT_RUN: ELECTRON_PATH names no Electron binary (unpack the pinned release with install-electron.mjs)';
export const DESKTOP_DIRECTORY = fileURLToPath(new URL('../../', import.meta.url));
const VITE = fileURLToPath(new URL('../../../../node_modules/vite/bin/vite.js', import.meta.url));
const EXTERNAL = ['electron', ...builtinModules, ...builtinModules.map((name) => `node:${name}`)];

/** The Electron version the lock file pins, which the binary under test must be. */
export function pinnedElectronVersion(): string {
  const lock = JSON.parse(readFileSync(join(DESKTOP_DIRECTORY, '../../package-lock.json'), 'utf8')) as {
    packages: Record<string, { version?: string }>;
  };
  return lock.packages['node_modules/electron']!.version!;
}

/** The coordinator utility bundle, built by the app's own utility build config into `outDirectory`. */
export function buildCoordinatorWorker(outDirectory: string): string {
  const result = spawnSync(process.execPath,
    [VITE, 'build', '--config', 'vite.worker.config.ts', '--outDir', outDirectory, '--logLevel', 'error'],
    { cwd: DESKTOP_DIRECTORY, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`the utility build failed: ${result.stderr}`);
  return join(outDirectory, 'coordinator-worker.cjs');
}

/** `entry`, relative to the desktop app, as one CommonJS main-process file in `outDirectory`, Electron external. */
export async function bundleMainProcess(entry: string, outDirectory: string, fileName: string): Promise<string> {
  await build({
    configFile: false, root: DESKTOP_DIRECTORY, logLevel: 'error',
    build: {
      outDir: outDirectory, emptyOutDir: false, minify: false,
      lib: { entry: join(DESKTOP_DIRECTORY, entry), formats: ['cjs'], fileName: () => fileName },
      rollupOptions: { external: EXTERNAL },
    },
  });
  return join(outDirectory, fileName);
}

/** Each step a main-process script reported, one JSON object per stdout line, and how Electron exited. */
export interface ElectronRun {
  steps: Array<Record<string, unknown> & { step: string }>;
  code: number | null;
  stderr: string;
}

/** Each step a main-process script reported on `stdout`, one JSON object per line. */
export function reportedSteps(stdout: string): ElectronRun['steps'] {
  return stdout.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
}

/**
 * Checks the utility scenario's run (utility-scenario.ts): the utility answered once, then, stopped, could not answer,
 * so the quit waited its bound, asked with the impact unknown, and closed without it, the utility ended.
 */
export function assertUtilityScenario(run: ElectronRun): void {
  const step = (name: string) => run.steps.find((reported) => reported.step === name);
  assert.equal(step('failed'), undefined, JSON.stringify(step('failed')));
  const answered = step('answered')?.impact as { localJobIds?: unknown; unobservedSessionIds?: unknown } | undefined;
  assert.deepEqual([answered?.localJobIds, answered?.unobservedSessionIds], [[], []], run.stderr);
  const quit = step('quit');
  assert.equal(quit?.impact, 'unknown', JSON.stringify(run.steps));
  assert.ok(Number(quit?.afterMs) >= QUIT_INSPECTION_TIMEOUT_MS, String(quit?.afterMs));
  assert.equal(step('quit_failed'), undefined, JSON.stringify(step('quit_failed')));
  const closed = step('closed');
  assert.equal(closed?.alive, false, `the stopped utility is still running: ${JSON.stringify(closed)}`);
  assert.equal(closed?.unavailable, 'coordinator utility process exited');
  assert.equal(run.code, 0, run.stderr);
}

/**
 * Runs `main` as Electron's main process, headless and without the setuid sandbox helper an unpacked zip lacks, with
 * Chromium's `switches`, ending it after `timeoutMs`.
 */
export function runElectron(
  main: string, env: Record<string, string>, timeoutMs: number, switches: readonly string[] = [],
): Promise<ElectronRun> {
  const headless = process.platform === 'linux' ? ['--ozone-platform=headless', '--no-sandbox'] : [];
  const child = spawn(ELECTRON_PATH!, [...headless, ...switches, main], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-8_000); });
  const timer = setTimeout(() => { child.kill('SIGKILL'); }, timeoutMs);
  return new Promise((resolve) => {
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ steps: reportedSteps(stdout), code, stderr });
    });
  });
}
