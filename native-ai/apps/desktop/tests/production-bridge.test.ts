import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  bindingIdOf, catalogTargetId, parse,
  type AccountBindingRecord, type AccountObservationRecord, type ResolvedTarget,
} from '@native-ai/shared';
import { SEED_MODEL_NOTES } from '@native-ai/policy';
import { PROVIDER_MANIFEST } from '@native-ai/endpoint/manifest';
import {
  browserAccountBindings, browserSurfaceId, deriveTargets, type ObservedBrowserBinding,
} from '@native-ai/endpoint/targets';
import { PassThrough } from 'node:stream';
import {
  bridgeSocketPath,
  browserProfileSocketPath,
  createInstallationKey,
  encodeNativeMessage,
  installationPublicKey,
  NativeMessageDecoder,
  readNativeHostKey,
  InstallationPrivateKey,
  startNativeMessagingBroker,
} from '@native-ai/native-bridge';
import { PROVIDER_CONTRACTS } from '@native-ai/native-bridge/provider-contracts';
import { resolveSurfaceProfile } from '@native-ai/native-bridge/surface-contract';
import { validateSurfaceProfile } from '../../../packages/native-bridge/tests/surface-check.js';
import { activateProductionBridge, validateCoordinatorWorkerBootstrap } from '../main/providers/browser-bridge.ts';
import { createProductionBridgeRuntime, type SavedAccounts } from '../main/providers/bridge-runtime.ts';
import { browserTargetSurface } from '../main/providers/browser-provider-packages.ts';
import { safeStorage, unprotected } from './safe-storage-stand-in.ts';

const installationKey = createInstallationKey().privateKey;

/** The profile the extension runs a binding with: its provider's contract for the mode, naming the offered models. */
function profileFor(providerId: string, binding: ObservedBrowserBinding, offeredModelNames: string[] = []) {
  return resolveSurfaceProfile(PROVIDER_MANIFEST[providerId]!.browserSurface!, {
    browserProfileId: binding.browserProfileId, nativeModeId: binding.nativeModeId, offeredModelNames,
  });
}

/** The surface the bridge serves for the saved account and the exact target `binding` names. */
function browserSurfaceResult(providerId: string, binding: ObservedBrowserBinding) {
  const identity = {
    method: 'browser', providerId, browserProfileId: binding.browserProfileId, accountId: binding.accountId,
  } as const;
  const account = { ...identity, bindingId: bindingIdOf(identity), createdAt: '2026-10-13T00:00:00.000Z' };
  const surfaceId = browserSurfaceId(providerId, binding);
  const effortId = binding.effortId ?? 'provider_default';
  const surface = browserTargetSurface({
    targetId: catalogTargetId(surfaceId, effortId), surfaceId,
    key: {
      providerId, accountBindingId: account.bindingId, nativeModeId: binding.nativeModeId,
      modelId: binding.modelId ?? 'provider_default', effortId,
    },
  }, [account]);
  return surface;
}

function browserSurface(providerId: string, binding: ObservedBrowserBinding) {
  const surface = browserSurfaceResult(providerId, binding);
  if ('status' in surface) assert.fail(`${providerId} serves ${binding.nativeModeId}: ${surface.detail}`);
  return surface;
}

test('A Cowork surface grants the account and observes its chats under the path Claude shows them at', () => {
  const binding = {
    browserProfileId: 'profile-1',
    providerOrigin: 'https://claude.ai',
    accountId: 'native-account',
    nativeModeId: 'cowork',
  };
  const surface = browserSurface('anthropic', binding);
  const profile = profileFor('anthropic', binding);

  assert.deepEqual(profile.identity.conversation, {
    source: 'location_path', prefix: '/chat/',
  });
  assert.equal(profile.newChatUrl, 'https://claude.ai/new');
  assert.deepEqual(Object.keys(surface.grant).sort(), ['accountId', 'browserProfileId', 'providerOrigin', 'surfaceKey'],
    'a grant names no conversation or tab');
  assert.equal(surface.operations.create.support, 'supported');
});

