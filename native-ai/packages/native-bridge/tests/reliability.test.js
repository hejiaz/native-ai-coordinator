import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { executeContentOperation, runContentOperation } from '../extension/content-operations.js';
import { PROVIDER_CONTRACTS } from '../extension/provider-contracts.js';
import { resolveSurfaceProfile } from '../extension/surface-contract.js';
import { binding, fixture, holdText, profile as fixtureProfile } from './content-fixture.js';
import { pageEnvironment } from './page-environment.js';

// A page is pressed the way its account-holder presses it, and only where it is sure what it presses (owner,
// 2026-11-23): a control is known by its accessible name, exactly; a press is trusted input the worker sends to the
// one tab it owns, at a point the page draws that control at; a menu is opened by what it shows; a temporary popup is
// closed only by its own one close control, and only once the page is the exact one; and every failure says at which
// stage it stopped and whether anything was sent. None of this is provider-specific: a provider's layout, its models
// and its popups may change, and the page still either works or fails by name, never pressing a wrong element.

const contract = (providerId) => PROVIDER_CONTRACTS.find((entry) => entry.providerId === providerId).contract;
const pagePress = () => import('../extension/page-press.js');

/** A page whose waits move its clock (and draw what a page draws later), ending by the operation's deadline. */
function clocked(environment, { startMs = 1_000, deadlineInMs = 27_000 } = {}) {
  let nowMs = startMs;
  const due = [];
  Object.assign(environment, {
    nowMs: () => nowMs,
    deadlineMs: startMs + deadlineInMs,
    wait: async (ms) => {
      nowMs += Math.max(ms, 1);
      for (const entry of due.filter(({ at }) => at <= nowMs)) {
        due.splice(due.indexOf(entry), 1);
        entry.draw();
      }
    },
  });
  return {
    document: environment.documentElement.ownerDocument,
    /** Draws `draw` once the page's clock reaches `afterMs` from now. */
    later: (afterMs, draw) => due.push({ at: nowMs + afterMs, draw }),
    now: () => nowMs,
  };
}

function page(html, href = 'https://chatgpt.com/') {
  const environment = pageEnvironment(`<html><body>${html}</body></html>`, href);
  return { environment, ...clocked(environment), trusted: environment.trusted };
}

const stageOf = (stage) => (error) => {
  assert.equal(error.stage, stage, `${error.message} (stage ${error.stage})`);
  return true;
};

// B1. A control's name is its accessible name, computed as a browser computes it, and matched whole.

test('a control\'s accessible name comes from its labelling element, its label, its title or alt, then its text', () => {
  const { environment } = page(
    '<span id="caption">Send message</span><button id="a" aria-labelledby="caption" aria-label="Go">→</button>' +
    '<button id="b" aria-label="Attach">📎 Files</button>' +
    '<label for="c">Search the web</label><input id="c" type="checkbox">' +
    '<label><input id="d" type="checkbox"> Deep think</label>' +
    '<button id="e" title="Close"></button>' +
    '<button id="f"><img alt="Stop"></button>' +
    '<button id="g"><span aria-hidden="true">✦</span> Gemini <b>3 Pro</b></button>');
  return import('../extension/page-reading.js').then(({ accessibleName }) => {
    const named = (id) => accessibleName(environment.queryAll(`#${id}`)[0]);
    assert.equal(named('a'), 'Send message', 'aria-labelledby comes first');
    assert.equal(named('b'), 'Attach', 'then aria-label');
    assert.equal(named('c'), 'Search the web', 'then a label naming it');
    assert.equal(named('d'), 'Deep think', 'or holding it');
    assert.equal(named('e'), 'Close', 'then its title');
    assert.equal(named('f'), 'Stop', 'an image names it by its alt');
    assert.equal(named('g'), 'Gemini 3 Pro', 'and text hidden from assistive technology is no part of its name');
  });
});

test('a named control is never found by part of its name: a longer name is another control', async () => {
  const { resolveTarget } = await import('../extension/page-reading.js');
  const { environment } = page('<div role="menuitemradio">GPT-5.5 Pro</div><div role="menuitemradio">Latest</div>');
  assert.throws(() => resolveTarget({ selector: '[role="menuitemradio"]', accessibleName: 'GPT-5.5' }, environment,
    'model option'), /model option must resolve to one element \(page shows 0; candidates: "GPT-5\.5 Pro", "Latest"\)/);
});

test('two controls of one name are ambiguous, and the failure lists what the page offered', async () => {
  const { resolveTarget } = await import('../extension/page-reading.js');
  const { environment } = page('<button>Tools</button><button>Tools</button><button>Help</button>');
  assert.throws(() => resolveTarget({ selector: 'button', accessibleName: 'tools' }, environment, 'tools button'),
    /tools button must resolve to one element \(page shows 2; candidates: "Tools", "Tools", "Help"\)/);
});

// B3. A press is the worker's trusted input at the point the page draws its control, after the page shows it can take
// one, and a press that changes nothing is a failure of its own.

test('a control is pressed by trusted input at its own point, once, and the page fires no event of its own', async () => {
  const { pressTarget } = await pagePress();
  const { environment, document, trusted } = page('<button aria-label="Open menu"></button><div data-menu></div>');
  const button = document.querySelector('button');
  button.addEventListener('click', () => { document.querySelector('[data-menu]').innerHTML = '<div role="menu"></div>'; });
  const pressed = await pressTarget({ selector: 'button', accessibleName: 'Open menu' }, environment, 'menu button',
    { effect: () => environment.queryAll('[role="menu"]').length === 1 });
  assert.equal(pressed, button);
  assert.deepEqual(trusted.pressed(), [button], 'one press, and it reached the button');
  const [{ x, y }] = trusted.inputs;
  const rect = environment.rectOf(button);
  assert.ok(x > rect.left && x < rect.right && y > rect.top && y < rect.bottom, 'at a point inside the control');
  assert.deepEqual(trusted.synthetic, [], 'the content script dispatched no event itself');
});

// Seen 2026-12-05 on ChatGPT, Gemini, Kimi and GLM: a file card's remove control takes no pointer (or is hidden) until
// the card is under the pointer, so a hit test at the control's point finds the card holding it. A person moves the
// pointer there first; the press hovers at that point once, then aims again. A holder that still covers it fails as
// covered, after that one hover.
test('a control its page draws only under the pointer is hovered at its point, then pressed; one that stays covered ' +
  'fails after one hover', async () => {
    const { pressTarget } = await pagePress();
    for (const reveals of [true, false]) {
      const { environment, trusted } = page('<div class="card"><span>notes.md</span>' +
        '<button aria-label="Remove notes.md"></button></div>');
      const [card] = environment.queryAll('.card');
      const [remove] = environment.queryAll('button');
      let hovered = false;
      card.addEventListener('mouseover', () => { hovered = reveals; });
      const hitTest = environment.elementFromPoint;
      environment.elementFromPoint = (x, y) => {
        const hit = hitTest(x, y);
        return !hovered && hit && remove.contains(hit) ? card : hit;
      };
      remove.addEventListener('click', () => card.remove());
      const pressing = pressTarget(remove, environment, "a file's remove control", { effect: () => !card.isConnected });
      if (reveals) {
        assert.equal(await pressing, remove);
        assert.deepEqual(trusted.inputs.map(({ kind, target }) => [kind, target]),
          [['hover', card], ['press', remove]], 'one hover over the card, then one press that reached the control');
        const rect = environment.rectOf(remove);
        assert.ok(trusted.inputs.every(({ x, y }) => x > rect.left && x < rect.right && y > rect.top && y < rect.bottom),
          'both at a point inside the control');
      } else {
        await assert.rejects(pressing, stageOf('obstructed:unknown'));
        assert.deepEqual(trusted.inputs.map(({ kind }) => kind), ['hover'], 'nothing is pressed on what covers it');
      }
      assert.deepEqual(trusted.synthetic, []);
    }
  });

for (const [name, markup] of [
  ['disabled', '<button aria-label="Send" disabled></button>'],
  ['marked disabled', '<div role="button" aria-label="Send" aria-disabled="true"></div>'],
  ['inert', '<div inert><button aria-label="Send"></button></div>'],
]) {
  test(`a ${name} control is not pressed: the press fails at its actionable stage`, async () => {
    const { pressTarget } = await pagePress();
    const { environment, trusted } = page(markup);
    await assert.rejects(pressTarget({ selector: 'button, [role="button"]', accessibleName: 'Send' }, environment,
      'send control', { effect: () => false }), stageOf('actionable'));
    assert.deepEqual(trusted.inputs, []);
  });
}

// A control drawn inside the pressable element holding it (an icon or a label the page lets presses pass through) is
// reached by a press its holder takes: the pre-press measure and the press as it arrives read that by one rule.
test('a control inside the button that takes its presses is pressed through that button, once', async () => {
  const { pressTarget } = await pagePress();
  const { environment, document, trusted } = page('<button><span>Open menu</span></button>');
  const button = document.querySelector('button');
  const label = document.querySelector('span');
  const hitTest = environment.elementFromPoint;
  environment.elementFromPoint = (x, y) => {
    const hit = hitTest(x, y);
    return hit === label ? button : hit;
  };
  button.addEventListener('click', () => { button.setAttribute('aria-expanded', 'true'); });
  await pressTarget({ selector: 'button span', accessibleName: 'Open menu' }, environment, 'menu button',
    { effect: () => button.getAttribute('aria-expanded') === 'true' });
  assert.deepEqual(trusted.pressed(), [button], 'one press, taken by the button holding the control');
});

test('a control still moving between two frames is not pressed', async () => {
  const { pressTarget } = await pagePress();
  const { environment, trusted } = page('<button aria-label="Send"></button>');
  let left = 0;
  environment.rectOf = () => {
    left += 40;
    return { left, top: 0, right: left + 8, bottom: 8, x: left, y: 0, width: 8, height: 8 };
  };
  await assert.rejects(pressTarget({ selector: 'button', accessibleName: 'Send' }, environment, 'send control',
    { effect: () => false }), stageOf('actionable'));
  assert.deepEqual(trusted.inputs, []);
});

test('a press the page does not take fails as press_no_effect, and every press reached the control', async () => {
  const { pressTarget } = await pagePress();
  const { environment, document, trusted } = page('<button aria-label="Open menu"></button>');
  environment.deadlineMs = environment.nowMs() + 3_000;
  await assert.rejects(pressTarget({ selector: 'button', accessibleName: 'Open menu' }, environment, 'menu button',
    { effect: () => false }), stageOf('press_no_effect'));
  assert.ok(trusted.pressed().length >= 1);
  assert.ok(trusted.pressed().every((element) => element === document.querySelector('button')));
});

