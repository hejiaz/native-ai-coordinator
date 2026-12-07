import { execFile } from 'node:child_process';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

import { canonicalExecutable, isRecord, minimalChildEnvironment } from '@native-ai/shared';
import { remoteServeArguments } from '../../shared/contracts/remote.ts';

/** Publication belongs to Tailscale; the returned capability withdraws only this listener's matching route. */
export type PublishPhoneAccess = (port: number, host: string) => Promise<() => Promise<void>>;

interface TailscaleEnvironment {
  path?: string;
  executable(path: string): Promise<string>;
  run(file: string, args: readonly string[]): Promise<string>;
}

const run: TailscaleEnvironment['run'] = async (file, args) => {
  const { stdout } = await promisify(execFile)(file, [...args], {
    env: minimalChildEnvironment(process.env, { TAILSCALE_BE_CLI: '1' }), timeout: 15_000, maxBuffer: 1024 * 1024,
  });
  return stdout;
};

/** Finder need not have a shell alias or CLI integration installed for the bundled macOS executable. */
export function createTailscalePublisher(overrides: Partial<TailscaleEnvironment> = {}): PublishPhoneAccess {
  const environment = { path: process.env.PATH, executable: canonicalExecutable, run, ...overrides };
  return async (port, host) => {
    const candidates = ['/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      ...[...(environment.path ?? '').split(delimiter), '/opt/homebrew/bin', '/usr/local/bin']
        .filter(isAbsolute).map((directory) => join(directory, 'tailscale'))];
    let file: string | undefined;
    for (const candidate of new Set(candidates)) {
      try { file = await environment.executable(candidate); break; } catch { /* Try the next installed location. */ }
    }
    if (!file) throw new Error('Install Tailscale in Applications, open it and sign in, then try Turn on again.');
    const invoke = (args: readonly string[]) => environment.run(file!, args);
    const status = async (): Promise<Record<string, unknown>> => {
      const value: unknown = JSON.parse(await invoke(['serve', 'status', '--json']));
      if (!isRecord(value)) throw new Error('Tailscale did not report its Serve configuration.');
      return value;
    };
    const node: unknown = JSON.parse(await invoke(['status', '--json']));
    if (!isRecord(node) || node.BackendState !== 'Running') {
      throw new Error('Open Tailscale and connect this Mac, then try Turn on again.');
    }
    const self = node.Self;
    if (!isRecord(self) || typeof self.DNSName !== 'string' || self.DNSName.replace(/\.$/u, '') !== host) {
      throw new Error('The hostname does not match this Mac. Copy its MagicDNS name from Tailscale → Devices.');
    }
    const address = `${host}:443`;
    const args = remoteServeArguments(port);
    const target = args.at(-1)!;
    const ownRoute = (configuration: Record<string, unknown>): boolean => {
      const web = configuration.Web;
      const entry = isRecord(web) ? web[address] : undefined;
      const handlers = isRecord(entry) ? entry.Handlers : undefined;
      const root = isRecord(handlers) ? handlers['/'] : undefined;
      return isRecord(root) && root.Proxy === target;
    };
    const withdraw = async () => {
      if (!ownRoute(await status())) return;
      await invoke([...args, 'off']);
      if (ownRoute(await status())) throw new Error('Tailscale did not withdraw the phone connection; try Turn off again.');
    };
    const verifyPrivate = (configuration: Record<string, unknown>) => {
      if (configuration.Foreground !== undefined && (!isRecord(configuration.Foreground) ||
          Object.keys(configuration.Foreground).length > 0)) {
        throw new Error('Tailscale already serves another application. Its configuration was left unchanged.');
      }
      if (configuration.AllowFunnel !== undefined && (!isRecord(configuration.AllowFunnel) ||
          Object.values(configuration.AllowFunnel).some((enabled) => typeof enabled !== 'boolean'))) {
        throw new Error('Tailscale did not report a valid private Serve configuration.');
      }
      if (isRecord(configuration.AllowFunnel) && Object.values(configuration.AllowFunnel).some(Boolean)) {
        throw new Error('Tailscale Funnel is on. Turn it off in Tailscale before enabling private phone access.');
      }
      const web = configuration.Web;
      const tcp = configuration.TCP;
      const entries = web === undefined ? [] : isRecord(web) ? Object.entries(web) : undefined;
      const ports = tcp === undefined ? [] : isRecord(tcp) ? Object.entries(tcp) : undefined;
      const conflict = !entries || !ports || entries.some(([key, entry]) => key !== address || !isRecord(entry) ||
        !isRecord(entry.Handlers) || Object.keys(entry.Handlers).length !== 1 || !ownRoute(configuration)) ||
        ports.some(([key, entry]) => key !== '443' || !isRecord(entry) || entry.HTTPS !== true);
      if (conflict || (entries.length === 0 && ports.length > 0) || (entries.length > 0 && ports.length !== 1)) {
        throw new Error('Tailscale already serves another application. Its configuration was left unchanged.');
      }
    };
    const before = await status();
    verifyPrivate(before);
    if (ownRoute(before)) return withdraw;
    try {
      // No shell, reset, Funnel, or --yes: native Tailscale approvals stay with its owner.
      await invoke(args);
      const after = await status();
      verifyPrivate(after);
      if (!ownRoute(after)) throw new Error('Tailscale did not publish this phone listener.');
      return withdraw;
    } catch {
      await withdraw().catch(() => undefined);
      throw new Error('Tailscale setup could not complete. Check that Tailscale is connected and HTTPS is enabled ' +
        'in its admin console, then try Turn on again.');
    }
  };
}
