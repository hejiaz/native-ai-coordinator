import React, { useState } from 'react';

import type { ViewProps } from '../../controller.ts';
import { Glyph } from '../../icons.tsx';

/**
 * The commands the team may run in the open folder once approved: the approved ones and a way to approve another.
 * Running one, its runs and Git isolation are in the task's Local commands panel.
 */
export function LocalCommands({ app, state }: ViewProps): React.JSX.Element {
  const [label, setLabel] = useState('');
  const executables = state.jobs?.availableExecutables ?? [];
  return <>
    {executables.length > 0 ? <div className="list-rows">{executables.map((item) => <div className="list-row"
      key={item.executableId}><span><code className="code-text">{item.label}</code>
        {item.allowUserArgs && <small className="muted"> takes arguments</small>}</span></div>)}</div>
      : <p className="setting-text muted">No command is approved for this folder yet.</p>}
    <div className="setting-line">
      <input aria-label="Name for the command" className="short-field"
        onChange={(event) => setLabel(event.target.value)} placeholder="Name, such as Run tests" value={label} />
      <button disabled={state.busy || !state.bootstrap?.workspaceId || !label.trim()} onClick={() => {
        const value = label.trim();
        setLabel('');
        void app.createJobTemplate(value).catch(() => {});
      }} type="button"><Glyph name="plus" small />Approve a command…</button>
    </div>
  </>;
}
