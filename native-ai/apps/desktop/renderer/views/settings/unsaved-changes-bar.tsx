import React, { useEffect, useRef, useState } from 'react';

import type { ViewProps } from '../../controller.ts';
import { SaveBar } from '../../components/save-bar.tsx';
import { plural } from '../../format.ts';
import { notesChanges } from '../../models-view-model.ts';
import { policyChanges } from '../../policy-view-model.ts';

/**
 * Every unsaved setting through the one save bar: the policy, edited on Settings or in an account's tree, and the
 * model notes. A changed policy is previewed by itself, once per draft, and its preview says what saving would do to
 * waiting and running work; Save is ready once that preview has no errors.
 */
export function UnsavedChangesBar({ app, state }: ViewProps): React.JSX.Element | null {
  const [cancelAffected, setCancelAffected] = useState(false);
  const previewed = useRef<string | undefined>(undefined);
  const saved = state.policy?.policyJson;
  const policy = policyChanges(state.policyDraft, saved);
  const notes = notesChanges(state.modelNotes?.notes, state.modelNotesDraft);
  const preview = state.policyPreview;
  const policyChanged = policy.length > 0;
  useEffect(() => {
    if (!policyChanged || preview || state.busy || previewed.current === state.policyDraft) return undefined;
    const draft = state.policyDraft;
    const timer = setTimeout(() => {
      previewed.current = draft;
      void app.previewPolicy().catch(() => {});
    }, 250);
    return () => clearTimeout(timer);
  }, [app, policyChanged, preview, state.busy, state.policyDraft]);
  const save = async () => {
    try {
      if (notes.length > 0) await app.saveModelNotes();
      if (policyChanged) await app.savePolicy(cancelAffected);
    } catch { /* the controller shows its own error */ }
  };
  return <SaveBar changes={[...policy, ...notes]} onDiscard={() => {
    if (policyChanged && saved !== undefined) app.editPolicy(saved);
    if (notes.length > 0) app.discardModelNotes();
  }} onSave={() => void save()} saveDisabled={state.busy || (policyChanged && (!preview || preview.errors.length > 0))}
  saveLabel="Save">
    {policyChanged && preview && <div className="save-bar-preview">
      {preview.errors.length > 0
        ? <ul className="error" role="alert">{preview.errors.map((error) => <li key={error}>{error}</li>)}</ul>
        : <span>{plural(preview.eligibleTargetIds.length, 'model/effort choice')} available across all accounts for
          planning and work.</span>}
      {preview.affectedQueuedAttemptIds.length > 0 && <span className="tone-attention">
        {plural(preview.affectedQueuedAttemptIds.length, 'waiting step')} will not be sent.</span>}
      {preview.affectedActiveSessionIds.length > 0 && <label><input checked={cancelAffected}
        onChange={() => setCancelAffected(!cancelAffected)} type="checkbox" />
        Also ask {plural(preview.affectedActiveSessionIds.length, 'running turn')} it affects to stop</label>}
    </div>}
  </SaveBar>;
}
