import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ACCOUNT_OPERATION, readAccountAnswer } from '../extension/account-identify.js';
import { NO_ACCOUNT } from '../extension/protocol-contract.js';
import { PROVIDER_CONTRACTS } from '../extension/provider-contracts.js';
import { FakeElement, fixture, profile } from './content-fixture.js';
import { validateSurfaceContract } from './surface-check.js';

const request = {
  requestId: 'request-identify', operation: ACCOUNT_OPERATION, binding: { providerOrigin: profile.providerOrigin },
  payload: {},
};

/** A menu entry as a provider renders one: its name in a text node of its own. */
function menuEntry(name) {
  const entry = new FakeElement({ text: name });
  entry.childNodes = [{ nodeType: 3, textContent: name }];
  return entry;
}

/** A new-chat page in Chat mode whose model menu opens on a primary press, listing `names`. */
function menuPage(names = ['Latest', 'GPT-5.6 Sol']) {
  const { environment, elementMap } = fixture();
  environment.href = 'https://chatgpt.com/';
  const button = new FakeElement();
  button.dispatchEvent = (event) => {
    button.events.push(event.type);
    if (event.type === 'pointerdown') elementMap.set('[role="menuitemradio"]', names.map(menuEntry));
    return true;
  };
  environment.createPointerEvent = (type) => ({ type, button: 0 });
  environment.wait = async () => {};
  elementMap.set('[data-model-menu]', [button]);
  elementMap.set('[role="menuitemradio"]', []);
  const listProfile = {
    ...profile,
    selection: {
      ...profile.selection,
      model: {
        ...profile.selection.model, prepare: ['[data-model-menu]'], list: { selector: '[role="menuitemradio"]' },
      },
    },
  };
  return { environment, elementMap, button, listProfile };
}

test('the shipped catalog carries one valid surface contract per supported provider origin', () => {
  assert.deepEqual(PROVIDER_CONTRACTS.map(({ providerId }) => providerId),
    ['openai', 'anthropic', 'google', 'xai', 'moonshot', 'zhipu', 'deepseek']);
  const origins = new Set(PROVIDER_CONTRACTS.map(({ contract }) => contract.providerOrigin));
  assert.equal(origins.size, PROVIDER_CONTRACTS.length);
  for (const { contract } of PROVIDER_CONTRACTS) assert.equal(validateSurfaceContract(contract), contract);
});

test('an identify read answers the account a page shows and the models its menu offers in the mode it shows',
  async () => {
    const { environment, button, listProfile } = menuPage();
    assert.deepEqual(await readAccountAnswer(request, listProfile, environment, 28_000), {
      requestId: 'request-identify', operation: ACCOUNT_OPERATION, status: 'ok',
      value: { accountId: 'account-1', models: { chat: ['Latest', 'GPT-5.6 Sol'] } },
    });
    assert.deepEqual(button.events.slice(-2), ['keydown', 'keyup'], 'the menu is closed, and nothing in it is chosen');
    assert.equal(environment.trusted.keys().at(-1), 'Escape');

    // A provider whose pages offer no model menu reads no model.
    assert.deepEqual((await readAccountAnswer(request, profile, environment, 28_000)).value,
      { accountId: 'account-1', models: {} });
  });

// A page's offered models are the page's: however many it lists, and however long a name, none is cut.
test('an identify read answers every model a menu offers, however many and however long each name', async () => {
  const names = [...Array.from({ length: 20 }, (_, index) => `Model ${index + 1}`),
    `A model whose name runs on ${'and on '.repeat(15)}to its end`];
  const { environment, listProfile } = menuPage(names);
  assert.deepEqual((await readAccountAnswer(request, listProfile, environment, 28_000)).value,
    { accountId: 'account-1', models: { chat: names } });
});

test('an identify read whose model menu never lists a model answers that mode unread',
  async () => {
  const { environment, listProfile } = menuPage([]);
  const answer = await readAccountAnswer(request, listProfile, environment, 28_000);
  assert.match(answer.value.models.chat.unread, /^model menu was not read: model menu lists no model/);
});

test('a page that shows no account answers why, and nothing on it is pressed', async () => {
  const { environment, elementMap, button, listProfile } = menuPage();
  elementMap.set('#account', []);
  const answer = await readAccountAnswer(request, listProfile, environment, 28_000);
  assert.equal(answer.status, 'unknown');
  assert.match(answer.detail, /^the page shows no account: /);
  assert.deepEqual(button.events, []);
});

