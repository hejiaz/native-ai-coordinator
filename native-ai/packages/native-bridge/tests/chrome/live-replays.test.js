import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { SEND_DEADLINE_MS, offeredModelId } from '../../extension/protocol-contract.js';
import { startBridge } from './harness/bridge.js';
import { NOT_RUN, sleep } from './harness/chrome.js';
import { OWNER, pageOf } from './pages/providers.js';
import {
  closedPageLog, identifyAt, openChat, pageLog, providerAt, sendTurn, surfaceClient,
} from './pages/turns.js';

// Replays, in real Chrome on the fixture provider pages, of failures the 2026-12-02 run's workers met live, each page
// scripted to do what the live page was recorded or inferred to do, and each create or turn driven as the app drives
// it. What the live page did that no record shows (why claude.ai showed no account, what Grok's menu did with the
// press, the words Gemini announced) is the fixture's own, named where it is set.

/** A page at the origin's /log, which keeps no log of its own (see closedPageLog). */
const READER = '<html><body><p>Log reader</p></body></html>';

/** A bridge serving `providerId`'s fixture page with `behaviour`, and the reader page at its /log. */
function replayBridge(t, providerId, behaviour) {
  return startBridge(t, {
    pageFor: ({ host, path }) => {
      if (providerAt(host) !== providerId) return undefined;
      return path?.startsWith('/log') ? READER : pageOf(providerId, { behaviour });
    },
  });
}

// Seen 2026-12-02: a Cowork create spent the whole render wait on a claude.ai/new that showed no account and was
// refused; the app's retry, on the same session, was refused 0.3 s later on the same tab. Which page claude.ai drew is
// not kept: here its first load never shows the account and any later load shows it 2 s after its app. The retry
// claims no spare (the refused tab is closed), so a claimed spare's wait for its account is not exercised here; the
// dispatcher's offline tests cover it.
test('replay of 2026-12-02: a create refused on a page that showed no account is retried on a page loaded '
  + 'again', { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
  const bridge = await replayBridge(t, 'anthropic', { accountDelaysMs: [null, 2_000] });
  const client = surfaceClient(bridge, 'anthropic', { nativeModeId: 'cowork' });
  const session = { sessionClaim: `session:${randomUUID()}` };

  const first = await client.invoke('open_session', { mode: 'create' }, session);
  assert.notEqual(first.status, 'ok', JSON.stringify(first));
  assert.match(JSON.stringify(first), /the page shows no account/);

  const retriedAt = Date.now();
  const retry = await client.invoke('open_session', { mode: 'create' }, session);
  const answeredMs = Date.now() - retriedAt;
  assert.equal(retry.status, 'ok', `the retry, answered ${answeredMs} ms after it was asked: ${JSON.stringify(retry)}`);
  const log = await pageLog(bridge, 'https://claude.ai');
  assert.equal(log.loads, 2, 'the retry drove a page loaded again; the refused one is closed');
});

// Seen 2026-12-02: a Grok create pinned to Expert failed "model selection could not be verified", naming no menu step.
// What the page did with the press is not kept: here its menu takes the press, closes, and its button still shows Fast.
test('replay of 2026-12-02: a model pick the page does not take fails at its menu step, naming the model its button '
  + 'still shows', { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
  const offered = ['Fast', 'Auto', 'Expert', 'Heavy'];
  const bridge = await replayBridge(t, 'xai', {
    menuDelayMs: 150,
    menus: { model: {
      checked: 'Fast',
      entries: offered.map((name) => ({ name, ...name === 'Expert' ? { refused: true } : {} })),
      button: { attribute: 'aria-label', template: 'Model: {name}' },
    } },
  });
  const client = surfaceClient(bridge, 'xai', { nativeModeId: 'chat', modelId: offeredModelId('Expert'), offered });

  const created = await client.invoke('open_session', { mode: 'create' }, { sessionClaim: `session:${randomUUID()}` });
  assert.notEqual(created.status, 'ok', JSON.stringify(created));
  assert.match(JSON.stringify(created), /model option \\"Expert\\" was pressed, but the page shows model \\"Fast\\"/);
  const log = await closedPageLog(bridge, 'https://grok.com');
  assert.ok(log.buttonPresses.model >= 1, JSON.stringify(log.buttonPresses));
  assert.deepEqual(log.stray, [], 'no press reached anything but the control meant');
});

