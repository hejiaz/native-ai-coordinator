import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  TURN_NOT_COMPLETED,
  PAGE_WAIT_MAX_MS,
  TURN_NOT_SENT,
  executeContentOperation as executeAsGiven,
  readModelMenu,
  runContentOperation,
} from '../extension/content-operations.js';
import { readPageAccount, selectSettings } from '../extension/page-open.js';
import { readCanonicalSettingIfPresent } from '../extension/page-reading.js';
import { PROVIDER_CONTRACTS } from '../extension/provider-contracts.js';
import { resolveSurfaceProfile } from '../extension/surface-contract.js';
import {
  ANOTHER_ACCOUNT, MAX_DETAIL_LENGTH, NO_ACCOUNT, SEND_DEADLINE_MS, SESSION_BUSY, TURN_FAILED, USAGE_LIMIT_REACHED, isDetail,
} from '../extension/protocol-contract.js';
import {
  CONVERSATION_ID, FakeElement, NEW_CHAT, UNIT_KEY, binding, finishResponse, fixture, holdText, profile, turnRecords,
} from './content-fixture.js';
import { pageEnvironment } from './page-environment.js';
import { validateSurfaceProfile } from './surface-check.js';

const sent = turnRecords();

/** Runs an operation as the app sends it: every reading of a sent turn carries that turn's record. */
function executeNow(input, selectedProfile, environment) {
  return executeAsGiven(sent(input, environment), selectedProfile, environment);
}

/** Most tests run a submit directly, after the write that runContentOperation makes first. */
function executeContentOperation(input, selectedProfile, environment) {
  if (input?.operation === 'submit' && typeof input.payload?.text === 'string') {
    holdText(environment, input.payload.text);
  }
  return executeNow(input, selectedProfile, environment);
}

function request(operation, payload = {}, requestId = `request-${operation}`) {
  return { requestId, operation, binding, payload };
}


function prepareAndSubmit(environment, selectedProfile, attemptId, text) {
  const prepared = executeContentOperation(
    request('prepare', { attemptId }), selectedProfile, environment,
  );
  assert.equal(prepared.status, 'ok');
  const nativeAttemptAnchor = prepared.value.nativeAttemptAnchor;
  const submitted = executeContentOperation(
    request('submit', { attemptId, text, nativeAttemptAnchor }), selectedProfile, environment,
  );
  return { prepared, submitted };
}

test('profile validation is provider/profile-bound and rejects undeclared keys', () => {
  assert.deepEqual(validateSurfaceProfile(profile), profile);
  assert.throws(
    () => validateSurfaceProfile({ ...profile, providerOrigin: 'https://evil.example' }, binding),
    /provider origin/,
  );
  assert.throws(
    () => validateSurfaceProfile({ ...profile, browserProfileId: 'other-profile' }, binding),
    /browser profile identity/,
  );
  assert.throws(() => validateSurfaceProfile({ ...profile, script: 'alert(1)' }), /unknown field/);
});

test('identify and attach report only the exact observed account and conversation', () => {
  const { environment } = fixture();

  const identified = executeContentOperation(request('identify'), profile, environment);
  assert.equal(identified.status, 'ok');
  assert.deepEqual(identified.value, {
    profileId: 'fixture-v1',
    providerOrigin: binding.providerOrigin,
    accountId: binding.accountId,
    conversationId: CONVERSATION_ID,
    conversationLocator: binding.conversationLocator,
    observedNativeModeId: 'chat',
    observedModelId: 'provider_default',
    observedEffortId: 'provider_default',
  });
  assert.equal('identity' in identified, false, 'an identify carries its page once, as its value');
  assert.equal(executeContentOperation(request('create_or_attach', { mode: 'attach' }), profile, environment).status, 'ok');
  assert.equal(executeContentOperation(request('create_or_attach', { mode: 'create' }), profile, environment).status,
    'unknown', 'a create never adopts an existing conversation');
});

const pendingBinding = { ...binding, conversationLocator: undefined };
delete pendingBinding.conversationLocator;
const pendingRequest = (operation, payload = {}) => ({ requestId: `request-${operation}`, operation, binding: pendingBinding, payload });
const createPayload = { mode: 'create' };

function pendingFixture() {
  const pending = fixture();
  pending.environment.href = NEW_CHAT;
  pending.elementMap.set('[data-conversation]', []);
  pending.elementMap.set('[data-response]', []);
  pending.elementMap.set('[data-user-turn]', []);
  const locationProfile = { ...profile, identity: {
    ...profile.identity, conversation: { source: 'location_path', prefix: '/c/', placeholderPrefix: 'local-chatgpt%3A' },
  } };
  return { ...pending, locationProfile };
}

test('a create starts on the new-chat page with no conversation identity', () => {
  const { environment, locationProfile } = pendingFixture();

  const created = executeContentOperation(pendingRequest('create_or_attach', createPayload), locationProfile, environment);

  assert.equal(created.status, 'ok');
  assert.equal(created.value.conversationId, null);
  assert.equal(created.identity.conversationLocator, null);
});

test('a reopen needs the conversation its session is bound to, which a pending new chat does not have', async () => {
  const { environment, locationProfile } = pendingFixture();

  const reopened = await runContentOperation(pendingRequest('reopen'), locationProfile, environment);

  assert.equal(reopened.status, 'unknown');
  assert.equal(reopened.detail, 'browser operation could not be verified: reopen requires an exact conversation');
  assert.equal(reopened.identity.conversationLocator, null, 'the answer names the new-chat page it refused');
});

test('an unverified operation names the check that failed, so a live failure can be diagnosed', () => {
  const { environment, elementMap, locationProfile } = pendingFixture();
  elementMap.set('[data-mode]', []);

  const created = executeContentOperation(pendingRequest('create_or_attach', createPayload), locationProfile, environment);

  assert.equal(created.status, 'unknown');
  assert.match(created.detail, /^browser operation could not be verified: \S.*$/);
});

/** Makes the fixture page's query of `selector` fail as the browser fails one, throwing `thrown`. */
function failingQuery(environment, selector, thrown) {
  const { queryAll } = environment;
  environment.queryAll = (asked) => {
    if (asked === selector) throw thrown;
    return queryAll(asked);
  };
}

/** The browser's own words for a selector it will not run, quotes and all. */
const invalidSelector = (selector) =>
  `Failed to execute 'querySelectorAll' on 'Document': '${selector}' is not a valid selector.`;

// A reason the page relays with its outcome is one the protocol takes as a detail (isDetail), or the answer it rides on
// is refused whole and its outcome lost with it; and it is the reason as it was raised, so that reading a live failure
// takes no second run.
test('a check that fails in the browser\'s own words relays them whole, quotes and all, after its outcome', () => {
  for (const [selector, outcome] of [
    ['#account', NO_ACCOUNT], ['[data-conversation]', 'browser operation could not be verified'],
  ]) {
    const { environment } = fixture();
    failingQuery(environment, selector, new SyntaxError(invalidSelector(selector)));
    const read = executeContentOperation(request('identify'), profile, environment);
    assert.deepEqual([read.status, read.detail], ['unknown', `${outcome}: ${invalidSelector(selector)}`], selector);
  }
});

test('a reason longer than a detail may be is cut to that length, its outcome first, never dropped', () => {
  const { environment } = fixture();
  failingQuery(environment, '#account', new Error('x'.repeat(MAX_DETAIL_LENGTH)));
  const read = executeContentOperation(request('identify'), profile, environment);
  assert.equal(read.detail, `${NO_ACCOUNT}: ${'x'.repeat(MAX_DETAIL_LENGTH - `${NO_ACCOUNT}: `.length)}`);
  assert.ok(isDetail(read.detail), 'as long as a detail may be');
});

test('an identity that cannot be read names which one: the account or the conversation', () => {
  const blank = fixture();
  blank.elementMap.set('#account', [new FakeElement({ attributes: { 'aria-label': '' } })]);
  assert.equal(executeContentOperation(request('identify'), profile, blank.environment).detail,
    `${NO_ACCOUNT}: observed account is invalid`);

  const { environment, locationProfile } = pendingFixture();
  environment.href = 'https://chatgpt.com/c/not%20an%20id';
  assert.equal(executeContentOperation(pendingRequest('identify'), locationProfile, environment).detail,
    'browser operation could not be verified: observed conversation id is invalid');
});

test('a pending session adopts a minted conversation only after its own turn was submitted', () => {
  const { environment, locationProfile } = pendingFixture();
  environment.href = 'https://chatgpt.com/c/minted-1';
  assert.equal(executeContentOperation(pendingRequest('identify'), locationProfile, environment).status, 'unknown',
    'an unsubmitted pending tab never reports someone else\'s conversation');

  environment.href = NEW_CHAT;
  const prepared = executeContentOperation(pendingRequest('prepare', { attemptId: 'attempt-1' }), locationProfile, environment);
  assert.equal(prepared.status, 'ok');
  const submitted = executeContentOperation(pendingRequest('submit', {
    attemptId: 'attempt-1', text: 'Start', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }), locationProfile, environment);
  assert.equal(submitted.status, 'ok');

  // Chatgpt.com shows a placeholder of its own for about a second before the conversation's id.
  environment.href = 'https://chatgpt.com/c/local-chatgpt%3A640c8ded-8015-4922-886e-8a8ecbf0671a';
  const placeholder = executeContentOperation(pendingRequest('observe', { attemptId: 'attempt-1' }), locationProfile, environment);
  assert.equal(placeholder.status, 'ok', placeholder.detail);
  assert.deepEqual([placeholder.identity.conversationId, placeholder.identity.conversationLocator], [null, null],
    'a placeholder is not yet the conversation');
  const undeclared = { ...locationProfile, identity: { ...locationProfile.identity, conversation: { source: 'location_path', prefix: '/c/' } } };
  assert.equal(executeContentOperation(pendingRequest('observe', { attemptId: 'attempt-1' }), undeclared, environment).detail,
    'browser operation could not be verified: observed conversation id is invalid');

  environment.href = 'https://chatgpt.com/c/minted-1';
  const observed = executeContentOperation(pendingRequest('observe', { attemptId: 'attempt-1' }), locationProfile, environment);
  assert.equal(observed.status, 'ok');
  assert.equal(observed.identity.conversationLocator, 'https://chatgpt.com/c/minted-1');

  const minted = { ...pendingBinding, conversationLocator: 'https://chatgpt.com/c/minted-1' };
  const afterMint = executeContentOperation(
    { requestId: 'request-bound', operation: 'observe', binding: minted, payload: { attemptId: 'attempt-1' } },
    locationProfile, environment,
  );
  assert.equal(afterMint.status, 'ok', 'the attempt belongs to the grant and tab, so it survives the mint');
});

/** The same tab reloaded a moment later: it remembers nothing it saw, and it loaded after the turn was sent. */
function reloadedLater(environment, quiet, overrides = {}) {
  quiet();
  return { ...environment, loadedAtMs: environment.nowMs(), ...overrides };
}

/** A pending tab that sent `attemptId`, then reloaded at `href` with `responses`. */
function reloadedPendingTab(href, responses) {
  const { environment, elementMap, elements, locationProfile, quiet } = pendingFixture();
  const prepared = executeContentOperation(pendingRequest('prepare', { attemptId: 'attempt-1' }), locationProfile, environment);
  const nativeAttemptAnchor = prepared.value.nativeAttemptAnchor;
  assert.equal(executeContentOperation(pendingRequest('submit', {
    attemptId: 'attempt-1', text: 'Start', nativeAttemptAnchor,
  }), locationProfile, environment).status, 'ok');
  elementMap.set('[data-response]', responses);
  const reloaded = reloadedLater(environment, quiet, { href });
  return { reloaded, nativeAttemptAnchor, elements, elementMap, locationProfile, quiet };
}

test('a reloaded pending tab reads its own minted chat by its turn record alone, and never sends again', () => {
  const minted = 'https://chatgpt.com/c/minted-1';
  const { reloaded, elements, elementMap, locationProfile, quiet } = reloadedPendingTab(minted, []);
  const first = executeContentOperation(pendingRequest('observe', { attemptId: 'attempt-1' }), locationProfile,
    reloaded);
  assert.equal(first.status, 'ok', first.detail);
  assert.equal(first.identity.conversationLocator, minted);
  assert.equal(first.value.state, 'running', 'the minted chat shows the turn\'s message and no reply yet');
  elementMap.set('[data-response]', [elements.response]);
  assert.equal(executeContentOperation(pendingRequest('observe', { attemptId: 'attempt-1' }), locationProfile, reloaded)
    .value.state, 'running', 'a reply needs its own terminal marker');
  quiet();
  finishResponse(reloaded, locationProfile);
  const observed = executeContentOperation(pendingRequest('observe', { attemptId: 'attempt-1' }), locationProfile, reloaded);
  assert.equal(observed.value.state, 'completed');
  assert.equal(executeContentOperation(pendingRequest('collect', { attemptId: 'attempt-1', responseId: 'response-1' }),
    locationProfile, reloaded).value.text, 'The result is ready.');
  assert.equal(elements.submit.clicked, 1, 'a reading never sends');
});

test('a pending tab reloaded before its chat minted adopts the mint only where it shows the turn\'s message', () => {
  const minted = 'https://chatgpt.com/c/minted-1';
  const { reloaded, elementMap, locationProfile } = reloadedPendingTab(NEW_CHAT, []);
  const unminted = executeContentOperation(pendingRequest('observe', { attemptId: 'attempt-1' }), locationProfile,
    reloaded);
  assert.equal(unminted.status, 'ok', 'the unminted new chat names no conversation to adopt');
  assert.equal(unminted.identity.conversationLocator, null);
  reloaded.href = minted;
  const observed = executeContentOperation(pendingRequest('observe', { attemptId: 'attempt-1' }), locationProfile,
    reloaded);
  assert.equal(observed.identity.conversationLocator, minted);

  elementMap.set('[data-user-turn]', [new FakeElement({ text: 'Someone else\'s first message.' })]);
  assert.equal(executeContentOperation(pendingRequest('observe', { attemptId: 'attempt-1' }), locationProfile, reloaded)
    .detail, 'browser operation could not be verified: observed conversation was not minted by this session',
  'a reloaded page that does not show the turn\'s message never adopts its chat');
});

test('a reading never adopts a chat its own first turn could not have minted', () => {
  const foreign = 'https://chatgpt.com/c/foreign-1';
  const reply = (responseId) => new FakeElement({
    attributes: { [UNIT_KEY]: responseId }, text: 'An answer.',
  });
  const observeIn = ({ reloaded, locationProfile }, payload = {}) => executeContentOperation(
    pendingRequest('observe', { attemptId: 'attempt-1', ...payload }), locationProfile, reloaded);
  const notMinted = 'browser operation could not be verified: observed conversation was not minted by this session';

  assert.equal(observeIn(reloadedPendingTab(foreign, [reply('response-a'), reply('response-b')])).detail, notMinted,
    'a chat with more than one reply was not minted by this turn');
  assert.equal(observeIn(reloadedPendingTab(foreign, [reply('response-a')]),
    { nativeAttemptAnchor: 'turn-anchor:unit-a' }).detail, notMinted,
  'a pending session\'s turn starts from an empty chat');
  // A new-chat page that showed a reply when the turn was prepared anchors the turn at it; the chat it then shows, that
  // reply and the turn's own message after it, is one the turn did not start, however few messages it shows.
  const stale = pendingFixture();
  const earlier = reply('response-a');
  stale.elementMap.set('[data-response]', [earlier]);
  const anchored = executeContentOperation(pendingRequest('prepare', { attemptId: 'attempt-1' }), stale.locationProfile,
    stale.environment).value.nativeAttemptAnchor;
  assert.equal(anchored, `turn-anchor:${earlier.getAttribute(UNIT_KEY)}`);
  assert.equal(executeContentOperation(pendingRequest('submit', { attemptId: 'attempt-1', text: 'Start',
    nativeAttemptAnchor: anchored }), stale.locationProfile, stale.environment).status, 'ok');
  const shown = { reloaded: reloadedLater(stale.environment, stale.quiet, { href: foreign }),
    locationProfile: stale.locationProfile };
  assert.equal(observeIn(shown, { nativeAttemptAnchor: anchored }).detail, notMinted,
    'a turn prepared after a reply did not mint the chat that shows it');
  const longer = reloadedPendingTab(foreign, []);
  longer.elementMap.set('[data-user-turn]',
    [new FakeElement({ text: 'Earlier.' }), new FakeElement({ text: 'Start' })]);
  assert.equal(observeIn(longer).detail, notMinted, 'a chat with more than its first message was not minted by it');
  for (const operation of ['identify', 'prepare']) {
    const tab = reloadedPendingTab(foreign, []);
    assert.equal(executeContentOperation(pendingRequest(operation, { attemptId: 'attempt-1' }), tab.locationProfile,
      tab.reloaded).detail, notMinted, `a ${operation} never adopts a minted chat`);
  }
});

test('a first turn whose mode confirms its run reads its own minted chat through the confirmation\'s message and note', () => {
  // Gemini's Deep Research: the turn's message draws a plan; pressing Start research posts that as a user message, and
  // the run answers it with a note of its own, so the chat the turn minted shows two messages and two replies.
  const { environment, elementMap, locationProfile } = pendingFixture();
  const confirming = { ...locationProfile, controls: { ...locationProfile.controls,
    confirmAfterSubmit: [{ selector: 'button', accessibleName: 'Start research' }] } };
  const prepared = executeContentOperation(pendingRequest('prepare', { attemptId: 'attempt-1' }), confirming, environment);
  assert.equal(executeContentOperation(pendingRequest('submit', { attemptId: 'attempt-1', text: 'Start',
    nativeAttemptAnchor: prepared.value.nativeAttemptAnchor }), confirming, environment).status, 'ok');
  const minted = 'https://chatgpt.com/c/minted-1';
  environment.href = minted;
  const reply = (responseId, text) => new FakeElement({ attributes: { [UNIT_KEY]: responseId }, text });
  elementMap.set('[data-user-turn]', [new FakeElement({ text: 'Start' }), new FakeElement({ text: 'Start research' })]);
  elementMap.set('[data-response]', [reply('response-plan', 'Here is the research plan.'),
    reply('response-note', 'I am researching it now.')]);
  const observe = () => executeContentOperation(pendingRequest('observe', { attemptId: 'attempt-1' }), confirming,
    environment);

  const observed = observe();
  assert.equal(observed.identity?.conversationLocator, minted, observed.detail);

  elementMap.set('[data-user-turn]', [new FakeElement({ text: 'Earlier.' }), ...elementMap.get('[data-user-turn]')]);
  assert.equal(observe().detail,
    'browser operation could not be verified: observed conversation was not minted by this session',
    'a chat with more than the turn and its confirmation was not minted by it');
});

test('a page reloaded mid-turn reads the turn by its record, and the next turn prepares and sends as usual', () => {
  const { environment, elements, elementMap, quiet } = fixture();
  elementMap.set('[data-response]', []);
  assert.equal(prepareAndSubmit(environment, profile, 'attempt-1', 'First turn.').submitted.status, 'ok');
  elementMap.set('[data-response]', [elements.response]);
  const restarted = reloadedLater(environment, quiet);
  finishResponse(restarted, profile);
  assert.equal(executeContentOperation(request('collect', { attemptId: 'attempt-1' }), profile, restarted).value.text,
    'The result is ready.');
  assert.equal(prepareAndSubmit(restarted, profile, 'attempt-2', 'Second turn.').submitted.status, 'ok');
  assert.equal(elements.submit.clicked, 2);
});

test('the page runs what its worker sends: request and profile were checked there, once, and not again here', () => {
  const { environment } = fixture();
  // The worker names the tab and resolves the profile for the binding's own browser profile; the page takes both as
  // given and checks only what the page itself shows.
  const { browserTargetId: _tab, ...untabbed } = binding;
  const result = executeContentOperation({ requestId: 'request-trusted', operation: 'identify', binding: untabbed,
    payload: {} }, { ...profile, browserProfileId: 'another-profile' }, environment);
  assert.equal(result.status, 'ok', result.detail);
  assert.equal(result.value.accountId, binding.accountId);
});

test('the steps before an operation read no setting of their own: the operation reads its settings once', async () => {
  const modeReads = async (run) => {
    const { environment } = fixture();
    const queryAll = environment.queryAll;
    let reads = 0;
    environment.queryAll = (selector) => {
      if (selector === '[data-mode]') reads += 1;
      return queryAll(selector);
    };
    const result = await run(environment);
    assert.equal(result.status, 'ok', result.detail);
    return reads;
  };
  const attach = { mode: 'attach' };
  for (const input of [request('identify'), request('create_or_attach', attach), request('reopen')]) {
    assert.equal(await modeReads((environment) => runContentOperation(input, profile, environment)),
      await modeReads((environment) => executeNow(input, profile, environment)), input.operation);
  }
});