test('a browser surface advertises exact-session reopen, which finds or reopens the exact conversation like attach', () => {
  const surface = browserSurface('openai', {
    browserProfileId: 'profile-1', providerOrigin: 'https://chatgpt.com', accountId: 'native-account', nativeModeId: 'chat',
  });
  assert.equal(surface.operations.reopen_closed_session.support, 'supported');
  assert.equal(surface.operations.attach.support, 'supported');
});

test('a Google Deep Research profile keeps an executable and observable mode control', () => {
  const profile = profileFor('google', {
    browserProfileId: 'profile-1', providerOrigin: 'https://gemini.google.com', accountId: 'native-account',
    nativeModeId: 'deep_research',
  });
  assert.deepEqual(profile.selection.nativeMode, {
    source: 'presence_map',
    absentValue: 'chat',
    markers: { deep_research: 'button[aria-label*="Deselect Deep research"]' },
    // Both recorded forms of More tools (a button, and a menuitem opening a submenu) are one control by name; how a
    // submenu opens is the page's to show, never the contract's to say (no key).
    prepare: ['button[aria-label*="Upload & tools"]',
      { selector: 'button, [role="menuitem"]', accessibleName: 'More tools' }],
    options: { deep_research: { selector: '[role="menuitemcheckbox"]', accessibleName: 'Deep research' } },
  });
});

test('a ChatGPT surface reads a running reply by its Stop button; a provider without one has no busy control', () => {
  const profileIn = (providerId: 'openai' | 'deepseek', providerOrigin: string) => profileFor(providerId, {
    browserProfileId: 'profile-1', providerOrigin, accountId: 'native-account', nativeModeId: 'chat',
  });
  const chatgpt = profileIn('openai', 'https://chatgpt.com');
  assert.equal(chatgpt.controls.busy, 'form button[aria-label="Stop"]');
  assert.deepEqual(validateSurfaceProfile(chatgpt), chatgpt);
  // DeepSeek's pages showed no Stop control while a reply ran.
  const deepseek = profileIn('deepseek', 'https://chat.deepseek.com');
  assert.equal(deepseek.controls.busy, null);
  assert.deepEqual(validateSurfaceProfile(deepseek), deepseek);
});

test('a Google Deep Research profile carries its provider-owned post-submit confirmation', () => {
  const profileIn = (nativeModeId: string) => profileFor('google', {
    browserProfileId: 'profile-1', providerOrigin: 'https://gemini.google.com', accountId: 'native-account', nativeModeId,
  });
  const confirm = PROVIDER_MANIFEST.google!.browserSurface!.modes.deep_research!.confirmAfterSubmit ?? [];
  assert.ok(confirm.some(({ accessibleName }) => accessibleName === 'Start research'));
  const research = profileIn('deep_research');
  assert.deepEqual(research.controls.confirmAfterSubmit, confirm);
  assert.equal(research.controls.run?.done, '.completed', 'the native run card owns research completion');
  assert.deepEqual(validateSurfaceProfile(research), research);
  assert.equal(profileIn('chat').controls.confirmAfterSubmit, undefined, 'a plain chat never activates a confirmation');
});

