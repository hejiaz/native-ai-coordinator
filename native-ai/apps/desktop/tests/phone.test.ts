import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import React from 'react';

import type { AnyCommandEnvelope, AnyReadEnvelope, NativeAIAPI } from '../shared/contracts.ts';
import { createNativeAIBridge } from '../preload/api.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import {
  createHttpTransport, DesktopRefused, DesktopUnreachable, type EventSourceLike,
} from '../renderer/remote/http-transport.ts';
import { mount, type Mounted, settle, text } from './dom.ts';
import { importView } from './tsx-views.ts';

type View<P> = (props: P) => React.JSX.Element | null;
type Element = Parameters<Mounted['click']>[0];

const { RemoteApp } = await importView<{ RemoteApp: View<{ transport: unknown; api: unknown }> }>(
  '../renderer/remote/remote-app.tsx');

const PAIRED = {
  session: async () => ({ deviceId: 'device:phone', csrfToken: 'csrf' }), pair: async () => undefined,
  onUnpaired: () => () => undefined, onReconnect: () => () => undefined, onRefused: () => () => undefined,
};

/** A fixture's reads and commands, recorded; `change` rewrites what a read answers. */
function recorded(fixture: string, change?: (request: AnyReadEnvelope, result: unknown) => unknown) {
  const { api } = createVisualFixture(`?fixture=${fixture}`);
  const commands: AnyCommandEnvelope[] = [];
  const reads: AnyReadEnvelope[] = [];
  const wrapped = {
    ...api,
    command: (async (request: AnyCommandEnvelope) => {
      commands.push(request);
      return api.command(request as never);
    }) as NativeAIAPI['command'],
    read: (async (request: AnyReadEnvelope) => {
      reads.push(request);
      const result = await api.read(request as never);
      return change ? change(request, result) : result;
    }) as NativeAIAPI['read'],
  };
  return { api: wrapped, commands, reads };
}

async function until(_page: Mounted, ready: () => boolean): Promise<void> {
  for (let tries = 0; tries < 40 && !ready(); tries += 1) await settle();
}

async function phone(api: unknown, transport: unknown = PAIRED): Promise<Mounted> {
  const page = await mount(React.createElement(RemoteApp, { transport, api }));
  await until(page, () => page.has('.remote-task-row') || page.has('.remote-offline'));
  return page;
}

const rows = (page: Mounted) => [...page.root.querySelectorAll('.remote-task-row')].map((row) => text(row));
const row = (page: Mounted, goal: string) => [...page.root.querySelectorAll('.remote-task-row')]
  .find((candidate) => (candidate.textContent ?? '').startsWith(goal)) as Element;
const sheet = (page: Mounted) => page.find('.remote-sheet[role=dialog]');

async function openTask(page: Mounted, goal: string): Promise<void> {
  await page.click(row(page, goal));
  await until(page, () => page.has('.remote-task'));
}

test('the phone opens on its task list: two tabs, the workspace by name, what each task needs, and no Activity tab, '
  + 'Refresh button or loading line', async () => {
  const page = await phone(recorded('running').api);
  try {
    assert.deepEqual([...page.root.querySelectorAll('.remote-tabs button')].map((tab) => text(tab)),
      ['Tasks', 'Approvals 1'], 'Tasks and Approvals with its count, and no Activity');
    assert.equal(text(page.find('.remote-brand')), 'Studio launch');
    assert.ok(page.has('button[aria-label="New task"]'));
    assert.ok(page.has('.remote-top [aria-label="Live"]'), 'a quiet mark while the desktop answers');
    assert.equal(page.has('button', 'Refresh'), false, 'no Refresh button');
    assert.equal(page.has('.loading-line'), false, 'no loading line');
    assert.equal(page.has('.remote-task'), false, 'the list is the home; no task is open on it');
    assert.deepEqual([...page.root.querySelectorAll('.remote-group')].map((label) => text(label)),
      ['Needs you', 'Working']);
    assert.deepEqual(rows(page).slice(0, 3), [
      'Plan the Studio launch webinar The planner has a question for you',
      'Choose the launch narrative The planner has a question for you',
      'Add inline validation to the signup form The planner asks before sending a step to Codex',
    ], 'each task that needs you says what it needs');
    assert.ok(rows(page).includes('Summarise the beta feedback Paused'));
    assert.ok(rows(page).includes('Ship the onboarding emails in three languages'), 'a working task says nothing more');
    assert.equal(text(page.find('details.remote-finished > summary')), 'Finished (4)');
    assert.equal(page.has('details.remote-finished[open]'), false, 'finished tasks folded');
  } finally {
    await page.unmount();
  }
});

