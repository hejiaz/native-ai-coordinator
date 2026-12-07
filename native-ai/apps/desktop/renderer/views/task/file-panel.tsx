import React, { useEffect, useState } from 'react';

import { matchingTransferPreview } from '../../controller.ts';
import { Dialog } from '../../components/dialog.tsx';
import type { MenuItem } from '../../components/overflow-menu.tsx';
import { Panel } from '../../components/panel.tsx';
import { Monogram } from '../../components/monogram.tsx';
import { TechnicalDetails } from '../../components/technical-details.tsx';
import { clockTime, READINESS_WORDS, shortHash, wordFor } from '../../format.ts';
import { Glyph } from '../../icons.tsx';
import { SafeFilePreview } from '../../safe-file-preview.ts';
import type { TaskPanelProps } from './seat-panel.tsx';
import { entryOf, entrySubject, folderFiles, groupFiles, taskFolder } from './file-groups.ts';
import { baseName, stageFiles, type StageFile } from './team-model.ts';

/**
 * The task's files, opened from a file chip or the header's Files: one file with who made it, who read it and who works
 * from an older version, its preview, Open and Reveal; one folder's files, where a step's project is listed as one
 * entry; or the task's files, made by the team and from you, beside the workspace's own. Giving the team the current
 * files and copying one to another workspace sit in ⋯.
 */
export function FilePanel({ app, state, task, view, artifactId, folder, docked, onClose, onOpen, attention, opener }:
  TaskPanelProps & { artifactId?: string | undefined; folder?: string | undefined }): React.JSX.Element {
  const [tab, setTab] = useState<'results' | 'all'>('results');
  const [transferring, setTransferring] = useState(false);
  const files = stageFiles(task.team, () => true);
  const grouping = taskFolder(state, task.taskId);
  const file = files.find((item) => item.artifactId === artifactId);
  // A file listed inside a folder goes back to that folder.
  const within = file && entryOf(files, grouping).get(file.artifactId);
  const back = within?.count !== undefined ? { label: `‹ ${within.name}`, subject: entrySubject(within) }
    : { label: '‹ All the task\'s files', subject: { kind: 'file' as const } };
  const summary = state.files?.artifacts.find((item) => item.artifactId === artifactId);
  const readable = summary?.readiness === 'ready';
  useEffect(() => {
    if (readable && artifactId) void app.previewFile(artifactId).catch(() => {});
  }, [artifactId, readable]);
  const destinations = (state.bootstrap?.tasks ?? []).filter(({ workspaceId }) =>
    workspaceId !== state.bootstrap?.workspaceId);
  const busy = state.busy || view.past;
  const menu: MenuItem[] = [
    ...task.status !== 'stopped' ? [{ label: 'Give the team the current files', disabled: busy,
      onSelect: () => void app.attachWorkspaceFiles().catch(() => {}) }] : [],
    ...file && readable && destinations.length > 0 ? [{ label: 'Copy to another workspace…', disabled: busy,
      onSelect: () => setTransferring(true) }] : [],
  ];
  const listed = !file && folder !== undefined ? folderFiles(files, folder, grouping) : undefined;
  return <Panel attention={attention} className="side-panel" docked={docked} heading={file ? <Glyph name="file" />
    : listed && <Glyph name="folder" />} menu={menu} onClose={onClose} opener={opener}
  title={file?.name ?? (listed ? `${baseName(folder!)}/` : 'Files')}>
    {file ? <>
      <section className="panel-section">
        <button className="link-button" onClick={() => onOpen(back.subject)} type="button">{back.label}</button>
        <FileStory file={file} task={task} />
        {readable && <div className="panel-actions">
          <button disabled={busy} onClick={() => void app.accessFile(artifactId!, 'open').catch(() => {})}
            type="button">Open</button>
          <button disabled={busy} onClick={() => void app.accessFile(artifactId!, 'reveal').catch(() => {})}
            type="button">Reveal</button>
        </div>}
      </section>
      {readable && <section className="panel-section file-preview"><Preview artifactId={artifactId!}
        preview={state.filePreview} /></section>}
      <section className="panel-section last">
        <TechnicalDetails rows={[['File', file.artifactId], ['Path', file.path],
          ...summary ? [['Version', shortHash(summary.revisionHash) ?? 'unknown'] as [string, string],
            ['Made by step', summary.producerAssignmentId ?? 'none'] as [string, string],
            ['Provenance', summary.provenance] as [string, string],
            ...summary.worktreeId ? [['Checkout', `${summary.worktreeId} · base ${summary.baseCommit}`] as
              [string, string]] : []] : []]} />
      </section>
    </> : listed ? <section className="panel-section">
      <button className="link-button" onClick={() => onOpen({ kind: 'file' })} type="button">‹ All the task's files
      </button>
      <ul className="file-rows">{listed.map((item) => <FileRow file={item} key={item.artifactId}
        onOpen={() => onOpen({ kind: 'file', artifactId: item.artifactId })} task={task} />)}</ul>
    </section> : <>
      <div aria-label="Which files" className="panel-tabs" role="tablist">
        <button aria-selected={tab === 'results'} onClick={() => setTab('results')} role="tab" type="button">
          This task</button>
        <button aria-selected={tab === 'all'} onClick={() => setTab('all')} role="tab" type="button">All files</button>
      </div>
      {tab === 'results' ? <TaskFiles files={groupFiles(files, grouping)} onOpen={(entry) => onOpen(entrySubject(entry))}
        task={task} /> : <section className="panel-section">
        {!state.files?.tree.roots.length ? <p className="muted">No folder is shared with the team.</p>
          : state.files.tree.roots.map((root) => <div key={root.rootId}><h3>{root.label}</h3>
            <ul className="file-rows">{root.entries.map((entry) => <li className="file-row"
              key={`${entry.kind}:${entry.relativePath}`}><Glyph name={entry.kind === 'directory' ? 'chevron-right'
                : 'file'} />{entry.relativePath}</li>)}</ul></div>)}
      </section>}
    </>}
    {transferring && file && <TransferDialog app={app} file={file} onClose={() => setTransferring(false)}
      state={state} />}
  </Panel>;
}