test('each provider contract reads its modes from the control its page shows', () => {
  const contract = (providerId: string) => PROVIDER_CONTRACTS.find((entry) => entry.providerId === providerId)!.contract;
  // Gemini's mode picker lists its models as radios carrying data-mode-id, each naming a category and then its model,
  // beside an upgrade offer and a Thinking level submenu: the name is the block drawn after the category's label.
  const entry = '[role="menuitemradio"][data-mode-id]:not([data-mode-id^="upsell_"])';
  assert.deepEqual(contract('google').selection.model?.list, {
    selector: entry, name: 'span + div', checked: `${entry}[aria-checked="true"]`,
  });
  // Claude's composer is Cowork, with Research a tool turned on from its "+" menu.
  const claude = contract('anthropic');
  assert.deepEqual(Object.keys(claude.modes), ['cowork', 'research']);
  assert.deepEqual(claude.selection.nativeMode, {
    source: 'presence_map',
    absentValue: 'cowork',
    markers: { research: 'button[aria-label*="Research mode"]' },
    prepare: ['button[aria-label*="Add files, connectors, and more"]'],
    options: { research: { selector: '[role="menuitemcheckbox"]', accessibleName: 'Research' } },
    // Research lasts one page session, so each turn in a Research chat turns it on again.
    perMessage: ['research'],
  });
  assert.deepEqual(claude.selection.model, {
    source: 'text',
    selector: '[data-testid="model-selector-dropdown"]',
    pattern: '^Model: (.+) (?:Low|Medium|High|Extra|Max)$',
    prepare: ['[data-testid="model-selector-dropdown"]'],
    // The models are whatever this menu lists for the account; none is packaged.
    list: { selector: '[role="menuitemradio"]', checked: '[role="menuitemradio"][aria-checked="true"]' },
  });
  // ChatGPT's Chat and Work are pressed buttons in one composer group, not radios. A
  // conversation page shows no group, so it shows no mode. Deep research, picked from the
  // composer's "+" menu, is a mention in the composer while Chat stays pressed.
  const group = '[role="group"][aria-label="Composer mode"]';
  const mention = '[app-mention-path="app://connector_openai_deep_research"]';
  const plain = `body:not(:has(form ${mention}))`;
  const chatgpt = contract('openai');
  assert.deepEqual(Object.keys(chatgpt.modes), ['chat', 'work', 'deep_research']);
  assert.deepEqual(chatgpt.selection.nativeMode, {
    source: 'presence_map',
    markers: {
      chat: { selector: `${plain} ${group} button[aria-pressed="true"]`, accessibleName: 'Chat' },
      work: { selector: `${plain} ${group} button[aria-pressed="true"]`, accessibleName: 'Work' },
      deep_research: `form div.ProseMirror ${mention}`,
    },
    prepare: ['form button[aria-label="Add files and more"]'],
    options: {
      chat: { selector: `${group} button[aria-pressed="false"]`, accessibleName: 'Chat' },
      work: { selector: `${group} button[aria-pressed="false"]`, accessibleName: 'Work' },
      deep_research: {
        selector: 'button[data-plugin-impression-id="connector_openai_deep_research"]', accessibleName: 'Deep research',
      },
    },
    // Deep research applies to one message, so it is picked again for every turn, a bound chat's included.
    perMessage: ['deep_research'],
    // A new chat opens in the account's last mode, and Deep research is a plugin of Chat: Chat is chosen first.
    within: { deep_research: 'chat' },
  });
  for (const [providerId, providerOrigin] of [['anthropic', 'https://claude.ai'], ['openai', 'https://chatgpt.com']]) {
    const browserProfile = profileFor(providerId!, {
      browserProfileId: 'profile-1', providerOrigin: providerOrigin!, accountId: 'native-account',
      nativeModeId: providerId === 'openai' ? 'work' : 'research',
    });
    assert.deepEqual(validateSurfaceProfile(browserProfile), browserProfile, providerId);
  }
  // Grok's composer shows no tool chips , so its one mode needs no marker.
  assert.deepEqual(contract('xai').selection.nativeMode, { source: 'presence_map', absentValue: 'chat', markers: {} });
  assert.ok(Object.hasOwn(contract('deepseek').modes, 'search'));
  assert.deepEqual(Object.keys(contract('zhipu').modes), ['chat'], 'GLM offers its chat alone');
  assert.deepEqual(contract('zhipu').selection.nativeMode, { source: 'presence_map', absentValue: 'chat', markers: {} });
});