// Past the deadline the worker reads the answer for a short margin only: a press that waits for the worker's input
// is not begun then. A press made at once (a submit's Send, which waits for nothing) still is; content-operations.test
// pins that a submit at its deadline still writes once and presses Send once.
test('no press that waits for the worker is begun once the operation is out of time', async () => {
  const { pressTarget } = await pagePress();
  const { environment, trusted } = page('<button aria-label="Send"></button>');
  environment.deadlineMs = environment.nowMs();
  await assert.rejects(pressTarget({ selector: 'button', accessibleName: 'Send' }, environment, 'send control',
    { effect: () => false }), /send control was not pressed: the operation is out of time/);
  assert.deepEqual(trusted.inputs, []);
});

test('no hover and no key that wait for the worker begin once the operation is out of time, nor a press whose time ' +
  'ran out while its control was measured', async () => {
  const { hoverOver, pressTarget, sendKey } = await pagePress();
  const late = page('<button aria-label="More models"></button>');
  late.environment.deadlineMs = late.environment.nowMs();
  await assert.rejects(hoverOver(late.document.querySelector('button'), late.environment, 'more models entry'),
    /more models entry was not pressed: the operation is out of time/);
  await assert.rejects(sendKey(late.environment, 'ArrowRight'), /the ArrowRight key was not pressed: the operation is out of time/);
  assert.deepEqual(late.trusted.inputs, []);

  // Time left when the press begins, none once the control is drawn still: the input is not sent.
  const measured = page('<button aria-label="Send"></button>');
  measured.environment.deadlineMs = measured.environment.nowMs() + 10;
  const nextFrame = measured.environment.nextFrame;
  measured.environment.nextFrame = async () => { await measured.environment.wait(20); return nextFrame?.(); };
  await assert.rejects(pressTarget({ selector: 'button', accessibleName: 'Send' }, measured.environment, 'send control'),
    /send control was not pressed: the operation is out of time/);
  assert.deepEqual(measured.trusted.inputs, []);
});

// B4. Something drawn over the control is read only when the press's hit test finds it, and only after the page check.
// A temporary popup is closed by its own one close control; a sign-in, or anything that is no popup, stops the press,
// pressing nothing.

function covered(html, cover) {
  const opened = page(`<button aria-label="Send"></button><div data-sent hidden></div>${html}`);
  const { document, environment, trusted } = opened;
  const send = document.querySelector('button[aria-label="Send"]');
  send.addEventListener('click', () => { document.querySelector('[data-sent]').hidden = false; });
  trusted.cover(send, document.querySelector(cover));
  const press = async () => (await pagePress()).pressTarget({ selector: 'button', accessibleName: 'Send' },
    environment, 'send control', { effect: () => !document.querySelector('[data-sent]').hidden });
  return { ...opened, send, press };
}

/** What each press reached, by name (an icon-only button by its data-icon mark), never the element itself. */
const pressedNames = (trusted) => trusted.pressed().map((element) => !element ? 'nothing'
  : element.hasAttribute?.('data-icon') ? 'icon' : element.getAttribute?.('aria-label') ?? element.textContent.trim());

for (const [kind, html, close] of [
  ['promo popover', '<div role="dialog" data-over><h2>New: Canvas</h2><p>Write and code together.</p>' +
    '<button>Learn more</button><button>Got it</button></div>', 'Got it'],
  ['modal dialog with a close control', '<div role="dialog" aria-modal="true" data-over><h2>Share link</h2>' +
    '<button>Copy link</button><button aria-label="Close">×</button></div>', 'Close'],
  // A promo offering an upgrade, a plan or credits asks nothing of the account-holder: it is declined and closed like
  // any promo. Only a dialog asking to sign in, authorize or handle payment details is theirs to answer.
  ['promo offering an upgrade', '<div role="dialog" data-over><h2>Unlock more</h2><button>Upgrade</button>' +
    '<button>Not now</button></div>', 'Not now'],
  ['promo asking to subscribe', '<div role="dialog" data-over><h2>Get Pro</h2><button>Subscribe</button>' +
    '<button aria-label="Close"></button></div>', 'Close'],
  ['promo asking to pay for more', '<div role="dialog" data-over><h2>Finish setting up</h2><button>Pay now</button>' +
    '<button>Maybe later</button></div>', 'Maybe later'],
  ['promo going to checkout', '<div role="dialog" data-over><h2>Your plan</h2><button>Go to checkout</button>' +
    '<button>Not now</button></div>', 'Not now'],
  ['promo offering credits', '<div role="dialog" data-over><h2>Out of credits</h2>' +
    '<button>Purchase credits</button><button>Not now</button></div>', 'Not now'],
  // Grok's cookie notice, as its failure text named it on 2026-12-05 and 2026-12-06 (no capture of its markup is kept):
  // a dialog "Cookie notice" whose close control is named for the popup, "Dismiss cookie notice", beside three consent
  // choices, which stay the account-holder's.
  ['cookie notice whose close control names it', '<div role="dialog" aria-label="Cookie notice" data-over>' +
    '<p>We use cookies.</p><button aria-label="Dismiss cookie notice">×</button><button>Cookies Settings</button>' +
    '<button>Reject All</button><button>Accept All Cookies</button></div>', 'Dismiss cookie notice'],
  ['modal cookie notice whose close control names it', '<div role="dialog" aria-modal="true" ' +
    'aria-label="Cookie notice" data-over><p>We use cookies.</p><button aria-label="Dismiss cookie notice">×</button>' +
    '<button>Cookies Settings</button><button>Reject All</button><button>Accept All Cookies</button></div>',
  'Dismiss cookie notice'],
]) {
  test(`a ${kind} drawn over the control is closed by its one close control, and then the control is pressed`,
    async () => {
      const { press, document, trusted } = covered(html, '[data-over]');
      const over = document.querySelector('[data-over]');
      const closer = [...over.querySelectorAll('button')].find((button) =>
        (button.getAttribute('aria-label') ?? button.textContent) === close);
      closer.addEventListener('click', () => over.remove());
      await press();
      assert.deepEqual(pressedNames(trusted), [close, 'Send'], 'its close control, then the control');
      assert.equal(trusted.synthetic.length, 0);
    });
}

// What a press reaches is decided by Chrome as the press arrives, a message hop after the page measured its
// point: a popup drawn in that gap takes nothing from it. The press is stopped where it arrives, the point measured
// again, the popup closed by its own close control, and the control pressed.

test('a popup drawn after the press was measured and before it arrived takes nothing from it: the popup is closed, ' +
  'then the control pressed', async () => {
  const { environment, document, trusted } = page('<button aria-label="Send"></button><div data-sent hidden></div>');
  const send = document.querySelector('button[aria-label="Send"]');
  send.addEventListener('click', () => { document.querySelector('[data-sent]').hidden = false; });
  const deliver = environment.press;
  let drawn = false;
  let reachedPopup = 0;
  environment.press = (point, options) => {
    if (!drawn) {
      drawn = true;
      document.body.insertAdjacentHTML('beforeend',
        '<div role="dialog" data-over><h2>New: Canvas</h2><button>Got it</button></div>');
      const over = document.querySelector('[data-over]');
      over.addEventListener('pointerdown', (event) => { if (event.target === over) reachedPopup += 1; });
      over.querySelector('button').addEventListener('click', () => over.remove());
      trusted.cover(send, over);
    }
    return deliver(point, options);
  };
  await (await pagePress()).pressTarget({ selector: 'button', accessibleName: 'Send' }, environment, 'send control',
    { effect: () => !document.querySelector('[data-sent]').hidden });
  assert.equal(reachedPopup, 0, 'the popup took nothing from the press meant for the control');
  assert.deepEqual(pressedNames(trusted).slice(1), ['Got it', 'Send'], 'its close control, then the control');
  assert.equal(trusted.synthetic.length, 0);
});

test('a popup drawn over a popup\'s close control as it is pressed takes nothing from it, and the press fails saying so',
  async () => {
    const { environment, document, trusted } = page('<button aria-label="Send"></button>' +
      '<div role="dialog" data-first><h2>New: Canvas</h2><button>Not now</button></div>');
    const send = document.querySelector('button[aria-label="Send"]');
    const first = document.querySelector('[data-first]');
    const close = first.querySelector('button');
    trusted.cover(send, first);
    let closed = 0;
    close.addEventListener('click', () => { closed += 1; });
    const deliver = environment.press;
    environment.press = (point, options) => {
      if (trusted.inputs.length === 0) {
        document.body.insertAdjacentHTML('beforeend', '<div role="dialog" data-second><h2>Tips</h2></div>');
        trusted.cover(close, document.querySelector('[data-second]'));
      }
      return deliver(point, options);
    };
    await assert.rejects((await pagePress()).pressTarget({ selector: 'button', accessibleName: 'Send' }, environment,
      'send control', { effect: () => false }), (error) => {
      assert.equal(error.stage, 'obstructed:unknown');
      assert.match(error.message, /drawn there after the press was measured; the page took nothing from the press/);
      return true;
    });
    assert.equal(closed, 0, 'the close control took nothing');
    assert.equal(trusted.pressed().length, 1, 'one press, stopped as it arrived');
    assert.ok(trusted.pressed()[0] === document.querySelector('[data-second]'), 'it arrived at the popup drawn there');
  });

// A popup that is not a sign-in, authorization or payment dialog and has no one close control by name is sent Escape
// (nothing has been sent, and Escape changes nothing the account-holder made), and the point is measured again; one
// still drawn whose only unnamed control is one icon-only button is closed by it. Anything still over the control then
// stops the press at obstructed:unknown, a fault of the harness that made nothing (owner, 2026-11-24). A button that
// answers the popup (OK, Skip) is no close control, nor is anything but a close, dismiss or × control on a modal
// dialog; a page's own region or status line (a panel, a toast) is no popup, and nothing of it is pressed.

test('a modal promo with two buttons and no close control is closed by Escape, and then the control is pressed',
  async () => {
    const { press, document, trusted } = covered('<div role="dialog" aria-modal="true" data-over>' +
      '<h2>What\'s new</h2><p>Projects now share files.</p><button>Learn more</button><button>Try it</button></div>',
    '[data-over]');
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') document.querySelector('[data-over]')?.remove();
    });
    await press();
    assert.deepEqual(trusted.keys(), ['Escape'], 'Escape, once');
    assert.deepEqual(pressedNames(trusted), ['Send'], 'no button of the promo was pressed, only the control');
    assert.equal(trusted.synthetic.length, 0);
  });

