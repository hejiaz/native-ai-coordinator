/**
 * Trusted input for an offline page: what the worker's debugger input does in Chrome, done in the page's own DOM. A
 * page offers its content script a layout (`rectOf`), a hit test (`elementFromPoint`) and a frame to wait for
 * (`nextFrame`); a press, a hover or a key goes to the worker (`press`, `hover`, `key`), which sends it to the tab as
 * input, and Chrome delivers it to whatever the page draws at that point. Offline, each element the page is asked
 * about is laid out at a point of its own, 10 px apart in one row, so nothing covers anything until a test says so
 * (`cover`), and an input reaches the element drawn at its point: the full sequence a real press fires there. A test
 * that needs where an element is drawn within another lays both out at rects of their own (`place`), below that row;
 * a point there reaches the innermost element placed over it.
 *
 * The harness leaves the page's viewport as the environment states it (an offline page states none), so a failure's
 * evidence reads as it does without the harness.
 *
 * Every input is recorded (`inputs`), with the element it reached, so a test counts presses that reached the wrong
 * element. An event of the kinds input fires that this harness did not fire is the content script's own synthetic
 * event (`synthetic`), which a page can tell apart and ignore: a trusted path fires none.
 */
const PRESS = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
const HOVER = ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove'];
const KEY = ['keydown', 'keyup'];
const FIRED = Symbol('fired by trusted input');

export function withTrustedInput(environment) {
  const places = new Map();
  const byPlace = [];
  const covers = [];
  const placed = new Map();
  const inputs = [];
  const synthetic = [];
  let focused;
  const placeOf = (element) => {
    if (!places.has(element)) {
      places.set(element, byPlace.length);
      byPlace.push(element);
    }
    return places.get(element);
  };
  const shown = (element) => element.isConnected !== false && element.checkVisibility?.() !== false &&
    !element.closest?.('[hidden]');
  const covering = (element) => covers.find(({ under, over }) => shown(over) && !over.contains?.(element) &&
    (under === element || under.contains?.(element)))?.over;
  const fire = (target, types, init = {}) => {
    const view = target.ownerDocument?.defaultView;
    for (const type of types) {
      const event = view ? new view.Event(type, { bubbles: true, cancelable: true }) : { type };
      Object.defineProperty(event, FIRED, { value: true });
      for (const [name, value] of Object.entries({ button: 0, ...init })) {
        Object.defineProperty(event, name, { value, configurable: true });
      }
      // A page's own click handler set on the element (an offline page's Send) is what a press's click runs; an
      // element of a page without a document (content-fixture.js) counts its clicks itself.
      if (type === 'click' && (Object.hasOwn(target, 'click') || (!view && typeof target.click === 'function'))) {
        target.click();
      } else target.dispatchEvent(event);
    }
  };
  // Every event of a kind input fires that reaches the document is checked for having been fired here.
  const document = environment.documentElement?.ownerDocument;
  for (const type of [...PRESS, ...HOVER, ...KEY]) {
    document?.addEventListener(type, (event) => {
      if (!event[FIRED]) synthetic.push({ type, target: event.target });
    }, true);
  }
  environment.rectOf = (element) => {
    if (placed.has(element)) return placed.get(element);
    const left = placeOf(element) * 10;
    return { left, top: 0, right: left + 8, bottom: 8, x: left, y: 0, width: 8, height: 8 };
  };
  environment.elementFromPoint = (x, y) => {
    const over = [...placed].filter(([element, rect]) => shown(element) && x >= rect.left && x < rect.right &&
      y >= rect.top && y < rect.bottom).map(([element]) => element);
    const inner = over.find((element) => !over.some((other) => other !== element && element.contains?.(other)));
    if (inner) return covering(inner) ?? inner;
    const element = byPlace[Math.floor(x / 10)];
    if (!element || y < 0 || y > 8 || !shown(element)) return null;
    return covering(element) ?? element;
  };
  environment.nextFrame = async () => {};
  // A press that is a submit's Send names that submit (`send`), as the worker reads it (see pageInput). A press made
  // for a control (`reaches`, the press path's rule for what reaches it) and delivered to anything that does not is
  // stopped where it arrives, as the content script stops it at the window (content-script.js): the page takes nothing
  // from it, and the press answers what it reached.
  environment.press = async ({ x, y }, { reaches, send } = {}) => {
    const target = environment.elementFromPoint(x, y);
    inputs.push({ kind: 'press', x, y, target, atMs: environment.nowMs?.(), ...(send === undefined ? {} : { send }) });
    if (!target) return {};
    if (reaches && !reaches(target)) return { reached: target };
    focused = target;
    fire(target, PRESS);
    return {};
  };
  environment.hover = async ({ x, y }) => {
    const target = environment.elementFromPoint(x, y);
    inputs.push({ kind: 'hover', x, y, target });
    if (target) fire(target, HOVER, { button: -1 });
  };
  // A key goes to what has focus; with nothing focused, to the page's body, as Chrome delivers it.
  environment.key = async (key) => {
    const target = focused?.isConnected !== false && focused ? focused : document?.body;
    inputs.push({ kind: 'key', key, target });
    if (target) fire(target, KEY, { key });
  };
  return {
    inputs,
    synthetic,
    /** The elements presses reached, in order. */
    pressed: () => inputs.filter(({ kind }) => kind === 'press').map(({ target }) => target),
    keys: () => inputs.filter(({ kind }) => kind === 'key').map(({ key }) => key),
    /** Draws `over` on top of `under` (and everything inside it) until `over` is removed or hidden. */
    cover: (under, over) => { covers.push({ under, over }); },
    /** Lays `element` out at `{ left, top, width, height }`, which lies below the row (top 100 or more). */
    place: (element, { left, top, width, height }) => {
      placed.set(element, { left, top, right: left + width, bottom: top + height, x: left, y: top, width, height });
    },
  };
}
