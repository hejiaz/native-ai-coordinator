import React from 'react';
import { policyPermits, policyToggleState, type PolicyTogglePath } from '@native-ai/policy/policy';

import type { DesktopAppState, ViewProps } from '../../controller.ts';
import { Hint } from '../../components/hint.tsx';
import { Switch } from '../../components/switch.tsx';
import { groupPolicyTargets, type CatalogTargetState } from '../../policy-tree-model.ts';
import { parsedPolicy, plannerKey } from '../../policy-view-model.ts';
import { settingLabel } from '../../target-display.ts';

type Target = NonNullable<DesktopAppState['connections']>['targets'][number];

/**
 * What this account may use: a switch for each mode and each of its models, a model's efforts as chips
 * only where it offers more than one, Off only where it is off, and a quiet word where it cannot be used now.
 */
export function PolicyTree({ app, state, providerId, targets }: ViewProps & {
  providerId: string; targets: Target[];
}): React.JSX.Element {
  const policy = parsedPolicy(state.policyDraft);
  const modes = groupPolicyTargets(targets)
    .flatMap((provider) => provider.modes.map((mode) => ({ providerId: provider.id,
      accountBindingId: provider.accountBindingId, mode })));
  const on = (path: PolicyTogglePath) => policy ? policyToggleState(policy, path) : false;
  const toggle = (path: PolicyTogglePath, label: string) => <Switch checked={on(path)} disabled={!policy}
    label={label} lite onChange={(enabled) => app.editPolicyTree(path, enabled)} />;
  return <div className="policy-tree">
    <div className="tree-head"><span>What this account may use</span>
      <button className="link-button accent" disabled={!policy} onClick={() =>
        app.enableAllPolicyTargets(providerId, targets.map(plannerKey))} type="button">Allow all models</button>
    </div>
    <p className="help">These choices apply to planners and workers.</p>
    {modes.map(({ providerId, accountBindingId, mode }) => {
      const modePath = { providerId, accountBindingId, nativeModeId: mode.id };
      const permitted = policy && mode.models.some((model) => model.efforts.some((effort) =>
        policyPermits(policy, { ...modePath, modelId: model.id, effortId: effort.id }).permitted));
      return <div className="tree-mode" key={`${accountBindingId}:${mode.id}`}>
        <div className="tree-mode-row">{toggle(modePath, mode.name)}
          <span aria-hidden="true" className="tree-mode-name">{mode.name}</span></div>
        {on(modePath) && !permitted && <p className="help">Choose a model and effort to allow this product.</p>}
        {mode.models.map((model) => {
          const modelPath = { ...modePath, modelId: model.id };
          const name = settingLabel(model.id);
          const enabled = on(modelPath);
          const unusable = model.efforts.every(({ availability }) => availability === 'unavailable');
          return <div className={enabled ? 'tree-model' : 'tree-model off'} key={model.id}>
            {toggle(modelPath, name)}<span aria-hidden="true" className="tree-model-name">{name}</span>
            <span className="tree-effort">
              {!enabled ? 'Off' : unusable ? <Unusable efforts={model.efforts} />
                : model.efforts.length > 1 && <>Effort<span className="effort-chips">
                  {model.efforts.map((effort) => {
                    const path = { ...modelPath, effortId: effort.id };
                    return <button aria-pressed={on(path)} disabled={!policy} key={effort.id}
                      onClick={() => app.editPolicyTree(path, !on(path))} type="button">
                      {chipLabel(effort.id)}</button>;
                  })}</span></>}
            </span>
          </div>;
        })}
      </div>;
    })}
  </div>;
}

/** An effort as its chip says it: one word in sentence case ('High'), as a choice among a few reads. */
function chipLabel(effortId: string): string {
  const label = settingLabel(effortId);
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** A model the account cannot use now, with why in a hint. */
function Unusable({ efforts }: { efforts: CatalogTargetState[] }): React.JSX.Element {
  const why = efforts.find(({ availabilityDetail }) => availabilityDetail)?.availabilityDetail;
  return why ? <Hint text={why}><span className="tree-note">Can't be used now</span></Hint>
    : <span className="tree-note">Can't be used now</span>;
}
