// The Node release a release build runs on is the one `.node-version` pins. A guide or the offline gate that states a
// Node requirement names that file, and no manifest or lockfile states one of its own, so no copy of the pin can
// disagree with it. The gate runs on the Node it finds and says which, beside the pinned one.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const ROOT = join(import.meta.dirname, '..', '..');
const read = (file) => readFileSync(join(ROOT, file), 'utf8');
/** The tracked files of that name: the root's own and every one under the product folder. */
const tracked = (name) => execFileSync('git', ['ls-files', '--', name, `native-ai/*${name}`], {
  cwd: ROOT, encoding: 'utf8',
}).split('\n').filter(Boolean);
/** A Node version or floor stated as a requirement: "Node 24+", "Node v25", "Node.js >= 24", ">=24", "24.0.0 or later". */
const VERSION_STATED = /\bNode(?:\.js)? *(?:>= *)?v?\d+(?:\.\d+)*\+?|>= *v?\d+|\bv?\d+\.\d+\.\d+ or later\b/i;

/** The offline gate run on `node` from the repository root, without a wrapping gate's report folder. */
const gate = (node) => {
  const env = { ...process.env, NATIVE_AI_NODE: node };
  delete env.OFFLINE_TEST_RESULTS_DIR;
  return spawnSync('bash', [join(ROOT, 'validation', 'run-offline.sh')], {
    cwd: ROOT, env, encoding: 'utf8', timeout: 60_000,
  });
};

test('.node-version names one Node release', () => {
  assert.match(read('.node-version'), /^\d+\.\d+\.\d+\n$/);
});

test('no published manifest or lockfile states a Node requirement of its own', () => {
  const manifests = tracked('package.json');
  assert.ok(manifests.includes('package.json') && manifests.includes('native-ai/package.json'), manifests.join(' '));
  for (const manifest of manifests) assert.equal(JSON.parse(read(manifest)).engines, undefined, manifest);
  const locks = tracked('package-lock.json');
  assert.ok(locks.includes('native-ai/package-lock.json'), locks.join(' '));
  for (const lock of locks) {
    for (const [name, entry] of Object.entries(JSON.parse(read(lock)).packages)) {
      if (!name.includes('node_modules/')) assert.equal(entry.engines, undefined, `${lock}: ${name || 'the root'}`);
    }
  }
});

test('each guide and the offline gate that state a Node requirement name .node-version and no version of their own',
  () => {
    for (const file of ['README.md', 'native-ai/README.md', 'validation/README.md', 'validation/run-offline.sh']) {
      const text = read(file);
      assert.match(text, /\.node-version/, file);
      assert.doesNotMatch(text, VERSION_STATED, file);
    }
  });

test('the offline gate refuses a Node that does not run before any step, pointing at .node-version and no version',
  () => {
    const result = gate(join(ROOT, 'validation', 'no-such-node'));
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '', 'no step ran');
    assert.match(result.stderr, /No working Node found; .*\.node-version/);
    assert.doesNotMatch(result.stderr, VERSION_STATED);
  });

test('the offline gate names the Node it runs on, and its version, beside the release .node-version pins', async (t) => {
  // A Node that runs and reports a version no release has, and fails every step, so the gate ends at its first.
  const dir = await mkdtemp(join(tmpdir(), 'node-pin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const node = join(dir, 'node');
  await writeFile(node, '#!/bin/sh\ncase "$1" in -e) exit 0 ;; --version) echo v0.0.1 ;; *) exit 3 ;; esac\n',
    { mode: 0o755 });
  const result = gate(node);
  assert.equal(result.status, 3, result.stderr);
  assert.equal(result.stdout.split('\n')[0], `Offline validation with ${node} (v0.0.1); release builds use Node ${
    read('.node-version').trim()}, which .node-version pins.`);
});
