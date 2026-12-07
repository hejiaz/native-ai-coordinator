import React from 'react';

/**
 * The one on/off control: a switch named by its words, or by `label` where it stands in a column with no words of its
 * own. `lite` draws it outlined, for a tree of switches where solid teal would crowd a page with nothing moving.
 */
export function Switch({ checked, label, onChange, disabled = false, lite = false, children }: {
  checked: boolean;
  label?: string;
  onChange(checked: boolean): void;
  disabled?: boolean;
  lite?: boolean;
  children?: React.ReactNode;
}): React.JSX.Element {
  return <button aria-checked={checked} aria-label={label} className={`switch${lite ? ' lite' : ''}`}
    disabled={disabled} onClick={() => onChange(!checked)} role="switch" type="button">
    <span aria-hidden="true" className="switch-track" />{children}
  </button>;
}
