import React from 'react';
import type { SurfaceKey } from '@native-ai/shared/browser';

import type { DesktopAppState } from '../../controller.ts';
import { TechnicalDetails } from '../../components/technical-details.tsx';
import { plannerKey, targetIdForKey } from '../../policy-view-model.ts';
import { identityRows, rowText, targetRow } from '../../target-display.ts';
import { Status } from '../../view-primitives.tsx';

type Target = NonNullable<DesktopAppState['connections']>['targets'][number];

/**
 * One target the user sets, among those it may be: what is chosen, or that none is, or that the chosen one is
 * unavailable, and never another in its place. Its exact target is in technical details.
 */
export function ChatChoice({
  label, chosen, targets, state, accounts, unavailable, none, empty, choose = 'Choose a chat…', onChoose,
}: {
  label: string;
  chosen: SurfaceKey | null;
  /** The targets that may be chosen: able to do what it is chosen for, allowed and available now. */
  targets: readonly Target[];
  state: DesktopAppState;
  accounts: ReadonlyMap<string, string>;
  /** What a chosen chat no offered chat matches says. */
  unavailable: string;
  /** What having none chosen means. */
  none: string;
  /** What having none to choose from says. */
  empty: string;
  /** What the list shows while none of them is chosen. */
  choose?: string;
  onChoose(key: SurfaceKey): void;
}): React.JSX.Element {
  const chosenId = chosen ? targetIdForKey(state, chosen) : '';
  const shown = targets.find(({ identity }) => identity.targetId === chosenId);
  return <>
    {chosen && !shown && <p className="note-attention"><Status mark="question" text={unavailable} tone="attention" />
    </p>}
    {!chosen && <p className="help">{none}</p>}
    {targets.length === 0 && <p className="help">{empty}</p>}
    <label className="inline-field">{label}<select aria-label={label} disabled={targets.length === 0}
      onChange={(event) => {
        const target = targets.find(({ identity }) => identity.targetId === event.target.value);
        if (target) onChoose(plannerKey(target));
      }} value={shown ? chosenId : ''}>{!shown && <option value="">{choose}</option>}
      {targets.map(({ identity }) => <option key={identity.targetId}
        value={identity.targetId}>{rowText(targetRow(identity, { accounts }))}</option>)}</select></label>
    <TechnicalDetails rows={shown ? [...identityRows(shown.identity), ['Setting evidence', shown.settingEvidence]]
      : []} />
  </>;
}
