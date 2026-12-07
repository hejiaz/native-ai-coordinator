import React, { useState } from 'react';
import type { NativeOperation, TaskPlanningPreferences } from '@native-ai/shared';
import { validateTaskPlanningPreferences } from '@native-ai/policy/policy';

import type { DesktopAppState, ViewProps } from '../../controller.ts';
import { errorMessage } from '../../controller/runtime.ts';
import { Dialog } from '../../components/dialog.tsx';
import { Fold } from '../../components/fold.tsx';
import { OPERATION_WORDS, wordFor } from '../../format.ts';
import { PlanChoices } from '../../planning-controls.tsx';
import { noPlannerWords, plannerIdentities, workspaceTargets } from '../../policy-view-model.ts';
import { accountNames, productNames, settingLabel } from '../../target-display.ts';
import { offeredPins, withPin, type PinKey, type TaskConstraintDraft } from '../../task-constraints-model.ts';
import { isDraftChanged, planTargetNote, requirableOperations } from './plan-dialog-model.ts';

/** What a new task is to be: how it is planned, and what it must be able to do and is pinned to. */
export interface NewTaskDraft {
  planning: TaskPlanningPreferences;
  constraints: TaskConstraintDraft;
}

type Where = { task: NonNullable<DesktopAppState['task']> }
  | { draft: NewTaskDraft; onUse(draft: NewTaskDraft): void };

/**
 * How a task is planned, one dialog wherever it opens. From the stage it applies to the planner's next step; from New
 * task, whose page shows the files, it also holds what the task must be able to do and what it is pinned to, and its
 * settings go back to the page. Nothing changes until applied; Escape or Cancel leaves the plan as it was.
 */
export function PlanDialog(where: ViewProps & Where & {
  onClose(): void;
  opener?: React.RefObject<HTMLElement | null>;
}): React.JSX.Element {
  const { app, state, onClose, opener } = where;
  const saved = 'task' in where ? where.task.planning.preferences : where.draft.planning;
  const [planning, setPlanning] = useState<TaskPlanningPreferences>(saved);
  const [constraints, setConstraints] = useState('draft' in where ? where.draft.constraints : undefined);
  const targets = workspaceTargets(state);
  const planners = plannerIdentities(state);
  const now = new Date().toISOString();
  const error = validationError(planning);
  const foot = 'task' in where ? <>
    {error && <p className="error" role="alert">{error}</p>}
    <button className="ghost" onClick={onClose} type="button">Cancel</button>
    <button className="primary" disabled={state.busy || !isDraftChanged(planning, saved) || Boolean(error)}
      onClick={() => void app.updateTaskPlanningPreferences(planning).then(onClose, () => {})} type="button">
      Apply to the next step</button>
  </> : <>
    {error && <p className="error" role="alert">{error}</p>}
    <button className="ghost" onClick={onClose} type="button">Cancel</button>
    <button className="primary" disabled={Boolean(error)} onClick={() => {
      where.onUse({ planning, constraints: constraints! });
      onClose();
    }} type="button">Use these settings</button>
  </>;
  return <Dialog className="plan-dialog" foot={foot} onClose={onClose} opener={opener} title="Plan"
    subtitle={'task' in where ? 'How the planner runs the rest of this task.'
      : 'How the planner runs this task. You can change it again from the stage.'}>
    <PlanChoices accounts={accountNames(state.connections)} disabled={state.busy} onChange={setPlanning}
      noPlanners={noPlannerWords(state, targets)} note={(target) => planTargetNote(target, state, now)} planners={planners}
      targets={targets.map(({ identity }) => identity)} value={planning}
      more={constraints && <TaskNeeds constraints={constraints}
        onChange={setConstraints} state={state} />} />
  </Dialog>;
}

/** What a new task must be able to do, among what some account can, and the products it is pinned to. */
function TaskNeeds({ state, constraints, onChange }: {
  state: DesktopAppState;
  constraints: TaskConstraintDraft;
  onChange(next: TaskConstraintDraft): void;
}): React.JSX.Element {
  const targets = workspaceTargets(state);
  const identities = targets.map(({ identity }) => identity);
  const available = requirableOperations(targets);
  const pins = offeredPins(identities, constraints);
  const pinLabel = (pin: PinKey, value: string) =>
    pin === 'providerId' ? productNames(identities.filter(({ providerId }) => providerId === value))
      : pin === 'modeId' ? productNames(identities.filter(({ nativeModeId }) => nativeModeId === value))
      : settingLabel(value);
  const pinned = (['providerId', 'modeId', 'modelId', 'effortId'] as const).filter((pin) => pins.draft[pin])
    .map((pin) => pinLabel(pin, pins.draft[pin]));
  const sessions = (state.bootstrap?.sessions ?? []).filter(({ workspaceId }) =>
    workspaceId === state.bootstrap?.workspaceId);
  const toggle = (operation: NativeOperation) => onChange({ ...constraints,
    requiredOps: constraints.requiredOps.includes(operation)
      ? constraints.requiredOps.filter((item) => item !== operation) : [...constraints.requiredOps, operation] });
  return <>
    <Fold label="Must be able to" summary={constraints.requiredOps.length
      ? `${constraints.requiredOps.length} chosen` : `${available.length} available`}>
      <div className="check-list">{available.map((operation) => <label key={operation}><input
        checked={constraints.requiredOps.includes(operation)} onChange={() => toggle(operation)} type="checkbox" />
        {wordFor(OPERATION_WORDS, operation) ?? operation}</label>)}</div>
    </Fold>
    <Fold label="Pin to" summary={pinned.length ? pinned.join(' · ') : undefined}><div className="field-grid">
      {([['Provider', 'providerId'], ['Product', 'modeId'], ['Model', 'modelId'], ['Effort', 'effortId']] as const)
        .map(([label, pin]) => <label key={pin}>{label}<select value={pins.draft[pin]}
          onChange={(event) => onChange(withPin(constraints, pin, event.target.value))}>
          <option value="">Any</option>{pins.options[pin].map((value) => <option key={value} value={value}>
            {pinLabel(pin, value)}</option>)}</select></label>)}
      {sessions.length > 0 && <label>An existing chat<select value={constraints.sessionId}
        onChange={(event) => onChange({ ...constraints, sessionId: event.target.value })}>
        <option value="">Any</option>{sessions.map(({ sessionId, identity }) => <option key={sessionId}
          value={sessionId}>{identity.displayName}</option>)}</select></label>}
    </div></Fold>
  </>;
}

function validationError(value: TaskPlanningPreferences): string | undefined {
  try { validateTaskPlanningPreferences(value); return undefined; }
  catch (error) { return errorMessage(error); }
}
