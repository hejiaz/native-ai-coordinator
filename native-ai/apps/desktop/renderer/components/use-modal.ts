import { useEffect, useRef, type RefObject } from 'react';

import { focusFirstIn, trapTabKey } from '../focus-trap.ts';

/** Open modal surfaces, innermost last: only the innermost answers Escape and keeps Tab. */
const open: HTMLElement[] = [];

/**
 * A modal surface's keyboard contract: focus moves inside when it opens, to its first control outside `skip`, Tab
 * stays inside, Escape closes, the page behind does not scroll, and focus returns to the control that opened it, else
 * to whatever held focus before. A dialog opened from inside another answers for itself, and an Escape a menu inside it
 * already took closes nothing.
 */
export function useModal(
  container: RefObject<HTMLElement | null>, onClose: () => void, opener?: RefObject<HTMLElement | null>,
  skip?: RefObject<HTMLElement | null>,
): void {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const element = container.current;
    if (!element) return undefined;
    open.push(element);
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (event: KeyboardEvent) => {
      if (open.at(-1) !== element) return;
      if (event.key === 'Escape') {
        if (event.defaultPrevented) return;
        event.preventDefault();
        close.current();
      } else {
        trapTabKey(event, element);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    requestAnimationFrame(() => focusFirstIn(element, skip?.current));
    return () => {
      open.splice(open.indexOf(element), 1);
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = overflow;
      const target = opener?.current ?? before;
      requestAnimationFrame(() => target?.isConnected && target.focus());
    };
  }, [container, opener, skip]);
}
