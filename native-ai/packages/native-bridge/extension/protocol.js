// The service worker's checks of what a request names, and the helpers the extension's checks share. The request's
// TypeScript types are declared beside them (types/protocol.d.ts); no other copy of these rules exists.
import {
  isBridgeField, isConversationOn, isExactHttpsOrigin, isIdentityText, isProviderNamedField,
} from './protocol-contract.js';

const GRANT_FIELDS = Object.freeze(['surfaceKey', 'providerOrigin', 'browserProfileId', 'accountId']);
// Of the target's key, the extension reads the settings a page shows; the rest of the key is the app's.
const SURFACE_KEY_FIELDS = Object.freeze(['nativeModeId', 'modelId', 'effortId']);

export function validateRequestId(value) {
  return requiredField(value, 'request id');
}

/**
 * A grant plus the optional session half: the app session's claim, and its conversation once the provider mints
 * one. The extension resolves the claim to the one tab that session owns; an app never names a tab.
 */
export function validateBinding(input) {
  const record = requireRecord(input, 'binding');
  rejectUnknownFields(record, new Set([...GRANT_FIELDS, 'conversationLocator', 'sessionClaim']), 'binding');
  const key = requireRecord(record.surfaceKey, 'binding surfaceKey');
  // A model or an effort is as long as the provider names it; a mode is an id the surface contract declares.
  const surfaceKey = Object.fromEntries(SURFACE_KEY_FIELDS.map((name) => [name,
    name === 'nativeModeId' ? requiredField(key[name], name) : required(key[name], isProviderNamedField, name)]));
  const binding = {
    surfaceKey: Object.freeze(surfaceKey),
    providerOrigin: required(record.providerOrigin, isExactHttpsOrigin, 'binding providerOrigin'),
    browserProfileId: requiredField(record.browserProfileId, 'browserProfileId'),
    accountId: required(record.accountId, isIdentityText, 'binding accountId'),
  };
  if (record.conversationLocator !== undefined) {
    const onOrigin = (value) => isConversationOn(value, binding.providerOrigin);
    binding.conversationLocator = required(record.conversationLocator, onOrigin, 'binding conversationLocator');
  }
  if (record.sessionClaim !== undefined) binding.sessionClaim = requiredField(record.sessionClaim, 'sessionClaim');
  return Object.freeze(binding);
}

/** An identify names only the provider origin it reads; the answer names the browser profile and account it saw. */
export function validateOriginBinding(input) {
  const record = requireRecord(input, 'binding');
  rejectUnknownFields(record, new Set(['providerOrigin']), 'binding');
  const providerOrigin = required(record.providerOrigin, isExactHttpsOrigin, 'binding providerOrigin');
  return Object.freeze({ providerOrigin });
}

export function conversationKey(value) {
  const url = new URL(value);
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** Whether a tab shows the same conversation as `url`. */
export function isAt(tab, url) {
  return typeof tab?.url === 'string' && conversationKey(tab.url) === conversationKey(url);
}

/** The origin of `url`, or undefined for anything that is not an absolute URL. */
export function originOf(url) {
  return typeof url === 'string' && URL.canParse(url) ? new URL(url).origin : undefined;
}

export function requireRecord(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object`);
  return value;
}

export function rejectUnknownFields(record, allowed, name) {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new Error(`${name} has unknown field ${key}`);
  }
}

/** `value` when it meets `rule`; otherwise an error naming it. */
function required(value, rule, name) {
  if (!rule(value)) throw new Error(`${name} is invalid`);
  return value;
}

function requiredField(value, name) {
  return required(value, isBridgeField, name);
}
