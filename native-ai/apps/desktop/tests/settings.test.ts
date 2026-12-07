import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  createDesktopAppController, type DesktopAppState, type ViewProps,
} from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import type { DesktopViewId } from '../renderer/navigation.ts';
import { activeElement, mount, text } from './dom.ts';
import { importView } from './tsx-views.ts';

type View<P> = (props: P) => React.JSX.Element | null;

const { AppShell } = await importView<{ AppShell: View<ViewProps> }>('../renderer/app-shell.tsx');

async function fixtureState(fixture: string, view?: DesktopViewId): Promise<DesktopAppState> {
  const { api, initialView } = createVisualFixture(`?fixture=${fixture}`);
  const controller = createDesktopAppController(api);
  controller.selectView(view ?? initialView);
  await controller.start();
  // Phone access is read when its section opens.
  if (view === 'phone') await controller.loadRemoteControl();
  return controller.getState();
}

/** A controller stand-in that records each call by name and answers it at once. */
function recordingApp(): { app: ViewProps['app']; calls: Array<[string, unknown[]]> } {
  const calls: Array<[string, unknown[]]> = [];
  const app = new Proxy({}, { get: (_, name) => (...args: unknown[]) => {
    calls.push([String(name), args]);
    return Promise.resolve();
  } }) as ViewProps['app'];
  return { app, calls };
}
const called = (calls: Array<[string, unknown[]]>, name: string) => calls.filter(([method]) => method === name)
  .map(([, args]) => args);
/** The policy each recorded edit would make. */
const edits = (calls: Array<[string, unknown[]]>) => called(calls, 'editPolicy')
  .map(([json]) => JSON.parse(json as string) as Record<string, Record<string, unknown>>);

type Page = Awaited<ReturnType<typeof mount>>;
async function open(page: Page, label: string): Promise<void> {
  const summary = [...page.root.querySelectorAll('summary')].find((item) => item.textContent?.startsWith(label));
  if (!summary?.parentElement) throw new Error(`no fold ${label}`);
  await page.toggle(summary.parentElement);
}
/** The words of the settings section titled `title`. */
const section = (page: Page, title: string) => text([...page.root.querySelectorAll('.setting-section')]
  .find((element) => element.querySelector('h2')?.textContent === title));

test('Settings opens on Planner among five sections, under one title', async () => {
  const controller = await (async () => {
    const { api, initialView } = createVisualFixture('?fixture=running');
    const made = createDesktopAppController(api);
    made.selectView(initialView);
    await made.start();
    return made;
  })();
  const page = await mount(React.createElement(function Live() {
    const state = React.useSyncExternalStore(controller.subscribe, controller.getState);
    return React.createElement(AppShell, { app: controller, state });
  }));
  try {
    await page.click(page.find('.rail-foot button', 'Settings')!);
    assert.equal(controller.getState().view, 'planner');
    assert.ok(page.has('h1', 'Settings'));
    const tabs = [...page.root.querySelectorAll('nav[aria-label="Settings sections"] button')]
      .map((button) => button.textContent);
    assert.deepEqual(tabs, ['Planner', 'General', 'Phone', 'Data', 'Advanced']);
    await page.click(page.find('nav[aria-label="Settings sections"] button', 'Advanced')!);
    assert.equal(controller.getState().view, 'advanced');
  } finally { await page.unmount(); }
});

