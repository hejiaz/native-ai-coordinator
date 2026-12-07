import React, { useEffect, useState } from 'react';

import type { ViewProps } from '../../controller.ts';
import { REMOTE_DEFAULT_PORT } from '../../../shared/contracts/remote.ts';
import { ConfirmDialog } from '../../components/confirm-dialog.tsx';
import { Fold } from '../../components/fold.tsx';
import { OverflowMenu } from '../../components/overflow-menu.tsx';
import { Switch } from '../../components/switch.tsx';
import { TechnicalDetails } from '../../components/technical-details.tsx';
import { revokeDeviceConfirmation } from '../../confirmations.ts';
import { exactTime, expiresIn, relativeTime } from '../../format.ts';
import { Glyph } from '../../icons.tsx';
import { Status } from '../../view-primitives.tsx';
import { SettingSection } from './setting-section.tsx';

/**
 * Settings › Phone: phone access as one switch with where it reaches in one line, set up by naming the owner and
 * Mac, then pairing after the app publishes privately until it is on; then the paired phones, each revoked from its ⋯ menu
 * after asking first, and pairing another with a code that expires.
 */
export function PhoneSection({ app, state }: ViewProps): React.JSX.Element {
  const remote = state.remoteControl;
  const [ownerLogin, setOwnerLogin] = useState('');
  const [tailnetHost, setTailnetHost] = useState('');
  const [port, setPort] = useState(String(REMOTE_DEFAULT_PORT));
  const [editing, setEditing] = useState(false);
  const [revoking, setRevoking] = useState<{ deviceId: string; label: string }>();
  useEffect(() => { void app.loadRemoteControl().catch(() => {}); }, [app]);
  const pairingExpiresAt = state.remotePairing ? Date.parse(state.remotePairing.expiresAt) : undefined;
  useEffect(() => {
    if (pairingExpiresAt === undefined) return undefined;
    const timer = setInterval(() => {
      if (Date.now() > pairingExpiresAt) clearInterval(timer);
      else void app.pollRemotePairing().catch(() => {});
    }, 2_000);
    return () => clearInterval(timer);
  }, [app, pairingExpiresAt]);
  useEffect(() => {
    if (!remote) return;
    setOwnerLogin(remote.ownerLogin);
    setTailnetHost(remote.tailnetHost);
    setPort(String(remote.port));
  }, [remote?.revision]);
  const portNumber = Number(port);
  const ready = ownerLogin.trim() !== '' && tailnetHost.trim() !== '' && Number.isInteger(portNumber);
  const turnOn = () => {
    setEditing(false);
    void app.configureRemoteControl({ enabled: true, port: portNumber, ownerLogin: ownerLogin.trim(),
      tailnetHost: tailnetHost.trim().toLowerCase() }).catch(() => {});
  };
  const on = remote?.enabled ?? false;
  const failed = on && remote?.state === 'failed';
  // Until it is on, while it is edited, and once it could not start, so the fix is at hand.
  const setup = !on || editing || failed;
  return <>
    <SettingSection help="Drive your tasks from your phone over your tailnet." title="Phone access">
      <div className="setting-line">
        <Switch checked={on} disabled={state.busy || (!on && !ready)} label="Phone access" onChange={(enabled) =>
          enabled ? turnOn() : void app.turnOffRemoteControl().catch(() => {})} />
        <span>{!on ? 'Off'
          : failed ? <Status text={`Couldn't start: ${remote?.detail ?? 'the phone server did not start'}`}
            tone="failed" />
          : remote?.state === 'running' ? <>On · <span className="muted">{remote.tailnetHost}, inside your tailnet
            only</span></> : 'Starting…'}</span>
        {on && !setup && <button className="link-button accent" onClick={() => setEditing(true)}
          type="button">Edit</button>}
      </div>
      {setup && <ol className="setup-steps">
        <li><span className="step-number">1</span><div className="setting-fields">
          <label className="inline-field">Your tailnet login<input autoComplete="off" placeholder="you@example.com"
            value={ownerLogin} onChange={(event) => setOwnerLogin(event.target.value)} /></label>
          <label className="inline-field">Mac’s Tailscale hostname<input aria-describedby="phone-host-help" autoComplete="off"
            placeholder="laptop.your-tailnet.ts.net" value={tailnetHost}
            onChange={(event) => setTailnetHost(event.target.value)} /></label>
          <small id="phone-host-help" className="muted">Tailscale → Devices → select this Mac → MagicDNS.
            Copy the full name ending in .ts.net.</small>
          <Fold defaultOpen={remote?.state === 'failed'} label="Local port" summary={port}>
            <label className="inline-field">Local port<input inputMode="numeric" value={port}
              onChange={(event) => setPort(event.target.value)} /></label></Fold>
          <span className="actions"><button className="primary" disabled={state.busy || !ready} onClick={turnOn}
            type="button">{on ? 'Save and restart' : 'Turn on'}</button>
            {editing && !failed && <button className="ghost" onClick={() => setEditing(false)}
              type="button">Cancel</button>}
          </span>
        </div></li>
        <li><span className="step-number">2</span><div>
          <p className="setting-text">Turn on sets up the private Tailscale connection automatically.</p>
          <p className="setting-text">Pair your phone once phone access is on.</p></div></li>
      </ol>}
      {remote && <TechnicalDetails rows={[['Address', `https://${remote.tailnetHost}`], ['Local port',
        String(remote.port)], ['Serve command', remote.serveCommand], ['Owner', remote.ownerLogin]]} />}
    </SettingSection>
    <SettingSection title="Paired phones">
      {remote?.devices.length ? <div className="list-rows">{remote.devices.map((device) => <div className="list-row"
        key={device.deviceId}><span className="list-row-main inline"><Glyph name="phone" /><span>{device.label}
          <small title={exactTime(device.pairedAt)}>paired {relativeTime(device.pairedAt,
            new Date().toISOString())}</small></span></span>
        <OverflowMenu items={[{ label: 'Revoke…', disabled: state.busy, onSelect: () => setRevoking(device) }]}
          label={`More for ${device.label}`} />
      </div>)}</div> : <p className="setting-text muted">No phone is paired yet.</p>}
      <div className="setting-line">
        <button disabled={state.busy || remote?.state !== 'running'} onClick={() =>
          void app.createRemotePairingCode().catch(() => {})} type="button"><Glyph name="plus" small />
          {remote?.devices.length ? 'Pair another phone' : 'Pair a phone'}</button>
        {remote?.state !== 'running' && <small className="muted">{on ? 'Pairing waits until phone access starts.'
          : 'Turn on phone access first.'}</small>}
      </div>
      {state.remotePairing && <div aria-live="polite" className="pairing-code">
        <strong>{state.remotePairing.pairingCode}</strong>
        <small>{expiresIn(state.remotePairing.expiresAt, new Date().toISOString())} · open
          https://{remote?.tailnetHost ?? 'your Mac'} on the phone and enter the code</small>
      </div>}
    </SettingSection>
    {revoking && <ConfirmDialog {...revokeDeviceConfirmation(revoking.label)} onCancel={() => setRevoking(undefined)}
      onConfirm={() => {
        setRevoking(undefined);
        void app.revokeRemoteDevice(revoking.deviceId).catch(() => {});
      }} />}
  </>;
}