test('the allowance shows on the task list only when it is not healthy, on one line that opens the Allowance sheet',
  async () => {
    const page = await phone(recorded('running').api);
    try {
      const line = page.find('button.remote-allowance');
      assert.equal(text(line), 'DeepSeek out of usage · back in 35 min');
      await page.click(line!);
      assert.equal(text(sheet(page)?.querySelector('.sheet-title')), 'Allowance');
      assert.match(text(sheet(page)), /Claude Cowork, Claude Research Team plan Out of date/, 'the plan in the sheet');
      assert.match(text(sheet(page)), /Check now/, 'each check named, using no model turn');
      await page.key(sheet(page)!, 'Escape');
      assert.equal(page.has('.remote-sheet'), false, 'Escape closes the sheet');
    } finally {
      await page.unmount();
    }
    const healthy = await phone(recorded('parallel').api);
    try {
      assert.equal(healthy.has('.remote-allowance'), false, 'a healthy allowance is silent');
    } finally {
      await healthy.unmount();
    }
  });

test('a task opens as its own screen: a way back, its goal once, its state line, the roster, the thread, and the '
  + 'composer pinned below', async () => {
  const page = await phone(recorded('running').api);
  try {
    await openTask(page, 'Design and validate the launch brief');
    assert.ok(page.has('.remote-top button', 'Tasks'), 'a way back to the list');
    assert.equal(text(page.root).split('Design and validate the launch brief').length - 1, 1, 'the goal once');
    assert.equal(text(page.find('.remote-task .state-line')), 'Working',
      'one line with no link');
    assert.equal(page.has('.remote-task .state-link'), false);
    assert.equal(page.has('.remote-task .state-word'), false, 'no status pill beside the state line');
    const roster = page.find('.team-roster');
    assert.deepEqual([...roster!.querySelectorAll('li.seat-row strong')].map((name) => text(name)),
      ['ChatGPT', 'Claude Cowork', 'Codex', 'Gemini Deep Research'], 'the planner, then the seats by attention');
    assert.match(text(roster), /Working from an older launch-brief\.md/, 'the stale flag on Codex\'s row');
    assert.equal(text(page.find('.team-roster .roster-next')), 'Up next · Develop positioning alternatives');
    assert.match(text(page.find('.remote-task .thread')), /Drafted the brief from your notes\./);
    assert.ok(page.has('.remote-dock textarea[aria-label="Guide the next step"]'), 'the composer');
    assert.equal(page.has('.remote-scroll .remote-dock'), false, 'pinned below what scrolls, not inside it');
    assert.ok(page.has('.remote-dock button[aria-label="Send"]'), 'Send as an icon button beside the box');
    await page.click(page.find('.remote-top button', 'Tasks')!);
    assert.equal(page.has('.remote-task'), false, 'back on the list');
    assert.ok(rows(page).length > 0);
  } finally {
    await page.unmount();
  }
});

test('the roster\'s planner reads as the desktop\'s: raised by its question, silent while its team works', async () => {
  const asking = await phone(recorded('planner-question').api);
  try {
    await openTask(asking, 'Plan the Studio launch webinar');
    assert.match(asking.find('.team-roster .role-planner')?.className ?? '', /\bneeds\b/, 'raised');
    assert.match(text(asking.find('.team-roster .role-planner')), /Has a question for you/);
  } finally {
    await asking.unmount();
  }
  const working = await phone(recorded('parallel').api);
  try {
    await openTask(working, 'Design and validate the launch brief');
    assert.equal(text(working.find('.team-roster .role-planner')), 'Ch ChatGPT Planner', 'healthy idle is silent');
  } finally {
    await working.unmount();
  }
});

