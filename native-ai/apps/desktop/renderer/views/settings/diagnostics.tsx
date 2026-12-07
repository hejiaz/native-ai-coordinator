import React, { useRef, useState } from 'react';

import type { ViewProps } from '../../controller.ts';
import { Dialog } from '../../components/dialog.tsx';
import { Fold } from '../../components/fold.tsx';
import { TechnicalDetails } from '../../components/technical-details.tsx';
import {
  bytes, clockTime, compactCount, DIAGNOSTICS_TONES, DIAGNOSTICS_WORDS, duration, toneOf,
} from '../../format.ts';
import { Status } from '../../view-primitives.tsx';

/**
 * The open task's diagnostics, each folded under its own name: its recorded event log, with raw event types and
 * sources; what it used and its efficiency counters, each measurement's source in technical details; and a support
 * bundle the owner fills.
 */
export function DiagnosticsView({ app, state }: ViewProps): React.JSX.Element {
  const [bundling, setBundling] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const efficiency = state.task?.efficiency;
  return <>
    {!state.usage && !state.activity
      ? <p className="setting-text muted">Open a task to see what it used and its event log.</p> : <>
      {(state.activity?.entries.length ?? 0) > 0 && <Fold count={state.activity!.entries.length} label="Event log">
        <ol className="timeline">{state.activity!.entries.map((entry) => <li key={entry.eventId}>
          <time>{clockTime(entry.receivedAt)}</time> <code>{entry.type}</code> <small>from {entry.source}</small>
        </li>)}</ol>
        {state.activity!.hasMore && <button disabled={state.busy} onClick={() => void app.loadMoreActivity()}
          type="button">Load older activity</button>}
      </Fold>}
      <Fold label="Usage and efficiency" summary={usageLine(state.usage?.items ?? [])}>
        {(state.usage?.items ?? []).map((usage) => <div className="list-row" key={usage.usageId}>
          <span>{usedWords(usage.value, usage.units)}<small className="muted"> at {clockTime(usage.observedAt)}</small>
          </span>
          <TechnicalDetails rows={[['Measurement', usage.providerMeasurement], ['Scope', usage.scope],
            ['Confidence', usage.confidence]]} />
        </div>)}
        {efficiency && <dl>
          <div><dt>Sessions reused</dt><dd>{efficiency.sessionReuseCount}</dd></div>
          <div><dt>Uploads avoided</dt><dd>{nullable(efficiency.uploadBytesAvoided.value, bytes)}</dd></div>
          <div><dt>Setup time</dt><dd>{nullable(efficiency.setupMaintenanceMs.value, duration)}</dd></div>
        </dl>}
      </Fold>
    </>}
    <span><button onClick={() => {
      setBundling(true);
      void app.previewDiagnostics().catch(() => {});
    }} ref={opener} type="button">Support bundle…</button></span>
    {bundling && <SupportBundleDialog app={app} onClose={() => setBundling(false)} opener={opener} state={state} />}
  </>;
}

/** The app's redacted diagnostics, each entry chosen by the owner, before a destination is chosen. */
function SupportBundleDialog({ app, state, onClose, opener }: ViewProps & {
  onClose(): void;
  opener: React.RefObject<HTMLElement | null>;
}): React.JSX.Element {
  const [included, setIncluded] = useState<string[]>([]);
  const preview = state.diagnosticsPreview;
  const available = new Set(preview?.entries.map(({ entryId }) => entryId) ?? []);
  const selected = included.filter((entryId) => available.has(entryId));
  const toggle = (entryId: string) => setIncluded(selected.includes(entryId)
    ? selected.filter((id) => id !== entryId) : [...selected, entryId]);
  return <Dialog foot={<>
    <button className="ghost" onClick={onClose} type="button">Cancel</button>
    <button className="primary" disabled={selected.length === 0} onClick={() =>
      void app.executeSupportExport(selected).then(onClose, () => {})} type="button">
      Choose a folder and export</button>
  </>} onClose={onClose} opener={opener} subtitle="You choose what goes in it; it is redacted on this Mac first."
  title="Support bundle">
    {!preview ? <p className="muted">Reading the diagnostics…</p> : <>
      {preview.writeStatus !== 'healthy' && <p className="strip compact"><Status
        text={DIAGNOSTICS_WORDS[preview.writeStatus]} tone={toneOf(DIAGNOSTICS_TONES, preview.writeStatus)} />
        {preview.writeError}</p>}
      {preview.entries.length === 0 ? <p className="muted">No diagnostic entries are available.</p>
        : <div className="check-list">{preview.entries.map((entry) => <div key={entry.entryId}>
          <label><input checked={selected.includes(entry.entryId)} onChange={() => toggle(entry.entryId)}
            type="checkbox" />{clockTime(entry.at)} · {entry.level} · {entry.event}</label>
          {entry.fields && <Fold label="Fields"><pre>{JSON.stringify(entry.fields, null, 2)}</pre></Fold>}
        </div>)}</div>}
    </>}
  </Dialog>;
}

/** One usage reading in words: Used 18.4k tokens, or Not reported. */
function usedWords(value: number | null, units: string): string {
  return value === null ? 'Not reported' : `Used ${compactCount(value)} ${units}`;
}

/** What the task used, in a few words: the latest reading, or that nothing has been reported. */
function usageLine(items: ReadonlyArray<{ value: number | null; units: string; observedAt: string }>): string {
  const latest = [...items].sort((left, right) => left.observedAt.localeCompare(right.observedAt)).at(-1);
  return latest ? usedWords(latest.value, latest.units) : 'No usage has been reported';
}

function nullable(value: number | null, format: (value: number) => string): string {
  return value === null ? 'Unknown' : format(value);
}
