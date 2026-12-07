// validation/macos-package.sh builds the macOS release on a Mac and checks what it built. Here it runs against
// stand-ins for npm, node, hdiutil, codesign and asar, which record each call, so its order and its refusals are tested
// on any system. It has not run on macOS from these tests.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const SCRIPT = join(import.meta.dirname, '..', 'macos-package.sh');
const APP = 'apps/desktop/out/Native AI Coordinator-darwin-arm64/Native AI Coordinator.app';
const DMG = 'apps/desktop/out/make/Native AI Coordinator-0.1.0-arm64.dmg';
const ZIP = 'apps/desktop/out/make/zip/darwin/arm64/Native AI Coordinator-darwin-arm64-0.1.0.zip';
const AD_HOC = ['Signature=adhoc', 'Info.plist entries=30', 'TeamIdentifier=not set'];
const MAKE = 'apps/desktop/out/make';
// Text the credential scan looks for, put together here so that this file holds none of it.
const CREDENTIALS = [`sk-${'a'.repeat(24)}`, ['ANTHROPIC', 'API', 'KEY=example'].join('_'),
  ['OPENAI', 'API', 'KEY=example'].join('_'), ['BEGIN', 'PRIVATE', 'KEY'].join(' ')];

/**
 * A checkout's layout holding the script, and stand-ins on PATH. `npm run make` leaves an app, a DMG and a ZIP as the
 * real build does; `failing` is the one npm call that fails, `mountedApp` what codesign answers for the app inside the
 * mounted DMG, `detach` what `hdiutil detach` answers, `details` the lines `codesign -dv` writes, `secret` text the
 * app.asar's extracted copy holds, and `bundleSecret` text a file of the bundle outside app.asar holds.
 */
async function setup(t, {
  system = 'Darwin', failing = '', mountedApp = 0, detach = 0, details = AD_HOC, secret = '', bundleSecret = '',
} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'macos-package-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nativeAi = join(root, 'native-ai');
  const bin = join(root, 'bin');
  const temp = join(root, 'tmp');
  const log = join(root, 'calls.log');
  for (const folder of [join(root, 'validation'), join(nativeAi, 'node_modules', '.bin'), bin, temp]) {
    await mkdir(folder, { recursive: true });
  }
  copyFileSync(SCRIPT, join(root, 'validation', 'macos-package.sh'));
  await writeFile(join(root, '.node-version'), '9.9.9\n');
  const standIn = (file, lines) => writeFile(file, ['#!/bin/sh', ...lines, ''].join('\n'), { mode: 0o755 });
  await standIn(join(bin, 'uname'), [`echo ${system}`]);
  await standIn(join(bin, 'npx'), [`echo "npx $*" >> '${log}'`]);
  await standIn(join(bin, 'npm'), [`echo "npm $*" >> '${log}'`, `[ "$*" = '${failing}' ] && exit 1`,
    '[ "$2" = make ] || exit 0',
    `mkdir -p '${APP}/Contents/MacOS' '${APP}/Contents/Resources' '${join(ZIP, '..')}'`,
    `printf '#!/bin/sh\\n' > '${APP}/Contents/MacOS/Native AI Coordinator'`,
    `chmod +x '${APP}/Contents/MacOS/Native AI Coordinator'`,
    `: > '${APP}/Contents/Resources/app.asar'; : > '${DMG}'; : > '${ZIP}'`,
    `printf '%s\\n' '${bundleSecret}' > '${APP}/Contents/Resources/notes.txt'`]);
  // node names its version; for a test run it records the environment it is given beside its arguments.
  await standIn(join(bin, 'node'), ['if [ "$1" = --version ]; then echo v0.0.1; exit 0; fi',
    `echo "node $* [sockets=$NATIVE_AI_REAL_HOME_SOCKETS`
    + ` app=$NATIVE_AI_PACKAGED_APP electron=$ELECTRON_PATH launch=$NATIVE_AI_LAUNCH_SERVICES]" >> '${log}'`]);
  // hdiutil mounts the image's app at the mount point it is given.
  await standIn(join(bin, 'hdiutil'), [`echo "hdiutil $*" >> '${log}'`, 'if [ "$1" = attach ]; then',
    '  while [ "$1" != -mountpoint ]; do shift; done; mkdir -p "$2/Native AI Coordinator.app"',
    `elif [ "$1" = detach ]; then exit ${detach}`, 'fi']);
  // codesign -dv writes its details on stderr a line at a time and goes on after the line a check matches; the pause
  // after each line lets a reader that stops at its match go first.
  await standIn(join(bin, 'codesign'), [`echo "codesign $*" >> '${log}'`, 'if [ "$1" = -dv ]; then',
    ...['Identifier=com.native-ai.coordinator', ...details].map((line) => `  echo '${line}' >&2; sleep 0.2`),
    '  exit 0', 'fi', `case "$*" in *native-ai-dmg*) exit ${mountedApp} ;; esac`]);
  await standIn(join(nativeAi, 'node_modules', '.bin', 'asar'), [`echo "asar $*" >> '${log}'`, 'mkdir -p "$3"',
    `printf '%s\\n' '${secret}' > "$3/main.js"`]);
  const run = () => spawnSync('bash', [join(root, 'validation', 'macos-package.sh')], {
    cwd: root, env: { PATH: `${bin}:/usr/bin:/bin`, TMPDIR: temp }, encoding: 'utf8', timeout: 60_000,
  });
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
  return { nativeAi, temp, run, calls };
}

