import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PROVIDER_CONTRACTS } from '../extension/provider-contracts.js';
import { effortIds, resolveSurfaceProfile } from '../extension/surface-contract.js';
import { validateSurfaceContract, validateSurfaceProfile } from './surface-check.js';

const profile = {
  schemaVersion: 1,
  id: 'profile-v1',
  providerOrigin: 'https://chatgpt.com',
  newChatUrl: 'https://chatgpt.com/',
  browserProfileId: 'browser-profile',
  identity: {
    account: { selector: '#account', attribute: 'aria-label' },
    conversation: { selector: '[data-conversation]', attribute: 'data-conversation' },
  },
  selection: {
    order: ['model', 'nativeMode', 'effort'],
    nativeMode: { selector: '[data-mode]', attribute: 'data-mode', options: { work: '[data-mode-work]' } },
    model: { selector: '[data-model]', attribute: 'data-model', options: { 'gpt-5.6': '[data-model-gpt]' } },
    effort: { selector: '[data-effort]', attribute: 'data-effort', options: { high: '[data-effort-high]' } },
  },

  controls: {
    composer: '#prompt-textarea',
    submit: '[data-submit]',
    busy: null,
    userTurn: '[data-user-message]',
    response: { selector: '[data-response]', finished: '[data-finished]' },
    turnUnit: { selector: '[data-message-key]', key: 'data-message-key' },
  },
};
const finished = profile.controls.response.finished;

const withControls = (controls) => ({ ...profile, controls: { ...profile.controls, ...controls } });

test('browser surface profiles are versioned, bounded data and carry no executable code', () => {
  assert.deepEqual(validateSurfaceProfile(profile), profile);
  assert.throws(() => validateSurfaceProfile({ ...profile, schemaVersion: 2 }), /schemaVersion/);
  assert.throws(() => validateSurfaceProfile({ ...profile, script: 'alert(1)' }), /unknown field script/);
  assert.throws(() => validateSurfaceProfile({
    ...profile, selection: { ...profile.selection, model: { ...profile.selection.model, options: { bad: '' } } },
  }), /selector/);
});

test('every control a turn needs is declared: busy control (or none), user message, reply, and the unit each message ' +
  'is keyed by', () => {
  for (const name of ['composer', 'submit', 'busy', 'userTurn', 'response', 'turnUnit']) {
    const { [name]: _omitted, ...controls } = profile.controls;
    assert.throws(() => validateSurfaceProfile({ ...profile, controls }), new RegExp(`no ${name}`), name);
  }
  assert.equal(validateSurfaceProfile(withControls({ busy: '[data-stop]' })).controls.busy, '[data-stop]');
  assert.throws(() => validateSurfaceProfile(withControls({ busy: '' })), /busy selector/);
  assert.throws(() => validateSurfaceProfile(withControls({ userTurn: null })), /userTurn selector/);
  assert.throws(() => validateSurfaceProfile(withControls({ response: '[data-response]' })), /response descriptor/);
  for (const turnUnit of ['[data-message-key]', { selector: '[data-message-key]' }, { selector: '', key: 'id' },
    { selector: '[id]', key: 'not an attribute' }, { selector: '[id]', key: 'id', index: 1 }]) {
    assert.throws(() => validateSurfaceProfile(withControls({ turnUnit })), /turn unit/, JSON.stringify(turnUnit));
  }
  assert.throws(() => validateSurfaceProfile({ ...profile, selection: {} }), /names no mode control/);
  // A recent-chats list names each chat by an attribute holding its id after a prefix; its page is a path under the
  // origin, ending in '/' before the id.
  const recentChat = { selector: '[data-chat]', key: 'data-chat-id', idPrefix: 'c_', path: '/app/' };
  assert.deepEqual(validateSurfaceProfile(withControls({ recentChat })).controls.recentChat, recentChat);
  for (const bad of [{ ...recentChat, key: 'not an attribute' }, { ...recentChat, idPrefix: '' },
    { ...recentChat, path: 'app/' }, { ...recentChat, path: '/app' }, { ...recentChat, path: '//elsewhere/' },
    { ...recentChat, extra: 1 }, { selector: '[data-chat]', key: 'data-chat-id', idPrefix: 'c_' }]) {
    assert.throws(() => validateSurfaceProfile(withControls({ recentChat: bad })), /recent chat/, JSON.stringify(bad));
  }
});

