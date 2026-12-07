import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { captured, researchPage } from './research-surface-fixture.js';

const provenance = JSON.parse(readFileSync(new URL('./fixtures/chatgpt-research-viewport-pair.json', import.meta.url)));
test('a captured loading app receives viewport attention without toggling its expanded activity or inventing a mount', () => {
  const page = researchPage('chatgpt-research-viewport-before');
  assert.equal(page.disclosure.getAttribute('aria-expanded'), 'true');
  assert.equal(page.document.querySelectorAll('[data-mcp-app-loading="true"]').length, 1);
  assert.equal(page.document.querySelector('iframe[title="Deep research"]'), null);
  assert.equal(page.read().state, 'running');
  assert.equal(page.attended.length, 1);
  assert.equal(page.attended[0].element, page.surface);
  assert.equal(page.clicked.length, 0);
  assert.equal(page.framesRead.length, 0);
  assert.equal(page.document.querySelector('iframe[title="Deep research"]'), null);
});

test('a separately recorded mounted report uses native status and body, not viewport attention as completion', () => {
  const page = researchPage('chatgpt-research-viewport-after');
  assert.equal(page.read(false).state, 'completed');
  assert.equal(page.read().response.text, 'The native report body.');
  for (const frame of [undefined, { status: 'Researching', text: 'Partial body' },
    { status: 'Research completed in 3m', text: '  ' }]) {
    page.frame(frame);
    assert.equal(page.read().state, 'running');
  }
  assert.equal(page.attended.length, 0);
  assert.equal(page.clicked.length, 0);
});

test('the viewport pair\'s fixture copies retain source hashes and independent after-state provenance', () => {
  for (const state of ['before', 'after']) assert.equal(
    createHash('sha256').update(captured(`chatgpt-research-viewport-${state}`)).digest('hex'),
    provenance.captures[state].sanitizedSha256, `${state} copied without editing recorded DOM`);
  assert.equal(provenance.captures.before.sourceFileSha256,
    'cd6e5445ac1edabeb312c6ddc0bcbc0cdd92d9f41a4f5f647e127150af20c917');
  assert.equal(provenance.captures.after.sourceFileSha256,
    '3aacd427aa9c8db44b8a16cf014efdac30ad7aa03cdcefba510a8394c39421ab');
  assert.match(provenance.testBoundary, /never by scroll\/click callback/);
});