test('an operation checks its page once before the steps that press it, and once more for its own step', async () => {
  const pageChecks = async (input) => {
    const { environment } = fixture();
    const queryAll = environment.queryAll;
    let reads = 0;
    environment.queryAll = (selector) => {
      if (selector === '#account') reads += 1;
      return queryAll(selector);
    };
    const result = await runContentOperation(input, profile, environment);
    assert.equal(result.status, 'ok', result.detail);
    return reads;
  };
  const { environment } = fixture();
  const prepared = await runContentOperation(request('prepare', { attemptId: 'attempt-1' }), profile, environment);
  const send = { attemptId: 'attempt-1', text: 'Go.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor };
  for (const input of [request('prepare', { attemptId: 'attempt-1' }), request('submit', send)]) {
    assert.equal(await pageChecks(input), 2, input.operation);
  }
});

test('a create refuses a page that shows a conversation, and an attach one that shows none', () => {
  const onConversation = fixture().environment;
  const created = executeContentOperation(pendingRequest('create_or_attach', createPayload), profile, onConversation);
  assert.equal(created.status, 'unknown');
  const { environment, locationProfile } = pendingFixture();
  const attached = executeContentOperation(pendingRequest('create_or_attach', { mode: 'attach' }),
    locationProfile, environment);
  assert.equal(attached.status, 'unknown');
  assert.match(attached.detail, /session mode does not match the observed page/);
  const bound = executeContentOperation(request('create_or_attach', { mode: 'attach' }),
    locationProfile, environment);
  assert.equal(bound.status, 'unknown', 'a bound session never accepts a pending page');
});

test('an account read observes only the account, on the provider\'s own origin, without mutating controls', () => {
  const { environment, elements } = fixture();
  const observed = readPageAccount(profile, environment);

  assert.deepEqual(observed, { providerOrigin: binding.providerOrigin, accountId: binding.accountId });
  assert.equal(elements.submit.clicked, 0);
  assert.throws(() => readPageAccount(profile, { ...environment, href: 'https://claude.ai/new' }),
    /provider origin does not match/, 'a page at another origin answers no account');
});

test('app-owned profile normalizes mode labels and derives the exact conversation from the URL path', () => {
  const { environment, elementMap } = fixture();
  elementMap.get('[data-mode]')[0].attributes.set('data-mode', 'Chat');
  const trustedProfile = {
    ...profile,
    identity: {
      ...profile.identity,
      conversation: { source: 'location_path', prefix: '/c/' },
    },
    selection: {
      ...profile.selection,
      nativeMode: { ...profile.selection.nativeMode, values: { Chat: 'chat', Work: 'work' } },
    },
  };

  const identified = executeContentOperation(request('identify'), trustedProfile, environment);

  assert.equal(identified.status, 'ok');
  assert.equal(identified.value.conversationId, 'conversation-1');
  assert.equal(identified.value.observedNativeModeId, 'chat');

  elementMap.get('[data-mode]')[0].attributes.set('data-mode', 'chat');
  const unrecognized = executeContentOperation(request('identify'), trustedProfile, environment);
  assert.equal(unrecognized.status, 'ok');
  assert.equal(unrecognized.value.observedNativeModeId, null);
});

// A create chooses the settings its binding names, the target's key, which every request carries; an attach opens its
// bound chat, which keeps its own.
test('a create selects and verifies the exact non-default mode, model and effort its binding names; an attach ' +
  'chooses none of them in its bound chat, and refuses one that shows others', async () => {
  for (const mode of ['create', 'attach']) {
    const { environment, elementMap } = mode === 'create' ? pendingFixture() : fixture();
    environment.wait = async () => {};
    const currentMode = elementMap.get('[data-mode]')[0];
    const currentModel = elementMap.get('[data-model]')[0];
    const currentEffort = elementMap.get('[data-effort]')[0];
    const option = (attribute, value) => {
      const element = new FakeElement();
      element.click = () => { element.clicked += 1; attribute.attributes.set(value[0], value[1]); };
      return element;
    };
    const work = option(currentMode, ['data-mode', 'work']);
    const model = option(currentModel, ['data-model', 'gpt-5.6']);
    const effort = option(currentEffort, ['data-effort', 'high']);
    elementMap.set('[data-mode-work]', [work]);
    elementMap.set('[data-model-gpt]', [model]);
    elementMap.set('[data-effort-high]', [effort]);
    const selectable = {
      ...profile,
      selection: {
        nativeMode: { ...profile.selection.nativeMode, options: { work: '[data-mode-work]' } },
        model: { ...profile.selection.model, options: { 'gpt-5.6': '[data-model-gpt]' } },
        effort: { ...profile.selection.effort, options: { high: '[data-effort-high]' } },
      },
    };
    const surfaceKey = { ...binding.surfaceKey, nativeModeId: 'work', modelId: 'gpt-5.6', effortId: 'high' };
    const open = mode === 'create' ? pendingRequest('create_or_attach', { mode }) : request('create_or_attach', { mode });

    const result = await runContentOperation({ ...open, binding: { ...open.binding, surfaceKey } }, selectable,
      environment);

    if (mode === 'attach') {
      assert.equal(result.status, 'unknown');
      assert.match(result.detail, /native mode changed after exact-session binding$/);
      assert.deepEqual([work.clicked, model.clicked, effort.clicked], [0, 0, 0], 'nothing is chosen in a bound chat');
      continue;
    }
    assert.equal(result.status, 'ok', `${mode}: ${result.detail}`);
    assert.deepEqual(result.value, {
      conversationId: null,
      observedNativeModeId: 'work',
      observedModelId: 'gpt-5.6',
      observedEffortId: 'high',
    }, mode);
    assert.deepEqual([work.clicked, model.clicked, effort.clicked], [1, 1, 1], mode);
  }
});

test('semantic model and effort options are applied and read back exactly', async () => {
  const { environment, elementMap } = fixture();
  environment.createPointerEvent = (type) => ({ type, button: 0 });
  environment.wait = async () => {};
  const currentModel = new FakeElement({ text: 'GPT-5.5' });
  const modelOption = new FakeElement({ text: 'GPT-5.6' });
  modelOption.click = () => { modelOption.clicked += 1; currentModel.textContent = 'GPT-5.6'; };
  const currentEffort = new FakeElement({ attributes: { 'data-effort': 'min' } });
  const highEffort = new FakeElement({ text: 'High' });
  highEffort.click = () => { highEffort.clicked += 1; currentEffort.attributes.set('data-effort', 'high'); };
  elementMap.set('[data-model-current]', [currentModel]);
  elementMap.set('[role="menuitemradio"]', [new FakeElement({ text: 'GPT-5.6 Preview' }), modelOption]);
  elementMap.set('[data-effort]', [currentEffort]);
  elementMap.set('[role="menuitem"]', [highEffort]);
  elementMap.set('[data-model-menu]', [new FakeElement()]);
  const semanticProfile = {
    ...profile,
    selection: {
      ...profile.selection,
      order: ['model', 'nativeMode', 'effort'],
      model: {
        source: 'text', selector: '[data-model-current]', values: { 'GPT-5.5': 'gpt-5.5', 'GPT-5.6': 'gpt-5.6' },
        prepare: ['[data-model-menu]'],
        options: { 'gpt-5.6': { selector: '[role="menuitemradio"]', accessibleName: 'GPT-5.6' } },
      },
      effort: {
        selector: '[data-effort]', attribute: 'data-effort', values: { min: 'min', high: 'high' },
        prepare: ['[data-model-menu]'],
        options: { high: { selector: '[role="menuitem"]', accessibleName: 'High' } },
      },
    },
  };
  const pinnedBinding = {
    ...pendingBinding,
    surfaceKey: { ...binding.surfaceKey, modelId: 'gpt-5.6', effortId: 'high' },
  };
  environment.href = NEW_CHAT;

  const result = await runContentOperation({
    requestId: 'request-semantic-settings', operation: 'create_or_attach', binding: pinnedBinding,
    payload: createPayload,
  }, semanticProfile, environment);

  assert.equal(result.status, 'ok', result.detail);
  assert.equal(result.value.observedModelId, 'gpt-5.6');
  assert.equal(result.value.observedEffortId, 'high');
  assert.equal(modelOption.clicked, 1);
  assert.equal(highEffort.clicked, 1);
});

test('a model menu that opens only on a pointer press and renders a moment later is pressed and waited for', async () => {
  const { environment, elementMap } = fixture();
  // Like chatgpt.com: a click alone never opens the model menu, and its options render after
  // the press returns, so selecting in the same tick finds no option.
  const currentModel = new FakeElement({ text: 'GPT-6 Sol' });
  const menuButton = new FakeElement();
  const astra = new FakeElement({ text: 'GPT-6 Astra' });
  astra.click = () => { astra.clicked += 1; currentModel.textContent = 'GPT-6 Astra'; elementMap.set('[role="menuitemradio"]', []); };
  let pressed = false;
  menuButton.dispatchEvent = (event) => { menuButton.events.push(event.type); if (event.type === 'pointerdown') pressed = true; return true; };
  environment.createPointerEvent = (type) => ({ type, button: 0 });
  environment.wait = async () => { if (pressed) elementMap.set('[role="menuitemradio"]', [new FakeElement({ text: 'GPT-6 Sol' }), astra]); };
  elementMap.set('[data-model-current]', [currentModel]);
  elementMap.set('[data-model-menu]', [menuButton]);
  elementMap.set('[role="menuitemradio"]', []);
  const menuProfile = {
    ...profile,
    selection: {
      ...profile.selection,
      model: {
        source: 'text', selector: '[data-model-current]', values: { 'GPT-6 Sol': 'gpt-6-sol', 'GPT-6 Astra': 'gpt-6-astra' },
        prepare: ['[data-model-menu]'],
        options: { 'gpt-6-astra': { selector: '[role="menuitemradio"]', accessibleName: 'GPT-6 Astra' } },
      },
    },
  };
  const create = {
    requestId: 'request-menu-model', operation: 'create_or_attach',
    binding: { ...pendingBinding, surfaceKey: { ...binding.surfaceKey, modelId: 'gpt-6-astra' } },
    payload: createPayload,
  };
  environment.href = NEW_CHAT;

  const result = await runContentOperation(create, menuProfile, environment);

  assert.equal(result.status, 'ok', result.detail);
  assert.equal(result.value.observedModelId, 'gpt-6-astra');
  assert.equal(astra.clicked, 1);
  // One trusted press: the full sequence reaches the button, its click the page's own click handler.
  assert.deepEqual(menuButton.events.slice(0, 4), ['pointerdown', 'mousedown', 'pointerup', 'mouseup']);
  assert.equal(menuButton.clicked, 1);
});

test('a model menu press the page dropped is repeated; a menu that never shows the option says why the create failed', async () => {
  const setup = ({ drops }) => {
    const { environment, elementMap } = fixture();
    const currentModel = new FakeElement({ text: 'GPT-6 Sol' });
    const menuButton = new FakeElement({ attributes: { 'aria-expanded': 'false' } });
    const astra = new FakeElement({ text: 'GPT-6 Astra' });
    astra.click = () => { astra.clicked += 1; currentModel.textContent = 'GPT-6 Astra'; };
    let dropped = 0;
    menuButton.dispatchEvent = (event) => {
      menuButton.events.push(event.type);
      if (event.type !== 'pointerdown') return true;
      if (dropped < drops) { dropped += 1; return true; }
      menuButton.attributes.set('aria-expanded', 'true');
      elementMap.set('[role="menuitemradio"]', [new FakeElement({ text: 'GPT-6 Sol' }), astra]);
      return true;
    };
    // The page's clock moves with each wait: a dropped press is made again once a second has passed on it.
    let now = 1_000;
    environment.nowMs = () => now;
    environment.wait = async (ms) => { now += ms; };
    elementMap.set('[data-model-current]', [currentModel]);
    elementMap.set('[data-model-menu]', [menuButton]);
    elementMap.set('[role="menuitemradio"]', []);
    environment.href = NEW_CHAT;
    return { environment, menuButton, astra };
  };
  const menuProfile = {
    ...profile,
    selection: {
      ...profile.selection,
      model: {
        source: 'text', selector: '[data-model-current]', values: { 'GPT-6 Sol': 'gpt-6-sol', 'GPT-6 Astra': 'gpt-6-astra' },
        prepare: ['[data-model-menu]'],
        options: { 'gpt-6-astra': { selector: '[role="menuitemradio"]', accessibleName: 'GPT-6 Astra' } },
      },
    },
  };
  const create = {
    requestId: 'request-menu-model-late', operation: 'create_or_attach',
    binding: { ...pendingBinding, surfaceKey: { ...binding.surfaceKey, modelId: 'gpt-6-astra' } },
    payload: createPayload,
  };

  const late = setup({ drops: 1 });
  const result = await runContentOperation(create, menuProfile, late.environment);
  assert.equal(result.status, 'ok', result.detail);
  assert.equal(late.astra.clicked, 1);
  assert.equal(late.menuButton.events.filter((type) => type === 'pointerdown').length, 2);

  const inert = setup({ drops: Infinity });
  const failed = await runContentOperation(create, menuProfile, inert.environment);
  assert.equal(failed.status, 'unknown');
  assert.match(failed.detail, new RegExp('model selection could not be verified \\(menu step: model option must ' +
    'resolve to one element \\(page shows 0\\) \\(menu expanded: false, \\d+ presses over 8 s, page unknown, ' +
    'page age \\d+ s\\)\\)$'));
  // A check whose reason nearly fills a detail still answers one with its menu step after it.
  const crowded = setup({ drops: Infinity });
  failingQuery(crowded.environment, '[data-model-current]', new Error('y'.repeat(MAX_DETAIL_LENGTH - 100)));
  const cut = await runContentOperation(create, menuProfile, crowded.environment);
  assert.ok(cut.detail.startsWith('browser operation could not be verified: yyy'), cut.detail);

  // In a tab whose timers run a second late, waiting for the menu button or its option ends by the deadline.
  const lateTab = (environment) => {
    let now = Date.now();
    let waits = 0;
    environment.nowMs = () => now;
    environment.loadedAtMs = now;
    environment.wait = async () => { waits += 1; now += 1_000; };
    environment.deadlineMs = now + 2_000;
    return () => waits;
  };
  const unrendered = setup({ drops: 0 });
  unrendered.environment.queryAll = ((queryAll) => (selector) => selector === '[data-model-menu]' ? [] : queryAll(selector))(
    unrendered.environment.queryAll);
  const unrenderedWaits = lateTab(unrendered.environment);
  assert.match((await runContentOperation(create, menuProfile, unrendered.environment)).detail,
    /menu step: model prepare control must resolve to one element \(page shows 0\)/);
  assert.equal(unrenderedWaits(), 2);
  const overdue = setup({ drops: Infinity });
  const overdueWaits = lateTab(overdue.environment);
  assert.match((await runContentOperation(create, menuProfile, overdue.environment)).detail,
    /\(menu expanded: false, 2 presses over 2 s, out of time, page unknown, page age 2 s\)\)$/);
  assert.equal(overdueWaits(), 2);
});

test('a create chooses a setting only in its menu step: its check that follows presses nothing', async () => {
  const { environment, elementMap } = fixture();
  const currentModel = new FakeElement({ text: 'GPT-6 Sol' });
  // A menu button whose menu the press of the menu step never opens, but a later press would.
  const menuButton = new FakeElement();
  const astra = new FakeElement({ text: 'GPT-6 Astra' });
  astra.click = () => { astra.clicked += 1; currentModel.textContent = 'GPT-6 Astra'; };
  menuButton.click = () => {
    menuButton.clicked += 1;
    if (menuButton.clicked > 1) elementMap.set('[role="menuitemradio"]', [astra]);
  };
  environment.wait = async () => {};
  elementMap.set('[data-model-current]', [currentModel]);
  elementMap.set('[data-model-menu]', [menuButton]);
  elementMap.set('[role="menuitemradio"]', []);
  const menuProfile = {
    ...profile,
    selection: {
      ...profile.selection,
      model: {
        source: 'text', selector: '[data-model-current]', values: { 'GPT-6 Sol': 'gpt-6-sol', 'GPT-6 Astra': 'gpt-6-astra' },
        prepare: ['[data-model-menu]'],
        options: { 'gpt-6-astra': { selector: '[role="menuitemradio"]', accessibleName: 'GPT-6 Astra' } },
      },
    },
  };
  environment.href = NEW_CHAT;
  const failed = await runContentOperation({
    requestId: 'request-menu-model-once', operation: 'create_or_attach',
    binding: { ...pendingBinding, surfaceKey: { ...binding.surfaceKey, modelId: 'gpt-6-astra' } },
    payload: createPayload,
  }, menuProfile, environment);

  assert.equal(failed.status, 'unknown');
  assert.match(failed.detail, /model selection could not be verified/);
  assert.deepEqual([menuButton.clicked, astra.clicked], [1, 0],
    'the menu step presses its button once; the check verifies the setting and never chooses it');
});

/** A menu entry as chatgpt.com renders one: its name, then a description in its own element. */
function menuEntry(name, description = '') {
  const entry = new FakeElement({ text: `${name}${description}` });
  entry.childNodes = [name, description].filter(Boolean).map((text) =>
    ({ nodeType: 1, childNodes: [{ nodeType: 3, textContent: ` ${text} ` }] }));
  return entry;
}

function listedMenu({ entries, opens = true }) {
  const { environment, elementMap } = fixture();
  const menuButton = new FakeElement();
  menuButton.dispatchEvent = (event) => {
    menuButton.events.push(event.type);
    if (event.type === 'pointerdown' && opens) elementMap.set('[role="menuitemradio"]', entries);
    return true;
  };
  environment.createPointerEvent = (type) => ({ type, button: 0 });
  environment.wait = async () => {};
  elementMap.set('[data-model-current]', [new FakeElement({ text: 'GPT-5.6 Sol' })]);
  elementMap.set('[data-model-menu]', [menuButton]);
  elementMap.set('[role="menuitemradio"]', []);
  const listProfile = {
    ...profile,
    selection: {
      ...profile.selection,
      model: {
        source: 'text', selector: '[data-model-current]', prepare: ['[data-model-menu]'],
        list: { selector: '[role="menuitemradio"]', ignore: ['Heavy'] },
      },
    },
  };
  return { environment, elementMap, menuButton, listProfile };
}

test('a model menu read lists each entry by its own name, chooses nothing, and closes the menu', async () => {
  const entries = [
    menuEntry('Latest'), menuEntry('GPT-5.6 Sol', 'Our smartest model'), menuEntry('GPT-5.5', 'Leaving on October 30'),
    menuEntry('Heavy', 'Upgrade'), menuEntry('Latest'), menuEntry('x'.repeat(65)),
  ];
  const { environment, menuButton, listProfile } = listedMenu({ entries });

  // A name is listed however long the page draws it.
  assert.deepEqual(await readModelMenu(listProfile, environment),
    { chat: ['Latest', 'GPT-5.6 Sol', 'GPT-5.5', 'x'.repeat(65)] });
  assert.ok(entries.every(({ clicked }) => clicked === 0), 'nothing is chosen');
  assert.equal(menuButton.events.includes('pointerdown'), true);
  assert.deepEqual(menuButton.events.slice(-2), ['keydown', 'keyup'], 'the menu is closed');
  assert.equal(environment.trusted.keys().at(-1), 'Escape');
});

// Where a session's model is chosen before its mode (Gemini: Deep Research is listed only beside some models), the
// menu a new chat lists is what each of those modes offers, so a check reads it as every such mode's models; Deep
// Research is not left at its default model alone.
test('a model menu read before the mode is chosen lists the models of every mode its mode control chooses', async () => {
  const gemini = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'google').contract;
  const { environment, listProfile } = listedMenu({ entries: [menuEntry('4 Hydrogen'), menuEntry('4 Neon')] });
  const modelFirst = { ...listProfile, selection: { ...listProfile.selection, order: gemini.selection.order,
    nativeMode: gemini.selection.nativeMode } };
  assert.deepEqual(await readModelMenu(modelFirst, environment),
    { chat: ['4 Hydrogen', '4 Neon'], deep_research: ['4 Hydrogen', '4 Neon'] });

  // Where the mode is chosen first, the menu lists what the mode the page shows offers, and only that.
  const modeFirst = { ...modelFirst, selection: { ...modelFirst.selection, order: undefined } };
  const again = listedMenu({ entries: [menuEntry('4 Hydrogen')] });
  assert.deepEqual(await readModelMenu(modeFirst, again.environment), { chat: ['4 Hydrogen'] });

  // An order that names no model chooses none before the mode.
  const noModel = { ...modelFirst, selection: { ...modelFirst.selection, order: ['nativeMode', 'effort'] } };
  const third = listedMenu({ entries: [menuEntry('4 Hydrogen')] });
  assert.deepEqual(await readModelMenu(noModel, third.environment), { chat: ['4 Hydrogen'] });
});

test('a model menu read offers only the entries the page renders: a menu that renders none lists no model', async () => {
  const copy = Object.assign(menuEntry('GPT-5.5'), { checkVisibility: () => false });
  const listed = listedMenu({ entries: [menuEntry('Latest'), copy] });
  assert.deepEqual(await readModelMenu(listed.listProfile, listed.environment), { chat: ['Latest'] });

  const unshown = listedMenu({ entries: [copy] });
  assert.match((await readModelMenu(unshown.listProfile, unshown.environment)).chat.unread, /lists no model/);
});

test('a model menu button the page renders a moment late is waited for, both to list and to read the chosen model', async () => {
  // Like gemini.google.com: a new chat shows its mode picker only seconds after it loads.
  const renderLate = (environment, elementMap, menuButton) => {
    elementMap.set('[data-model-menu]', []);
    const wait = environment.wait;
    let polls = 0;
    environment.wait = async (ms) => {
      polls += 1;
      if (polls === 2) elementMap.set('[data-model-menu]', [menuButton]);
      return wait(ms);
    };
  };
  const listed = listedMenu({ entries: [menuEntry('Latest')] });
  renderLate(listed.environment, listed.elementMap, listed.menuButton);
  assert.deepEqual(await readModelMenu(listed.listProfile, listed.environment), { chat: ['Latest'] });

  const checked = checkedMenu();
  renderLate(checked.environment, checked.elementMap, checked.menuButton);
  checked.menu.checked = [checked.entries[2]];
  const prepared = await runContentOperation(
    pinnedRequest('prepare', 'gpt-5-5', { attemptId: 'attempt-late' }), checked.modelProfile, checked.environment);
  assert.equal(prepared.status, 'ok', prepared.detail);
  assert.ok(checked.entries.every(({ clicked }) => clicked === 0), 'a prepare only reads the chosen model');
});

test('a model menu that lists its entries a poll after the press is read once it does, not as empty', async () => {
  const { environment, menuButton, entries, menu, modelProfile } = checkedMenu();
  entries[2].click();
  const render = environment.wait;
  let polls = 0;
  // The open menu lists its entries only from the second poll after the press.
  environment.wait = async (ms) => {
    polls = menu.pressed ? polls + 1 : 0;
    if (polls > 1) await render(ms);
  };

  const prepared = await runContentOperation(
    pinnedRequest('prepare', 'gpt-5-5', { attemptId: 'attempt-late-entries' }), modelProfile, environment);
  assert.equal(prepared.status, 'ok', prepared.detail);
  assert.equal(menuButton.events.filter((type) => type === 'pointerdown').length, 1, 'the menu is pressed once');
});

test('a model menu that never opens, or names no model, is reported unread; another site\'s menu is never read',
  async () => {
    const closed = listedMenu({ entries: [menuEntry('Latest')], opens: false });
    assert.deepEqual(await readModelMenu(closed.listProfile, closed.environment), {
      chat: {
        unread: 'model menu was not read: model menu lists no model (menu expanded: unreported, 1 press over 0 s, ' +
          'page unknown, page age 1 s)',
      },
    });
    assert.deepEqual(closed.environment.trusted.keys(), [], 'a menu that never opened is sent no Escape');
    // Entries the list selector matches but cannot name offer no model, which is not a menu offering none.
    const unnamed = listedMenu({ entries: [menuEntry('')] });
    assert.match((await readModelMenu(unnamed.listProfile, unnamed.environment)).chat.unread, /lists no model/);

    const elsewhere = listedMenu({ entries: [menuEntry('Latest')] });
    elsewhere.environment.href = 'https://example.com/';
    assert.deepEqual(await readModelMenu(elsewhere.listProfile, elsewhere.environment), {});
    assert.deepEqual(elsewhere.menuButton.events, [], 'another site\'s menu is never pressed');
    // A profile that declares no list never presses the menu either.
    const unlisted = listedMenu({ entries: [menuEntry('Latest')] });
    const { list: _list, ...model } = unlisted.listProfile.selection.model;
    const unlistedProfile = { ...unlisted.listProfile, selection: { ...unlisted.listProfile.selection, model } };
    assert.deepEqual(await readModelMenu(unlistedProfile, unlisted.environment), {});
    assert.deepEqual(unlisted.menuButton.events, []);
  });

test('a picker drawn after the read budget is reported unread, not as no models', async () => {
  // Like gemini.google.com's mode picker, which a new chat can draw about 4.5 s after it loads: past the menu's polls.
  const late = listedMenu({ entries: [menuEntry('Latest')] });
  let now = 1_000;
  late.environment.nowMs = () => now;
  late.environment.wait = async (ms) => {
    now += ms;
    late.elementMap.set('[data-model-menu]', now >= 5_500 ? [late.menuButton] : []);
  };
  late.elementMap.set('[data-model-menu]', []);
  assert.deepEqual(await readModelMenu(late.listProfile, late.environment), {
    chat: { unread: 'model menu was not read: model prepare control must resolve to one element (page shows 0)' },
  });
  assert.deepEqual(late.menuButton.events, [], 'the read ended before the picker was drawn');
  // A page that shows no mode names no mode for what its menu offers.
  const unshown = listedMenu({ entries: [menuEntry('Latest')] });
  unshown.elementMap.set('[data-mode]', []);
  assert.deepEqual(await readModelMenu(unshown.listProfile, unshown.environment), {});
  assert.deepEqual(unshown.menuButton.events, []);
});

/**
 * gemini.google.com's open mode picker (2026-11-17): each model a menuitemradio carrying data-mode-id, a category then
 * the model's name, the chosen one marked by a check icon; an upsell_ mode id is an upgrade offer; then "Thinking
 * level", a menuitem that opens a submenu of Low, Medium and High radios, which the picker holds undrawn until it opens.
 */
function geminiPicker({ wrapped = false } = {}) {
  // A redesign may draw each entry's label block inside wrappers of its own (`wrapped`).
  const label = (html) => wrapped ? `<div class="x4f2-label"><section>${html}</section></div>` : html;
  const entry = (category, name, attributes = '', checked = false, role = 'menuitemradio') =>
    `<gem-menu-item role="${role}"${attributes}><gem-menu-item-content><div>` +
    `${checked ? '<gem-icon aria-label="Selected"><mat-icon></mat-icon></gem-icon>' : ''}</div>` +
    `<div>${label(`<span> ${category} </span>${name ? `<div>${name}</div>` : ''}`)}</div>` +
    `${name === '3.8 Flash' ? '<div>New</div>' : ''}</gem-menu-item-content></gem-menu-item>`;
  return '<gem-menu role="menu">' + entry('Quick answers', '3.5 Flash-Lite', ' data-mode-id="a1"', true) +
    entry('Everyday help', '3.8 Flash', ' data-mode-id="b2"') +
    entry('Detailed research', '3.1 Pro', ' data-mode-id="c3"') +
    entry('Most complex work', '4 Carbon', ' data-mode-id="upsell_MODE_CATEGORY_ULTRA"') +
    '<mat-divider role="separator"></mat-divider>' +
    entry('Thinking level', '', ' aria-haspopup="true"', false, 'menuitem') +
    '<div style="display: none"><gem-menu role="menu">' + entry('Low', 'Quick and efficient', '', true) +
    entry('Medium', 'Balanced depth') + entry('High', 'Extra thorough') + '</gem-menu></div></gem-menu>';
}

/**
 * What a provider's shipped contract offers from its model menu on a new-chat page of `html`, whose menu `button`
 * lists `menu` once pressed.
 */
async function offeredFrom(providerId, { html, button, menu, view }) {
  const contract = PROVIDER_CONTRACTS.find((entry) => entry.providerId === providerId).contract;
  const profile = resolveSurfaceProfile(contract, { browserProfileId: 'work-profile', nativeModeId: 'chat' });
  const environment = pageEnvironment(`<html><body>${html}<div id="menu"></div></body></html>`, contract.newChatUrl);
  const document = environment.documentElement.ownerDocument;
  document.querySelector(button).dispatchEvent = (event) => {
    if (event.type !== 'pointerdown') return true;
    document.querySelector('#menu').innerHTML = menu;
    // A menu that opens on a view of its own shows its list once its `view` entry is pressed.
    const toggle = view && document.querySelector(`#menu ${view}`);
    if (toggle) {
      toggle.dispatchEvent = (pressed) => {
        if (pressed.type !== 'pointerdown') return true;
        for (const hidden of document.querySelectorAll('#menu [aria-hidden="true"]')) {
          hidden.removeAttribute('aria-hidden');
          hidden.removeAttribute('inert');
        }
        return true;
      };
    }
    return true;
  };
  const event = (type) => ({ type });
  Object.assign(environment, { wait: async () => {}, createPointerEvent: event, createEvent: event });
  return readModelMenu(profile, environment);
}

test('the shipped Gemini picker offers its models by name, not its categories, upgrade offer, Thinking level or levels',
  async () => {
    const html = '<button aria-label="Open mode picker, currently Flash-Lite">Flash-Lite</button>';
    // A Gemini session's model is chosen before its mode, so Deep Research offers what the new chat's menu lists.
    const models = ['3.5 Flash-Lite', '3.8 Flash', '3.1 Pro'];
    assert.deepEqual(await offeredFrom('google', { html, button: 'button', menu: geminiPicker() }),
      { chat: models, deep_research: models });
  });

test('the shipped Gemini picker reads each model\'s name at whatever depth the page draws its label block', async () => {
  const html = '<button aria-label="Open mode picker, currently Flash-Lite">Flash-Lite</button>';
  const models = ['3.5 Flash-Lite', '3.8 Flash', '3.1 Pro'];
  assert.deepEqual(await offeredFrom('google', { html, button: 'button', menu: geminiPicker({ wrapped: true }) }),
    { chat: models, deep_research: models });
});

test('ChatGPT and Grok offer their menus\' model entries alone, not the settings and offers listed beside them', async () => {
  // chatgpt.com's model menu opens on a simple view: a "Select model" toggle naming the current model, a fast-mode
  // checkbox and the Power slider. Its model list is a second view, held inert behind the first until the toggle shows
  // it (2026-11-23).
  const chatgpt = '<header><div role="group" aria-label="Composer mode"><button aria-pressed="true">Chat</button>' +
    '<button aria-pressed="false">Work</button></div></header>' +
    '<button aria-label="Select ChatGPT model">GPT-6.1 Sol</button>';
  const simple = '<div aria-hidden="false"><div role="menuitem" aria-label="Select model"><span>GPT-6.1 Sol</span>' +
    '<span>Thinking</span></div><div role="menuitemcheckbox" aria-checked="false" aria-label="Enable fast mode">' +
    '<span>Fast mode</span></div><span role="status">Power, 1 of 5.</span><div role="menuitem" aria-label="Power">' +
    '<span role="slider" aria-valuemin="0" aria-valuemax="5" aria-valuenow="1"></span></div></div>';
  const list = '<div aria-hidden="true" inert><div>Select model</div>' +
    '<div role="menuitemradio" aria-checked="true"><div><span>Default</span><span>Picks for you</span></div></div>' +
    ['GPT-6.1 Sol', 'GPT-5.6 Luna'].map((name) => `<div role="menuitemradio" aria-checked="false"><span>${name}` +
      '</span></div>').join('') + '</div>';
  assert.deepEqual(await offeredFrom('openai', {
    html: chatgpt, button: 'button[aria-label="Select ChatGPT model"]', menu: `<div role="menu">${simple}${list}</div>`,
    view: '[aria-label="Select model"]',
  }), { chat: ['Default', 'GPT-6.1 Sol', 'GPT-5.6 Luna'] });

  // grok.com lists its models as checkboxes (2026-11-17; radios before), Build and Heavy among them, then Premium, an
  // upgrade offer of its own. On a plan that cannot pick Auto, Expert or Heavy, each says "Requires SuperGrok", and
  // nothing else marks them: in a screen-reader note in the 2026-10 radio menu (kept sanitized, "Xxxxxxxx
  // XxxxxXxxx"), as visible text in the 2026-12-03 checkbox menu.
  for (const note of ['<span class="sr-only">Requires SuperGrok</span>', '<span>Requires SuperGrok</span>']) {
    const grokMenu = (noted) => ({
      html: '<button aria-label="Model: Fast">Fast</button>', button: 'button',
      menu: `<div role="menu"><div role="group">${['Fast', 'Build', 'Auto', 'Expert', 'Heavy'].map((name) =>
        `<div role="menuitemcheckbox" aria-checked="${name === 'Fast'}"><span>${name}</span>` +
        `${noted.includes(name) ? note : ''}</div>`).join('')}</div><div><div role="menuitem"><span>Premium</span>` +
        '<p>More of everything</p><button>Upgrade</button></div></div></div>',
    });
    assert.deepEqual(await offeredFrom('xai', grokMenu(['Auto', 'Expert', 'Heavy'])), { chat: ['Fast'] });
    // The note alone says what a plan cannot pick: on a plan that can pick Heavy, its menu marks none, and Heavy is
    // offered with the rest.
    assert.deepEqual(await offeredFrom('xai', grokMenu([])), { chat: ['Fast', 'Auto', 'Expert', 'Heavy'] });
  }
});

// Only Grok's contract says what its menu writes in an entry its plan cannot pick. Another provider's menu entry is
// offered whatever its text says, and whether or not it takes a press, as before the 2026-12-03 Grok fix.
test('a model menu entry that says it requires something, or takes no press, is offered on a page other than Grok\'s',
  async () => {
    const html = '<button data-testid="model-select-trigger"><span class="name">K2.5</span></button>';
    const entry = (name, description, extra = '') => `<div data-testid="model-option" role="menuitemradio"${extra}` +
      ` aria-checked="${name === 'K2.5'}"><span class="name">${name}</span><p>${description}</p></div>`;
    const menu = `<div role="menu">${entry('K2.5', 'Quick answers')}${entry('K2.5 Thinking', 'Requires more time')}` +
      `${entry('K2.5 Agent', 'Plans and acts', ' aria-disabled="true"')}</div>`;
    assert.deepEqual(await offeredFrom('moonshot', { html, button: '[data-testid="model-select-trigger"]', menu }),
      { chat: ['K2.5', 'K2.5 Thinking', 'K2.5 Agent'] });
  });