test('a profile names one exact new-chat page on its own origin', () => {
  assert.equal(validateSurfaceProfile({ ...profile, newChatUrl: 'https://chatgpt.com/g/project' }).newChatUrl,
    'https://chatgpt.com/g/project');
  for (const newChatUrl of [undefined, 'not a url', 'https://evil.example/', 'https://chatgpt.com/?model=x', 'https://chatgpt.com/#new']) {
    assert.throws(() => validateSurfaceProfile({ ...profile, newChatUrl }), /new chat URL|is invalid/);
  }
});

test('each reply declares its native terminal marker, or explicitly lacks evidence; quiet is no contract field', () => {
  const response = (finished) => withControls({ response: { ...profile.controls.response, finished } });
  assert.deepEqual(validateSurfaceProfile(response('[data-finished]')), response('[data-finished]'));
  assert.deepEqual(validateSurfaceProfile(response(null)), response(null));
  for (const finished of [undefined, '', 42]) {
    assert.throws(() => validateSurfaceProfile(response(finished)), /response finished marker/);
  }
  assert.throws(() => validateSurfaceProfile(withControls({ response: {
    ...profile.controls.response, settle: { container: 'main', quietMs: 2_000, timeoutMs: 60_000 },
  } })), /unknown field settle/);
});

test('trusted profiles may derive a conversation identity from one exact path prefix', () => {
  const at = (conversation) => ({ ...profile, identity: { ...profile.identity, conversation } });
  const placeholder = at({ source: 'location_path', prefix: '/c/', placeholderPrefix: 'local-chatgpt%3A' });
  assert.deepEqual(validateSurfaceProfile(placeholder), placeholder);
  const final = at({ source: 'location_path', prefix: '/c/', idPattern: '^[0-9a-f]{8}$' });
  assert.deepEqual(validateSurfaceProfile(final), final);
  assert.throws(() => validateSurfaceProfile(at({ source: 'location_path', prefix: 'c/' })), /prefix/);
  for (const placeholderPrefix of ['', 'a/b', 'a b', 'x'.repeat(65)]) {
    assert.throws(() => validateSurfaceProfile(at({ source: 'location_path', prefix: '/c/', placeholderPrefix })),
      /placeholder prefix/, placeholderPrefix);
  }
  for (const idPattern of ['', '(', 7, 'x'.repeat(513)]) {
    assert.throws(() => validateSurfaceProfile(at({ source: 'location_path', prefix: '/c/', idPattern })),
      /id pattern/, String(idPattern));
  }
});

test('a mode read from its markers names no selector of its own and one exact default', () => {
  const withMode = (nativeMode) => ({ ...profile, selection: { nativeMode } });
  const multi = withMode({
    source: 'presence_map', absentValue: 'chat',
    markers: { search: '[data-search-active]', agent: { selector: '[aria-pressed="true"]', accessibleName: 'Agent' } },
    options: { search: '[data-search-option]', agent: '[data-agent-option]' },
  });
  assert.deepEqual(validateSurfaceProfile(multi), multi);
  assert.throws(() => validateSurfaceProfile(withMode({ ...multi.selection.nativeMode, selector: '[data-mode]' })),
    /takes no selector/);
  assert.throws(() => validateSurfaceProfile(withMode({ ...multi.selection.nativeMode, markers: { chat: '[x]' } })),
    /presence map/);
  const single = withMode({ source: 'presence_map', absentValue: 'chat', markers: {} });
  assert.deepEqual(validateSurfaceProfile(single), single);
});

