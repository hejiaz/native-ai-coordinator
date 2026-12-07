import React, { useId, useRef } from 'react';

import { Glyph } from '../icons.tsx';
import { useModal } from './use-modal.ts';

/**
 * The phone's sheet: one subject rising from the bottom of the screen over a scrim, labelled by its title. Focus
 * stays inside; Close, Escape or the scrim closes it and focus returns to what opened it. It keeps clear of the
 * safe-area insets, as the composer does.
 */
export function Sheet({ title, onClose, opener, children }: {
  title: string;
  onClose(): void;
  opener?: React.RefObject<HTMLElement | null>;
  children: React.ReactNode;
}): React.JSX.Element {
  const sheet = useRef<HTMLDivElement>(null);
  const labelId = useId();
  useModal(sheet, onClose, opener);
  return <div className="sheet-layer">
    <div aria-hidden="true" className="modal-scrim" onClick={onClose} />
    <div aria-labelledby={labelId} aria-modal="true" className="remote-sheet" ref={sheet} role="dialog">
      <header className="sheet-heading">
        <strong className="sheet-title" id={labelId}>{title}</strong>
        <button aria-label={`Close ${title}`} className="icon-button ghost" onClick={onClose} type="button">
          <Glyph name="close" /></button>
      </header>
      <div className="sheet-body">{children}</div>
    </div>
  </div>;
}
