import React from 'react';
import { policyFieldDomain, validatePolicy, type UserPolicy } from '@native-ai/policy/policy';

import type { ViewProps } from '../../controller.ts';
import { Switch } from '../../components/switch.tsx';
import { UNKNOWN_ALLOWANCE_WORDS } from '../../format.ts';
import {
  parsedPolicy, POLICY_FORM_FIELDS, policyFormValue, withPolicyFormValue, type PolicyFormField,
} from '../../policy-view-model.ts';

/** Each choice setting's words, by its path; a value no table names shows as itself. */
const CHOICE_WORDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'planning_defaults.allowance.unknown_behavior': UNKNOWN_ALLOWANCE_WORDS,
};

/** The form field of the setting at `path`. */
export function policyField(path: string): PolicyFormField {
  const field = POLICY_FORM_FIELDS.find((candidate) => candidate.path.join('.') === path);
  if (!field) throw new Error(`no form field for ${path}`);
  return field;
}

/** The policy draft as the form reads it, and edits that write a whole valid policy back to the draft. */
export function usePolicyDraft({ app, state }: ViewProps): {
  policy: UserPolicy | undefined;
  edit(change: (next: UserPolicy) => void): void;
  set(field: PolicyFormField, value: unknown): void;
} {
  const policy = parsedPolicy(state.policyDraft);
  const write = (next: UserPolicy) => app.editPolicy(JSON.stringify(validatePolicy(next), null, 2));
  return {
    policy,
    edit(change) {
      if (!policy) return;
      const next = structuredClone(policy);
      change(next);
      write(next);
    },
    set(field, value) {
      if (!policy) return;
      try { write(withPolicyFormValue(policy, field, value)); } catch { /* the schema refuses it; nothing changes */ }
    },
  };
}

/** One policy setting's control, chosen by what the policy schema allows it: a switch, a whole number or a choice. */
export function PolicyField({ field, policy, disabled, onSet }: {
  field: PolicyFormField;
  policy: UserPolicy | undefined;
  disabled?: boolean | undefined;
  onSet(field: PolicyFormField, value: unknown): void;
}): React.JSX.Element | null {
  if (!policy) return null;
  const domain = policyFieldDomain(field.path);
  const value = policyFormValue(policy, field);
  if (domain.kind === 'toggle') {
    return <Switch checked={value === true} disabled={disabled} onChange={(on) => onSet(field, on)}>
      {field.label}</Switch>;
  }
  if (domain.kind === 'whole') {
    return <label className="inline-field">{field.label}<input disabled={disabled} max={domain.max}
      min={domain.min} onChange={(event) => {
        const next = event.currentTarget.valueAsNumber;
        if (Number.isInteger(next)) onSet(field, next);
      }} step={1} type="number" value={value as number} /></label>;
  }
  if (domain.kind === 'choice') {
    const words = CHOICE_WORDS[field.path.join('.')] ?? {};
    return <label className="inline-field">{field.label}<select disabled={disabled} onChange={(event) =>
      onSet(field, event.target.value)} value={value as string}>
      {domain.options.map((option) => <option key={option} value={option}>{words[option] ?? option}</option>)}
    </select></label>;
  }
  return null;
}
