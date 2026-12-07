import React from 'react';

import type { ViewProps } from '../../controller.ts';
import { PolicyField, usePolicyDraft } from './policy-field.tsx';
import { SettingSection } from './setting-section.tsx';

const KEEP_AWAKE = { path: ['autonomy', 'keep_awake_while_working'], label: 'Keep awake while tasks run' } as const;

/** Settings › General: keeping this Mac awake, the app's update, and what the app is. */
export function GeneralSection({ app, state }: ViewProps): React.JSX.Element {
  const { policy, set } = usePolicyDraft({ app, state });
  const update = state.updateStatus;
  // The version running, as main reports it, before what the update says.
  const running = update?.runningVersion ? <>Version {update.runningVersion} · </> : undefined;
  return <>
    <SettingSection help="While a task runs, this Mac stays awake. Closing the lid still puts it to sleep."
      title="Keep this Mac awake">
      <PolicyField field={KEEP_AWAKE} onSet={set} policy={policy} />
    </SettingSection>
    <SettingSection title="Version">
      {update?.state === 'ready' ? <><div className="setting-line">
        <span>{running}Update {update.version ?? ''} ready</span>
        <button disabled={state.busy} onClick={() => void app.applyUpdate().catch(() => {})} type="button">
          Install and restart</button>
      </div><small className="caption">Restarting waits until no turn or local command is running.</small></>
        : <p className="setting-text">{running}{update?.state === 'installing' ? 'Installing the update…'
          // Main holds an update back only while a turn or a local command runs, which its own words say.
          : update?.state === 'deferred' ? `Update ${update.version ?? ''} is ready; it installs once no turn or local `
            + 'command is running.'
          : update?.state === 'disabled'
            ? 'Updates are off: this build has no signed update feed. Install a newer build over this one.'
            : 'Up to date'}</p>}
    </SettingSection>
    <SettingSection title="About">
      <p className="setting-text">Native AI Coordinator · personal, local-first, noncommercial</p>
    </SettingSection>
  </>;
}