test('a browser profile carries an offered model and exact effort pins into executable extension controls', () => {
  const binding = {
    browserProfileId: 'profile-1',
    providerOrigin: 'https://chatgpt.com',
    accountId: 'native-account',
    nativeModeId: 'chat',
    modelId: 'gpt-5-6-sol',
  };
  const surface = browserSurface('openai', binding);
  const profile = profileFor('openai', binding, ['Latest', 'GPT-5.6 Sol', 'GPT-5.5']);

  assert.equal(surface.target.key.modelId, 'gpt-5-6-sol');
  // The model is selected by the name the menu offered, and the menu itself is where offered models are read.
  const model = profile.selection.model;
  assert.deepEqual(model?.options?.['gpt-5-6-sol'], { selector: '[role="menuitemradio"]', accessibleName: 'GPT-5.6 Sol' });
  assert.equal(model?.values?.['GPT-5.5'], 'gpt-5-5');
  // A button that names no offered model (ChatGPT's shows only its effort) leaves it to the menu's checked entry, which
  // the menu lists in its "Select model" view.
  assert.deepEqual(model?.list, {
    selector: '[role="menuitemradio"]', checked: '[role="menuitemradio"][aria-checked="true"]',
    view: { selector: '[role="menuitem"]', accessibleName: 'Select model' },
  });
  assert.equal(surface.target.key.effortId, 'provider_default');
  assert.equal(surface.operations.select_model_effort.support, 'supported');
  assert.ok((profile.selection.order ?? ['nativeMode', 'model', 'effort']).includes('model'));
  assert.equal(profile.selection.model?.source, 'text');
  assert.equal(profile.selection.effort, undefined, 'an effort not yet mapped live is not offered');

  // A mode whose menu was never read still selects the provider default, and still lists what the menu offers.
  const unread = profileFor('openai', {
    browserProfileId: 'profile-1', providerOrigin: 'https://chatgpt.com', accountId: 'native-account', nativeModeId: 'chat',
  }).selection.model;
  assert.equal(unread?.options, undefined);
  assert.equal(unread?.list?.selector, '[role="menuitemradio"]');
});

test('a Gemini model the picker names without its version is verified by that short name, only when unambiguous', () => {
  const profileIn = (offeredModelNames: string[]) => profileFor('google', {
    browserProfileId: 'profile-1', providerOrigin: 'https://gemini.google.com', accountId: 'native-account',
    nativeModeId: 'chat', modelId: '3-5-flash-lite',
  }, offeredModelNames).selection.model;
  // The picker is labelled "Open mode picker, currently Flash-Lite" while its menu lists
  // "3.5 Flash-Lite" and marks no entry checked.
  const model = profileIn(['3.5 Flash-Lite', '3.8 Flash', '3.1 Pro']);
  assert.equal(new RegExp(model?.pattern ?? '').exec('Open mode picker, currently Flash-Lite')?.[1], 'Flash-Lite');
  assert.equal(model?.values?.['Flash-Lite'], '3-5-flash-lite');
  assert.equal(model?.values?.['3.5 Flash-Lite'], '3-5-flash-lite');
  assert.equal(model?.values?.Flash, '3-8-flash');
  assert.deepEqual(model?.options?.['3-5-flash-lite'], {
    selector: '[role="menuitemradio"][data-mode-id]:not([data-mode-id^="upsell_"])', accessibleName: '3.5 Flash-Lite',
    name: 'span + div',
  });
  const ambiguous = profileIn(['3.5 Flash-Lite', '2.5 Flash', '3.8 Flash']);
  assert.equal(Object.hasOwn(ambiguous?.values ?? {}, 'Flash'), false, 'a short name two models share names neither');
  assert.equal(ambiguous?.values?.['Flash-Lite'], '3-5-flash-lite');
});

test('an account offers each model its menu offered, and a changed menu changes what it offers', () => {
  const account = { browserProfileId: 'profile-1', providerOrigin: 'https://chatgpt.com', accountId: 'native-account' };
  const models = (offeredModels?: Record<string, string[]>) => [...new Set(browserAccountBindings('openai',
    { ...account, ...(offeredModels ? { offeredModels } : {}) })
    .map(({ nativeModeId, modelId }) => `${nativeModeId}/${modelId ?? 'provider_default'}`))].sort();

  assert.deepEqual(models(), ['chat/provider_default', 'deep_research/provider_default', 'work/provider_default']);
  assert.deepEqual(models({ chat: ['Latest', 'GPT-5.6 Sol'] }), ['chat/gpt-5-6-sol', 'chat/latest',
    'chat/provider_default', 'deep_research/provider_default', 'work/provider_default']);
  assert.deepEqual(models({ chat: ['Latest'], work: ['GPT-5.5'] }), ['chat/latest', 'chat/provider_default',
    'deep_research/provider_default', 'work/gpt-5-5', 'work/provider_default']);
  // Each native mode resolves through the saved account, retaining the model the menu offered.
  for (const binding of browserAccountBindings('openai', { ...account, offeredModels: { chat: ['Latest', 'GPT-5.6 Sol'] } })) {
    const surface = browserSurfaceResult('openai', binding);
    assert.ok(!('status' in surface));
    assert.equal(surface.target.key.modelId, binding.modelId ?? 'provider_default');
  }
  // A mode with no model menu offers its default only, whatever a report claims its menu offered.
  const deepseek = { browserProfileId: 'profile-1', providerOrigin: 'https://chat.deepseek.com', accountId: 'native-account' };
  const bindings = browserAccountBindings('deepseek', { ...deepseek, offeredModels: { chat: ['Expert'], search: ['Expert'] } });
  assert.deepEqual(bindings.map(({ modelId }) => modelId ?? 'provider_default'), bindings.map(() => 'provider_default'));
  for (const binding of bindings) {
    const surface = browserSurfaceResult('deepseek', binding);
    assert.ok(!('status' in surface));
  }
});