// A popup's sole icon-only button is pressed only where a close control sits, its top-right corner: drawn inside the
// popup, its centre in the right third of the popup's width and the top third of its height (at least 48 px each way,
// at most half the popup). Elsewhere (a carousel's arrow, a "next" button at the bottom, outside the popup, or in a
// popup that draws no box of its own) it is refused as unknown (owner, 2026-11-24).
const BOX = { left: 1_000, top: 100, width: 400, height: 300 };
const SMALL = { left: 1_000, top: 100, width: 60, height: 60 };
const SHORT = { left: 1_000, top: 100, width: 400, height: 90 };
const icon = (left, top) => ({ left, top, width: 24, height: 24 });
const ICON_LAYOUTS = {
  'top-right corner': [BOX, icon(1_368, 108)],
  'top-right corner, in a popup 60 px square': [SMALL, icon(1_032, 104)],
  'right end, centred on its height, in a popup 90 px high': [SHORT, icon(1_368, 131)],
  'bottom-left corner': [BOX, icon(1_008, 368)],
  'top-left corner': [BOX, icon(1_008, 108)],
  'bottom-right corner': [BOX, icon(1_368, 368)],
  'bottom-left corner, in a popup 60 px square': [SMALL, icon(1_004, 132)],
  'place outside the popup, beyond its top-right corner': [{ left: 1_000, top: 300, width: 300, height: 300 },
    icon(2_000, 100)],
  'top-right place, in a popup that draws no box of its own': [{ left: 1_000, top: 100, width: 0, height: 0 },
    icon(990, 110)],
};

/** A popup over the control whose one unnamed button, an icon, is laid out as `layout` says; Escape leaves it drawn. */
function iconPopup(layout) {
  const opened = covered('<div role="dialog" data-over><h2>Meet Canvas</h2><button>Learn more</button>' +
    '<button data-icon><svg viewBox="0 0 12 12"><path d="M0 0L12 12"></path></svg></button></div>', '[data-over]');
  const { document, trusted } = opened;
  const [box, at] = ICON_LAYOUTS[layout];
  trusted.place(document.querySelector('[data-over]'), box);
  trusted.place(document.querySelector('[data-icon]'), at);
  document.querySelector('[data-icon]').addEventListener('click', () => document.querySelector('[data-over]').remove());
  return opened;
}

for (const layout of ['top-right corner', 'top-right corner, in a popup 60 px square',
  'right end, centred on its height, in a popup 90 px high']) {
  test(`a popup Escape leaves drawn, whose only unnamed control is one icon-only button at its ${layout}, is closed ` +
    'by that button', async () => {
    const { press, trusted } = iconPopup(layout);
    await press();
    assert.deepEqual(trusted.keys(), ['Escape'], 'Escape first, which this popup ignores');
    assert.deepEqual(pressedNames(trusted), ['icon', 'Send'], 'its one icon-only button, then the control');
    assert.equal(trusted.synthetic.length, 0);
  });
}

for (const layout of ['bottom-left corner', 'top-left corner', 'bottom-right corner',
  'bottom-left corner, in a popup 60 px square', 'place outside the popup, beyond its top-right corner',
  'top-right place, in a popup that draws no box of its own']) {
  test(`a popup Escape leaves drawn, whose one icon-only button sits at its ${layout}, is not closed: nothing ` +
    'pressed, obstructed:unknown', async () => {
    const { press, trusted } = iconPopup(layout);
    await assert.rejects(press(), (error) => stageOf('obstructed:unknown')(error) &&
      /icon-only button not in its top-right corner/.test(error.message));
    assert.deepEqual(trusted.keys(), ['Escape'], 'Escape, which this popup ignores');
    assert.deepEqual(pressedNames(trusted), [], 'neither its icon nor the control was pressed');
  });
}

for (const [kind, html, stage, keys] of [
  ['sign-in dialog', '<div role="dialog" aria-modal="true" data-over><h2>Log in to continue</h2>' +
    '<input type="password"><button>Log in</button><button aria-label="Close"></button></div>', 'obstructed:auth', []],
  ['popup with two icon-only buttons', '<div role="dialog" data-over><h2>New voices</h2>' +
    '<button><svg viewBox="0 0 12 12"></svg></button><button><img src="x.png" alt=""></button></div>',
  'obstructed:unknown', ['Escape']],
  ['dialog that asks a choice', '<div role="dialog" aria-modal="true" data-over><h2>Choose a workspace</h2>' +
    '<button>Personal</button><button>Team</button></div>', 'obstructed:unknown', ['Escape']],
  ['popup with two close controls', '<div role="dialog" data-over><button aria-label="Close"></button>' +
    '<button>Not now</button></div>', 'obstructed:unknown', ['Escape']],
  ['modal "Welcome back" whose buttons ask to log in or sign up', '<div role="dialog" aria-modal="true" data-over>' +
    '<h2>Welcome back</h2><button>Log in</button><button>Sign up</button></div>', 'obstructed:auth', []],
  ['dialog asking to update billing', '<div role="dialog" data-over><h2>Update your billing details</h2>' +
    '<button>Update payment method</button><button>Not now</button></div>', 'obstructed:auth', []],
  ['plain element', '<div data-over class="sticky-header">Header</div>', 'obstructed:unknown', []],
  ['modal "Delete this chat?" asking Cancel or OK', '<div role="dialog" aria-modal="true" data-over>' +
    '<h2>Delete this chat?</h2><button>Cancel</button><button>OK</button></div>', 'obstructed:unknown', ['Escape']],
  ['modal dialog whose one decline is "Got it"', '<div role="dialog" aria-modal="true" data-over>' +
    '<h2>Turn on memory?</h2><button>Got it</button></div>', 'obstructed:unknown', ['Escape']],
  ['popup asking to skip a tour', '<div role="dialog" data-over><h2>Take the tour</h2><button>Skip</button></div>',
    'obstructed:unknown', ['Escape']],
  ['region "Artifact panel" with Close and Copy', '<div role="region" aria-label="Artifact panel" data-over>' +
    '<button>Copy</button><button aria-label="Close">×</button></div>', 'obstructed:unknown', []],
  ['toast with a dismiss control', '<div role="status" data-over>Saved. <button aria-label="Dismiss"></button></div>',
    'obstructed:unknown', []],
  ['cookie region with a close control', '<div role="region" aria-label="Cookies" data-over>We use cookies.' +
    '<button aria-label="Close">×</button></div>', 'obstructed:unknown', []],
  // A close word naming something other than the popup itself is no close control of it.
  ['modal dialog whose one "Dismiss" names something else', '<div role="dialog" aria-modal="true" ' +
    'aria-label="Edit message" data-over><button>Dismiss changes</button><button>Save</button></div>',
  'obstructed:unknown', ['Escape']],
  // Nor is a choice that names the popup: only a close word before its title closes it.
  ['modal dialog "Memory" whose one control naming it is a choice', '<div role="dialog" aria-modal="true" ' +
    'aria-label="Memory" data-over><button>Turn on memory</button><button>Learn more</button></div>',
  'obstructed:unknown', ['Escape']],
  // Only "dismiss" before the title closes it: "Close account" on "Account" would close the account itself, and "X
  // Premium" names a product, not a close control.
  ['modal dialog "Account" whose one control naming it closes the account', '<div role="dialog" aria-modal="true" ' +
    'aria-label="Account" data-over><button>Close account</button><button>Cancel</button></div>',
  'obstructed:unknown', ['Escape']],
  ['modal dialog "Premium" whose one control naming it is "X Premium"', '<div role="dialog" aria-modal="true" ' +
    'aria-label="Premium" data-over><button>X Premium</button><button>Not now</button></div>',
  'obstructed:unknown', ['Escape']],
]) {
  test(`a ${kind} drawn over the control stops the press at ${stage}, pressing nothing${
    keys.length ? ' once Escape left it drawn' : ' and sending no key'}`, async () => {
    const { press, trusted } = covered(html, '[data-over]');
    await assert.rejects(press(), stageOf(stage));
    assert.deepEqual(pressedNames(trusted), [], 'nothing pressed, not even a button of the popup');
    assert.deepEqual(trusted.keys(), keys);
  });
}