// A setting's menu is opened by the controls its descriptor names, each pressed until the next shows. An option names
// no controls of its own: nothing would press them, so the menu would never open.
test('a setting names its menu controls on its descriptor, and an option naming its own is refused', () => {
  const option = { selector: '[role="menuitemcheckbox"]', accessibleName: 'Agent' };
  const mode = { source: 'presence_map', absentValue: 'chat', markers: { agent: '[data-agent-on]' } };
  const onDescriptor = { ...profile, selection: { nativeMode: { ...mode, prepare: ['[data-tools]'],
    options: { agent: option } } } };
  assert.deepEqual(validateSurfaceProfile(onDescriptor), onDescriptor);
  assert.throws(() => validateSurfaceProfile({ ...profile, selection: { nativeMode: { ...mode,
    options: { agent: { ...option, prepare: ['[data-tools]'] } } } } }), /option has unknown field prepare/);
});

test('a tool mode names its post-submit confirmation only as bounded, named controls, with the objects of the run it ' +
  'starts', () => {
  const start = [{ selector: 'button', accessibleName: 'Start research' }];
  const run = {
    card: '[data-run-card]', done: '.completed', open: '[data-run-open]', panel: '[data-report-panel]',
    report: '[data-report]',
  };
  const confirming = withControls({ confirmAfterSubmit: start, run });
  assert.deepEqual(validateSurfaceProfile(confirming), confirming);
  for (const invalid of [[], 'button', [{ selector: 'button' }], [{ selector: 'button', accessibleName: 'Go', run: 1 }],
    Array.from({ length: 9 }, () => ({ selector: 'button', accessibleName: 'Go' }))]) {
    assert.throws(() => validateSurfaceProfile(withControls({ confirmAfterSubmit: invalid, run })), /confirm/);
  }
  const { open: _open, ...unopened } = run;
  const { panel: _panel, ...unpanelled } = run;
  for (const invalid of ['[data-run-card]', { card: '[data-run-card]', report: '[data-report]' },
    { ...run, done: '' }, { ...run, replies: 2 }, unopened, { ...run, open: '' }, unpanelled, { ...run, panel: '' }]) {
    assert.throws(() => validateSurfaceProfile(withControls({ confirmAfterSubmit: start, run: invalid })), /run/,
      JSON.stringify(invalid));
  }
  for (const half of [{ confirmAfterSubmit: start }, { run }]) {
    assert.throws(() => validateSurfaceProfile(withControls(half)), /declared together/);
  }
  // A reply count is no field of a run's declaration: the run is read by its own objects.
  assert.throws(() => validateSurfaceProfile(withControls({ confirmAfterSubmit: start, run, confirmedRunReplies: 2 })),
    /unknown field confirmedRunReplies/);
});

const menu = {
  source: 'text', selector: '[data-model]', pattern: '^Model: (.+)$', prepare: ['[data-model-menu]'],
  list: { selector: '[role="menuitem"]', checked: '[role="menuitem"][aria-checked="true"]' },
};
const metadata = {
  capacityPoolId: 'fixture', quotaPoolId: 'fixture', accountGroup: { id: 'fixture', label: 'Fixture' }, label: 'fixture', displayName: 'Fixture',
  termsStance: { label: 'ambiguous', clauseRef: 'fixture', personalUseRationale: 'fixture' },
  dataPath: 'reply',
};
const contract = {
  schemaVersion: 1,
  id: 'native-ai/fixture/browser-extension@1',
  providerOrigin: 'https://chatgpt.com',
  newChatUrl: 'https://chatgpt.com/',
  identity: { account: profile.identity.account, conversation: { source: 'location_path', prefix: '/c/' } },
  selection: {
    order: ['model', 'nativeMode', 'effort'],
    nativeMode: {
      source: 'presence_map', absentValue: 'chat', markers: { research: '[data-research-on]' },
      options: { research: { selector: '[role="menuitemcheckbox"]', accessibleName: 'Research' } },
    },
    model: menu,
  },
  controls: {
    composer: '#composer', submit: '#send', busy: null, userTurn: '[data-user-message]',
    response: { selector: '[data-reply]', finished },
    turnUnit: { selector: '[data-message-key]', key: 'data-message-key' },
  },
  modes: {
    chat: { metadata: { ...metadata, kind: 'chat' }, runLength: 'short' },
    research: {
      metadata: { ...metadata, kind: 'deep_research' }, runLength: 'long',
      confirmAfterSubmit: [{ selector: 'button', accessibleName: 'Start research' }],
      run: {
        card: '[data-run-card]', done: '.completed', open: '[data-run-open]', panel: '[data-report-panel]',
        report: '[data-report]',
      },
    },
  },
};

