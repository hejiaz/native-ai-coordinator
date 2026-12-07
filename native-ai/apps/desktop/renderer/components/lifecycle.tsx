import React from 'react';

import type { Lifecycle as Axes } from '../../shared/contracts.ts';

const AXES = [
  ['delivery', 'Delivery'], ['turn', 'Turn'], ['artifact', 'Artifact'], ['assignment', 'Assignment'],
  ['cancellation', 'Cancellation'],
] as const satisfies ReadonlyArray<readonly [keyof Axes, string]>;

/**
 * One step's independent lifecycle axes, as recorded, for technical details only; the state people read is the
 * seat's activity from main.
 */
export function Lifecycle({ lifecycle, step }: { lifecycle: Axes; step?: string }): React.JSX.Element {
  return <>
    {step && <p className="lifecycle-step">{step}</p>}
    <dl aria-label={step ? `${step}: lifecycle` : 'Lifecycle'} className="lifecycle">
      {AXES.map(([axis, label]) => <div key={axis}><dt>{label}</dt><dd>{lifecycle[axis]}</dd></div>)}
    </dl>
  </>;
}
