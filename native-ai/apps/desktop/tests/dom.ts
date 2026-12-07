import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';

/**
 * A page for driving rendered views offline: linkedom's document with the little a browser adds that the renderer
 * relies on, namely keyboard focus (`focus`, `activeElement`, focus events), a layout that reports every attached
 * element as drawn, animation frames, and media queries that never match. Events carry their key as a browser's do.
 */
const page = parseHTML('<!doctype html><html><head></head><body></body></html>');
const { window, document } = page;
type Element = InstanceType<typeof page.HTMLElement>;

let focused: Element | null = null;
Object.defineProperty(document, 'activeElement', { configurable: true, get: () => focused ?? document.body });
// Native details.open reflects its attribute, including a parent already opened by React.
// Nested toggle handlers must not read an undefined parent state from the test DOM.
Object.defineProperty(window.HTMLElement.prototype, 'open', { configurable: true,
  get(this: Element) { return this.hasAttribute('open'); },
  set(this: Element, value: boolean) { if (value) this.setAttribute('open', ''); else this.removeAttribute('open'); } });
Object.assign(window.HTMLElement.prototype, {
  focus(this: Element) {
    if (focused === this || !this.isConnected) return;
    const previous = focused;
    focused = this;
    if (previous) previous.dispatchEvent(event('focusout', { relatedTarget: this }));
    this.dispatchEvent(event('focusin', previous ? { relatedTarget: previous } : {}));
  },
  blur(this: Element) {
    if (focused !== this) return;
    focused = null;
    this.dispatchEvent(event('focusout'));
  },
  getClientRects(this: Element) { return this.isConnected ? [{ width: 1, height: 1 }] : []; },
  getBoundingClientRect() { return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
  scrollIntoView() {},
});
class ResizeObserver { observe() {} unobserve() {} disconnect() {} }
/** As a browser reads it: the tabindex attribute, else 0 for a control that takes focus by default, else -1. */
Object.defineProperty(window.HTMLElement.prototype, 'tabIndex', { configurable: true, get(this: Element) {
  const attribute = this.getAttribute('tabindex');
  if (attribute !== null) return Number(attribute);
  return /^(BUTTON|INPUT|SELECT|TEXTAREA)$/.test(this.tagName) || (this.tagName === 'A' && this.hasAttribute('href'))
    ? 0 : -1;
} });
// A textarea's default value is its text, as a browser's is: React sets it to draw a field's first value.
Object.defineProperty(window.HTMLTextAreaElement.prototype, 'defaultValue', { configurable: true,
  get(this: Element) { return this.textContent; },
  set(this: Element, value: string) { this.textContent = value; } });
// A number field's value as a number, as a browser reads it: the Plan dialog's limits read it so.
Object.defineProperty(window.HTMLInputElement.prototype, 'valueAsNumber', { configurable: true,
  get(this: { value: string }) { return this.value === '' ? Number.NaN : Number(this.value); } });
// React feature-tests input events on the document, and falls back to an old IE path where it finds none.
Object.assign(document, { oninput: null });
const media = { matches: false, addEventListener() {}, removeEventListener() {} };
Object.assign(window, { matchMedia: () => media });
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Node: window.Node, Element: window.Element, ResizeObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
  CSS: { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, (character) => `\\${character}`) },
  requestAnimationFrame: (callback: (time: number) => void) => setTimeout(() => callback(Date.now()), 0),
  cancelAnimationFrame: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
});
const { createRoot } = await import('react-dom/client');

/** A bubbling event of `type` with the extra fields a browser's keyboard or focus event carries. */
function event(type: string, fields: Record<string, unknown> = {}) {
  return Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), fields);
}

/** Waits for effects, state updates and the animation frames they asked for. */
export async function settle(): Promise<void> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
}

