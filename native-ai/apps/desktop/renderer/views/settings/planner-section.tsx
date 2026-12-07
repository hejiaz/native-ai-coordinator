import React from 'react';
import { MODEL_NOTES_LIMITS, type ModelNotes } from '@native-ai/shared/browser';

import type { ViewProps } from '../../controller.ts';
import { Fold } from '../../components/fold.tsx';
import { relativeTime } from '../../format.ts';
import { PLANNER_UNAVAILABLE } from '../../planning-controls.tsx';
import { noPlannerWords, plannerTargets } from '../../policy-view-model.ts';
import { accountNames } from '../../target-display.ts';
import { ChatChoice } from './chat-choice.tsx';
import { ModelNotesSection } from './model-notes.tsx';
import { PolicyField, policyField, usePolicyDraft } from './policy-field.tsx';
import { SettingSection } from './setting-section.tsx';

/** What new tasks start with beyond their seats working at once, folded behind More options. */
const NEW_TASK_FIELDS = [
  'planning_defaults.allowance.unknown_behavior', 'planning_defaults.allowance.reserve_percent',
  'efficiency.prefer_suitable_existing_session', 'efficiency.avoid_unchanged_uploads',
] as const;

/** How far a task goes on its own, folded behind Limits with the longest turn. */
const LIMIT_FIELDS = [
  'autonomy.dispatch_without_per_step_confirmation', 'autonomy.max_parallel_native_turns',
  'autonomy.max_new_assignments_per_task', 'autonomy.max_autonomous_native_turns_per_task',
  'autonomy.max_retries_per_attempt',
] as const;

const LONGEST_TURN = { path: ['autonomy', 'max_native_turn_minutes'], label: 'Longest turn (minutes)' } as const;

/**
 * Settings › Planner: who plans, with its exact target in technical details; the instructions it reads; what
 * new tasks start with and how far they go on their own; and what it knows about each model.
 */
export function PlannerSection({ app, state }: ViewProps): React.JSX.Element {
  const { policy, edit, set } = usePolicyDraft({ app, state });
  const notes = state.modelNotesDraft ?? state.modelNotes?.notes;
  const editNotes = (change: (current: ModelNotes) => ModelNotes) => { if (notes) app.editModelNotes(change(notes)); };
  const accounts = accountNames(state.connections);
  const field = (path: string) => <PolicyField field={policyField(path)} key={path} onSet={set} policy={policy} />;
  return <>
    <SettingSection title="Who plans" help={'The planner, a chat or an official client, chooses each step. A task may '
      + 'choose another in its Plan dialog.'}>
      {policy && <>
        <ChatChoice accounts={accounts} chosen={policy.router.planner} choose="Choose a planner…"
          empty={noPlannerWords(state)} label="Planner"
          none="No planner is chosen, so each new task waits until you choose one in its Plan dialog."
          onChoose={(planner) => edit((next) => { next.router.planner = planner; })}
          state={state} targets={plannerTargets(state, policy)} unavailable={PLANNER_UNAVAILABLE} />
        {field('router.reuse_session')}
      </>}
    </SettingSection>
    <SettingSection help="The planner reads these each time it chooses a step." title="Planner instructions">
      {notes ? <textarea aria-label="Planner instructions" className="planner-instructions"
        maxLength={MODEL_NOTES_LIMITS.instructions} onChange={(event) => editNotes((current) =>
          ({ ...current, plannerInstructions: event.target.value }))}
        placeholder="Guidance the planner follows for every task, such as which products you prefer for what."
        rows={3} value={notes.plannerInstructions} />
        : <p className="empty">Model notes are unavailable.</p>}
    </SettingSection>
    <SettingSection title="New tasks">
      {policy && <>
        {field('planning_defaults.max_concurrent_workers')}
        <Fold label="More options" count={NEW_TASK_FIELDS.length}>
          <div className="setting-fields">{NEW_TASK_FIELDS.map(field)}</div></Fold>
        <Fold label="Limits" summary={`longest turn ${policy.autonomy.max_native_turn_minutes} min`}>
          <div className="setting-fields">
            <PolicyField field={LONGEST_TURN} onSet={set} policy={policy} />
            <p className="help">A sent turn still running after this long pauses its task. It is still watched and
              never resent.</p>
            {LIMIT_FIELDS.map(field)}
          </div>
        </Fold>
      </>}
    </SettingSection>
    <SettingSection help={refreshedLine(state)} title="What the planner knows about each model">
      <ModelNotesSection app={app} state={state} />
    </SettingSection>
  </>;
}

/** When the notes were last refreshed from the web, if they were. */
function refreshedLine(state: ViewProps['state']): string | undefined {
  const refresh = state.modelNotes?.refresh;
  return refresh?.state === 'applied' && refresh.finishedAt
    ? `Refreshed ${relativeTime(refresh.finishedAt, new Date().toISOString())}` : undefined;
}