test('the app and the extension read one provider contract, exactly as runtime profiles resolve it', () => {
  assert.deepEqual(PROVIDER_CONTRACTS.map(({ providerId }) => providerId),
    Object.values(PROVIDER_MANIFEST).filter(({ browserSurface }) => browserSurface).map(({ providerId }) => providerId));
  const openai = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'openai')!.contract;
  assert.deepEqual(openai, PROVIDER_MANIFEST.openai!.browserSurface);
  const browserProfile = profileFor('openai', {
    browserProfileId: 'profile-1', providerOrigin: 'https://chatgpt.com', accountId: 'native-account', nativeModeId: 'chat',
  });
  const { modes: _modes, ...shared } = openai;
  assert.deepEqual({ ...browserProfile, browserProfileId: undefined }, { ...shared, browserProfileId: undefined });
  // A surface carries its exact target only; the extension resolves the page profile from this same contract.
  const surface = browserSurface('openai', {
    browserProfileId: 'profile-1', providerOrigin: 'https://chatgpt.com', accountId: 'native-account',
    nativeModeId: 'chat',
  });
  assert.equal(Object.hasOwn(surface, 'browserProfile'), false);
});

const openaiAccount = { browserProfileId: 'profile-1', providerOrigin: 'https://chatgpt.com', accountId: 'native-account' };
const openaiIdentity = {
  method: 'browser', providerId: 'openai', browserProfileId: openaiAccount.browserProfileId,
  accountId: openaiAccount.accountId,
} as const;
const created = '2026-10-13T00:00:00.000Z';
const openaiBinding = { ...openaiIdentity, bindingId: bindingIdOf(openaiIdentity), createdAt: created };

async function userData(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-production-bridge-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  return userDataDir;
}

/** The targets one saved account derives from its latest observation, as the coordinator plans with them. */
function derivedTargets(binding: AccountBindingRecord, observation: AccountObservationRecord | null): ResolvedTarget[] {
  return deriveTargets(binding, observation, { modelNotes: SEED_MODEL_NOTES }).flatMap(({ entry }) =>
    entry.effortIds.map((effortId) => ({
      targetId: catalogTargetId(entry.surfaceId, effortId), surfaceId: entry.surfaceId,
      key: {
        providerId: entry.providerId, accountBindingId: entry.accountBindingId, nativeModeId: entry.nativeModeId,
        modelId: entry.modelId, effortId,
      },
    })));
}

test('the bridge serves exactly the targets a saved browser account derives', () => {
  const observation: AccountObservationRecord = {
    bindingId: openaiBinding.bindingId, observedAt: '2026-10-13T00:05:00.000Z', state: 'signed_in',
    models: { chat: [{ model: 'Latest' }, { model: 'GPT-5.6 Sol' }] },
  };
  const targets = derivedTargets(openaiBinding, observation);
  assert.ok(targets.some(({ key }) => key.modelId === 'gpt-5-6-sol'));
  for (const target of targets) {
    const surface = browserTargetSurface(target, [openaiBinding]);
    assert.ok(!('status' in surface));
    assert.deepEqual(surface.target, target);
    assert.deepEqual(surface.grant, { surfaceKey: target.key, ...openaiAccount });
  }
});

