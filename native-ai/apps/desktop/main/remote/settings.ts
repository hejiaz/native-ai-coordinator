import { join } from 'node:path';

import { atomicWritePrivate, int, list, parse, parseStrict, readOwnerOnlyFile, record, v } from '@native-ai/shared';

import { COMMAND_PAYLOADS } from '../../shared/contracts/commands.ts';
import { REMOTE_DEFAULT_PORT, REMOTE_MAX_DEVICES } from '../../shared/contracts/remote.ts';
import { RemoteDevice } from './auth.ts';

/** Desktop-local remote-control state. It holds device secret digests only, never a secret or pairing code. */
const RemoteControlSettings = record({
  revision: int(0),
  /** What the owner last saved, as the configure command accepts it. */
  configuration: COMMAND_PAYLOADS.configure_remote_control,
  devices: v.pipe(list(RemoteDevice, { maxItems: REMOTE_MAX_DEVICES }), v.check((devices) =>
    new Set(devices.map(({ deviceId }) => deviceId)).size === devices.length, 'must not repeat a device')),
});
export type RemoteControlSettings = v.InferOutput<typeof RemoteControlSettings>;

export const REMOTE_SETTINGS_FILE = 'remote-control.json';

export const DEFAULT_REMOTE_SETTINGS: Readonly<RemoteControlSettings> = Object.freeze({
  revision: 0,
  configuration: { enabled: false, port: REMOTE_DEFAULT_PORT, ownerLogin: '', tailnetHost: '' },
  devices: [],
});

/** The saved settings, read only from an owner-only regular file; none saved yet reads as the defaults. */
export async function loadRemoteSettings(stateDir: string): Promise<RemoteControlSettings> {
  let text: string;
  try {
    text = await readOwnerOnlyFile(join(stateDir, REMOTE_SETTINGS_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return DEFAULT_REMOTE_SETTINGS;
    throw error;
  }
  return parse(RemoteControlSettings, parseStrict(text), 'remote control settings');
}

export async function saveRemoteSettings(stateDir: string, settings: RemoteControlSettings): Promise<void> {
  await atomicWritePrivate(join(stateDir, REMOTE_SETTINGS_FILE), `${JSON.stringify(settings, null, 2)}\n`);
}