// An identify's reason is what the app records an unread account by, so it is the reason as the page raised it.
test('an account or model menu read that fails in the browser\'s own words answers them whole',
  async () => {
    const thrown = "Failed to execute 'querySelectorAll' on 'Document': '#account' is not a valid selector.";
    const unread = menuPage();
    const { queryAll } = unread.environment;
    unread.environment.queryAll = (selector) => {
      if (selector === '#account') throw new SyntaxError(thrown);
      return queryAll(selector);
    };
    const answer = await readAccountAnswer(request, unread.listProfile, unread.environment, 28_000);
    assert.deepEqual([answer.status, answer.detail], ['unknown', `${NO_ACCOUNT}: ${thrown}`]);

    const pressed = "Cannot read properties of undefined (reading 'pointerdown')";
    const menuless = menuPage();
    menuless.button.dispatchEvent = () => { throw new TypeError(pressed); };
    const read = await readAccountAnswer(request, menuless.listProfile, menuless.environment, 28_000);
    assert.deepEqual(read.value.models, { chat: { unread: `model menu was not read: ${pressed}` } });
  });

/**
 * A page whose account shows only in the menu its account button opens, whose contract declares the marker only a
 * signed-out page draws (`#sign-in`). The page draws its account button, the marker, both or neither.
 */
function signedOutPage({ accountButton = false, marker = true } = {}) {
  const { environment, elementMap, button, listProfile } = menuPage();
  const account = elementMap.get('#account');
  elementMap.set('#account', []);
  const opener = new FakeElement();
  opener.dispatchEvent = (event) => {
    opener.events.push(event.type);
    if (event.type === 'pointerdown') elementMap.set('#account', account);
    return true;
  };
  elementMap.set('#open-account', accountButton ? [opener] : []);
  elementMap.set('#sign-in', marker ? [new FakeElement({ text: 'Log in' })] : []);
  const markedProfile = {
    ...listProfile,
    identity: {
      ...listProfile.identity,
      account: { ...listProfile.identity.account, reveal: '#open-account', signedOut: '#sign-in' },
    },
  };
  return { environment, button, opener, markedProfile };
}

test('a page that shows the signed-out marker its contract declares, and no account, answers signed out at once, ' +
  'pressing nothing', async () => {
  const { environment, button, opener, markedProfile } = signedOutPage();
  // At its deadline, so the read waits for no account button.
  const answer = await readAccountAnswer(request, markedProfile, environment, environment.nowMs());
  assert.deepEqual(answer, {
    requestId: 'request-identify', operation: ACCOUNT_OPERATION, status: 'ok',
    value: { accountId: null, reason: 'the page asks to sign in' },
  });
  assert.deepEqual([opener.events, button.events], [[], []]);
});

test('a page that draws no account and no signed-out marker, as a bot-check page or one still drawing, is unread, ' +
  'never signed out', async () => {
  const { environment, markedProfile } = signedOutPage({ marker: false });
  const answer = await readAccountAnswer(request, markedProfile, environment, environment.nowMs());
  assert.equal(answer.status, 'unknown');
  assert.match(answer.detail, /^the page shows no account: account button must resolve to one element/);

  // A provider whose contract declares no signed-out marker never reads a page as signed out.
  const unmarked = signedOutPage();
  const { signedOut: _marker, ...account } = unmarked.markedProfile.identity.account;
  const plain = { ...unmarked.markedProfile, identity: { ...unmarked.markedProfile.identity, account } };
  const unmarkedAnswer = await readAccountAnswer(request, plain, unmarked.environment, unmarked.environment.nowMs());
  assert.equal(unmarkedAnswer.status, 'unknown');
  assert.match(unmarkedAnswer.detail, /^the page shows no account: /);
});

test('a page that draws its account, or the account button that shows it, is never read signed out, whatever ' +
  'marker it also draws', async () => {
  const { environment, opener, markedProfile } = signedOutPage({ accountButton: true });
  const answer = await readAccountAnswer(request, markedProfile, environment, 28_000);
  assert.equal(answer.status, 'ok', answer.detail);
  assert.equal(answer.value.accountId, 'account-1');
  assert.ok(opener.events.includes('pointerdown'), 'the account is read through its button');

  const { reveal: _reveal, ...account } = markedProfile.identity.account;
  const drawnProfile = { ...markedProfile, identity: { ...markedProfile.identity, account } };
  const { environment: page, elementMap } = menuPage();
  elementMap.set('#sign-in', [new FakeElement({ text: 'Log in' })]);
  assert.equal((await readAccountAnswer(request, drawnProfile, page, 28_000)).value.accountId, 'account-1');
});

test('a signed-out marker the page holds but does not render says nothing', async () => {
  const { environment, markedProfile } = signedOutPage();
  const kept = new FakeElement({ text: 'Log in' });
  kept.checkVisibility = () => false;
  environment.queryAll = ((queryAll) => (selector) => selector === '#sign-in' ? [kept] : queryAll(selector))(
    environment.queryAll);
  const answer = await readAccountAnswer(request, markedProfile, environment, environment.nowMs());
  assert.equal(answer.status, 'unknown');
  assert.match(answer.detail, /^the page shows no account: /);
});