test('the bridge serves a target only through the one target check: its provider, its mode\'s method, its binding',
  () => {
    const [target] = derivedTargets(openaiBinding, null);
    const clientIdentity = { method: 'official_client', providerId: 'openai', accountId: 'native-account' } as const;
    const client = {
      ...clientIdentity, bindingId: bindingIdOf(clientIdentity), createdAt: created,
      executable: { path: '/offline/codex', sha256: 'a'.repeat(64) },
    };
    const mismatch = { status: 'failed', operation: 'open', detail: 'the account binding does not match the target' };
    const named = (key: Partial<ResolvedTarget['key']>) => ({ ...target!, key: { ...target!.key, ...key } });
    assert.deepEqual(browserTargetSurface(named({ providerId: 'google' }), [openaiBinding]), mismatch,
      'a target of another provider than its binding');
    assert.deepEqual(browserTargetSurface(named({ nativeModeId: 'coding_agent' }), [openaiBinding]), mismatch,
      'a mode its package runs as a client');
    assert.deepEqual(browserTargetSurface(named({ accountBindingId: client.bindingId }), [client]), mismatch,
      'an official client is not served by a page');
    assert.deepEqual(
      browserTargetSurface(named({ accountBindingId: client.bindingId, nativeModeId: 'coding_agent' }), [client]),
      { status: 'unsupported', operation: 'open', detail: 'the target is not a browser account' });
  });

test('the utility bridge resolves a saved account\'s targets from the database, none without the key', async (t) => {
  const userDataDir = await userData(t);
  const accounts: SavedAccounts = {
    listAccountBindings: async () => [openaiBinding],
    readAccountObservation: async () => null,
    readSession: async () => null,
  };
  const [target] = derivedTargets(openaiBinding, null);
  const context = {
    workspaceId: 'workspace:one', workspaceRoot: userDataDir, additionalWorkspaceRoots: [],
    resolveArtifact: async () => { throw new Error('no artifact in this test'); },
  };
  const bridge = createProductionBridgeRuntime(userDataDir, accounts, { status: 'ready', value: { installationKey } });
  const adapter = await bridge.endpointResolver.resolve(target!, context);
  assert.equal('status' in adapter ? adapter.detail : adapter.target.targetId, target!.targetId);
  const other = { ...target!, key: { ...target!.key, accountBindingId: 'account:unsaved' } };
  assert.deepEqual(await bridge.endpointResolver.resolve(other, context),
    { status: 'unknown', operation: 'open', detail: 'no saved account binding is the one this target names' });
  const google = { ...target!, key: { ...target!.key, providerId: 'google' } };
  assert.deepEqual(await bridge.endpointResolver.resolve(google, context),
    { status: 'failed', operation: 'open', detail: 'the account binding does not match the target' });

  const keyless = createProductionBridgeRuntime(userDataDir, accounts,
    { status: 'failed', detail: 'key store locked' });
  assert.deepEqual(await keyless.endpointResolver.resolve(target!, context),
    { status: 'unknown', operation: 'open', detail: 'native bridge is unavailable: key store locked' });
  // A release it cannot take rejects, so the coordinator tries it again; a check says why it failed.
  await assert.rejects(keyless.endpointResolver.releaseSession!(target!, { ...context, sessionId: 'session:one' }),
    /native bridge is unavailable: key store locked/);
  await assert.rejects(keyless.observe(openaiBinding), /native bridge is unavailable: key store locked/);
});

