import { serialQueue } from '@native-ai/shared';

import type {
  AnyDesktopEventEnvelope,
  CommandEnvelope,
  CommandName,
  CommandResults,
  ReadEnvelope,
  ReadName,
  ReadResults,
  RemoteControlSettingsInput,
  RemoteControlStatus,
} from '../../shared/contracts.ts';
import { REMOTE_MAX_DEVICES, remoteServeCommand } from '../../shared/contracts/remote.ts';
import type { DesktopServiceFacade } from '../ipc/dispatch-core.ts';
import { privateRoots, redactedMessage } from '../security/redacted-message.ts';
import { createRemoteDeviceAuthority, type RemoteDeviceAuthority, type RemoteDeviceRecord } from './auth.ts';
import { createRemoteServer, type RemoteServer, type RemoteServerOptions } from './server.ts';
import type { PublishPhoneAccess } from './tailscale.ts';
import { DEFAULT_REMOTE_SETTINGS, loadRemoteSettings, saveRemoteSettings, type RemoteControlSettings } from './settings.ts';

export interface RemoteControlOptions {
  /** Desktop-local state directory (Electron userData). */
  stateDir: string;
  /** The unwrapped privileged facade; the remote server reaches it only through the Drive tasks allowlist. */
  facade: DesktopServiceFacade;
  events: { subscribe(listener: (event: AnyDesktopEventEnvelope) => void): () => void };
  staticRoot?: string;
  /** Production uses the installed Tailscale app; offline fixtures provide their own publisher. */
  publish?: PublishPhoneAccess;
  createServer?(options: RemoteServerOptions): RemoteServer;
}

export interface RemoteControlRuntime {
  /** Desktop facade with remote-control settings handled locally and everything else forwarded unchanged. */
  facade: DesktopServiceFacade;
  ready: Promise<void>;
  close(): Promise<void>;
}

type State = Pick<RemoteControlStatus, 'state' | 'detail'>;

/**
 * Owns the opt-in remote listener lifecycle. Remote settings are desktop-local, are changed only through the
 * desktop window's IPC facade, and never through the remote surface itself.
 */
export function startRemoteControl(options: RemoteControlOptions): RemoteControlRuntime {
  const makeServer = options.createServer ?? createRemoteServer;
  let settings: RemoteControlSettings = DEFAULT_REMOTE_SETTINGS;
  let state: State = { state: 'stopped' };
  let server: RemoteServer | undefined;
  let closed = false;
  let withdraw: (() => Promise<void>) | undefined;
  const serialized = serialQueue();
  const roots = privateRoots(options.stateDir);

  const persist = async (next: RemoteControlSettings): Promise<void> => {
    await saveRemoteSettings(options.stateDir, next);
    settings = next;
  };

  const authority: RemoteDeviceAuthority = createRemoteDeviceAuthority({
    devices: () => settings.devices,
    // Any configure restarts the listener; a pairing accepted by the listener it replaced must not land in the
    // saved settings, which may now belong to another owner or host.
    addDevice: (record: RemoteDeviceRecord) => {
      const pairedThrough = server;
      return serialized(async () => {
        if (!pairedThrough || server !== pairedThrough) return false;
        await persist({ ...settings, revision: settings.revision + 1, devices: [...settings.devices, record] });
        return true;
      });
    },
  });

  const stop = async (): Promise<void> => {
    authority.cancelPairingCode();
    const current = server;
    server = undefined;
    state = { state: 'stopped' };
    const publication = withdraw;
    try { await current?.close(); } finally {
      await publication?.();
      withdraw = undefined;
    }
  };

  const apply = async (): Promise<void> => {
    const { enabled, port, tailnetHost } = settings.configuration;
    let candidate: RemoteServer | undefined;
    try {
      await stop();
      if (!enabled || closed) return;
      candidate = makeServer({
        config: () => {
          const { ownerLogin, tailnetHost } = settings.configuration;
          return { ownerLogin, tailnetHost };
        },
        service: options.facade,
        roots,
        devices: authority,
        subscribe: options.events.subscribe,
        staticRoot: options.staticRoot,
      });
      await candidate.listen(port);
      if (!options.publish) throw new Error('Phone access publishing is unavailable.');
      withdraw = await options.publish(port, tailnetHost);
      server = candidate;
      state = { state: 'running' };
    } catch (error) {
      await candidate?.close().catch(() => undefined);
      const detail = `Phone access could not start: ${redactedMessage(error, roots)}`;
      state = { state: 'failed', detail };
    }
  };

  const assertRevision = (expected: number): void => {
    if (expected !== settings.revision) throw new Error('remote control settings revision is stale; reload and retry');
  };

  const configure = (expected: number, input: RemoteControlSettingsInput) => serialized(async () => {
    assertRevision(expected);
    const { ownerLogin, tailnetHost } = settings.configuration;
    const identityChanged = input.ownerLogin !== ownerLogin || input.tailnetHost !== tailnetHost;
    await persist({
      revision: settings.revision + 1,
      configuration: input,
      // Devices were paired for one owner on one host; a different owner or host starts with none.
      devices: identityChanged ? [] : settings.devices,
    });
    await apply();
    return { acceptedRevision: settings.revision, ...state };
  });

  const revoke = (expected: number, deviceId: string) => serialized(async () => {
    assertRevision(expected);
    if (!settings.devices.some((device) => device.deviceId === deviceId)) throw new Error('remote device is not paired');
    await persist({
      ...settings, revision: settings.revision + 1, devices: settings.devices.filter((device) => device.deviceId !== deviceId),
    });
    server?.closeDeviceStreams(deviceId);
    return { acceptedRevision: settings.revision };
  });

  const status = (): RemoteControlStatus => ({
    revision: settings.revision,
    ...settings.configuration,
    ...state,
    serveCommand: remoteServeCommand(settings.configuration.port),
    devices: settings.devices.map(({ deviceId, label, pairedAt }) => ({ deviceId, label, pairedAt })),
  });

  const ready = serialized(async () => {
    try {
      settings = await loadRemoteSettings(options.stateDir);
    } catch {
      state = { state: 'failed', detail: 'remote control settings were unreadable; remote control stays disabled until saved again' };
      return;
    }
    await apply();
  });

  const facade: DesktopServiceFacade = {
    async command<K extends CommandName>(request: CommandEnvelope<K>): Promise<CommandResults[K]> {
      const envelope = request as CommandEnvelope<CommandName>;
      switch (envelope.command) {
        case 'configure_remote_control':
          return await configure(envelope.expectedRevision, (envelope as CommandEnvelope<'configure_remote_control'>).payload) as CommandResults[K];
        case 'create_remote_pairing_code':
          return await serialized(async () => {
            if (!server) throw new Error('remote control is not running');
            if (settings.devices.length >= REMOTE_MAX_DEVICES) {
              throw new Error('remote device limit reached; revoke a paired device before pairing another');
            }
            return authority.issuePairingCode();
          }) as CommandResults[K];
        case 'revoke_remote_device':
          return await revoke(envelope.expectedRevision, (envelope as CommandEnvelope<'revoke_remote_device'>).payload.deviceId) as CommandResults[K];
        default:
          return await options.facade.command(request);
      }
    },
    async read<K extends ReadName>(request: ReadEnvelope<K>): Promise<ReadResults[K]> {
      if (request.read !== 'remote_control') return await options.facade.read(request);
      await ready;
      return status() as ReadResults[K];
    },
  };

  return Object.freeze({
    facade: Object.freeze(facade),
    ready,
    close: () => {
      closed = true;
      return serialized(stop);
    },
  });
}