test('Planner: who plans with its technical details, its instructions, new tasks with limits '
  + 'folded, and what it knows about each model', async () => {
  const state = await fixtureState('settings');
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(AppShell, { app, state }));
  try {
    const titles = [...page.root.querySelectorAll('.setting-section h2')].map((title) => title.textContent);
    assert.deepEqual(titles, ['Who plans', 'Planner instructions', 'New tasks',
      'What the planner knows about each model']);
    assert.match(section(page, 'Who plans'), new RegExp('The planner, a chat or an official client, chooses each '
      + 'step\\. A task may choose another in its Plan dialog\\.'));
    assert.ok(page.has('.setting-section summary', 'Technical details'));

    await page.type(page.find('textarea[aria-label="Planner instructions"]')!, 'Prefer Codex for code.');
    const [[notes]] = called(calls, 'editModelNotes') as Array<[{ plannerInstructions: string }]>;
    assert.equal(notes.plannerInstructions, 'Prefer Codex for code.');

    assert.equal(page.has('select[aria-label="Start with"]'), false, 'no preset to start new tasks with');
    assert.match(section(page, 'New tasks'), /^New tasks Seats working at once More options \(4\) Limits/,
      'new tasks start with their seats working at once, the rest folded');
    assert.ok(page.has('.setting-section summary', 'Limits · longest turn 120 min'));
    await open(page, 'Limits');
    assert.match(section(page, 'New tasks'), /Longest turn \(minutes\).*Send each step without asking first/);

    assert.match(section(page, 'What the planner knows about each model'),
      /Refresh from the web Asks about notes older than 30 days and models with none, one vendor a turn, in a task in that chat\./);
    assert.equal(page.has('button', 'Preview'), false, 'no preview step to press');
    // Each provider's plan field says what goes in it and what it is for: the refresh looks up that plan's limits.
    const plan = page.find('.note-plan input')!;
    assert.match(plan.getAttribute('placeholder') ?? '', /^Its name, such as Plus, Pro or Max/);
    assert.match(section(page, 'What the planner knows about each model'),
      /Your \S.* plan .*The refresh says what that plan allows\./);
  } finally { await page.unmount(); }
});

/**
 * The settings fixture with a DeepSeek account allowed and offering its chat, which plans and does not search the web,
 * and its Search mode, which searches the web and does not plan.
 */
function withDeepSeek(loaded: DesktopAppState): DesktopAppState {
  const [shown] = loaded.connections!.targets;
  const deepseek = (nativeModeId: string, plans: boolean, searchesWeb: boolean) => ({ ...shown!, plans, searchesWeb,
    surfaceId: `deepseek/${nativeModeId}`, identity: { ...shown!.identity, providerId: 'deepseek',
      accountBindingId: 'deepseek-home', nativeModeId, modelId: 'provider_default', effortId: 'provider_default',
      targetId: `deepseek/${nativeModeId}#provider_default` } });
  const policy = JSON.parse(loaded.policyDraft) as { providers: Record<string, unknown> };
  const allowed = { enabled: true,
    models: { provider_default: { enabled: true, efforts: { provider_default: true } } } };
  policy.providers.deepseek = { accounts: { 'deepseek-home': { enabled: true,
    modes: { chat: allowed, search: allowed } } } };
  const policyDraft = JSON.stringify(policy, null, 2);
  return { ...loaded, policyDraft, policy: { ...loaded.policy!, policyJson: policyDraft }, connections: {
    ...loaded.connections!, targets: [...loaded.connections!.targets, deepseek('chat', true, false),
      deepseek('search', false, true)],
  } };
}