test('the roster folds the seats that step back, as the stage does, and shows the planner choosing its first step',
  async () => {
    const page = await phone(recorded('many-seats').api);
    try {
      await openTask(page, 'Ship the onboarding emails in three languages');
      const rows = [...page.root.querySelectorAll('.team-roster li.seat-row strong')].map((name) => text(name));
      assert.deepEqual(rows.slice(1).sort(), ['Claude Code', 'Claude Cowork', 'Codex', 'Gemini Deep Research'],
        'the planner, then the four seats at work');
      assert.match(text(page.find('.team-roster .roster-also')),
        /^Also on the team Kimi Idle · Gemini Finished · DeepSeek Finished · 1 closed$/);
    } finally {
      await page.unmount();
    }
    const starting = await phone(recorded('running', (request, result) => request.read === 'task'
      ? { ...(result as { team: object; planning: object }), team: { ...(result as { team: object }).team,
        members: [], waiting: [] }, planning: { ...(result as { planning: object }).planning, planner: undefined } }
      : result).api);
    try {
      await openTask(starting, 'Design and validate the launch brief');
      assert.equal(text(starting.find('.team-roster')), 'Choosing the first step…', 'as the desktop\'s stage says');
    } finally {
      await starting.unmount();
    }
  });

test('the phone\'s empty list says what to do next: choose a folder on the desktop, or start a task', async () => {
  const empty = await phone(recorded('empty').api);
  try {
    assert.equal(text(empty.find('.remote-empty')), 'Choose a folder on your desktop first.');
  } finally {
    await empty.unmount();
  }
  const none = await phone(recorded('running', (request, result) => request.read === 'bootstrap'
    ? { ...(result as object), tasks: [] } : result).api);
  try {
    assert.equal(text(none.find('.remote-empty')), 'No tasks yet. Start one here or on your desktop.');
  } finally {
    await none.unmount();
  }
});

test('a task\'s roster carries only that task\'s decisions, never one another task waits on', async () => {
  const page = await phone(recorded('running').api);
  try {
    await openTask(page, 'Design and validate the launch brief');
    assert.equal(page.has('.team-roster .role-planner [data-approval]'), false,
      'the signup task\'s dispatch stays off this task\'s planner');
    assert.doesNotMatch(text(page.find('.team-roster')), /Add inline validation|Publish narrative/);
  } finally {
    await page.unmount();
  }
});

test('the Approvals tab counts the waiting decisions as the rail does, from what each task waits on', async () => {
  // Main says the launch brief waits on two approvals; the tab's count follows it, as the desktop's rail does.
  const { api } = recorded('running', (request, result) => request.read !== 'bootstrap' ? result : {
    ...(result as object), tasks: (result as { tasks: Array<{ taskId: string; attention: unknown[] }> }).tasks
      .map((task) => task.taskId === 'task:launch' ? { ...task, attention: [{ kind: 'approval', count: 2 }] } : task),
  });
  const page = await phone(api);
  try {
    assert.equal(text(page.find('.remote-tabs .count')), '3');
  } finally {
    await page.unmount();
  }
});

/** A fixture whose desktop stops answering, as the phone's transport reports `away()`, once `link.away` is set. */
function goesAway(fixture: string, away: () => Error) {
  const link = { away: false };
  const { api, commands } = recorded(fixture, (_request, result) => {
    if (link.away) throw away();
    return result;
  });
  const command = (async (request: AnyCommandEnvelope) => {
    if (link.away) throw away();
    return api.command(request as never);
  }) as NativeAIAPI['command'];
  return { link, commands, api: { ...api, command } };
}

