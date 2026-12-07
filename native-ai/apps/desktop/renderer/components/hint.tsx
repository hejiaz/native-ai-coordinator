import React, { useId, useState } from 'react';

/**
 * A short fact one step away: shown on hover or keyboard focus beside what it explains, hidden again on leave, blur
 * or Escape. Never the only route to what a decision needs.
 */
export function Hint({ text, children }: { text: string; children: React.ReactNode }): React.JSX.Element {
  const [shown, setShown] = useState(false);
  const id = useId();
  return <span aria-describedby={shown ? id : undefined} className="hint" onBlur={() => setShown(false)}
    onFocus={() => setShown(true)} onKeyDown={(event) => { if (event.key === 'Escape') setShown(false); }}
    onMouseEnter={() => setShown(true)} onMouseLeave={() => setShown(false)} tabIndex={0}>
    {children}
    {shown && <span className="hint-text" id={id} role="tooltip">{text}</span>}
  </span>;
}
