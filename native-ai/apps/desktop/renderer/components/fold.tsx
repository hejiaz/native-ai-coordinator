import React, { useState } from 'react';

/**
 * The one way to expand in place: a summary line, with a count where it helps and a quiet summary of what it holds,
 * and content drawn only once opened. Never for something the owner must act on. A change to `defaultOpen` (Show
 * technical details) opens or closes it.
 */
export function Fold({ label, count, summary, defaultOpen = false, className = 'fold', children }: {
  label: React.ReactNode;
  count?: number;
  /** What it holds in a few words, after its label: 2 chosen, Claude Code. */
  summary?: string | undefined;
  defaultOpen?: boolean;
  className?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const [open, setOpen] = useState(defaultOpen);
  const [followed, setFollowed] = useState(defaultOpen);
  if (followed !== defaultOpen) {
    setFollowed(defaultOpen);
    setOpen(defaultOpen);
  }
  return <details className={className} onToggle={(event) => setOpen(event.currentTarget.open)} open={open}>
    <summary>{label}{count !== undefined && ` (${count})`}
      {summary && <span className="fold-summary"> · {summary}</span>}</summary>
    {open && children}
  </details>;
}