test('an offered model is chosen by the entry\'s own name, even where the entry also shows a description', async () => {
  // "GPT-5.5" is in "GPT-5.5 Pro", and the entry's full text runs its description into its name.
  const pro = menuEntry('GPT-5.5 Pro');
  const older = menuEntry('GPT-5.5', 'Leaving on October 30');
  const { environment, elementMap, listProfile } = listedMenu({ entries: [pro, older] });
  older.click = () => { older.clicked += 1; elementMap.get('[data-model-current]')[0].textContent = 'GPT-5.5'; };
  const model = {
    ...listProfile.selection.model,
    options: { 'gpt-5-5': { selector: '[role="menuitemradio"]', accessibleName: 'GPT-5.5' } },
    values: { 'GPT-5.6 Sol': 'gpt-5-6-sol', 'GPT-5.5 Pro': 'gpt-5-5-pro', 'GPT-5.5': 'gpt-5-5' },
  };
  const modelProfile = { ...listProfile, selection: { ...listProfile.selection, model } };
  const create = {
    requestId: 'request-listed-model', operation: 'create_or_attach',
    binding: { ...pendingBinding, surfaceKey: { ...binding.surfaceKey, modelId: 'gpt-5-5' } },
    payload: createPayload,
  };
  environment.href = NEW_CHAT;

  const result = await runContentOperation(create, modelProfile, environment);

  assert.equal(result.status, 'ok', result.detail);
  assert.equal(result.value.observedModelId, 'gpt-5-5');
  assert.equal(older.clicked, 1);
  assert.equal(pro.clicked, 0);
});

/**
 * A model button that shows only an effort ("Thinking effort"): its menu marks the chosen model as checked. Like
 * chatgpt.com's, the menu opens only on a primary press (a plain click does nothing) and lists its entries only after
 * the press returns.
 */
function checkedMenu({ opens = true } = {}) {
  const { environment, elementMap, menuButton, listProfile } = listedMenu({
    entries: [], opens: false,
  });
  const entries = [menuEntry('Latest'), menuEntry('GPT-5.6 Sol'), menuEntry('GPT-5.5')];
  const menu = { checked: [entries[0]], pressed: false };
  const close = () => {
    menu.pressed = false;
    elementMap.set('[role="menuitemradio"]', []);
    elementMap.set('[data-checked-model]', []);
  };
  menuButton.click = () => { menuButton.clicked += 1; };
  menuButton.dispatchEvent = (event) => {
    menuButton.events.push(event.type);
    if (event.type === 'pointerdown' && opens) menu.pressed = true;
    if (event.type === 'keydown') close();
    return true;
  };
  environment.wait = async () => {
    if (!menu.pressed) return;
    elementMap.set('[role="menuitemradio"]', entries);
    elementMap.set('[data-checked-model]', menu.checked);
  };
  for (const entry of entries) {
    entry.click = () => { entry.clicked += 1; menu.checked = [entry]; close(); };
  }
  elementMap.set('[data-model-current]', [new FakeElement({ text: 'Thinking effort' })]);
  const model = {
    ...listProfile.selection.model,
    list: { ...listProfile.selection.model.list, checked: '[data-checked-model]' },
    options: Object.fromEntries([['latest', 'Latest'], ['gpt-5-6-sol', 'GPT-5.6 Sol'], ['gpt-5-5', 'GPT-5.5']]
      .map(([modelId, name]) => [modelId, { selector: '[role="menuitemradio"]', accessibleName: name }])),
    values: { Latest: 'latest', 'GPT-5.6 Sol': 'gpt-5-6-sol', 'GPT-5.5': 'gpt-5-5' },
  };
  const modelProfile = { ...listProfile, selection: { ...listProfile.selection, model } };
  return { environment, elementMap, menuButton, entries, menu, modelProfile };
}

function pinnedRequest(operation, modelId, payload) {
  return {
    requestId: `request-${operation}-${modelId}`, operation,
    binding: { ...binding, surfaceKey: { ...binding.surfaceKey, modelId } }, payload,
  };
}

/** The create of a session pinned to `modelId`, made where a create is: on the new chat (see pendingFixture). */
const pinnedCreate = (modelId) => ({
  ...pinnedRequest('create_or_attach', modelId, createPayload),
  binding: { ...pendingBinding, surfaceKey: { ...binding.surfaceKey, modelId } },
});

test('a model the button does not name is verified by the entry its menu marks as chosen, and the menu is closed', async () => {
  const { environment, elementMap, menuButton, entries, menu, modelProfile } = checkedMenu();
  const create = pinnedCreate('gpt-5-5');
  environment.href = NEW_CHAT;

  const created = await runContentOperation(create, modelProfile, environment);

  assert.equal(created.status, 'ok', created.detail);
  assert.equal(created.value.observedModelId, 'gpt-5-5');
  assert.deepEqual(entries.map(({ clicked }) => clicked), [0, 0, 1], 'only the offered model is chosen, once');
  assert.deepEqual(elementMap.get('[role="menuitemradio"]'), [], 'the menu is closed');
  assert.deepEqual(menuButton.events.slice(-2), ['keydown', 'keyup']);
  assert.equal(environment.trusted.keys().at(-1), 'Escape');
  assert.equal(menuButton.clicked, 2, 'the menu is opened by one press to choose, and one to read its checked entry');

  // The opened session's identity check reads it the same way.
  const identified = await runContentOperation({ ...request('identify'), binding: create.binding }, modelProfile,
    environment);
  assert.equal(identified.status, 'ok', identified.detail);
  assert.equal(identified.value.observedModelId, 'gpt-5-5');

  // Each turn verifies the bound model again the same way, and refuses once the page has another model checked.
  environment.href = binding.conversationLocator;
  const prepare = pinnedRequest('prepare', 'gpt-5-5', { attemptId: 'attempt-checked' });
  const prepared = await runContentOperation(prepare, modelProfile, environment);
  assert.equal(prepared.status, 'ok', prepared.detail);
  assert.equal(prepared.identity.observedModelId, null, 'an identity read on every message never opens the menu');
  assert.equal(executeContentOperation(prepare, modelProfile, environment).status, 'unknown',
    'a read serves only its own message');
  menu.checked = [entries[0]];
  const changed = await runContentOperation(
    pinnedRequest('prepare', 'gpt-5-5', { attemptId: 'attempt-checked-2' }), modelProfile, environment);
  assert.equal(changed.status, 'unknown');
  assert.match(changed.detail, /model changed after exact-session binding/);
  assert.deepEqual(elementMap.get('[role="menuitemradio"]'), [], 'a refused check closes the menu too');
  assert.deepEqual(entries.map(({ clicked }) => clicked), [0, 0, 1], 'a check never chooses anything');
});

// The new-chat page chatgpt.com keeps in the DOM after a first turn, not rendered, has a model button of its own.
test('a prepare reads its bound model from the menu of the model button the page renders, and never presses an ' +
  'unrendered copy', async () => {
  const { environment, elementMap, menuButton, entries, menu, modelProfile } = checkedMenu();
  menu.checked = [entries[2]];
  const copy = unrendered();
  elementMap.set('[data-model-menu]', [copy, menuButton]);

  const prepared = await runContentOperation(
    pinnedRequest('prepare', 'gpt-5-5', { attemptId: 'attempt-unrendered-menu' }), modelProfile, environment);
  assert.equal(prepared.status, 'ok', prepared.detail);
  assert.equal(menuButton.events.filter((type) => type === 'pointerdown').length, 1);
  assert.deepEqual(copy.events, [], 'the unrendered copy is never pressed');
});

test('a prepare reads its bound model from the entry the rendered menu marks as chosen, not from an unrendered ' +
  'checked copy', async () => {
  const { environment, entries, menu, modelProfile } = checkedMenu();
  menu.checked = [Object.assign(menuEntry('Latest'), { checkVisibility: () => false }), entries[2]];

  const prepared = await runContentOperation(
    pinnedRequest('prepare', 'gpt-5-5', { attemptId: 'attempt-unrendered-checked' }), modelProfile, environment);
  assert.equal(prepared.status, 'ok', prepared.detail);
});

test('a check without the menu read before it never presses the menu, and leaves a named model unobserved', () => {
  const { environment, menuButton, entries, modelProfile } = checkedMenu();
  entries[2].click();
  const prepared = executeContentOperation(
    pinnedRequest('prepare', 'gpt-5-5', { attemptId: 'attempt-unread' }), modelProfile, environment);
  assert.equal(prepared.status, 'unknown');
  assert.match(prepared.detail, /model changed after exact-session binding/);
  assert.equal(menuButton.clicked, 0);
  assert.deepEqual(menuButton.events, []);
});

test('a session on the native default model never opens the model menu to verify it', async () => {
  const { environment, menuButton, modelProfile } = checkedMenu();
  const prepare = pinnedRequest('prepare', 'provider_default', { attemptId: 'attempt-default' });
  assert.equal((await runContentOperation(prepare, modelProfile, environment)).status, 'ok');
  assert.equal(menuButton.clicked, 0);
  assert.deepEqual(menuButton.events, []);
});

test('a model the button names is verified from the button without opening its menu', async () => {
  const { environment, elementMap, menuButton, modelProfile } = checkedMenu();
  elementMap.set('[data-model-current]', [new FakeElement({ text: 'GPT-5.5' })]);
  const prepared = await runContentOperation(
    pinnedRequest('prepare', 'gpt-5-5', { attemptId: 'attempt-shown' }), modelProfile, environment);
  assert.equal(prepared.status, 'ok', prepared.detail);
  assert.deepEqual(menuButton.events, []);
});

test('a submit verifies a model the button does not name by its checked entry, closes the menu, and sends',
  async () => {
  const { environment, elementMap, menuButton, entries, modelProfile } = checkedMenu();
  entries[2].click();
  const prepared = await runContentOperation(
    pinnedRequest('prepare', 'gpt-5-5', { attemptId: 'attempt-checked-send' }), modelProfile, environment);
  assert.equal(prepared.status, 'ok', prepared.detail);
  menuButton.events.length = 0;

  const submitted = await runContentOperation(pinnedRequest('submit', 'gpt-5-5', {
    attemptId: 'attempt-checked-send', text: 'Send on the chosen model.',
    nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }), modelProfile, environment);
  assert.equal(submitted.status, 'ok', submitted.detail);
  assert.deepEqual(menuButton.events, ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'keydown', 'keyup'],
    'the menu is pressed open to read its checked entry, then closed');
  assert.equal(environment.trusted.keys().at(-1), 'Escape');
  assert.equal(elementMap.get('[data-submit]')[0].clicked, 1);
  assert.deepEqual(entries.map(({ clicked }) => clicked), [0, 0, 1], 'nothing is chosen');
});

test('a model list that declares no checked entry is never pressed open to verify a model', async () => {
  const { environment, elementMap, menuButton, listProfile } = listedMenu({ entries: [menuEntry('GPT-5.5')] });
  const model = { ...listProfile.selection.model, values: { 'GPT-5.5': 'gpt-5-5' } };
  const unchecked = { ...listProfile, selection: { ...listProfile.selection, model } };
  const name = (text) => elementMap.set('[data-model-current]', [new FakeElement({ text })]);
  name('GPT-5.5');
  const prepared = await runContentOperation(
    pinnedRequest('prepare', 'gpt-5-5', { attemptId: 'attempt-unchecked' }), unchecked, environment);
  assert.equal(prepared.status, 'ok', prepared.detail);

  name('Thinking effort');
  for (const [operation, payload] of [
    ['submit', {
      attemptId: 'attempt-unchecked', text: 'Never sent.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
    }],
    ['prepare', { attemptId: 'attempt-unchecked' }],
  ]) {
    const result = await runContentOperation(pinnedRequest(operation, 'gpt-5-5', payload), unchecked, environment);
    assert.equal(result.status, 'unknown', operation);
    assert.match(result.detail, /model changed after exact-session binding/);
  }
  assert.deepEqual(menuButton.events, [], 'the menu is never pressed');
});

test('a model menu that marks no entry, or more than one, leaves a named model unverified and says so', async () => {
  const { environment, elementMap, entries, menu, modelProfile } = checkedMenu();
  environment.href = NEW_CHAT;
  // A chosen entry closes its menu: the page draws neither its entries nor their marks until it is opened again.
  const close = () => {
    menu.pressed = false;
    elementMap.set('[role="menuitemradio"]', []);
    elementMap.set('[data-checked-model]', []);
  };
  for (const entry of entries) entry.click = () => { entry.clicked += 1; menu.checked = []; close(); };
  const unmarked = await runContentOperation(pinnedCreate('gpt-5-5'), modelProfile, environment);
  assert.equal(unmarked.status, 'unknown');
  assert.match(unmarked.detail, /model selection could not be verified$/);

  for (const entry of entries) {
    entry.click = () => { entry.clicked += 1; menu.checked = [entries[1], entry]; close(); };
  }
  const twice = await runContentOperation(pinnedCreate('gpt-5-5'), modelProfile, environment);
  assert.equal(twice.status, 'unknown');
  assert.match(twice.detail, /setting menu marks more than one entry/);
});

test('a model menu that never opens leaves a named model unverified and says where the menu step stopped', async () => {
  const { environment, modelProfile } = checkedMenu({ opens: false });
  const prepared = await runContentOperation(
    pinnedRequest('prepare', 'gpt-5-5', { attemptId: 'attempt-closed' }), modelProfile, environment);
  assert.equal(prepared.status, 'unknown');
  assert.match(prepared.detail, /model changed after exact-session binding/);

  environment.href = NEW_CHAT;
  const created = await runContentOperation(pinnedCreate('gpt-5-5'), modelProfile, environment);
  assert.equal(created.status, 'unknown');
  assert.match(created.detail, /model selection could not be verified \(menu step: model option must resolve to one element/);
});

test('a model menu is never pressed, even only to read its checked entry, on a page that is not the exact one',
  async () => {
  const moves = {
    'another account': ({ elementMap }) => elementMap.get('#account')[0].attributes.set('aria-label', 'someone-else'),
    'another conversation': ({ environment }) => { environment.href = 'https://chatgpt.com/c/conversation-2'; },
  };
  for (const [elsewhere, move] of Object.entries(moves)) {
    const page = checkedMenu();
    const { environment, menuButton, entries, modelProfile } = page;
    entries[2].click();
    const prepared = await runContentOperation(
      pinnedRequest('prepare', 'gpt-5-5', { attemptId: 'attempt-moved' }), modelProfile, environment);
    assert.equal(prepared.status, 'ok', prepared.detail);
    assert.ok(menuButton.events.includes('pointerdown'), 'on the exact page the menu is pressed to read it');
    menuButton.events.length = 0;
    menuButton.clicked = 0;

    move(page);
    for (const [operation, payload] of [
      ['identify', {}],
      ['prepare', { attemptId: 'attempt-elsewhere' }],
      ['submit', {
        attemptId: 'attempt-moved', text: 'Never sent.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
      }],
    ]) {
      const result = await runContentOperation(pinnedRequest(operation, 'gpt-5-5', payload), modelProfile, environment);
      assert.equal(result.status, 'unknown', `${operation} on a page that shows ${elsewhere}`);
      assert.match(result.detail, /does not match|another account/);
      assert.deepEqual(menuButton.events, [], `${operation} presses nothing on a page that shows ${elsewhere}`);
    }
    assert.equal(menuButton.clicked, 0);
    assert.deepEqual(entries.map(({ clicked }) => clicked), [0, 0, 1], 'nothing is chosen');
  }
});

test('a create can activate and verify a presence-observed native mode through bounded UI preparation', async () => {
  const { elementMap, environment } = fixture();
  const tools = new FakeElement();
  const moreTools = new FakeElement();
  const deepResearch = new FakeElement();
  const active = new FakeElement();
  elementMap.set('[data-tools]', [tools]);
  elementMap.set('[data-more-tools]', []);
  elementMap.set('[data-deep-research]', []);
  elementMap.set('[data-deep-research-active]', []);
  // Each menu opens only on a primary press, as a provider's does.
  const opens = (element, selector, shown) => {
    element.dispatchEvent = (event) => {
      element.events.push(event.type);
      if (event.type === 'pointerdown') elementMap.set(selector, [shown]);
      return true;
    };
  };
  opens(tools, '[data-more-tools]', moreTools);
  opens(moreTools, '[data-deep-research]', deepResearch);
  environment.createPointerEvent = (type) => ({ type, button: 0 });
  environment.wait = async () => {};
  deepResearch.click = () => {
    deepResearch.clicked += 1;
    elementMap.set('[data-deep-research-active]', [active]);
  };
  const selectedProfile = {
    ...profile,
    selection: {
      nativeMode: {
        source: 'presence', selector: '[data-deep-research-active]',
        presentValue: 'deep_research', absentValue: 'chat',
        prepare: ['[data-tools]', '[data-more-tools]'],
        options: { deep_research: '[data-deep-research]', chat: '[data-deep-research-active]' },
      },
    },
  };
  const selectedBinding = {
    ...pendingBinding,
    surfaceKey: { ...binding.surfaceKey, nativeModeId: 'deep_research' },
  };
  environment.href = NEW_CHAT;

  const result = await runContentOperation({
    requestId: 'request-presence-mode', operation: 'create_or_attach', binding: selectedBinding,
    payload: createPayload,
  }, selectedProfile, environment);

  assert.equal(result.status, 'ok', result.detail);
  assert.equal(result.value.observedNativeModeId, 'deep_research');
  assert.deepEqual([tools, moreTools].map(({ events }) => events.filter((type) => type === 'pointerdown').length), [1, 1]);
  assert.equal(deepResearch.clicked, 1);
});

// claude.ai's "+" button opens a menu only on a primary press, and the page draws the menu after the press returns;
// Research is a checkbox in it, and once on the composer shows a "Research mode" button. The shipped contract turns it
// on by pressing "+" and waiting for the menu, then pressing Research once.
test('the shipped Claude contract turns Research on from a "+" menu drawn only after a primary press', async () => {
  const anthropic = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'anthropic').contract;
  const environment = Object.assign(pageEnvironment('<html><body><button data-testid="user-menu-button">' +
    '<span aria-label="Owner Name"></span></button><div contenteditable="true"></div>' +
    '<button aria-label="Add files, connectors, and more" aria-haspopup="menu" aria-expanded="false"></button>' +
    '<div data-composer-tools></div></body></html>', anthropic.newChatUrl), { nowMs: () => 1_000 });
  const document = environment.documentElement.ownerDocument;
  const plus = document.querySelector('[aria-haspopup="menu"]');
  let pressed = false;
  let research = 0;
  plus.addEventListener('pointerdown', () => { pressed = true; });
  environment.createPointerEvent = (type) => new document.defaultView.Event(type, { bubbles: true });
  environment.wait = async () => {
    if (!pressed || document.querySelector('[role="menu"]')) return;
    plus.setAttribute('aria-expanded', 'true');
    document.querySelector('[data-composer-tools]').innerHTML = '<div role="menu"><div role="menuitem">Xxxxxx</div>' +
      '<div role="menuitemcheckbox" aria-checked="false">Research</div></div>';
    document.querySelector('[role="menuitemcheckbox"]').addEventListener('click', () => {
      research += 1;
      document.querySelector('[data-composer-tools]').innerHTML = '<button aria-label="Research mode"></button>';
    });
  };
  const researchProfile = resolveSurfaceProfile(anthropic,
    { browserProfileId: 'work-profile', nativeModeId: 'research' });
  const result = await runContentOperation({
    ...request('create_or_attach', { mode: 'create' }),
    binding: { ...binding, providerOrigin: anthropic.providerOrigin, accountId: 'Owner Name',
      conversationLocator: undefined, surfaceKey: { ...binding.surfaceKey, providerId: 'anthropic',
        nativeModeId: 'research' } },
  }, researchProfile, environment);
  assert.equal(result.status, 'ok', result.detail);
  assert.equal(result.value.observedNativeModeId, 'research');
  assert.equal(research, 1, 'Research is pressed once');
});

// A per-message setting is no part of a bound chat, but a new chat must show the mode it was made in.
test('a create of a Claude Research chat whose "+" menu offers no Research is refused', async () => {
  const anthropic = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'anthropic').contract;
  const environment = Object.assign(pageEnvironment('<html><body><button data-testid="user-menu-button">' +
    '<span aria-label="Owner Name"></span></button><div contenteditable="true"></div>' +
    '<button aria-label="Add files, connectors, and more" aria-haspopup="menu" aria-expanded="false"></button>' +
    '<div data-composer-tools></div></body></html>', anthropic.newChatUrl), { nowMs: () => 1_000 });
  const document = environment.documentElement.ownerDocument;
  const plus = document.querySelector('[aria-haspopup="menu"]');
  let pressed = false;
  plus.addEventListener('pointerdown', () => { pressed = true; });
  environment.createPointerEvent = (type) => new document.defaultView.Event(type, { bubbles: true });
  environment.wait = async () => {
    if (!pressed || document.querySelector('[role="menu"]')) return;
    plus.setAttribute('aria-expanded', 'true');
    document.querySelector('[data-composer-tools]').innerHTML = '<div role="menu"><div role="menuitem">Add files</div>' +
      '</div>';
  };
  const result = await runContentOperation({
    ...request('create_or_attach', { mode: 'create' }),
    binding: { ...binding, providerOrigin: anthropic.providerOrigin, accountId: 'Owner Name',
      conversationLocator: undefined, surfaceKey: { ...binding.surfaceKey, providerId: 'anthropic',
        nativeModeId: 'research' } },
  }, resolveSurfaceProfile(anthropic, { browserProfileId: 'work-profile', nativeModeId: 'research' }), environment);
  assert.notEqual(result.status, 'ok');
  assert.match(result.detail, /native mode selection could not be verified/);
});

// Seen 2026-11-29: each follow-up turn into a bound Claude Research conversation failed its prepare with "native mode
// changed after exact-session binding". The conversation loaded again shows no "Research mode" button (read live in
// that conversation, 2026-11-29), so its page reads Cowork: Research is the composer's, not the conversation's.
test('a turn into a bound Claude Research conversation turns Research on again where its page shows it off, and ' +
  'presses nothing where it shows it on; a Cowork conversation\'s turn presses nothing', async () => {
  const anthropic = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'anthropic').contract;
  const locator = 'https://claude.ai/chat/ed19b555-e1b8-4a69-b4f7-0e475ad79714';
  const conversation = (researchOn) => {
    const environment = Object.assign(pageEnvironment('<html><body><button data-testid="user-menu-button">' +
      '<span aria-label="Owner Name"></span></button><div contenteditable="true"></div>' +
      '<button aria-label="Add files, connectors, and more" aria-haspopup="menu" aria-expanded="false"></button>' +
      `<div data-composer-tools>${researchOn ? '<button aria-label="Research mode"></button>' : ''}</div>` +
      '</body></html>', locator), { nowMs: () => 1_000 });
    const document = environment.documentElement.ownerDocument;
    const plus = document.querySelector('[aria-haspopup="menu"]');
    const presses = [];
    let pressed = false;
    plus.addEventListener('pointerdown', () => { pressed = true; presses.push('+'); });
    environment.createPointerEvent = (type) => new document.defaultView.Event(type, { bubbles: true });
    environment.wait = async () => {
      if (!pressed || document.querySelector('[role="menu"]')) return;
      plus.setAttribute('aria-expanded', 'true');
      document.querySelector('[data-composer-tools]').innerHTML = '<div role="menu">' +
        '<div role="menuitemcheckbox" aria-checked="false">Research</div></div>';
      document.querySelector('[role="menuitemcheckbox"]').addEventListener('click', () => {
        presses.push('Research');
        document.querySelector('[data-composer-tools]').innerHTML = '<button aria-label="Research mode"></button>';
      });
    };
    return { environment, presses };
  };
  const prepare = (nativeModeId, environment) => runContentOperation({
    ...request('prepare', { attemptId: 'attempt-follow-up' }),
    binding: { ...binding, providerOrigin: anthropic.providerOrigin, accountId: 'Owner Name',
      conversationLocator: locator, surfaceKey: { ...binding.surfaceKey, providerId: 'anthropic', nativeModeId } },
  }, resolveSurfaceProfile(anthropic, { browserProfileId: 'work-profile', nativeModeId }), environment);

  const off = conversation(false);
  const prepared = await prepare('research', off.environment);
  assert.equal(prepared.status, 'ok', prepared.detail);
  assert.deepEqual(off.presses, ['+', 'Research'], 'the follow-up turns Research on again');

  const on = conversation(true);
  const kept = await prepare('research', on.environment);
  assert.equal(kept.status, 'ok', kept.detail);
  assert.deepEqual(on.presses, [], 'Research already on is not pressed off');

  const cowork = conversation(false);
  const chatted = await prepare('cowork', cowork.environment);
  assert.equal(chatted.status, 'ok', chatted.detail);
  assert.deepEqual(cowork.presses, [], 'a Cowork conversation\'s turn picks nothing');
});

// claude.ai's Research lasts one page session (seen 2026-11-29), so a reloaded Research conversation shows Cowork's
// composer: an attach after a restart, or the owner's reopen, finds the chat as it is and leaves picking to the turn.
test('an attach or reopen of a bound Claude Research conversation whose page shows Research off is ok and presses ' +
  'nothing', async () => {
  const anthropic = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'anthropic').contract;
  const locator = 'https://claude.ai/chat/ed19b555-e1b8-4a69-b4f7-0e475ad79714';
  for (const input of [request('create_or_attach', { mode: 'attach' }), request('reopen')]) {
    const environment = Object.assign(pageEnvironment('<html><body><button data-testid="user-menu-button">' +
      '<span aria-label="Owner Name"></span></button><div contenteditable="true"></div>' +
      '<button aria-label="Add files, connectors, and more" aria-haspopup="menu" aria-expanded="false"></button>' +
      '</body></html>', locator), { nowMs: () => 1_000 });
    const presses = [];
    environment.documentElement.ownerDocument.querySelector('[aria-haspopup="menu"]')
      .addEventListener('pointerdown', () => presses.push('+'));
    const result = await runContentOperation({
      ...input,
      binding: { ...binding, providerOrigin: anthropic.providerOrigin, accountId: 'Owner Name',
        conversationLocator: locator, surfaceKey: { ...binding.surfaceKey, providerId: 'anthropic',
          nativeModeId: 'research' } },
    }, resolveSurfaceProfile(anthropic, { browserProfileId: 'work-profile', nativeModeId: 'research' }), environment);
    assert.equal(result.status, 'ok', `${input.operation}: ${result.detail}`);
    assert.deepEqual(presses, [], `${input.operation} picks nothing`);
  }
});

// chatgpt.com's Work shows beside the composer's "+" menu, and Deep research is an entry of that menu, drawn after a
// primary press; picked, it is a mention in the composer (seen 2026-10-27).
test('the shipped ChatGPT contract picks Deep research from its "+" menu, and Work without opening it', async () => {
  const openai = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'openai').contract;
  const shipped = resolveSurfaceProfile(openai, { browserProfileId: 'work-profile', nativeModeId: 'chat' });
  const run = async (wanted) => {
    const environment = pageEnvironment('<html><body><div role="group" aria-label="Composer mode">' +
      '<button aria-pressed="true">Chat</button><button aria-pressed="false">Work</button></div>' +
      '<form><button type="button" aria-label="Add files and more"></button>' +
      '<div class="ProseMirror" contenteditable="true" role="textbox"><p></p></div></form>' +
      '<div data-menus></div></body></html>', openai.newChatUrl);
    const document = environment.documentElement.ownerDocument;
    const [chat, work] = document.querySelectorAll('[role="group"] button');
    work.addEventListener('click', () => {
      chat.setAttribute('aria-pressed', 'false');
      work.setAttribute('aria-pressed', 'true');
    });
    let plus = 0;
    document.querySelector('form button').addEventListener('pointerdown', () => { plus += 1; });
    environment.createPointerEvent = (type) => new document.defaultView.Event(type, { bubbles: true });
    environment.wait = async () => {
      if (plus === 0 || document.querySelector('[data-plugin-impression-id]')) return;
      document.querySelector('[data-menus]').innerHTML = '<button type="button" ' +
        'data-plugin-impression-id="connector_openai_deep_research">Deep research</button>';
      document.querySelector('[data-plugin-impression-id]').addEventListener('click', () => {
        document.querySelector('[data-menus]').innerHTML = '';
        document.querySelector('form p').innerHTML = '<span contenteditable="false" ' +
          'app-mention-path="app://connector_openai_deep_research">Deep research</span> ';
      });
    };
    const stopped = await selectSettings(shipped, environment, wanted, true);
    return { stopped, plus, mode: readCanonicalSettingIfPresent(shipped.selection.nativeMode, environment) };
  };
  const defaults = { model: 'provider_default', effort: 'provider_default' };
  assert.deepEqual(await run({ ...defaults, nativeMode: 'deep_research' }),
    { stopped: undefined, plus: 1, mode: 'deep_research' });
  assert.deepEqual(await run({ ...defaults, nativeMode: 'work' }), { stopped: undefined, plus: 0, mode: 'work' });
});

