import React from 'react';

import { Monogram } from '../../components/monogram.tsx';
import type { BenchEntry } from './team-model.ts';

/**
 * A note whose separators stay with the word before them, so a wrapped line never starts with one; its words read
 * exactly as the phone's card says them.
 */
function bound(note: string): React.ReactNode {
  const parts = note.split(' · ');
  return parts.map((part, index) => {
    if (index === parts.length - 1) return part;
    const words = part.split(' ');
    return <React.Fragment key={index}>{words.length > 1 && `${words.slice(0, -1).join(' ')} `}
      <span className="note-tail">{words.at(-1)} ·</span>{' '}</React.Fragment>;
  });
}

/**
 * Who the planner can call on, one target row each with its allowance: in full in the Available panel, and by product
 * and allowance only in the stage foot's Also available.
 */
export function AvailableList({ entries, compact = false }: { entries: readonly BenchEntry[]; compact?: boolean }):
  React.JSX.Element {
  return <ul className={compact ? 'available-list compact' : 'available-list'}>
    {entries.map(({ targetId, providerId, row, tone }) => <li className={`available-row tone-${tone}`} key={targetId}>
      <Monogram product={row.title} providerId={providerId} small />
      <span className="available-title">{row.title}</span>
      {!compact && row.detail && <small className="available-detail">{row.detail}</small>}
      {row.note && <small className="available-note">{bound(row.note)}</small>}
    </li>)}
  </ul>;
}
