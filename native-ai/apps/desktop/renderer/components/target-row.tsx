import React from 'react';

import type { TargetRow } from '../target-display.ts';

/** One target row: the product, what tells it apart, and its note. */
export function TargetRowView({ row, tone }: { row: TargetRow; tone?: 'ok' | 'warning' | 'muted' }): React.JSX.Element {
  return <span className={`target-row${tone ? ` tone-${tone}` : ''}`}>
    <strong>{row.title}</strong>{row.detail && <small> {row.detail}</small>}
    {row.note && <small className="target-row-note">{row.note}</small>}
  </span>;
}