for (const [why, words, away] of [
  ['goes out of reach', 'Can\'t reach your desktop', () => new DesktopUnreachable('Failed to fetch')],
  ['refuses this phone at its address', 'Your desktop doesn\'t accept this phone at this address',
    () => new DesktopRefused()],
] as const) {
  test(`a task open while the desktop ${why} says so on every screen, and offers nothing that would not go through `
    + 'until Try again reaches it', async () => {
    const { api, link, commands } = goesAway('dispatch', away);
    const page = await phone(api);
    try {
      await openTask(page, 'Add inline validation to the signup form');
      link.away = true;
      await page.click(page.find('.team-roster [data-approval-primary]')!);
      await until(page, () => page.has('.remote-task .remote-offline'));
      assert.ok(text(page.find('.remote-task .remote-offline')).startsWith(words), 'the task says why');
      assert.ok(page.has(`.remote-top [aria-label="${words}"]`), 'and so does its header, not Live');
      assert.ok(page.has('.team-roster [data-approval-primary]:disabled'), 'Allow once waits for the desktop');
      assert.ok(page.has('.team-roster .role-planner button.deny:disabled', 'Deny'), 'Deny, full size on the phone');
      assert.ok(page.has('.remote-dock textarea:disabled'), 'the composer waits for the desktop');
      assert.equal(page.find('.remote-dock textarea')?.getAttribute('placeholder'), words);
      assert.equal(page.has('.remote-top button[aria-label="More for this task"]'), false, 'no Pause or Stop task…');
      assert.deepEqual(commands.filter(({ command }) => command === 'decide_approval'), [], 'nothing was decided');
      await page.click(page.find('.remote-top button', 'Tasks')!);
      assert.ok(page.has('.remote-task-row:disabled'), 'the tasks it last saw open nothing');
      assert.equal(page.has('button[aria-label="New task"]'), false, 'and nothing new can start');
      await page.click([...page.root.querySelectorAll('.remote-tabs button')]
        .find((tab) => text(tab).startsWith('Approvals')) as Element);
      assert.ok(text(page.find('.remote-offline')).startsWith(words), 'the Approvals tab says why');
      assert.ok(page.has('.approvals-list [data-approval-primary]:disabled'), 'no decision from the Approvals tab');
      link.away = false;
      await page.click(page.find('.remote-offline button', 'Try again')!);
      await until(page, () => !page.has('.remote-offline'));
      assert.equal(page.has('.approvals-list [data-approval-primary]:disabled'), false, 'reached again, it decides');
      assert.ok(page.has('.remote-top [aria-label="Live"]'), 'and is Live');
    } finally {
      await page.unmount();
    }
  });
}

/** A finger pulling `target` down from `from` to `to`, then letting go. */
async function pull(target: Element, from: number, to: number): Promise<void> {
  const touch = (type: string, clientY?: number) => target.dispatchEvent(Object.assign(
    new window.Event(type, { bubbles: true }), { touches: clientY === undefined ? [] : [{ clientY }] }));
  await React.act(async () => { touch('touchstart', from); });
  await React.act(async () => { touch('touchmove', to); });
  await settle();
  await React.act(async () => { touch('touchend'); });
  await settle();
}

test('pulling a screen down from its top and letting go reads everything again; a short pull reads nothing',
  async () => {
    const { api, reads } = recorded('running');
    const page = await phone(api);
    const bootstraps = () => reads.filter(({ read }) => read === 'bootstrap').length;
    try {
      const before = bootstraps();
      await pull(page.find('.remote-scroll')!, 100, 130);
      assert.equal(bootstraps(), before, 'a short pull reads nothing');
      const list = page.find('.remote-scroll')!;
      Object.assign(list, { scrollTop: 40 });
      await pull(list, 100, 220);
      assert.equal(bootstraps(), before, 'nor does a pull inside a list already scrolled down, which only scrolls it');
      Object.assign(list, { scrollTop: 0 });
      await pull(page.find('.remote-scroll')!, 100, 220);
      await until(page, () => bootstraps() > before);
      assert.equal(bootstraps(), before + 1, 'the task list reads again');
      await openTask(page, 'Design and validate the launch brief');
      const opened = bootstraps();
      await pull(page.find('.remote-task .remote-scroll')!, 100, 220);
      await until(page, () => bootstraps() > opened);
      assert.equal(bootstraps(), opened + 1, 'and so does a task');
    } finally {
      await page.unmount();
    }
  });

for (const [back, readAgain] of [
  ['the stream reconnects', (reconnect: readonly (() => void)[]) => { for (const listener of reconnect) listener(); }],
  ['the page shows again', () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new window.Event('visibilitychange'));
  }],
] as const) {
  test(`a read that failed while the desktop was away leaves no "That didn't go through" once ${back} and the phone `
    + 'has read everything again', async () => {
    const { api, link } = goesAway('running', () => new DesktopUnreachable('Failed to fetch'));
    const reconnect: Array<() => void> = [];
    const page = await phone(api, { ...PAIRED, onReconnect: (listener: () => void) => {
      reconnect.push(listener);
      return () => undefined;
    } });
    try {
      link.away = true;
      await pull(page.find('.remote-scroll')!, 100, 220);
      await until(page, () => page.has('.remote-offline'));
      assert.ok(page.has('.remote-offline'), 'the pull found the desktop away');
      link.away = false;
      await React.act(async () => { readAgain(reconnect); });
      await until(page, () => !page.has('.remote-offline'));
      for (let tries = 0; tries < 5; tries += 1) await settle();
      assert.ok(page.has('.remote-top [aria-label="Live"]'), 'the phone is Live again');
      assert.ok(page.has('.remote-task-row'), 'and shows what it just read');
      assert.equal(page.has('.remote-error'), false, 'with no stale "That didn\'t go through" over it');
    } finally {
      Reflect.deleteProperty(document, 'visibilityState');
      await page.unmount();
    }
  });
}

