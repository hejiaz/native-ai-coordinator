import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, openSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { resolveExecutableIdentity } from '../main/security/executable-identity.ts';

test('an executable FIFO is refused without waiting on a writer', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'native-ai-executable-fifo-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fifo = join(dir, 'client');
  execFileSync('mkfifo', ['-m', '755', fifo]);
  const outcome = await Promise.race([
    resolveExecutableIdentity(fifo).then(() => 'accepted', () => 'refused'),
    delay(2_000, 'waiting'),
  ]);
  // A writer that opens and closes the FIFO releases an open still waiting on it.
  if (outcome === 'waiting') closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
  assert.equal(outcome, 'refused');
});
