import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { LocalDiagnostics, UpdateGate } from '../src/index.ts';

test('diagnostics redact secrets and rotate bounded local files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'native-ai-diagnostics-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const diagnostics = new LocalDiagnostics({ directory: dir, maxBytes: 180, maxFiles: 2 });
  for (let i = 0; i < 8; i++) {
    assert.equal((await diagnostics.append({
      level: 'info', event: 'test', at: `2026-09-19T00:00:0${i}.000Z`,
      fields: { authorization: 'Bearer secret', nested: { password: 'hidden' }, safe: `event-${i}` },
    })).ok, true);
  }
  const files = (await readdir(dir)).filter((name) => name.startsWith('diagnostics'));
  assert.ok(files.length <= 2);
  const text = (await Promise.all(files.map((name) => readFile(join(dir, name), 'utf8')))).join('');
  assert.doesNotMatch(text, /Bearer secret|hidden/);
  assert.match(text, /\[REDACTED\]/);

  assert.equal((await diagnostics.append({
    level: 'warn', event: 'oversized', at: '2026-09-19T00:01:00.000Z',
    fields: {
      prompt: 'private prompt', filePath: '/sensitive/project/file', outcome: 'private result',
      harmless: 'x'.repeat(10_000),
    },
  })).ok, true);
  const boundedFiles = (await readdir(dir)).filter((name) => name.startsWith('diagnostics'));
  assert.ok((await Promise.all(boundedFiles.map((name) => stat(join(dir, name))))).every((item) => item.size <= 180));
  const boundedText = (await Promise.all(boundedFiles.map((name) => readFile(join(dir, name), 'utf8')))).join('');
  assert.doesNotMatch(boundedText, /private prompt|sensitive|private result|x{100}/);
  const entries = await diagnostics.read();
  assert.ok(entries.length > 0);
  assert.ok(entries.every((entry) => !JSON.stringify(entry).includes('private prompt')));
  assert.deepEqual(entries.map(({ at }) => at), [...entries.map(({ at }) => at)].sort());
});

test('a torn diagnostics line hides neither the entries around it nor the next append', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'native-ai-diagnostics-torn-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const diagnostics = new LocalDiagnostics({ directory: dir });
  const entry = (event: string, second: number) => ({ level: 'info' as const, event, at: `2026-09-19T00:00:0${second}.000Z` });
  assert.equal((await diagnostics.append(entry('before', 1))).ok, true);
  await writeFile(join(dir, 'diagnostics.jsonl'), '{"level":"info","ev', { flag: 'a' });
  assert.equal((await diagnostics.append(entry('after', 2))).ok, true);

  assert.deepEqual((await diagnostics.read()).map(({ event }) => event), ['before', 'after']);
});

test('appends made together take turns within the bound, and a read waits for every earlier append', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'native-ai-diagnostics-serial-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = (second: number) =>
    ({ level: 'info' as const, event: `event-${second}`, at: `2026-09-19T00:00:0${second}.000Z` });
  const lineBytes = Buffer.byteLength(`${JSON.stringify(entry(0))}\n`);
  const diagnostics = new LocalDiagnostics({ directory: dir, maxBytes: 2 * lineBytes, maxFiles: 8 });
  const appends = Array.from({ length: 6 }, (_, second) => diagnostics.append(entry(second)));

  assert.deepEqual((await diagnostics.read()).map(({ event }) => event),
    ['event-0', 'event-1', 'event-2', 'event-3', 'event-4', 'event-5']);
  assert.ok((await Promise.all(appends)).every(({ ok }) => ok));
  const files = (await readdir(dir)).filter((name) => name.startsWith('diagnostics'));
  assert.deepEqual((await Promise.all(files.map((name) => stat(join(dir, name))))).map(({ size }) => size),
    files.map(() => 2 * lineBytes), 'each file holds two whole lines');
});

test('diagnostics make a directory others may access owner-only before writing in it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'native-ai-diagnostics-loose-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o755);
  const diagnostics = new LocalDiagnostics({ directory: dir });
  assert.equal((await diagnostics.append({ level: 'info', event: 'test', at: '2026-09-19T00:00:00.000Z' })).ok, true);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
});

test('diagnostic write failures expose a stable code rather than a filesystem path', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'native-ai-diagnostics-failure-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const blockedDirectory = join(dir, 'not-a-directory');
  await writeFile(blockedDirectory, 'occupied');
  const diagnostics = new LocalDiagnostics({ directory: blockedDirectory });
  assert.deepEqual(await diagnostics.append({
    level: 'error', event: 'test_failure', at: '2026-09-19T00:00:00.000Z',
  }), { ok: false, error: 'write_failed' });
});

test('updates remain staged while native turns or local jobs are active', () => {
  const gate = new UpdateGate();
  gate.offer('2.0.0');
  assert.deepEqual(gate.status(1, 0), { state: 'deferred', version: '2.0.0', reason: 'active native turns or local jobs' });
  assert.deepEqual(gate.status(0, 1), { state: 'deferred', version: '2.0.0', reason: 'active native turns or local jobs' });
  assert.deepEqual(gate.status(0, 0), { state: 'ready', version: '2.0.0' });
  assert.deepEqual(gate.beginInstall('2.0.0', 0, 0), { state: 'installing', version: '2.0.0' });
  assert.equal(gate.installing, true);
  assert.deepEqual(gate.status(0, 0), { state: 'installing', version: '2.0.0' });
  gate.offer('2.0.0');
  assert.equal(gate.installing, false);
  assert.deepEqual(gate.status(0, 0), { state: 'ready', version: '2.0.0' });
});