// What covers a control in no popup is named with its layer: the outermost element holding it but not the control,
// how that layer is drawn, what it is a child of, and its buttons. So a recurrence of the 2026-11-27 sweep's covers
// (GLM's announcement, an export panel over DeepSeek's Send, both read as a bare div) tells an unmarked modal drawn
// fixed from a panel in the page's flow, and the page's own layer from one put beside it. Failure text only.
test('a control covered by an element in no popup names that element\'s layer, how it is drawn, and its buttons',
  async () => {
    const fixedLayer = laidOut(covered('<div style="position:fixed" data-layer><div data-over><h2>GLM-5.4 ' +
      'Launches</h2><p>Featuring a new model.</p><button><svg viewBox="0 0 12 12"></svg></button>' +
      '<button>Try it</button></div></div>', '[data-over]'));
    await assert.rejects(fixedLayer.press(), (error) => stageOf('obstructed:unknown')(error) &&
      /send control is covered by div "GLM-5.4 LaunchesFeaturing a new model\.Try it" \(its layer: div drawn fixed, a child of body; buttons: an icon-only button, "Try it"\)$/
        .test(error.message));

    const inFlow = laidOut(covered('<section><div data-over>Export Markdown<button>to PDF</button>' +
      '<button>⚙</button></div></section>', '[data-over]'));
    await assert.rejects(inFlow.press(), (error) => stageOf('obstructed:unknown')(error) &&
      /\(its layer: section in the page's flow, a child of body; buttons: "to PDF", an icon-only button\)$/
        .test(error.message));
    assert.deepEqual([inFlow.trusted.keys(), pressedNames(inFlow.trusted)], [[], []], 'nothing is sent or pressed');
  });

// A layer the page pins over everything (drawn fixed, a child of body, holding neither the control, an editor nor the
// turns) with one close control of a close name is a popup however it is marked: closed by that control, as a modal
// is, never by Escape or an icon (as GLM's "GLM-5.4 Launches" announcement was, 2026-11-28). A layer in a shadow
// root (another extension's toolbar) or one with no single close control is still never touched, and fails naming it.
const announcement = (extra = '') => '<div style="position:fixed" data-layer><div data-over><h2>GLM-5.4 Launches</h2>' +
  `<p>Featuring a new model.</p><button>Close</button><button aria-label="Page 1 of 2"></button>${extra}` +
  '<button>Next</button></div></div>';

test('an unmarked layer pinned over the page with one Close is closed by it, then the control is pressed', async () => {
  const opened = laidOut(covered(announcement(), '[data-over]'));
  opened.document.querySelector('[data-layer] button').addEventListener('click', () =>
    opened.document.querySelector('[data-layer]').remove());
  await opened.press();
  assert.deepEqual(pressedNames(opened.trusted), ['Close', 'Send'], 'its Close, then the control');
  assert.deepEqual(opened.trusted.keys(), [], 'no Escape for a pinned layer');
});

for (const [kind, html] of [
  ['pinned layer holding an editor', announcement('<div contenteditable="true"></div>')],
  ['pinned layer holding the turns', announcement('<article>An earlier answer</article>')],
  ['pinned layer with two close controls', announcement('<button aria-label="Dismiss"></button>')],
  ['pinned layer whose one close is a decline', announcement().replace('<button>Close</button>',
    '<button>Not now</button>')],
  ['layer with one Close in the page\'s flow', announcement().replace('position:fixed', 'position:static')],
]) {
  test(`a ${kind} over the control is not closed: no key, no press, obstructed:unknown`, async () => {
    const { press, trusted } = laidOut(covered(html, '[data-over]'));
    await assert.rejects(press(), stageOf('obstructed:unknown'));
    assert.deepEqual(trusted.keys(), []);
    assert.deepEqual(pressedNames(trusted), []);
  });
}

test('a layer with one Close drawn fixed inside the element holding the control is the app\'s own: not closed',
  async () => {
    const { press, document, send, trusted } = laidOut(covered(announcement(), '[data-over]'));
    const app = document.createElement('div');
    document.body.prepend(app);
    app.append(send, document.querySelector('[data-layer]'));
    await assert.rejects(press(), stageOf('obstructed:unknown'));
    assert.deepEqual([trusted.keys(), pressedNames(trusted)], [[], []]);
  });

test('a static app root with an unrelated Close, whose fixed toast covers the control, is not closed', async () => {
  const { press, trusted } = laidOut(covered('<div data-app><nav><button>Close</button></nav>' +
    '<div style="position:fixed" data-over>Saved</div></div>', '[data-over]'));
  await assert.rejects(press(), stageOf('obstructed:unknown'));
  assert.deepEqual([trusted.keys(), pressedNames(trusted)], [[], []], 'the app\'s own Close is never pressed');
});

// What covers the middle of a control and is no popup (a toolbar another extension draws over the composer, a page's
// own layer) is never pressed, closed or hidden: the control is pressed at a point of its own the page's hit test still
// reaches, as a person presses the part of a button left in view. One rule for any cover, naming no extension or element
// (owner, 2026-11-27). A popup over the middle is still closed first (owner, 2026-11-24).

/**
 * Lays Send out 40 px square and draws `over` across its left `share` of it, middle included, until `over` leaves; the
 * rest of Send is in view (`covered` drew `over` across all of it).
 */
function partlyCovered(opened, over, share = 0.6) {
  const { environment, send, trusted } = opened;
  trusted.place(send, { left: 0, top: 100, width: 40, height: 40 });
  const hitTest = environment.elementFromPoint;
  environment.elementFromPoint = (x, y) => {
    if (x < 0 || x >= 40 || y < 100 || y >= 140) return hitTest(x, y);
    return over.isConnected && x < 40 * share ? over : send;
  };
  return opened;
}

const extensionToolbar = '<div data-over style="position:fixed">Export Markdown<button>to PDF</button>' +
  '<button>⚙</button><button>Select</button></div>';

test('a control whose middle another extension\'s toolbar covers is pressed where it is seen, once; the toolbar is ' +
  'never pressed, closed or sent a key', async () => {
  const opened = covered(extensionToolbar, '[data-over]');
  const over = opened.document.querySelector('[data-over]');
  partlyCovered(laidOut(opened), over);
  await opened.press();
  assert.deepEqual(pressedNames(opened.trusted), ['Send'], 'one press, and it reached Send');
  assert.ok(opened.trusted.inputs[0].x >= 24, 'at a point of Send the toolbar leaves in view');
  assert.deepEqual(opened.trusted.keys(), []);
  assert.ok(over.isConnected, 'the toolbar is left as it was');
});

test('a Send pressed at once (a submit) whose middle a cover in no popup hides is pressed where it is seen', async () => {
  const opened = covered(extensionToolbar, '[data-over]');
  const over = opened.document.querySelector('[data-over]');
  partlyCovered(laidOut(opened), over);
  const { pressNow } = await pagePress();
  pressNow(opened.send, opened.environment, 'send control');
  await Promise.resolve();
  assert.deepEqual(pressedNames(opened.trusted), ['Send']);
  assert.equal(opened.document.querySelector('[data-sent]').hidden, false, 'the page took the press');
});

test('a popup over the middle of a control left partly in view is still closed first, then the control pressed',
  async () => {
    const opened = covered('<div role="dialog" data-over><h2>New: Canvas</h2><button>Got it</button></div>',
      '[data-over]');
    const over = opened.document.querySelector('[data-over]');
    over.querySelector('button').addEventListener('click', () => over.remove());
    partlyCovered(opened, over);
    await opened.press();
    assert.deepEqual(pressedNames(opened.trusted), ['Got it', 'Send'], 'its close control, then the control');
  });

// A banner the page keeps over its content (a region or status line drawn fixed or sticky itself, holding no editor and
// no turns) is closed by its one close control of a close name, as a modal is; never by Escape or an icon. A region in
// the page's flow (a panel), or in a fixed or sticky ancestor (an app drawn fixed), is the page's own, never touched
// (owner, 2026-11-24).

/** The offline page lays out by each element's own inline style, as a browser computes position from it. */
function laidOut(opened) {
  opened.document.defaultView.getComputedStyle = (node) => ({ position: node.style?.position || 'static' });
  return opened;
}

test('a cookie region drawn fixed over the control is closed by its Close, and then the control is pressed',
  async () => {
    const { press, document, trusted } = laidOut(covered('<div role="region" aria-label="Cookies" ' +
      'style="position:fixed" data-over>We use cookies. <button>Manage</button><button aria-label="Close">×</button>' +
      '</div>', '[data-over]'));
    document.querySelector('[aria-label="Close"]').addEventListener('click', () =>
      document.querySelector('[data-over]').remove());
    await press();
    assert.deepEqual(trusted.keys(), [], 'no Escape for a banner');
    assert.deepEqual(pressedNames(trusted), ['Close', 'Send']);
  });

test('a status toast drawn sticky over the control is closed by its Dismiss', async () => {
  const { press, document, trusted } = laidOut(covered('<div role="status" style="position:sticky" data-over>Saved. ' +
    '<button aria-label="Dismiss"></button></div>', '[data-over]'));
  document.querySelector('[aria-label="Dismiss"]').addEventListener('click', () =>
    document.querySelector('[data-over]').remove());
  await press();
  assert.deepEqual(trusted.keys(), [], 'no Escape for a banner');
  assert.deepEqual(pressedNames(trusted), ['Dismiss', 'Send']);
});

for (const [kind, html] of [
  ['region in the page\'s flow with Close', '<div role="region" aria-label="Artifact panel" data-over>' +
    '<button>Copy</button><button aria-label="Close">×</button></div>'],
  ['fixed region whose buttons are no close name', '<div role="region" aria-label="Cookies" style="position:fixed" ' +
    'data-over>We use cookies. <button>Accept all</button><button>Manage</button></div>'],
  ['fixed region whose one unnamed button is an icon', '<div role="region" aria-label="Promo" ' +
    'style="position:fixed" data-over>New voices. <button><svg viewBox="0 0 12 12"></svg></button></div>'],
  ['fixed region holding an editor', '<div role="region" aria-label="Composer" style="position:fixed" data-over>' +
    '<div contenteditable="true"></div><button aria-label="Close">×</button></div>'],
  ['fixed region holding the turns', '<div role="region" aria-label="Chat" style="position:fixed" data-over>' +
    '<article>An earlier answer</article><button aria-label="Close">×</button></div>'],
  // A banner is judged by its own position: an app drawn fixed would make every panel in it a banner.
  // The app root holds its composer, as an app does, so it is no layer pinned over the page either (owner, 2026-11-28).
  ['region "Artifact" with one Close inside an app root drawn fixed', '<div style="position:fixed" data-app>' +
    '<div role="region" aria-label="Artifact" data-over><button aria-label="Close">×</button></div>' +
    '<div contenteditable="true"></div></div>'],
  ['status line with Dismiss inside a sticky bar', '<div style="position:sticky"><div role="status" data-over>Saved. ' +
    '<button aria-label="Dismiss"></button></div></div>'],
]) {
  test(`a ${kind} over the control is not closed: no key, no press, obstructed:unknown`, async () => {
    const { press, trusted } = laidOut(covered(html, '[data-over]'));
    await assert.rejects(press(), stageOf('obstructed:unknown'));
    assert.deepEqual(trusted.keys(), []);
    assert.deepEqual(pressedNames(trusted), []);
  });
}

// A dialog the page opened with showModal() is modal by the browser's own state (:modal), with or without aria-modal.
test('a native modal dialog whose one button is "Not now" is not answered by it: Escape, then obstructed:unknown',
  async () => {
    const { press, document, trusted } = covered('<dialog open data-over><h2>Turn on notifications?</h2>' +
      '<button>Not now</button></dialog>', '[data-over]');
    const dialog = document.querySelector('[data-over]');
    const matches = dialog.matches.bind(dialog);
    dialog.matches = (selector) => selector === ':modal' || matches(selector);
    await assert.rejects(press(), stageOf('obstructed:unknown'));
    assert.deepEqual(trusted.keys(), ['Escape']);
    assert.deepEqual(pressedNames(trusted), [], '"Not now" is no close control of a modal dialog');
  });

test('a popup on a page of another account is never closed: the page check comes before any press', async () => {
  const google = contract('google');
  const profile = resolveSurfaceProfile(google, { browserProfileId: 'work-profile', nativeModeId: 'chat' });
  const { environment, document, trusted } = page(
    '<chat-app-announcement-banners><div role="dialog">New models <button aria-label="Close">×</button></div>' +
    '</chat-app-announcement-banners>' +
    '<a gem-open-account-menu aria-label="Google Account: Other (other@example.invalid)"></a>' +
    '<button aria-label="Open mode picker, currently Fast">Fast</button>', google.newChatUrl);
  const close = document.querySelector('[aria-label="Close"]');
  Object.defineProperties(close, { offsetHeight: { value: 10 }, offsetWidth: { value: 10 } });
  environment.createPointerEvent = (type) => new document.defaultView.Event(type, { bubbles: true });
  const result = await runContentOperation({
    requestId: 'request-1', operation: 'create_or_attach', payload: { mode: 'create' },
    binding: {
      surfaceKey: { providerId: 'google', accountBindingId: 'account-binding-1', nativeModeId: 'chat',
        modelId: 'provider_default', effortId: 'provider_default' },
      providerOrigin: google.providerOrigin, browserProfileId: 'work-profile', accountId: 'owner@example.invalid',
      browserTargetId: 'tab:8',
    },
  }, profile, environment);
  assert.equal(result.status, 'unknown');
  assert.equal(result.stage, 'page_mismatch');
  assert.deepEqual(trusted.inputs, []);
  assert.deepEqual(trusted.synthetic, [], 'the banner was not pressed');
});

test('no contract names popups to press: a popup is read from the page, by what it is', () => {
  for (const { providerId, contract: declared } of PROVIDER_CONTRACTS) {
    assert.equal(declared.dismiss, undefined, `${providerId} declares no dismiss list`);
  }
});

// B3, the worker's side: it sends trusted input only to a tab it owns, from that tab's top frame, of a bounded kind.

const OWNED_TAB = 7;
function debuggerChrome() {
  const commands = [];
  return {
    commands,
    chromeApi: {
      runtime: { id: 'extension-id' },
      debugger: {
        sendCommand: async (target, method, params) => { commands.push({ target, method, params }); },
        attach: async () => {},
      },
    },
  };
}
const fromTab = (tabId, frameId = 0, id = 'extension-id') => ({ id, frameId, tab: { id: tabId } });

test('the worker presses an owned tab\'s point with debugger mouse input, and sends a listed key as key input',
  async () => {
    const { pageInput } = await import('../extension/background-tab.js');
    const { PAGE_PRESS_MESSAGE } = await import('../extension/content-operations.js');
    const { chromeApi, commands } = debuggerChrome();
    const owned = async (tabId) => tabId === OWNED_TAB;
    await pageInput(chromeApi, owned, { type: PAGE_PRESS_MESSAGE, input: { kind: 'press', x: 104, y: 4 } },
      fromTab(OWNED_TAB));
    await pageInput(chromeApi, owned, { type: PAGE_PRESS_MESSAGE, input: { kind: 'key', key: 'Escape' } },
      fromTab(OWNED_TAB));
    assert.deepEqual(commands.map(({ target, method, params }) => [target.tabId, method, params.type]), [
      [OWNED_TAB, 'Input.dispatchMouseEvent', 'mouseMoved'], [OWNED_TAB, 'Input.dispatchMouseEvent', 'mousePressed'],
      [OWNED_TAB, 'Input.dispatchMouseEvent', 'mouseReleased'],
      [OWNED_TAB, 'Input.dispatchKeyEvent', 'keyDown'], [OWNED_TAB, 'Input.dispatchKeyEvent', 'keyUp'],
    ]);
    assert.deepEqual(commands.slice(0, 3).map(({ params }) => [params.x, params.y]), [[104, 4], [104, 4], [104, 4]]);
    assert.equal(commands[3].params.key, 'Escape');
  });

// A key a page reads by its code (a native popover or modal dialog closing on Escape, a menu library reading keyCode)
// takes it only from the key event's virtual key code: each listed key carries its own (owner's re-check, 2026-11-24).
test('the worker sends each listed key with its virtual key code, down and up', async () => {
  const { pageInput } = await import('../extension/background-tab.js');
  const { PAGE_PRESS_MESSAGE } = await import('../extension/content-operations.js');
  const codes = { Enter: 13, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };
  for (const [key, code] of Object.entries(codes)) {
    const { chromeApi, commands } = debuggerChrome();
    await pageInput(chromeApi, async (tabId) => tabId === OWNED_TAB,
      { type: PAGE_PRESS_MESSAGE, input: { kind: 'key', key } }, fromTab(OWNED_TAB));
    assert.deepEqual(commands.map(({ params }) => [params.type, params.key, params.windowsVirtualKeyCode,
      params.nativeVirtualKeyCode]), [['keyDown', key, code, code], ['keyUp', key, code, code]], key);
  }
});

for (const [why, input, sender] of [
  ['a tab it does not own', { kind: 'press', x: 1, y: 1 }, fromTab(99)],
  ['a frame inside the page', { kind: 'press', x: 1, y: 1 }, fromTab(OWNED_TAB, 3)],
  ['another extension', { kind: 'press', x: 1, y: 1 }, fromTab(OWNED_TAB, 0, 'other-extension')],
  ['an unlisted key', { kind: 'key', key: 'a' }, fromTab(OWNED_TAB)],
  ['a point that is not a number', { kind: 'press', x: 'NaN', y: 1 }, fromTab(OWNED_TAB)],
  ['a point at infinity', { kind: 'press', x: Infinity, y: 1 }, fromTab(OWNED_TAB)],
  ['a point that is NaN as a number', { kind: 'press', x: NaN, y: 1 }, fromTab(OWNED_TAB)],
  ['an unknown input', { kind: 'drag', x: 1, y: 1 }, fromTab(OWNED_TAB)],
]) {
  test(`the worker refuses input from ${why}, sending nothing`, async () => {
    const { pageInput } = await import('../extension/background-tab.js');
    const { PAGE_PRESS_MESSAGE } = await import('../extension/content-operations.js');
    const { chromeApi, commands } = debuggerChrome();
    const answer = await pageInput(chromeApi, async (tabId) => tabId === OWNED_TAB,
      { type: PAGE_PRESS_MESSAGE, input }, sender);
    assert.equal(typeof answer?.refused, 'string');
    assert.deepEqual(commands, []);
  });
}

// A turn's files go to its page as a person's drop does: Chrome's own drag, through the debugger session the worker
// holds, at the point the page measured, of the files the submit being answered names, never any a page names (owner,
// 2026-11-29). A page that draws its drop layer after the drag enters gets it, as Chrome
// moves the drag's later events to what it draws there.
test('the worker drops an open submit\'s own files onto its tab by Chrome\'s drag, entering, moving over, then dropping',
  async () => {
    const { createSendWindows, pageInput } = await import('../extension/background-tab.js');
    const { PAGE_PRESS_MESSAGE } = await import('../extension/content-operations.js');
    const { chromeApi, commands } = debuggerChrome();
    const windows = createSendWindows();
    const record = windows.begin();
    const paths = ['/w/.native-ai/tasks/t/attached-1/notes.md', '/w/.native-ai/tasks/t/attached-1/reply.md'];
    record.open(OWNED_TAB, 'request-1', paths);
    const answer = await pageInput(chromeApi, async (tabId) => tabId === OWNED_TAB,
      { type: PAGE_PRESS_MESSAGE, input: { kind: 'drop', x: 120, y: 40, send: 'request-1' } }, fromTab(OWNED_TAB), windows);
    assert.deepEqual(answer, {});
    assert.ok(commands.every(({ target, method }) => target.tabId === OWNED_TAB && method === 'Input.dispatchDragEvent'),
      'only Chrome\'s drag, on that tab');
    const types = commands.map(({ params }) => params.type);
    assert.equal(types[0], 'dragEnter');
    assert.equal(types.at(-1), 'drop');
    assert.ok(types.slice(1, -1).length >= 2 && types.slice(1, -1).every((type) => type === 'dragOver'),
      `the drag moves over the page more than once before it drops: ${types}`);
    for (const { params } of commands) {
      assert.deepEqual([params.x, params.y], [120, 40]);
      assert.deepEqual(params.data, { items: [], files: paths, dragOperationsMask: 1 }, 'the submit\'s files, to copy');
    }
    record.close();
  });

test('the worker drops no files for a page that names its own, or once its submit is answered', async () => {
  const { createSendWindows, pageInput } = await import('../extension/background-tab.js');
  const { PAGE_PRESS_MESSAGE } = await import('../extension/content-operations.js');
  const owned = async (tabId) => tabId === OWNED_TAB;
  const windows = createSendWindows();
  const record = windows.begin();
  record.open(OWNED_TAB, 'request-1', ['/w/attached-1/notes.md']);
  for (const [why, input] of [
    ['another submit', { kind: 'drop', x: 1, y: 1, send: 'request-2' }],
    ['no submit', { kind: 'drop', x: 1, y: 1 }],
    ['files the page names', { kind: 'drop', x: 1, y: 1, send: 'request-1', files: ['/etc/passwd'] }],
  ]) {
    const { chromeApi, commands } = debuggerChrome();
    const answer = await pageInput(chromeApi, owned, { type: PAGE_PRESS_MESSAGE, input }, fromTab(OWNED_TAB), windows);
    assert.equal(typeof answer?.refused, 'string', why);
    assert.deepEqual(commands, [], why);
  }
  record.close();
  const { chromeApi, commands } = debuggerChrome();
  const answer = await pageInput(chromeApi, owned,
    { type: PAGE_PRESS_MESSAGE, input: { kind: 'drop', x: 1, y: 1, send: 'request-1' } }, fromTab(OWNED_TAB), windows);
  assert.equal(typeof answer?.refused, 'string', 'an answered submit drops nothing');
  assert.deepEqual(commands, []);
});

test('the worker drops no files on another owned tab while a submit is open on one', async () => {
  const { createSendWindows, pageInput } = await import('../extension/background-tab.js');
  const { PAGE_PRESS_MESSAGE } = await import('../extension/content-operations.js');
  const other = OWNED_TAB + 1;
  const windows = createSendWindows();
  const record = windows.begin();
  record.open(OWNED_TAB, 'request-1', ['/w/attached-1/notes.md']);
  const { chromeApi, commands } = debuggerChrome();
  const answer = await pageInput(chromeApi, async (tabId) => tabId === OWNED_TAB || tabId === other,
    { type: PAGE_PRESS_MESSAGE, input: { kind: 'drop', x: 1, y: 1, send: 'request-1' } }, fromTab(other), windows);
  assert.equal(typeof answer?.refused, 'string');
  assert.deepEqual(commands, []);
  record.close();
});

test('a drag that fails before its drop is cancelled, so the page is left with no drag in progress', async () => {
  const { createSendWindows, pageInput } = await import('../extension/background-tab.js');
  const { PAGE_PRESS_MESSAGE } = await import('../extension/content-operations.js');
  const { chromeApi, commands } = debuggerChrome();
  const send = chromeApi.debugger.sendCommand;
  chromeApi.debugger.sendCommand = async (target, method, params) => {
    await send(target, method, params);
    if (params?.type === 'dragOver') throw new Error('Cannot find context with specified id');
  };
  const windows = createSendWindows();
  const record = windows.begin();
  record.open(OWNED_TAB, 'request-1', ['/w/attached-1/notes.md']);
  const answer = await pageInput(chromeApi, async (tabId) => tabId === OWNED_TAB,
    { type: PAGE_PRESS_MESSAGE, input: { kind: 'drop', x: 1, y: 1, send: 'request-1' } }, fromTab(OWNED_TAB), windows)
    .catch((error) => ({ thrown: error.message }));
  assert.ok(answer?.thrown !== undefined || typeof answer?.refused === 'string', 'the failed drop is not answered as done');
  assert.deepEqual(commands.map(({ params }) => params.type), ['dragEnter', 'dragOver', 'dragCancel']);
  record.close();
});

// B2 and B6. A menu is opened by what the page shows of it, by state and within the operation's deadline: a stale
// expanded state is no open menu, a submenu opens as menus open (hover, then ArrowRight, then Enter), and a menu drawn
// late is waited for as long as the operation lasts.

const TOOLS = {
  source: 'presence_map', absentValue: 'chat', markers: { research: '[data-chip]' },
  prepare: ['button[aria-label="Tools"]', { selector: '[role="menuitem"][aria-haspopup="menu"]', accessibleName: 'More' }],
  options: { research: { selector: '[role="menuitemcheckbox"]', accessibleName: 'Research' } },
};
const toolsProfile = { ...fixtureProfile, selection: { nativeMode: TOOLS } };
const RESEARCH = { nativeMode: 'research', model: 'provider_default', effort: 'provider_default' };

/** A tools menu holding "More", whose submenu holds "Research"; `opens` says what opens each. */
function toolsPage({ ignoreUntilMs = 0, staleExpanded = false, menuDelayMs = 0, submenuOn = 'hover' } = {}) {
  const opened = page('<button aria-label="Tools" aria-haspopup="menu"' +
    ` aria-expanded="${staleExpanded}"></button><div data-menus></div><div data-composer></div>`);
  const { document, later, now } = opened;
  const tools = document.querySelector('[aria-label="Tools"]');
  const menus = document.querySelector('[data-menus]');
  const startedAt = now();
  tools.addEventListener('click', () => {
    if (now() - startedAt < ignoreUntilMs) return;
    tools.setAttribute('aria-expanded', 'true');
    later(menuDelayMs, () => {
      menus.innerHTML = '<div role="menu"><div role="menuitem" aria-haspopup="menu" aria-controls="sub">More</div>' +
        '</div><div id="sub"></div>';
      const more = menus.querySelector('[role="menuitem"]');
      const open = () => {
        if (menus.querySelector('#sub [role="menuitemcheckbox"]')) return;
        menus.querySelector('#sub').innerHTML = '<div role="menu"><div role="menuitemcheckbox">Research</div></div>';
        menus.querySelector('[role="menuitemcheckbox"]').addEventListener('click', () => {
          menus.innerHTML = '';
          document.querySelector('[data-composer]').innerHTML = '<button data-chip>Research</button>';
        });
      };
      if (submenuOn === 'hover') more.addEventListener('mouseenter', open);
      else more.addEventListener('keydown', (event) => { if (event.key === submenuOn) open(); });
    });
  });
  return opened;
}

test('a menu button whose expanded state is stale, with no menu drawn, is pressed again until its menu shows',
  async () => {
    const { selectSettings } = await import('../extension/page-open.js');
    const { environment, trusted } = toolsPage({ ignoreUntilMs: 600, staleExpanded: true });
    const failure = await selectSettings(toolsProfile, environment, RESEARCH, true);
    assert.equal(failure, undefined);
    assert.equal(environment.queryAll('[data-chip]').length, 1, 'Research was chosen');
    assert.ok(trusted.pressed().filter((element) => element.getAttribute('aria-label') === 'Tools').length >= 2);
  });

for (const opener of ['hover', 'ArrowRight']) {
  test(`a submenu that opens on ${opener} alone is opened with no per-provider instruction`, async () => {
    const { selectSettings } = await import('../extension/page-open.js');
    const { environment, trusted } = toolsPage({ submenuOn: opener });
    const failure = await selectSettings(toolsProfile, environment, RESEARCH, true);
    assert.equal(failure, undefined);
    assert.equal(environment.queryAll('[data-chip]').length, 1);
    assert.deepEqual(trusted.synthetic, [], 'every press, hover and key was trusted input');
  });
}

test('a menu the page draws four seconds after its press is still read inside the operation\'s deadline', async () => {
  const { selectSettings } = await import('../extension/page-open.js');
  const { environment } = toolsPage({ menuDelayMs: 4_000 });
  const failure = await selectSettings(toolsProfile, environment, RESEARCH, true);
  assert.equal(failure, undefined);
  assert.equal(environment.queryAll('[data-chip]').length, 1);
});

test('no contract tells a menu how to open: no per-provider key, pointer event or position in the page', () => {
  for (const { providerId, contract: declared } of PROVIDER_CONTRACTS) {
    const text = JSON.stringify(declared);
    assert.doesNotMatch(text, /"key":"(ArrowRight|ArrowDown|Enter)"/, `${providerId} names no key to press`);
    assert.doesNotMatch(text, /mouseenter|pointerdown|"events"/, `${providerId} names no pointer event`);
    assert.doesNotMatch(text, /:nth-(of-type|child|last-child)\(/, `${providerId} reads no element by its position`);
  }
});

// B5. A tab the provider opens is never the extension's, and does not move the extension's tabs into a new window.

function windowsChrome(windows) {
  const created = { tabs: [], windows: [] };
  return {
    created,
    chromeApi: {
      runtime: { getURL: (path) => `chrome-extension://extension-id/${path}` },
      windows: {
        getAll: async () => windows,
        create: async (options) => { created.windows.push(options); return { id: 99 }; },
      },
      tabs: { create: async (options) => { created.tabs.push(options); return { id: 100, ...options }; } },
      system: { display: { getInfo: async () => [{ isPrimary: true, workArea: { left: 0, top: 0, width: 1, height: 1 } }] } },
    },
  };
}

test('a tab the provider opened beside the extension\'s tabs leaves their window the extension\'s', async () => {
  const { openPlacedTab } = await import('../extension/background-tab.js');
  const { chromeApi, created } = windowsChrome([{ id: 1, incognito: false, tabs: [
    { id: 10, url: 'chrome-extension://extension-id/window.html' }, { id: 11, url: 'https://chatgpt.com/c/1' },
    { id: 12, url: 'https://help.openai.com/en/articles/1' },
  ] }]);
  await openPlacedTab(chromeApi, 'https://chatgpt.com/', [11]);
  assert.deepEqual(created.windows, [], 'no new window');
  assert.deepEqual(created.tabs, [{ url: 'https://chatgpt.com/', active: false, windowId: 1 }]);
});

test('a window of the account-holder\'s own tabs is never taken for the extension\'s', async () => {
  const { openPlacedTab } = await import('../extension/background-tab.js');
  const { chromeApi, created } = windowsChrome([{ id: 2, incognito: false, tabs: [
    { id: 11, url: 'https://chatgpt.com/c/1' }, { id: 20, url: 'https://example.com/' },
  ] }]);
  await openPlacedTab(chromeApi, 'https://chatgpt.com/', [11]);
  assert.equal(created.windows.length, 1);
  assert.equal(created.tabs[0].windowId, 99);
});

// B7. A model is what the page offers: no mode forces a model the page may no longer list, and a pinned model the page
// no longer offers is that failure by name, never a similar name pressed.

test('no mode requires a model of its own: the models a mode offers are the ones its page listed', async () => {
  for (const { providerId, contract: declared } of PROVIDER_CONTRACTS) {
    for (const [modeId, mode] of Object.entries(declared.modes)) {
      assert.equal(mode.requiredModel, undefined, `${providerId}/${modeId}`);
    }
  }
  const surface = await import('../extension/surface-contract.js');
  assert.equal(surface.requiredModelId, undefined);
  const research = resolveSurfaceProfile(contract('google'), {
    browserProfileId: 'work-profile', nativeModeId: 'deep_research', offeredModelNames: ['4 Hydrogen', '5 Neon'],
  });
  assert.deepEqual(Object.keys(research.selection.model.options).sort(), ['4-hydrogen', '5-neon']);
});

/** chatgpt.com's new chat, with a model menu listing `entries` `menuDelayMs` after each press. */
function chatgptNewChat(entries, { menuDelayMs = 100, views = false, open = false } = {}) {
  const opened = page('<button data-testid="workspace-switcher-trigger"><span>Owner Name</span><span>Plus</span>' +
    '</button><button aria-label="Select ChatGPT model" aria-expanded="false"><div data-tooltip-overflow-target>' +
    '<span><span><span>Thinking effort</span></span></span></div></button><div data-menu></div>' +
    '<form><div role="group" aria-label="Composer mode"><button aria-pressed="true">Chat</button>' +
    '<button aria-pressed="false">Work</button></div>' +
    '<div class="ProseMirror" contenteditable="true" role="textbox"></div></form>');
  const { document, later } = opened;
  const button = document.querySelector('[aria-label="Select ChatGPT model"]');
  const menu = document.querySelector('[data-menu]');
  const pressedEntries = [];
  // With `views`, the menu opens on a view of its own and draws its models hidden (see TWO_VIEWS).
  const hiddenPresses = [];
  let toggles = 0;
  // With `open`, the page shows its menu open from the start; a press on its button then shuts it, as a menu button's
  // second press does.
  let buttonPresses = 0;
  let checked = 'Latest';
  const draw = () => {
    const radios = entries.map((name) =>
      `<div role="menuitemradio" aria-checked="${name === checked}">${name}</div>`).join('');
    menu.innerHTML = views ? TWO_VIEWS(checked, radios) : radios;
    const choices = menu.querySelector('[aria-hidden="true"]');
    menu.querySelector('[data-model-picker-view-toggle]')?.addEventListener('click', () => {
      toggles += 1;
      choices.setAttribute('aria-hidden', 'false');
    });
    for (const entry of menu.querySelectorAll('[role="menuitemradio"]')) {
      entry.addEventListener('click', () => {
        // A radio in a view the page hides is out of sight: the page takes no press on it.
        if (entry.closest('[aria-hidden="true"]')) {
          hiddenPresses.push(entry.textContent);
          return;
        }
        pressedEntries.push(entry.textContent);
        checked = entry.textContent;
        menu.innerHTML = '';
        button.setAttribute('aria-expanded', 'false');
      });
    }
  };
  button.addEventListener('click', () => {
    buttonPresses += 1;
    if (open && menu.innerHTML !== '') {
      menu.innerHTML = '';
      button.setAttribute('aria-expanded', 'false');
      return;
    }
    button.setAttribute('aria-expanded', 'true');
    later(menuDelayMs, draw);
  });
  if (open) {
    button.setAttribute('aria-expanded', 'true');
    draw();
  }
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    menu.innerHTML = '';
    button.setAttribute('aria-expanded', 'false');
  });
  return { ...opened, pressedEntries, hiddenPresses, toggles: () => toggles, buttonPresses: () => buttonPresses };
}

