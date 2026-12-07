import type { RemoteControlSettingsInput } from '../../shared/contracts.ts';
import type { ControllerRuntime } from './runtime.ts';
import type { DesktopAppController } from './types.ts';

type RemoteActions = Pick<DesktopAppController,
  'loadRemoteControl' | 'configureRemoteControl' | 'turnOffRemoteControl' | 'createRemotePairingCode' |
  'pollRemotePairing' | 'revokeRemoteDevice'>;

/** Desktop-only remote-control settings; none of these commands are reachable from the remote surface. */
export function remoteActions(runtime: ControllerRuntime): RemoteActions {
  const { operation, read, command, update } = runtime;
  const revision = (): number => runtime.state().remoteControl?.revision ?? 0;
  const reload = async (): Promise<void> => { update({ remoteControl: await read('remote_control', {}) }); };
  let devicesAtIssue = 0;
  const configure = async (input: RemoteControlSettingsInput): Promise<void> => {
    const result = await command('configure_remote_control', revision(), input);
    await reload();
    update({
      remotePairing: undefined,
      notice: result.state === 'running' ? 'Remote control is listening on this computer only.'
        : result.state === 'failed' ? result.detail ?? 'Remote control could not start.' : 'Remote control is off.',
    });
  };
  return {
    loadRemoteControl: () => operation(reload),
    configureRemoteControl: (input: RemoteControlSettingsInput) => operation(() => configure(input)),
    // Sends the saved identity: an unsaved draft must neither block shutdown nor, as a new owner or host, unpair devices.
    turnOffRemoteControl: () => operation(async () => {
      const saved = runtime.state().remoteControl;
      if (!saved) throw new Error('Remote control settings are unavailable.');
      await configure({ enabled: false, port: saved.port, ownerLogin: saved.ownerLogin, tailnetHost: saved.tailnetHost });
    }),
    createRemotePairingCode: () => operation(async () => {
      const pairing = await command('create_remote_pairing_code', revision(), {});
      devicesAtIssue = runtime.state().remoteControl?.devices.length ?? 0;
      update({ remotePairing: pairing });
    }),
    // A pairing bumps the saved revision without a desktop event; reading quietly keeps Save and Revoke current.
    pollRemotePairing: async () => {
      if (!runtime.state().remotePairing) return;
      const remoteControl = await read('remote_control', {});
      const paired = remoteControl.devices.length > devicesAtIssue;
      update(paired ? { remoteControl, remotePairing: undefined, notice: 'Phone paired.' } : { remoteControl });
    },
    revokeRemoteDevice: (deviceId: string) => operation(async () => {
      await command('revoke_remote_device', revision(), { deviceId });
      await reload();
      update({ notice: 'Device revoked; its open event stream was closed.' });
    }),
  };
}