test('a runtime profile is its contract for one browser profile and mode, with the models the menu offered', () => {
  assert.equal(validateSurfaceContract(contract), contract);
  const chat = resolveSurfaceProfile(contract, {
    browserProfileId: 'work', nativeModeId: 'chat', offeredModelNames: ['3.5 Flash-Lite', 'Sonnet 5'],
  });
  const { modes: _modes, ...shared } = contract;
  assert.deepEqual(chat, {
    ...shared,
    browserProfileId: 'work',
    selection: {
      ...contract.selection,
      model: {
        ...menu,
        options: {
          '3-5-flash-lite': { selector: '[role="menuitem"]', accessibleName: '3.5 Flash-Lite' },
          'sonnet-5': { selector: '[role="menuitem"]', accessibleName: 'Sonnet 5' },
        },
        values: { '3.5 Flash-Lite': '3-5-flash-lite', 'Sonnet 5': 'sonnet-5', 'Flash-Lite': '3-5-flash-lite' },
      },
    },
  });
  // A mode that never read its menu reads the model without naming any.
  assert.deepEqual(resolveSurfaceProfile(contract, { browserProfileId: 'work', nativeModeId: 'chat' }).selection.model, menu);

  const research = resolveSurfaceProfile(contract, { browserProfileId: 'work', nativeModeId: 'research' });
  assert.deepEqual(research.controls.response, contract.controls.response);
  assert.deepEqual(research.controls.confirmAfterSubmit, contract.modes.research.confirmAfterSubmit);
  assert.deepEqual(research.controls.run, contract.modes.research.run);
  assert.equal(chat.controls.run, undefined);
  assert.deepEqual(research.selection.model, menu, 'a mode names no model of its own');
  assert.deepEqual(effortIds(contract), []);
  assert.throws(() => resolveSurfaceProfile(contract, { browserProfileId: 'work', nativeModeId: 'agent' }), /no mode agent/);
});

test('a mode offers the models its menu listed, a name listed twice once', () => {
  const research = resolveSurfaceProfile(contract, {
    browserProfileId: 'work', nativeModeId: 'research', offeredModelNames: ['Pro', 'Flash', 'Pro'],
  });
  assert.deepEqual(Object.keys(research.selection.model.options).sort(), ['flash', 'pro']);
  assert.equal(research.selection.model.values.Pro, 'pro');
});

test('a contract names exactly its modes and never names a model in advance', () => {
  const modesOf = (modes) => ({ ...contract, modes });
  assert.throws(() => validateSurfaceContract(modesOf({ chat: contract.modes.chat })), /exactly its declared modes/);
  assert.throws(() => validateSurfaceContract(modesOf({ ...contract.modes, agent: contract.modes.chat })), /exactly its declared modes/);
  assert.throws(() => validateSurfaceContract(modesOf({})), /no mode/);
  assert.throws(() => validateSurfaceContract(modesOf({ ...contract.modes, chat: { ...contract.modes.chat, requiredModel: 'Pro' } })), /unknown field requiredModel/);
  assert.throws(() => validateSurfaceContract(modesOf({ ...contract.modes, chat: { pinned: true } })), /unknown field pinned/);
  assert.throws(() => validateSurfaceContract({ ...contract, browserProfileId: 'work' }), /unknown field browserProfileId/);
  assert.throws(() => validateSurfaceContract({
    ...contract, selection: { ...contract.selection, model: { ...menu, options: { pro: '[data-pro]' } } },
  }), /never named in advance/);
  assert.throws(() => validateSurfaceContract(modesOf({ ...contract.modes, research: { ...contract.modes.research, settle: { quietMs: 1 } } })),
    /settle/);
});