// DeepSeek's chat, sent the refresh with Search off, refused it for want of web access; DeepSeek Search searches the
// web but cannot plan, and the refresh chat plans its refresh (owner, 2026-11-17).
test('What the planner knows: the notes refresh in the chat the user sets, among the chats that search the web and '
  + 'can plan, and in no other, while the planner list stays the chats and official clients that can plan',
  async () => {
  const loaded = withDeepSeek(await fixtureState('settings'));
  const { app } = recordingApp();
  const page = await mount(React.createElement(AppShell, { app, state: loaded }));
  try {
    assert.deepEqual(choices(page.find('select[aria-label="Planner"]')!),
      ['*openai/chat/gpt-6#high', 'anthropic/cowork/claude-opus#high', 'openai/coding_agent/gpt-6-codex#high',
        'anthropic/coding_agent/claude-opus#high', 'deepseek/chat#provider_default']);
    const select = page.find('select[aria-label="Refresh in"]')!;
    assert.deepEqual(choices(select), ['*openai/chat/gpt-6#high'], 'DeepSeek Search searches but cannot plan');
    assert.equal(page.has('.notes-actions button:disabled', 'Refresh from the web'), false);
  } finally { await page.unmount(); }
  const planning = await mount(React.createElement(AppShell, { app, state: { ...loaded,
    connections: { ...loaded.connections!, targets: loaded.connections!.targets.filter(({ plans }) => plans)
      .map((target) => ({ ...target, searchesWeb: false })) } } }));
  try {
    assert.match(section(planning, 'What the planner knows about each model'),
      /No chat that both searches the web and can plan is allowed and available yet\./);
  } finally { await planning.unmount(); }

  const policy = JSON.parse(loaded.policyDraft) as { model_notes: { refresh_target: unknown } };
  policy.model_notes.refresh_target = null;
  const none = JSON.stringify(policy, null, 2);
  const unset = await mount(React.createElement(AppShell, { app, state: { ...loaded, policyDraft: none,
    policy: { ...loaded.policy!, policyJson: none } } }));
  try {
    assert.equal(choices(unset.find('select[aria-label="Refresh in"]')!)[0], '*Choose a chat…');
    assert.ok(unset.has('.notes-actions button:disabled', 'Refresh from the web'), 'nothing is picked in its place');
    assert.match(section(unset, 'What the planner knows about each model'),
      /Choose the chat that refreshes the notes\./);
  } finally { await unset.unmount(); }
});

test('one save bar names every unsaved change, previews the policy by itself, and saves notes and policy together',
  async () => {
    const loaded = await fixtureState('settings');
    const policy = JSON.parse(loaded.policyDraft) as { router: { reuse_session: boolean } };
    policy.router.reuse_session = false;
    const draft = JSON.stringify(policy, null, 2);
    const notes = loaded.modelNotes!.notes;
    const changed: DesktopAppState = { ...loaded, policyDraft: draft,
      modelNotesDraft: { ...notes, plannerInstructions: 'Prefer Codex for code.' } };
    const { app, calls } = recordingApp();
    const page = await mount(React.createElement(AppShell, { app, state: changed }));
    try {
      assert.equal(page.root.querySelectorAll('.save-bar').length, 1, 'one save bar');
      assert.match(text(page.find('.save-bar')),
        /^Unsaved changes · who plans and planner instructions/);
      await new Promise((resolve) => setTimeout(resolve, 450));
      assert.deepEqual(called(calls, 'previewPolicy'), [[]], 'the change is previewed once, by itself');
      assert.ok(page.has('.save-bar button:disabled', 'Save'), 'nothing saves before the preview');
    } finally { await page.unmount(); }

    const previewed: DesktopAppState = { ...changed, policyPreview: { revision: 2, 
      eligibleTargetIds: ['openai/chat/gpt-6#high'], errors: [], affectedQueuedAttemptIds: ['attempt:1'],
      affectedActiveSessionIds: ['session:codex'] } };
    const saving = recordingApp();
    const ready = await mount(React.createElement(AppShell, { app: saving.app, state: previewed }));
    try {
      assert.match(text(ready.find('.save-bar')), /1 waiting step will not be sent\./);
      await ready.click(ready.find('.save-bar button', 'Save')!);
      assert.deepEqual(saving.calls.map(([name]) => name).filter((name) => name.startsWith('save')),
        ['saveModelNotes', 'savePolicy']);
      await ready.click(ready.find('.save-bar button', 'Discard')!);
      assert.deepEqual(called(saving.calls, 'discardModelNotes'), [[]]);
      assert.deepEqual(called(saving.calls, 'editPolicy'), [[loaded.policy!.policyJson]]);
    } finally { await ready.unmount(); }

    const accounts = renderToStaticMarkup(React.createElement(AppShell, { app,
      state: { ...changed, modelNotesDraft: undefined, view: 'accounts' } }));
    assert.equal(accounts.match(/class="save-bar"/g)?.length, 1, 'Accounts saves its tree through the same bar');
  });

