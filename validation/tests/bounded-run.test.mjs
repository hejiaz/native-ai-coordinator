import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';

const runner = join(import.meta.dirname, '..', 'lib', 'bounded-run.mjs');
const run = (...args) => spawnSync(process.execPath, [runner, ...args], { encoding: 'utf8', timeout: 30_000 });

test('a step that finishes within its bound keeps its own exit code', () => {
  assert.equal(run('10', process.execPath, '-e', 'process.exit(0)').status, 0);
  assert.equal(run('10', process.execPath, '-e', 'process.exit(3)').status, 3);
});

test('a step that outlives its bound is ended with every process it started, naming what was still running', () => {
  // The step starts a child that would keep its process group alive forever, as a leaked handle does.
  const marker = `bounded-run-${process.pid}-${Date.now()}`;
  const step = `require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000) // ${marker}'],
    { stdio: 'ignore' }); setInterval(() => {}, 1000);`;
  const started = Date.now();
  const result = run('1', process.execPath, '-e', step);
  assert.equal(result.status, 124);
  assert.ok(Date.now() - started < 10_000, 'the step is ended near its bound');
  assert.match(result.stderr, /Step exceeded 1 s and was ended; still running:/);
  assert.match(result.stderr, /setInterval/);
  const left = spawnSync('ps', ['-ax', '-o', 'command='], { encoding: 'utf8' }).stdout;
  assert.equal(left.includes(marker), false, 'no process the step started is left running');
});
