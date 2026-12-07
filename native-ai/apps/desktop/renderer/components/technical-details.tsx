import React, { createContext, useContext } from 'react';

import { Fold } from './fold.tsx';

/** Whether every technical details disclosure starts open: the owner's Show technical details setting. */
export const TechnicalDetailsOpen = createContext(false);

/** Changes that setting, where the page offers the switch. */
export const ChangeTechnicalDetails = createContext<((show: boolean) => void) | undefined>(undefined);

/**
 * Ids, hashes, raw values and lifecycle axes, in a fold closed by default and drawn only once opened; not drawn at all
 * with nothing in it. Labels are words, values are monospace.
 */
export function TechnicalDetails({ rows = [], children }: {
  rows?: ReadonlyArray<readonly [string, string]>;
  children?: React.ReactNode;
}): React.JSX.Element | null {
  const open = useContext(TechnicalDetailsOpen);
  if (rows.length === 0 && React.Children.toArray(children).length === 0) return null;
  return <Fold className="technical-details" defaultOpen={open} label="Technical details">
    {rows.length > 0 && <dl>{rows.map(([label, value]) =>
      <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
    {children}
  </Fold>;
}