test('a hidden page is unread even where it draws the signed-out marker', async () => {
  const { environment, opener, markedProfile } = signedOutPage();
  environment.visibilityState = 'hidden';
  const answer = await readAccountAnswer(request, markedProfile, environment, 28_000);
  assert.equal(answer.status, 'unknown');
  assert.match(answer.detail, /^the page shows no account: page is hidden/);
  assert.deepEqual(opener.events, []);
});

test('a page is read once the browser shows it', async () => {
  const { environment } = menuPage();
  // Like a page in a tab its window has just made active: it reads as hidden until a moment later.
  environment.visibilityState = 'hidden';
  environment.wait = async () => { environment.visibilityState = 'visible'; };
  const queryAll = environment.queryAll;
  environment.queryAll = (selector) => environment.visibilityState === 'hidden' ? [] : queryAll(selector);
  assert.deepEqual((await readAccountAnswer(request, profile, environment, undefined)).value,
    { accountId: 'account-1', models: {} });
});

// The worker lays a page out at the work area's width as it sends the message (background-tab.js): the page reads the
// new width at once, but lays out again only in its next frame, after its resize event (real Chrome, 2026-11-26: the
// narrow layout still drawn after a task, the wide one after an animation frame, 8 of 8 each).
test('a page laid out again at a new width is read once it has drawn its next frame', async () => {
  const { environment } = menuPage();
  let framed = false;
  environment.nextFrame = async () => { framed = true; };
  const queryAll = environment.queryAll;
  environment.queryAll = (selector) => framed ? queryAll(selector) : [];
  assert.deepEqual((await readAccountAnswer(request, profile, environment, undefined)).value,
    { accountId: 'account-1', models: {} });
});

test('every wait of an identify read ends by the deadline the worker set', async () => {
  const { environment, listProfile } = menuPage([]);
  const waits = [];
  environment.wait = async (ms) => { waits.push(ms); };
  // The menu lists nothing; with the deadline already reached, the read waits no longer for it: it reads the page as
  // it is, and any wait it makes is none.
  const answer = await readAccountAnswer(request, listProfile, environment, environment.nowMs());
  assert.equal(answer.status, 'ok');
  assert.ok(waits.every((ms) => ms === 0), JSON.stringify(waits));

  // With 100 ms left, less than one poll, the read still waits for the menu, each wait cut to the time left, and its
  // clock never passes the deadline.
  let now = 5_000;
  const capped = [];
  environment.nowMs = () => now;
  environment.wait = async (ms) => { capped.push(ms); now += ms; };
  assert.equal((await readAccountAnswer(request, listProfile, environment, now + 100)).status, 'ok');
  assert.ok(capped.some((ms) => ms > 0) && capped.every((ms) => ms <= 100), JSON.stringify(capped));
  assert.ok(now <= 5_100, `the clock read ${now}`);

  const unbounded = [];
  environment.wait = async (ms) => { unbounded.push(ms); };
  await readAccountAnswer(request, listProfile, environment, undefined);
  assert.ok(unbounded.some((ms) => ms > 0), 'without a deadline the menu has its polls');
});

// Account discovery has its own page entry but must obey the same usable-page precondition as turn operations.
test('an identify page that stays hidden is refused before its account or model menu is pressed', async () => {
  for (const visibility of ['visible', 'hidden']) {
    const { environment, elementMap, button, listProfile } = menuPage();
    environment.visibilityState = visibility;
    const account = elementMap.get('#account');
    elementMap.set('#account', []);
    const accountButton = new FakeElement();
    accountButton.dispatchEvent = (event) => {
      accountButton.events.push(event.type);
      if (event.type === 'pointerdown') elementMap.set('#account', account);
      return true;
    };
    elementMap.set('#open-account', [accountButton]);
    const menuProfile = {
      ...listProfile,
      identity: { ...listProfile.identity, account: { ...listProfile.identity.account, reveal: '#open-account' } },
    };
    const answer = await readAccountAnswer(request, menuProfile, environment, 28_000);
    if (visibility === 'visible') {
      assert.equal(answer.status, 'ok', answer.detail);
      assert.deepEqual(answer.value, { accountId: 'account-1', models: { chat: ['Latest', 'GPT-5.6 Sol'] } });
      assert.ok(accountButton.events.includes('pointerdown'), 'the account reveal fixture responds to its press');
      assert.ok(button.events.includes('pointerdown'), 'the model menu fixture responds to its press');
    } else {
      assert.equal(answer.status, 'unknown');
      assert.match(answer.detail, /hidden/);
      assert.equal(answer.value, undefined);
      assert.deepEqual(accountButton.events, [], 'the hidden-page gate precedes account reveal');
      assert.deepEqual(button.events, [], 'the model menu is not opened while hidden');
    }
  }
});