// Seen 2026-12-02 (and again 2026-12-03 and 2026-12-04): a Gemini turn was answered seen within 2 s of its submit,
// and at the send deadline its message was gone and the composer held its text again. Gemini had taken the turn and
// answered it (seen 2026-12-04: each try left its own chat holding the reply), so the page that took it back proves
// nothing unsent. Every kept Gemini page carries an Angular CDK live announcer. What Gemini announced is not kept: the
// notice here is the fixture's own words, and it is assumed to stay in the region until the deadline. The live turn
// carried four attached files; none is sent here, since the reading reads no attachments.
const NOTICE = 'Fixture notice: this message was not sent';

test('replay of 2026-12-02: a turn the page drew and then took back, announcing a notice, is unknown at the send '
  + 'deadline, never unsent, naming the notice, and is never sent again', { skip: NOT_RUN,
  timeout: SEND_DEADLINE_MS + 120_000 }, async (t) => {
  const bridge = await replayBridge(t, 'google', { withdrawMs: 3_000, notice: NOTICE, minted: null });
  const client = surfaceClient(bridge, 'google', { nativeModeId: 'chat' });
  const session = await openChat(client);
  const { turn, sent } = await sendTurn(client, session, 'Summarize the notes.');
  assert.equal(sent.value.seen, true, `the page drew the turn: ${JSON.stringify(sent)}`);

  // Observed as the app observes a turn in flight whose record holds it acknowledged, as the submit's answer made it
  // (running while drawn, sending once taken back), until it reads otherwise.
  const reading = { ...turn, acknowledged: true };
  let observed;
  for (;;) {
    observed = await client.invoke('observe', reading, session);
    if (observed.status !== 'ok' || !['running', 'sending'].includes(observed.value.state)) break;
    await sleep(5_000);
  }
  assert.equal(observed.status, 'ok', JSON.stringify(observed));
  assert.equal(observed.value.state, 'unknown');
  assert.match(observed.value.detail, /^the page showed this turn's message, then took it back/);
  assert.ok(Date.now() - turn.startedAtMs >= SEND_DEADLINE_MS, 'read only at the send deadline');
  assert.match(observed.value.detail, new RegExp(`; the page announces "${NOTICE}"`), observed.value.detail);
  // The page that took the turn back is kept: the turn may have been sent, and nothing reads it unsent.
  const log = await pageLog(bridge, 'https://gemini.google.com');
  assert.ok(log.withdrawn >= 1, JSON.stringify(log));
  assert.equal(log.sends, 1, `the turn the page took is never sent again: ${JSON.stringify(log)}`);
});

// Replays of what the 2026-12-03 live batch read on the providers' pages, each drawn as that batch recorded it.

// Seen 2026-12-03: claude.ai's account button names the account only as its text, after an initial hidden from
// assistive technology and before the plan; nothing in it is labelled, so a read of a labelled element in it found none
// and the account check found no Claude account. The button is drawn as the batch's sanitized footer shows it.
test('replay of 2026-12-03: an account button that names the account in its text, unlabelled, is read as that '
  + 'account', { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
  const bridge = await replayBridge(t, 'anthropic', {});
  const identified = await identifyAt(bridge, 'https://claude.ai');
  assert.equal(identified.status, 'ok', JSON.stringify(identified));
  assert.equal(identified.value.accountId, OWNER);
});

// Seen 2026-12-03: Grok's model menu, as checkboxes, says in each entry's visible text that this account's plan cannot
// pick it ("Auto Requires SuperGrok"); the 2026-10 radio menu said the same in a screen-reader note. Expert was offered
// to the planner, and the page kept Fast when it was pressed.
test('replay of 2026-12-03: a model menu entry that says it requires a plan is not offered', {
  skip: NOT_RUN, timeout: 120_000,
}, async (t) => {
  const entry = (name, description) => ({ name, role: 'menuitemcheckbox', ...description ? { description } : {} });
  const bridge = await replayBridge(t, 'xai', { menus: { model: {
    checked: 'Fast',
    entries: [entry('Fast'), entry('Build'), ...['Auto', 'Expert', 'Heavy'].map((name) => entry(name, 'Requires SuperGrok'))],
    button: { attribute: 'aria-label', template: 'Model: {name}' },
  } } });
  const identified = await identifyAt(bridge, 'https://grok.com');
  assert.equal(identified.status, 'ok', JSON.stringify(identified));
  assert.deepEqual(identified.value.models, { chat: ['Fast'] });
});
