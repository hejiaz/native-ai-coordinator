/** The fake provider page and its app-owned surface profile, shared by the content-operation tests. */
import { withTrustedInput } from './trusted-input.js';

export const binding = {
  surfaceKey: {
    providerId: 'openai', accountBindingId: 'account-binding-1', nativeModeId: 'chat',
    modelId: 'provider_default', effortId: 'provider_default',
  },
  providerOrigin: 'https://chatgpt.com',
  browserProfileId: 'work-profile',
  accountId: 'account-1',
  conversationLocator: 'https://chatgpt.com/c/conversation-1',
  browserTargetId: 'tab:8',
};
export const CONVERSATION_ID = 'conversation-1';
/** The attribute the fixture page keys each message it draws by, as a provider keys its message units. */
export const UNIT_KEY = 'data-turn-key';
export const NEW_CHAT = 'https://chatgpt.com/';

export const profile = {
  schemaVersion: 1,
  id: 'fixture-v1',
  providerOrigin: binding.providerOrigin,
  newChatUrl: NEW_CHAT,
  browserProfileId: binding.browserProfileId,
  identity: {
    account: { selector: '#account', attribute: 'aria-label' },
    conversation: { selector: '[data-conversation]', attribute: 'data-conversation' },
  },
  selection: {
    nativeMode: { selector: '[data-mode]', attribute: 'data-mode' },
    model: { selector: '[data-model]', attribute: 'data-model' },
    effort: { selector: '[data-effort]', attribute: 'data-effort' },
  },

  controls: {
    composer: '[data-composer]',
    submit: '[data-submit]',
    busy: '[data-busy]',
    userTurn: '[data-user-turn]',
    response: { selector: '[data-response]', finished: '[data-finished]' },
    // Each message the fixture page draws is its own unit, keyed by the page (see FakePage).
    turnUnit: { selector: `[${UNIT_KEY}]`, key: UNIT_KEY },
  },
};

export class FakeElement {
  /** `holds`: the elements drawn inside this one (a reply's status card, say), which it contains. */
  constructor({ attributes = {}, text = '', value, holds = [], tagName = 'DIV' } = {}) {
    this.tagName = tagName;
    this.attributes = new Map(Object.entries(attributes));
    this.textContent = text;
    this.value = value;
    this.holds = holds;
    this.clicked = 0;
    this.events = [];
  }

