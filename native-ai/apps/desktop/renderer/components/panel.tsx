import React, { useEffect, useId, useRef, useState } from 'react';

import { Glyph } from '../icons.tsx';
import { OverflowMenu, type MenuItem } from './overflow-menu.tsx';
import { useModal } from './use-modal.ts';

/** A panel docks only while 720 px of canvas remain beside it: 248 px of rail and 400 px of panel. */
const DOCKS = '(min-width: 1368px)';

/** Whether the window is wide enough to dock a panel beside the canvas. */
export function useDocked(): boolean {
  const [docked, setDocked] = useState(false);
  useEffect(() => {
    const media = window.matchMedia(DOCKS);
    const update = () => setDocked(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return docked;
}

/**
 * One subject's side panel, labelled by its title. Docked, it sits beside the canvas and takes focus itself when it
 * opens, Escape inside it closes it, and focus returns to what opened it. Otherwise it is an overlay drawer over the
 * canvas: a modal dialog that keeps focus inside, closed by its button, Escape or the scrim, and that keeps what needs
 * the owner at its top. Rare actions sit in its ⋯ menu.
 */
export function Panel({ title, subtitle, heading, menu, attention, docked = false, onClose, opener, id,
  className = 'panel', children }: {
  title: string;
  subtitle?: string;
  /** Drawn before the title, such as the product's monogram. */
  heading?: React.ReactNode;
  menu?: readonly MenuItem[];
  /** What needs the owner elsewhere on the screen, kept at the drawer's top since the drawer covers it. */
  attention?: { text: string; onReview(): void } | undefined;
  docked?: boolean;
  onClose(): void;
  /** The control that opened the panel, which takes focus back when it closes. */
  opener?: React.RefObject<HTMLElement | null>;
  id?: string;
  className?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const panel = useRef<HTMLElement>(null);
  const labelId = useId();
  const header = <header className="panel-heading">
    {heading}
    <strong className="panel-title" id={labelId}>{title}{subtitle && <small> · {subtitle}</small>}</strong>
    <span className="panel-tools">
      {menu && menu.length > 0 && <OverflowMenu items={menu} label={`More for ${title}`} />}
      <button aria-label={`Close ${title}`} className="icon-button ghost" onClick={onClose} type="button">
        <Glyph name="close" /></button>
    </span>
  </header>;
  if (docked) {
    return <DockedPanel className={className} id={id} labelId={labelId} onClose={onClose} opener={opener}
      panel={panel}>{header}{children}</DockedPanel>;
  }
  return <div className="panel-layer">
    <div aria-hidden="true" className="modal-scrim" onClick={onClose} />
    <ModalPanel className={className} id={id} labelId={labelId} onClose={onClose} opener={opener} panel={panel}>
      {header}
      {attention && <div className="drawer-attention" role="status"><span aria-hidden="true" className="state-dot" />
        {attention.text}<button className="link-button" onClick={attention.onReview} type="button">Review</button>
      </div>}
      {children}
    </ModalPanel>
  </div>;
}

interface Frame {
  className: string;
  id?: string | undefined;
  labelId: string;
  onClose(): void;
  opener?: React.RefObject<HTMLElement | null> | undefined;
  panel: React.RefObject<HTMLElement | null>;
  children: React.ReactNode;
}

function ModalPanel({ className, id, labelId, onClose, opener, panel, children }: Frame): React.JSX.Element {
  useModal(panel, onClose, opener);
  return <aside aria-labelledby={labelId} aria-modal="true" className={className} id={id}
    ref={panel as React.RefObject<HTMLElement>} role="dialog" tabIndex={-1}>{children}</aside>;
}

function DockedPanel({ className, id, labelId, onClose, opener, panel, children }: Frame): React.JSX.Element {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const element = panel.current;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    // The panel itself takes focus, named by its title, so no control is ringed; Tab moves into it.
    if (element) requestAnimationFrame(() => element.focus());
    return () => {
      const target = opener?.current ?? before;
      requestAnimationFrame(() => target?.isConnected && target.focus());
    };
  }, [panel, opener]);
  return <aside aria-labelledby={labelId} className={`${className} docked`} id={id}
    onKeyDown={(event) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      close.current();
    }} ref={panel as React.RefObject<HTMLElement>} tabIndex={-1}>{children}</aside>;
}