/** The file's safe local preview, once its read has answered for this file. */
function Preview({ artifactId, preview }: {
  artifactId: string; preview: TaskPanelProps['state']['filePreview'];
}): React.JSX.Element {
  if (preview?.artifactId !== artifactId) return <p className="muted">Loading the preview…</p>;
  return preview.mediaType === 'unsupported' ? <p className="muted">This format opens in its own application.</p>
    : <SafeFilePreview content={preview.content ?? ''} mediaType={preview.mediaType} />;
}

/** Who made a file and when, and who received each pinned version, each by product. */
function FileStory({ file, task }: { file: StageFile; task: TaskPanelProps['task'] }): React.JSX.Element {
  const member = (sessionId: string | null) => task.team.members.find((item) => item.sessionId === sessionId);
  const maker = member(file.producer);
  const reads = task.team.handoffs.filter(({ artifactId }) => artifactId === file.artifactId);
  const word = file.readiness === 'ready' ? undefined : wordFor(READINESS_WORDS, file.readiness);
  return <ul className="file-story">
    {maker ? <li><Monogram product={maker.identity.displayName} providerId={maker.identity.providerId} small />
      Made by {maker.identity.displayName}{file.at ? ` at ${clockTime(file.at)}` : ''}{word ? ` · ${word}` : ''}</li>
      : file.userSupplied && <li>From you</li>}
    {reads.flatMap(({ toSessionId, toAssignmentId, state }) => {
      const reader = member(toSessionId);
      return reader ? [<li className={state === 'stale' ? 'stale' : undefined} key={toAssignmentId}>
        <Monogram product={reader.identity.displayName} providerId={reader.identity.providerId} small />
        {state === 'stale' ? `${reader.identity.displayName} received an older version`
          : `Received by ${reader.identity.displayName}`}</li>] : [];
    })}
  </ul>;
}

