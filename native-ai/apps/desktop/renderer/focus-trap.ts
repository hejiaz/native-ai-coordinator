const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'a[href]',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

export function focusTrapDestination(
  currentIndex: number,
  itemCount: number,
  backwards: boolean,
): number | undefined {
  if (itemCount < 1) return undefined;
  if (backwards && currentIndex <= 0) return itemCount - 1;
  if (!backwards && currentIndex >= itemCount - 1) return 0;
  return undefined;
}

/** Focuses the first control in `container` outside `skip`, such as a dialog's close button, else its first control. */
export function focusFirstIn(container: HTMLElement, skip?: HTMLElement | null): void {
  const elements = focusableElements(container);
  (elements.find((element) => !skip?.contains(element)) ?? elements[0] ?? container).focus();
}

export function trapTabKey(event: KeyboardEvent, container: HTMLElement): void {
  if (event.key !== 'Tab') return;
  const elements = focusableElements(container);
  if (elements.length === 0) {
    event.preventDefault();
    container.focus();
    return;
  }
  const currentIndex = elements.indexOf(document.activeElement as HTMLElement);
  const destination = currentIndex < 0
    ? event.shiftKey ? elements.length - 1 : 0
    : focusTrapDestination(currentIndex, elements.length, event.shiftKey);
  if (destination === undefined) return;
  event.preventDefault();
  elements[destination]!.focus();
}

/** Where a menu's arrow, Home or End key moves focus among `count` items, wrapping at either end; else undefined. */
export function menuDestination(key: string, index: number, count: number): number | undefined {
  if (count < 1) return undefined;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key === 'ArrowDown') return (index + 1) % count;
  if (key === 'ArrowUp') return (index - 1 + count) % count;
  return undefined;
}

function focusableElements(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
    .filter((element) => element.getAttribute('aria-hidden') !== 'true' && element.tabIndex >= 0 &&
      element.getClientRects().length > 0);
}