test('Planner: a model note opens its editor from its own name or from Edit notes in its ⋯, beside Remove',
  async () => {
    const state = await fixtureState('settings');
    const { app, calls } = recordingApp();
    const page = await mount(React.createElement(AppShell, { app, state }));
    try {
      const row = () => page.find('.note-row')!;
      assert.equal([...row().querySelectorAll('button')].some((button) => button.textContent === 'Edit'), false,
        'no Edit link beside the ⋯');
      const name = page.find('.note-row button.note-open')!;
      assert.equal(name.getAttribute('aria-expanded'), 'false');
      await page.click(name);
      assert.equal(row().querySelectorAll('.note-editor textarea').length, 2, 'its strengths and weaknesses open in place');
      assert.equal(row().querySelector('button.note-open')!.getAttribute('aria-expanded'), 'true');
      await page.click(name);
      assert.equal(row().querySelectorAll('.note-editor').length, 0);
      await page.click(page.find('.note-row .overflow-trigger')!);
      assert.deepEqual([...page.root.querySelectorAll('[role=menuitem]')].map((item) => item.textContent),
        ['Edit notes', 'Remove'], 'how to edit is named where Remove is');
      await page.click(page.find('[role=menuitem]', 'Edit notes')!);
      assert.equal(row().querySelectorAll('.note-editor textarea').length, 2, 'Edit notes opens the same editor');
      await page.click(page.find('.note-row .overflow-trigger')!);
      assert.deepEqual([...page.root.querySelectorAll('[role=menuitem]')].map((item) => item.textContent),
        ['Close notes', 'Remove'], 'and closes it again');
      await page.click(page.find('[role=menuitem]', 'Remove')!);
      assert.equal(called(calls, 'editModelNotes').length, 1);
    } finally { await page.unmount(); }
  });

test('Save asks running turns to stop only once the owner ticks it, and waits while the preview has errors',
  async () => {
    const loaded = await fixtureState('settings');
    const policy = JSON.parse(loaded.policyDraft) as { router: { reuse_session: boolean } };
    policy.router.reuse_session = false;
    const preview = { revision: 2, eligibleTargetIds: ['openai/chat/gpt-6#high'],
      errors: [], affectedQueuedAttemptIds: [], affectedActiveSessionIds: ['session:codex'] };
    const changed: DesktopAppState = { ...loaded, policyDraft: JSON.stringify(policy, null, 2),
      policyPreview: preview };
    const { app, calls } = recordingApp();
    const page = await mount(React.createElement(AppShell, { app, state: changed }));
    try {
      assert.match(text(page.find('.save-bar')), /Also ask 1 running turn it affects to stop/);
      await page.click(page.find('.save-bar button', 'Save')!);
      assert.deepEqual(called(calls, 'savePolicy'), [[false]], 'running turns keep going unless the owner asks');
      await page.click(page.find('.save-bar input[type=checkbox]')!);
      await page.click(page.find('.save-bar button', 'Save')!);
      assert.deepEqual(called(calls, 'savePolicy'), [[false], [true]]);
    } finally { await page.unmount(); }

    const refused = await mount(React.createElement(AppShell, { app, state: { ...changed,
      policyPreview: { ...preview, errors: ['provider "openai" permits two accounts of one kind'] } } }));
    try {
      assert.match(text(refused.find('.save-bar [role=alert]')), /permits two accounts of one kind/);
      assert.ok(refused.has('.save-bar button:disabled', 'Save'), 'a preview with errors saves nothing');
    } finally { await refused.unmount(); }
  });

/** The value and words of each option of `select`, and which is chosen. */
const choices = (select: Element) => [...select.querySelectorAll('option')]
  .map((option) => `${option.selected ? '*' : ''}${option.value || option.textContent}`);

