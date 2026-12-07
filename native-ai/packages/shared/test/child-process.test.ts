import assert from 'node:assert/strict';
import test from 'node:test';

import { jsonObjectLines, superviseChild } from '../src/index.ts';

const NODE = process.execPath;
const options = { cwd: process.cwd(), env: process.env };

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Waits until `pid` is gone (an orphan is reaped a moment after its group is killed), or `ms` passed. */
async function gone(pid: number, ms = 3_000): Promise<boolean> {
  for (const started = Date.now(); Date.now() - started < ms;) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !alive(pid);
}

/** A shell that starts a background `sleep`, prints its pid, then runs `rest`. */
const withGrandchild = (rest: string) => ['-c', `sleep 30 & echo "$!"; ${rest}`];

test('a character split across two writes arrives whole', async () => {
  const script = [
    'process.stdout.write(Buffer.from([0xe4, 0xb8]));',
    'setTimeout(() => process.stdout.write(Buffer.concat([Buffer.from([0xad]), Buffer.from("文")])), 100);',
  ].join('');
  const seen: string[] = [];
  const kept = await superviseChild(NODE, ['-e', script], options).done;
  assert.equal(kept.stdout, '中文');
  await superviseChild(NODE, ['-e', script], { ...options, onText: (_stream, text) => { seen.push(text); } }).done;
  assert.equal(seen.join(''), '中文');
  assert.ok(seen.every((text) => !text.includes('�')), JSON.stringify(seen));
});

test('cancel ends the whole process group, not only the direct child', async () => {
  const abort = new AbortController();
  let grandchild = 0;
  const run = superviseChild('/bin/sh', withGrandchild('sleep 30'), {
    ...options, signal: abort.signal, killGraceMs: 2_000,
    onText: (_stream, text) => { grandchild ||= Number.parseInt(text, 10); },
  });
  for (let polls = 0; !grandchild; polls++) {
    assert.ok(polls < 200, 'the shell reports its background child');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const started = Date.now();
  abort.abort();
  const result = await run.done;
  assert.equal(result.aborted, true);
  assert.ok(Date.now() - started < 2_000, 'the run settles at the cancel, not when the group dies of old age');
  assert.equal(await gone(grandchild), true, 'the background child went with its group');
});

test('SIGKILL follows SIGTERM exactly once, after the grace, however often terminate is asked', async (t) => {
  const kill = t.mock.method(process, 'kill');
  const run = superviseChild(NODE, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], {
    ...options, killGraceMs: 300,
  });
  await run.started;
  await new Promise((resolve) => setTimeout(resolve, 200));
  const started = Date.now();
  run.terminate();
  run.terminate();
  await new Promise((resolve) => setTimeout(resolve, 100));
  run.terminate();
  const result = await run.done;
  assert.ok(Date.now() - started >= 300, 'the child keeps its grace');
  assert.equal(result.signal, 'SIGKILL');
  const signals = kill.mock.calls.map(({ arguments: [pid, signal] }) => `${pid}:${String(signal)}`);
  assert.deepEqual(signals, [`${-run.pid!}:SIGTERM`, `${-run.pid!}:SIGKILL`]);
});

test('a run settles when its child exits, though a descendant still holds the output pipe', async () => {
  let grandchild = 0;
  const started = Date.now();
  const result = await superviseChild('/bin/sh', withGrandchild('echo done'), {
    ...options, onText: (_stream, text) => { grandchild ||= Number.parseInt(text, 10); },
  }).done;
  assert.ok(Date.now() - started < 5_000, `settled after ${Date.now() - started} ms`);
  assert.equal(result.code, 0);
  process.kill(grandchild, 'SIGKILL');
});

test('a run past its output cap is terminated and keeps no more than it was allowed', async () => {
  const flood = 'setInterval(() => process.stdout.write("x".repeat(65536)), 1)';
  const result = await superviseChild(NODE, ['-e', flood], { ...options, maxOutputBytes: 64 * 1024 }).done;
  assert.equal(result.truncated, true);
  assert.ok(result.stdout.length <= 64 * 1024, String(result.stdout.length));
});

test('a JSON line reader passes on each line that holds an object, whole and in order, and skips every other line',
  () => {
    const read: Record<string, unknown>[] = [];
    const lines = jsonObjectLines((object) => { read.push({ ...object }); });
    // A line that parses to another JSON value reaches no reader, which would throw asking `null` for a field.
    for (const text of ['{"a":', '1}\nnull\n[1,2]\n7\n"text"\ntrue\n', 'not json\n\n  {"b" : 2} \r\n{"c":3}']) {
      lines.write(text);
    }
    assert.deepEqual(read, [{ a: 1 }, { b: 2 }]);
    lines.end();
    assert.deepEqual(read, [{ a: 1 }, { b: 2 }, { c: 3 }], 'the last line, without its newline, is passed on at end');
    lines.end();
    assert.equal(read.length, 3, 'each line is passed on once');
  });
