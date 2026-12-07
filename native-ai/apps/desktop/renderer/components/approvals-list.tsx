import React from 'react';
import type { ApprovalChoice } from '@native-ai/shared/browser';

import type { ApprovalSummary } from '../../shared/contracts.ts';
import { ApprovalCard } from './approval-card.tsx';
import { Fold } from './fold.tsx';

/**
 * Every approval given, on desktop and phone: the ones waiting, each in full with who asks and in which task, then the
 * earlier decisions folded.
 */
export function ApprovalsList({ approvals, goals, accounts, busy, onDecide, phone = false }: {
  approvals: readonly ApprovalSummary[];
  /** Each task's goal, which names the task an approval belongs to. */
  goals: ReadonlyMap<string, string>;
  accounts?: ReadonlyMap<string, string>;
  busy: boolean;
  onDecide(approvalId: string, choice: ApprovalChoice): void;
  phone?: boolean;
}): React.JSX.Element {
  const pending = approvals.filter(({ decision }) => decision === 'pending');
  const earlier = approvals.filter(({ decision }) => decision !== 'pending');
  const card = (approval: ApprovalSummary, variant: 'full' | 'history') => <li key={approval.approvalId}>
    <ApprovalCard approval={approval} busy={busy} onDecide={onDecide} phone={phone}
      taskGoal={goals.get(approval.taskId)} variant={variant} {...accounts ? { accounts } : {}} /></li>;
  return <div className="approvals-list">
    {pending.length === 0 ? <p className="approvals-none">Nothing needs a decision.</p> : <>
      <p className="list-label">Waiting</p>
      <ul className="approval-cards">{pending.map((approval) => card(approval, 'full'))}</ul></>}
    {earlier.length > 0 && <Fold count={earlier.length} label="Earlier decisions">
      <ul className="approval-cards">{earlier.map((approval) => card(approval, 'history'))}</ul>
    </Fold>}
  </div>;
}