export interface Mounted {
  root: Element;
  /** The first element matching `selector` whose text is `text`, if given: to act on, never to hand to assert. */
  find(selector: string, text?: string): Element | undefined;
  /** Whether the page holds an element matching `selector` whose text is `text`, if given. */
  has(selector: string, text?: string): boolean;
  click(target: Element): Promise<void>;
  key(target: Element, key: string, fields?: Record<string, unknown>): Promise<void>;
  /** Replaces a field's text as typing does: through the element's own value setter, then an input event. */
  type(target: Element, text: string): Promise<void>;
  /** Picks a select's option by its value, as choosing it does: through the value setter, then a change event. */
  choose(target: Element, value: string): Promise<void>;
  /** Opens or closes a disclosure as clicking its summary does: its open state, then a toggle event. */
  toggle(target: Element, open?: boolean): Promise<void>;
  focus(target: Element): Promise<void>;
  blur(target: Element): Promise<void>;
  unmount(): Promise<void>;
}

export function activeElement(): Element {
  return document.activeElement as Element;
}

/** Whether keyboard focus is on `target`. */
export function isFocused(target: object | null | undefined): boolean {
  return target !== null && target !== undefined && document.activeElement === target;
}

/**
 * What a person reads in `node`: its words, each element's apart from the next, and nothing for no node. Tests assert
 * on this, on `has` and on `isFocused`, never on a node: assert describes a failing value at depth 1000, getters
 * included, and a node links to its whole document, so that description never finishes.
 */
export function text(node: { innerHTML: string } | null | undefined): string {
  return (node?.innerHTML ?? '').replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, '\'').replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ').trim();
}

/** Renders `element` into a fresh container on the page and returns ways to drive it. */
export async function mount(element: React.ReactElement): Promise<Mounted> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  let root: Root | undefined;
  await act(async () => {
    root = createRoot(host as unknown as globalThis.Element);
    root.render(element);
  });
  await settle();
  const find = (selector: string, text?: string) => [...document.querySelectorAll(selector)]
    .find((candidate) => text === undefined || candidate.textContent?.trim() === text) as Element | undefined;
  return {
    root: host,
    find,
    has: (selector, text) => find(selector, text) !== undefined,
    async click(target) {
      await act(async () => { target.dispatchEvent(event('click', { button: 0 })); });
      await settle();
    },
    async key(target, key, fields = {}) {
      await act(async () => { target.dispatchEvent(event('keydown', { key, ...fields })); });
      await settle();
    },
    async type(target, text) {
      await act(async () => {
        // React watches the instance's value, so the change goes through the prototype's setter as a browser's does.
        let prototype = Object.getPrototypeOf(target) as object | null;
        while (prototype && !Object.getOwnPropertyDescriptor(prototype, 'value')?.set) {
          prototype = Object.getPrototypeOf(prototype) as object | null;
        }
        const setter = prototype && Object.getOwnPropertyDescriptor(prototype, 'value')!.set!;
        if (setter) setter.call(target, text);
        else Object.assign(target, { value: text });
        target.dispatchEvent(event('input'));
      });
      await settle();
    },
    async choose(target, value) {
      await act(async () => {
        // The page's select reads its value from the option marked selected.
        for (const option of target.querySelectorAll('option')) {
          if (option.getAttribute('value') === value) option.setAttribute('selected', '');
          else option.removeAttribute('selected');
        }
        target.dispatchEvent(event('change'));
      });
      await settle();
    },
    async toggle(target, open = true) {
      await act(async () => {
        if (open) target.setAttribute('open', ''); else target.removeAttribute('open');
        Object.assign(target, { open });
        target.dispatchEvent(new window.Event('toggle'));
      });
      await settle();
    },
    async focus(target) {
      await act(async () => { target.focus(); });
      await settle();
    },
    async blur(target) {
      await act(async () => { target.blur(); });
      await settle();
    },
    async unmount() {
      await act(async () => root?.unmount());
      host.remove();
      focused = null;
    },
  };
}