test('Stop task… asks in a sheet that names what stops, and stops only once confirmed', async () => {
  const { api, commands } = recorded('running');
  const page = await phone(api);
  try {
    await openTask(page, 'Design and validate the launch brief');
    await page.click(page.find('.remote-top button[aria-label="More for this task"]')!);
    await page.click(page.find('[role=menuitem]', 'Stop task…')!);
    assert.equal(text(sheet(page)?.querySelector('.sheet-title')), 'Stop this task?');
    assert.match(text(sheet(page)), /will be asked to stop/);
    assert.deepEqual(commands.filter(({ command }) => command === 'stop_task'), [], 'nothing stops before confirming');
    await page.click([...sheet(page)!.querySelectorAll('button')].find((button) => text(button) === 'Stop task')!);
    await until(page, () => commands.some(({ command }) => command === 'stop_task'));
    assert.equal(commands.filter(({ command }) => command === 'stop_task').length, 1);
    assert.equal(page.has('.remote-sheet'), false, 'the sheet closes');
  } finally {
    await page.unmount();
  }
});

test('a seat opens its sheet in the desktop Seat panel\'s words: the full objective, the older file it works from and '
  + 'who saved the newer one, the model and account, its files by name and a message box', async () => {
  const page = await phone(recorded('running').api);
  const open = async (name: string) => {
    await page.click([...page.root.querySelectorAll('.team-roster .row-open')]
      .find((button) => text(button.querySelector('strong')) === name) as Element);
    return sheet(page);
  };
  try {
    await openTask(page, 'Design and validate the launch brief');
    const codex = await open('Codex');
    assert.equal(text(codex?.querySelector('.sheet-title')), 'Codex · Personal Plus');
    assert.match(text(codex), /Review the brief revision against the acceptance criteria/);
    assert.match(text(codex), new RegExp('Working from an older launch-brief\\.md\\. Claude Cowork saved a newer '
      + 'version at \\d\\d:\\d\\d, after this step began\\.'));
    assert.match(text(codex), /Model gpt-6-codex · high Account Personal Plus Steps 1 step open/);
    assert.match(text(codex), /Received launch-brief\.md/);
    assert.doesNotMatch(text(codex), /Produced|Made/, 'nothing produced: no section');
    assert.equal(page.has('.remote-sheet button.file-row'), false, 'files by name: the phone previews no file');
    assert.equal(codex?.querySelector('textarea')?.getAttribute('placeholder'), 'Message Codex…');
    await page.key(codex!, 'Escape');
    assert.match(text(await open('Claude Cowork')), /Produced launch-brief\.md/);
  } finally {
    await page.unmount();
  }
});

test('the Approvals tab lists every waiting decision with who asks and in which task, the earlier ones folded',
  async () => {
    const page = await phone(recorded('running').api);
    try {
      await page.click([...page.root.querySelectorAll('.remote-tabs button')]
        .find((tab) => text(tab).startsWith('Approvals')) as Element);
      await until(page, () => page.has('.approval-full'));
      assert.ok(page.has('.remote-tabs button[aria-current=page]'));
      assert.match(text(page.find('.remote-tabs button[aria-current=page]')), /^Approvals/);
      assert.equal(page.root.querySelectorAll('.approval-full').length, 1);
      const shown = text(page.find('.approvals-list'));
      for (const words of ['Planner · Add inline validation to the signup form', 'Earlier decisions (1)']) {
        assert.ok(shown.includes(words), `the tab says ${words}: ${shown}`);
      }
      assert.doesNotMatch(shown, /\basks\b/, 'who asks is named, never an account that seems to ask');
      assert.match(shown, /Ch Planner · Add inline validation/, 'the planner\'s monogram before its word');
      assert.equal(page.root.querySelectorAll('.approval-full [data-approval-primary]').length, 1);
      assert.ok(page.has('.approval-full button.deny', 'Deny'), 'Deny, full size on the phone');
      assert.equal(page.has('.approvals-list details.technical-details'), false,
        'technical details stay on the desktop');
    } finally {
      await page.unmount();
    }
  });

