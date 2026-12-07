/**
 * Source that, run first in a native host's process, stops it `ms` between binding each socket and listening on it, as
 * the scheduler can stop a host there under load: the socket's file exists, and nothing accepts on it yet. Node binds a
 * Unix socket and then listens on it in one call; the stall goes between the two.
 */
export function stallAfterBind(ms: number): string {
  return [
    'const { Pipe } = process.binding(\'pipe_wrap\');',
    'const listen = Pipe.prototype.listen;',
    'Pipe.prototype.listen = function (...args) {',
    `  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${Number(ms)});`,
    '  return listen.apply(this, args);',
    '};',
  ].join('\n');
}
