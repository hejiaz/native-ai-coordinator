import React, { useState } from 'react';
import {
  MODEL_NOTES_LIMITS, NOTE_FACT_LABELS, NOTE_FACTS, NOTES_STALE_DAYS, type ModelNotes,
} from '@native-ai/shared/browser';

import type { DesktopAppState, ViewProps } from '../../controller.ts';
import { Hint } from '../../components/hint.tsx';
import { OverflowMenu } from '../../components/overflow-menu.tsx';
import { Switch } from '../../components/switch.tsx';
import { Glyph } from '../../icons.tsx';
import {
  editNote, noteRowKey, notesView, refreshSourceLines, refreshStatus, removeNote, setNoteLocked, setProviderPlan,
  type NoteRow as NoteRowModel, type NotesText,
} from '../../models-view-model.ts';
import { parsedPolicy, policyChanges, refreshTargets } from '../../policy-view-model.ts';
import { accountNames, productNames } from '../../target-display.ts';
import { ChatChoice } from './chat-choice.tsx';
import { usePolicyDraft } from './policy-field.tsx';

type Edit = (change: (current: ModelNotes) => ModelNotes) => void;

/**
 * What the planner knows, in the tiers it reads them: the kinds of mode, one note each whatever vendor offers it; then
 * one fold per vendor, connected ones first, with its own note, a row per model its accounts offer (once however many
 * of its products offer it), the noted models no account offers now, folded again, and the plan the user holds with
 * it. Each row expands in place to edit its facts. Then a refresh from the web of the stale notes, or of every one,
 * which runs as a task in the chat the user sets among those that search the web, with Undo last change in its menu,
 * the last refresh's outcome, and the page it cited for each fact.
 */
export function ModelNotesSection({ app, state }: ViewProps): React.JSX.Element {
  const { policy, edit: editPolicy } = usePolicyDraft({ app, state });
  const notes = state.modelNotesDraft ?? state.modelNotes?.notes;
  if (!notes) return <p className="empty">Model notes are unavailable.</p>;
  const edit: Edit = (change) => app.editModelNotes(change(notes));
  const targets = state.connections?.targets ?? [];
  const { modes, vendors } = notesView(notes, new Date().toISOString(), targets);
  const dirty = state.modelNotesDraft !== undefined;
  const refresh = state.modelNotes?.refresh;
  const status = refreshStatus(refresh, state.modelNotes?.revision);
  const unavailable = refreshUnavailable(state, dirty);
  const sources = refreshSourceLines(refresh, targets);
  const rows = (list: readonly NoteRowModel[]) => list.map((row) => <NoteRow edit={edit} key={noteRowKey(row)} row={row} />);
  return <div className="note-rows">
    <section className="notes-vendor">
      <h4>Modes</h4>
      <small className="caption">What each kind of mode is good and bad at, the same at every vendor.</small>
      {rows(modes)}
    </section>
    {vendors.map(({ providerId, products, vendor, offeredKnown, models, notOffered }) => {
      // A vendor no account connects is named by the products the app knows it for, as setup names them.
      const known = productNames(state.providerSetup?.termsDisclosures
        .filter((product) => product.providerId === providerId) ?? []);
      return <details className="notes-vendor" key={providerId}>
        <summary><h4>{products || known || providerId}</h4>
          <small className="caption">{!products ? 'No connected account' : !offeredKnown ? 'Model list not read'
            : `${models.length} ${models.length === 1 ? 'model' : 'models'}`}</small></summary>
        {rows([vendor])}
        {models.length > 0 && <><h5>Models</h5>{rows(models)}</>}
        {notOffered.length > 0 && <details className="notes-not-offered">
          <summary>Noted, offered by no connected account now ({notOffered.length})</summary>{rows(notOffered)}
        </details>}
        {products && <label className="note-plan">
          Your {products} plan
          <input maxLength={MODEL_NOTES_LIMITS.plan} onChange={(event) => edit((current) =>
            setProviderPlan(current, providerId, event.target.value))}
          placeholder="Its name, such as Plus, Pro or Max 5x" value={notes.plans[providerId] ?? ''} />
          <small className="caption">The refresh says what that plan allows.</small>
        </label>}
      </details>;
    })}
    {policy && <ChatChoice accounts={accountNames(state.connections)} chosen={policy.model_notes.refresh_target}
      empty="No chat that both searches the web and can plan is allowed and available yet." label="Refresh in"
      none="No chat refreshes the notes until you choose one."
      onChoose={(chat) => editPolicy((next) => { next.model_notes.refresh_target = chat; })} state={state}
      targets={refreshTargets(state, policy)} unavailable="The chat set to refresh the notes is unavailable" />}
    <div className="notes-actions">
      <button disabled={state.busy || unavailable !== undefined} onClick={() =>
        void app.refreshModelNotes(false).catch(() => {})} type="button"><Glyph name="refresh" small />
        Refresh from the web</button>
      <small className="caption">{unavailable ?? `Asks about notes older than ${NOTES_STALE_DAYS} days and models ` +
        'with none, one vendor a turn, in a task in that chat.'}</small>
      <OverflowMenu items={[
        { label: 'Refresh everything', disabled: state.busy || unavailable !== undefined,
          onSelect: () => void app.refreshModelNotes(true).catch(() => {}) },
        { label: 'Undo last change', disabled: dirty || state.busy || !state.modelNotes?.revision,
          onSelect: () => void app.undoModelNotes().catch(() => {}) }]} label="More for the model notes" />
    </div>
    {status && <p className="notes-refresh-status">{status}{refresh && <button className="link-button accent"
      onClick={() => void app.selectTask(refresh.taskId).catch(() => {})} type="button">
      Open the refresh task</button>}</p>}
    {sources.length > 0 && <details className="notes-refresh-sources"><summary>Pages the last refresh cited</summary>
      <ul className="quiet-list">{sources.map((line, index) => <li key={index}>{line}</li>)}</ul></details>}
  </div>;
}

