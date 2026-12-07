import React from 'react';

export interface SegmentedOption<T extends string> {
  id: T;
  label: string;
  /** Why this choice cannot be made now, when it cannot; shown as its hint. */
  unavailable?: string | undefined;
  /** A class for a choice drawn with a mark of its own, such as Live's dot. */
  className?: string;
}

/**
 * One choice among a few, as a row of segments: a radio group the arrow keys, Home and End move through, wrapping at
 * either end and skipping a choice that cannot be made now.
 */
export function Segmented<T extends string>({ label, options, value, onChange, disabled = false, small = false }: {
  label: string;
  options: ReadonlyArray<SegmentedOption<T>>;
  value: T;
  onChange(next: T): void;
  disabled?: boolean;
  small?: boolean;
}): React.JSX.Element {
  const move = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
    if (step === 0 && event.key !== 'Home' && event.key !== 'End') return;
    const order = event.key === 'Home' ? options.map((_, at) => at)
      : event.key === 'End' ? options.map((_, at) => options.length - 1 - at)
      : options.map((_, at) => (index + step * (at + 1) + options.length * options.length) % options.length);
    const next = order.find((at) => !options[at]!.unavailable);
    if (next === undefined || next === index) return;
    event.preventDefault();
    onChange(options[next]!.id);
    const radios = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    requestAnimationFrame(() => radios?.[next]?.focus());
  };
  return <div aria-label={label} className={small ? 'segmented small' : 'segmented'} role="radiogroup">
    {options.map((option, index) => <button aria-checked={value === option.id}
      className={[option.className, value === option.id ? 'selected' : ''].filter(Boolean).join(' ')}
      disabled={disabled || option.unavailable !== undefined}
      key={option.id} onClick={() => onChange(option.id)} onKeyDown={(event) => move(event, index)} role="radio"
      tabIndex={value === option.id ? 0 : -1} title={option.unavailable} type="button">{option.label}</button>)}
  </div>;
}