/** A mode chosen from the menu its tools button opens; the option is a checkbox, so a press while chosen clears it. */
function checkboxModeMenu() {
  const { elementMap, environment } = fixture();
  const tools = new FakeElement();
  const deepResearch = new FakeElement();
  const active = new FakeElement();
  const choose = (on) => elementMap.set('[data-deep-research-active]', on ? [active] : []);
  elementMap.set('[data-tools]', [tools]);
  elementMap.set('[data-deep-research]', []);
  choose(false);
  tools.dispatchEvent = (event) => {
    tools.events.push(event.type);
    if (event.type === 'pointerdown') elementMap.set('[data-deep-research]', [deepResearch]);
    return true;
  };
  deepResearch.click = () => {
    deepResearch.clicked += 1;
    choose(elementMap.get('[data-deep-research-active]').length === 0);
  };
  environment.createPointerEvent = (type) => ({ type, button: 0 });
  environment.wait = async () => {};
  const menuProfile = {
    ...profile,
    selection: {
      nativeMode: {
        source: 'presence', selector: '[data-deep-research-active]', presentValue: 'deep_research', absentValue: 'chat',
        prepare: ['[data-tools]'], options: { deep_research: '[data-deep-research]' },
      },
    },
  };
  const create = {
    requestId: 'request-checkbox-mode', operation: 'create_or_attach',
    binding: { ...pendingBinding, surfaceKey: { ...binding.surfaceKey, nativeModeId: 'deep_research' } },
    payload: createPayload,
  };
  environment.href = NEW_CHAT;
  return { environment, tools, deepResearch, choose, menuProfile, create };
}

test('a menu option the page shows chosen by the time its menu opens is not pressed, so it stays chosen', async () => {
  const { environment, tools, deepResearch, choose, menuProfile, create } = checkboxModeMenu();
  // The page applies the mode the account last used a moment after it loads: here, while the menu opens.
  const open = tools.dispatchEvent;
  tools.dispatchEvent = (event) => {
    const taken = open(event);
    if (event.type === 'pointerdown') choose(true);
    return taken;
  };

  const result = await runContentOperation(create, menuProfile, environment);
  assert.equal(result.status, 'ok', result.detail);
  assert.equal(result.value.observedNativeModeId, 'deep_research');
  assert.equal(tools.events.filter((type) => type === 'pointerdown').length, 1);
  assert.equal(deepResearch.clicked, 0, 'a chosen checkbox is never pressed again');
});

/**
 * A chatgpt.com page as its contract reads it: the account, the composer and Send, and, as on a new chat only, the
 * Chat and Work buttons of the composer's mode group with `pressed` pressed (none, as on a conversation page).
 */
function chatgptPage(href, pressed) {
  const group = pressed === undefined ? '' : '<div role="group" aria-label="Composer mode">' +
    ['Chat', 'Work'].map((name) => `<button aria-pressed="${name === pressed}">${name}</button>`).join('') + '</div>';
  const environment = pageEnvironment('<html><body><button data-testid="workspace-switcher-trigger">' +
    `<span>Owner Name</span></button><main></main><form>${group}` +
    '<div class="ProseMirror" contenteditable="true" role="textbox"></div></form></body></html>', href);
  return Object.assign(environment, { wait: async () => {}, nowMs: () => 1_000 });
}

const chatgpt = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'openai').contract;
const WORK_CONVERSATION = 'https://chatgpt.com/c/0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9';
const workBinding = (conversationLocator) => ({
  ...binding, accountId: 'Owner Name', surfaceKey: { ...binding.surfaceKey, nativeModeId: 'work' },
  ...(conversationLocator ? { conversationLocator } : { conversationLocator: undefined }),
});
const work = resolveSurfaceProfile(chatgpt, { browserProfileId: 'work-profile', nativeModeId: 'work' });

test('a Work conversation is reopened and prepared although its page shows no mode', async () => {
  const environment = chatgptPage(WORK_CONVERSATION);
  const bound = workBinding(WORK_CONVERSATION);
  const reopened = await runContentOperation({ ...request('reopen'), binding: bound }, work, environment);
  assert.equal(reopened.status, 'ok', reopened.detail);
  assert.equal(reopened.value.observedNativeModeId, null, 'the page does not show its mode');
  const prepared = await runContentOperation({ ...request('prepare', { attemptId: 'attempt-work' }), binding: bound },
    work, environment);
  assert.equal(prepared.status, 'ok', prepared.detail);
});

/**
 * A planner's ChatGPT Chat conversation as an attach finds it (seen 2026-11-07): its composer, empty, and its "+"
 * button, with the menu that button opens drawn only after a primary press, as it lists then (its icons' drawings,
 * styles and classes left out). A conversation page shows no Composer mode group, so it shows no mode. The account is
 * shown as a reveal leaves it.
 */
const PLANNER_CONVERSATION = readFileSync(new URL('./fixtures/chatgpt-conversation-plus-menu.html', import.meta.url),
  'utf8');
const PLANNER_LOCATOR = 'https://chatgpt.com/c/4b5c6d7e-8f90-4a1b-8c2d-3e4f5a6b7c8d';

test('an attach of a planner\'s ChatGPT conversation (seen 2026-11-07) opens it as its bound chat, in Chat or Deep ' +
  'research: it chooses nothing there, so its "+" menu is never pressed and its composer is left as it was, and the ' +
  'mode its page does not show refuses nothing', async () => {
  // The bound chat's mode is Chat, as a planner's is, or Deep research, whose entry that "+" menu lists: picked, it
  // puts a Deep research mention at the head of the composer, the next message's.
  for (const nativeModeId of ['chat', 'deep_research']) {
    const environment = Object.assign(pageEnvironment('<html><body><button data-testid="workspace-switcher-trigger">' +
      `<span>Owner Name</span></button><main></main>${PLANNER_CONVERSATION}</body></html>`, PLANNER_LOCATOR),
    { wait: async () => {}, nowMs: () => 1_000 });
    const document = environment.documentElement.ownerDocument;
    const plus = document.querySelector('form button[aria-label="Add files and more"]');
    const presses = [];
    plus.addEventListener('pointerdown', () => {
      presses.push('+');
      plus.setAttribute('aria-expanded', 'true');
      document.body.insertAdjacentHTML('beforeend', document.querySelector('template[data-plus-menu]').innerHTML);
      document.querySelector('[data-plugin-impression-id="connector_openai_deep_research"]').addEventListener('click',
        () => {
          presses.push('Deep research');
          document.querySelector('form div.ProseMirror p').innerHTML = '<span contenteditable="false" ' +
            'app-mention-path="app://connector_openai_deep_research">Deep research</span> ';
        });
    });
    environment.createPointerEvent = (type) => new document.defaultView.Event(type, { bubbles: true });
    const profile = resolveSurfaceProfile(chatgpt, { browserProfileId: 'work-profile', nativeModeId });
    const attach = {
      ...request('create_or_attach', { mode: 'attach' }),
      binding: { ...workBinding(PLANNER_LOCATOR), surfaceKey: { ...binding.surfaceKey, nativeModeId } },
    };

    const opened = await runContentOperation(attach, profile, environment);

    assert.equal(opened.status, 'ok', `${nativeModeId}: ${opened.detail}`);
    assert.deepEqual(presses, [], `${nativeModeId}: nothing is pressed in its bound chat, so its "+" menu never opens`);
    assert.equal(document.querySelector('form div.ProseMirror [app-mention-path]'), null,
      `${nativeModeId}: its composer is left as it was`);
    assert.equal(opened.value.conversationId, '4b5c6d7e-8f90-4a1b-8c2d-3e4f5a6b7c8d');
    assert.equal(opened.value.observedNativeModeId, null, `${nativeModeId}: a conversation page shows no mode`);
  }
});

// Seen 2026-11-17: a follow-up turn into a bound Deep research conversation went out as a plain chat message, and its
// reading found more than one reply. Deep research is a mention picked into the composer for one message: after a
// Deep research turn the composer shows no mention (kept 2026-11-09 accessibility tree, after the report was collected).
test('a turn into a bound ChatGPT Deep research conversation picks Deep research into its composer again, and one that '
  + 'cannot is refused before anything is sent; a Chat conversation\'s turn picks nothing', async () => {
  const conversation = (offersDeepResearch) => {
    const environment = Object.assign(pageEnvironment('<html><body><button data-testid="workspace-switcher-trigger">' +
      `<span>Owner Name</span></button><main></main>${PLANNER_CONVERSATION}</body></html>`, PLANNER_LOCATOR),
    { wait: async () => {}, nowMs: () => 1_000 });
    const document = environment.documentElement.ownerDocument;
    const plus = document.querySelector('form button[aria-label="Add files and more"]');
    const presses = [];
    plus.addEventListener('pointerdown', () => {
      presses.push('+');
      plus.setAttribute('aria-expanded', 'true');
      if (!offersDeepResearch) return;
      document.body.insertAdjacentHTML('beforeend', document.querySelector('template[data-plus-menu]').innerHTML);
      document.querySelector('[data-plugin-impression-id="connector_openai_deep_research"]').addEventListener('click',
        () => {
          presses.push('Deep research');
          document.querySelector('form div.ProseMirror p').innerHTML = '<span contenteditable="false" ' +
            'app-mention-path="app://connector_openai_deep_research">Deep research</span> ';
        });
    });
    environment.createPointerEvent = (type) => new document.defaultView.Event(type, { bubbles: true });
    return { environment, document, presses };
  };
  const prepare = (nativeModeId, environment) => runContentOperation({
    ...request('prepare', { attemptId: 'attempt-follow-up' }),
    binding: { ...workBinding(PLANNER_LOCATOR), surfaceKey: { ...binding.surfaceKey, nativeModeId } },
  }, resolveSurfaceProfile(chatgpt, { browserProfileId: 'work-profile', nativeModeId }), environment);

  const research = conversation(true);
  const prepared = await prepare('deep_research', research.environment);
  assert.equal(prepared.status, 'ok', prepared.detail);
  assert.deepEqual(research.presses, ['+', 'Deep research'], 'the follow-up picks Deep research again');
  assert.ok(research.document.querySelector('form div.ProseMirror [app-mention-path]'), 'its composer holds the mention');

  const unoffered = conversation(false);
  const refused = await prepare('deep_research', unoffered.environment);
  assert.equal(refused.status, 'unknown');
  assert.match(refused.detail, /native mode selection could not be verified/);

  const chat = conversation(true);
  const chatted = await prepare('chat', chat.environment);
  assert.equal(chatted.status, 'ok', chatted.detail);
  assert.deepEqual(chat.presses, [], 'a Chat conversation\'s turn picks nothing');
});

test('a Deep research step that fails with ChatGPT\'s "+" menu open names the entries that menu lists, which ' +
  'carry no menu role, as what can be pressed outside its button\'s layer', async () => {
  // The page draws its app in one root and the "+" menu in a layer of its own beside it, as chatgpt.com does; here the
  // menu lists no Deep research. A button whose menu draws nothing reports open as well, so
  // the detail says where these entries were found rather than that they carry a menu role.
  const plusMenuPage = (detached, menu) => {
    const environment = Object.assign(pageEnvironment('<html><body><div><button data-testid="workspace-switcher-' +
      `trigger"><span>Owner Name</span></button><main></main>${PLANNER_CONVERSATION}</div></body></html>`, PLANNER_LOCATOR),
    { wait: async () => {}, nowMs: () => 1_000 });
    const document = environment.documentElement.ownerDocument;
    const plus = document.querySelector('form button[aria-label="Add files and more"]');
    plus.addEventListener('pointerdown', () => {
      plus.setAttribute('aria-expanded', 'true');
      document.body.insertAdjacentHTML('beforeend', `<div>${menu ?? document.querySelector('template[data-plus-menu]')
        .innerHTML.replace(/<button[^>]*connector_openai_deep_research[\s\S]*?<\/button>/, '')}</div>`);
      // The page may draw its button again once pressed, leaving the one pressed in no layer of the page.
      if (detached) plus.replaceWith(plus.cloneNode(true));
    });
    environment.createPointerEvent = (type) => new document.defaultView.Event(type, { bubbles: true });
    return environment;
  };
  const profile = resolveSurfaceProfile(chatgpt, { browserProfileId: 'work-profile', nativeModeId: 'deep_research' });
  const failure = 'nativeMode option must resolve to one element (page shows 0) (menu expanded: true, 1 press over ' +
    '0 s, page visible, page age 1 s, menu items: ';

  // linkedom ends a text node at an entity, so "Add photos & files" reads as its first part here.
  assert.equal(await selectSettings(profile, plusMenuPage(false), { nativeMode: 'deep_research' }, true), `${failure}` +
    'none; pressable outside its button\'s layer: "Add photos", "Add from library", "Create image", "Add browser ' +
    'tabs", "Web search")');
  // The replacement is already open. Its current layer supplies the diagnostic without toggling it closed.
  assert.equal(await selectSettings(profile, plusMenuPage(true), { nativeMode: 'deep_research' }, true),
    await selectSettings(profile, plusMenuPage(false), { nativeMode: 'deep_research' }, true),
    'the current control names the live menu entries, even when the original pressed node was retired');

  // The new chat's "+" menu as chatgpt.com draws it 1.5 s after a press (seen 2026-10-28): no plugin entry, Deep
  // research among them, and two of the entries the drawn menu offers shown disabled, rows of their own with no icon
  // and no second line. What the menu shows disabled is named too, marked as such.
  const drawing = '<div data-mention-section-items="true">' + [['Add photos &amp; files', 'Upload from computer'],
    ['Add from library', 'Browse and search your files'], ['Create image'], ['Web search'],
    ['Work in a project', 'Start a chat in a project']].map(([name, line]) => (line
    ? `<button type="button" data-list-navigation-item="true"><span>${name}</span><span>${line}</span></button>`
    : `<div aria-disabled="true"><span>${name}</span></div>`)).join('') +
    '</div><div><button type="button">Type to search plugins</button></div>';
  assert.equal(await selectSettings(profile, plusMenuPage(false, drawing), { nativeMode: 'deep_research' }, true),
    `${failure}none; pressable outside its button's layer: "Add photos", "Add from library", "Create image" ` +
    '(disabled), "Web search" (disabled), "Work in a project", "Type to search plugins")');
});

test('a conversation page showing another mode still fails, and a new chat must show its mode', async () => {
  const bound = workBinding(WORK_CONVERSATION);
  const chat = await runContentOperation({ ...request('reopen'), binding: bound }, work,
    chatgptPage(WORK_CONVERSATION, 'Chat'));
  assert.equal(chat.status, 'unknown');
  assert.match(chat.detail, /native mode changed after exact-session binding$/);

  const create = {
    ...request('create_or_attach', { mode: 'create' }),
    binding: workBinding(),
  };
  const unshown = await runContentOperation(create, work, chatgptPage(chatgpt.newChatUrl));
  assert.equal(unshown.status, 'unknown');
  assert.match(unshown.detail, /native mode selection could not be verified/);
  const shown = await runContentOperation(create, work, chatgptPage(chatgpt.newChatUrl, 'Work'));
  assert.equal(shown.status, 'ok', shown.detail);
  assert.equal(shown.value.observedNativeModeId, 'work');
});

/**
 * A new chat that opens in the mode the account chose last, as chatgpt.com (Chat or Work) and chat.deepseek.com
 * (Search on or off) do: `html` with its mode buttons wired so that a press on one switches the page's mode where
 * `switches`, and changes nothing where it does not. The page counts Send presses and keeps its composer's text.
 */
function stickyNewChat(href, html, { switches }) {
  const environment = Object.assign(pageEnvironment(`<html><body>${html}</body></html>`, href),
    { wait: async () => {}, nowMs: () => 1_000 });
  const document = environment.documentElement.ownerDocument;
  const page = { presses: [], sends: 0, composer: () => document.querySelector('[data-composer]').textContent };
  for (const button of document.querySelectorAll('[data-mode-button]')) {
    button.addEventListener('click', () => {
      page.presses.push(button.textContent);
      if (!switches) return;
      // A press in a group leaves that button the one pressed; a toggle on its own flips.
      const group = [...document.querySelectorAll(`[data-mode-button="${button.dataset.modeButton}"]`)];
      for (const other of group) {
        other.setAttribute('aria-pressed',
          String(group.length > 1 ? other === button : other.getAttribute('aria-pressed') !== 'true'));
      }
    });
  }
  document.querySelector('[data-send]').addEventListener('click', () => { page.sends += 1; });
  return { environment, page };
}

test('a create asking for a mode its new chat does not show selects it, or else is refused by name, unsent',
  async () => {
    // chatgpt.com shows Chat and Work in a group in its header; this new chat opens in Work, chosen last.
    const chatgptNewChat = (switches) => stickyNewChat(chatgpt.newChatUrl,
      '<button data-testid="workspace-switcher-trigger"><span>Owner Name</span></button>' +
      '<header><div role="group" aria-label="Composer mode">' +
      '<button data-mode-button="group" aria-pressed="false">Chat</button>' +
      '<button data-mode-button="group" aria-pressed="true"><span>Work</span></button></div></header>' +
      '<form><div data-composer class="ProseMirror" contenteditable="true" role="textbox"></div>' +
      '<button data-send type="submit" aria-label="Send">Send</button></form>', { switches });
    const chat = resolveSurfaceProfile(chatgpt, { browserProfileId: 'work-profile', nativeModeId: 'chat' });
    const inChat = {
      ...request('create_or_attach', { mode: 'create' }),
      binding: { ...workBinding(), surfaceKey: { ...binding.surfaceKey, nativeModeId: 'chat' } },
    };
    // DeepSeek's Search is an unlabelled toggle known by its text; this new chat opens with Search on, chosen last.
    const deepseek = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'deepseek').contract;
    const avatar = 'abCd1e2FghIjKl_MnOpQRs-t';
    const deepseekNewChat = (switches) => stickyNewChat(deepseek.newChatUrl,
      `<img src="https://static.deepseek.com/user-avatar/${avatar}"><textarea></textarea>` +
      '<div data-composer></div>' +
      '<div data-mode-button="deepthink" tabindex="0" aria-pressed="false"><span>DeepThink</span></div>' +
      '<div data-mode-button="search" tabindex="0" aria-pressed="true"><span>Search</span></div>' +
      '<div data-send role="button" class="ds-button ds-button--primary ds-button--filled ds-button--circle"></div>',
    { switches });
    const plain = resolveSurfaceProfile(deepseek, { browserProfileId: 'work-profile', nativeModeId: 'chat' });
    const plainChat = {
      ...inChat,
      binding: {
        ...inChat.binding, providerOrigin: deepseek.providerOrigin, accountId: avatar,
        surfaceKey: { ...inChat.binding.surfaceKey, providerId: 'deepseek' },
      },
    };

    for (const [label, newChat, profileInChat, create, pressed] of [
      ['chatgpt', chatgptNewChat, chat, inChat, 'Chat'], ['deepseek', deepseekNewChat, plain, plainChat, 'Search'],
    ]) {
      const selected = newChat(true);
      const result = await runContentOperation(create, profileInChat, selected.environment);
      assert.equal(result.status, 'ok', `${label}: ${result.detail}`);
      assert.equal(result.value.observedNativeModeId, 'chat', label);
      assert.deepEqual(selected.page.presses, [pressed], `${label}: the mode is pressed once`);

      const kept = newChat(false);
      const refused = await runContentOperation(create, profileInChat, kept.environment);
      assert.equal(refused.status, 'unknown', label);
      assert.match(refused.detail, /: native mode selection could not be verified$/, label);
      assert.deepEqual(kept.page.presses, [pressed], `${label}: a mode that does not change is not pressed again`);
      assert.deepEqual([kept.page.sends, kept.page.composer()], [0, ''], `${label}: nothing is written or sent`);
    }
  });

// A pending chat has no conversation to keep its mode: its new chat's composer holds it until the first turn mints
// one, and chatgpt.com moves an open new chat to the mode the account chose last, which another tab's new chat can
// change while the session waits for its first turn (seen 2026-11-27: a planner chat created in Chat seconds after a
// Work session's create, whose first turn four minutes later found Chat).
test('a first turn picks its mode again on the pending new chat its session opened, and is refused by name, unsent, ' +
  'where the page does not take it', async () => {
  const newChat = (switches) => stickyNewChat(chatgpt.newChatUrl,
    '<button data-testid="workspace-switcher-trigger"><span>Owner Name</span></button>' +
    '<header><div role="group" aria-label="Composer mode">' +
    '<button data-mode-button="group" aria-pressed="true">Chat</button>' +
    '<button data-mode-button="group" aria-pressed="false"><span>Work</span></button></div></header>' +
    '<form><div data-composer class="ProseMirror" contenteditable="true" role="textbox"></div>' +
    '<button data-send type="submit" aria-label="Send">Send</button></form>', { switches });
  const prepare = { ...request('prepare', { attemptId: 'attempt-1' }), binding: workBinding() };

  const moved = newChat(true);
  const prepared = await runContentOperation(prepare, work, moved.environment);
  assert.equal(prepared.status, 'ok', prepared.detail);
  assert.deepEqual(moved.page.presses, ['Work'], 'Work is pressed once');

  const kept = newChat(false);
  const refused = await runContentOperation(prepare, work, kept.environment);
  assert.equal(refused.status, 'unknown');
  assert.match(refused.detail, /: native mode selection could not be verified$/);
  assert.deepEqual([kept.page.sends, kept.page.composer()], [0, ''], 'nothing is written or sent');
});

test('a create empties its new chat\'s editor, a mention included, before it picks a setting into it; an empty ' +
  'editor, a field, an attach and a page that is not the exact one are left as they are', async () => {
  const chat = resolveSurfaceProfile(chatgpt, { browserProfileId: 'work-profile', nativeModeId: 'chat' });
  const inChat = (conversationLocator) => ({
    ...request('create_or_attach', { mode: conversationLocator ? 'attach' : 'create' }),
    binding: { ...workBinding(conversationLocator), surfaceKey: { ...binding.surfaceKey, nativeModeId: 'chat' } },
  });
  const open = async (held, input = inChat(), href = chatgpt.newChatUrl) => {
    const environment = chatgptPage(href, 'Chat');
    const composer = environment.documentElement.ownerDocument.querySelector('[role="textbox"]');
    composer.innerHTML = held;
    const deleted = [];
    // The page's own deletion of an editor's whole contents (see content-script.js), which linkedom cannot run.
    environment.deleteContents = async (element) => {
      deleted.push(element === composer ? 'composer' : 'elsewhere');
      element.innerHTML = '<p></p>';
      return true;
    };
    const { status } = await runContentOperation(input, chat, environment);
    return { status, deleted, held: composer.innerHTML };
  };
  const mention = '<span contenteditable="false" app-mention-path="app://connector_openai_deep_research">' +
    'Deep research</span>';

  // A planner's new chat as chatgpt.com shows it (seen 2026-11-06): the account's last new-chat draft, a Deep
  // research mention picked at its end and a brief after it. Chat shows chosen only once the mention is gone.
  assert.deepEqual(await open(`<p>A restored draft.</p><p>Its last paragraph.${mention} A brief.</p>`),
    { status: 'ok', deleted: ['composer'], held: '<p></p>' }, 'the draft goes with its mention, and Chat shows chosen');
  assert.deepEqual(await open('<p>A restored draft.</p><p>Its second paragraph.</p>'),
    { status: 'ok', deleted: ['composer'], held: '<p></p>' });
  assert.deepEqual(await open(`<p>${mention}</p>`), { status: 'ok', deleted: ['composer'], held: '<p></p>' },
    'a mention alone, as a Deep research turn taken back leaves its composer, goes too');
  assert.deepEqual(await open('<p><br></p>'), { status: 'ok', deleted: [], held: '<p><br></p>' },
    'an empty composer is left as it is, nothing pressed in it');
  const another = { ...inChat(), binding: { ...inChat().binding, accountId: 'Another Name' } };
  assert.deepEqual(await open('<p>A restored draft.</p>', another),
    { status: 'unknown', deleted: [], held: '<p>A restored draft.</p>' },
    'nothing is pressed on the page of another account');
  assert.deepEqual((await open('<p>An unsent turn.</p>', inChat(WORK_CONVERSATION), WORK_CONVERSATION)).deleted, [],
    'an attach leaves the composer of its chat as it is');

  // A field holds no mention, and a turn written into it replaces its whole value, so a create leaves it as it is.
  const { elements, environment, locationProfile } = pendingFixture();
  elements.composer.value = 'A restored draft.';
  const created = await runContentOperation(pendingRequest('create_or_attach', createPayload), locationProfile,
    environment);
  assert.equal(created.status, 'ok', created.detail);
  assert.deepEqual([elements.composer.value, elements.composer.events], ['A restored draft.', []]);
});

// A file a new chat keeps from its last draft would go with the session's first turn (seen 2026-12-05 in kimi.ai), so a
// create whose page keeps one fails, nothing picked or sent, and says how many it keeps.
test('a create whose new chat keeps a restored file fails before it picks a setting, naming how many files it keeps',
  async () => {
    const chat = resolveSurfaceProfile(chatgpt, { browserProfileId: 'work-profile', nativeModeId: 'chat' });
    const removable = { ...chat, controls: { ...chat.controls, attachmentRemove: '[data-remove-file]' } };
    const input = {
      ...request('create_or_attach', { mode: 'create' }),
      binding: { ...workBinding(), surfaceKey: { ...binding.surfaceKey, nativeModeId: 'chat' } },
    };
    for (const [removes, status] of [[true, 'ok'], [false, 'unknown']]) {
      const environment = chatgptPage(chatgpt.newChatUrl, 'Chat');
      const form = environment.documentElement.ownerDocument.querySelector('form');
      form.insertAdjacentHTML('afterbegin', '<div data-file>notes.md<button data-remove-file>Remove</button></div>');
      const [remove] = environment.queryAll('[data-remove-file]');
      remove.addEventListener('click', () => { if (removes) remove.parentElement.remove(); });
      const created = await runContentOperation(input, removable, environment);
      assert.equal(created.status, status, created.detail);
      assert.equal(environment.queryAll('[data-file]').length, removes ? 0 : 1);
      if (!removes) assert.match(created.detail, /the new chat keeps 1 file from its last draft/);
    }
  });

test('multi-control mode observation rejects simultaneous active controls', () => {
  const { elementMap, environment } = fixture();
  const search = new FakeElement();
  const agent = new FakeElement();
  elementMap.set('[data-search-active]', [search]);
  elementMap.set('[data-agent-active]', [agent]);
  const selectedProfile = {
    ...profile,
    selection: {
      nativeMode: {
        source: 'presence_map', selector: '[data-active-mode]', absentValue: 'chat',
        markers: { search: '[data-search-active]', agent: '[data-agent-active]' },
        options: { search: '[data-search-option]', agent: '[data-agent-option]' },
      },
    },
  };
  const result = executeContentOperation({
    requestId: 'request-ambiguous-mode', operation: 'create_or_attach', binding,
    payload: { mode: 'attach' },
  }, selectedProfile, environment);
  assert.equal(result.status, 'unknown');
  assert.equal(search.clicked + agent.clicked, 0);
});

