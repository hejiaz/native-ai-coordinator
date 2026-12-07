import React, { useContext } from 'react';

import type { ViewProps } from '../../controller.ts';
import { openWorkspace } from '../../app-shell-model.ts';
import { Fold } from '../../components/fold.tsx';
import { Switch } from '../../components/switch.tsx';
import { ChangeTechnicalDetails, TechnicalDetailsOpen } from '../../components/technical-details.tsx';
import { DiagnosticsView } from './diagnostics.tsx';
import { LocalCommands } from './local-commands.tsx';
import { SettingSection } from './setting-section.tsx';

/**
 * Settings › Advanced: the whole policy as JSON, folded; the commands the team may run; diagnostics; and Show
 * technical details.
 */
export function AdvancedSection({ app, state }: ViewProps): React.JSX.Element {
  const showDetails = useContext(TechnicalDetailsOpen);
  const changeDetails = useContext(ChangeTechnicalDetails);
  const workspace = openWorkspace(state);
  return <>
    <SettingSection help="What this account may use is set on each account. The full policy is here for experts."
      title="Policy">
      <Fold label="Edit policy as JSON"><textarea aria-label="Policy as JSON" className="json-editor"
        onChange={(event) => app.editPolicy(event.target.value)} spellCheck={false} value={state.policyDraft} />
      </Fold>
    </SettingSection>
    <SettingSection help={`Commands the team may run in ${workspace?.displayName ?? 'the open folder'} after you `
      + 'approve them.'} title="Local commands">
      <LocalCommands app={app} state={state} />
    </SettingSection>
    <SettingSection title="Diagnostics">
      <DiagnosticsView app={app} state={state} />
    </SettingSection>
    <SettingSection help="Useful during live checks, when exact identity and each step's states are evidence."
      title="Show technical details">
      <Switch checked={showDetails} disabled={!changeDetails} onChange={(show) => changeDetails?.(show)}>
        Open every Technical details section by default</Switch>
    </SettingSection>
  </>;
}
