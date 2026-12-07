import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createTailscalePublisher } from '../main/remote/tailscale.ts';

const HOST = 'studio.tail1234.ts.net';
const PORT = 47615;
const TARGET = `http://127.0.0.1:${PORT}`;
const own = () => ({ TCP: { '443': { HTTPS: true } },
  Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: TARGET } } } } });

function fixture(initial: object = {}) {
  let config = structuredClone(initial);
  const calls: string[][] = [];
  const files: string[] = [];
  const publish = createTailscalePublisher({ path: '/not-on-PATH', executable: async (path) => {
    assert.equal(path, '/Applications/Tailscale.app/Contents/MacOS/Tailscale');
    return path;
  }, run: async (file, args) => {
    files.push(file); calls.push([...args]);
    if (args[0] === 'status') return JSON.stringify({ BackendState: 'Running', Self: { DNSName: HOST + '.' } });
    if (args[1] === 'status') return JSON.stringify(config);
    config = args.at(-1) === 'off' ? {} : own();
    return '';
  } });
  return { publish, calls, files, config: () => config, replace(value: object) { config = value; } };
}

test('the installed macOS app publishes privately without a PATH entry, verifies it, and withdraws its exact route',
  async () => {
    const f = fixture(); const withdraw = await f.publish(PORT, HOST);
    assert.deepEqual(f.calls, [['status', '--json'], ['serve', 'status', '--json'],
      ['serve', '--bg', '--https=443', '--set-path=/', TARGET], ['serve', 'status', '--json']]);
    assert.deepEqual(f.config(), own());
    await withdraw();
    assert.deepEqual(f.calls.at(-2), ['serve', '--bg', '--https=443', '--set-path=/', TARGET, 'off']);
    assert.deepEqual(f.calls.at(-1), ['serve', 'status', '--json']);
    assert.deepEqual(f.config(), {});
    assert.ok(f.files.every(file => file === '/Applications/Tailscale.app/Contents/MacOS/Tailscale'));
  });

for (const [name, config] of [
  ['another root target', { TCP: { '443': { HTTPS: true } }, Web: { [`${HOST}:443`]: {
    Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } } } }],
  ['another path beside this app', { ...own(), Web: { [`${HOST}:443`]: {
    Handlers: { '/': { Proxy: TARGET }, '/other': { Proxy: 'http://127.0.0.1:9999' } } } } }],
  ['another HTTPS port', { ...own(), TCP: { '443': { HTTPS: true }, '8443': { HTTPS: true } } }],
  ['foreground Serve or Funnel', { Foreground: { session: { ...own(),
    AllowFunnel: { [`${HOST}:443`]: true } } } }],
  ['public Funnel', { ...own(), AllowFunnel: { [`${HOST}:443`]: true } }],
  ['missing HTTPS listener', { Web: own().Web }],
] as const) {
  test(`${name} is refused before any configuration change`, async () => {
    const f = fixture(config);
    await assert.rejects(f.publish(PORT, HOST), /Tailscale/);
    assert.deepEqual(f.calls, [['status', '--json'], ['serve', 'status', '--json']]);
    assert.deepEqual(f.config(), config);
  });
}

test('an existing matching route is reused, and a replacement by another app is never withdrawn', async () => {
  const f = fixture(own()); const withdraw = await f.publish(PORT, HOST);
  assert.equal(f.calls.length, 2, 'no mutation of a matching route');
  const replacement = { Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } } } };
  f.replace(replacement); await withdraw();
  assert.deepEqual(f.config(), replacement);
  assert.deepEqual(f.calls.at(-1), ['serve', 'status', '--json']);
});

test('an incorrect hostname is refused before publication', async () => {
  const f = fixture(); await assert.rejects(f.publish(PORT, 'other.tail1234.ts.net'), /does not match this Mac/);
  assert.deepEqual(f.calls, [['status', '--json']]);
});

test('a failed native command reports an actionable setup error and never reports success', async () => {
  const publish = createTailscalePublisher({ executable: async path => path, run: async (_file, args) => {
    if (args[0] === 'status') return JSON.stringify({ BackendState: 'Running', Self: { DNSName: HOST } });
    if (args[1] === 'status') return '{}';
    throw new Error('HTTPS requires native approval');
  } });
  await assert.rejects(publish(PORT, HOST), /HTTPS is enabled.*admin console/);
});

test('a shell-free invocation forces CLI mode for the bundled macOS executable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tailscale CLI ')); t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'Tailscale'); const state = join(root, 'config.json');
  await writeFile(state, '{}');
  await writeFile(file, `#!${process.execPath}\nconst fs=require('node:fs');
    if(process.env.TAILSCALE_BE_CLI!=='1')process.exit(250);
    const args=process.argv.slice(2), path=${JSON.stringify(state)};
    if(args[0]==='status')console.log(JSON.stringify({BackendState:'Running',Self:{DNSName:${JSON.stringify(HOST)}}}));
    else if(args[1]==='status')console.log(fs.readFileSync(path,'utf8'));
    else fs.writeFileSync(path,JSON.stringify(args.at(-1)==='off'?{}:${JSON.stringify(own())}));\n`, { mode: 0o700 });
  const publish = createTailscalePublisher({ path: '', executable: async () => file });
  const withdraw = await publish(PORT, HOST); assert.deepEqual(JSON.parse(await readFile(state, 'utf8')), own());
  await withdraw(); assert.deepEqual(JSON.parse(await readFile(state, 'utf8')), {});
});

test('missing CLI and disconnected Tailscale are actionable failures without publication', async () => {
  const missing = createTailscalePublisher({ executable: async () => { throw new Error('missing'); },
    run: async () => { assert.fail('must not run a missing executable'); } });
  await assert.rejects(missing(PORT, HOST), /Install Tailscale in Applications/);
  const disconnected = createTailscalePublisher({ executable: async file => file, run: async (_file, args) => {
    assert.deepEqual(args, ['status', '--json']);
    return JSON.stringify({ BackendState: 'NeedsLogin' });
  } });
  await assert.rejects(disconnected(PORT, HOST), /Open Tailscale and connect/);
});

test('a command that exits successfully without publishing is not accepted', async () => {
  const publish = createTailscalePublisher({ executable: async file => file, run: async (_file, args) =>
    args[0] === 'status' ? JSON.stringify({ BackendState: 'Running', Self: { DNSName: HOST } }) : '{}' });
  await assert.rejects(publish(PORT, HOST), /setup could not complete/);
});

test('shutdown withdraws its claimed route if Funnel was enabled later, without invoking Funnel or reset', async () => {
  const f = fixture(); const withdraw = await f.publish(PORT, HOST);
  f.replace({ ...own(), AllowFunnel: { [`${HOST}:443`]: true } });
  await withdraw();
  assert.deepEqual(f.calls.at(-2), ['serve', '--bg', '--https=443', '--set-path=/', TARGET, 'off']);
  assert.ok(f.calls.every(args => !args.includes('funnel') && !args.includes('reset') && !args.includes('--yes')));
});