test('a session\'s requests carry the model names its account\'s latest observation holds when each is made',
  async (t) => {
    const userDataDir = await userData(t);
    // A home short enough for the bridge sockets: macOS's temporary folder alone is longer than the bridge allows.
    const shortHome = await mkdtemp('/tmp/na-home-');
    const home = process.env.HOME;
    process.env.HOME = shortHome;
    t.after(async () => { process.env.HOME = home; await rm(shortHome, { recursive: true, force: true }); });
    const observed = (names: string[]): AccountObservationRecord => ({
      bindingId: openaiBinding.bindingId, observedAt: created, state: 'signed_in',
      models: { chat: names.map((model) => ({ model })) },
    });
    let observation = observed(['Latest']);
    const accounts: SavedAccounts = {
      listAccountBindings: async () => [openaiBinding],
      readAccountObservation: async () => observation,
      readSession: async () => null,
    };
    const relayed = await extensionAnswering(t, bridgeSocketPath(userDataDir), openaiAccount.browserProfileId);
    const ready = { status: 'ready', value: { installationKey } } as const;
    const bridge = createProductionBridgeRuntime(userDataDir, accounts, ready);
    const chat = derivedTargets(openaiBinding, observation)
      .find(({ key }) => key.nativeModeId === 'chat' && key.modelId === 'provider_default')!;
    const adapter = await bridge.endpointResolver.resolve(chat, {
      workspaceId: 'workspace:one', workspaceRoot: userDataDir, additionalWorkspaceRoots: [], sessionId: 'session:one',
      resolveArtifact: async () => undefined,
    });
    if ('status' in adapter) assert.fail(adapter.detail);
    await adapter.identify();
    observation = observed(['Latest', 'GPT-5.6 Sol']);
    await adapter.identify();
    assert.deepEqual(relayed.map(({ offeredModelNames }) => offeredModelNames), [['Latest'], ['Latest', 'GPT-5.6 Sol']],
      'a check that changed the menu reaches the session\'s next request');
  });