/**
 * chatgpt.com's model menu as recorded on 2026-11-23 (tests/fixtures/chatgpt-two-view-model-menu.html): a first view of
 * a "Select model" view toggle naming the chosen model and Power, and the model radios under aria-hidden="true" until
 * the toggle is pressed.
 */
const TWO_VIEWS = (checked, radios) => '<div role="menu"><div aria-hidden="false"><div role="menuitem" ' +
  'aria-label="Select model" data-interactive="true" data-model-picker-view-toggle="true" tabindex="0">' +
  `<div data-menu-row-content><span>${checked}</span></div></div><div role="menuitem" aria-label="Power" tabindex="0">` +
  `</div></div><div aria-hidden="true">${radios}</div></div>`;

// A view of a menu the page hides from assistive technology is not drawn; chatgpt.com's model menu is followed
// through its "Select model" view toggle.

test('a menu view the page hides from assistive technology is not drawn, until the page shows it', async () => {
  const { primaryName, renderedMatches } = await import('../extension/page-reading.js');
  const recorded = readFileSync(new URL('./fixtures/chatgpt-two-view-model-menu.html', import.meta.url), 'utf8');
  const { environment, document } = page(recorded.replace('role="menu" hidden', 'role="menu"'));
  const names = (selector) => renderedMatches(environment, selector).map(primaryName);
  assert.deepEqual(names('[role="menuitemradio"]'), [], 'the model radios are hidden');
  assert.deepEqual(renderedMatches(environment, '[role="menuitem"]').map((item) => item.getAttribute('aria-label')),
    ['Select model', 'Power']);
  document.querySelector('#captured-model-choices').setAttribute('aria-hidden', 'false');
  assert.deepEqual(names('[role="menuitemradio"]'), ['Latest', 'GPT-6.2', 'GPT-6', 'GPT-5.6 Sol']);
});