  #text = '';
  /** A fixture element draws its text as one text node, as a page's element holding only text does. */
  get textContent() { return this.#text; }
  set textContent(text) {
    this.#text = String(text ?? '');
    this.childNodes = this.#text === '' ? [] : [{ nodeType: 3, textContent: this.#text, parentElement: this }];
  }

  getAttribute(name) { return this.attributes.get(name) ?? null; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  // A fixture element's descendants are what it holds; a selector query of one finds none.
  querySelectorAll() { return []; }
  contains(other) { return other === this || this.holds.some((held) => held.contains(other)); }
  /** Matches a class (`.name`) or an attribute (`[name]`) selector, the two the fixture contracts name on an element. */
  matches(selector) {
    const named = /^\.([\w-]+)$/.exec(selector)?.[1];
    if (named !== undefined) return String(this.getAttribute('class') ?? '').split(/\s+/).includes(named);
    const attribute = /^\[([\w-]+)\]$/.exec(selector)?.[1];
    return attribute !== undefined && this.getAttribute(attribute) !== null;
  }
  /** Each fixture element is its own unit: it is the closest match of a selector it matches, and nothing else is. */
  closest(selector) { return this.matches(selector) ? this : null; }
  click() { this.clicked += 1; }
  dispatchEvent(event) { this.events.push(event.type); return true; }
}

/**
 * The fixture page's elements by selector, in page order, as a page draws them: an element no list held is drawn at
 * the page's end when a list first holds it, and leaves the page once no list holds it, so one taken out and put back
 * is drawn again at the end. `*` lists every element on the page in page order, as a page's own query does, and the
 * unit selector lists each keyed message. A descendant selector of two listed selectors (`outer inner`) lists each
 * element `inner` lists that an element `outer` lists holds. Each message the page draws (one `messages` names) is
 * keyed then by the page, unless the test keyed it: an empty key is a message the page has not keyed yet.
 */
export class FakePage extends Map {
  #places = new Map();
  #drawn = 0;
  #messages;

  constructor(entries = [], messages = ['[data-user-turn]', '[data-response]']) {
    super();
    this.#messages = new Set(messages);
    for (const [selector, elements] of entries) this.set(selector, elements);
  }

  set(selector, elements) {
    const before = super.get(selector) ?? [];
    super.set(selector, elements);
    for (const element of before) {
      if (!elements.includes(element) && ![...super.values()].some((list) => list.includes(element))) {
        this.#places.delete(element);
      }
    }
    for (const element of elements) {
      if (!this.#places.has(element)) this.#places.set(element, this.#drawn++);
      if (this.#messages.has(selector) && element.getAttribute(UNIT_KEY) === null) {
        element.setAttribute(UNIT_KEY, `unit-${this.#places.get(element)}`);
      }
    }
    return this;
  }

  get(selector) {
    const drawn = () => [...this.#places.keys()].sort((one, other) => this.#places.get(one) - this.#places.get(other));
    if (selector === '*') return drawn();
    if (selector === '[data-finished]') return drawn().filter((element) => element.matches(selector));
    if (selector === `[${UNIT_KEY}]`) return drawn().filter((element) => element.getAttribute(UNIT_KEY));
    return super.get(selector) ?? this.#descendants(selector);
  }

  #descendants(selector) {
    for (let at = selector.indexOf(' '); at !== -1; at = selector.indexOf(' ', at + 1)) {
      const [outer, inner] = [super.get(selector.slice(0, at)), super.get(selector.slice(at + 1))];
      if (outer && inner) {
        return inner.filter((element) => outer.some((holder) => holder !== element && holder.contains(element)));
      }
    }
    return undefined;
  }
}

/** Shows a turn's text in the fixture page's composer, as the write before a submit leaves it. */
export function holdText(environment, text) {
  environment.queryAll('[data-composer]')[0].value = text;
}

export function fixture() {
  const account = new FakeElement({ attributes: { 'aria-label': binding.accountId } });
  const conversation = new FakeElement({ attributes: { 'data-conversation': CONVERSATION_ID } });
  const composer = new FakeElement({ value: '' });
  const submit = new FakeElement();
  // Like a provider page, Send takes the composer's text into the transcript as the user's message and clears it.
  submit.click = () => {
    submit.clicked += 1;
    elements.set('[data-user-turn]', [...elements.get('[data-user-turn]'), new FakeElement({ text: composer.value })]);
    composer.value = '';
  };
  const busy = new FakeElement();
  const response = new FakeElement({ attributes: { [UNIT_KEY]: 'response-1' }, text: 'The result is ready.' });
  const mode = new FakeElement({ attributes: { 'data-mode': 'chat' } });
  const model = new FakeElement({ attributes: { 'data-model': 'provider_default' } });
  const effort = new FakeElement({ attributes: { 'data-effort': 'provider_default' } });
  const elements = new FakePage([
    ['#account', [account]],
    ['[data-conversation]', [conversation]],
    ['[data-composer]', [composer]],
    ['[data-submit]', [submit]],
    ['[data-busy]', []],
    // The message the page's earlier reply answers, and that reply.
    ['[data-user-turn]', [new FakeElement({ text: 'An earlier turn.' })]],
    ['[data-response]', [response]],
    ['[data-mode]', [mode]],
    ['[data-model]', [model]],
    ['[data-effort]', [effort]],
  ]);
  // Advancing time never completes a reply; finishResponse explicitly renders its terminal evidence.
  let nowMs = 1_000;
  const environment = {
    href: binding.conversationLocator,
    loadedAtMs: 0,
    queryAll: (selector) => elements.get(selector) ?? [],
    createEvent: (type) => ({ type }),
    nowMs: () => nowMs,
  };
  // A press reaches the element drawn at its point as trusted input does (see trusted-input.js): Send's click.
  environment.trusted = withTrustedInput(environment);
  return {
    elements: { composer, submit, busy, response },
    elementMap: elements,
    quiet: () => { nowMs += 1_000; },
    environment,
  };
}

/**
 * The app's record of each sent turn, as its adapter keeps it: its prepare's anchor, its text, and when it was sent.
 * The returned function gives a request as the app sends it: a submit's turn is recorded, and every reading of a
 * recorded turn (observe, collect) carries its record; the page keeps none.
 */
export function turnRecords() {
  const records = new Map();
  return (request, environment) => {
    const { operation, payload } = request ?? {};
    if (operation === 'submit' && typeof payload?.text === 'string') {
      records.set(payload.attemptId, {
        nativeAttemptAnchor: payload.nativeAttemptAnchor, textStart: payload.text, startedAtMs: environment.nowMs(),
      });
    }
    const record = (operation === 'observe' || operation === 'collect') && records.get(payload?.attemptId);
    return record ? { ...request, payload: { ...record, ...payload } } : request;
  };
}

/**
 * The fixture page as its document reads: visible, or hidden (`hide`), as a page without focus emulation behind its
 * window's own page or in a covered or minimized window reads, until `reveal`. It shows no reply yet, and `advance`
 * moves its clock.
 */
export function pageIn(visibility) {
  const page = fixture();
  const { environment } = page;
  let nowMs = 1_000;
  environment.nowMs = () => nowMs;
  environment.visibilityState = visibility;
  page.elementMap.set('[data-response]', []);
  const advance = (ms) => { nowMs += ms; };
  return {
    ...page,
    advance,
    quiet: () => advance(1_000),
    reveal() { environment.visibilityState = 'visible'; },
    hide() { environment.visibilityState = 'hidden'; },
  };
}

/** The fixture provider marks this response itself as terminal, independently of elapsed silence. */
export function finishResponse(environment, selectedProfile = profile) {
  const response = environment.queryAll(selectedProfile.controls.response.selector).at(-1);
  if (!response) throw new Error('the fixture has no response to finish');
  response.setAttribute('data-finished', 'true');
}

/** Synthetic provider footers, based on the terminal controls independently captured for each page. */
export const TERMINAL_MARKUP = {
  anthropic: '<div data-testid="message-actions"></div>',
  google: '<message-actions footer></message-actions>',
  xai: '<div data-testid="response-footer-actions"><button aria-label="Copy response"></button></div>',
  moonshot: '<div class="segment-assistant-actions"></div>',
  zhipu: '<button class="regenerate-response-button"></button>',
  deepseek: '<div role="button" class="ds-button--iconLabelTertiary"></div>',
};

/** Draws the captured terminal state or footer inside the response's own provider unit. */
export function finishProviderResponse(providerId, selectedProfile, environment) {
  const html = TERMINAL_MARKUP[providerId];
  const response = environment.queryAll(selectedProfile.controls.response.selector).at(-1);
  const unit = response?.closest(selectedProfile.controls.turnUnit.selector);
  if (!unit) throw new Error(`the ${providerId} fixture response has no turn unit`);
  if (providerId === 'openai') {
    const terminal = response.ownerDocument.createElement('div');
    terminal.setAttribute('data-talvt-turn-state', 'complete');
    response.parentNode.insertBefore(terminal, response);
    terminal.append(response);
    return true;
  }
  if (!html) throw new Error(`the ${providerId} fixture has no captured terminal marker`);
  unit.insertAdjacentHTML('beforeend', html);
  return true;
}