test('New task starts a goal from the phone, planned on Auto', async () => {
  const { api, commands } = recorded('running');
  const page = await phone(api);
  try {
    await page.click(page.find('button[aria-label="New task"]')!);
    const goal = page.find('.remote-new textarea')!;
    assert.ok(page.has('.remote-new button:disabled', 'Start task'), 'Start task waits for a goal');
    await page.type(goal, 'Draft the launch email');
    await page.click(page.find('.remote-new button', 'Start task')!);
    await until(page, () => commands.some(({ command }) => command === 'create_task'));
    const payload = commands.find(({ command }) => command === 'create_task')!.payload as
      { goal: string; agentFolder?: string };
    assert.equal(payload.goal, 'Draft the launch email');
    assert.equal(payload.agentFolder, '.', 'a task from the phone starts its sessions in the workspace folder');
  } finally {
    await page.unmount();
  }
});

test('while its first read is out the phone draws skeleton rows, and claims no live link until the desktop answers',
  async () => {
    const page = await mount(React.createElement(RemoteApp, { api: recorded('loading').api, transport: PAIRED }));
    try {
      await until(page, () => page.has('.remote-skeleton'));
      assert.ok(page.has('.remote-skeleton'), 'skeleton rows, not "No tasks yet."');
      assert.doesNotMatch(text(page.root), /No tasks yet/);
      assert.equal(page.has('.remote-top [aria-label="Live"]'), false, 'no live mark before any answer');
      assert.equal(page.has('.loading-line'), false);
    } finally {
      await page.unmount();
    }
  });

test('while the pairing is checked the phone says it is connecting, never showing the pairing form', async () => {
  const page = await mount(React.createElement(RemoteApp, { api: recorded('running').api,
    transport: { ...PAIRED, session: () => new Promise(() => undefined) } }));
  try {
    assert.match(text(page.root), /Connecting to your desktop…/);
    assert.ok(page.has('[role=progressbar]'));
    assert.equal(page.has('button', 'Pair'), false);
  } finally {
    await page.unmount();
  }
});

test('a desktop out of reach reads as Can\'t reach your desktop with Try again, never as a lost pairing or a raw '
  + 'transport error', async () => {
  let checks = 0;
  const away = await mount(React.createElement(RemoteApp, { api: recorded('running').api, transport: { ...PAIRED,
    session: async () => { checks += 1; throw new DesktopUnreachable('Failed to fetch'); } } }));
  try {
    await until(away, () => away.has('.remote-offline'));
    assert.match(text(away.find('.remote-offline')), /^Can't reach your desktop/);
    assert.equal(away.has('button', 'Pair'), false, 'an unreachable desktop is not a lost pairing');
    assert.doesNotMatch(text(away.root), /Failed to fetch/);
    await away.click(away.find('.remote-offline button', 'Try again')!);
    assert.equal(checks, 2, 'Try again checks again');
  } finally {
    await away.unmount();
  }
  const { api, reads } = recorded('unreachable');
  const page = await phone(api);
  try {
    assert.match(text(page.find('.remote-offline')), /^Can't reach your desktop/);
    assert.match(text(page.find('.remote-offline')), /nothing is lost/);
    assert.doesNotMatch(text(page.root), /Failed to fetch|remote request failed/);
    assert.ok(page.has('.remote-top [aria-label="Can\'t reach your desktop"]'));
    assert.equal(page.has('button[aria-label="New task"]'), false, 'nothing can start while it is out of reach');
    const before = reads.length;
    await page.click(page.find('.remote-offline button', 'Try again')!);
    assert.ok(reads.length > before, 'Try again reads again');
  } finally {
    await page.unmount();
  }
});

test('the refused fixture draws the task list a desktop refuses: its one sentence and Try again, in place of Live',
  async () => {
    const { api, reads } = recorded('refused');
    const page = await phone(api);
    try {
      assert.equal(text(page.find('.remote-offline')), 'Your desktop doesn\'t accept this phone at this address '
        + 'Try again');
      assert.ok(page.has('.remote-top [aria-label="Your desktop doesn\'t accept this phone at this address"]'));
      assert.equal(page.has('button[aria-label="New task"]'), false, 'nothing can start while it refuses the phone');
      assert.equal(page.has('button', 'Pair'), false, 'a refusal is not a lost pairing');
      const before = reads.length;
      await page.click(page.find('.remote-offline button', 'Try again')!);
      assert.ok(reads.length > before, 'Try again reads again');
    } finally {
      await page.unmount();
    }
  });

/**
 * The phone over its own transport and bridge, as the desktop answers it: each request is answered `desk.status`, 200
 * with the fixture's reads; the stream is one the test connects or drops, and a stream retry waits in `retries`.
 */
function overHttp(fixture: string) {
  const { api } = createVisualFixture(`?fixture=${fixture}`);
  const desk = { status: 200 };
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (desk.status !== 200) {
      return answer(desk.status, { error: desk.status === 401 ? 'device is not paired' : 'forbidden' });
    }
    if (url === '/api/session') return answer(200, { deviceId: 'device:phone', csrfToken: 'csrf' });
    const envelope = JSON.parse(String(init?.body)) as never;
    return answer(200, { result: url === '/api/read' ? await api.read(envelope) : await api.command(envelope) });
  }) as typeof globalThis.fetch;
  const streams: Stream[] = [];
  class Stream implements EventSourceLike {
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onopen: (() => void) | null = null;
    readyState = 0;
    constructor() { streams.push(this); }
    close(): void { this.readyState = 2; }
    connect(): void {
      this.readyState = 1;
      this.onopen?.();
    }
    /** The browser gives up on it, as it does when a reconnect is answered other than 200. */
    drop(): void {
      this.readyState = 2;
      this.onerror?.();
    }
  }
  const retries: Array<() => void> = [];
  const transport = createHttpTransport({ fetch, EventSource: Stream, schedule: (run) => { retries.push(run); } });
  return { desk, streams, retries, transport, api: createNativeAIBridge(transport) };
}

