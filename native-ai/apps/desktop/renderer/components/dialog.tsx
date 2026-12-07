import React, { useId, useRef } from 'react';

import { Glyph } from '../icons.tsx';
import { useModal } from './use-modal.ts';

/**
 * A dialog over the screen that previews, chooses or asks before anything happens: its title and one line of what it is
 * for beside a close button, a body that scrolls, and a foot with its actions. Focus opens on its first choice, never
 * on the close button, and stays inside; Escape, the close button or the scrim closes it, and focus returns to the
 * control that opened it.
 */
export function Dialog({ title, subtitle, onClose, opener, foot, className, children }: {
  title: string;
  subtitle?: string | undefined;
  onClose(): void;
  opener?: React.RefObject<HTMLElement | null> | undefined;
  foot?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const dialog = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLElement>(null);
  const heading = useId();
  useModal(dialog, onClose, opener, head);
  return <div className="modal-layer">
    <div aria-hidden="true" className="modal-scrim" onClick={onClose} />
    <div aria-labelledby={heading} aria-modal="true" className={className ? `dialog ${className}` : 'dialog'}
      ref={dialog} role="dialog">
      <header className="dialog-heading" ref={head}>
        <div><h2 id={heading}>{title}</h2>{subtitle && <p className="dialog-sub">{subtitle}</p>}</div>
        <button aria-label={`Close ${title}`} className="icon-button ghost" onClick={onClose} type="button">
          <Glyph name="close" /></button>
      </header>
      <div className="dialog-body">{children}</div>
      {foot && <footer className="dialog-foot">{foot}</footer>}
    </div>
  </div>;
}
