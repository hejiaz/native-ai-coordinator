// The recorded native app surface, independent of the production profile descriptor: a changed descriptor alone
// cannot make these tests pass. No listener fabricates native mounting after a viewport/read action.
import { readFileSync } from 'node:fs';
import { readTurn } from '../extension/turn-observe.js';
import { PROVIDER_CONTRACTS } from '../extension/provider-contracts.js';
import { resolveSurfaceProfile } from '../extension/surface-contract.js';
import { pageEnvironment } from './page-environment.js';

export const SURFACE = '[data-mcp-app-inline-surface="standalone"]';
export const ACTIVITY = '[data-chatgpt-agent-turn-start] + div button[aria-expanded]';
export const contract = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'openai').contract;
export const profile = resolveSurfaceProfile(contract, { browserProfileId: 'owner', nativeModeId: 'deep_research' });
export const captured = name => readFileSync(new URL(`./fixtures/${name}.html`, import.meta.url), 'utf8');

export function researchPage(name) {
  const environment = pageEnvironment(captured(name), 'https://chatgpt.com/c/recorded-report');
  const document = environment.documentElement.ownerDocument;
  const turn = { textStart: document.querySelector('[data-user-message-bubble]').textContent,
    startedAtMs: 1000, sentHere: true };
  const attended = [], clicked = [], framesRead = [];
  let frame = { status: 'Research completed in 2m', text: 'The native report body.' };
  function watch(root = document) {
    for (const surface of root.querySelectorAll(SURFACE)) surface.scrollIntoView = options => {
      attended.push({ element: surface, options });
    };
    for (const control of root.querySelectorAll(ACTIVITY)) control.addEventListener('click', () => clicked.push(control));
  }
  watch();
  Object.assign(environment, { nowMs: () => 2000, frameReport: element => { framesRead.push(element); return frame; } });
  return { environment, document, turn, attended, clicked, framesRead, watch,
    surface: document.querySelector(SURFACE), disclosure: document.querySelector(ACTIVITY),
    frame: value => { frame = value; },
    read: (confirm = true, selected = profile) => readTurn(selected, environment, turn, confirm) };
}

export function neighboringTurns(page) {
  const own = page.document.querySelector('[data-turn-key]');
  return ['Earlier request', 'Later request'].map((text, index) => {
    const clone = own.cloneNode(true);
    clone.setAttribute('data-turn-key', `foreign-${index}`);
    clone.querySelector('[data-user-message-bubble]').textContent = text;
    index === 0 ? own.before(clone) : own.after(clone);
    page.watch(clone);
    return clone;
  });
}
