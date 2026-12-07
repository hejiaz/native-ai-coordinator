import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTIVITY, SURFACE, neighboringTurns, researchPage } from './research-surface-fixture.js';

// The held and fresh pages of one expanded ChatGPT report: observe attends the turn's own native surface without
// touching the activity, and completion is read only from the report's own frame.
test('captured expanded held activity remains expanded while its actual native surface is attended', () => {
  const page = researchPage('chatgpt-research-held-expanded');
  assert.equal(page.disclosure.getAttribute('aria-expanded'), 'true');
  assert.equal(page.read().state, 'running');
  assert.equal(page.attended.length, 1);
  assert.equal(page.attended[0].element, page.surface);
  assert.equal(page.clicked.length, 0);
  assert.equal(page.disclosure.getAttribute('aria-expanded'), 'true');
  assert.equal(page.document.querySelector('iframe[title="Deep research"]'), null);
});

test('separately captured fresh collapsed held report completes solely from its native frame boundary', () => {
  const page = researchPage('chatgpt-research-held-collapsed');
  assert.equal(page.read().state, 'completed');
  for (const value of [undefined, { status: 'Researching', text: 'Partial' },
    { status: 'Research completed in 1m', text: '' }]) {
    page.frame(value);
    assert.equal(page.read().state, 'running');
  }
  assert.equal(page.attended.length, 0);
  assert.equal(page.clicked.length, 0);
});

test('collect, busy and missing response retain held app without UI action', () => {
  for (const state of ['collect', 'busy', 'no-response']) {
    const page = researchPage('chatgpt-research-held-expanded');
    if (state === 'busy') page.document.body.insertAdjacentHTML('beforeend',
      '<form><button aria-label="Stop">Stop</button></form>');
    if (state === 'no-response') page.document.querySelector('[data-chatgpt-selection-message-id]').remove();
    assert.equal(page.read(state !== 'collect').state, 'running', state);
    assert.equal(page.attended.length, 0, state);
    assert.equal(page.clicked.length, 0, state);
  }
});

test('hidden owning app cannot be replaced by visible activity as a read-surface fallback', () => {
  const page = researchPage('chatgpt-research-held-expanded');
  page.surface.checkVisibility = () => false;
  assert.equal(page.read().state, 'running');
  assert.equal(page.attended.length, 0);
  assert.equal(page.clicked.length, 0);
  assert.equal(page.document.querySelectorAll(ACTIVITY).length, 1);
});

test('foreign old or later app cannot substitute for missing own app despite its visible activity', () => {
  const page = researchPage('chatgpt-research-held-expanded');
  neighboringTurns(page);
  page.surface.remove();
  assert.equal(page.document.querySelectorAll(SURFACE).length, 2);
  assert.equal(page.read().state, 'running');
  assert.equal(page.attended.length, 0);
  assert.equal(page.clicked.length, 0);
});
