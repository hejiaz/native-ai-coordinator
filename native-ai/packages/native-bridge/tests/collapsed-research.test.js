import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveSurfaceProfile } from '../extension/surface-contract.js';
import { ACTIVITY, SURFACE, contract, neighboringTurns, researchPage } from './research-surface-fixture.js';

// ChatGPT Deep research pages: observe attends the turn's own report surface and never presses the activity button,
// whether that button shows disabled, absent or ambiguous; only the report's own frame completes the turn.
test('captured collapsed activity is left alone while observe attends its actual own report surface', () => {
  const page = researchPage('chatgpt-research-collapsed');
  assert.equal(page.document.querySelector('iframe[title="Deep research"]'), null);
  assert.equal(page.read().state, 'running', 'viewport attention alone is not native completion');
  assert.equal(page.attended.length, 1);
  assert.equal(page.attended[0].element, page.surface);
  assert.equal(page.clicked.length, 0);
  assert.equal(page.disclosure.getAttribute('aria-expanded'), 'false');
  assert.equal(page.document.querySelector('iframe[title="Deep research"]'), null, 'observe mounts no report frame');
});

test('collect and ordinary chat do not attend a report surface or press activity', () => {
  const page = researchPage('chatgpt-research-collapsed');
  assert.equal(page.read(false).state, 'running');
  const chat = resolveSurfaceProfile(contract, { browserProfileId: 'owner', nativeModeId: 'chat' });
  page.read(true, chat);
  assert.equal(page.attended.length, 0);
  assert.equal(page.clicked.length, 0);
});

test('separate mounted captured report owns completion including blank, unread and partial states', () => {
  const page = researchPage('chatgpt-research-expanded');
  assert.equal(page.read().state, 'completed');
  assert.equal(page.read().response.text, 'The native report body.');
  for (const value of [undefined, { status: 'Researching', text: 'Partial' },
    { status: 'Research completed in 2m', text: '' }, { status: 'Research completed in 2m', text: '  \n ' }]) {
    page.frame(value);
    assert.equal(page.read().state, 'running');
  }
  assert.equal(page.attended.length, 0, 'an existing frame remains the read surface even when not ready');
  assert.equal(page.clicked.length, 0);
});

test('only the current turn surface receives attention, never older or later surfaces', () => {
  const page = researchPage('chatgpt-research-collapsed');
  const foreign = neighboringTurns(page);
  assert.equal(page.read().state, 'running');
  assert.equal(page.attended.length, 1);
  assert.equal(page.attended[0].element, page.surface);
  assert.ok(foreign.every(element => !page.attended.some(x => element.contains(x.element))));
  assert.equal(page.clicked.length, 0);
});

test('disabled, absent and ambiguous activity cannot block attention to the unique own surface', () => {
  for (const state of ['disabled', 'aria-disabled', 'absent', 'ambiguous']) {
    const page = researchPage('chatgpt-research-collapsed');
    if (state === 'absent') page.disclosure.remove();
    else if (state === 'ambiguous') page.disclosure.after(page.disclosure.cloneNode(true));
    else page.disclosure.setAttribute(state, 'true');
    assert.equal(page.read().state, 'running', state);
    assert.equal(page.attended.length, 1, state);
    assert.equal(page.attended[0].element, page.surface, state);
    assert.equal(page.clicked.length, 0, state);
  }
});

test('busy or missing-response turn cannot attend the surface or press activity', () => {
  for (const state of ['busy', 'no-response']) {
    const page = researchPage('chatgpt-research-collapsed');
    if (state === 'busy') page.document.body.insertAdjacentHTML('beforeend',
      '<form><button aria-label="Stop">Stop</button></form>');
    else page.document.querySelector('[data-chatgpt-selection-message-id]').remove();
    assert.equal(page.read().state, 'running');
    assert.equal(page.attended.length, 0);
    assert.equal(page.clicked.length, 0);
  }
});

test('each observation resolves the replacement native app surface from current DOM', () => {
  const page = researchPage('chatgpt-research-collapsed');
  page.read();
  assert.equal(page.attended.length, 1);
  assert.equal(page.attended[0].element, page.surface);
  const replacement = page.surface.cloneNode(true);
  page.surface.replaceWith(replacement);
  page.watch();
  page.read();
  assert.equal(page.attended.length, 2);
  assert.equal(page.attended[0].element, page.surface);
  assert.equal(page.attended[1].element, replacement);
  assert.equal(page.document.querySelector(SURFACE), replacement);
  assert.equal(page.clicked.length, 0);
  assert.equal(page.document.querySelectorAll(ACTIVITY).length, 1);
});