function refreshUnavailable(state: DesktopAppState, dirty: boolean): string | undefined {
  if (state.modelNotes?.refresh?.state === 'running') return 'A refresh is already running.';
  if (dirty || policyChanges(state.policyDraft, state.policy?.policyJson).length > 0) {
    return 'Save or discard your changes before refreshing.';
  }
  if (!state.bootstrap?.workspaceId) return 'Choose a folder to run the refresh task in.';
  if (!parsedPolicy(state.policyDraft)?.model_notes.refresh_target) return 'Choose the chat that refreshes the notes.';
  return undefined;
}

/** One subject: its name, which opens its facts in place, what its note says in one line, and Remove in ⋯. */
function NoteRow({ row, edit }: { row: NoteRowModel; edit: Edit }): React.JSX.Element {
  const [editing, setEditing] = useState(false);
  const { subject, note } = row;
  const write = (text: NotesText) => edit((current) => editNote(current, subject, text, new Date().toISOString()));
  return <div className={editing ? 'note-row editing' : 'note-row'}>
    <span className="note-subject">
      <button aria-expanded={editing} className="note-open" onClick={() => setEditing(!editing)} type="button">
        {row.title}</button>{note?.locked && <Hint
      text="Locked: a refresh keeps it as it is"><span aria-label="Locked" className="note-lock">
        <Glyph name="lock" small /></span></Hint>}
      {row.caption && <small className="caption">{row.caption}</small>}</span>
    <span className="note-summary">{[note?.strengths, note?.weaknesses].filter(Boolean).join(' ') || 'No notes yet.'}</span>
    <span className="note-tools">
      <OverflowMenu items={[{ label: editing ? 'Close notes' : 'Edit notes', onSelect: () => setEditing(!editing) },
        ...note ? [{ label: 'Remove', onSelect: () => edit((current) => removeNote(current, subject)) }] : []]}
        label={`More for ${row.title}`} />
    </span>
    {editing && <div className="note-editor">
      {row.badge && <small className="caption">{row.badge}</small>}
      {NOTE_FACTS.map((field) => <label key={field}>{sentenceCase(NOTE_FACT_LABELS[field])}<textarea
        maxLength={MODEL_NOTES_LIMITS.fact} onChange={(event) => write({ [field]: event.target.value })}
        rows={3} value={note?.[field] ?? ''} /></label>)}
      {note && <Switch checked={note.locked} onChange={(locked) => edit((current) =>
        setNoteLocked(current, subject, locked))}>Keep it as it is when the notes are refreshed</Switch>}
    </div>}
  </div>;
}

function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
