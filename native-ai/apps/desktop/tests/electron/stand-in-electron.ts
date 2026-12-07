// The part of Electron's main-process API the utility scenario uses, standing in for Electron where no Electron binary
// is: `utilityProcess.fork` runs the module as a Node child process with an IPC channel. As electron.d.ts gives a
// UtilityProcess's pid, the stand-in's is undefined until the process has spawned and once it has exited. It shows the
// scenario's own steps in order, never what Electron does: Electron's kill sends SIGTERM and ensures the process is
// reaped, where the stand-in ends it with SIGKILL, so how Electron ends a stopped utility stays the real run's to show.
import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';

export const app = {
  whenReady: (): Promise<void> => Promise.resolve(),
  /** Exits once stdout has taken every step reported before, which process.exit alone does not wait for. */
  exit: (code: number): void => { process.stdout.write('', () => { process.exit(code); }); },
};

export const utilityProcess = {
  fork(modulePath: string, args: string[], options: { env: Record<string, string> }) {
    const child = fork(modulePath, args, { env: options.env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    let running = false;
    const worker = Object.defineProperty(Object.assign(new EventEmitter(), {
      postMessage(message: object): void { child.send(message); },
      kill: (): boolean => child.kill('SIGKILL'),
    }), 'pid', { get: (): number | undefined => (running ? child.pid : undefined) });
    child.once('spawn', () => { running = true; worker.emit('spawn'); });
    child.on('message', (message) => { worker.emit('message', message); });
    child.once('exit', (code) => { worker.emit('exit', code); running = false; });
    // A scenario that ends early must not leave its utility running, stopped or not.
    process.once('exit', () => { if (running) child.kill('SIGKILL'); });
    return worker;
  },
};