test('a turn\'s recorded anchor places its reply on the page after a reload, and only that reply is collected', () => {
  const { environment, elementMap, quiet } = fixture();
  const previous = new FakeElement({ attributes: { [UNIT_KEY]: 'response-old' }, text: 'An earlier answer.' });
  elementMap.set('[data-response]', [previous]);
  const { prepared, submitted } = prepareAndSubmit(environment, profile, 'attempt-restart', 'Start.');
  assert.equal(submitted.status, 'ok');
  assert.equal(prepared.value.nativeAttemptAnchor, 'turn-anchor:response-old');

  const current = new FakeElement({ attributes: { [UNIT_KEY]: 'response-current' }, text: 'The recovered exact answer.' });
  elementMap.set('[data-response]', [previous, current]);
  const restartedEnvironment = reloadedLater(environment, quiet);
  finishResponse(restartedEnvironment, profile);
  assert.deepEqual(executeContentOperation(
    request('collect', { attemptId: 'attempt-restart', responseId: 'response-current' }), profile, restartedEnvironment,
  ).value, {
    attemptId: 'attempt-restart', responseId: 'response-current', text: 'The recovered exact answer.',
  });
  const old = request('collect', { attemptId: 'attempt-restart', responseId: 'response-old' });
  const another = executeContentOperation(old, profile, restartedEnvironment);
  assert.equal(another.status, 'unknown', 'a collect never reads a reply other than the one its observation named');
  assert.match(another.detail, /response identity does not match/);
});

test('a long chat that unloads its older replies is read from the reply before this turn, by its unit\'s key', () => {
  const { environment, elementMap, quiet } = fixture();
  const reply = (id, text) => new FakeElement({ attributes: { [UNIT_KEY]: id }, text });
  const before = reply('response-3', 'The reply before this turn.');
  elementMap.set('[data-response]', [reply('response-1', 'One.'), reply('response-2', 'Two.'), before]);
  assert.equal(prepareAndSubmit(environment, profile, 'attempt-long', 'Next.').submitted.status, 'ok');

  // The page now renders fewer replies than before the turn, yet still shows the one this turn follows.
  elementMap.set('[data-response]', [before, reply('response-4', 'This turn\'s answer.')]);
  finishResponse(environment, profile);
  assert.deepEqual(executeContentOperation(
    request('collect', { attemptId: 'attempt-long', responseId: 'response-4' }), profile, environment,
  ).value, { attemptId: 'attempt-long', responseId: 'response-4', text: 'This turn\'s answer.' });

  // Two replies after it are still more than one turn's answer.
  elementMap.set('[data-response]', [before, reply('response-4', 'A.'), reply('response-5', 'B.')]);
  assert.match(executeContentOperation(
    request('observe', { attemptId: 'attempt-long' }), profile, environment,
  ).detail ?? '', /more than one reply follows the turn message/);

  // Without the reply before this turn, the turn cannot be placed: it is never read as sent, and says why.
  elementMap.set('[data-response]', [reply('response-4', 'A.')]);
  const unplaced = executeContentOperation(request('observe', { attemptId: 'attempt-long' }), profile, environment);
  assert.equal(unplaced.value.state, 'unknown');
  assert.match(unplaced.value.detail, /^the page does not show the unit this turn began after /);
});

test('a reloaded long chat places its turn after the reply before it, though it shows fewer replies now', () => {
  const { environment, elementMap, quiet } = fixture();
  const reply = (id, text) => new FakeElement({ attributes: { [UNIT_KEY]: id }, text });
  const before = reply('response-3', 'The reply before this turn.');
  elementMap.set('[data-response]', [reply('response-1', 'One.'), reply('response-2', 'Two.'), before]);
  assert.equal(prepareAndSubmit(environment, profile, 'attempt-long', 'Next.').submitted.status, 'ok');

  // The reloaded page renders only its latest replies: the one this turn follows, and this turn's.
  elementMap.set('[data-response]', [before, reply('response-4', 'This turn\'s answer.')]);
  const reloaded = reloadedLater(environment, quiet);
  finishResponse(reloaded, profile);
  assert.deepEqual(executeContentOperation(
    request('collect', { attemptId: 'attempt-long', responseId: 'response-4' }), profile, reloaded,
  ).value, { attemptId: 'attempt-long', responseId: 'response-4', text: 'This turn\'s answer.' });

  // Without the reply before this turn, the turn cannot be placed, so it reads unknown, never sent nor unsent.
  elementMap.set('[data-response]', [reply('response-4', 'A.')]);
  const unplaced = reloadedLater(environment, quiet);
  const read = executeContentOperation(request('observe', { attemptId: 'attempt-long' }), profile, unplaced);
  assert.equal(read.value.state, 'unknown');
  assert.match(read.value.detail, /^the page does not show the unit this turn began after /);
});

test('a reloaded page refuses an ambiguous response sequence instead of collecting the latest reply', () => {
  const { environment, elementMap, quiet } = fixture();
  elementMap.set('[data-response]', []);
  prepareAndSubmit(environment, profile, 'attempt-restart', 'Start.');
  elementMap.set('[data-response]', [
    new FakeElement({ text: 'Possible app answer.' }),
    new FakeElement({ text: 'Later unrelated answer.' }),
  ]);
  const restartedEnvironment = reloadedLater(environment, quiet);
  assert.equal(executeContentOperation(
    request('observe', { attemptId: 'attempt-restart' }), profile, restartedEnvironment,
  ).status, 'unknown');
});

test('identity mismatch fails closed before a mutating control is touched', () => {
  const { environment, elements } = fixture();
  environment.queryAll = (selector) => selector === '#account'
    ? [new FakeElement({ attributes: { 'aria-label': 'other-account' } })]
    : fixture().environment.queryAll(selector);

  const result = executeContentOperation(
    request('prepare', { attemptId: 'attempt-1' }),
    profile,
    environment,
  );

  assert.equal(result.status, 'unknown');
  assert.equal(elements.submit.clicked, 0);
});

test('provider-origin mismatch fails closed even when DOM identity markers are spoofed', () => {
  const { environment, elements } = fixture();
  environment.href = 'https://evil.example/c/conversation-1';

  const result = executeContentOperation(
    request('prepare', { attemptId: 'attempt-1' }),
    profile,
    environment,
  );

  assert.equal(result.status, 'unknown');
  assert.equal(elements.submit.clicked, 0);
});

test('a pending turn that was sent never adopts a page at another origin, though it shows the same account', () => {
  const { environment, locationProfile } = pendingFixture();
  const run = (operation, payload) => executeContentOperation(pendingRequest(operation, payload), locationProfile,
    environment);
  const prepared = run('prepare', { attemptId: 'attempt-1' });
  assert.equal(run('submit', {
    attemptId: 'attempt-1', text: 'Start', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }).status, 'ok');

  environment.href = 'https://claude.ai/c/minted-1';
  for (const operation of ['observe', 'collect']) {
    const elsewhere = run(operation, { attemptId: 'attempt-1' });
    assert.equal(elsewhere.status, 'unknown', operation);
    assert.equal(elsewhere.detail, 'browser operation could not be verified: provider origin does not match');
  }
});