test('it refuses anywhere but macOS, having run nothing', async (t) => {
  const { run, calls } = await setup(t, { system: 'Linux' });
  const result = run();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /This build needs macOS; this is Linux\./);
  assert.deepEqual(calls(), []);
});

test('it installs, checks the product, builds from an empty build folder, checks what it built, and names the DMG'
  + ' and ZIP', async (t) => {
  const { nativeAi, temp, run, calls } = await setup(t);
  // An earlier build, which the checks would otherwise take for this one.
  await mkdir(join(nativeAi, 'apps/desktop/out/make/Earlier.app'), { recursive: true });
  await writeFile(join(nativeAi, 'apps/desktop/out/make/earlier.dmg'), '');
  // The ad-hoc signature passes although codesign still writes after the line the check looks for.
  const result = run();
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  const work = /-mountpoint (\S+)\/native-ai-dmg /.exec(calls().join('\n'))?.[1];
  assert.ok(work?.startsWith(temp), calls().join('\n'));
  assert.deepEqual(calls(), [
    'npm ci --foreground-scripts',
    'npx install-electron',
    'npm run typecheck',
    'npm test',
    'npm run smoke',
    'npm run make --workspace @native-ai/desktop',
    `hdiutil attach -nobrowse -readonly -mountpoint ${work}/native-ai-dmg ${DMG}`,
    `codesign --verify --deep --strict --verbose=2 ${work}/native-ai-dmg/Native AI Coordinator.app`,
    `hdiutil detach ${work}/native-ai-dmg`,
    `codesign --verify --deep --strict --verbose=2 ${APP}`,
    `codesign -dv ${APP}`,
    `asar extract ${APP}/Contents/Resources/app.asar ${work}/native-ai-asar`,
    'node --test apps/desktop/tests/socket-path-matrix.test.ts [sockets=1 app= electron= launch=]',
    'node --test --test-concurrency=1 --test-timeout=300000 apps/desktop/tests/electron/*.test.ts [sockets='
      + ` app=${nativeAi}/${APP}/Contents/MacOS/Native AI Coordinator`
      + ` electron=${nativeAi}/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron launch=1]`,
  ]);
  assert.match(result.stdout, /^Building with Node v0\.0\.1; \.node-version pins 9\.9\.9\.$/m);
  assert.deepEqual(result.stdout.trim().split('\n').slice(-3).sort(),
    ['Built and checked:', `${nativeAi}/${DMG}`, `${nativeAi}/${ZIP}`].sort());
  assert.deepEqual(readdirSync(temp), [], 'its working folder is removed');
});

test('it stops at the first step that fails, naming it: a failing product check builds nothing and leaves no earlier'
  + ' build', async (t) => {
  const { nativeAi, run, calls } = await setup(t, { failing: 'test' });
  await mkdir(join(nativeAi, MAKE), { recursive: true });
  await writeFile(join(nativeAi, MAKE, 'earlier.dmg'), '');
  const result = run();
  assert.equal(result.status, 1);
  assert.equal(calls().at(-1), 'npm test');
  assert.equal(existsSync(join(nativeAi, 'apps/desktop/out')), false);
  assert.match(result.stderr, /^Failed: npm test$/m);
  assert.match(result.stderr, /^Stopped in "Verify product before packaging"\. No DMG or ZIP is left under /m);
});

