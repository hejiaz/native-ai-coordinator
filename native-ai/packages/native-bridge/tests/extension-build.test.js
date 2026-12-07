import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

import { extensionFilesDigest, publishExtension, publishedExtensionBuild } from '../src/extension-files.ts';

const SOURCE = new URL('../extension/', import.meta.url);
const PROFILE = 'browser-profile:12345678-1234-4234-8234-123456789012';

async function builds(t) {
  const root = await mkdtemp('/tmp/nb-build-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundled = join(root, 'bundled');
  await cp(SOURCE, bundled, { recursive: true });
  const old = join(root, 'old');
  const current = join(root, 'current');
  const oldBuild = await publishExtension(bundled, old);
  // Only an imported module changes; the worker entry point stays the same.
  await appendFile(join(bundled, 'background-tab.js'), '\n// next build\n');
  const currentBuild = await publishExtension(bundled, current);
  assert.notEqual(oldBuild, currentBuild);
  return { bundled, old, current, oldBuild, currentBuild };
}

/** Replay Chrome's two independent inputs: its executing module graph and the manifest its API reports. */
async function helloFrom(code, manifest) {
  let resolveHello;
  const hello = new Promise((resolve) => { resolveHello = resolve; });
  const storage = { get: async () => ({ nativeAiBrowserProfileId: PROFILE }), set: async () => {} };
  globalThis.chrome = {
    runtime: {
      id: 'test-extension', getManifest: () => manifest,
      connectNative: () => ({
        onMessage: { addListener: () => {} }, onDisconnect: { addListener: () => {} },
        postMessage: resolveHello,
      }),
    },
    storage: { local: storage, session: storage }, tabs: {},
  };
  try {
    await import(pathToFileURL(join(code, 'background.js')).href);
    return await hello;
  } finally {
    delete globalThis.chrome;
  }
}

test('cached worker code reports its own build when Chrome reports the newer manifest', async (t) => {
  const { old, current, oldBuild } = await builds(t);
  // Chrome can run old worker modules from its ScriptCache beside a newly loaded manifest. This models those two
  // inputs, not Chrome's cache-retention mechanism.
  const manifest = JSON.parse(await readFile(join(current, 'manifest.json'), 'utf8'));
  assert.equal((await helloFrom(old, manifest)).build, oldBuild,
    'the existing host build check must see stale executing code, not accept the new manifest as its identity');
});

test('new worker code beside the old manifest names its own build and the manifest version Chrome runs', async (t) => {
  const { old, current, currentBuild } = await builds(t);
  // After an app update Chrome can keep the previous manifest while the worker runs the new files (owner validation,
  // 2026-11-23). This models those two inputs, not how Chrome came to keep the manifest.
  const manifest = JSON.parse(await readFile(join(old, 'manifest.json'), 'utf8'));
  const hello = await helloFrom(current, manifest);
  assert.equal(hello.build, currentBuild);
  assert.equal(hello.version, manifest.version, 'the host can see the manifest is not the one it published');
});

test('the published code and host name the same build without changing the source manifest', async (t) => {
  const { bundled, current, currentBuild } = await builds(t);
  const manifest = JSON.parse(await readFile(join(current, 'manifest.json'), 'utf8'));
  assert.equal((await helloFrom(current, manifest)).build, currentBuild);
  assert.equal(await publishedExtensionBuild(current), currentBuild);
  const sourceManifest = JSON.parse(await readFile(join(bundled, 'manifest.json'), 'utf8'));
  const { version: _publishedVersion, background: publishedBackground, ...publishedFields } = manifest;
  const { version: _sourceVersion, background: sourceBackground, ...sourceFields } = sourceManifest;
  assert.deepEqual(publishedFields, sourceFields);
  const { service_worker: _publishedWorker, ...publishedBackgroundFields } = publishedBackground;
  const { service_worker: _sourceWorker, ...sourceBackgroundFields } = sourceBackground;
  assert.deepEqual(publishedBackgroundFields, sourceBackgroundFields);
  assert.equal(await extensionFilesDigest(current), currentBuild,
    'the generated build stamp is excluded from the files it names');
  const inode = (await stat(current)).ino;
  await publishExtension(bundled, current);
  assert.equal((await stat(current)).ino, inode, 'an unchanged build does not republish');
});

test('an unpublished worker does not claim a build from a manifest supplied by Chrome', async (t) => {
  const root = await mkdtemp('/tmp/nb-unbuilt-');
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(SOURCE, root, { recursive: true });
  const manifest = { manifest_version: 3, version: '0.1.0', version_name: 'not-this-code' };
  assert.equal((await helloFrom(root, manifest)).build, undefined);
});

test('publication repairs changed or missing files even when their old build stamp still matches', async (t) => {
  const { bundled, current, currentBuild } = await builds(t);
  const module = 'background-tab.js';
  const expected = await readFile(join(bundled, module), 'utf8');
  await writeFile(join(current, module), '// stale publication\n');
  assert.equal(await publishedExtensionBuild(current), currentBuild);
  await publishExtension(bundled, current);
  assert.ok(await readFile(join(current, module), 'utf8') === expected, 'changed module must be repaired');
  await rm(join(current, module));
  await publishExtension(bundled, current);
  assert.equal(await readFile(join(current, module), 'utf8'), expected);
  assert.equal(await publishedExtensionBuild(current), currentBuild);
});

test('changed code changes Chrome registration version; the full digest remains the running identity', async (t) => {
  const { bundled, old, current, oldBuild, currentBuild } = await builds(t);
  const oldManifest = JSON.parse(await readFile(join(old, 'manifest.json'), 'utf8'));
  const currentManifest = JSON.parse(await readFile(join(current, 'manifest.json'), 'utf8'));
  assert.notEqual(currentManifest.version, oldManifest.version,
    'an imported-module update must also update the version Chrome uses for its worker registration');
  for (const manifest of [oldManifest, currentManifest]) {
    const components = manifest.version.split('.');
    assert.equal(components.length, 4);
    assert.ok(components.every((part) => /^(0|[1-9][0-9]*)$/.test(part) && Number(part) <= 65535));
    assert.ok(components.some((part) => Number(part) !== 0));
    assert.equal(manifest.version_name, undefined);
  }
  assert.equal((await helloFrom(old, currentManifest)).build, oldBuild);
  assert.equal((await helloFrom(current, currentManifest)).build, currentBuild);
  assert.equal(await extensionFilesDigest(current), currentBuild);
  const source = JSON.parse(await readFile(join(bundled, 'manifest.json'), 'utf8'));
  await writeFile(join(bundled, 'manifest.json'), JSON.stringify({ ...source, version: '9.9.9' }));
  assert.equal(await extensionFilesDigest(bundled), currentBuild, 'generated version has no independent authority');
  await writeFile(join(current, 'manifest.json'), JSON.stringify({ ...currentManifest, version: '9.9.9' }));
  await publishExtension(bundled, current);
  assert.equal(JSON.parse(await readFile(join(current, 'manifest.json'), 'utf8')).version, currentManifest.version);
});

test('an import-only update changes the worker registration URL without another build authority', async (t) => {
  const { bundled, old, current, oldBuild, currentBuild } = await builds(t);
  const sourceBytes = await readFile(join(bundled, 'manifest.json'), 'utf8');
  assert.equal(sourceBytes, await readFile(new URL('manifest.json', SOURCE), 'utf8'),
    'publication must not rewrite the bundled source manifest');
  const source = JSON.parse(sourceBytes);
  const previous = JSON.parse(await readFile(join(old, 'manifest.json'), 'utf8'));
  const published = JSON.parse(await readFile(join(current, 'manifest.json'), 'utf8'));
  assert.equal(previous.background.service_worker, `${source.background.service_worker}?build=${oldBuild}`);
  assert.equal(published.background.service_worker, `${source.background.service_worker}?build=${currentBuild}`);
  assert.notEqual(published.background.service_worker, previous.background.service_worker,
    'a surviving old registration must not match the new build by script URL');

  const tampered = { ...published, background: {
    ...published.background, service_worker: previous.background.service_worker,
  } };
  await writeFile(join(current, 'manifest.json'), JSON.stringify(tampered));
  assert.equal(await extensionFilesDigest(current), currentBuild,
    'the generated URL build parameter is derived, not a source fact');
  await publishExtension(bundled, current);
  assert.equal(JSON.parse(await readFile(join(current, 'manifest.json'), 'utf8')).background.service_worker,
    published.background.service_worker, 'publication repairs a stale URL even when source bytes still match');
  assert.equal(await readFile(join(bundled, 'manifest.json'), 'utf8'), sourceBytes);

  await writeFile(join(bundled, 'manifest.json'), JSON.stringify({ ...source, background: {
    ...source.background, service_worker: 'another-worker.js',
  } }));
  assert.notEqual(await extensionFilesDigest(bundled), currentBuild,
    'the source worker path remains part of the build identity');
});

test('a published build is never the digest of its source files alone, so a reload attempted for that digest is not '
  + 'reused', async (t) => {
  const root = await mkdtemp('/tmp/nb-source-digest-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundled = join(root, 'bundled');
  const published = join(root, 'published');
  await mkdir(bundled);
  const source = { manifest_version: 3, version: '0.1.0',
    background: { service_worker: 'background.js', type: 'module' } };
  const worker = 'export {};\n';
  await writeFile(join(bundled, 'background.js'), worker);
  await writeFile(join(bundled, 'manifest.json'), JSON.stringify(source));
  // The digest of these two source files without the manifest version, as a publisher that puts no build in the worker
  // URL would compute it. It is fixture data, not another production digest or browser-cache reproduction.
  const { version: _version, ...sourceOnlyManifest } = source;
  const sourceOnlyHash = createHash('sha256');
  for (const [path, text] of [['background.js', worker], ['manifest.json', JSON.stringify(sourceOnlyManifest)]]) {
    const bytes = Buffer.from(text);
    sourceOnlyHash.update(`${path}\0${bytes.length}\0`).update(bytes);
  }
  const alreadyAttemptedBuild = sourceOnlyHash.digest('hex');
  const build = await publishExtension(bundled, published);
  assert.notEqual(build, alreadyAttemptedBuild,
    'a worker that remembers a failed reload for the source-only digest must receive a genuinely new reload target');
  const manifest = JSON.parse(await readFile(join(published, 'manifest.json'), 'utf8'));
  assert.equal(manifest.background.service_worker, `background.js?build=${build}`);
  assert.equal(await publishedExtensionBuild(published), build);
  assert.equal(await extensionFilesDigest(published), build);
});