test('Planner: one list of the chats and official clients that can plan, with no automatic choice and no fallback',
  async () => {
  const state = await fixtureState('settings');
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(AppShell, { app, state }));
  try {
    assert.equal(page.has('.setting-section [role=radio]', 'Automatic'), false);
    assert.doesNotMatch(section(page, 'Who plans'), /If it's unavailable/);
    const select = page.find('select[aria-label="Planner"]')!;
    assert.deepEqual(choices(select), ['*openai/chat/gpt-6#high', 'anthropic/cowork/claude-opus#high',
      'openai/coding_agent/gpt-6-codex#high', 'anthropic/coding_agent/claude-opus#high'],
    'the chats and the official clients that can plan side by side, never Deep Research');
    await page.choose(select, 'anthropic/cowork/claude-opus#high');
    assert.deepEqual(edits(calls).at(-1)!.router!.planner, {
      providerId: 'anthropic', accountBindingId: 'anthropic-team', nativeModeId: 'cowork', modelId: 'claude-opus',
      effortId: 'high',
    });
  } finally { await page.unmount(); }
});

test('Planner: the setting that keeps each task with one planner names a conversation, not a chat, since an official '
  + 'client may plan', async () => {
  const page = await mount(React.createElement(AppShell, { app: recordingApp().app,
    state: await fixtureState('settings') }));
  try {
    const words = section(page, 'Who plans');
    assert.match(words, /Keep each task on its own planner conversation/);
    assert.doesNotMatch(words, /planner chat/);
  } finally { await page.unmount(); }
});

test('Planner: with none chosen it asks for one, and says when nothing can plan yet', async () => {
  const loaded = await fixtureState('settings');
  const policy = JSON.parse(loaded.policyDraft) as { router: { planner: unknown } };
  policy.router.planner = null;
  const state: DesktopAppState = { ...loaded, policyDraft: JSON.stringify(policy, null, 2) };
  const page = await mount(React.createElement(AppShell, { app: recordingApp().app, state }));
  try {
    assert.equal(choices(page.find('select[aria-label="Planner"]')!)[0], '*Choose a planner…');
    assert.match(section(page, 'Who plans'),
      /No planner is chosen, so each new task waits until you choose one in its Plan dialog\./);
  } finally { await page.unmount(); }
  const none = await mount(React.createElement(AppShell, { app: recordingApp().app,
    state: { ...state, connections: { ...loaded.connections!, targets: [] } } }));
  try {
    assert.match(section(none, 'Who plans'),
      /No chat or official client that can plan is both allowed and available yet\./);
  } finally { await none.unmount(); }
});

test('Planner: with targets that can plan connected and available but none allowed, it names the step that allows '
  + 'one', async () => {
  const loaded = await fixtureState('settings');
  const policy = JSON.parse(loaded.policyDraft) as { providers: unknown; router: { planner: unknown } };
  policy.providers = {};
  policy.router.planner = null;
  const state: DesktopAppState = { ...loaded, policyDraft: JSON.stringify(policy, null, 2) };
  assert.ok(state.connections!.targets.some(({ plans, availability }) => plans && availability === 'available'));
  const page = await mount(React.createElement(AppShell, { app: recordingApp().app, state }));
  try {
    assert.ok(page.has('select[aria-label="Planner"]:disabled'), 'nothing can be chosen');
    const words = section(page, 'Who plans');
    assert.match(words,
      /No model that can plan is allowed yet\. Allow one under Accounts, in What this account may use\./);
    assert.doesNotMatch(words, /both allowed and available/);
  } finally { await page.unmount(); }
  // Allowing a model would not help while none that can plan is available.
  const unavailable = await mount(React.createElement(AppShell, { app: recordingApp().app, state: { ...state,
    connections: { ...state.connections!, targets: state.connections!.targets.map((target) =>
      ({ ...target, availability: 'unavailable' as const })) } } }));
  try {
    assert.match(section(unavailable, 'Who plans'),
      /No chat or official client that can plan is both allowed and available yet\./);
  } finally { await unavailable.unmount(); }
});

