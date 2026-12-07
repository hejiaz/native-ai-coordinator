import React from 'react';

/**
 * The one bar that saves edited settings, docked at the foot of the page: it names what changed, offers Discard and a
 * filled Save, and is drawn only while something is unsaved. `children` holds what saving would do, such as a
 * policy's preview.
 */
export function SaveBar({ changes, saveLabel, onSave, onDiscard, saveDisabled = false, children }: {
  changes: readonly string[];
  saveLabel: string;
  onSave(): void;
  onDiscard(): void;
  saveDisabled?: boolean;
  children?: React.ReactNode;
}): React.JSX.Element | null {
  if (changes.length === 0) return null;
  const named = changes.length === 1 ? changes[0]
    : `${changes.slice(0, -1).join(', ')} and ${changes.at(-1)}`;
  return <div className="save-bar-dock"><div aria-label="Unsaved changes" className="save-bar" role="region">
    <p><strong>Unsaved changes</strong> · {named}</p>
    {children}
    <div className="actions">
      <button className="ghost" onClick={onDiscard} type="button">Discard</button>
      <button className="primary" disabled={saveDisabled} onClick={onSave} type="button">{saveLabel}</button>
    </div>
  </div></div>;
}
