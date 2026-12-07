import assert from 'node:assert/strict';
import test from 'node:test';

import { createRuntimeClose, type RuntimeCloseParts } from '../main/lifecycle/runtime-close.ts';

function fakeRuntime(overrides: {
  unavailable?: string;
  settle?: () => Promise<void>;
  internal?: () => Promise<never>;
  kill?: () => boolean;
} = {}) {
  const calls: string[] = [];
  const parts: RuntimeCloseParts = {
    updates: {
      close: () => { calls.push('updates.close'); },
      settle: async () => { calls.push('updates.settle'); await overrides.settle?.(); },
    },
    remote: { close: async () => { calls.push('remote.close'); } },
    utility: {
      unavailable: () => overrides.unavailable,
      internal: (async (request: { kind: string }) => {
        calls.push(request.kind);
        if (overrides.internal) return await overrides.internal();
        return undefined;
      }) as RuntimeCloseParts['utility']['internal'],
    },
    worker: { kill: () => { calls.push('kill'); return overrides.kill ? overrides.kill() : true; } },
  };
  return { calls, close: createRuntimeClose(parts) };
}

const never = () => new Promise<never>(() => {});

test('a responsive runtime settles update writes and stops jobs before the coordinator is killed, once', async () => {
  const runtime = fakeRuntime();
  await runtime.close({ unresponsive: false });
  assert.deepEqual(runtime.calls, ['updates.close', 'remote.close', 'updates.settle', 'shutdown_jobs', 'kill']);
  await runtime.close({ unresponsive: false });
  assert.equal(runtime.calls.length, 5);
});

test('an unresponsive coordinator is killed without waiting on its unanswered update write or job shutdown', { timeout: 2_000 }, async () => {
  const runtime = fakeRuntime({ settle: never, internal: never });
  await runtime.close({ unresponsive: true });
  assert.equal(runtime.calls.includes('shutdown_jobs'), false);
  assert.equal(runtime.calls.at(-1), 'kill');
});

test('a runtime that never started or already exited closes without a job shutdown or a live process', async () => {
  const runtime = fakeRuntime({ unavailable: 'coordinator utility process exited', kill: () => false });
  await runtime.close({ unresponsive: false });
  assert.equal(runtime.calls.includes('shutdown_jobs'), false);
});

test('a live coordinator that refuses to be killed fails the close, and the close can be retried', async () => {
  let accept = false;
  const runtime = fakeRuntime({ kill: () => accept });
  await assert.rejects(runtime.close({ unresponsive: false }), /did not accept shutdown/);
  accept = true;
  await runtime.close({ unresponsive: false });
  assert.equal(runtime.calls.filter((call) => call === 'kill').length, 2);
});