test('a reply may name the parts its text is read from, and the marker of a reply ended without an answer, as bounded ' +
  'values', () => {
  const parted = withControls({ response: { ...profile.controls.response, text: '.markdown' } });
  assert.deepEqual(validateSurfaceProfile(parted), parted);
  for (const text of ['', 42]) {
    assert.throws(() => validateSurfaceProfile(withControls({ response: { ...profile.controls.response, text } })),
      /response text/);
  }
  // A reply the provider ended without an answer shows a marker of its own inside it (chat.z.ai's error box).
  const failing = withControls({ response: { ...profile.controls.response, failed: '[data-error]' } });
  assert.deepEqual(validateSurfaceProfile(failing), failing);
  for (const failed of ['', 42]) {
    assert.throws(() => validateSurfaceProfile(withControls({ response: { ...profile.controls.response, failed } })),
      /response failed marker/);
  }
});

// A turn is placed by the provider's own key of the unit each message is drawn in, and a plan-confirming run is read
// by the run's own objects, never by counting replies or matching the report's words. The run names its report panel
// and the report read inside it once each: the report is not the panel's name repeated.
test('every shipped contract names the unit its provider keys each message by, and a mode that confirms a plan ' +
  'names its run\'s own objects in place of a reply count and a running-text pattern', () => {
  for (const { providerId, contract } of PROVIDER_CONTRACTS) {
    assert.deepEqual(Object.keys(contract.controls.turnUnit ?? {}).sort(), ['key', 'selector'], providerId);
    for (const [nativeModeId, mode] of Object.entries(contract.modes)) {
      const label = `${providerId} ${nativeModeId}`;
      assert.equal(mode.confirmedRunReplies, undefined, label);
      assert.equal(mode.settle, undefined, label);
      if (mode.confirmAfterSubmit) {
        assert.deepEqual(Object.keys(mode.run ?? {}).sort(), ['card', 'citations', 'done', 'open', 'panel', 'report'],
          label);
        assert.equal(mode.run.report.includes(mode.run.panel), false, `${label}: the report is read inside its panel`);
      }
    }
  }
});

// The worker resolves a request's profile without checking it again, so every profile this build ships is checked
// here instead: each provider's every mode, with and without the models a menu offered.
test('every profile this build ships is a valid surface profile, in each mode, as the extension resolves it', () => {
  assert.equal(PROVIDER_CONTRACTS.length, 7);
  for (const { providerId, contract } of PROVIDER_CONTRACTS) {
    assert.equal(validateSurfaceContract(contract), contract, providerId);
    // The check refuses a broken copy of each, which the worker would resolve as it is.
    const broken = { ...contract, controls: { ...contract.controls, composer: undefined } };
    assert.throws(() => validateSurfaceContract(broken), /controls has no composer/, providerId);
    const [nativeModeId] = Object.keys(contract.modes);
    const resolved = resolveSurfaceProfile(broken, { browserProfileId: 'work', nativeModeId });
    assert.equal(resolved.controls.composer, undefined);
    for (const nativeModeId of Object.keys(contract.modes)) {
      for (const offeredModelNames of [[], ['3.5 Flash-Lite', 'GPT-5.6 Sol', 'Opus 5.5']]) {
        const resolved = resolveSurfaceProfile(contract, {
          browserProfileId: 'browser-profile:12345678-1234-4234-8234-123456789012', nativeModeId, offeredModelNames,
        });
        assert.deepEqual(validateSurfaceProfile(resolved), resolved, `${providerId} ${nativeModeId}`);
        assert.equal(resolved.providerOrigin, contract.providerOrigin);
        assert.equal(Boolean(resolved.selection.model?.options), Boolean(contract.selection.model) &&
          offeredModelNames.length > 0,
        `${providerId} ${nativeModeId} names a model only from a menu`);
      }
    }
  }
});

test('a mode picked from within another names two different modes the page offers', () => {
  const nativeMode = { ...profile.selection.nativeMode, options: { chat: '[data-chat]', research: '[data-research]' } };
  const withWithin = (within) => validateSurfaceProfile({ ...profile, selection: { ...profile.selection,
    nativeMode: { ...nativeMode, within } } });
  assert.deepEqual(withWithin({ research: 'chat' }).selection.nativeMode.within, { research: 'chat' });
  for (const bad of [null, 'chat', { research: 'work' }, { work: 'chat' }, { chat: 'chat' }, { research: 1 }]) {
    assert.throws(() => withWithin(bad), /within is invalid/, JSON.stringify(bad));
  }
});