test('a page that hides everything beside the menu it opened still draws what it hid, while the menu is open',
  async () => {
    const { renderedMatches } = await import('../extension/page-reading.js');
    // grok.com's Radix model menu, as a capture kept it open on 2026-10-14:
    // every child of the page's body but the menu's own layer is aria-hidden while the menu is open.
    const { environment, document } = page('<div aria-hidden="true" data-aria-hidden="true"><main>' +
      '<button aria-label="Model: Fast">Fast <span aria-hidden="true">v</span></button></main></div>' +
      '<div data-layer><div role="menu"><div role="menuitemradio">Fast</div></div></div>');
    assert.equal(renderedMatches(environment, 'button[aria-label^="Model: "]').length, 1, 'the menu button is drawn');
    assert.equal(renderedMatches(environment, 'button span[aria-hidden]').length, 0, 'what the page hides in it is not');
    assert.equal(renderedMatches(environment, '[role="menuitemradio"]').length, 1);
    // Once the menu is gone, what the page keeps hidden is hidden.
    document.querySelector('[data-layer]').remove();
    assert.equal(renderedMatches(environment, 'button[aria-label^="Model: "]').length, 0);
  });

// A menu, or any popup the press rules of page-press.js close or refuse, shows what the page hid beside it: the page
// draws those parts beneath the popup, so a press there finds the popup over them. Anything else beside an aria-hidden
// part shows nothing.
const HIDDEN_BUTTON = '<div aria-hidden="true"><main><button aria-label="Model: Fast">Fast</button></main></div>';
for (const [kind, beside, shown] of [
  ['a dialog', '<div role="dialog"><h2>New: Canvas</h2><button>Not now</button></div>', 1],
  ['an alert dialog', '<div role="alertdialog" aria-label="Delete?"><button>Delete</button></div>', 1],
  ['an open <dialog>', '<dialog open><button>Close</button></dialog>', 1],
  ['an aria-modal element', '<div aria-modal="true"><h2>Log in to continue</h2><button>Log in</button></div>', 1],
  ['a popover', '<div popover><h2>New: Canvas</h2><button>Not now</button></div>', 1],
  ['a tooltip', '<div role="tooltip">Try voice mode</div>', 1],
  ['an alert', '<div role="alert">Network error</div>', 1],
  ['a listbox', '<div role="listbox"><div role="option">Fast</div></div>', 0],
  ['a region', '<div role="region" aria-label="Artifact"><button>Close</button></div>', 0],
]) {
  test(`${kind} beside an aria-hidden part ${shown ? 'shows' : 'leaves hidden'} that part`, async () => {
    const { renderedMatches } = await import('../extension/page-reading.js');
    const { environment } = page(HIDDEN_BUTTON + beside);
    assert.equal(renderedMatches(environment, 'button[aria-label^="Model: "]').length, shown);
  });
}