/** A native host for one browser profile whose extension answers every request as a new-chat page of the account. */
async function extensionAnswering(t: { after(fn: () => Promise<void>): void }, socketPath: string, profileId: string) {
  const browserInput = new PassThrough();
  const browserOutput = new PassThrough();
  const relayed: Array<{ requestId: string; offeredModelNames?: string[] }> = [];
  const decoder = new NativeMessageDecoder('toChrome');
  browserOutput.on('data', (chunk: Buffer) => {
    for (const request of decoder.push(chunk) as typeof relayed) {
      relayed.push(request);
      browserInput.write(encodeNativeMessage({ requestId: request.requestId, status: 'ok', value: {
        profileId: 'fixture-v1', providerOrigin: openaiAccount.providerOrigin, accountId: openaiAccount.accountId,
        conversationId: null, conversationLocator: null,
        observedNativeModeId: 'chat', observedModelId: null, observedEffortId: null,
      } }, 'fromChrome'));
    }
  });
  const broker = await startNativeMessagingBroker({
    socketPath, installationKey: async () => installationPublicKey(installationKey), browserInput, browserOutput,
  });
  t.after(() => broker.close());
  browserInput.write(encodeNativeMessage({
    kind: 'browser_profile_hello', browserProfileId: profileId,
  }, 'fromChrome'));
  for (let wait = 0; wait < 200 && !await stat(browserProfileSocketPath(socketPath, profileId)).catch(() => null);
    wait += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  return relayed;
}

test('the installation key is created once, kept protected, and host.json holds only its public half', async (t) => {
  const userDataDir = await userData(t);
  const first = await activateProductionBridge(userDataDir, safeStorage);
  assert.equal(first.status, 'ready');
  if (first.status !== 'ready') return;
  assert.doesNotThrow(() => parse(InstallationPrivateKey, first.value.installationKey, 'key'));
  const hostPath = join(userDataDir, 'native-bridge', 'host.json');
  assert.equal(await readNativeHostKey(hostPath), installationPublicKey(first.value.installationKey));
  assert.equal((await stat(hostPath)).mode & 0o777, 0o600);
  const stored = await readFile(join(userDataDir, 'native-bridge', 'installation-key.bin'), 'utf8');
  assert.doesNotMatch(stored, new RegExp(first.value.installationKey.slice(0, 32).replace(/[+/]/g, '.')));

  // Every later start serves the same key, rewriting host.json from this build.
  await rm(hostPath);
  assert.deepEqual(await activateProductionBridge(userDataDir, safeStorage), first);
  assert.equal(await readNativeHostKey(hostPath), installationPublicKey(first.value.installationKey));
});

test('a key store that cannot be read fails the bridge with why, never naming the user-data path', async (t) => {
  const userDataDir = await userData(t);
  await mkdir(join(userDataDir, 'native-bridge'), { recursive: true, mode: 0o700 });
  await writeFile(join(userDataDir, 'native-bridge', 'installation-key.bin'),
    await safeStorage.encryptStringAsync(JSON.stringify({ installationKey: 'not a key' })), { mode: 0o600 });
  const failed = await activateProductionBridge(userDataDir, safeStorage);
  assert.equal(failed.status, 'failed');
  assert.match(failed.status === 'failed' ? failed.detail : '', /protected credentials\.installationKey/);
  assert.equal(failed.status === 'failed' && failed.detail.includes(userDataDir), false);
  assert.deepEqual(await activateProductionBridge(userDataDir, unprotected),
    { status: 'failed', detail: 'OS-backed credential protection is unavailable' });
});

test('a bridge folder that cannot be made fails the bridge with why, naming the data folder [user-data]', async (t) => {
  // Electron's data folder on macOS has spaces: "Application Support", then the app's name.
  const userDataDir = join(await userData(t), 'Application Support', 'Native AI Coordinator');
  await mkdir(userDataDir, { recursive: true, mode: 0o700 });
  await writeFile(join(userDataDir, 'native-bridge'), 'a file where the bridge folder goes');
  const failed = await activateProductionBridge(userDataDir, safeStorage);
  assert.equal(failed.status, 'failed');
  const detail = failed.status === 'failed' ? failed.detail : '';
  assert.match(detail, /^E[A-Z]+: .*'\[user-data\]\/…'$/, detail);
  assert.doesNotMatch(detail, /native-ai-production-bridge|Application|Support|Coordinator|native-bridge/, detail);
});

test('desktop production bootstrap never places the installation key in the utility environment', async () => {
  const entry = await readFile(new URL('../main/electron-entry.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(entry, /NATIVE_AI_(PAIRING|BRIDGE_SECRET|INSTALLATION_KEY)/);
  assert.match(entry, /worker\.postMessage/);
  assert.match(entry, /activateProductionBridge/);
});

test('utility bootstrap receiver rejects malformed main-process payloads before runtime creation', () => {
  const ready = {
    fakeProviderEnabled: false, productionBridge: { status: 'ready', value: { installationKey } },
    workspaceBridges: { status: 'ready', value: [] },
  };
  for (const value of [
    null,
    {},
    { ...ready, fakeProviderEnabled: 'yes' },
    { fakeProviderEnabled: false },
    { ...ready, productionBridge: { status: 'unconfigured' } },
    { ...ready, productionBridge: { status: 'failed' } },
    { ...ready, productionBridge: { status: 'ready', value: { installationKey: 'not a key' } } },
    { ...ready, productionBridge: { status: 'ready', value: { installationKey, surfaces: [] } } },
    { ...ready, productionCli: { status: 'unconfigured' } },
    { ...ready, workspaceBridges: { status: 'failed' } },
  ]) {
    assert.throws(() => validateCoordinatorWorkerBootstrap(value), /utility bootstrap is invalid/);
  }
  assert.deepEqual(validateCoordinatorWorkerBootstrap(ready), ready);
  const failed = { ...ready, productionBridge: { status: 'failed', detail: 'key store locked' } };
  assert.deepEqual(validateCoordinatorWorkerBootstrap(failed), failed);
});

test('the bridge socket fits the macOS Unix socket limit for the packaged user-data path', () => {
  // The packaged userData path alone leaves no room for a socket under macOS's 104-byte sun_path.
  const home = `/Users/${'u'.repeat(32)}`;
  const userDataDir = join(home, 'Library', 'Application Support', 'Native AI Coordinator');
  const socketPath = bridgeSocketPath(userDataDir, home);
  assert.equal(socketPath.startsWith(`${join(home, '.native-ai-coordinator')}/`), true);
  assert.match(browserProfileSocketPath(socketPath, 'profile-1'), /\.[0-9a-f]{24}$/);
  assert.notEqual(bridgeSocketPath(join(home, 'other-user-data'), home), socketPath);
});
