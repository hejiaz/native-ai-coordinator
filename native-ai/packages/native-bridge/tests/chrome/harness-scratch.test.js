import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { scratch, until } from './harness/chrome.js';

/** Writes a new file into the profile every millisecond for 2 s, then marks at `done` that it has stopped. */
const WRITER = `
const { writeFileSync } = require('node:fs');
const [profile, done] = process.argv.slice(1);
const pause = new Int32Array(new SharedArrayBuffer(4));
for (let n = 0, end = Date.now() + 2_000; Date.now() < end; n += 1) {
  try { writeFileSync(profile + '/written-' + n, ''); } catch {}
  Atomics.wait(pause, 0, 0, 1);
}
writeFileSync(done, '');
`;
/** A browser that starts the writer as its child, then runs until it is killed. */
const BROWSER = `
const { spawn } = require('node:child_process');
spawn(process.execPath, ['-e', ${JSON.stringify(WRITER)}, ...process.argv.slice(1)], { stdio: 'ignore' });
setInterval(() => {}, 60_000);
`;

test('a scratch directory is removed only once every process its killed browser started has stopped',
  { timeout: 60_000 }, async (t) => {
    const outside = await mkdtemp(join(tmpdir(), 'nbc-done-'));
    const done = join(outside, 'done');
    const teardown = [];
    const space = await scratch({ after: (hook) => { teardown.push(hook); } });
    t.after(async () => {
      await until(() => existsSync(done), 10_000, 'the writer to stop');
      await rm(space.base, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    });
    await mkdir(space.profile);
    // Chrome's renderers and services go on writing into the profile until they notice their browser was killed.
    const browser = spawn(process.execPath, ['-e', BROWSER, space.profile, done], { stdio: 'ignore' });
    const exited = new Promise((resolve) => { browser.once('exit', resolve); });
    space.browsers.push({ kill: () => { browser.kill('SIGKILL'); return exited; } });
    await until(() => existsSync(join(space.profile, 'written-0')), 10_000, 'the writer to start');

    for (const hook of teardown) await hook();
    assert.ok(existsSync(done), 'the writer had stopped before its profile was removed');
    assert.equal(existsSync(space.base), false);
  });

// Teardown reads every process's command line to find those naming the scratch directory. On a busy host those command
// lines can run past execFile's default 1 MiB of output ("stdout maxBuffer length exceeded"). Twelve idle processes
// with 100,000-character arguments put the table past it on any host.
test('a scratch directory is removed while the host\'s processes show more than 1 MiB of command lines',
  { timeout: 60_000 }, async (t) => {
    const filler = 'x'.repeat(100_000);
    const idle = Array.from({ length: 12 }, () =>
      spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)', filler], { stdio: 'ignore' }));
    t.after(() => { for (const child of idle) child.kill('SIGKILL'); });
    await Promise.all(idle.map((child) => new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    })));
    const teardown = [];
    const space = await scratch({ after: (hook) => { teardown.push(hook); } });
    t.after(() => rm(space.base, { recursive: true, force: true }));
    await mkdir(space.profile);

    for (const hook of teardown) await hook();
    assert.equal(existsSync(space.base), false);
  });

/**
 * A test file whose browser fails to stop at teardown, with a fixture server and the server of a host the test plays
 * open beside its scratch directory.
 */
const FAILING_TEARDOWN = `
import { test } from 'node:test';
import { scratch } from ${JSON.stringify(new URL('./harness/chrome.js', import.meta.url).href)};
import { serveFixtures } from ${JSON.stringify(new URL('./harness/fixtures.js', import.meta.url).href)};
import { relayHost } from ${JSON.stringify(new URL('./harness/host-relay.js', import.meta.url).href)};
test('a browser that will not stop', async (t) => {
  const space = await scratch(t);
  await serveFixtures(t);
  await relayHost(t, space);
  console.log('scratch-base=' + space.base);
  space.browsers.push({ kill: async () => { throw new Error('the browser would not stop'); } });
});
`;

test('a teardown that fails fails its test, and still releases every resource, so its file exits',
  { timeout: 60_000 }, async () => {
    // It runs as a file of its own, reporting as one, not to this runner.
    const { NODE_TEST_CONTEXT: _, ...env } = process.env;
    const child = spawn(process.execPath, ['--input-type=module', '-e', FAILING_TEARDOWN],
      { stdio: ['ignore', 'pipe', 'pipe'], env });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const exited = new Promise((resolve) => { child.once('exit', resolve); });
    // The bound's timer does not hold this file open once the child has exited.
    const code = await Promise.race([exited, delay(20_000, 'still running after 20 s', { ref: false })]);
    if (typeof code === 'string') child.kill('SIGKILL');
    assert.equal(code, 1, `the file exits with its test failed:\n${output}`);
    assert.match(output, /the browser would not stop/);
    const base = /scratch-base=(\S+)/.exec(output)?.[1];
    assert.ok(base, output);
    assert.equal(existsSync(base), false, 'its scratch directory was removed');
  });