test('a menu inside a hidden part does not show that part', async () => {
  const { renderedMatches } = await import('../extension/page-reading.js');
  // A view the page hides may hold a menu of its own: that menu is hidden with it.
  const { environment } = page('<div><div aria-hidden="true"><div role="menu"><div role="menuitemradio">GPT-6</div>' +
    '</div></div><div><button>Power</button></div></div>');
  assert.equal(renderedMatches(environment, '[role="menuitemradio"]').length, 0);
});

test('a menu the page hides shows nothing hidden beside it', async () => {
  const { renderedMatches } = await import('../extension/page-reading.js');
  // A closed menu a page keeps in place under aria-hidden is no menu it opened.
  const { environment } = page(`${HIDDEN_BUTTON}<div aria-hidden="true"><div role="menu">` +
    '<div role="menuitemradio">Fast</div></div></div>');
  assert.equal(renderedMatches(environment, 'button[aria-label^="Model: "]').length, 0);
  assert.equal(renderedMatches(environment, '[role="menuitemradio"]').length, 0);
});

test('a menu the page does not render shows nothing hidden beside it', async () => {
  const { renderedMatches } = await import('../extension/page-reading.js');
  // A closed menu a page keeps in place, not rendered (Gemini's popovers): here a layout that renders nothing under
  // [hidden], as Chrome renders nothing under display: none.
  const { environment, document } = page(`${HIDDEN_BUTTON}<div hidden><div role="menu">` +
    '<div role="menuitemradio">Fast</div></div></div>');
  const elements = document.defaultView.HTMLElement.prototype;
  elements.checkVisibility = function checkVisibility() { return !this.closest('[hidden]'); };
  try {
    assert.equal(renderedMatches(environment, 'button[aria-label^="Model: "]').length, 0);
  } finally {
    delete elements.checkVisibility;
  }
});

test('chatgpt.com\'s two-view model menu: a model is chosen once its "Select model" toggle shows the models',
  async () => {
    const profile = resolveSurfaceProfile(contract('openai'), {
      browserProfileId: 'work-profile', nativeModeId: 'chat', offeredModelNames: ['Latest', 'GPT-5.5'],
    });
    const { environment, pressedEntries, hiddenPresses, toggles } =
      chatgptNewChat(['Latest', 'GPT-5.5', 'GPT-5.6 Sol'], { views: true });
    const result = await runContentOperation(chatgptCreate('gpt-5-5'), profile, environment);
    assert.deepEqual(hiddenPresses, [], 'no radio the page hides is pressed');
    assert.equal(result.status, 'ok', result.detail);
    assert.equal(result.value.observedModelId, 'gpt-5-5');
    assert.deepEqual(pressedEntries, ['GPT-5.5']);
    assert.ok(toggles() >= 1, 'the toggle showed the models');
  });

test('chatgpt.com\'s two-view model menu lists its models once its toggle shows them, the menu closed after',
  async () => {
    const { readModelMenu } = await import('../extension/page-open.js');
    const profile = resolveSurfaceProfile(contract('openai'), { browserProfileId: 'work-profile', nativeModeId: 'chat' });
    const { environment, document, toggles } = chatgptNewChat(['Latest', 'GPT-5.5', 'GPT-5.6 Sol'], { views: true });
    assert.deepEqual(await readModelMenu(profile, environment), { chat: ['Latest', 'GPT-5.5', 'GPT-5.6 Sol'] });
    assert.equal(toggles(), 1);
    assert.equal(document.querySelector('[data-menu]').innerHTML, '', 'Escape closed the menu');
  });

test('chatgpt.com\'s model menu already open on its first view is shown its models by its toggle, never shut by its button',
  async () => {
    const { readModelMenu } = await import('../extension/page-open.js');
    const profile = resolveSurfaceProfile(contract('openai'), { browserProfileId: 'work-profile', nativeModeId: 'chat' });
    // As the 2026-10-14 and 2026-10-15 captures keep it: the menu open on its "Select model" view.
    const { environment, toggles, buttonPresses } =
      chatgptNewChat(['Latest', 'GPT-5.5', 'GPT-5.6 Sol'], { views: true, open: true });
    assert.deepEqual(await readModelMenu(profile, environment), { chat: ['Latest', 'GPT-5.5', 'GPT-5.6 Sol'] });
    assert.equal(toggles(), 1);
    assert.equal(buttonPresses(), 0, 'a press on its button would shut the open menu');
  });

const chatgptCreate = (modelId) => ({
  requestId: 'request-create', operation: 'create_or_attach', payload: { mode: 'create' },
  binding: {
    surfaceKey: { providerId: 'openai', accountBindingId: 'account-binding-1', nativeModeId: 'chat', modelId,
      effortId: 'provider_default' },
    providerOrigin: 'https://chatgpt.com', browserProfileId: 'work-profile', accountId: 'Owner Name',
    browserTargetId: 'tab:8',
  },
});

test('a pinned model its page no longer offers fails as model_gone, and the model of a longer name is never pressed',
  async () => {
    const profile = resolveSurfaceProfile(contract('openai'), {
      browserProfileId: 'work-profile', nativeModeId: 'chat', offeredModelNames: ['GPT-5.5'],
    });
    const { environment, pressedEntries } = chatgptNewChat(['Latest', 'GPT-5.5 Pro', 'GPT-5.6 Sol']);
    const result = await runContentOperation(chatgptCreate('gpt-5-5'), profile, environment);
    assert.equal(result.status, 'unknown');
    assert.equal(result.stage, 'model_gone');
    assert.equal(result.sent, false);
    assert.deepEqual(pressedEntries, [], 'GPT-5.5 Pro is another model');
    // What the menu listed travels as its own field, by the mode it is offered in, so the app saves it as that mode's
    // models, reading no detail.
    assert.deepEqual(result.offeredModels, { chat: ['Latest', 'GPT-5.5 Pro', 'GPT-5.6 Sol'] });
  });

// A menu read before the mode is chosen (Gemini's order) lists what each mode its mode control chooses offers, so a
// model_gone answers its names for each of them, as a check would read that menu.
test('a model_gone whose menu is read before the mode is chosen lists the names for every mode they are offered in',
  async () => {
    const gemini = contract('google');
    const opened = resolveSurfaceProfile(contract('openai'), {
      browserProfileId: 'work-profile', nativeModeId: 'chat', offeredModelNames: ['GPT-5.5'],
    });
    const profile = { ...opened, selection: { ...opened.selection, order: gemini.selection.order,
      nativeMode: gemini.selection.nativeMode } };
    const { environment, pressedEntries } = chatgptNewChat(['Latest', 'GPT-5.6 Sol']);
    const result = await runContentOperation(chatgptCreate('gpt-5-5'), profile, environment);
    assert.deepEqual([result.stage, result.sent], ['model_gone', false], result.detail);
    assert.deepEqual(pressedEntries, []);
    assert.deepEqual(result.offeredModels,
      { chat: ['Latest', 'GPT-5.6 Sol'], deep_research: ['Latest', 'GPT-5.6 Sol'] });
  });

