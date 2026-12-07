import React from 'react';
import { sameSurfaceKey, type TaskPlanningPreferences } from '@native-ai/shared/browser';

import type { SeatIdentity } from '../shared/contracts.ts';
import { Fold } from './components/fold.tsx';
import { Monogram } from './components/monogram.tsx';
import { TargetRowView } from './components/target-row.tsx';
import { UNKNOWN_ALLOWANCE_WORDS } from './format.ts';
import { rowText, targetRow, type TargetNote } from './target-display.ts';
import { Status } from './view-primitives.tsx';

type Choice = 'any' | 'prefer' | 'exclude';

/**
 * How a task is planned, in the Plan dialog wherever it opens: the planner, who may work on it as target rows with a
 * quiet choice each, its limits folded to one line, and any more choices where it opened.
 */
export function PlanChoices({
  value, disabled, targets = [], planners = [], noPlanners, accounts, note, onChange, more,
}: {
  value: TaskPlanningPreferences;
  disabled?: boolean | undefined;
  targets?: readonly SeatIdentity[] | undefined;
  /** The chats and official clients that may plan it: allowed, available, and able to plan. */
  planners?: readonly SeatIdentity[] | undefined;
  /** What having no planner to choose from says. */
  noPlanners?: string | undefined;
  /** Account names by binding, so each target row names its account. */
  accounts?: ReadonlyMap<string, string> | undefined;
  /** What a target's row notes beside it, only when it is not as usual. */
  note?(target: SeatIdentity): TargetNote | undefined;
  onChange(value: TaskPlanningPreferences): void;
  /** More choices for where the dialog opened, after the limits. */
  more?: React.ReactNode;
}): React.JSX.Element {
  const row = (target: SeatIdentity, text?: string) => targetRow(target, { ...accounts ? { accounts } : {},
    ...text ? { note: text } : {} });
  const set = <K extends keyof TaskPlanningPreferences>(key: K, next: TaskPlanningPreferences[K]) =>
    onChange({ ...value, [key]: next });
  const setNumber = <K extends keyof TaskPlanningPreferences>(key: K, next: number) => {
    if (Number.isFinite(next)) set(key, next as TaskPlanningPreferences[K]);
  };
  const choice = (targetId: string): Choice => value.preferredTargetIds.includes(targetId) ? 'prefer'
    : value.excludedTargetIds.includes(targetId) ? 'exclude' : 'any';
  const choose = (targetId: string, next: Choice) => onChange({
    ...value,
    preferredTargetIds: next === 'prefer' ? [...new Set([...value.preferredTargetIds, targetId])]
      : value.preferredTargetIds.filter((id) => id !== targetId),
    excludedTargetIds: next === 'exclude' ? [...new Set([...value.excludedTargetIds, targetId])]
      : value.excludedTargetIds.filter((id) => id !== targetId),
  });
  const plannerId = chosenPlanner(value, planners)?.targetId ?? '';
  const choosePlanner = (targetId: string) => {
    const target = planners.find((candidate) => candidate.targetId === targetId);
    if (!target) return;
    set('planner', { providerId: target.providerId, accountBindingId: target.accountBindingId,
      nativeModeId: target.nativeModeId, modelId: target.modelId, effortId: target.effortId });
  };
  const limits = `${value.maxNativeTurns} turns, ${value.maxConcurrentWorkers} at once, keep `
    + `${value.allowance.reservePercent}% of each allowance`;
  return <>
    <section className="plan-section"><span className="plan-label">Planner</span><div className="plan-field">
      {value.planner && plannerId === '' && <PlannerUnavailable />}
      {!value.planner && <p className="help">No planner is chosen: the task waits until you choose one.</p>}
      {planners.length === 0 && noPlanners && <p className="help">{noPlanners}</p>}
      <label className="inline-field">Planner<select aria-label="Planner" disabled={disabled || planners.length === 0}
        onChange={(event) => choosePlanner(event.target.value)} value={plannerId}>
        {plannerId === '' && <option value="">Choose a planner…</option>}
        {planners.map((target) => <option key={target.targetId} value={target.targetId}>
          {rowText(row(target))}</option>)}</select></label>
    </div></section>
    {targets.length > 0 && <section className="plan-section"><span className="plan-label">Who may work on it</span>
      <div className="target-choices">{targets.map((target) => {
        const said = note?.(target);
        const chosen = choice(target.targetId);
        return <div className="target-choice" key={target.targetId}>
          <Monogram product={target.displayName} providerId={target.providerId} small />
          <TargetRowView row={row(target, said?.text)} {...said?.attention ? { tone: 'warning' as const } : {}} />
          <select aria-label={`${target.displayName}: may work on it`} className={chosen === 'any' ? 'quiet-select'
            : 'quiet-select set'} disabled={disabled} onChange={(event) => choose(target.targetId,
            event.target.value as Choice)} value={chosen}>
            <option value="any">Any</option><option value="prefer">Prefer</option>
            <option value="exclude">Exclude</option>
          </select>
        </div>;
      })}</div>
    </section>}
    <section className="plan-section folds"><span className="plan-label">Limits</span><div className="plan-field">
      <Fold label={limits}><div className="field-grid">
        <Field label="Turns"><input disabled={disabled} max={10_000} min={1} type="number" value={value.maxNativeTurns}
          onChange={(event) => setNumber('maxNativeTurns', event.currentTarget.valueAsNumber)} /></Field>
        <Field label="At once"><input disabled={disabled} max={32} min={1} type="number"
          value={value.maxConcurrentWorkers}
          onChange={(event) => setNumber('maxConcurrentWorkers', event.currentTarget.valueAsNumber)} /></Field>
        <Field label="Keep of each allowance (percent)"><input disabled={disabled} max={100} min={0} type="number"
          value={value.allowance.reservePercent} onChange={(event) => {
            const reservePercent = event.currentTarget.valueAsNumber;
            if (Number.isFinite(reservePercent)) set('allowance', { ...value.allowance, reservePercent });
          }} /></Field>
        <Field label="When an allowance is not reported"><select disabled={disabled}
          value={value.allowance.unknownBehavior} onChange={(event) => set('allowance', { ...value.allowance,
            unknownBehavior: event.target.value as TaskPlanningPreferences['allowance']['unknownBehavior'] })}>
          {options(UNKNOWN_ALLOWANCE_WORDS)}</select></Field>
      </div></Fold>
    </div></section>
    {more && <section className="plan-section folds"><span className="plan-label">More</span>
      <div className="plan-field">{more}</div></section>}
  </>;
}

/** What a chosen planner no offered target matches says wherever it is named: never another in its place. */
export const PLANNER_UNAVAILABLE = 'Your planner is unavailable';

/** A chosen planner that is unavailable, with what follows from it when that is known. */
export function PlannerUnavailable({ detail }: { detail?: string | undefined }): React.JSX.Element {
  return <p className="note-attention"><Status mark="question" text={PLANNER_UNAVAILABLE} tone="attention" />
    {detail && <span className="note-detail">{detail}</span>}</p>;
}

/** Each value of a word table as an option, in the table's order. */
export function options(words: Readonly<Record<string, string>>): React.JSX.Element[] {
  return Object.entries(words).map(([id, word]) => <option key={id} value={id}>{word}</option>);
}

function Field({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return <label>{label}{children}</label>;
}

/** The target a task's chosen planner names, among the targets offered. */
export function chosenPlanner(
  value: TaskPlanningPreferences, targets: readonly SeatIdentity[],
): SeatIdentity | undefined {
  const { planner } = value;
  return planner ? targets.find((target) => sameSurfaceKey(target, planner)) : undefined;
}
