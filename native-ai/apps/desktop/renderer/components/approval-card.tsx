import React from 'react';
import type { ApprovalChoice } from '@native-ai/shared/browser';

import type { ApprovalSummary } from '../../shared/contracts.ts';
import { approvalWords } from '../format.ts';
import { identityRows, rowText, targetRow } from '../target-display.ts';
import { Monogram } from './monogram.tsx';
import { TechnicalDetails } from './technical-details.tsx';

type CardApproval = Pick<ApprovalSummary, 'approvalId' | 'summary'> & Partial<ApprovalSummary>;

/**
 * The planner's request to send a step, on desktop and phone: inline where the step would go, in full in the approvals
 * list, or as an earlier decision. Allow once is the one primary, beside Deny.
 */
export function ApprovalCard({ approval, variant, busy, onDecide, phone = false, taskGoal, accounts }: {
  approval: CardApproval;
  variant: 'inline' | 'full' | 'history';
  busy: boolean;
  onDecide(approvalId: string, choice: ApprovalChoice): void;
  /** On the phone Deny is a full button and the card shows no technical details. */
  phone?: boolean;
  taskGoal?: string | undefined;
  accounts?: ReadonlyMap<string, string>;
}): React.JSX.Element {
  const pending = (approval.decision ?? 'pending') === 'pending';
  const known = accounts ? { accounts } : {};
  const sendsTo = approval.target ? `Would send to ${rowText(targetRow(approval.target, known))}` : '';
  const decide = <Decision approval={approval} busy={busy} onDecide={onDecide} phone={phone} />;
  if (variant === 'inline') {
    // It names where it would send the step, as the target row does; the summary names the product.
    const detail = approval.target ? targetRow(approval.target, known).detail : '';
    return <div className="approval-card approval-inline" data-approval="" tabIndex={-1}>
      <p>{approval.summary}{detail && ` · ${detail}`}</p>
      {pending && decide}</div>;
  }
  if (variant === 'history') {
    return <article className="approval-card approval-history">
      <strong>{approval.summary}</strong>
      <small>{approvalWords(approval.decision ?? 'pending')}{sendsTo ? ` · ${sendsTo}` : ''}
      {taskGoal ? ` · ${taskGoal}` : ''}</small>
      {!phone && <TechnicalDetails rows={approvalRows(approval)} />}
    </article>;
  }
  // The planner's monogram, beside the word Planner.
  const face = approval.asker;
  return <article className={`approval-card approval-full${pending ? ' waiting' : ''}`}
    data-approval={pending ? '' : undefined} tabIndex={-1}>
    <p className="approval-who">
      {face && <Monogram product={face.displayName} providerId={face.providerId} small />}
      <span><strong>Planner</strong>{taskGoal && ' · '}{taskGoal}</span></p>
    <p className="approval-what">{approval.summary}</p>
    {sendsTo && <small className="approval-target">{sendsTo}. Your settings ask you first.</small>}
    {pending ? decide : <small>{approvalWords(approval.decision!)}</small>}
    {!phone && <TechnicalDetails rows={approvalRows(approval)} />}
  </article>;
}

function Decision({ approval, busy, onDecide, phone }: {
  approval: CardApproval;
  busy: boolean;
  onDecide(approvalId: string, choice: ApprovalChoice): void;
  phone: boolean;
}): React.JSX.Element {
  return <div className="approval-actions">
    <span className="allow">
      <button className="primary" data-approval-primary="true" disabled={busy}
        onClick={() => onDecide(approval.approvalId, 'allow_once')} type="button">Allow once</button>
    </span>
    <button className={phone ? 'deny' : 'text-button'} disabled={busy}
      onClick={() => onDecide(approval.approvalId, 'deny')} type="button">Deny</button>
  </div>;
}

/** The step's operation and what it operates on, and the exact target it would send to, for technical details. */
function approvalRows(approval: CardApproval): Array<[string, string]> {
  const rows: Array<[string, string]> = [];
  if (approval.display) {
    rows.push(['Operation', approval.display.operation], ['Operates on', approval.display.targetLabel]);
  }
  return approval.target ? [...rows, ...identityRows(approval.target)] : rows;
}
