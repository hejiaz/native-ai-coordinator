// The real-Chrome harness, checked without a browser: Chrome runs headless unless NATIVE_AI_CHROME_HEADFUL=1 keeps its
// windows, and every test that needs those windows is NOT_RUN, naming the option, wherever it is not set.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { PROVIDER_HOSTS, chromeArguments, fixtureArguments, scratch } from './chrome/harness/chrome.js';
import { releaseAfter } from './chrome/harness/teardown.js';

const HARNESS = new URL('./chrome/harness/chrome.js', import.meta.url).href;
const FIXTURES = new URL('./chrome/harness/fixtures.js', import.meta.url).href;
const WINDOWED_TESTS = fileURLToPath(new URL('./chrome/windowed.test.js', import.meta.url));
const HEADFUL_REASON = 'NOT_RUN: set NATIVE_AI_CHROME_HEADFUL=1 to run Chrome with its windows (it needs a display)';
const CHROME_REASON = 'NOT_RUN: CHROME_PATH names no Chrome that can load an unpacked extension';

/**
 * This process's environment with the option as given (absent for undefined) and `chrome` as the Chrome (by default
 * one that exists), and without the test runner's own context, so a nested run reports as a run of its own.
 */
function environment(headful, chrome = process.execPath) {
  const { NATIVE_AI_CHROME_HEADFUL: _option, NODE_TEST_CONTEXT: _context, ...inherited } = process.env;
  const option = headful === undefined ? {} : { NATIVE_AI_CHROME_HEADFUL: headful };
  return { ...inherited, CHROME_PATH: chrome, ...option };
}

/**
 * Writes a Chrome at `file` that runs the CommonJS lines `start`, then answers each DevTools command on its pipe with
 * the result `answer` (the source of a function of the method) gives it.
 */
async function writeChrome(file, start, answer = '() => ({})') {
  await writeFile(file, [
    `#!${process.execPath}`,
    'const { Socket } = require(\'node:net\');',
    ...start,
    `const answer = ${answer};`,
    'const output = new Socket({ fd: 4, readable: false });',
    'let buffered = \'\';',
    'new Socket({ fd: 3, writable: false }).setEncoding(\'utf8\').on(\'data\', (chunk) => {',
    '  buffered += chunk;',
    '  for (let end = buffered.indexOf(\'\\0\'); end >= 0; end = buffered.indexOf(\'\\0\')) {',
    '    const { id, method } = JSON.parse(buffered.slice(0, end));',
    '    buffered = buffered.slice(end + 1);',
    '    output.write(`${JSON.stringify({ id, result: answer(method) })}\\0`);',
    '  }',
    '});',
    '',
  ].join('\n'), { mode: 0o755 });
}

