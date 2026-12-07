// The real-Electron utility scenario's own steps, run where no Electron binary is: its `electron` import resolves to
// the stand-in, whose utility, as Electron's, has no pid until it has spawned, so a scenario that reads the pid too
// early fails here. What Electron itself does stays utility.test.ts's to show.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertUtilityScenario, reportedSteps } from './electron-harness.ts';

const SCENARIO = fileURLToPath(new URL('./utility-scenario.ts', import.meta.url));
const UTILITY = fileURLToPath(new URL('./stand-in-utility.ts', import.meta.url));
const STAND_IN = new URL('./stand-in-electron.ts', import.meta.url).href;
/** A module hook resolving `electron` to the stand-in, loaded before the scenario. */
const RESOLVE_ELECTRON = `data:text/javascript,${encodeURIComponent(`import { registerHooks } from 'node:module';
registerHooks({ resolve: (specifier, context, next) => specifier === 'electron'
  ? { url: ${JSON.stringify(STAND_IN)}, shortCircuit: true } : next(specifier, context) });`)}`;

test('the utility scenario reads the pid of a utility that has spawned, stops it, and quits without it',
  { timeout: 60_000 }, async (t) => {
    const space = await mkdtemp(join(tmpdir(), 'native-ai-utility-scenario-'));
    t.after(() => rm(space, { recursive: true, force: true }));
    // A process group of its own, so the scenario and the utility it stops both end with the test.
    const child = spawn(process.execPath, ['--import', RESOLVE_ELECTRON, SCENARIO], {
      detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        HOME: space, PATH: process.env.PATH ?? '/usr/bin:/bin',
        NATIVE_AI_CHECK_WORKER: UTILITY, NATIVE_AI_CHECK_USER_DATA: join(space, 'user-data'),
      },
    });
    t.after(() => {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* the group has ended */ }
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-8_000); });
    const [code] = await once(child, 'close') as [number | null];
    assertUtilityScenario({ steps: reportedSteps(stdout), code, stderr });
  });
