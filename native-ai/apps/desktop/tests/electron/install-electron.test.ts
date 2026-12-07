// The real-Electron tests' binary is unpacked only from the release the lock file pins, checked by its SHA-256.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { pinnedElectronVersion } from './electron-harness.ts';

const INSTALL = fileURLToPath(new URL('./install-electron.mjs', import.meta.url));
const CHECKSUMS = new URL('../../../../node_modules/electron/checksums.json', import.meta.url);

test('a zip that is not the pinned Electron, by name or by bytes, is refused and nothing is unpacked', async (t) => {
  const space = await mkdtemp(join(tmpdir(), 'native-ai-install-electron-'));
  t.after(() => rm(space, { recursive: true, force: true }));
  const install = (zip: string) => spawnSync(process.execPath, [INSTALL, zip, join(space, 'electron')],
    { encoding: 'utf8' });
  const version = pinnedElectronVersion();
  const forged = join(space, `electron-v${version}-linux-x64.zip`);
  await writeFile(forged, 'not the release');
  const other = join(space, 'electron-v1.0.0-linux-x64.zip');
  await writeFile(other, 'another release');
  // The pinned release also lists its chromedriver's checksum: that zip is refused by its name, before its bytes.
  const chromedriver = join(space, `chromedriver-v${version}-linux-x64.zip`);
  await writeFile(chromedriver, 'the release\'s chromedriver');
  assert.ok(JSON.parse(readFileSync(CHECKSUMS, 'utf8'))[`chromedriver-v${version}-linux-x64.zip`]);
  const notPinnedElectron = new RegExp(`is not a release zip of the pinned Electron ${version.replaceAll('.', '\\.')}`);
  for (const [zip, reason] of [
    [forged, /has SHA-256 [0-9a-f]{64}; the pinned release has [0-9a-f]{64}/],
    [other, notPinnedElectron],
    [chromedriver, notPinnedElectron],
  ] as const) {
    const result = install(zip);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, reason);
    assert.equal(existsSync(join(space, 'electron')), false);
  }
});