// grok.com as on 2026-12-02: a pick of Expert left its model button on "Model: Fast". Every menu step fails where the
// page does not take the pick, naming what its control shows, so the failure says why, not only that the final check
// could not verify the model.
const GROK_USER = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
function grokNewChat(takes, { showsAfterMs = 0 } = {}) {
  const opened = page(`<img src="https://assets.grok.com/users/${GROK_USER}/profile.png">` +
    '<button aria-label="Model: Fast" aria-haspopup="menu">Fast</button><div data-menu></div>' +
    '<button data-tool aria-pressed="false">Tool</button>' +
    '<main><div contenteditable="true"></div><button type="submit">Send</button></main>', 'https://grok.com/');
  const { document, later } = opened;
  const button = document.querySelector('button[aria-label^="Model: "]');
  const menu = document.querySelector('[data-menu]');
  const pressedEntries = [];
  button.addEventListener('click', () => later(100, () => {
    menu.innerHTML = `<div role="menu">${['Fast', 'Build', 'Auto', 'Expert', 'Heavy'].map((name) =>
      `<div role="menuitemcheckbox" aria-checked="${button.textContent === name}"><span>${name}</span></div>`)
      .join('')}</div>`;
    for (const entry of menu.querySelectorAll('[role="menuitemcheckbox"]')) {
      entry.addEventListener('click', () => {
        pressedEntries.push(entry.textContent);
        const name = entry.textContent;
        if (takes(name)) {
          const show = () => {
            button.setAttribute('aria-label', `Model: ${name}`);
            button.textContent = name;
          };
          if (showsAfterMs > 0) later(showsAfterMs, show);
          else show();
        }
        menu.innerHTML = '';
      });
    }
  }));
  const tool = document.querySelector('[data-tool]');
  tool.addEventListener('click', () => tool.setAttribute('aria-pressed', 'true'));
  return { ...opened, pressedEntries };
}

const grokCreate = (modelId) => ({
  requestId: 'request-create', operation: 'create_or_attach', payload: { mode: 'create' },
  binding: {
    surfaceKey: { providerId: 'xai', accountBindingId: 'account-binding-1', nativeModeId: 'chat', modelId,
      effortId: 'provider_default' },
    providerOrigin: 'https://grok.com', browserProfileId: 'work-profile', accountId: GROK_USER,
    browserTargetId: 'tab:8',
  },
});

test('a model the page does not take when pressed fails at its menu step, naming the model its control shows',
  async () => {
    const profile = resolveSurfaceProfile(contract('xai'), {
      browserProfileId: 'work-profile', nativeModeId: 'chat', offeredModelNames: ['Fast', 'Auto', 'Expert', 'Heavy'],
    });
    const taken = grokNewChat((name) => name === 'Auto');
    const chosen = await runContentOperation(grokCreate('auto'), profile, taken.environment);
    assert.equal(chosen.status, 'ok', chosen.detail);
    assert.equal(chosen.value.observedModelId, 'auto');

    const { environment, pressedEntries } = grokNewChat(() => false);
    const result = await runContentOperation(grokCreate('expert'), profile, environment);
    assert.equal(result.status, 'unknown');
    assert.equal(result.sent, false);
    assert.deepEqual(pressedEntries, ['Expert'], 'pressed once: a second press could switch it back');
    assert.match(result.detail, /model option "Expert" was pressed, but the page shows model "Fast"/);
  });

test('a model its button shows only after the press wait still lets the settings after it be chosen', async () => {
  const opened = resolveSurfaceProfile(contract('xai'), {
    browserProfileId: 'work-profile', nativeModeId: 'chat', offeredModelNames: ['Fast', 'Auto', 'Expert', 'Heavy'],
  });
  // A setting chosen after the model, as Gemini chooses its mode and every other page its effort.
  const effort = { source: 'presence', selector: '[data-tool][aria-pressed="true"]', presentValue: 'tool',
    absentValue: 'provider_default', options: { tool: { selector: 'button', accessibleName: 'Tool' } } };
  const profile = { ...opened, selection: { ...opened.selection, effort } };
  const { environment, pressedEntries } = grokNewChat(() => true, { showsAfterMs: 3_000 });
  const request = grokCreate('expert');
  request.binding.surfaceKey.effortId = 'tool';
  const result = await runContentOperation(request, profile, environment);
  assert.equal(result.status, 'ok', result.detail);
  assert.deepEqual(pressedEntries, ['Expert']);
  assert.equal(result.value.observedModelId, 'expert');
  assert.equal(result.value.observedEffortId, 'tool');
});

test('a model whose menu is drawn late is chosen and verified within the deadline', async () => {
  const profile = resolveSurfaceProfile(contract('openai'), {
    browserProfileId: 'work-profile', nativeModeId: 'chat', offeredModelNames: ['GPT-5.5'],
  });
  // The page draws its menu 4 s after each press, past a fixed count of short polls.
  const { environment, pressedEntries } = chatgptNewChat(['Latest', 'GPT-5.5'], { menuDelayMs: 4_000 });
  const result = await runContentOperation(chatgptCreate('gpt-5-5'), profile, environment);
  assert.equal(result.status, 'ok', result.detail);
  assert.equal(result.value.observedModelId, 'gpt-5-5');
  assert.deepEqual(pressedEntries, ['GPT-5.5']);
});

// B9. Every failure says where it stopped and whether anything was sent; the app reads that, never the detail's words.

test('a failure answer carries the stage it stopped at and whether the turn was sent', async () => {
  const otherChat = fixture();
  otherChat.environment.href = 'https://chatgpt.com/c/another-conversation';
  const mismatch = await executeContentOperation({ requestId: 'r1', operation: 'prepare', binding,
    payload: { attemptId: 'attempt-1' } }, fixtureProfile, otherChat.environment);
  assert.deepEqual([mismatch.status, mismatch.stage, mismatch.sent], ['unknown', 'page_mismatch', false]);

  const signedOut = fixture();
  signedOut.elementMap.set('#account', []);
  const auth = await executeContentOperation({ requestId: 'r2', operation: 'prepare', binding,
    payload: { attemptId: 'attempt-1' } }, fixtureProfile, signedOut.environment);
  assert.deepEqual([auth.stage, auth.sent], ['auth', false]);

  const disabled = fixture();
  const prepared = await executeContentOperation({ requestId: 'r3', operation: 'prepare', binding,
    payload: { attemptId: 'attempt-1' } }, fixtureProfile, disabled.environment);
  assert.equal(prepared.status, 'ok', prepared.detail);
  disabled.elements.submit.setAttribute('aria-disabled', 'true');
  holdText(disabled.environment, 'Do the work.');
  const unsent = await executeContentOperation({ requestId: 'r4', operation: 'submit', binding, payload: {
    attemptId: 'attempt-1', text: 'Do the work.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  } }, fixtureProfile, disabled.environment);
  assert.deepEqual([unsent.status, unsent.stage, unsent.sent], ['unknown', 'actionable', false]);
  assert.equal(disabled.elements.submit.clicked, 0);

  // A submit stopped by the page check, before its text is written, sent nothing either.
  const signedOutLater = fixture();
  const preparedThere = await executeContentOperation({ requestId: 'r5', operation: 'prepare', binding,
    payload: { attemptId: 'attempt-2' } }, fixtureProfile, signedOutLater.environment);
  assert.equal(preparedThere.status, 'ok', preparedThere.detail);
  signedOutLater.elementMap.set('#account', []);
  const refused = await executeContentOperation({ requestId: 'r6', operation: 'submit', binding, payload: {
    attemptId: 'attempt-2', text: 'Do the work.', nativeAttemptAnchor: preparedThere.value.nativeAttemptAnchor,
  } }, fixtureProfile, signedOutLater.environment);
  assert.deepEqual([refused.status, refused.stage, refused.sent], ['unknown', 'auth', false]);
  assert.equal(signedOutLater.elements.submit.clicked, 0);
});

test('the app reads a failure\'s stage from one checked field, and refuses a stage it does not know', async () => {
  const { checkBridgeFailure } = await import('../extension/bridge-results.js');
  assert.deepEqual(checkBridgeFailure({ requestId: 'r', status: 'unknown', detail: 'gone', stage: 'model_gone',
    sent: false }), { stage: 'model_gone', sent: false });
  assert.deepEqual(checkBridgeFailure({ requestId: 'r', status: 'unknown', detail: 'covered',
    stage: 'obstructed:auth', sent: false }), { stage: 'obstructed:auth', sent: false });
  assert.deepEqual(checkBridgeFailure({ requestId: 'r', status: 'unknown', detail: 'read', stage: 'locate',
    sent: 'unknown' }), { stage: 'locate', sent: 'unknown' });
  // A reading that found the turn's own message, then failed, says the turn was sent.
  assert.deepEqual(checkBridgeFailure({ requestId: 'r', status: 'unknown', detail: 'two replies', stage: 'locate',
    sent: true }), { stage: 'locate', sent: true });
  assert.throws(() => checkBridgeFailure({ requestId: 'r', status: 'unknown', detail: 'x', stage: 'guessed',
    sent: false }), /stage/);
  assert.throws(() => checkBridgeFailure({ requestId: 'r', status: 'unknown', detail: 'x', stage: 'locate',
    sent: 'maybe' }), /sent/);
});

test('a model_gone failure carries the names its menu listed by mode, in one checked field and on no other stage',
  async () => {
    const { checkBridgeFailure } = await import('../extension/bridge-results.js');
    const gone = { requestId: 'r', status: 'unknown', detail: 'gone', stage: 'model_gone', sent: false };
    const listed = { chat: ['GPT-5.6 Sol', 'GPT-5.6 Pro'], deep_research: ['GPT-5.6 Sol', 'GPT-5.6 Pro'] };
    assert.deepEqual(checkBridgeFailure({ ...gone, offeredModels: listed }),
      { stage: 'model_gone', sent: false, offeredModels: listed });
    for (const offeredModels of [{}, { chat: [] }, { chat: ['GPT-5.6 Sol', 'GPT-5.6 Sol'] }, { chat: [' padded'] },
      { 'no mode!': ['GPT-5.6 Sol'] }, { chat: { unread: 'not read' } }, ['GPT-5.6 Sol'], 'GPT-5.6 Sol']) {
      assert.throws(() => checkBridgeFailure({ ...gone, offeredModels }), /offeredModels/,
        JSON.stringify(offeredModels));
    }
    assert.throws(() => checkBridgeFailure({ ...gone, stage: 'locate', offeredModels: { chat: ['GPT-5.6 Sol'] } }),
      /offeredModels/, 'only a model no longer offered lists what is');
  });
