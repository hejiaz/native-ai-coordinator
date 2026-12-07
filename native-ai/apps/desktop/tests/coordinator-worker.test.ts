import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parse } from '@native-ai/shared';
import { RuntimeUnavailable } from '../shared/contracts/runtime.ts';

const workerUrl = pathToFileURL(fileURLToPath(new URL('../main/coordinator-worker.ts', import.meta.url))).href;

// Electron's utility parentPort delivers each message as a MessageEvent ({ data, ports }), never the bare value.
const electronParentPortHarness = `
const { EventEmitter } = await import('node:events');
const port = new EventEmitter();
port.postMessage = (message) => {
  process.stdout.write(JSON.stringify(message) + '\\n');
  if (message.id === 1) process.exit(0);
};
process.parentPort = port;
await import(process.env.WORKER_URL);
const deliver = (data) => port.emit('message', { data, ports: [] });
deliver({ kind: 'bootstrap', value: {
  fakeProviderEnabled: false,
  productionBridge: { status: 'failed', detail: 'no key in this test' },
  workspaceBridges: { status: 'ready', value: [] },
} });
deliver({ id: 1, kind: 'read', value: { requestId: 'worker-port-1', read: 'quit_impact', params: {} } });
setTimeout(() => process.exit(3), 10_000);
`;

/** Every message the worker posts over a data folder, until it answers the harness's read. */
async function workerMessages(userDataDir: string): Promise<Array<{
  id?: number; ok?: boolean; kind?: string; value?: { localJobIds?: unknown; unobservedSessionIds?: unknown };
}>> {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', electronParentPortHarness], {
    env: { ...process.env, NATIVE_AI_USER_DATA_DIR: userDataDir, WORKER_URL: workerUrl },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
  assert.equal(code, 0, `worker never answered the request: ${stdout}`);
  return stdout.trim().split('\n').map((line) => JSON.parse(line));
}

async function dataFolder(t: test.TestContext): Promise<string> {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-worker-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  return userDataDir;
}

test('the coordinator worker answers requests delivered as Electron parentPort message events', async (t) => {
  const reply = (await workerMessages(await dataFolder(t))).find((message) => message.id === 1);
  assert.equal(reply?.ok, true);
  assert.deepEqual(reply?.value?.localJobIds, []);
  assert.deepEqual(reply?.value?.unobservedSessionIds, []);
});

test('over a database an earlier build wrote, the worker posts that its runtime is unavailable for that reason',
  async (t) => {
    const userDataDir = await dataFolder(t);
    const earlier = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'));
    earlier.exec('CREATE TABLE tasks (task_id TEXT PRIMARY KEY)');
    earlier.close();
    const posted = (await workerMessages(userDataDir)).filter(({ kind }) => kind === 'runtime_unavailable');
    assert.equal(posted.length, 1);
    const { reason, detail } = parse(RuntimeUnavailable, posted[0], 'runtime_unavailable');
    assert.equal(reason, 'incompatible_database');
    assert.match(detail, /^incompatible coordinator database schema at .+; it was left unmodified\./);
  });