/** All a refusal lets the phone know: a phone never paired is refused at an address alike, so it says no more. */
const REFUSED_SENTENCE = 'Your desktop doesn\'t accept this phone at this address';
const REFUSED = new RegExp(`^${REFUSED_SENTENCE}`);

test('a desktop that refuses this phone at its address says so in one sentence in place of Live, keeps the pairing, '
  + 'and an answer later clears it; a revoked device still pairs again', async () => {
  const desktop = overHttp('running');
  const page = await phone(desktop.api, desktop.transport);
  const stream = () => desktop.streams.at(-1)!;
  try {
    stream().connect();
    assert.ok(page.has('.remote-top [aria-label="Live"]'));
    desktop.desk.status = 403;
    await pull(page.find('.remote-scroll')!, 100, 220);
    await until(page, () => page.has('.remote-offline'));
    assert.match(text(page.find('.remote-offline')), new RegExp(`^${REFUSED_SENTENCE} Below is what the phone saw `
      + 'at [^.]+\\. Try again$'), 'a refused read says so in one sentence, dating the list it keeps, and Try again');
    assert.equal(page.has('.remote-top [aria-label="Live"]'), false, 'and is not marked Live');
    assert.equal(page.has('button', 'Pair'), false, 'no pairing form: a refusal is not a lost pairing');
    assert.doesNotMatch(text(page.root), /forbidden|That didn't go through|Can't reach your desktop/);
    await page.click(page.find('.remote-offline button', 'Try again')!);
    assert.match(text(page.find('.remote-offline')), REFUSED, 'Try again, still refused, says the same');
    desktop.desk.status = 200;
    await page.click(page.find('.remote-offline button', 'Try again')!);
    await until(page, () => !page.has('.remote-offline'));
    assert.ok(page.has('.remote-top [aria-label="Live"]'), 'answered again, it is Live');

    desktop.desk.status = 403;
    stream().drop();
    desktop.retries.shift()!();
    await until(page, () => page.has('.remote-offline'));
    assert.match(text(page.find('.remote-offline')), REFUSED, 'a refused stream says so before any read');
    assert.equal(page.has('.remote-top [aria-label="Live"]'), false);
    desktop.desk.status = 200;
    stream().drop();
    desktop.retries.shift()!();
    await until(page, () => stream().readyState === 0);
    stream().connect();
    await until(page, () => !page.has('.remote-offline'));
    assert.ok(page.has('.remote-top [aria-label="Live"]'), 'the stream back, it is Live');

    desktop.desk.status = 401;
    stream().drop();
    desktop.retries.shift()!();
    await until(page, () => page.has('button', 'Pair'));
    assert.ok(page.has('button', 'Pair'), 'a revoked device returns to pairing');
  } finally {
    await page.unmount();
  }
});

