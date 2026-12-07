// A stand-in for the `electron` module, loaded in its place by a resolve hook, so the main-process entry can run
// under node:test. It records each utility fork and each app call, becomes ready only when a test says so, and keeps
// its windows as plain objects.
import { EventEmitter } from 'node:events';

export const forks: Array<{ modulePath: string; options: { env?: Record<string, string> } }> = [];
export const paths: Record<string, string> = {};
/** Every call the main process made on `app`, in order, with its arguments. */
export const calls: unknown[][] = [];
/** Whether this launch gets the single-instance lock, and the call that makes the app ready. */
export const standIn = { singleInstance: true, ready: () => {} };
const ready = new Promise<void>((resolve) => { standIn.ready = resolve; });
const record = <A extends unknown[], R>(name: string, result: (...args: A) => R) =>
  (...args: A): R => { calls.push([name, ...args]); return result(...args); };

export const app = Object.assign(new EventEmitter(), {
  isPackaged: false,
  getVersion: () => '0.1.0',
  getPath: (name: string) => paths[name] ?? `/nonexistent/${name}`,
  setPath: record('setPath', (name: string, path: string) => { paths[name] = path; }),
  requestSingleInstanceLock: record('requestSingleInstanceLock', () => standIn.singleInstance),
  whenReady: record('whenReady', () => ready),
  quit: record('quit', () => {}),
  exit: record('exit', (_code?: number) => {}),
  setActivationPolicy: record('setActivationPolicy', (_policy: string) => {}),
  disableHardwareAcceleration: record('disableHardwareAcceleration', () => {}),
});

export const utilityProcess = {
  fork(modulePath: string, _args: string[], options: { env?: Record<string, string> }) {
    forks.push({ modulePath, options });
    return Object.assign(new EventEmitter(), { postMessage: () => {}, kill: () => true });
  },
};

/** A window as plain state: shown by `focus`, restored from `minimized`, and gone once `destroyed`. */
export class BrowserWindow extends EventEmitter {
  static readonly opened: BrowserWindow[] = [];
  static getAllWindows(): BrowserWindow[] { return BrowserWindow.opened.filter((window) => !window.destroyed); }
  readonly webContents = Object.assign(new EventEmitter(), { id: 1, send: () => {}, setWindowOpenHandler: () => {} });
  minimized = false;
  focused = false;
  destroyed = false;
  url: string | undefined;
  constructor() {
    super();
    BrowserWindow.opened.push(this);
  }
  async loadURL(url: string): Promise<void> { this.url = url; }
  isDestroyed(): boolean { return this.destroyed; }
  isMinimized(): boolean { return this.minimized; }
  restore(): void { this.minimized = false; }
  focus(): void { this.focused = true; }
}

export const autoUpdater = Object.assign(new EventEmitter(), { setFeedURL: () => {}, checkForUpdates: () => {} });
export const dialog = { showErrorBox: () => {}, showOpenDialog: async () => ({ canceled: true, filePaths: [] }) };
/** Each IPC handler the main process registered, with its channel, in order; a removal keeps the record. */
export const ipcHandlers: Array<[string, (event: unknown, value: unknown) => Promise<unknown>]> = [];
export const clipboard = { writeText: (_text: string) => {} };
export const ipcMain = {
  handle: (channel: string, handler: (event: unknown, value: unknown) => Promise<unknown>) => {
    ipcHandlers.push([channel, handler]);
  },
  removeHandler: () => {},
};
/** `fetch` answers with the URL it was asked for, so a protocol handler's choice of file can be read back. */
export const net = { isOnline: () => true, fetch: async (url: string) => new Response(url) };
export const powerMonitor = new EventEmitter();
export const powerSaveBlocker = { start: () => 0, stop: () => {}, isStarted: () => false };
/** Each scheme's handler, as the main process registered it. */
export const protocolHandlers: Record<string, (request: Request) => Promise<Response>> = {};
export const protocol = {
  registerSchemesAsPrivileged: () => {},
  handle: (scheme: string, handler: (request: Request) => Promise<Response>) => { protocolHandlers[scheme] = handler; },
};
export const safeStorage = {
  isAsyncEncryptionAvailable: async (): Promise<boolean> => false,
  encryptStringAsync: async (): Promise<Buffer> => { throw new Error('no OS encryption in tests'); },
  decryptStringAsync: async (): Promise<never> => { throw new Error('no OS encryption in tests'); },
};
export const session = {
  defaultSession: { setPermissionRequestHandler: () => {}, webRequest: { onHeadersReceived: () => {} } },
};
export const shell = { openExternal: async () => {}, showItemInFolder: () => {}, openPath: async () => '' };