/** Runs the windowed tests in `env`, and answers each test's outcome, directive and reason as TAP reports them. */
function windowedRun(env) {
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', WINDOWED_TESTS],
    { env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const reported = [...result.stdout.matchAll(/^(not ok|ok) \d+ - (.+?)(?: # (SKIP|TODO) (.*))?$/gm)];
  assert.ok(reported.length >= 2, result.stdout);
  return reported.map(([, outcome, name, directive, reason]) => ({ name, outcome, directive, reason }));
}

test('the windowed option drops --headless and changes no other argument', () => {
  const launch = { profile: '/tmp/nbc-1/profile', port: 4443, args: ['--restore-last-session'] };
  const headless = chromeArguments({ ...launch, headful: false });
  const windowed = chromeArguments({ ...launch, headful: true });
  assert.equal(headless.filter((argument) => argument.startsWith('--headless')).length, 1);
  assert.ok(headless.includes('--headless=new'));
  assert.deepEqual(windowed, headless.filter((argument) => argument !== '--headless=new'));
  for (const argument of ['--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
    '--user-data-dir=/tmp/nbc-1/profile', '--restore-last-session']) {
    assert.ok(windowed.includes(argument), argument);
  }
  assert.match(windowed.find((argument) => argument.startsWith('--host-resolver-rules=')),
    /MAP claude\.ai 127\.0\.0\.1:4443/, 'every provider host still resolves to the fixture server');
  assert.equal(windowed.at(-1), 'about:blank');
});

test('a Chrome on macOS keeps its passwords in a mock keychain, as its scratch home has no keychain to ask for', () => {
  const launch = { profile: '/tmp/nbc-1/profile', port: 4443, headful: false };
  for (const build of [chromeArguments, fixtureArguments]) {
    const mac = build({ ...launch, platform: 'darwin' });
    const linux = build({ ...launch, platform: 'linux' });
    assert.ok(mac.includes('--use-mock-keychain'), `${build.name}: ${mac.join(' ')}`);
    assert.deepEqual(mac.filter((argument) => argument !== '--use-mock-keychain'), linux,
      `${build.name}: no other argument changes`);
    assert.equal(linux.includes('--use-mock-keychain'), false, build.name);
  }
});

test('every Chrome on the fixture server runs headless unless windowed, with every provider host on its port, and ' +
  'the harness Chrome\'s arguments begin with exactly those', () => {
  for (const headful of [false, true]) {
    const launch = { profile: '/tmp/nbc-1/profile', port: 4443, headful, platform: 'linux' };
    const fixture = fixtureArguments(launch);
    assert.equal(fixture.includes('--headless=new'), !headful, fixture.join(' '));
    assert.ok(fixture.includes('--ignore-certificate-errors'), fixture.join(' '));
    const rules = fixture.find((argument) => argument.startsWith('--host-resolver-rules='));
    for (const host of PROVIDER_HOSTS) assert.ok(rules.includes(`MAP ${host} 127.0.0.1:4443`), `${host}: ${rules}`);
    assert.deepEqual(chromeArguments(launch).slice(0, fixture.length), fixture);
  }
});

test('the option is NATIVE_AI_CHROME_HEADFUL=1 exactly, and Chrome\'s arguments follow it by default', () => {
  const read = (headful) => spawnSync(process.execPath, ['--input-type=module', '-e',
    `const { HEADFUL, chromeArguments } = await import(${JSON.stringify(HARNESS)});
     const headless = chromeArguments({ profile: '/p', port: 1 }).includes('--headless=new');
     process.stdout.write(JSON.stringify([HEADFUL, headless]));`,
  ], { env: environment(headful), encoding: 'utf8' });
  for (const [headful, expected] of [['1', [true, false]], [undefined, [false, true]], ['0', [false, true]],
    ['true', [false, true]], ['', [false, true]]]) {
    const result = read(headful);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), expected, `NATIVE_AI_CHROME_HEADFUL=${headful}`);
  }
});

test('every Chrome the harness launches runs headless unless the option keeps its windows', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'nbh-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const chrome = join(base, 'chrome');
  const recorded = join(base, 'arguments.json');
  // A Chrome that records its arguments and answers each DevTools command on its pipe with an empty result.
  await writeChrome(chrome, [
    `require('node:fs').writeFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)));`,
  ]);
  const space = { home: base, profile: join(base, 'profile'), browsers: [] };
  for (const [headful, headless] of [['1', false], [undefined, true]]) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      `const { launchChrome } = await import(${JSON.stringify(HARNESS)});
       await (await launchChrome(${JSON.stringify(space)}, 4443)).kill();`,
    ], { env: environment(headful, chrome), encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const launched = JSON.parse(readFileSync(recorded, 'utf8'));
    assert.equal(launched.includes('--headless=new'), headless, `NATIVE_AI_CHROME_HEADFUL=${headful}: ${launched}`);
    assert.ok(launched.includes('--remote-debugging-pipe'), launched.join(' '));
  }
});

test('a Chrome the harness launches where the platform is macOS gets the mock keychain, and only there', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'nbh-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const chrome = join(base, 'chrome');
  const recorded = join(base, 'arguments.json');
  await writeChrome(chrome, [
    `require('node:fs').writeFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)));`,
  ]);
  const space = { home: base, profile: join(base, 'profile'), browsers: [] };
  const launched = (platform) => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      `Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });
       const { launchChrome } = await import(${JSON.stringify(HARNESS)});
       await (await launchChrome(${JSON.stringify(space)}, 4443)).kill();`,
    ], { env: environment(undefined, chrome), encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(readFileSync(recorded, 'utf8'));
  };
  const mac = launched('darwin');
  const linux = launched('linux');
  assert.ok(mac.includes('--use-mock-keychain'), mac.join(' '));
  assert.equal(linux.includes('--use-mock-keychain'), false, linux.join(' '));
  assert.deepEqual(mac.filter((argument) => argument !== '--use-mock-keychain'), linux, 'no other argument changes');
});

