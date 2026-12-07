import React from 'react';

import type { ViewProps } from '../controller.ts';
import { AllowanceCards } from '../components/allowance-card.tsx';
import { Sheet } from '../components/sheet.tsx';
import { targetLabel } from '../target-display.ts';
import { SeatDetails, seatFacts } from '../views/task/seat-panel.tsx';
import { liveStage } from '../views/task/team-model.ts';

/** Every allowance the read names, as the desktop's cards: each check names its exact target and uses no turn. */
export function AllowanceSheet({ app, state, onClose }: ViewProps & { onClose(): void }): React.JSX.Element {
  const none = !state.subscriptionResources?.items.length && !state.subscriptionResources?.accountChecks.length;
  return <Sheet onClose={onClose} title="Allowance">
    {none ? <p className="sheet-note">No allowance has been reported yet.</p>
      : <div className="allowance-cards"><AllowanceCards app={app} state={state} /></div>}
  </Sheet>;
}

/**
 * One seat of the open task, as the desktop's Seat panel says it: the phone names its files and previews none, and
 * the message box waits while the phone can do nothing (`busy`).
 */
export function SeatSheet({ app, state, sessionId, busy, onClose }: ViewProps & {
  sessionId: string;
  busy: boolean;
  onClose(): void;
}): React.JSX.Element | null {
  const task = state.task;
  const facts = task && seatFacts(task, liveStage(task.team), sessionId);
  if (!task || !facts) return null;
  return <Sheet onClose={onClose}
    title={targetLabel(facts.identity, { visible: task.team.members.map((item) => item.identity) })}>
    <SeatDetails app={app} busy={busy} facts={facts} live state={state} task={task} />
  </Sheet>;
}
