import React from 'react';

import type { DesktopAppController, DesktopAppState } from '../controller.ts';
import { allowanceCheck, allowanceView, type Allowance } from '../allowance.ts';
import { Glyph } from '../icons.tsx';
import { accountNames } from '../target-display.ts';
import { Hint } from './hint.tsx';
import { useMinuteClock } from './use-minute-clock.ts';

/** One account's allowance as a card, with its plan; the check names its exact target and uses no model turn. */
export function AllowanceCard({ allowance, busy, onCheck }: {
  allowance: Allowance;
  busy: boolean;
  onCheck(targetId: string): void;
}): React.JSX.Element {
  const { title, plan, state, amount, remaining, resets, checked, hint, refreshTargetId } = allowance;
  return <article className="allowance-card">
    <div><strong>{title}</strong>{plan && <small className="allowance-plan">{plan} plan</small>}
      {state && <span className="state-word">{state}</span>}</div>
    {amount && <span>{amount}</span>}
    {remaining !== undefined && <span aria-label={amount} className="meter" role="img">
      <span style={{ width: `${remaining}%` }} /></span>}
    {(resets || checked) && <small>{[resets, checked].filter(Boolean).join(' · ')}</small>}
    {hint && <small><Hint text={hint}>Details</Hint></small>}
    {refreshTargetId && <div className="allowance-check">
      <button aria-label="Check now (uses no model turn)" disabled={busy} onClick={() => onCheck(refreshTargetId)}
        type="button"><Glyph name="refresh" small /> Check now</button>
      <small>Uses no model turn</small>
    </div>}
  </article>;
}

/** Every allowance the read names for the open workspace, then each account no allowance covers yet. */
export function AllowanceCards({ app, state }: { app: DesktopAppController; state: DesktopAppState }):
  React.JSX.Element {
  const now = useMinuteClock();
  const accounts = accountNames(state.connections);
  const allowances = [
    ...(state.subscriptionResources?.items ?? []).map((resource) => allowanceView(resource, now, accounts)),
    ...(state.subscriptionResources?.accountChecks ?? []).map((identity) => allowanceCheck(identity, accounts)),
  ];
  return <>{allowances.map((allowance) => <AllowanceCard allowance={allowance} busy={state.busy} key={allowance.key}
    onCheck={(targetId) => void app.refreshSubscriptionResource(targetId).catch(() => {})} />)}</>;
}