test('the image is detached when the app inside it does not verify, nothing later runs, and the unchecked DMG and ZIP'
  + ' are removed', async (t) => {
  const { nativeAi, temp, run, calls } = await setup(t, { mountedApp: 1 });
  const result = run();
  assert.equal(result.status, 1);
  assert.deepEqual(calls().slice(-3).map((call) => call.split(' ').slice(0, 2).join(' ')),
    ['hdiutil attach', 'codesign --verify', 'hdiutil detach']);
  assert.equal(calls().filter((call) => call.startsWith('hdiutil detach')).length, 1);
  assert.deepEqual(readdirSync(temp), []);
  assert.match(result.stderr, /^Failed: codesign --verify --deep --strict --verbose=2 "\$mount\/Native AI Coordinator\.app"$/m);
  assert.match(result.stderr, /^Stopped in "Inspect packaged application and mountable DMG"\./m);
  assert.equal(existsSync(join(nativeAi, MAKE)), false);
  assert.equal(existsSync(join(nativeAi, APP)), true, 'the app stays, to be looked at');
});

test('an image that does not detach is named with where it is mounted, and its folder stays', async (t) => {
  const { nativeAi, temp, run, calls } = await setup(t, { detach: 1 });
  const result = run();
  assert.equal(result.status, 1);
  assert.deepEqual(calls().slice(-2).map((call) => call.split(' ').slice(0, 2).join(' ')),
    ['hdiutil detach', 'hdiutil detach'], 'detached once in its step and once more on the way out');
  const [work] = readdirSync(temp);
  assert.match(result.stderr, new RegExp(`^The image is still mounted at ${join(temp, work)}/native-ai-dmg\\.`, 'm'));
  assert.equal(existsSync(join(temp, work, 'native-ai-dmg', 'Native AI Coordinator.app')), true);
  assert.equal(existsSync(join(nativeAi, MAKE)), false);
});

test('a signature that is not ad hoc, or that names an authority, fails before the bundle is scanned', async (t) => {
  const { run, calls } = await setup(t, { details: ['Signature size=9000',
    'Authority=Developer ID Application: Someone (ABCDE12345)', 'Authority=Apple Root CA',
    'TeamIdentifier=ABCDE12345'] });
  const result = run();
  assert.notEqual(result.status, 0);
  assert.match(calls().at(-1), /^codesign -dv /);
  const signed = await setup(t, { details: ['Signature=adhoc', 'Authority=Developer ID Application: Someone'] });
  const refused = signed.run();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /signed by an identity; a release build is ad-hoc signed/);
  assert.match(signed.calls().at(-1), /^codesign -dv /);
  // Neither ad hoc nor naming an authority: the check for the ad-hoc line is what fails.
  const neither = await setup(t, { details: ['Signature size=9000', 'TeamIdentifier=not set'] });
  const unsigned = neither.run();
  assert.equal(unsigned.status, 1);
  assert.match(unsigned.stderr, /^Failed: grep -q 'Signature=adhoc'/m);
  assert.match(neither.calls().at(-1), /^codesign -dv /);
});

test('each kind of credential in the app.asar\'s extracted copy fails the build before any test of the packaged app',
  async (t) => {
    for (const secret of CREDENTIALS) {
      const { nativeAi, run, calls } = await setup(t, { secret });
      const result = run();
      assert.equal(result.status, 1, `${secret}: ${result.stdout}${result.stderr}`);
      assert.match(result.stdout, /native-ai-asar\/main\.js/);
      assert.match(result.stderr, /looks like a credential/);
      assert.match(calls().at(-1), /^asar extract /);
      assert.equal(existsSync(join(nativeAi, MAKE)), false);
    }
  });

test('a credential in a file of the bundle outside app.asar fails the build too', async (t) => {
  const { run, calls } = await setup(t, { bundleSecret: CREDENTIALS[1] });
  const result = run();
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /Contents\/Resources\/notes\.txt/);
  assert.doesNotMatch(result.stdout, /native-ai-asar/);
  assert.match(result.stderr, /looks like a credential/);
  assert.match(calls().at(-1), /^asar extract /);
});