/** One file or folder in a list: its name, what is unusual or how many files a folder holds, and its maker. */
function FileRow({ file, task, onOpen }: {
  file: StageFile; task: TaskPanelProps['task']; onOpen(): void;
}): React.JSX.Element {
  const maker = task.team.members.find(({ sessionId }) => sessionId === file.producer)?.identity.displayName;
  const note = file.count !== undefined ? `${file.count} files` : file.readiness !== 'ready'
    ? wordFor(READINESS_WORDS, file.readiness)?.toLowerCase() : undefined;
  return <li><button className="file-row" onClick={onOpen} title={file.path} type="button">
    <Glyph name={file.count === undefined ? 'file' : 'folder'} />
    <span className="file-row-name">{file.name}</span>
    {note && <span className="file-row-note">{note}</span>}
    {maker && <span className="file-row-maker">{maker}</span>}</button></li>;
}

/** The task's files, a step's project as one folder: what the team made, by its maker, then what came from you. */
function TaskFiles({ files, task, onOpen }: {
  files: readonly StageFile[]; task: TaskPanelProps['task']; onOpen(file: StageFile): void;
}): React.JSX.Element {
  const row = (file: StageFile) => <FileRow file={file} key={file.artifactId} onOpen={() => onOpen(file)}
    task={task} />;
  const team = files.filter(({ userSupplied }) => !userSupplied);
  const yours = files.filter(({ userSupplied }) => userSupplied);
  return <>
    {team.length > 0 && <section className="panel-section"><h3>Made by the team</h3>
      <ul className="file-rows">{team.map(row)}</ul></section>}
    {yours.length > 0 && <section className="panel-section"><h3>From you</h3>
      <ul className="file-rows">{yours.map(row)}</ul></section>}
    {files.length === 0 && <section className="panel-section"><p className="muted">No files yet.</p></section>}
  </>;
}

/** Copies one exact version of a file into a task of another workspace: preview first, then copy. */
function TransferDialog({ app, state, file, onClose }: Pick<TaskPanelProps, 'app' | 'state'> & {
  file: StageFile; onClose(): void;
}): React.JSX.Element {
  const [destination, setDestination] = useState('');
  const [path, setPath] = useState('');
  const preview = matchingTransferPreview(state, file.artifactId, destination, path);
  const tasks = (state.bootstrap?.tasks ?? []).filter(({ workspaceId }) =>
    workspaceId !== state.bootstrap?.workspaceId);
  // A copy goes in the chosen task's own folder unless the path is changed after choosing.
  const choose = (taskId: string) => {
    setDestination(taskId);
    const folder = tasks.find((task) => task.taskId === taskId)?.folder;
    setPath(folder ? `${folder}/transfers/${file.name}` : '');
  };
  return <Dialog foot={<>
    <button onClick={onClose} type="button">Cancel</button>
    {preview ? <button className="primary" disabled={state.busy} onClick={() => {
      void app.executeWorkspaceTransfer(file.artifactId, destination, path).then(onClose, () => {});
    }} type="button">Copy this version</button>
      : <button disabled={state.busy || !destination || !path.trim()} onClick={() =>
        void app.previewWorkspaceTransfer(file.artifactId, destination, path).catch(() => {})}
      type="button">Preview</button>}
  </>} onClose={onClose} subtitle="One exact version is copied; each workspace keeps its own sessions and folders."
  title={`Copy ${file.name} to another workspace`}>
    <label>Task<select onChange={(event) => choose(event.target.value)} value={destination}>
      <option value="">Choose a task in another workspace</option>
      {tasks.map((task) => <option key={task.taskId} value={task.taskId}>{task.goal}</option>)}
    </select></label>
    <label>Path in that workspace<input onChange={(event) => setPath(event.target.value)} value={path} /></label>
    {preview && <p className="note-attention"><span>{preview.warning}</span></p>}
  </Dialog>;
}
