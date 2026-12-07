#!/usr/bin/env node
// Runs a command in a process group of its own and ends the whole group once it outlives its bound, naming what was
// still running, so no step can hang the gate. Exits with the command's code, or 124 when it was ended.
//
//   node validation/lib/bounded-run.mjs <seconds> <command> [args...]
import { execFileSync, spawn } from 'node:child_process';

const [seconds, ...command] = process.argv.slice(2);
if (!(Number(seconds) > 0) || command.length === 0) {
  process.stderr.write('usage: bounded-run.mjs <seconds> <command> [args...]\n');
  process.exit(2);
}
const child = spawn(command[0], command.slice(1), { stdio: 'inherit', detached: true });
let ended = false;
const timer = setTimeout(() => {
  ended = true;
  let running = '';
  try {
    running = execFileSync('ps', ['-ax', '-o', 'pgid=,command='], { encoding: 'utf8' }).split('\n')
      .filter((line) => line.trim().split(/\s+/)[0] === String(child.pid)).join('\n');
  } catch {}
  process.stderr.write(`\nStep exceeded ${seconds} s and was ended; still running:\n${running}\n`);
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
}, Number(seconds) * 1000);
child.on('exit', (code) => {
  clearTimeout(timer);
  process.exit(ended ? 124 : code ?? 1);
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    try { process.kill(-child.pid, signal); } catch {}
  });
}