test('Planner: a chosen planner that is unavailable says so, and no other chat stands in for it', async () => {
  const loaded = await fixtureState('settings');
  const policy = JSON.parse(loaded.policyDraft) as { router: { planner: unknown } };
  policy.router.planner = { providerId: 'openai', accountBindingId: 'openai-personal', nativeModeId: 'chat',
    modelId: 'gpt-retired', effortId: 'high' };
  const state: DesktopAppState = { ...loaded, policyDraft: JSON.stringify(policy, null, 2) };
  const page = await mount(React.createElement(AppShell, { app: recordingApp().app, state }));
  try {
    assert.match(section(page, 'Who plans'), /Your planner is unavailable/);
    assert.equal(choices(page.find('select[aria-label="Planner"]')!)[0], '*Choose a planner…');
  } finally { await page.unmount(); }
});

test('General: keep this Mac awake and the update; the provider terms are setup\'s, not Settings\'', async () => {
  const state = await fixtureState('settings', 'general');
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(AppShell, { app, state }));
  try {
    const keep = page.find('button[role=switch]', 'Keep awake while tasks run')!;
    assert.equal(keep.getAttribute('aria-checked'), 'true');
    await page.click(keep);
    const autonomy = edits(calls).at(-1)!.autonomy!;
    assert.equal(autonomy.keep_awake_while_working, false);
    assert.match(section(page, 'Version'), /^Version Version 0\.1\.0 · Up to date$/, 'the version running, first');
    assert.doesNotMatch(text(page.root), /Provider terms|Conflicts with terms/, 'Settings shows no provider terms');
  } finally { await page.unmount(); }
});

test('General: an update ready says what restarting waits for, and one that waits says why in one sentence',
  async () => {
    const loaded = await fixtureState('settings', 'general');
    const version = async (updateStatus: DesktopAppState['updateStatus']) => {
      const page = await mount(React.createElement(AppShell, { app: recordingApp().app,
        state: { ...loaded, updateStatus } }));
      try { return section(page, 'Version'); } finally { await page.unmount(); }
    };
    assert.match(await version({ revision: 2, state: 'ready', version: '0.2.0', runningVersion: '0.1.0' }),
      /^Version Version 0\.1\.0 · Update 0\.2\.0 ready Install and restart Restarting waits until no turn or local /);
    assert.match(await version({ revision: 2, state: 'ready', version: '0.2.0' }), /^Version Update 0\.2\.0 ready/,
      'a build that does not know its version says only the update');
    const waits = await version({ revision: 2, state: 'deferred', version: '0.2.0',
      reason: 'active native turns or local jobs' });
    assert.match(waits, /Update 0\.2\.0 is ready; it installs once no turn or local command is running\./);
    assert.doesNotMatch(waits, /native turns|\.\./, 'in the owner\'s words, one full stop');
  });

test('Phone: on inside the tailnet in one line, the paired phones with Revoke asking first, and pairing another',
  async () => {
    const state = await fixtureState('settings', 'phone');
    const { app, calls } = recordingApp();
    const page = await mount(React.createElement(AppShell, { app, state }));
    try {
      assert.match(section(page, 'Phone access'), /On · studio-mac\.tail1234\.ts\.net, inside your tailnet only/);
      assert.match(section(page, 'Paired phones'), /iPhone .*iPad/);
      await page.click(page.find('button', 'Pair another phone')!);
      assert.deepEqual(called(calls, 'createRemotePairingCode'), [[]]);
      await page.click(page.find('button[aria-label="More for iPhone"]')!);
      await page.click(page.find('[role=menuitem]', 'Revoke…')!);
      assert.equal(text(page.find('.confirm-dialog h2')), 'Revoke iPhone?');
      await page.click(page.find('.confirm-dialog button', 'Revoke')!);
      assert.deepEqual(called(calls, 'revokeRemoteDevice'), [['device:iphone']]);
      await page.click(page.find('button[role=switch][aria-label="Phone access"]')!);
      assert.deepEqual(called(calls, 'turnOffRemoteControl'), [[]]);
    } finally { await page.unmount(); }
  });

