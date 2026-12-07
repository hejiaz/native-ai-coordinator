import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TURN_NOT_SENT, runContentOperation } from '../extension/content-operations.js';
import { FakeElement, UNIT_KEY, binding, finishResponse, pageIn, profile, turnRecords } from './content-fixture.js';

// Every page is given focus emulation by its dispatcher before each operation (see background-tab.js); Chrome reads it
// as visible a moment later, though its tab sits behind its window's own page. Each operation here runs as the content
// script runs it, so the page is read or pressed only once it reads visible.

const sent = turnRecords();

/** Runs one operation as the content script does, with the page's waits passing on its own clock. */
async function runShown(page, operation, payload, onWait = () => {}) {
  page.environment.wait = async (ms) => { page.advance(ms); onWait(); };
  const request = sent({ requestId: `request-${operation}`, operation, binding, payload }, page.environment);
  return runContentOperation(request, profile, page.environment);
}

async function prepareShown(page, attemptId) {
  const prepared = await runShown(page, 'prepare', { attemptId });
  assert.equal(prepared.status, 'ok', prepared.detail);
  return prepared.value.nativeAttemptAnchor;
}

async function submitShown(page, attemptId, text) {
  const nativeAttemptAnchor = await prepareShown(page, attemptId);
  const submitted = await runShown(page, 'submit', { attemptId, text, nativeAttemptAnchor });
  assert.equal(submitted.status, 'ok', submitted.detail);
}

function reply(page) {
  page.elementMap.set('[data-response]', [new FakeElement({
    attributes: { [UNIT_KEY]: 'response-2' }, text: 'Done.',
  })]);
}

test('a turn sent from a shown page is observed and collected on its page shown', async () => {
  const page = pageIn('visible');
  await submitShown(page, 'attempt-1', 'Start.');
  const observe = async () => (await runShown(page, 'observe', { attemptId: 'attempt-1' })).value;
  assert.equal((await observe()).state, 'running');

  reply(page);
  assert.equal((await observe()).state, 'running', 'a reply first seen is still running');
  page.quiet();
  assert.equal((await observe()).state, 'running', 'the pause supplies no terminal evidence');
  finishResponse(page.environment);
  assert.deepEqual(await observe(), { attemptId: 'attempt-1', state: 'completed', responseId: 'response-2' });
  const collected = await runShown(page, 'collect', { attemptId: 'attempt-1', responseId: 'response-2' });
  assert.deepEqual(collected.value, { attemptId: 'attempt-1', responseId: 'response-2', text: 'Done.' });
});

test('a page that still reads hidden refuses the send by name; nothing is pressed',
  async () => {
    const page = pageIn('visible');
    const nativeAttemptAnchor = await prepareShown(page, 'attempt-covered');
    page.hide();
    let composer = page.elements.composer.value;
    const writes = [];
    Object.defineProperty(page.elements.composer, 'value', {
      get: () => composer,
      set: (value) => { writes.push(value); composer = value; },
    });
    const payload = { attemptId: 'attempt-covered', text: 'Start.', nativeAttemptAnchor };
    const refused = await runShown(page, 'submit', payload);
    assert.equal(refused.status, 'unknown');
    // Refused before anything was written or pressed, its turn was not sent.
    assert.equal(refused.detail, `${TURN_NOT_SENT}: page is hidden: Chrome is not drawing it`);
    assert.deepEqual([refused.stage, refused.sent], ['locate', false]);
    assert.equal(page.elements.submit.clicked, 0, 'Send is never pressed on a hidden page that would not send');
    assert.equal(page.elements.composer.value, '');
    assert.deepEqual(writes, [], 'a persistently hidden page is refused before writing a draft');
  });

test('a page shown a moment after its dispatcher shows it sends, and its submit lasts until the page shows the turn',
  async () => {
    const page = pageIn('visible');
    let waits = 0;
    const nativeAttemptAnchor = await prepareShown(page, 'attempt-shown');
    page.hide();
    const before = page.environment.queryAll('[data-user-turn]').length;
    // The shown page takes its pressed turn into the transcript only three waits after the press.
    const later = [];
    const click = page.elements.submit.click;
    page.elements.submit.click = () => { later.push(click); };
    const payload = { attemptId: 'attempt-shown', text: 'Start.', nativeAttemptAnchor };
    const submitted = await runShown(page, 'submit', payload,
      () => {
        waits += 1;
        // Chrome reads the page as visible two waits after its dispatcher gives it focus emulation.
        if (waits === 2) page.reveal();
        if (waits === 2 + 3) for (const send of later.splice(0)) send();
      });
    assert.equal(submitted.status, 'ok', submitted.detail);
    assert.equal(waits, 2 + 3, 'the submit waited for the page to show, then for the turn');
    assert.equal(page.environment.queryAll('[data-user-turn]').length, before + 1,
      'the submit answers only once the page shows the turn, so the tab stayed shown until it was sent');
    assert.equal((await runShown(page, 'observe', { attemptId: 'attempt-shown' })).value.state, 'running');
  });

// The shared page wait can return while the page still reads hidden; each operation below then refuses, naming the
// hidden page, rather than read it.
test('a persistently hidden page cannot supply a new native attempt anchor', async () => {
  const page = pageIn('hidden');
  const refused = await runShown(page, 'prepare', { attemptId: 'attempt-hidden-prepare' });
  assert.equal(refused.status, 'unknown');
  assert.match(refused.detail, /hidden/);
  assert.equal(refused.value, undefined);
});

for (const operation of ['observe', 'collect']) {
  test(`a persistently hidden page cannot ${operation} a completed turn through the content entry`, async () => {
    const page = pageIn('visible');
    const attemptId = `attempt-hidden-${operation}`;
    await submitShown(page, attemptId, 'Start.');
    reply(page);
    finishResponse(page.environment);
    assert.equal((await runShown(page, 'observe', { attemptId })).value.state, 'completed');
    page.hide();
    const refused = await runShown(page, operation, { attemptId, responseId: 'response-2' });
    assert.equal(refused.status, 'unknown');
    assert.match(refused.detail, /hidden/);
    assert.equal(refused.value, undefined, 'no completion or answer is published from a page that stayed unusable');
  });
}

test('a page hidden after readiness still refuses Send at the final control check', async () => {
  const page = pageIn('visible');
  const nativeAttemptAnchor = await prepareShown(page, 'attempt-hidden-after-ready');
  let composer = page.elements.composer.value;
  Object.defineProperty(page.elements.composer, 'value', {
    get: () => composer,
    set: (value) => { composer = value; if (value) page.hide(); },
  });
  const refused = await runShown(page, 'submit', {
    attemptId: 'attempt-hidden-after-ready', text: 'Start.', nativeAttemptAnchor,
  });
  assert.equal(refused.status, 'unknown');
  assert.match(refused.detail, /the turn was not sent: page is hidden/);
  assert.equal(page.elements.submit.clicked, 0, 'entry readiness cannot replace the send-time visibility check');
});