test('a page or content script that never comes is named with Chrome\'s last stderr and the latest requests of the ' +
  'fixture server serving its port, or with none once that server is released', async (t) => {
    const base = await mkdtemp(join(tmpdir(), 'nbh-'));
    t.after(() => rm(base, { recursive: true, force: true }));
    const chrome = join(base, 'chrome');
    // A Chrome that says why on stderr, shows one provider page and never runs the content script in it.
    await writeChrome(chrome, ['process.stderr.write(\'the fixture tab stalled: ERR_TIMED_OUT\\n\');'],
      `(method) => (method === 'Target.getTargets'
        ? { targetInfos: [{ targetId: 'page', type: 'page', url: 'https://chatgpt.com/' }] }
        : method === 'Target.attachToTarget' ? { sessionId: 'session' } : {})`);
    const space = { home: base, profile: join(base, 'profile'), browsers: [] };
    // One server takes 25 requests and serves on; another takes one and is released before its Chrome stalls.
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { get } from 'node:https';
       const { launchChrome } = await import(${JSON.stringify(HARNESS)});
       const { serveFixtures } = await import(${JSON.stringify(FIXTURES)});
       const take = (port, path) => new Promise((resolve, reject) => {
         get({ host: '127.0.0.1', port, path, headers: { host: 'chatgpt.com' }, rejectUnauthorized: false },
           (response) => { response.resume().on('end', resolve); }).on('error', reject);
       });
       const serving = [];
       const fixtures = await serveFixtures({ after: (release) => { serving.push(release); } });
       for (let request = 1; request <= 25; request += 1) await take(fixtures.port, '/c/' + request);
       const releasing = [];
       const released = await serveFixtures({ after: (release) => { releasing.push(release); } });
       await take(released.port, '/c/released');
       for (const release of releasing) await release();
       const browser = await launchChrome(${JSON.stringify(space)}, fixtures.port);
       const stale = await launchChrome(${JSON.stringify(space)}, released.port);
       const stalls = [[browser, 'https://chatgpt.com/'], [browser, 'https://claude.ai/new'],
         [stale, 'https://claude.ai/new']];
       const errors = await Promise.all(stalls.map(([on, url]) =>
         on.inContentScript(url, '1').then(() => 'answered', (error) => error.message)));
       await browser.kill();
       await stale.kill();
       for (const release of serving) await release();
       process.stdout.write(JSON.stringify({ errors, releasedPort: released.port }));`,
    ], { env: environment(undefined, chrome), encoding: 'utf8', timeout: 60_000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const { errors: [contentScript, load, stale], releasedPort } = JSON.parse(result.stdout);
    assert.match(contentScript, /timed out after 15000 ms waiting for the content script at https:\/\/chatgpt\.com\//);
    assert.match(load, /timed out after 15000 ms waiting for a page at https:\/\/claude\.ai\/new/);
    const latest = Array.from({ length: 20 }, (_, index) => `chatgpt.com/c/${index + 6}`).join(', ');
    for (const error of [contentScript, load]) {
      assert.ok(error.includes('the fixture tab stalled: ERR_TIMED_OUT'), `Chrome's stderr: ${error}`);
      assert.ok(error.includes(`the fixture server took 25 requests, the latest 20 at most: ${latest}\n`),
        `the fixture server's latest requests: ${error}`);
    }
    assert.match(stale, /timed out after 15000 ms waiting for a page at https:\/\/claude\.ai\/new/);
    assert.ok(stale.includes(`no fixture server serves port ${releasedPort}\n`), `a released server: ${stale}`);
    assert.equal(stale.includes('chatgpt.com/c/released'), false, `a released server's requests: ${stale}`);
  });

test('without the option, every windowed test is NOT_RUN and names the option, even with a Chrome to run', () => {
  for (const { name, outcome, directive, reason } of windowedRun(environment(undefined))) {
    assert.deepEqual([outcome, directive, reason], ['ok', 'SKIP', HEADFUL_REASON], name);
  }
});

test('with the option but no Chrome, every windowed test is NOT_RUN and names the missing Chrome', () => {
  for (const { name, outcome, directive, reason } of windowedRun(environment('1', '/nonexistent/chrome'))) {
    assert.deepEqual([outcome, directive, reason], ['ok', 'SKIP', CHROME_REASON], name);
  }
});


// A scratch owns the browsers it launched (scratch.browsers). Its teardown attempts every one of them even when an
// earlier kill rejects, still runs its other releases, and rethrows the first failure.
// Only fake browser objects are registered here: no Chrome executable, profile or native provider is started.
test('scratch teardown attempts every owned browser after earlier kills reject, retaining the first failure',
  { timeout: 10_000 }, async t => {
    const hooks = [], calls = [];
    const context = { after: hook => hooks.push(hook) };
    const space = await scratch(context);
    t.after(() => rm(space.base, { recursive: true, force: true }));
    const first = new Error('first fake browser refused to stop');
    const second = new Error('second fake browser refused to stop');
    space.browsers.push(
      { kill: async () => { calls.push('first browser'); throw first; } },
      { kill: async () => { calls.push('second browser'); throw second; } },
      { kill: async () => { calls.push('third browser'); } },
    );
    releaseAfter(context, () => { calls.push('later independent resource'); });

    await assert.rejects(hooks[0](), error => error === first, 'the original first failure must remain observable');
    assert.deepEqual(calls, ['first browser', 'second browser', 'third browser', 'later independent resource'],
      'a failed stop cannot abandon later owned browsers; independent releases must also still run');
    assert.equal(existsSync(space.base), false, 'no real child holds this fake scratch; it is removed before rethrow');
  });
