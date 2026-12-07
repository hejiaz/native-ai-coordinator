import React from 'react';

import { Lifecycle } from '../../components/lifecycle.tsx';
import { Panel } from '../../components/panel.tsx';
import { Monogram } from '../../components/monogram.tsx';
import { SeatState } from '../../components/seat-card.tsx';
import { TechnicalDetails } from '../../components/technical-details.tsx';
import { clockTime, stepWord } from '../../format.ts';
import { Glyph } from '../../icons.tsx';
import { PlannerUnavailable } from '../../planning-controls.tsx';
import { SafeFilePreview } from '../../safe-file-preview.ts';
import { identityRows } from '../../target-display.ts';
import { planCaption, plannerPlan } from './planner-panel-model.ts';
import type { TaskPanelProps } from './seat-panel.tsx';

/**
 * The planner, opened from its pill: its state and since when, Open in its product to read its chat, why this plan,
 * when it looks again, its own understanding and plan and which of your messages it answers, how it was chosen, the
 * turns left, the way to change the plan, and its exact identity and steps in technical details. A chat that is not
 * the task's chosen planner says so; nothing stands in for the chosen one silently.
 */
export function PlannerPanel({ app, state, task, view, docked, onClose, onPlan, attention, opener }:
  TaskPanelProps): React.JSX.Element {
  const { planning } = task;
  const { planner } = planning;
  const member = task.team.members.find(({ role }) => role === 'planner');
  // The planner holds no step of its own: since when it plans is its turn's start.
  const since = member?.turnStartedAt;
  const identity = planner?.identity ?? member?.identity;
  const plan = plannerPlan(planning);
  const pinned = planner?.pinnedUnavailable === true;
  const actions = planning.frontier?.actions ?? [];
  const budget = task.progress.nativeTurnBudget;
  const disabled = state.busy || view.past || !onPlan;
  const rows: Array<[string, string]> = [
    ...identity ? identityRows(identity) : [],
    ...planning.latestDecision ? [['Decision', planning.latestDecision.kind] as [string, string]] : [],
    ...actions.some(({ inputArtifacts }) => inputArtifacts?.length) ? [['Exact inputs', actions.flatMap(
      ({ inputArtifacts }) => (inputArtifacts ?? []).map(({ artifactId, revisionHash }) =>
        `${artifactId}@${revisionHash}`)).join(', ')] as [string, string]] : [],
    ...plan.triggers.length > 0 ? [['Looks again on', plan.triggers.join(', ')] as [string, string]] : [],
  ];
  return <Panel attention={attention} className="side-panel" docked={docked}
    heading={identity && <Monogram product={identity.displayName} providerId={identity.providerId} />}
    onClose={onClose} opener={opener} subtitle="planner" title={identity?.displayName ?? 'The planner'}>
    <section className="panel-section">
      {member && <p className="panel-state"><SeatState activity={member.activity} />
        {since && <span className="since">since {clockTime(since)}</span>}</p>}
      {pinned && <PlannerUnavailable detail={planner?.selectionExplanation} />}
      {planner?.nativeUrl && <>
        <button disabled={state.busy || view.past}
          onClick={() => void app.openNativeUrl(planner.sessionId).catch(() => {})} type="button">
          <Glyph name="external" small />Open in {planner.identity.displayName}</button>
        <p className="muted">To read only: typing there can break the planner's next reply.</p>
      </>}
    </section>
    {plan.looksAgain && <section className="panel-section"><h3>Looks again when</h3><p>{plan.looksAgain}</p></section>}
    {planning.plan && <section className="panel-section file-preview"><h3>Understanding and plan</h3>
      <p className="muted">{planCaption(planning.plan)}</p>
      <SafeFilePreview content={planning.plan.text} mediaType="markdown" /></section>}
    <section className="panel-section">
      <dl className="key-values">
        {planner && !pinned && <><dt>Planner</dt><dd>{planner.selectionExplanation}</dd></>}
        <dt>Turns</dt><dd>{budget.remaining} of {budget.limit} left</dd>
      </dl>
      <button className="panel-action" disabled={disabled} onClick={onPlan} type="button">Change planner…</button>
    </section>
    <section className="panel-section last">
      <TechnicalDetails rows={rows}>
        {actions.map((action) => <Lifecycle key={action.actionId} lifecycle={action.lifecycle}
          step={`${action.label} · ${stepWord(action.status) ?? action.status}`} />)}
      </TechnicalDetails>
    </section>
  </Panel>;
}
