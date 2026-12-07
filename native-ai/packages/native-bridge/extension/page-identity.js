// The signed-in account, read only from what the provider's page renders: an element's visible text or one of its
// rendered or accessibility attributes (an account button's label, an avatar's image address). Page storage, script
// data, cookies, and other hidden page state are never a source, so no descriptor can reach a session value.
import { isIdentityText } from './protocol-contract.js';
import { accessibleName, capturedGroup, firstText } from './page-reading.js';

// Elements a page carries but does not render as content.
const UNRENDERED_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'META', 'LINK', 'HEAD', 'TITLE', 'IFRAME']);

/**
 * Reads the declared value from every element the selector matches. An account shown more than once (an avatar in
 * two places) must read the same everywhere; a missing, disagreeing, unrendered, or non-text value fails. Unlike the
 * page's content readers (see page reading's renderedMatches), it reads the page's whole DOM, rendered or not, so every
 * copy of the account the page holds must agree.
 */
export function readAccountIdentity(descriptor, environment) {
  const accounts = new Set(environment.queryAll(descriptor.selector).map((element) => {
    if (UNRENDERED_TAGS.has(element.tagName) ||
        (element.tagName === 'INPUT' && element.getAttribute('type')?.toLowerCase() === 'hidden')) {
      throw new Error('account identity marker is not rendered');
    }
    // innerText is the element's rendered text; textContent stands in where no layout exists. An element that shows
    // the account first and more after it (`firstText`: a name before its plan) is read by its first text.
    const value = descriptor.source === 'name' ? shownName(element)
      : descriptor.source !== 'text' ? element.getAttribute(descriptor.attribute)
        : descriptor.firstText ? firstText(element) ?? ''
          : text(element.innerText ?? element.textContent).replace(/\s+/g, ' ').trim();
    return descriptor.pattern ? capture(descriptor.pattern, value) : text(value);
  }));
  if (accounts.size !== 1) throw new Error('account identity marker is missing or ambiguous');
  return [...accounts][0];
}

/**
 * The account an account control names, read as a person reads it whatever markup holds it: the one labelled element
 * inside it (an avatar labelled with the name), else its own first text (a name before its plan).
 */
function shownName(control) {
  const labelled = [...control.querySelectorAll('[aria-label]')];
  if (labelled.length > 1) throw new Error('account identity marker is missing or ambiguous');
  return labelled.length === 1 ? accessibleName(labelled[0]) : firstText(control) ?? '';
}

export function readAccount(descriptor, environment) {
  const accountId = readAccountIdentity(descriptor, environment);
  if (!isIdentityText(accountId)) throw new Error('observed account is invalid');
  return accountId;
}

function capture(pattern, value) {
  const captured = capturedGroup(pattern, text(value));
  if (captured === null) throw new Error('account identity does not match its pattern');
  return captured;
}

function text(value) {
  if (typeof value !== 'string') throw new Error('account identity is not text');
  return value;
}
