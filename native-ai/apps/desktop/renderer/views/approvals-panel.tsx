import React from 'react';

import type { ViewProps } from '../controller.ts';
import { approvalsInView } from '../approvals-model.ts';
import { ApprovalsList } from '../components/approvals-list.tsx';
import { Panel } from '../components/panel.tsx';
import { accountNames } from '../target-display.ts';

/**
 * Every decision waiting in the open workspace's tasks, as the rail counts them, opened from the rail: each in full
 * with who asks and in which task, then the earlier decisions folded. Docked beside the screen in a wide window, a
 * drawer over it otherwise.
 */
export function ApprovalsPanel({ app, state, docked, onClose, opener }: ViewProps & {
  docked: boolean;
  onClose(): void;
  opener?: React.RefObject<HTMLElement | null>;
}): React.JSX.Element {
  const workspaceId = state.bootstrap?.workspaceId;
  const tasks = (state.bootstrap?.tasks ?? []).filter((task) => task.workspaceId === workspaceId);
  const { approvals, goals } = approvalsInView(state.approvals?.items ?? [], tasks);
  return <Panel className="side-panel approvals-panel" docked={docked} onClose={onClose} opener={opener}
    title="Approvals">
    <section className="panel-section last">
      <ApprovalsList accounts={accountNames(state.connections)} approvals={approvals} busy={state.busy} goals={goals}
        onDecide={(approvalId, choice) => void app.decideApproval(approvalId, choice).catch(() => {})} />
    </section>
  </Panel>;
}