test('a bound session never sends into another conversation of its account', () => {
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-response]', []);
  const prepared = executeContentOperation(request('prepare', { attemptId: 'attempt-1' }), profile, environment);
  environment.href = 'https://chatgpt.com/c/conversation-2';

  const submitted = executeContentOperation(request('submit', {
    attemptId: 'attempt-1', text: 'Not here.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }), profile, environment);
  assert.equal(submitted.detail, `${TURN_NOT_SENT}: observed conversation does not match`);
  assert.equal(elements.submit.clicked, 0);
});

test('nothing is written or pressed on a page that shows another account, which the operation names', async () => {
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-response]', []);
  environment.wait = async () => {};
  const prepared = executeContentOperation(request('prepare', { attemptId: 'attempt-1' }), profile, environment);
  elementMap.get('#account')[0].attributes.set('aria-label', 'someone-else');

  const submitted = await runContentOperation(request('submit', {
    attemptId: 'attempt-1', text: 'Never written.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }), profile, environment);
  assert.equal(submitted.status, 'unknown');
  assert.equal(submitted.detail, ANOTHER_ACCOUNT, 'the app makes it the account\'s latest observation');
  assert.equal(elements.composer.value, '', 'the composer is never written');

  const work = new FakeElement();
  elementMap.set('[data-mode-work]', [work]);
  const nativeMode = { ...profile.selection.nativeMode, options: { work: '[data-mode-work]' } };
  const selectable = { ...profile, selection: { ...profile.selection, nativeMode } };
  const created = await runContentOperation({
    ...request('create_or_attach', { mode: 'attach' }),
    binding: { ...binding, surfaceKey: { ...binding.surfaceKey, nativeModeId: 'work' } },
  }, selectable, environment);
  assert.equal(created.status, 'unknown');
  assert.equal(created.detail, ANOTHER_ACCOUNT);
  assert.equal(work.clicked, 0, 'no setting is chosen on a page that is not the exact one');
});

test('a page that shows no account answers that, and why, and nothing on it is written or pressed', async () => {
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-response]', []);
  environment.wait = async () => {};
  const prepared = executeContentOperation(request('prepare', { attemptId: 'attempt-1' }), profile, environment);
  elementMap.set('#account', []);
  const noAccount = `${NO_ACCOUNT}: account identity marker is missing or ambiguous`;

  const submitted = await runContentOperation(request('submit', {
    attemptId: 'attempt-1', text: 'Never written.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }), profile, environment);
  assert.deepEqual([submitted.status, submitted.detail], ['unknown', noAccount],
    'the app makes it the account\'s latest observation');
  assert.equal(elements.composer.value, '', 'the composer is never written');
  assert.equal(elements.submit.clicked, 0);
  const observed = executeContentOperation(request('observe', { attemptId: 'attempt-1' }), profile, environment);
  assert.deepEqual([observed.status, observed.detail], ['unknown', noAccount]);
});

test('a turn is sent once: a second submit of the same attempt presses nothing', () => {
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-response]', []);
  const prepared = executeContentOperation(request('prepare', { attemptId: 'attempt-once' }), profile, environment);
  const submit = request('submit', {
    attemptId: 'attempt-once', text: 'Send once.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  });
  assert.equal(executeContentOperation(submit, profile, environment).status, 'ok');

  const again = executeContentOperation(submit, profile, environment);
  assert.match(again.detail, /submit does not match its prepared native attempt anchor$/);
  assert.ok(!again.detail.startsWith(TURN_NOT_SENT), 'a page that shows the turn\'s message never reads it as unsent');
  assert.equal(elements.submit.clicked, 1);

  // Stopped by the page check instead, it still shows the turn's message: its delivery stays unknown, never unsent.
  environment.href = 'https://chatgpt.com/c/conversation-2';
  const elsewhere = executeContentOperation(submit, profile, environment);
  assert.equal(elsewhere.status, 'unknown');
  assert.ok(!elsewhere.detail.startsWith(TURN_NOT_SENT), elsewhere.detail);
  assert.equal(elsewhere.sent, 'unknown', 'a page that shows the turn\'s message never answers it unsent');
  assert.equal(elements.submit.clicked, 1);
});

test('a submit refused before Send reports not sent and presses nothing', async () => {
  const refusals = {
    'the page shows another mode': ({ elementMap }) =>
      elementMap.get('[data-mode]')[0].attributes.set('data-mode', 'work'),
    'another reply arrived': ({ elementMap }) =>
      elementMap.set('[data-response]', [new FakeElement({ text: 'Other.' })]),
    // Another chat's composer, holding the same text by chance, is never touched.
    'the tab shows another chat': ({ environment }) => {
      environment.href = 'https://chatgpt.com/c/conversation-2';
      holdText(environment, 'Never sent.');
    },
  };
  for (const [refusal, change] of Object.entries(refusals)) {
    const page = fixture();
    const { environment, elements, elementMap } = page;
    elementMap.set('[data-response]', []);
    environment.wait = async () => {};
    const prepared = executeNow(request('prepare', { attemptId: 'attempt-refused' }), profile, environment);
    assert.equal(prepared.status, 'ok', prepared.detail);
    change(page);
    const submitted = await runContentOperation(request('submit', {
      attemptId: 'attempt-refused', text: 'Never sent.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
    }), profile, environment);
    assert.equal(submitted.status, 'unknown', refusal);
    assert.ok(submitted.detail.startsWith(`${TURN_NOT_SENT}: `), `${refusal}: ${submitted.detail}`);
    assert.equal(elements.submit.clicked, 0, refusal);
    const left = refusal === 'the tab shows another chat' ? 'Never sent.' : '';
    assert.equal(elements.composer.value, left, `${refusal}: the composer is left as the session found it`);
  }
});

test('a page busy at prepare is reported busy by name, so the turn is prepared again later', () => {
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-busy]', [elements.busy]);
  const prepared = executeNow(request('prepare', { attemptId: 'attempt-busy' }), profile, environment);
  assert.deepEqual({ status: prepared.status, detail: prepared.detail }, { status: 'unknown', detail: SESSION_BUSY });
});

test('submit, observe, and collect are attempt-correlated', () => {
  const { environment, elements, elementMap, quiet } = fixture();
  elementMap.set('[data-response]', []);

  assert.equal(prepareAndSubmit(
    environment, profile, 'attempt-1', 'Do the bounded task.',
  ).submitted.status, 'ok');
  assert.equal(elements.composer.value, '', 'the page took the text');
  assert.equal(elements.submit.clicked, 1);

  elementMap.set('[data-response]', [elements.response]);
  assert.deepEqual(executeContentOperation(
    request('observe', { attemptId: 'attempt-1' }), profile, environment,
  ).value, { attemptId: 'attempt-1', state: 'running', responseId: 'response-1',
    detail: 'sent; a reply of 20 characters shown without its finished marker 0 s after the turn started; page unknown' },
  'a reply first seen is still running');
  quiet();
  finishResponse(environment, profile);
  assert.deepEqual(executeContentOperation(
    request('observe', { attemptId: 'attempt-1' }), profile, environment,
  ).value, { attemptId: 'attempt-1', state: 'completed', responseId: 'response-1' });
  assert.deepEqual(executeContentOperation(
    request('collect', { attemptId: 'attempt-1', responseId: 'response-1' }), profile, environment,
  ).value, { attemptId: 'attempt-1', responseId: 'response-1', text: 'The result is ready.' });

});

test('collect returns the exact reply and the native incomplete marker without pressing anything', () => {
  const { environment, elements, elementMap, quiet } = fixture();
  const marked = { ...profile, controls: { ...profile.controls,
    response: { ...profile.controls.response, incomplete: '[data-incomplete]' } } };
  elementMap.set('[data-response]', []);
  prepareAndSubmit(environment, marked, 'attempt-incomplete', 'Do the bounded task.');
  elements.response.setAttribute('data-incomplete', '');
  elementMap.set('[data-incomplete]', [elements.response]);
  elementMap.set('[data-response]', [elements.response]);
  executeContentOperation(request('observe', { attemptId: 'attempt-incomplete' }), marked, environment);
  quiet(); finishResponse(environment, marked);
  const observed = executeContentOperation(request('observe', { attemptId: 'attempt-incomplete' }), marked,
    environment);
  assert.deepEqual(observed.value, { attemptId: 'attempt-incomplete', state: 'completed', responseId: 'response-1' },
    'a completed reading carries no detail: the marker is a flag of its own');
  const result = executeContentOperation(request('collect', { attemptId: 'attempt-incomplete', responseId: 'response-1' }),
    marked, environment);
  assert.equal(result.value.text, 'The result is ready.');
  assert.equal(result.value.incomplete, true);
  assert.equal(result.value.reason, undefined, 'a reason says why no answer came; this reply came');
  assert.equal(elements.response.clicked, 0);
});

/** An element the page keeps in its DOM but does not render, as Chrome's checkVisibility reads it. */
function unrendered(options) {
  const element = new FakeElement(options);
  element.checkVisibility = () => false;
  return element;
}

// After a first turn, chatgpt.com keeps its new-chat page in the DOM, not rendered, with a Stop, a composer and a model
// button of its own, for about ten minutes. The page never renders a control twice: a copy it does not render is no
// control of the page, while the one it renders is still read.
test('a busy control the page does not render neither holds a terminal-marked reply running nor blocks the next send; a ' +
  'rendered one still does', () => {
  const { environment, elements, elementMap, quiet } = fixture();
  elementMap.set('[data-response]', []);
  assert.equal(prepareAndSubmit(environment, profile, 'attempt-hidden-stop', 'Do the bounded task.').submitted.status,
    'ok');
  elementMap.set('[data-response]', [elements.response]);
  elementMap.set('[data-busy]', [unrendered()]);
  const observe = request('observe', { attemptId: 'attempt-hidden-stop' });

  finishResponse(environment, profile);
  assert.equal(executeContentOperation(observe, profile, environment).value.state, 'completed');
  const collected = executeContentOperation(request('collect', { attemptId: 'attempt-hidden-stop' }), profile,
    environment);
  assert.equal(collected.status, 'ok', collected.detail);
  assert.equal(collected.value.text, 'The result is ready.');
  const next = executeContentOperation(request('prepare', { attemptId: 'attempt-after-hidden-stop' }), profile,
    environment);
  assert.equal(next.status, 'ok', next.detail);

  elementMap.set('[data-busy]', [unrendered(), elements.busy]);
  assert.equal(executeContentOperation(observe, profile, environment).value.state, 'running');
  const blocked = executeContentOperation(request('prepare', { attemptId: 'attempt-after-hidden-stop' }), profile,
    environment);
  assert.equal(blocked.status, 'unknown');
  assert.match(blocked.detail, /native session is busy/);
});

test('an unrendered second composer is not the composer: the submit writes into the rendered one and presses its one ' +
  'Send', async () => {
  const { environment, elements, elementMap } = fixture();
  environment.wait = async () => {};
  const hidden = unrendered({ value: '' });
  elementMap.set('[data-composer]', [hidden, elements.composer]);
  const prepared = await runContentOperation(request('prepare', { attemptId: 'attempt-hidden-composer' }), profile,
    environment);
  assert.equal(prepared.status, 'ok', prepared.detail);

  const submitted = await runContentOperation(request('submit', {
    attemptId: 'attempt-hidden-composer', text: 'Do the bounded task.',
    nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }), profile, environment);
  assert.equal(submitted.status, 'ok', submitted.detail);
  assert.equal(elements.submit.clicked, 1);
  assert.equal(elementMap.get('[data-user-turn]').at(-1).textContent, 'Do the bounded task.',
    'Send took the rendered composer\'s text');
  assert.equal(hidden.value, '', 'the unrendered composer is never written');
});

test('an unrendered second setting marker is not the setting: the rendered one is read, not an ambiguous one', () => {
  const { environment, elementMap } = fixture();
  elementMap.set('[data-model]', [unrendered({ attributes: { 'data-model': 'gpt-hidden' } }),
    new FakeElement({ attributes: { 'data-model': 'gpt-5-5' } })]);
  elementMap.set('[data-mode]', [new FakeElement({ attributes: { 'data-mode': 'chat' } }),
    unrendered({ attributes: { 'data-mode': 'work' } })]);
  const identified = executeContentOperation(request('identify'), profile, environment);
  assert.equal(identified.status, 'ok', identified.detail);
  assert.equal(identified.value.observedModelId, 'gpt-5-5');
  assert.equal(identified.value.observedNativeModeId, 'chat');
  const pinned = { ...binding, surfaceKey: { ...binding.surfaceKey, modelId: 'gpt-5-5' } };
  const prepared = executeContentOperation({ ...request('prepare', { attemptId: 'attempt-hidden-model' }),
    binding: pinned }, profile, environment);
  assert.equal(prepared.status, 'ok', prepared.detail);

  // A mode known by which of its markers shows reads the one the page renders.
  const nativeMode = { source: 'presence_map', markers: { chat: '[data-chat-on]', work: '[data-work-on]' } };
  const marked = { ...profile, selection: { ...profile.selection, nativeMode } };
  elementMap.set('[data-chat-on]', [new FakeElement()]);
  elementMap.set('[data-work-on]', [unrendered()]);
  const read = executeContentOperation(request('identify'), marked, environment);
  assert.equal(read.status, 'ok', read.detail);
  assert.equal(read.value.observedNativeModeId, 'chat');
});

test('an unrendered second conversation marker is not the conversation: the identity reads the rendered one', () => {
  const { environment, elementMap } = fixture();
  elementMap.set('[data-conversation]', [unrendered({ attributes: { 'data-conversation': 'conversation-hidden' } }),
    ...elementMap.get('[data-conversation]')]);
  const identified = executeContentOperation(request('identify'), profile, environment);
  assert.equal(identified.status, 'ok', identified.detail);
  assert.equal(identified.value.conversationId, CONVERSATION_ID);
});

// chat.z.ai ends a reply it could not finish with an error box inside the reply and no answer: the turn will not
// complete, so a reading names that at once rather than waiting for a reply that never comes.
test('a reply that shows its contract\'s failed-reply marker with no busy control reads as ended without an answer, ' +
  'on observe and collect; while busy it still runs', () => {
  const { environment, elements, elementMap } = fixture();
  const failing = { ...profile, controls: { ...profile.controls,
    response: { ...profile.controls.response, failed: '[data-failed]' } } };
  elementMap.set('[data-response]', []);
  assert.equal(prepareAndSubmit(environment, failing, 'attempt-failed', 'Do the bounded task.').submitted.status, 'ok');
  const reply = new FakeElement({ attributes: { [UNIT_KEY]: 'response-2' }, text: 'One line.' });
  const failure = new FakeElement({ attributes: { 'data-failed': 'true' }, text: 'Error' });
  failure.closest = (selector) => reply.closest(selector);
  reply.holds.push(failure);
  elementMap.set('[data-response]', [reply]);
  elementMap.set('[data-failed]', [failure]);
  elementMap.set('[data-busy]', [elements.busy]);
  const observe = request('observe', { attemptId: 'attempt-failed' });
  assert.equal(executeContentOperation(observe, failing, environment).value.state, 'running');

  elementMap.set('[data-busy]', []);
  for (const input of [observe, request('collect', { attemptId: 'attempt-failed' })]) {
    const ended = executeContentOperation(input, failing, environment);
    assert.equal(ended.status, 'unknown', input.operation);
    assert.match(ended.detail, new RegExp('^the provider ended the reply without an answer: the reply shows the ' +
      'provider\'s failure marker and says "One line\\.", \\d+ s after the turn started; page \\w+$'), input.operation);
  }
  elementMap.set('[data-failed]', []);
  assert.equal(executeContentOperation(observe, failing, environment).value.state, 'running',
    'a reply without the marker is read as before');
});

// chat.z.ai answered a turn with its stock refusal inside the error box (seen 2026-12-04): the failure names what the
// reply says, so whoever reads it tells a refusal from an error.
test('a reply ended by its failed-reply marker names what the reply says, cut to a short line', () => {
  const { environment, elementMap } = fixture();
  const failing = { ...profile, controls: { ...profile.controls,
    response: { ...profile.controls.response, failed: '[data-failed]' } } };
  elementMap.set('[data-response]', []);
  assert.equal(prepareAndSubmit(environment, failing, 'attempt-refused', 'Do the bounded task.').submitted.status, 'ok');
  const refusal = `Sorry, I cannot provide   the information\nyou need. ${'More. '.repeat(30)}`;
  const reply = new FakeElement({ attributes: { [UNIT_KEY]: 'response-2' }, text: refusal });
  const failure = new FakeElement({ attributes: { 'data-failed': 'true' }, text: refusal });
  failure.closest = (selector) => reply.closest(selector);
  reply.holds.push(failure);
  elementMap.set('[data-response]', [reply]);
  elementMap.set('[data-failed]', [failure]);
  elementMap.set('[data-busy]', []);
  const ended = executeContentOperation(request('observe', { attemptId: 'attempt-refused' }), failing, environment);
  assert.equal(ended.status, 'unknown');
  const said = 'Sorry, I cannot provide the information you need. More. More. More. More. More.';
  assert.ok(ended.detail.includes(`the reply shows the provider's failure marker and says ${JSON.stringify(said)},`),
    ended.detail);
});

test('a terminal-marked reply still runs while the page shows its busy control, and completes once it goes', () => {
  const { environment, elements, elementMap, quiet } = fixture();
  elementMap.set('[data-response]', []);
  assert.equal(prepareAndSubmit(environment, profile, 'attempt-busy-quiet', 'Start.').submitted.status, 'ok');
  elementMap.set('[data-response]', [elements.response]);
  elementMap.set('[data-busy]', [elements.busy]);
  const observe = request('observe', { attemptId: 'attempt-busy-quiet' });

  finishResponse(environment, profile);
  assert.equal(executeContentOperation(observe, profile, environment).value.state, 'running');
  assert.equal(executeContentOperation(request('collect', { attemptId: 'attempt-busy-quiet' }), profile, environment)
    .status, 'unknown');

  elementMap.set('[data-busy]', []);
  finishResponse(environment, profile);
  assert.equal(executeContentOperation(observe, profile, environment).value.state, 'completed');
});

// Seen 2026-11-29 and 2026-11-30: a grok.com turn, acknowledged, read running for over half an hour while eight others
// finished in seconds. Its readings named nothing, so whether the page kept its busy control or drew a reply without
// its finished marker is not in the record. Every running reading names what held it, and the turn-time limit's
// outcome carries it.
test('a running turn names what holds it: the busy control shown, or a reply without its finished marker', () => {
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-response]', []);
  assert.equal(prepareAndSubmit(environment, profile, 'attempt-held', 'Start.').submitted.status, 'ok');
  const observe = () => executeContentOperation(request('observe', { attemptId: 'attempt-held' }), profile,
    environment).value;
  elements.busy.setAttribute('aria-label', 'Stop model response');
  elementMap.set('[data-busy]', [elements.busy]);
  elementMap.set('[data-response]', [elements.response]);
  assert.deepEqual([observe().state, observe().detail], ['running',
    'sent; busy control "Stop model response" shown 0 s after the turn started; page unknown']);

  elementMap.set('[data-busy]', []);
  assert.deepEqual([observe().state, observe().detail], ['running',
    'sent; a reply of 20 characters shown without its finished marker 0 s after the turn started; page unknown']);

  finishResponse(environment, profile);
  assert.equal(observe().state, 'completed');
});

test('collect never mistakes the response visible before submit for this attempt output', () => {
  const { environment } = fixture();

  assert.equal(prepareAndSubmit(environment, profile, 'attempt-1', 'Start.').submitted.status, 'ok');
  assert.equal(executeContentOperation(
    request('observe', { attemptId: 'attempt-1' }), profile, environment,
  ).value.state, 'running', 'the reply visible before submit is not this turn\'s');
  assert.equal(executeContentOperation(
    request('collect', { attemptId: 'attempt-1', responseId: 'response-1' }), profile, environment,
  ).status, 'unknown');
});

test('a reading that carries no turn record fails closed: the page has no turn of its own to read', () => {
  const { environment } = fixture();
  prepareAndSubmit(environment, profile, 'attempt-1', 'Start.');

  const unrecorded = executeContentOperation(
    request('collect', { attemptId: 'attempt-unrecorded', responseId: 'response-1' }), profile, environment,
  );
  assert.equal(unrecorded.status, 'unknown');
  assert.match(unrecorded.detail, /native attempt anchor/);
});

test('an ambiguous declared control returns typed unknown', () => {
  const ambiguous = fixture();
  ambiguous.elementMap.set('[data-submit]', [new FakeElement(), new FakeElement()]);
  const prepared = executeContentOperation(
    request('prepare', { attemptId: 'attempt-2' }), profile, ambiguous.environment,
  );
  assert.equal(prepared.status, 'ok');
  assert.equal(executeContentOperation(request('submit', {
    attemptId: 'attempt-2', text: 'Start.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }), profile, ambiguous.environment).status, 'unknown');
});

test('prepare returns the durable turn anchor before submit mutates the provider', () => {
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-response]', []);

  const prepared = executeContentOperation(
    request('prepare', { attemptId: 'attempt-prepared' }), profile, environment,
  );

  assert.equal(prepared.status, 'ok');
  // No reply: the newest message is the one user message, known by its unit's key.
  const [newest] = elementMap.get('[data-user-turn]');
  const anchor = `turn-anchor:${newest.getAttribute('data-turn-key')}`;
  assert.deepEqual(prepared.value, { attemptId: 'attempt-prepared', nativeAttemptAnchor: anchor });
  assert.equal(elements.submit.clicked, 0);
  for (const elsewhere of ['turn-anchor:none', 'turn-anchor:unit-elsewhere']) {
    assert.equal(executeContentOperation(request('submit', {
      attemptId: 'attempt-prepared', text: 'Send once.', nativeAttemptAnchor: elsewhere,
    }), profile, environment).status, 'unknown', elsewhere);
  }
  assert.equal(elements.submit.clicked, 0);
  assert.equal(executeContentOperation(request('submit', {
    attemptId: 'attempt-prepared', text: 'Send once.', nativeAttemptAnchor: anchor,
  }), profile, environment).status, 'ok');
  assert.equal(elements.submit.clicked, 1);
});

// A turn begins after the unit holding the newest message, known by its provider's key. A page whose newest message
// is not keyed yet (Kimi keys a user message only once its reply begins) cannot place a turn after it.
test('prepare anchors at the key of the unit holding the newest message, and refuses by name where it carries none',
  () => {
    const { environment, elementMap } = fixture();
    const [reply] = elementMap.get('[data-response]');
    const prepared = executeContentOperation(request('prepare', { attemptId: 'attempt-keyed' }), profile, environment);
    assert.deepEqual(prepared.value,
      { attemptId: 'attempt-keyed', nativeAttemptAnchor: `turn-anchor:${reply.getAttribute('data-turn-key')}` });
    elementMap.set('[data-user-turn]', [...elementMap.get('[data-user-turn]'),
      new FakeElement({ text: 'Not keyed yet.', attributes: { 'data-turn-key': '' } })]);
    const refused = executeContentOperation(request('prepare', { attemptId: 'attempt-unkeyed' }), profile, environment);
    assert.deepEqual([refused.status, refused.detail],
      ['unknown', 'browser operation could not be verified: the newest message on the page carries no provider key']);
  });

test('a page that renders Send only once its composer holds text is given a moment to show it', async () => {
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-response]', []);
  // Like chatgpt.com: Send appears after the page reacts to the composer's text, never within the write itself.
  let reacted = false;
  environment.queryAll = (selector) => selector !== '[data-submit]' ? elementMap.get(selector) ?? []
    : reacted ? [elements.submit] : [];
  environment.wait = async () => { reacted = elements.composer.value !== ''; };
  const sentTexts = [];
  elements.submit.click = () => { sentTexts.push(elements.composer.value); elements.composer.value = ''; };
  const prepared = executeContentOperation(request('prepare', { attemptId: 'attempt-late-send' }), profile, environment);

  const submitted = await runContentOperation(request('submit', {
    attemptId: 'attempt-late-send', text: 'Send when ready.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }), profile, environment);

  assert.equal(submitted.status, 'ok');
  assert.deepEqual(sentTexts, ['Send when ready.']);
});

test('a submit presses Send only once the composer has held its text, writing again over a draft the page restores', async () => {
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-response]', []);
  // chatgpt.com can restore an earlier routing prompt over the write; pressed then, Send would send that draft.
  let restored = false;
  let writes = 0;
  elements.composer.dispatchEvent = (event) => { if (event.type === 'input') writes += 1; return true; };
  environment.wait = async () => {
    if (!restored) { restored = true; elements.composer.value = 'An earlier routing prompt.'; }
  };
  const sentTexts = [];
  elements.submit.click = () => { sentTexts.push(elements.composer.value); elements.composer.value = ''; };
  const prepared = executeNow(request('prepare', { attemptId: 'attempt-draft' }), profile, environment);

  const submitted = await runContentOperation(request('submit', {
    attemptId: 'attempt-draft', text: 'Route\nthis task.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }), profile, environment);

  assert.equal(submitted.status, 'ok', submitted.detail);
  assert.equal(writes, 2, 'the draft is written over');
  // A paragraph editor shows the text without its line break; the press sends what the composer holds.
  assert.deepEqual(sentTexts, ['Route\nthis task.']);
});

test('a submit that finds no Send control says the turn was not sent, and frees the session', () => {
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-submit]', []);
  const prepared = executeNow(request('prepare', { attemptId: 'attempt-unsent' }), profile, environment);
  holdText(environment, 'Route this task.');

  const submitted = executeNow(request('submit', {
    attemptId: 'attempt-unsent', text: 'Route this task.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }), profile, environment);

  assert.equal(submitted.status, 'unknown');
  assert.equal(submitted.detail, `${TURN_NOT_SENT}: submit must resolve to one element (page shows 0)`);
  assert.equal(elements.composer.value, '', 'the unsent turn text is not left in the composer');
  assert.equal(executeNow(request('prepare', { attemptId: 'attempt-next' }), profile, environment).status, 'ok',
    'the unsent attempt no longer holds the session');
});

// The app reads a not-sent turn by the outcome its detail begins with (see expectBridgeOk), so a reason the page raised
// in words of its own, or something thrown that is no error, still says the turn was not sent, and why.
test('a submit whose check fails in the browser\'s own words, or on a throw that is no error, says the turn was not ' +
  'sent, and why', () => {
  for (const thrown of [new TypeError("Cannot read properties of null (reading 'aria-disabled')"), 'markup changed']) {
    const { environment, elements } = fixture();
    const prepared = executeNow(request('prepare', { attemptId: 'attempt-thrown' }), profile, environment);
    assert.equal(prepared.status, 'ok', prepared.detail);
    // Send's check reads whether the control is disabled; the page fails that one read.
    const { getAttribute } = elements.submit;
    elements.submit.getAttribute = function read(name) {
      if (name === 'aria-disabled') throw thrown;
      return getAttribute.call(this, name);
    };

    const submitted = executeContentOperation(request('submit', {
      attemptId: 'attempt-thrown', text: 'Route this task.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
    }), profile, environment);

    const why = thrown instanceof Error ? thrown.message : thrown;
    assert.deepEqual([submitted.status, submitted.detail], ['unknown', `${TURN_NOT_SENT}: ${why}`], why);
    assert.equal(elements.submit.clicked, 0, why);
  }
});

test('a turn the provider refused with a long notice ends on the account\'s limit by a detail the worker accepts, its outcome first',
  () => {
    const { environment, elements, elementMap } = fixture();
    const refusing = { ...profile, controls: { ...profile.controls, limited: '[data-refused]' } };
    const notice = `Too many people are chatting right now. ${'Please try again in a few minutes. '.repeat(80)}`;
    // The page keeps the draft and draws its notice in place of the turn.
    elements.submit.click = () => {
      elements.submit.clicked += 1;
      elementMap.set('[data-refused]', [new FakeElement({ text: notice })]);
    };
    elementMap.set('[data-refused]', []);
    const { submitted } = prepareAndSubmit(environment, refusing, 'attempt-refused', 'Route this task.');
    assert.equal(submitted.status, 'ok', submitted.detail);

    const observe = request('observe', { attemptId: 'attempt-refused' });
    const observed = executeNow(observe, refusing, environment);
    assert.equal(observed.status, 'unknown');
    assert.ok(observed.detail.startsWith(`${USAGE_LIMIT_REACHED}: the page shows the provider's usage-limit notice`),
      observed.detail);

    // A turn its record holds acknowledged was drawn, not accepted: the provider's refusal with the draft back ends it.
    const drawn = executeNow(request('observe', { attemptId: 'attempt-refused', acknowledged: true }), refusing,
      environment);
    assert.ok(drawn.detail.startsWith(`${USAGE_LIMIT_REACHED}: the page shows the provider's usage-limit notice`),
      drawn.detail);
  });

test('a Send control the page shows disabled is never pressed: the turn is reported unsent and the session freed', async () => {
  // gemini.google.com can show its Send control disabled after the write. A press on it starts no turn, so the turn is
  // reported unsent rather than waited on as a sent one.
  for (const disabled of [{ 'aria-disabled': 'true' }, { disabled: '' }]) {
    const { environment, elements, elementMap } = fixture();
    elementMap.set('[data-response]', []);
    for (const [name, value] of Object.entries(disabled)) elements.submit.attributes.set(name, value);
    if ('disabled' in disabled) elements.submit.disabled = true;
    let waits = 0;
    environment.wait = async () => { waits += 1; };
    const prepared = executeNow(request('prepare', { attemptId: 'attempt-disabled' }), profile, environment);

    const submitted = await runContentOperation(request('submit', {
      attemptId: 'attempt-disabled', text: 'Route this task.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
    }), profile, environment);

    assert.equal(submitted.status, 'unknown');
    assert.match(submitted.detail, new RegExp(`^${TURN_NOT_SENT}: send control is disabled`));
    assert.equal(elements.submit.clicked, 0, 'a disabled Send is never pressed');
    assert.ok(waits > 1, 'a Send the page has not enabled yet is waited for');
    assert.equal(executeNow(request('prepare', { attemptId: 'attempt-next' }), profile, environment).status, 'ok');
  }
});

test('a Send the page renders twice, even for a moment while the text is written, is never pressed: the turn is unsent',
  async () => {
  // chatgpt.com's second Send can be the one in the new-chat page it keeps in its DOM and does not render (see
  // rendered); a page renders one Send, so one that renders two is not sent on.
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-response]', []);
  const second = new FakeElement();
  let waits = 0;
  environment.wait = async () => {
    waits += 1;
    elementMap.set('[data-submit]', waits === 1 ? [elements.submit, second] : [elements.submit]);
  };
  const prepared = executeNow(request('prepare', { attemptId: 'attempt-twice' }), profile, environment);
  const submitted = await runContentOperation(request('submit', {
    attemptId: 'attempt-twice', text: 'Route this task.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }), profile, environment);
  assert.deepEqual([submitted.status, submitted.detail],
    ['unknown', `${TURN_NOT_SENT}: submit must resolve to one element (page shows 2)`]);
  assert.deepEqual([elements.submit.clicked, second.clicked], [0, 0], 'neither Send is pressed');
});

test('a rich-text composer is written as typed text, and directly only where the page cannot take typing', async () => {
  // An editor that keeps its own model (Gemini's Quill) ignores text set on its element; typing goes through it.
  for (const typed of [true, false]) {
    const { environment, elements, elementMap } = fixture();
    elementMap.set('[data-response]', []);
    const composer = elements.composer;
    delete composer.value;
    composer.isContentEditable = true;
    const typedTexts = [];
    environment.insertText = (element, text) => {
      assert.equal(element, composer);
      typedTexts.push(text);
      if (typed) composer.textContent = text;
      return typed;
    };
    elements.submit.click = () => { elements.submit.clicked += 1; composer.textContent = ''; };
    const prepared = executeNow(request('prepare', { attemptId: 'attempt-typed' }), profile, environment);

    const submitted = await runContentOperation(request('submit', {
      attemptId: 'attempt-typed', text: 'Route this task.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
    }), profile, environment);

    assert.equal(submitted.status, 'ok', submitted.detail);
    assert.deepEqual(typedTexts, ['Route this task.']);
    assert.equal(elements.submit.clicked, 1);
    assert.deepEqual(composer.events, typed ? [] : ['input'], 'only a direct write announces itself');
  }
});

test('a submit never writes and presses Send in one step: it fails while the composer shows other text', () => {
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-response]', []);
  const prepared = executeNow(request('prepare', { attemptId: 'attempt-race' }), profile, environment);
  elements.composer.value = 'An earlier routing prompt.';

  const submitted = executeNow(request('submit', {
    attemptId: 'attempt-race', text: 'Route this task.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }), profile, environment);

  assert.equal(submitted.status, 'unknown');
  assert.equal(submitted.detail, `${TURN_NOT_SENT}: composer does not hold the turn text`);
  assert.equal(elements.submit.clicked, 0);
  assert.equal(elements.composer.value, 'An earlier routing prompt.');

  // The unsent attempt is dropped, so the session takes a new one.
  const next = executeNow(request('prepare', { attemptId: 'attempt-next' }), profile, environment);
  holdText(environment, 'Route this task.');
  assert.equal(executeNow(request('submit', {
    attemptId: 'attempt-next', text: 'Route this task.', nativeAttemptAnchor: next.value.nativeAttemptAnchor,
  }), profile, environment).status, 'ok');
  assert.equal(elements.submit.clicked, 1);
});

test('a reply counts for a turn only once the page shows this turn\'s own message, and only a reply after it', () => {
  const { environment, elements, elementMap, quiet } = fixture();
  elementMap.set('[data-response]', []);
  // The press sent the editor's earlier draft; this turn's text then showed, unsent.
  const draft = new FakeElement({ text: 'An earlier draft.' });
  elements.submit.click = () => {
    elements.submit.clicked += 1;
    elementMap.set('[data-user-turn]', [...elementMap.get('[data-user-turn]'), draft]);
    elements.composer.value = 'Route this task.';
  };
  prepareAndSubmit(environment, profile, 'attempt-draft-reply', 'Route this task.');
  elementMap.set('[data-response]', [elements.response]);

  const observed = executeNow(request('observe', { attemptId: 'attempt-draft-reply' }), profile, environment);
  assert.equal(observed.status, 'ok', observed.detail);
  assert.equal(observed.value.state, 'sending', 'the turn still waits for the page to take it');
  assert.equal(observed.value.responseId, undefined, 'the reply answers something else');
  const collected = executeNow(request('collect', { attemptId: 'attempt-draft-reply', responseId: 'response-1' }),
    profile, environment);
  assert.equal(collected.status, 'unknown');
  assert.ok(collected.detail.startsWith(`${TURN_NOT_COMPLETED}: it reads as sending`), collected.detail);

  elementMap.set('[data-user-turn]', [...elementMap.get('[data-user-turn]'), new FakeElement({ text: 'Route this task.' })]);
  elements.composer.value = '';
  const shown = executeNow(request('observe', { attemptId: 'attempt-draft-reply' }), profile, environment);
  assert.deepEqual([shown.value.state, shown.value.responseId], ['running', undefined],
    'the reply the draft drew comes before this turn\'s message, so it is none of this turn\'s');
  const answer = new FakeElement({ attributes: { [UNIT_KEY]: 'response-2' }, text: 'Routed.' });
  elementMap.set('[data-response]', [elements.response, answer]);
  finishResponse(environment, profile);
  const done = executeNow(request('observe', { attemptId: 'attempt-draft-reply' }), profile, environment);
  assert.deepEqual([done.value.state, done.value.responseId], ['completed', 'response-2']);
});

test('collect reads the turn exactly as observe does: a busy page is never collected, whatever its reply shows', () => {
  const { environment, elements, elementMap, quiet } = fixture();
  elementMap.set('[data-response]', []);
  prepareAndSubmit(environment, profile, 'attempt-busy-collect', 'Start.');
  elementMap.set('[data-response]', [elements.response]);
  elementMap.set('[data-busy]', [new FakeElement()]);

  assert.equal(executeNow(request('observe', { attemptId: 'attempt-busy-collect' }), profile, environment).value.state,
    'running');
  const collected = executeNow(request('collect', { attemptId: 'attempt-busy-collect' }), profile, environment);
  assert.equal(collected.status, 'unknown');
  assert.ok(collected.detail.startsWith(`${TURN_NOT_COMPLETED}: it reads as running`), collected.detail);

  elementMap.set('[data-busy]', []);
  finishResponse(environment, profile);
  assert.equal(executeNow(request('collect', { attemptId: 'attempt-busy-collect' }), profile, environment).value.text,
    elements.response.textContent);
});

test('each message has its own deadline, and a turn one message prepared is sent by the next', async () => {
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-response]', []);
  const now = Date.now();

  const prepared = await runContentOperation(
    request('prepare', { attemptId: 'attempt-across-messages' }), profile, environment, now + 27_000,
  );
  assert.equal(prepared.status, 'ok', prepared.detail);
  const submitted = await runContentOperation(request('submit', {
    attemptId: 'attempt-across-messages', text: 'Send once.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }), profile, environment, now + 54_000);

  assert.equal(submitted.status, 'ok', submitted.detail);
  assert.equal(elements.submit.clicked, 1);
  assert.equal(environment.deadlineMs, undefined, 'a message deadline never outlives its message');
});

test('a submit whose earlier steps used up its deadline still writes its text once and presses Send once', async () => {
  // The page answers within the margin its dispatcher leaves past the deadline, so each wait makes its first check.
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-response]', []);
  const now = Date.now();
  environment.nowMs = () => now;
  let waits = 0;
  environment.wait = async () => { waits += 1; };
  const prepared = executeNow(request('prepare', { attemptId: 'attempt-at-deadline' }), profile, environment);

  const submitted = await runContentOperation(request('submit', {
    attemptId: 'attempt-at-deadline', text: 'Send once.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }), profile, environment, now - 1);

  assert.equal(submitted.status, 'ok', submitted.detail);
  assert.deepEqual(elements.composer.events, ['input'], 'the text is written once');
  assert.equal(elements.submit.clicked, 1);
  assert.equal(waits, 0, 'nothing waits past the deadline');
});

test('a submit that fails its checks writes nothing, and a Send that never appears is waited for only briefly', async () => {
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-response]', []);
  let waits = 0;
  // Each wait passes its time on the page's clock, as a page's waits do.
  let clock = 1_000;
  environment.nowMs = () => clock;
  environment.wait = async (ms) => { waits += 1; clock += ms; };
  const prepared = executeContentOperation(request('prepare', { attemptId: 'attempt-no-send' }), profile, environment);
  const submit = request('submit', {
    attemptId: 'attempt-no-send', text: 'Never sent.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  });

  elementMap.get('[data-mode]')[0].attributes.set('data-mode', 'work');
  assert.equal((await runContentOperation(submit, profile, environment)).status, 'unknown');
  assert.equal(elements.composer.value, '');
  assert.equal(waits, 0);

  elementMap.get('[data-mode]')[0].attributes.set('data-mode', 'chat');
  elementMap.set('[data-submit]', []);
  const unsent = await runContentOperation(submit, profile, environment);
  assert.equal(unsent.status, 'unknown');
  assert.match(unsent.detail, /submit must resolve to one element/);
  assert.ok(waits > 0 && waits <= 20);

  // A hidden tab's timers run late; the wait for Send still ends by the operation's deadline.
  let now = Date.now();
  waits = 0;
  environment.nowMs = () => now;
  environment.wait = async () => { waits += 1; now += 1_000; };
  elements.composer.value = '';
  const late = executeContentOperation(request('prepare', { attemptId: 'attempt-late-tab' }), profile, environment);
  assert.match((await runContentOperation(request('submit', {
    attemptId: 'attempt-late-tab', text: 'Never sent.', nativeAttemptAnchor: late.value.nativeAttemptAnchor,
  }), profile, environment, now + 2_000)).detail, /submit must resolve to one element/);
  assert.equal(waits, 2);
});

// A busy page made nothing, so the submit is reported busy by name, as a busy prepare is, for the app's one busy rule.
test('a submit on a page that shows its busy control writes nothing, presses no Send and is reported busy', async () => {
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-response]', []);
  environment.wait = async () => {};
  const prepared = executeContentOperation(request('prepare', { attemptId: 'attempt-busy' }), profile, environment);
  assert.equal(prepared.status, 'ok', prepared.detail);
  // The page started a run of its own after the turn was prepared.
  elementMap.set('[data-busy]', [elements.busy]);

  const submitted = await runContentOperation(request('submit', {
    attemptId: 'attempt-busy', text: 'Never sent.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }), profile, environment);
  assert.equal(submitted.status, 'unknown');
  assert.equal(submitted.detail, SESSION_BUSY);
  assert.deepEqual(elements.composer.events, [], 'the composer is never written');
  assert.equal(elements.submit.clicked, 0);
});

test('a submit whose page turned busy after its write takes its text back and is reported busy', () => {
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-response]', []);
  const prepared = executeNow(request('prepare', { attemptId: 'attempt-busy' }), profile, environment);
  assert.equal(prepared.status, 'ok', prepared.detail);
  // The write left the turn's text in the composer, and the page started a run of its own before Send.
  holdText(environment, 'Never sent.');
  elementMap.set('[data-busy]', [elements.busy]);

  const submitted = executeNow(request('submit', {
    attemptId: 'attempt-busy', text: 'Never sent.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }), profile, environment);
  assert.deepEqual({ status: submitted.status, detail: submitted.detail }, { status: 'unknown', detail: SESSION_BUSY });
  assert.equal(elements.composer.value, '', 'the unsent turn text is not left in the composer');
  assert.equal(elements.submit.clicked, 0);
});

test('every mutation revalidates the signed native mode, model, and effort binding', () => {
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-response]', []);
  const prepared = executeContentOperation(
    request('prepare', { attemptId: 'attempt-settings' }), profile, environment,
  );
  assert.equal(prepared.status, 'ok');
  elementMap.get('[data-mode]')[0].attributes.set('data-mode', 'work');

  const submitted = executeContentOperation(request('submit', {
    attemptId: 'attempt-settings', text: 'Must not send after mode drift.',
    nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }), profile, environment);

  assert.equal(submitted.status, 'unknown');
  assert.equal(elements.submit.clicked, 0);
});

test('a model or effort the page shows only inside a closed menu reads as unobserved, and fails a binding that names one', () => {
  const { environment, elementMap } = fixture();
  elementMap.set('[data-effort]', []);
  const identified = executeContentOperation(request('identify'), profile, environment);
  assert.equal(identified.status, 'ok');
  assert.equal(identified.value.observedEffortId, null);
  assert.equal(identified.value.observedModelId, 'provider_default');

  const signedEffort = { ...binding, surfaceKey: { ...binding.surfaceKey, effortId: 'medium' } };
  elementMap.set('[data-response]', []);
  const prepareWith = (bindingFor) => executeContentOperation({
    requestId: 'request-prepare', operation: 'prepare', binding: bindingFor, payload: { attemptId: 'attempt-effort' },
  }, profile, environment);
  assert.equal(prepareWith(signedEffort).status, 'unknown', 'an unobserved effort never satisfies a signed one');
  assert.equal(prepareWith(binding).status, 'ok', 'a native-default effort needs no effort read');

  const { environment: duplicated, elementMap: duplicateMap } = fixture();
  duplicateMap.set('[data-effort]', [...duplicateMap.get('[data-effort]'), ...duplicateMap.get('[data-effort]')]);
  assert.equal(executeContentOperation(request('identify'), profile, duplicated).status, 'unknown',
    'an ambiguous effort still fails closed');
});

test('a setting the page shows twice leaves a running turn observable, while a new turn still fails closed', () => {
  const { environment, elements, elementMap, quiet } = fixture();
  elementMap.set('[data-response]', []);
  assert.equal(prepareAndSubmit(environment, profile, 'attempt-1', 'Start.').submitted.status, 'ok');
  // A provider can render a second copy of a setting label while it moves the new chat to its conversation page.
  elementMap.set('[data-model]', [...elementMap.get('[data-model]'), ...elementMap.get('[data-model]')]);
  elementMap.set('[data-response]', [elements.response]);
  finishResponse(environment, profile);
  const observed = executeContentOperation(request('observe', { attemptId: 'attempt-1' }), profile, environment);
  assert.equal(observed.status, 'ok');
  assert.equal(observed.value.state, 'completed');
  assert.equal(observed.identity.observedModelId, null);
  assert.equal(executeContentOperation(request('identify'), profile, environment).status, 'unknown');
  assert.match(executeContentOperation(request('prepare', { attemptId: 'attempt-2' }), profile, environment).detail,
    /setting marker is ambiguous/);
});

test('a text setting reads the one group its pattern captures, and a label outside the pattern reads as unobserved', () => {
  const { environment, elementMap } = fixture();
  const current = new FakeElement({ attributes: { 'aria-label': 'Model: Opus 5.5 Medium' } });
  elementMap.set('[data-model-current]', [current]);
  const labelled = {
    ...profile,
    selection: {
      ...profile.selection,
      model: {
        source: 'text', selector: '[data-model-current]', pattern: '^Model: (.+) (?:Low|Medium|High)$',
        values: { 'Opus 5.5': 'opus-5.5' },
      },
    },
  };
  assert.deepEqual(validateSurfaceProfile(labelled), labelled);
  const identified = executeContentOperation(request('identify'), labelled, environment);
  assert.equal(identified.status, 'ok', identified.detail);
  assert.equal(identified.value.observedModelId, 'opus-5.5');

  // A label outside the pattern is unobserved, even when it happens to name a known model.
  current.attributes.set('aria-label', 'Opus 5.5');
  assert.equal(executeContentOperation(request('identify'), labelled, environment).value.observedModelId, null);

  for (const pattern of ['no-group', '(a)(b)', '(']) {
    assert.throws(() => validateSurfaceProfile({
      ...labelled, selection: { ...labelled.selection, model: { ...labelled.selection.model, pattern } },
    }), /pattern/, pattern);
  }
  assert.throws(() => validateSurfaceProfile({
    ...profile, selection: { ...profile.selection, effort: { ...profile.selection.effort, pattern: '(x)' } },
  }), /pattern/, 'only a text observation has a pattern');
});

test('an unkeyed reply keeps its acknowledged turn running and cannot be collected', () => {
  const { environment, elementMap } = fixture();
  elementMap.set('[data-response]', []);
  const { submitted } = prepareAndSubmit(environment, profile, 'attempt-unknown', 'Start.');
  assert.equal(submitted.status, 'ok');
  // A reply drawn in a unit the page has not keyed yet.
  elementMap.set('[data-response]', [
    new FakeElement({ attributes: { [UNIT_KEY]: '' }, text: 'Looks complete, but is not attributable.' }),
  ]);

  const observed = executeContentOperation(
    request('observe', { attemptId: 'attempt-unknown' }), profile, environment,
  );
  assert.equal(observed.status, 'ok');
  assert.equal(observed.value.state, 'running');
  assert.equal(observed.value.responseId, undefined);
  assert.equal(executeContentOperation(
    request('collect', { attemptId: 'attempt-unknown' }), profile, environment,
  ).status, 'unknown');
});

test('an explicit terminal marker completes one reply, named by the key of the unit it is drawn in', () => {
  const { environment, elementMap } = fixture();
  let nowMs = 1_000;
  environment.nowMs = () => nowMs;
  elementMap.set('[data-response]', []);
  elementMap.set('[data-transcript]', [new FakeElement({ text: '' })]);
  prepareAndSubmit(environment, profile, 'attempt-settle', 'Start.');
  const response = new FakeElement({ text: 'Stable answer.' });
  elementMap.set('[data-response]', [response]);
  elementMap.set('[data-transcript]', [response]);

  const first = executeContentOperation(request('observe', { attemptId: 'attempt-settle' }), profile, environment);
  assert.equal(first.value.state, 'running');
  nowMs += 1_001;
  assert.equal(executeContentOperation(request('observe', { attemptId: 'attempt-settle' }), profile, environment).value.state, 'running');
  finishResponse(environment, profile);
  const terminal = executeContentOperation(request('observe', { attemptId: 'attempt-settle' }), profile, environment);
  assert.equal(terminal.value.state, 'completed');
  assert.equal(terminal.value.responseId, response.getAttribute(UNIT_KEY));
  assert.equal(executeContentOperation(request('collect', {
    attemptId: 'attempt-settle', responseId: terminal.value.responseId,
  }), profile, environment).value.text, 'Stable answer.');
});

test('a collect never waits: a reopened reply needs rendered text and explicit terminal evidence', async () => {
  // A ChatGPT chat reopened after a restart can show a turn's reply with no text for a moment; a collect of a turn
  // stored as completed must not read that at once as an empty answer.
  const { environment, elementMap } = fixture();
  let nowMs = 1_000;
  environment.nowMs = () => nowMs;
  let collecting = false;
  environment.wait = async () => { if (collecting) assert.fail('a collect never waits for the page'); };
  const response = new FakeElement({ text: '' });
  elementMap.set('[data-user-turn]', [new FakeElement({ text: 'Route this task.' })]);
  elementMap.set('[data-response]', [response]);
  elementMap.set('[data-transcript]', [response]);
  // The reopened page loaded after the turn was sent; the turn's record says where it began and how it reads.
  environment.loadedAtMs = nowMs;
  const reading = {
    attemptId: 'attempt-reopened', nativeAttemptAnchor: 'turn-anchor:none', textStart: 'Route this task.',
    startedAtMs: 500,
  };
  const collect = request('collect', reading);
  collecting = true;

  const blank = await runContentOperation(collect, profile, environment, nowMs + 8_000);
  assert.equal(blank.status, 'unknown');
  assert.ok(blank.detail.startsWith(`${TURN_NOT_COMPLETED}: it reads as running`), blank.detail);

  response.textContent = 'Rendered answer.';
  const unsettled = await runContentOperation(collect, profile, environment, nowMs + 8_000);
  assert.ok(unsettled.detail.startsWith(`${TURN_NOT_COMPLETED}: it reads as running`), unsettled.detail);

  nowMs += 1_001;
  finishResponse(environment, profile);
  collecting = false;
  assert.equal((await runContentOperation(request('observe', reading), profile,
    environment, nowMs + 8_000)).value.state, 'completed');
  collecting = true;
  const collected = await runContentOperation(collect, profile, environment, nowMs + 8_000);
  assert.equal(collected.status, 'ok', collected.detail);
  assert.equal(collected.value.text, 'Rendered answer.');
});

// Seen 2026-12-03 twice: a Grok reply was read finished about 4.5 s after its send and saved without its last
// words, which the page showed later: its footer was drawn before them. A reply is completed only once an observation
// reads its text the same before and after one page wait; the collect that follows reads it once, as ever.
test('replay of 2026-12-03: a reply whose text still grows after its finished marker shows reads running until it '
  + 'reads the same again', async () => {
  const { environment, elements, elementMap, quiet } = fixture();
  let nowMs = 1_000;
  environment.nowMs = () => nowMs;
  elementMap.set('[data-response]', []);
  const reading = { attemptId: 'attempt-drawn', textStart: 'Do the bounded task.', startedAtMs: nowMs,
    nativeAttemptAnchor: prepareAndSubmit(environment, profile, 'attempt-drawn', 'Do the bounded task.')
      .prepared.value.nativeAttemptAnchor };
  elementMap.set('[data-response]', [elements.response]);
  elements.response.textContent = 'A garden plan covers budget or resource';
  quiet();
  finishResponse(environment, profile);
  let tail = ' needs.';
  const waits = [];
  environment.wait = async (ms) => {
    waits.push(ms);
    nowMs += ms;
    elements.response.textContent += tail;
    tail = '';
  };
  const observe = () => runContentOperation(request('observe', reading), profile, environment, nowMs + 8_000);

  const drawing = await observe();
  assert.equal(drawing.status, 'ok', drawing.detail);
  assert.equal(drawing.value.state, 'running', JSON.stringify(drawing.value));
  assert.match(drawing.value.detail, /still drawn after its finished marker/);
  const drawn = await observe();
  assert.equal(drawn.value.state, 'completed', JSON.stringify(drawn.value));
  assert.ok(waits.length >= 2 && waits.every((ms) => ms > 0 && ms <= PAGE_WAIT_MAX_MS), JSON.stringify(waits));
  const collected = executeContentOperation(request('collect', { attemptId: 'attempt-drawn',
    responseId: drawn.value.responseId }), profile, environment);
  assert.equal(collected.value.text, 'A garden plan covers budget or resource needs.');
});

// The second reading only tells a reply still drawn from one drawn whole: a reply it cannot read finished, or an
// observation with no time left to wait, keeps what the first reading found.
for (const [name, during, deadline] of [
  ['a reply the second reading cannot read finished', 'gone', 8_000],
  ['an observation with no time left to wait', 'grows', 0],
]) {
  test(`${name} keeps the observation's completed reading`, async () => {
    const { environment, elements, elementMap, quiet } = fixture();
    let nowMs = 1_000;
    environment.nowMs = () => nowMs;
    elementMap.set('[data-response]', []);
    const reading = { attemptId: 'attempt-kept', textStart: 'Do the bounded task.', startedAtMs: nowMs,
      nativeAttemptAnchor: prepareAndSubmit(environment, profile, 'attempt-kept', 'Do the bounded task.')
        .prepared.value.nativeAttemptAnchor };
    elementMap.set('[data-response]', [elements.response]);
    elements.response.textContent = 'A whole reply.';
    quiet();
    finishResponse(environment, profile);
    const waits = [];
    environment.wait = async (ms) => {
      waits.push(ms);
      nowMs += ms;
      if (during === 'gone') elementMap.set('[data-response]', []);
      else elements.response.textContent += ' More.';
    };
    const observed = await runContentOperation(request('observe', reading), profile, environment, nowMs + deadline);
    assert.equal(observed.status, 'ok', observed.detail);
    assert.equal(observed.value.state, 'completed', JSON.stringify(observed.value));
    assert.ok(observed.value.responseId, JSON.stringify(observed.value));
    if (deadline === 0) assert.deepEqual(waits, []);
  });
}

for (const containers of ['none', 'several']) {
  test(`a terminal reply completes even when the page renders ${containers === 'none' ? 'no' : 'several'} transcript containers`, () => {
    const { environment, elementMap } = fixture();
    let nowMs = 1_000;
    environment.nowMs = () => nowMs;
    elementMap.set('[data-response]', []);
    prepareAndSubmit(environment, profile, 'attempt-containers', 'Start.');
    const response = new FakeElement({ text: 'Streaming' });
    // A page need not have a single settle container (chatgpt.com can keep two <main>).
    const holding = new FakeElement({ text: 'Streaming' });
    const other = new FakeElement({ text: 'sidebar 0' });
    elementMap.set('[data-response]', [response]);
    elementMap.set('[data-transcript]', containers === 'several' ? [other, holding] : []);
    const observe = () => executeContentOperation(request('observe', { attemptId: 'attempt-containers' }), profile, environment);

    assert.equal(observe().value.state, 'running');
    nowMs += 600;
    response.textContent = 'Streaming done';
    holding.textContent = 'Streaming done';
    other.textContent = 'sidebar 1';
    assert.equal(observe().value.state, 'running', 'the reply is still changing');
    nowMs += 600;
    other.textContent = 'sidebar 2';
    assert.equal(observe().value.state, 'running', 'no terminal marker has appeared');
    nowMs += 600;
    other.textContent = 'sidebar 3';
    assert.equal(observe().value.state, 'running', 'silence never supplies the missing marker');
    finishResponse(environment, profile);
    assert.equal(observe().value.state, 'completed', 'another container changing cannot erase the explicit terminal marker');
  });
}

// After a first turn, chatgpt.com keeps a second <main> in its DOM, the new-chat page's, which it does not render.
test('changes to visible or hidden transcript containers do not replace the reply\'s terminal marker', () => {
  const { environment, elementMap } = fixture();
  let nowMs = 1_000;
  environment.nowMs = () => nowMs;
  elementMap.set('[data-response]', []);
  prepareAndSubmit(environment, profile, 'attempt-rendered-container', 'Start.');
  const response = new FakeElement({ text: 'Done' });
  const shown = new FakeElement({ text: 'Done' });
  const hidden = unrendered({ text: 'new chat 0' });
  elementMap.set('[data-response]', [response]);
  elementMap.set('[data-transcript]', [hidden, shown]);
  const observe = () => executeContentOperation(request('observe', { attemptId: 'attempt-rendered-container' }),
    profile, environment).value.state;

  assert.equal(observe(), 'running');
  nowMs += 600;
  shown.textContent = 'Done. Searching the web';
  hidden.textContent = 'new chat 1';
  assert.equal(observe(), 'running', 'the rendered container still changes beside the reply');
  nowMs += 600;
  hidden.textContent = 'new chat 2';
  assert.equal(observe(), 'running', 'no terminal marker has appeared');
  nowMs += 600;
  hidden.textContent = 'new chat 3';
  assert.equal(observe(), 'running', 'silence never supplies the missing marker');
  finishResponse(environment, profile);
  assert.equal(observe(), 'completed', 'the current reply has its own terminal marker');
});

/** A shown page that shows no reply. */
function silentPage() {
  const page = fixture();
  let nowMs = 1_000;
  page.environment.nowMs = () => nowMs;
  page.environment.visibilityState = 'visible';
  page.elementMap.set('[data-response]', []);
  return { ...page, advance: (ms) => { nowMs += ms; } };
}

test('a turn is sent once the page shows its own message, and then runs while the page shows nothing else', () => {
  const { environment, advance } = silentPage();
  prepareAndSubmit(environment, profile, 'attempt-silent', 'Start.');
  const observeSilent = request('observe', { attemptId: 'attempt-silent' });

  // A thinking ChatGPT turn can show no reply element and no busy control for minutes.
  advance(40 * 60_000);
  const waiting = executeContentOperation(observeSilent, profile, environment);
  assert.equal(waiting.value.state, 'running');
  assert.equal(waiting.value.detail, 'sent; no reply or busy control seen 2400 s after the turn started; page visible');
});

test('the page\'s own message is matched by its words, so rendered markdown or a shortened long message still counts', () => {
  const { environment, elements, elementMap } = silentPage();
  const text = `**Plan:**\n- review \`main.ts\`\n- ${'then report back. '.repeat(40)}`;
  elements.submit.click = () => {
    elements.submit.clicked += 1;
    elementMap.set('[data-user-turn]', [...elementMap.get('[data-user-turn]'),
      new FakeElement({ text: `Plan: review main.ts ${'then report back. '.repeat(15)}… Show more` })]);
    elements.composer.value = '';
  };
  prepareAndSubmit(environment, profile, 'attempt-rendered', text);
  assert.equal(executeContentOperation(request('observe', { attemptId: 'attempt-rendered' }), profile, environment)
    .value.state, 'running');
});

test('a page that draws a numbered list in the turn\'s text as list items, whose numbers are no text, shows its message', () => {
  // claude.ai, 2026-11-26: the brief's "1. **Researcher Profile**" was drawn as an <ol> item, so the message's text
  // lost the "1" inside the turn's first 200 letters and digits, and the turn's step was blocked unknown.
  const { environment, elements, elementMap } = silentPage();
  const text = 'Your assigned worker step:\nUsing the attached report, produce an analysis with these sections:\n\n' +
    '1. **Researcher Profile**: who the researcher is, the lab and the career stage.\n\n' +
    '2. **Research Trajectory (2022–2026)**: the themes and the methods that defined the recent work.';
  elements.submit.click = () => {
    elements.submit.clicked += 1;
    elementMap.set('[data-user-turn]', [...elementMap.get('[data-user-turn]'), new FakeElement({ text:
      'Your assigned worker step:\nUsing the attached report, produce an analysis with these sections:\n' +
      'Researcher Profile: who the researcher is, the lab and the career stage.\n' +
      'Research Trajectory (2022–2026): the themes and the methods that defined the recent work.' })]);
    elements.composer.value = '';
  };
  prepareAndSubmit(environment, profile, 'attempt-numbered', text);
  assert.equal(executeContentOperation(request('observe', { attemptId: 'attempt-numbered' }), profile, environment)
    .value.state, 'running');
});

test('a turn whose text has no letters is matched by its characters', () => {
  const { environment } = silentPage();
  prepareAndSubmit(environment, profile, 'attempt-digits', '2026 + 1');
  assert.equal(executeContentOperation(request('observe', { attemptId: 'attempt-digits' }), profile, environment)
    .value.state, 'running');
});

test('a turn whose text has no letters is not matched by another message without letters', () => {
  const { environment, elements, elementMap } = silentPage();
  elements.submit.click = () => {
    elements.submit.clicked += 1;
    elementMap.set('[data-user-turn]', [...elementMap.get('[data-user-turn]'), new FakeElement({ text: '2027' })]);
    elements.composer.value = '';
  };
  prepareAndSubmit(environment, profile, 'attempt-other-digits', '2026 + 1');
  assert.equal(executeContentOperation(request('observe', { attemptId: 'attempt-other-digits' }), profile, environment)
    .value.state, 'sending');
});

test('a new message that shares only the start of the turn\'s text is not the turn\'s own message', () => {
  const { environment, elements, elementMap } = silentPage();
  const shown = (text) => elementMap.set('[data-user-turn]', [...elementMap.get('[data-user-turn]'),
    new FakeElement({ text })]);
  // The press sent another draft that starts as this turn does.
  elements.submit.click = () => {
    elements.submit.clicked += 1;
    shown('Start the review later.');
    elements.composer.value = '';
  };
  prepareAndSubmit(environment, profile, 'attempt-same-start', 'Start the review now.');
  const observe = request('observe', { attemptId: 'attempt-same-start' });
  assert.equal(executeContentOperation(observe, profile, environment).value.state, 'sending');

  shown('Start the review now.');
  assert.equal(executeContentOperation(observe, profile, environment).value.state, 'running');
});

test('a page that never shows the turn\'s own message reads as sending until the send deadline, then as not sent', () => {
  const { environment, elements, elementMap, advance } = silentPage();
  // The earlier message says the same, so only a new message can be this turn's.
  elementMap.set('[data-user-turn]', [new FakeElement({ text: 'Start.' })]);
  // A Gemini turn can stay in its composer, never sent.
  elements.submit.click = () => { elements.submit.clicked += 1; };
  prepareAndSubmit(environment, profile, 'attempt-unsent', 'Start.');
  const observeUnsent = request('observe', { attemptId: 'attempt-unsent' });

  advance(60_000);
  const sending = executeContentOperation(observeUnsent, profile, environment);
  assert.equal(sending.value.state, 'sending');
  assert.equal(sending.value.detail, 'this turn\'s message not seen 60 s after the turn started; page visible');

  advance(SEND_DEADLINE_MS);
  const unsent = executeContentOperation(observeUnsent, profile, environment);
  assert.equal(unsent.status, 'unknown');
  assert.ok(unsent.detail.startsWith(`${TURN_NOT_SENT}: this turn's message not seen 240 s after the turn started`),
    unsent.detail);
  assert.equal(unsent.sent, false, 'a turn the page proves unsent answers so in its sent field, as its outcome says');
  assert.equal(elements.composer.value, '', 'the unsent turn text is not left in the composer');
  assert.equal(executeNow(request('prepare', { attemptId: 'attempt-next' }), profile, environment).status, 'ok',
    'the unsent attempt no longer holds the session');
});

test('a page that took the turn\'s text but never shows its message is unknown, never not sent', () => {
  const { environment, elements, advance } = silentPage();
  // The page took the text and opened its chat, but drew no message.
  elements.submit.click = () => { elements.submit.clicked += 1; elements.composer.value = ''; };
  prepareAndSubmit(environment, profile, 'attempt-taken', 'Start.');
  const observe = request('observe', { attemptId: 'attempt-taken' });

  advance(SEND_DEADLINE_MS);
  const taken = executeContentOperation(observe, profile, environment);
  assert.equal(taken.status, 'ok', taken.detail);
  assert.equal(taken.value.state, 'unknown');
  assert.match(taken.value.detail,
    /^the page took this turn's text but does not show its message 180 s after the turn started/);
  assert.equal(executeContentOperation(observe, profile, environment).value.state, 'unknown',
    'the turn the page may have sent is still observed');
  assert.equal(elements.submit.clicked, 1);
});

test('a composer the page shows twice is unread, so a turn past the send deadline is unknown, never not sent', () => {
  const { environment, elements, elementMap, advance } = silentPage();
  elements.submit.click = () => { elements.submit.clicked += 1; };
  prepareAndSubmit(environment, profile, 'attempt-two-composers', 'Start.');
  elementMap.set('[data-composer]', [elements.composer, new FakeElement({ value: 'Start.' })]);
  const observe = request('observe', { attemptId: 'attempt-two-composers' });

  advance(SEND_DEADLINE_MS);
  const unread = executeContentOperation(observe, profile, environment);
  assert.equal(unread.status, 'ok', unread.detail);
  assert.equal(unread.value.state, 'unknown');
  assert.equal(elements.composer.value, 'Start.', 'nothing is cleared from a composer that cannot be read');
  assert.equal(executeContentOperation(observe, profile, environment).value.state, 'unknown',
    'the turn the page may have sent is still observed');
  assert.equal(elements.submit.clicked, 1);
});

test('a turn left unknown names what the page holds but does not draw: its message, replies and turn units', () => {
  // gemini.google.com, 2026-11-26: the sending tab read no message, reply or unit of a conversation the page drew.
  const taken = (hide) => {
    const { environment, elements, elementMap, advance } = silentPage();
    elements.submit.click = () => {
      elements.submit.clicked += 1;
      const message = new FakeElement({ text: elements.composer.value });
      hide?.(message);
      elementMap.set('[data-user-turn]', [...elementMap.get('[data-user-turn]'), message]);
      elements.composer.value = '';
    };
    prepareAndSubmit(environment, profile, 'attempt-undrawn', 'Start the research.');
    advance(SEND_DEADLINE_MS);
    return executeContentOperation(request('observe', { attemptId: 'attempt-undrawn' }), profile, environment).value;
  };
  const conversation = { tagName: 'BARD-SIDENAV-CONTENT', parentElement: null };
  const underHidden = taken((message) => Object.assign(message,
    { closest: (selector) => (selector === '[aria-hidden="true"]' ? conversation : null) }));
  assert.equal(underHidden.state, 'unknown');
  assert.match(underHidden.detail, /^the page took this turn's text but does not show its message 180 s after/);
  assert.match(underHidden.detail, /; the page holds 1 of 2 user messages with this turn's text, under bard-sidenav-content\[aria-hidden\]; 0 of 0 replies and 1 of 2 turn units drawn$/);

  const invisible = taken((message) => Object.assign(message, { checkVisibility: () => false }));
  assert.match(invisible.detail, /; the page holds 1 of 2 user messages with this turn's text, not visible;/);

  const absent = taken((message) => Object.assign(message, { textContent: 'Another draft.' }));
  assert.match(absent.detail, /; the page holds 0 of 2 user messages with this turn's text; 0 of 0 replies/);
});

test('a busy control or a reply without the turn\'s own message is never read as sent, nor as not sent', () => {
  const { environment, elements, elementMap, advance } = silentPage();
  elements.submit.click = () => { elements.submit.clicked += 1; elements.composer.value = ''; };
  prepareAndSubmit(environment, profile, 'attempt-contradiction', 'Start.');
  const observe = request('observe', { attemptId: 'attempt-contradiction' });
  elementMap.set('[data-busy]', [elements.busy]);

  assert.equal(executeContentOperation(observe, profile, environment).value.state, 'sending');
  advance(SEND_DEADLINE_MS);
  const busy = executeContentOperation(observe, profile, environment);
  assert.equal(busy.status, 'ok', busy.detail);
  assert.equal(busy.value.state, 'unknown');
  assert.match(busy.value.detail, /^the page shows a busy control but not this turn's message/);

  elementMap.set('[data-busy]', []);
  elementMap.set('[data-response]', [elements.response]);
  const replied = executeContentOperation(observe, profile, environment);
  assert.deepEqual([replied.value.state, replied.value.responseId], ['unknown', undefined]);
  assert.match(replied.value.detail, /^the page shows a reply but not this turn's message/);
});

test('a reloaded page reads a turn as sent once it shows the turn\'s own message after its anchor', () => {
  const { environment, elementMap, quiet } = fixture();
  elementMap.set('[data-response]', []);
  const prepared = executeContentOperation(request('prepare', { attemptId: 'attempt-reloaded' }), profile, environment);
  const reloaded = reloadedLater(environment, quiet);
  const observe = request('observe', {
    attemptId: 'attempt-reloaded', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor, textStart: 'This turn.',
    startedAtMs: 1_000,
  });
  const unseen = executeContentOperation(observe, profile, reloaded);
  assert.equal(unseen.value.state, 'unknown', 'a page that loaded after the turn started never claims it unsent');
  assert.equal(unseen.value.detail, "this turn's message not seen 1 s after the turn started " +
    '(this page loaded after the turn started); page unknown');

  elementMap.set('[data-user-turn]', [...elementMap.get('[data-user-turn]'), new FakeElement({ text: 'This turn.' })]);
  assert.equal(executeContentOperation(observe, profile, reloaded).value.state, 'running');
});

test('collect rejects an identified reply without its own terminal marker', () => {
  const { environment, elements, elementMap } = fixture();
  elementMap.set('[data-response]', []);
  const { submitted } = prepareAndSubmit(environment, profile, 'attempt-unterminated', 'Start.');
  assert.equal(submitted.status, 'ok');
  elementMap.set('[data-response]', [elements.response]);

  assert.equal(executeContentOperation(
    request('collect', { attemptId: 'attempt-unterminated', responseId: 'response-1' }),
    profile,
    environment,
  ).status, 'unknown');
});

test('collect rejects multiple identified responses after one exact attempt anchor', () => {
  const { environment, elementMap } = fixture();
  elementMap.set('[data-response]', []);
  const { submitted } = prepareAndSubmit(environment, profile, 'attempt-ambiguous', 'Start.');
  assert.equal(submitted.status, 'ok');
  const completed = (responseId, text) => new FakeElement({ attributes: { [UNIT_KEY]: responseId, 'data-finished': 'true' }, text });
  elementMap.set('[data-response]', [
    completed('response-first', 'Possible response.'),
    completed('response-second', 'Later unrelated response.'),
  ]);

  assert.equal(executeContentOperation(
    request('collect', { attemptId: 'attempt-ambiguous' }),
    profile,
    environment,
  ).status, 'unknown');
});

test('a later turn in the same chat prepares once the earlier turn finished', () => {
  const { environment, elements, elementMap, quiet } = fixture();
  elementMap.set('[data-response]', []);
  assert.equal(prepareAndSubmit(environment, profile, 'attempt-1', 'First turn.').submitted.status, 'ok');
  elementMap.set('[data-response]', [elements.response]);
  finishResponse(environment, profile);
  assert.equal(executeContentOperation(
    request('collect', { attemptId: 'attempt-1', responseId: 'response-1' }), profile, environment,
  ).status, 'ok');

  const second = prepareAndSubmit(environment, profile, 'attempt-2', 'Second turn.');
  assert.equal(second.prepared.status, 'ok');
  assert.equal(second.submitted.status, 'ok');
  assert.equal(elements.submit.clicked, 2);
});

test('a collected reply keeps the line breaks the page renders between its paragraphs', () => {
  const { environment, elements, elementMap, quiet } = fixture();
  elementMap.set('[data-response]', []);
  assert.equal(prepareAndSubmit(environment, profile, 'attempt-1', 'Do the bounded task.').submitted.status, 'ok');
  // ChatGPT renders each paragraph as its own block, so the raw text joins them with no break, and a receipt
  // trailer that must start on its own line would be lost.
  const paragraphs = ['Kilimanjaro is taller.', '--- NATIVE OUTCOME RECEIPT V1 ---', '{}',
    '--- END NATIVE OUTCOME RECEIPT V1 ---'];
  elements.response.textContent = paragraphs.join('');
  elements.response.childNodes = paragraphs.map((text) => ({ nodeType: 1, tagName: 'P', childNodes: [{ nodeType: 3, textContent: text }] }));
  elementMap.set('[data-response]', [elements.response]);
  finishResponse(environment, profile);
  assert.equal(executeContentOperation(
    request('collect', { attemptId: 'attempt-1', responseId: 'response-1' }), profile, environment,
  ).value.text, paragraphs.join('\n\n'));
});

test('a mode toggle the page applies only after a timer is pressed once and verified once it shows', async () => {
  // DeepSeek's Search toggle re-renders after the press returns, later still in a hidden
  // tab, so a check in the press's own task would see Search still on and fail the create.
  const setup = ({ renders }) => {
    const { environment, elementMap } = fixture();
    const toggle = new FakeElement({ text: 'Search' });
    elementMap.set('[data-search-on]', [toggle]);
    elementMap.set('[data-search-off]', []);
    environment.href = NEW_CHAT;
    let pending = false;
    toggle.click = () => { toggle.clicked += 1; pending = true; };
    environment.wait = async () => {
      if (!pending || !renders) return;
      pending = false;
      elementMap.set('[data-search-on]', []);
      elementMap.set('[data-search-off]', [toggle]);
    };
    return { environment, toggle };
  };
  const toggleProfile = {
    ...profile,
    selection: {
      nativeMode: {
        source: 'presence_map', absentValue: 'chat',
        markers: { search: { selector: '[data-search-on]', accessibleName: 'Search' } },
        options: {
          search: { selector: '[data-search-off]', accessibleName: 'Search' },
          chat: { selector: '[data-search-on]', accessibleName: 'Search' },
        },
      },
    },
  };
  const create = {
    requestId: 'request-toggle-mode', operation: 'create_or_attach', binding: pendingBinding,
    payload: createPayload,
  };

  const rendered = setup({ renders: true });
  const result = await runContentOperation(create, toggleProfile, rendered.environment);
  assert.equal(result.status, 'ok', result.detail);
  assert.equal(result.value.observedNativeModeId, 'chat');
  assert.equal(rendered.toggle.clicked, 1);

  const inert = setup({ renders: false });
  const failed = await runContentOperation(create, toggleProfile, inert.environment);
  assert.equal(failed.status, 'unknown');
  assert.match(failed.detail, /native mode selection could not be verified/);
  assert.equal(inert.toggle.clicked, 1, 'a toggle is never pressed again, which could switch it back');
});

test('a bound session sets again a mode its account keeps across chats; a mode its chat keeps is only checked',
  async () => {
  // DeepSeek keeps Search on or off for the account, not for a chat, so turning it on elsewhere changes the mode a
  // chat created in chat mode shows when it is reopened.
  const setup = () => {
    const { environment, elementMap } = fixture();
    const toggle = new FakeElement({ text: 'Search' });
    elementMap.set('[data-search-on]', [toggle]);
    elementMap.set('[data-search-off]', []);
    toggle.click = () => {
      toggle.clicked += 1;
      const on = elementMap.get('[data-search-on]').length > 0;
      elementMap.set('[data-search-on]', on ? [] : [toggle]);
      elementMap.set('[data-search-off]', on ? [toggle] : []);
    };
    return { environment, toggle };
  };
  const toggleProfile = (scope) => ({
    ...profile,
    selection: {
      nativeMode: {
        source: 'presence_map', absentValue: 'chat', ...scope,
        markers: { search: { selector: '[data-search-on]', accessibleName: 'Search' } },
        options: {
          search: { selector: '[data-search-off]', accessibleName: 'Search' },
          chat: { selector: '[data-search-on]', accessibleName: 'Search' },
        },
      },
    },
  });
  const accountKept = toggleProfile({ scope: 'account' });

  const reopened = setup();
  const reopen = await runContentOperation(request('reopen'), accountKept, reopened.environment);
  assert.equal(reopen.status, 'ok', reopen.detail);
  assert.equal(reopen.value.observedNativeModeId, 'chat');
  assert.equal(reopened.toggle.clicked, 1);

  const prepared = setup();
  const prepare = await runContentOperation(request('prepare', { attemptId: 'attempt-1' }), accountKept,
    prepared.environment);
  assert.equal(prepare.status, 'ok', prepare.detail);
  assert.equal(prepared.toggle.clicked, 1);

  // An attach, as the app makes on a bound chat after a restart, is a bound session too.
  const attached = setup();
  const attach = await runContentOperation(request('create_or_attach', { mode: 'attach' }), accountKept,
    attached.environment);
  assert.equal(attach.status, 'ok', attach.detail);
  assert.equal(attached.toggle.clicked, 1);

  const chatKept = setup();
  const checked = await runContentOperation(request('prepare', { attemptId: 'attempt-1' }), toggleProfile({}),
    chatKept.environment);
  assert.equal(checked.status, 'unknown');
  assert.match(checked.detail, /native mode changed after exact-session binding/);
  assert.equal(chatKept.toggle.clicked, 0, 'a setting its chat keeps is never changed in a bound chat');

  // A reopen is the page check of the settings a reopened chat shows, so one showing another mode is refused.
  const reopenedChatKept = setup();
  const refused = await runContentOperation(request('reopen'), toggleProfile({}), reopenedChatKept.environment);
  assert.equal(refused.status, 'unknown');
  assert.match(refused.detail, /native mode changed after exact-session binding/);
  assert.equal(reopenedChatKept.toggle.clicked, 0);
});

test('a create whose setting the page already shows presses nothing for it: no toggle, no menu', async () => {
  // A toggle whose option is the toggle itself, whichever way it is set, already on.
  const { environment, elementMap } = fixture();
  const toggle = new FakeElement({ text: 'Search' });
  elementMap.set('[data-search]', [toggle]);
  elementMap.set('[data-search-on]', [toggle]);
  toggle.click = () => {
    toggle.clicked += 1;
    elementMap.set('[data-search-on]', elementMap.get('[data-search-on]').length > 0 ? [] : [toggle]);
  };
  environment.wait = async () => {};
  const search = { selector: '[data-search]', accessibleName: 'Search' };
  const toggleProfile = {
    ...profile,
    selection: {
      nativeMode: {
        source: 'presence_map', absentValue: 'chat',
        markers: { search: { selector: '[data-search-on]', accessibleName: 'Search' } },
        options: { search, chat: search },
      },
    },
  };
  const searched = await runContentOperation({
    requestId: 'request-shown-toggle', operation: 'create_or_attach',
    binding: { ...binding, surfaceKey: { ...binding.surfaceKey, nativeModeId: 'search' } },
    payload: { mode: 'attach' },
  }, toggleProfile, environment);
  assert.equal(searched.status, 'ok', searched.detail);
  assert.equal(searched.value.observedNativeModeId, 'search');
  assert.equal(toggle.clicked, 0, 'a toggle already on is never pressed, which would switch it off');

  const menu = checkboxModeMenu();
  menu.choose(true);
  const chosen = await runContentOperation(menu.create, menu.menuProfile, menu.environment);
  assert.equal(chosen.status, 'ok', chosen.detail);
  assert.deepEqual(menu.tools.events, [], 'a mode already chosen opens no menu');
  assert.equal(menu.deepResearch.clicked, 0);
});

test('only a setting the page can select may be declared as kept by the account', () => {
  const withMode = (nativeMode) => ({ ...profile, selection: { nativeMode } });
  const marker = { search: { selector: '[data-search-on]', accessibleName: 'Search' } };
  const options = { chat: { selector: '[data-search-on]', accessibleName: 'Search' } };
  assert.doesNotThrow(() => validateSurfaceProfile(withMode({
    source: 'presence_map', absentValue: 'chat', markers: marker, options, scope: 'account',
  }), binding));
  assert.throws(() => validateSurfaceProfile(withMode({
    source: 'presence_map', absentValue: 'chat', markers: marker, scope: 'account',
  }), binding), /scope/);
  assert.throws(() => validateSurfaceProfile(withMode({
    source: 'presence_map', absentValue: 'chat', markers: marker, options, scope: 'chat',
  }), binding), /scope/);
});

/**
 * A fixture page that takes files dropped onto its composer as a provider's does, drawing each one's name beside the
 * composer (`draws`: false draws none; `takes`: false takes no drop), and whose text is what its elements draw. The
 * worker drops the files of the submit the drop names, as its request attaches them (`attached`).
 */
function attachingFixture({
  takes = true, draws = true, earlier = [], drawn, instead = [], prevented, over, shown = (name) => name,
} = {}) {
  const page = fixture();
  const { environment, elementMap } = page;
  const drops = [];
  elementMap.set('[data-user-turn]', [...elementMap.get('[data-user-turn]'),
    ...earlier.map((name) => new FakeElement({ text: `An earlier turn with ${name} attached.` }))]);
  elementMap.set('[data-attachment]', []);
  environment.documentElement = { get textContent() { return elementMap.get('*').map((e) => e.textContent).join('\n'); } };
  // The page's clock moves with each wait, so a file never drawn is given up on.
  let now = 1_000;
  environment.nowMs = () => now;
  environment.wait = async (ms) => { now += ms; };
  const attached = new Map();
  environment.drop = async ({ x, y }, { send }) => {
    const files = attached.get(send) ?? [];
    drops.push({ element: environment.elementFromPoint(x, y), send, files });
    // The drag's events whose default the page prevented: a page that takes a drop prevents all three.
    if (!takes) return prevented ?? [];
    // What the page draws in place of the files' names (a dialog, a chip naming a file another way).
    elementMap.set('[data-after-drop]', instead);
    // What the page draws over the composer once a drag enters (a sidebar opened for its own drag targets), and keeps.
    if (over) environment.trusted.cover(page.elements.composer, over);
    if (draws) {
      elementMap.set('[data-attachment]', [...elementMap.get('[data-attachment]'),
        ...files.filter(({ name }) => !drawn || drawn.includes(name)).map(({ name }) => new FakeElement({ text: shown(name) }))]);
    }
    return prevented ?? ['dragenter', 'dragover', 'drop'];
  };
  return { ...page, drops, attached };
}

async function submitWithFiles(page, attachments, text = 'Read the attached files.') {
  const prepared = await runContentOperation(request('prepare', { attemptId: 'attempt-1' }), profile, page.environment);
  assert.equal(prepared.status, 'ok', prepared.detail);
  const submit = request('submit', { attemptId: 'attempt-1', text, attachments,
    nativeAttemptAnchor: prepared.value.nativeAttemptAnchor });
  page.attached?.set(submit.requestId, attachments);
  return runContentOperation(submit, profile, page.environment);
}

const at = (name) => ({ name, path: `/w/.native-ai/tasks/t/attached-1/${name}` });
const FILES = [at('notes.md'), at('reply.md')];

test('a submit with files drops them onto its composer and presses Send only once the page shows each attached',
  async () => {
    const page = attachingFixture();
    const submitted = await submitWithFiles(page, FILES);
    assert.equal(submitted.status, 'ok', submitted.detail);
    assert.equal(page.drops.length, 1, 'the files are dropped once');
    assert.equal(page.drops[0].element, page.elements.composer, 'onto the composer, at its own point');
    assert.deepEqual(page.drops[0].files, FILES, 'the submit\'s own files, which the worker drops');
    assert.equal(page.elements.submit.clicked, 1);
    const message = page.elementMap.get('[data-user-turn]').at(-1).textContent;
    assert.equal(message, 'Read the attached files.', "the message holds no file's contents");
  });

/**
 * A turn with files submitted as the app sends it, then read by `observe()`, each reading a new request carrying the
 * turn's record, as the app's observations do.
 */
async function sentWithFiles(page, attachments, text = 'Read the attached files.') {
  const { environment } = page;
  const prepared = await runContentOperation(request('prepare', { attemptId: 'attempt-1' }), profile, environment);
  assert.equal(prepared.status, 'ok', prepared.detail);
  const record = { attemptId: 'attempt-1', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor, textStart: text,
    startedAtMs: environment.nowMs() };
  const submit = request('submit', { ...record, text, attachments });
  page.attached.set(submit.requestId, attachments);
  const submitted = await runContentOperation(submit, profile, environment);
  let reads = 0;
  const observe = async () => {
    reads += 1;
    const observed = await runContentOperation(request('observe', record, `request-observe-${reads}`), profile,
      environment);
    if (observed.status !== 'ok' && observed.detail.startsWith(TURN_NOT_SENT)) return { state: 'not_sent' };
    assert.equal(observed.status, 'ok', observed.detail);
    return observed.value;
  };
  return { submitted, observe, record };
}

/** The Send presses the page received, each with when it came and the request it names. */
function sendPresses(page) {
  const { submit } = page.elements;
  return page.environment.trusted.inputs.filter(({ kind, target }) => kind === 'press' && target === submit);
}

// Seen 2026-11-29 (twice): a ChatGPT planner turn's Send was disabled just after its files were attached, and the
// submit failed unsent ("send control is disabled"). A page disables Send while a dropped file uploads, which can take
// longer than one operation lasts. The submit leaves the turn in the composer, and the turn's observations press Send
// once the page enables it, until the send deadline.
test('a submit whose files show attached while the page keeps Send disabled presses nothing and leaves the turn; an ' +
  'observation presses Send once the page enables it, once', async () => {
    const page = attachingFixture();
    const { submit, composer } = page.elements;
    submit.disabled = true;
    const { submitted, observe } = await sentWithFiles(page, FILES);
    assert.equal(submitted.status, 'ok', submitted.detail);
    assert.equal(submit.clicked, 0, 'nothing is pressed while Send is disabled');
    assert.equal(composer.value, 'Read the attached files.', 'the turn stays in the composer');
    await page.environment.wait(40_000);
    assert.equal((await observe()).state, 'sending', 'still uploading');
    assert.equal(submit.clicked, 0);
    submit.disabled = false;
    assert.equal((await observe()).state, 'sending');
    assert.equal(submit.clicked, 1, 'pressed once the page enables Send');
    assert.equal(sendPresses(page)[0].send, 'request-observe-2', 'the press names the observation that made it');
    assert.notEqual((await observe()).state, 'sending', 'the page shows the turn');
    assert.equal(submit.clicked, 1, 'and it is sent once');
    assert.equal(page.elementMap.get('[data-user-turn]').at(-1).textContent, 'Read the attached files.');
  });

// Seen 2026-12-02, 2026-12-03 and 2026-12-04: Gemini drew a turn with four files within 2 s of its submit; by the send
// deadline the page no longer showed it and its composer held the text again, yet Gemini had taken the turn and
// answered it (each try left its own chat with the reply). A turn the app's record holds acknowledged was taken by the
// page, so a composer showing its text again never proves it unsent, and is never pressed again.
test('a turn its record holds acknowledged, which the page then takes back into its composer, is unknown at the send ' +
  'deadline, never not sent, and its Send is never pressed again', async () => {
    const page = attachingFixture();
    page.elementMap.set('[data-response]', []);
    const { submit, composer } = page.elements;
    const text = 'Read the attached files.';
    const { submitted, record: sentRecord } = await sentWithFiles(page, FILES, text);
    assert.equal(submitted.status, 'ok', submitted.detail);
    assert.equal(submitted.value.seen, true, 'the page drew the turn');
    // The page takes the turn back: its message is gone and the composer holds the text again.
    page.elementMap.set('[data-user-turn]',
      page.elementMap.get('[data-user-turn]').filter((message) => message.textContent !== text));
    composer.value = text;
    // The app's record holds the turn acknowledged, as the submit's answer said.
    const record = { ...sentRecord, acknowledged: true };
    const { startedAtMs } = record;
    let observed;
    for (let reads = 1; page.environment.nowMs() - startedAtMs <= SEND_DEADLINE_MS; reads += 1) {
      await page.environment.wait(20_000);
      observed = await runContentOperation(request('observe', record, `request-observe-${reads}`), profile,
        page.environment);
    }
    assert.equal(observed.status, 'ok', observed.detail);
    assert.equal(observed.value.state, 'unknown', observed.value.detail);
    assert.match(observed.value.detail, /^the page showed this turn's message, then took it back/);
    assert.equal(submit.clicked, 1, 'the turn is never pressed again');
    assert.equal(composer.value, text, 'nothing is taken out of the composer of a turn that may have been sent');
  });

// Seen 2026-12-04: each Gemini chat that took a pending chat's turn back from its page had answered it in a chat of its
// own, listed first in the page's recent chats, which its page lists while its sidebar is closed. A pending chat's
// page keeps which chats its list named when the turn was sent, and a reading of that turn, taken back once shown,
// names the one chat listed since (`conversationPath`), where the turn and its reply are; never a chat listed before,
// nor any where more than one is new, nor where its page holds no list from the send.
test('a pending chat\'s turn taken back once shown names the one chat its page listed since the turn was sent', async (t) => {
  const recentProfile = { ...profile, controls: { ...profile.controls,
    recentChat: { selector: '[data-recent-chat]', key: 'data-chat-id', idPrefix: 'c_', path: '/app/' } } };
  const chat = (id) => new FakeElement({ attributes: { 'data-chat-id': id } });
  const takenBack = async ({ listed, before = [chat('c_older')], reloaded = false, readsMs = SEND_DEADLINE_MS }) => {
    const page = attachingFixture();
    const { environment, elementMap, elements } = page;
    environment.href = NEW_CHAT;
    elementMap.set('[data-response]', []);
    elementMap.set('[data-recent-chat]', before);
    const text = 'Read the attached files.';
    const pending = (operation, payload, requestId) => ({ requestId, operation, binding: pendingBinding, payload });
    const prepared = await runContentOperation(pending('prepare', { attemptId: 'attempt-1' }, 'request-prepare'),
      recentProfile, environment);
    assert.equal(prepared.status, 'ok', prepared.detail);
    const record = { attemptId: 'attempt-1', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor, textStart: text,
      startedAtMs: environment.nowMs() };
    const submit = pending('submit', { ...record, text, attachments: FILES }, 'request-submit');
    page.attached.set(submit.requestId, FILES);
    const submitted = await runContentOperation(submit, recentProfile, environment);
    assert.equal(submitted.status, 'ok', submitted.detail);
    // The page takes the turn back, and lists the chats it holds now.
    elementMap.set('[data-user-turn]', elementMap.get('[data-user-turn]').filter((m) => m.textContent !== text));
    elements.composer.value = text;
    elementMap.set('[data-recent-chat]', listed);
    // A page loaded again is a new page, which drew the same.
    const reading = reloaded ? Object.create(environment) : environment;
    const acknowledged = { ...record, acknowledged: true };
    let observed;
    let reads = 0;
    do {
      reads += 1;
      await environment.wait(20_000);
      observed = await runContentOperation(pending('observe', acknowledged, `request-observe-${reads}`),
        recentProfile, reading);
    } while (environment.nowMs() - record.startedAtMs <= readsMs);
    assert.equal(observed.status, 'ok', observed.detail);
    return observed.value;
  };

  await t.test('one chat listed since the send is named by its path', async () => {
    const read = await takenBack({ listed: [chat('c_a1b2'), chat('c_older')] });
    assert.equal(read.state, 'unknown', read.detail);
    assert.equal(read.conversationPath, '/app/a1b2');
  });
  await t.test('a turn still sending names none, whatever its page lists', async () => {
    const read = await takenBack({ listed: [chat('c_a1b2'), chat('c_older')], readsMs: 0 });
    assert.equal(read.state, 'sending', read.detail);
    assert.equal(read.conversationPath, undefined);
  });
  await t.test('no chat listed since the send names none', async () => {
    assert.equal((await takenBack({ listed: [chat('c_older')] })).conversationPath, undefined);
  });
  await t.test('two chats listed since the send name none', async () => {
    const read = await takenBack({ listed: [chat('c_a1b2'), chat('c_c3d4'), chat('c_older')] });
    assert.equal(read.conversationPath, undefined);
  });
  await t.test('an entry not of the listed form names none', async () => {
    assert.equal((await takenBack({ listed: [chat('a1b2/../x'), chat('c_older')] })).conversationPath, undefined);
  });
  await t.test('a page that holds no list from the send names none', async () => {
    assert.equal((await takenBack({ listed: [chat('c_a1b2'), chat('c_older')], reloaded: true })).conversationPath,
      undefined);
  });
  // Seen 2026-12-05: a Deep Research turn taken back named no chat, and its detail could not say whether the page
  // listed none since, several, or none at all. Each reading of a turn taken back says what its page listed.
  await t.test('a reading of a turn taken back says how many chats its page listed at the send and now', async () => {
    const listing = async (options) => (await takenBack(options)).detail.split('; ').at(-1);
    assert.equal(await listing({ listed: [chat('c_a1b2'), chat('c_older')] }),
      'the page listed 1 chat at the submit and 2 now, 1 new');
    assert.equal(await listing({ listed: [chat('c_older')] }), 'the page listed 1 chat at the submit and 1 now, 0 new');
    assert.equal(await listing({ listed: [chat('c_a1b2'), chat('c_c3d4'), chat('c_older')] }),
      'the page listed 1 chat at the submit and 3 now, 2 new');
    assert.equal(await listing({ listed: [], before: [] }), 'the page listed 0 chats at the submit and 0 now, 0 new');
    assert.equal(await listing({ listed: [chat('c_a1b2'), chat('c_older')], reloaded: true }),
      'the page kept no chat list from the submit');
  });
});

// A page loaded after the turn started never sent it: text its editor restored there is a draft, never pressed.
test('an observation on a page loaded after its turn started presses no Send, though its composer shows the turn\'s ' +
  'text', async () => {
    const page = attachingFixture();
    const { submit, composer } = page.elements;
    submit.disabled = true;
    const { observe } = await sentWithFiles(page, FILES);
    page.environment.loadedAtMs = page.environment.nowMs() + 1;
    submit.disabled = false;
    await page.environment.wait(20_000);
    await observe();
    assert.equal(composer.value, 'Read the attached files.');
    assert.equal(submit.clicked, 0, 'a draft on a page loaded again is never sent');
  });

// Seen 2026-12-01: chat.z.ai refused Send while a dropped file uploaded, keeping the text, and the turn was never sent.
// An upload can outlast one operation, so the turn's observations go on pressing Send, 15 s after the last press,
// while the composer still holds the turn's text (nothing was sent), until the send deadline.
test('a turn whose page refuses Send, keeping its text, is pressed again by its observations 15 s apart until the ' +
  'page takes it, never past the send deadline', async () => {
    for (const takesAtMs of [100_000, Infinity]) {
      const page = attachingFixture();
      const { submit } = page.elements;
      const take = submit.click;
      const startedAt = page.environment.nowMs();
      submit.click = () => {
        if (page.environment.nowMs() - startedAt >= takesAtMs) take();
        else submit.clicked += 1;
      };
      const { submitted, observe } = await sentWithFiles(page, FILES);
      assert.equal(submitted.status, 'ok', submitted.detail);
      let state = 'sending';
      while (state === 'sending' && page.environment.nowMs() - startedAt < SEND_DEADLINE_MS + 60_000) {
        await page.environment.wait(5_000);
        ({ state } = await observe());
      }
      const presses = sendPresses(page);
      assert.ok(presses.some(({ send }) => send?.startsWith('request-observe-')), 'an observation pressed Send');
      for (let index = 1; index < presses.length; index += 1) {
        assert.ok(presses[index].atMs - presses[index - 1].atMs >= 15_000,
          `presses ${presses[index].atMs - presses[index - 1].atMs} ms apart`);
      }
      if (takesAtMs === Infinity) {
        assert.equal(state, 'not_sent', 'unsent at the send deadline');
        // A press gets as long to be taken as presses are apart before an observation may read the turn unsent.
        assert.ok(presses.at(-1).atMs - startedAt <= SEND_DEADLINE_MS - 15_000,
          `last pressed ${presses.at(-1).atMs - startedAt} ms after the turn started`);
      } else {
        assert.notEqual(state, 'sending', 'the page took the turn');
        assert.equal(page.elementMap.get('[data-user-turn]').filter((turn) =>
          turn.textContent === 'Read the attached files.').length, 1, 'sent once');
      }
    }
  });

test('a submit whose page shows a file it dropped not attached presses nothing, names the file and is not sent',
  async () => {
    for (const [options, why] of [
      [{ draws: false }, /the page does not show notes\.md, reply\.md attached/],
      [{ takes: false }, /the page took no dropped file/],
      // A file of the same name an earlier turn attached does not stand in for this turn's.
      [{ draws: false, earlier: ['notes.md', 'reply.md'] }, /the page does not show notes\.md, reply\.md attached/],
    ]) {
      const page = attachingFixture(options);
      const submitted = await submitWithFiles(page, FILES);
      assert.deepEqual([submitted.status, submitted.sent], ['unknown', false], submitted.detail);
      assert.match(submitted.detail, new RegExp(`^${TURN_NOT_SENT}`));
      assert.match(submitted.detail, why);
      assert.match(submitted.detail, /0 file inputs/, 'what the page offered for files is named');
      assert.equal(page.elements.submit.clicked, 0, 'Send is never pressed');
      assert.equal(page.elements.composer.value, '', 'the written text is taken back');
    }
  });

// Seen 2026-11-29: gemini.google.com took a drop but showed no file by name, and its tab was closed unsent, so what
// it showed instead was lost. The failure names what the page drew since the drop, so a recurrence tells apart a drop
// it ignored, a dialog it opened, and a chip naming the file another way.
test('a submit whose page does not show a dropped file names what the page drew since the drop, or that it drew ' +
  'nothing', async () => {
    for (const [instead, what] of [
      [[], /nothing new on the page since the drop/],
      [[new FakeElement({ attributes: { role: 'dialog' }, text: 'Before you upload files, agree to the terms' })],
        /new on the page since the drop: "Before you upload files, agree to the terms"/],
      [[new FakeElement({ text: 'step-1-117d52…' }), new FakeElement({ text: 'MD' }),
        new FakeElement({ text: 'x'.repeat(200) }), new FakeElement({ attributes: { 'aria-label': 'Remove file' } })],
      /new on the page since the drop: "step-1-117d52…", "MD", "Remove file"; /],
    ]) {
      const page = attachingFixture({ draws: false, instead });
      const submitted = await submitWithFiles(page, [at('step-1-117d52dc.md')]);
      assert.deepEqual([submitted.status, submitted.sent], ['unknown', false], submitted.detail);
      assert.match(submitted.detail, /the page does not show step-1-117d52dc\.md attached \(0 file inputs; /);
      assert.match(submitted.detail, what);
    }
  });

// Seen 2026-11-29 and 2026-11-30: www.kimi.ai prevented every drag event's default, showed no file, and drew its
// sidebar's texts ("Chats", "Find chats", a chat's title), which filled the five texts a failure names. Whether its
// sidebar, opened for its own drag targets, took the drop over the composer, or a chip named the file another way and
// was cut off, no kept record tells. The failure names what is at the drop point once the page has had its time, and
// names first what it drew that holds the file's name without its extension.
test('a submit whose page does not show a dropped file names what is at the drop point now, and first what names ' +
  'the file\'s stem', async () => {
    const sidebar = ['Chats  Find chats', 'Chats', 'Find chats', 'Rain Haiku', 'More', 'Merge Sort Faster']
      .map((text) => new FakeElement({ text }));
    for (const [options, what] of [
      [{ draws: false, instead: sidebar, over: sidebar[0] },
        /new on the page since the drop: "Chats {2}Find chats", "Chats", "Find chats", "Rain Haiku", "More"; at the drop point now: "Chats {2}Find chats"\)$/],
      [{ draws: false, instead: [...sidebar, new FakeElement({ text: 'step-1-94f6a638 · MD' }), new FakeElement({ text: 'MD' })] },
        /new on the page since the drop: "step-1-94f6a638 · MD", "Chats {2}Find chats", "Chats", "Find chats", "Rain Haiku"; at the drop point now: the composer\)$/],
      [{ draws: false }, /nothing new on the page since the drop; at the drop point now: the composer\)$/],
    ]) {
      const page = attachingFixture(options);
      const submitted = await submitWithFiles(page, [at('step-1-94f6a638.md')]);
      assert.deepEqual([submitted.status, submitted.sent], ['unknown', false], submitted.detail);
      assert.match(submitted.detail, /the page does not show step-1-94f6a638\.md attached \(0 file inputs; /);
      assert.match(submitted.detail, what);
      assert.equal(page.elements.submit.clicked, 0, 'Send is never pressed');
    }
  });

// Seen 2026-11-29 on f89bdb62: gemini.google.com prevented the drop's default yet drew nothing. Which of the drag's
// events the page prevented tells a page that ignores a drop it did not get from the user (a page-wide guard prevents
// only the drop) from one whose own drop handling ran.
test('a submit whose page does not take or show a dropped file names which drag events the page prevented',
  async () => {
    for (const [options, what] of [
      [{ draws: false, prevented: ['drop'] },
        /the page does not show step-1-0846791f\.md attached \(0 file inputs; defaults prevented: drop; nothing new/],
      [{ draws: false }, /\(0 file inputs; defaults prevented: dragenter, dragover, drop; nothing new/],
      [{ takes: false, prevented: ['dragenter', 'dragover'] },
        /the page took no dropped file \(0 file inputs; defaults prevented: dragenter, dragover\)$/],
      [{ takes: false }, /the page took no dropped file \(0 file inputs; defaults prevented: none\)$/],
    ]) {
      const page = attachingFixture(options);
      const submitted = await submitWithFiles(page, [at('step-1-0846791f.md')]);
      assert.deepEqual([submitted.status, submitted.sent], ['unknown', false], submitted.detail);
      assert.match(submitted.detail, what);
      assert.equal(page.elements.submit.clicked, 0, 'Send is never pressed');
    }
  });

// What the page added but does not render (a style, a script, an element it keeps hidden) is not drawn, by the rule
// every content reader uses (page reading's rendered).
test('a submit whose page does not show a dropped file never names what the page added but does not render',
  async () => {
    const unrendered = (options) => Object.assign(new FakeElement(options), { checkVisibility: () => false });
    const instead = [unrendered({ tagName: 'STYLE', text: '.user-icon[_ngcontent-ng-c1]{border-radius:50%}' }),
      unrendered({ tagName: 'SCRIPT', text: 'window.x=1' }), unrendered({ text: 'A hidden notice' }),
      new FakeElement({ text: 'Open sidebar' })];
    const page = attachingFixture({ draws: false, instead });
    const submitted = await submitWithFiles(page, [at('step-1-0846791f.md')]);
    assert.match(submitted.detail, /new on the page since the drop: "Open sidebar"; /);
  });

// What the composer holds (a draft the page drew there) is the owner's text, not what the page drew for the drop.
test('a submit whose page does not show a dropped file never names what its composer drew since the drop',
  async () => {
    const draft = new FakeElement({ text: 'A draft in the composer' });
    const page = attachingFixture({ draws: false, instead: [draft] });
    page.elements.composer.holds.push(draft);
    const submitted = await submitWithFiles(page, [at('step-1-117d52dc.md')]);
    assert.deepEqual([submitted.status, submitted.sent], ['unknown', false], submitted.detail);
    assert.match(submitted.detail, /nothing new on the page since the drop/);
    assert.doesNotMatch(submitted.detail, /A draft in the composer/);
  });

// Seen 2026-11-30 in kimi.com: Kimi names an attached file by its stem alone (`step-1-0a1b2c3d` for
// step-1-0a1b2c3d.md), on a card beside its editor, and no element shows the whole name.
test('a submit whose page shows a dropped file by its name without its extension takes it as attached', async () => {
  const page = attachingFixture({ shown: (name) => name.replace(/\.[^.]*$/, '') });
  const submitted = await submitWithFiles(page, FILES);
  assert.equal(submitted.status, 'ok', submitted.detail);
  assert.equal(page.elements.submit.clicked, 1);
});

// What the composer holds (the turn's text, a draft, a name the page writes there) never shows a file attached.
test('a submit whose composer holds a dropped file\'s name does not take that file as attached', async () => {
  const page = attachingFixture({ draws: false });
  // The page writes the name into the composer as the drop lands.
  const held = [new FakeElement({ text: 'notes' }), new FakeElement({ text: 'notes.md' })];
  page.elements.composer.holds.push(...held);
  const { drop } = page.environment;
  page.environment.drop = async (...input) => {
    page.elementMap.set('[data-draft]', held);
    return drop(...input);
  };
  const submitted = await submitWithFiles(page, [at('notes.md')]);
  assert.deepEqual([submitted.status, submitted.sent], ['unknown', false], submitted.detail);
  assert.match(submitted.detail, /the page does not show notes\.md attached/);
});

// A page that shows release-notes.md attached does not show notes.md attached: a file is named by its whole name.
test('a submit whose page shows only a file whose name holds another\'s does not take that other as attached',
  async () => {
    const page = attachingFixture({ drawn: ['release-notes.md'] });
    const submitted = await submitWithFiles(page,
      [at('notes.md'), at('release-notes.md')]);
    assert.deepEqual([submitted.status, submitted.sent], ['unknown', false], submitted.detail);
    assert.match(submitted.detail, /the page does not show notes\.md attached/);
    assert.equal(page.elements.submit.clicked, 0, 'Send is never pressed');
  });

test('a submit with no files drops nothing', async () => {
  const page = attachingFixture();
  const prepared = await runContentOperation(request('prepare', { attemptId: 'attempt-1' }), profile, page.environment);
  const submitted = await runContentOperation(request('submit', { attemptId: 'attempt-1', text: 'Go.',
    nativeAttemptAnchor: prepared.value.nativeAttemptAnchor }), profile, page.environment);
  assert.equal(submitted.status, 'ok', submitted.detail);
  assert.equal(page.drops.length, 0);
});