test('Phone: access that could not start says so in red, opens its setup to fix, and pairing says it waits for it',
  async () => {
    const loaded = await fixtureState('settings', 'phone');
    const state: DesktopAppState = { ...loaded, remoteControl: { ...loaded.remoteControl!, state: 'failed',
      detail: 'Port 47615 is in use.' } };
    const page = await mount(React.createElement(AppShell, { app: recordingApp().app, state }));
    try {
      assert.ok(page.has('.setting-section .status.tone-failed', 'Couldn\'t start: Port 47615 is in use.'));
      assert.ok(page.has('.setup-steps button', 'Save and restart'), 'the setup is open to fix it');
      assert.match(section(page, 'Paired phones'), /Pairing waits until phone access starts\./);
      assert.doesNotMatch(section(page, 'Paired phones'), /Turn on phone access first/);
    } finally { await page.unmount(); }
  });

test('Advanced › Diagnostics: the event log and what the task used, each in a fold of its own name', async () => {
  const state = await fixtureState('settings', 'advanced');
  const page = await mount(React.createElement(AppShell, { app: recordingApp().app, state }));
  try {
    const diagnostics = [...page.root.querySelectorAll('.setting-section')]
      .find((element) => element.querySelector('h2')?.textContent === 'Diagnostics')!;
    const folds = [...diagnostics.querySelectorAll('summary')].map((summary) => text(summary));
    assert.deepEqual(folds, ['Event log (3)', 'Usage and efficiency · Used 18.4k tokens']);
    await open(page, 'Event log');
    assert.match(section(page, 'Diagnostics'), /artifact_ready from native/);
    assert.ok(page.has('.setting-section button', 'Support bundle…'));
  } finally { await page.unmount(); }
});

test('Data: Export files… and Delete… preview in a dialog first, and deleting asks once more, naming the count',
  async () => {
    const loaded = await fixtureState('settings', 'data');
    const state: DesktopAppState = { ...loaded,
      exportPreview: { revision: 1, previewId: 'export:1', ordinaryFileCount: 2, entries: [
        { artifactId: 'artifact:brief', relativePath: 'working/launch-brief.md', revisionHash: 'sha256:51af…9c2e' },
        { artifactId: 'artifact:notes', relativePath: 'notes/launch-notes.md' },
      ], excludedSensitiveEntries: ['provider credentials'] },
      deletionPreview: { revision: 1, previewId: 'deletion:1', entries: [
        { artifactId: 'artifact:brief', relativePath: 'working/launch-brief.md' },
      ], scopes: [
        { scope: 'generated_files', supported: true, warning: 'Removes files the team made.' },
        { scope: 'provider_content', supported: false, warning: 'Chats stay in each product.' },
      ], applicationRecords: { counts: { tasks: 3, sessions: 5 }, blockers: ['A task is still running.'] } } };
    const { app, calls } = recordingApp();
    const page = await mount(React.createElement(AppShell, { app, state }));
    try {
      await page.click(page.find('button', 'Export files…')!);
      assert.deepEqual(called(calls, 'previewExport'), [[]]);
      assert.match(text(page.find('[role=dialog]')), /2 files .*working\/launch-brief\.md .*notes\/launch-notes\.md/);
      assert.doesNotMatch(text(page.find('[role=dialog]')), /51af/, 'no hash on the default view');
      await page.click(page.find('[role=dialog] button', 'Choose a folder and export')!);
      assert.deepEqual(called(calls, 'executeExport'), [[]]);
      await page.key(activeElement(), 'Escape');

      await page.click(page.find('button', 'Delete…')!);
      assert.deepEqual(called(calls, 'previewDeletion'), [[]]);
      const dialog = text(page.find('[role=dialog]'));
      assert.match(dialog, /3 tasks, 5 sessions/);
      assert.match(dialog, /A task is still running\./, 'why app records cannot be deleted now, beside the button');
      await page.click(page.find('[role=dialog] button', 'Delete 1 file…')!);
      assert.equal(text(page.find('.confirm-dialog h2')), 'Delete 1 file?');
      assert.deepEqual(called(calls, 'executeGeneratedFileDeletion'), [],
        'nothing is deleted before the owner confirms');
      await page.click(page.find('.confirm-dialog button', 'Delete')!);
      assert.deepEqual(called(calls, 'executeGeneratedFileDeletion'), [[]]);
    } finally { await page.unmount(); }
  });