test('a phone opened while its desktop refuses it at this address says so, never as a pairing form', async () => {
  const desktop = overHttp('running');
  desktop.desk.status = 403;
  const page = await mount(React.createElement(RemoteApp, { api: desktop.api, transport: desktop.transport }));
  try {
    await until(page, () => page.has('.remote-offline') || page.has('button', 'Pair'));
    assert.equal(page.has('button', 'Pair'), false, 'a refusal is not a lost pairing');
    assert.equal(text(page.find('.remote-offline')), `${REFUSED_SENTENCE} Try again`, 'one sentence and Try again');
    desktop.desk.status = 200;
    await page.click(page.find('.remote-offline button', 'Try again')!);
    await until(page, () => page.has('.remote-task-row'));
    assert.ok(page.has('.remote-task-row'), 'Try again checks again and opens the task list');
  } finally {
    await page.unmount();
  }
});

test('an error the desktop answers with is said in words on the phone, with no raw text', async () => {
  const { api } = recorded('running', (request, result) => {
    if (request.read === 'activity') throw new Error('task revision conflict: expected 3, current 4');
    return result;
  });
  const page = await phone(api);
  try {
    await until(page, () => page.has('.remote-error'));
    assert.match(text(page.find('.remote-error')), /^That didn't go through\./);
    assert.doesNotMatch(text(page.root), /revision conflict/);
  } finally {
    await page.unmount();
  }
});

test('pairing asks for the code with where to find it, folds the phone\'s name, and words a refused code', async () => {
  const page = await mount(React.createElement(RemoteApp, { api: recorded('running').api, transport: { ...PAIRED,
    session: async () => undefined,
    pair: async () => { throw new Error('pairing code is invalid or expired'); } } }));
  try {
    await until(page, () => page.has('button', 'Pair'));
    assert.doesNotMatch(text(page.root), /characters|minutes/, 'how long a code is and lasts is the desktop\'s to say');
    assert.match(text(page.root), /open Settings › Phone/, 'the code is where the desktop shows it, Settings › Phone');
    assert.doesNotMatch(text(page.root), /Remote control/, 'the desktop has no Remote control page');
    assert.ok(page.has('details summary', 'Name this phone'), 'the phone\'s name is folded');
    await page.type(page.find('.remote-pairing input')!, 'K7Q4XM29PD');
    await page.click(page.find('button', 'Pair')!);
    await until(page, () => page.has('[role=alert]'));
    assert.equal(text(page.find('[role=alert]')),
      'That code didn\'t work or has expired. Show a new code on your desktop.');
  } finally {
    await page.unmount();
  }
});

test('Pair waits for a code the desktop could have issued, so a mistyped one never spends one of its tries', async () => {
  const tried: string[] = [];
  const page = await mount(React.createElement(RemoteApp, { api: recorded('running').api, transport: { ...PAIRED,
    session: async () => undefined,
    pair: async (code: string) => { tried.push(code); throw new Error('pairing code is invalid or expired'); } } }));
  try {
    await until(page, () => page.has('button', 'Pair'));
    const input = page.find('.remote-pairing input')!;
    for (const code of ['K7Q4XM29P0', 'K7Q4XM29P1', 'K7Q4XM29PO', 'K7Q4XM29PI', 'K7Q4XM29']) {
      await page.type(input, code);
      assert.ok(page.has('button:disabled', 'Pair'), `${code} is no code the desktop issues`);
    }
    await page.type(input, 'k7q4xm29pd');
    assert.equal(page.has('button:disabled', 'Pair'), false, 'one it could have issued, however it is cased');
    await page.click(page.find('button', 'Pair')!);
    assert.deepEqual(tried, ['K7Q4XM29PD']);
  } finally {
    await page.unmount();
  }
});

test('the phone page covers the screen and keeps its controls inside the safe area: the composer clears the bottom '
  + 'inset and the sides clear the landscape insets', async () => {
  const root = new URL('../renderer/', import.meta.url);
  const [html, css] = await Promise.all([readFile(new URL('remote/index.html', root), 'utf8'),
    readFile(new URL('styles/remote.css', root), 'utf8')]);
  assert.match(html, /<meta name="viewport" content="[^"]*viewport-fit=cover/);
  assert.match(css, /\.remote-dock\s*\{[^}]*env\(safe-area-inset-bottom/);
  assert.match(css, /env\(safe-area-inset-left/);
  assert.match(css, /env\(safe-area-inset-right/);
});
