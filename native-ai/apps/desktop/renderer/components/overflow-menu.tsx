import React, { useEffect, useRef, useState } from 'react';

import { menuDestination } from '../focus-trap.ts';

export interface MenuItem {
  label: string;
  onSelect(): void;
  disabled?: boolean;
}

/**
 * The ⋯ menu for one object's rare and destructive actions; or, `named`, a menu whose button reads its label; or a menu
 * whose button shows `trigger` and is named by its label. Arrow keys, Home and End move between items and wrap; Escape
 * or a click outside closes it and returns focus to its button.
 */
export function OverflowMenu({ label, items, named = false, trigger, className }: {
  label: string;
  items: readonly MenuItem[];
  named?: boolean;
  trigger?: React.ReactNode;
  className?: string;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) button.current?.focus();
  };
  useEffect(() => {
    if (!open) return undefined;
    menu.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])')?.focus();
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !button.current?.contains(target)) close(false);
    };
    document.addEventListener('mousedown', outside);
    return () => document.removeEventListener('mousedown', outside);
  }, [open]);
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const entries = [...menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])') ?? []];
    if (event.key === 'Escape') { event.preventDefault(); close(true); return; }
    if (event.key === 'Tab') { close(false); return; }
    const current = entries.indexOf(document.activeElement as HTMLButtonElement);
    const next = menuDestination(event.key, current, entries.length);
    if (next === undefined) return;
    event.preventDefault();
    entries[next]?.focus();
  };
  const look = trigger ? 'custom-trigger' : named ? 'text-button' : 'icon-button';
  return <span className={className ? `overflow ${className}` : 'overflow'}>
    <button aria-expanded={open} aria-haspopup="menu" aria-label={named && !trigger ? undefined : label}
      className={`overflow-trigger ${look}`} onClick={() => setOpen((value) => !value)}
      ref={button} type="button">{trigger ?? (named ? label : '⋯')}</button>
    {open && <div aria-label={label} className="overflow-menu" onKeyDown={onKeyDown} ref={menu} role="menu">
      {items.map((item) => <button disabled={item.disabled} key={item.label} onClick={() => {
        close(true);
        item.onSelect();
      }} role="menuitem" type="button">{item.label}</button>)}
    </div>}
  </span>;
}