test('Data: the app\'s records wait while something blocks deleting them, and are deleted only once confirmed',
  async () => {
    const loaded = await fixtureState('settings', 'data');
    const preview = { revision: 1, previewId: 'deletion:1', entries: [], scopes: [],
      applicationRecords: { counts: { tasks: 3 }, blockers: ['A task is still running.'] } };
    const { app, calls } = recordingApp();
    const blocked = await mount(React.createElement(AppShell, { app, state: { ...loaded, deletionPreview: preview } }));
    try {
      await blocked.click(blocked.find('button', 'Delete…')!);
      assert.ok(blocked.has('[role=dialog] button:disabled', 'Delete the app\'s records…'));
    } finally { await blocked.unmount(); }

    const free = { ...preview, applicationRecords: { counts: { tasks: 3 }, blockers: [] } };
    const page = await mount(React.createElement(AppShell, { app, state: { ...loaded, deletionPreview: free } }));
    try {
      await page.click(page.find('button', 'Delete…')!);
      await page.click(page.find('[role=dialog] button', 'Delete the app\'s records…')!);
      assert.equal(text(page.find('.confirm-dialog h2')), 'Delete the app\'s records?');
      assert.match(text(page.find('.confirm-dialog')), /3 tasks will be deleted from this app\./);
      assert.deepEqual(called(calls, 'executeApplicationRecordDeletion'), [], 'nothing is deleted before confirming');
      await page.click(page.find('.confirm-dialog button', 'Delete')!);
      assert.deepEqual(called(calls, 'executeApplicationRecordDeletion'), [[]]);
    } finally { await page.unmount(); }
  });

test('Advanced: the policy as JSON folded, local commands, diagnostics, and Show technical details', async () => {
  const state = await fixtureState('settings', 'advanced');
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(AppShell, { app, state }));
  try {
    const titles = [...page.root.querySelectorAll('.setting-section h2')].map((title) => title.textContent);
    assert.deepEqual(titles, ['Policy', 'Local commands', 'Diagnostics', 'Show technical details']);
    assert.ok(page.has('summary', 'Edit policy as JSON'));
    await open(page, 'Edit policy as JSON');
    await page.type(page.find('textarea[aria-label="Policy as JSON"]')!, '{}');
    assert.deepEqual(called(calls, 'editPolicy'), [['{}']]);
    assert.ok(page.has('button', 'Support bundle…'));
    const show = page.find('button[role=switch]', 'Open every Technical details section by default')!;
    assert.equal(show.getAttribute('aria-checked'), 'false');
    await page.click(show);
    assert.equal(page.find('button[role=switch]', 'Open every Technical details section by default')!
      .getAttribute('aria-checked'), 'true');
  } finally { await page.unmount(); }
});

test('Phone setup explains where to find MagicDNS and handles publishing without a terminal step', async () => {
  const loaded = await fixtureState('settings', 'phone');
  const state: DesktopAppState = { ...loaded, remoteControl: { ...loaded.remoteControl!,
    enabled: false, state: 'stopped', devices: [] } };
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(AppShell, { app, state }));
  try {
    const setup = section(page, 'Phone access');
    assert.match(setup, /Mac.s Tailscale hostname/);
    assert.match(setup, /Tailscale → Devices → select this Mac → MagicDNS/);
    assert.match(setup, /automatically/i);
    assert.doesNotMatch(text(page.find('.setup-steps')), /Run this once|tailscale serve|terminal/i);
    await page.click(page.find('.setup-steps button', 'Turn on')!);
    assert.equal(called(calls, 'configureRemoteControl').length, 1);
  } finally { await page.unmount(); }
});
