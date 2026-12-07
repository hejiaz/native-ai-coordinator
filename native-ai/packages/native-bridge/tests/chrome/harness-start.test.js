import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { startBridge } from './harness/bridge.js';
import { NOT_RUN, extensionCopy, scratch } from './harness/chrome.js';

test('the bridge waits for a starting extension to store its browser profile id before it reaches the profile',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    // A worker slow to store its id, as one starting under load is.
    const slow = await extensionCopy(join((await scratch(t)).base, 'slow'), async (folder) => {
      const file = join(folder, 'profile-identity.js');
      const source = await readFile(file, 'utf8');
      await writeFile(file, source.replace('await storage.set({ [STORAGE_KEY]: created });',
        'await new Promise((resolve) => setTimeout(resolve, 3_000));\n  await storage.set({ [STORAGE_KEY]: created });'));
    });
    const bridge = await startBridge(t, { extension: slow });
    assert.match(bridge.profileId, /^browser-profile:/);
  });
