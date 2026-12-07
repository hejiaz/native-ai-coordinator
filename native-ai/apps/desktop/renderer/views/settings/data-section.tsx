import React, { useRef, useState } from 'react';

import type { ViewProps } from '../../controller.ts';
import { openWorkspace } from '../../app-shell-model.ts';
import { ConfirmDialog } from '../../components/confirm-dialog.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { TechnicalDetails } from '../../components/technical-details.tsx';
import { plural, SCOPE_WORDS } from '../../format.ts';
import { SettingSection } from './setting-section.tsx';

/**
 * Settings › Data: exporting the finished files and deleting what this app made, each previewed in a dialog before
 * anything happens, and a deletion asking once more, naming what it removes.
 */
export function DataSection({ app, state }: ViewProps): React.JSX.Element {
  const [open, setOpen] = useState<'export' | 'delete'>();
  const exporter = useRef<HTMLButtonElement>(null);
  const deleter = useRef<HTMLButtonElement>(null);
  const workspace = openWorkspace(state);
  const folder = workspace?.displayName ?? 'the open folder';
  return <>
    <SettingSection help={`Copies the finished files of ${folder} to a folder you choose. You see the list first.`}
      title="Export files">
      <span><button disabled={!workspace} onClick={() => {
        setOpen('export');
        void app.previewExport().catch(() => {});
      }} ref={exporter} type="button">Export files…</button></span>
    </SettingSection>
    <SettingSection help={'Removes this app\'s records and the files it made, after a preview. Your provider '
      + 'accounts and chats are not touched.'} title="Delete">
      <span><button className="danger" disabled={!workspace} onClick={() => {
        setOpen('delete');
        void app.previewDeletion().catch(() => {});
      }} ref={deleter} type="button">Delete…</button></span>
    </SettingSection>
    {open === 'export' && <ExportDialog app={app} onClose={() => setOpen(undefined)} opener={exporter}
      state={state} />}
    {open === 'delete' && <DeleteDialog app={app} onClose={() => setOpen(undefined)} opener={deleter}
      state={state} />}
  </>;
}

type DialogProps = ViewProps & { onClose(): void; opener?: React.RefObject<HTMLElement | null> };

/** The files an export would copy, and what it leaves out, before a destination is chosen. */
function ExportDialog({ app, state, onClose, opener }: DialogProps): React.JSX.Element {
  const preview = state.exportPreview;
  return <Dialog foot={<>
    <button className="ghost" onClick={onClose} type="button">Cancel</button>
    <button className="primary" disabled={state.busy || !preview} onClick={() =>
      void app.executeExport().then(onClose, () => {})} type="button">Choose a folder and export</button>
  </>} onClose={onClose} opener={opener} subtitle="The finished files, as they are now." title="Export files">
    {!preview ? <p className="muted">Reading what would be exported…</p> : <>
      <p className="setting-text">{plural(preview.ordinaryFileCount, 'file')}</p>
      <ul className="quiet-list">{preview.entries.map((entry) => <li key={entry.artifactId}>{entry.relativePath}</li>)}
      </ul>
      <p className="muted">Left out: {preview.excludedSensitiveEntries.join(', ')}.</p>
      <TechnicalDetails rows={preview.entries.flatMap(({ relativePath, revisionHash }): Array<[string, string]> =>
        revisionHash ? [[relativePath, revisionHash]] : [])} />
    </>}
  </Dialog>;
}

/**
 * What deleting would remove, each kind deleted on its own after asking once more: for the open folder its files and
 * the app's records; for one task (`taskId`) the files in its folder, or those files and its records. Nothing expires
 * on its own.
 */
export function DeleteDialog({ app, state, onClose, opener, taskId }: DialogProps & {
  taskId?: string;
}): React.JSX.Element {
  const [confirming, setConfirming] = useState<'files' | 'records'>();
  // A preview of the other scope, from the other place Delete opens, is not this dialog's.
  const preview = state.deletionPreview?.task?.taskId === taskId ? state.deletionPreview : undefined;
  const paths = preview ? [...preview.entries.map(({ relativePath }) => relativePath),
    ...preview.task?.unrecordedFiles ?? []] : [];
  const files = paths.length;
  const records = preview ? Object.entries(preview.applicationRecords.counts)
    .map(([kind, count]) => `${count} ${kind}`).join(', ') : '';
  const blockers = preview?.applicationRecords.blockers ?? [];
  // A task's files go only while nothing blocks deleting the task.
  const filesBlocked = taskId !== undefined && blockers.length > 0;
  return <Dialog foot={<button className="ghost" onClick={onClose} type="button">Close</button>} onClose={onClose}
    opener={opener} subtitle="Your provider accounts and chats are not touched."
    title={taskId ? 'Delete this task' : 'Delete'}>
    {!preview ? <p className="muted">Reading what would be deleted…</p> : <>
      <section className="dialog-section">
        <h3>{taskId ? 'Files in this task\'s folder' : 'Files the team made'}</h3>
        {files ? <ul className="quiet-list">{paths.map((path) => <li key={path}>{path}</li>)}</ul>
          : <p className="muted">None.</p>}
        <button className="danger" disabled={state.busy || files === 0 || filesBlocked}
          onClick={() => setConfirming('files')} type="button">Delete {plural(files, 'file')}…</button>
      </section>
      <section className="dialog-section">
        <h3>{taskId ? 'This task\'s records' : 'This app\'s records'}</h3>
        <p className="setting-text">{records || 'None.'}</p>
        <div className="setting-line"><button className="danger" disabled={state.busy || blockers.length > 0}
          onClick={() => setConfirming('records')} type="button">
          {taskId ? 'Delete files and records…' : 'Delete the app\'s records…'}</button>
          {blockers.length > 0 && <small className="muted">{blockers.join(' ')}</small>}</div>
      </section>
      {preview.scopes.filter(({ supported }) => !supported).map(({ scope, warning }) =>
        <p className="muted" key={scope}>{SCOPE_WORDS[scope]}: {warning}</p>)}
    </>}
    {confirming === 'files' && <ConfirmDialog body={`The ${plural(files, 'file')} listed will be deleted from the `
      + 'folder. This cannot be undone.'} confirmLabel="Delete" onCancel={() => setConfirming(undefined)}
    onConfirm={() => {
      setConfirming(undefined);
      void app.executeGeneratedFileDeletion().catch(() => {});
    }} title={`Delete ${plural(files, 'file')}?`} />}
    {confirming === 'records' && <ConfirmDialog body={taskId
      ? `The ${plural(files, 'file')} listed will be deleted from the folder, and ${records} from this app. `
        + 'This cannot be undone.'
      : `${records} will be deleted from this app. This cannot be undone.`} confirmLabel="Delete"
    onCancel={() => setConfirming(undefined)} onConfirm={() => {
      setConfirming(undefined);
      void (taskId ? app.executeFileAndRecordDeletion() : app.executeApplicationRecordDeletion()).catch(() => {});
    }} title={taskId ? 'Delete this task\'s files and records?' : 'Delete the app\'s records?'} />}
  </Dialog>;
}
