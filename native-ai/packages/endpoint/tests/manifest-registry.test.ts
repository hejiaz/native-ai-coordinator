import assert from 'node:assert/strict';
import test from 'node:test';

import {
  manifestModeKind,
  PROVIDER_MANIFEST,
  manifestUnsupportedCandidates,
  manifestSurfaceDisplayName,
} from '../src/index.ts';
import { claudeCodeConfig } from '../src/providers/official-client/cli-agent.ts';
import { assertValidManifest } from './manifest-check.ts';

/** A CLI binding that cannot enforce a model pin. */
const unpinnableCliConfig = (bin: string) => ({ ...claudeCodeConfig(bin), modelSelection: false });

// A well-formed terms stance for fixtures whose subject under test is a different manifest invariant. The
// dedicated posture assertions live in terms-stance.test.ts; here it just satisfies the required field.
const fixtureStance = {
  label: 'ambiguous' as const,
  clauseRef: 'TEST',
  personalUseRationale: 'fixture: account-holder automating their own account',
};

test('provider manifest is immutable and internally consistent', () => {
  const routable = Object.values(PROVIDER_MANIFEST).flatMap((provider) => Object.entries(provider.surfaces)
    .filter(([, { family }]) => family !== 'unsupported').map(([mode]) => `${provider.providerId}/${mode}`));
  assert.equal(routable.length, 15, 'the manifest declares every enabled native surface');
  assert.equal(new Set(routable).size, routable.length, 'each provider/mode is declared once');
  assert.deepEqual(
    Object.values(PROVIDER_MANIFEST).flatMap((provider) => Object.values(provider.surfaces))
      .filter(({ family }) => family === 'unsupported').map(({ label }) => label).sort(),
    ['google/GeminiSpark', 'moonshot/KimiCode', 'moonshot/KimiComCandidate', 'moonshot/KimiWork',
      'xai/GrokBuild'],
  );

  assert.equal(Object.isFrozen(PROVIDER_MANIFEST), true);
  for (const [providerId, provider] of Object.entries(PROVIDER_MANIFEST)) {
    assert.equal(provider.providerId, providerId);
    assert.equal(Object.isFrozen(provider), true);
    assert.equal(Object.isFrozen(provider.surfaces), true);
    if (provider.browserSurface) assert.equal(Object.isFrozen(provider.browserSurface), true);
    // A client is found by its executable name alone, on the PATH and in the standard install folders.
    if (provider.codingBinDefault) assert.match(provider.codingBinDefault, /^[a-z][a-z0-9-]*$/, providerId);
    for (const [mode, surface] of Object.entries(provider.surfaces)) {
      assert.equal(Object.isFrozen(surface), true, `${providerId}/${mode}`);
      assert.ok(surface.capacityPoolId);
      assert.ok(surface.label);
      if (surface.family === 'official_client') {
        assert.equal(typeof surface.cliConfig, 'function', `${providerId}/${mode} CLI binding`);
      } else if (surface.family === 'unsupported') {
        assert.ok(surface.unsupportedReason, `${providerId}/${mode} unsupported reason`);
      }
    }
  }
});

test('rollout-aware browser modes and disabled candidates remain distinct', () => {
  const modes = (providerId: string) => Object.keys(PROVIDER_MANIFEST[providerId]?.browserSurface?.modes ?? {});
  assert.deepEqual(modes('anthropic'), ['cowork', 'research']);
  // ChatGPT's Deep research is a plugin of its Chat composer, offered as a surface of its own.
  assert.deepEqual(modes('openai'), ['chat', 'work', 'deep_research']);
  assert.equal(PROVIDER_MANIFEST.anthropic?.browserSurface?.selection.nativeMode.source, 'presence_map');
  assert.deepEqual(modes('xai'), ['chat']);
  assert.deepEqual(modes('deepseek'), ['chat', 'search']);
  // GLM's page draws no Agent mode (seen 2026-10-18), so GLM offers its chat alone.
  assert.deepEqual(modes('zhipu'), ['chat']);
  assert.deepEqual(Object.keys(PROVIDER_MANIFEST.zhipu?.surfaces ?? {}), ['chat']);
  assert.equal(PROVIDER_MANIFEST.google?.surfaces.spark?.family, 'unsupported');
  assert.equal(PROVIDER_MANIFEST.xai?.surfaces.build?.family, 'unsupported');
  assert.equal(PROVIDER_MANIFEST.moonshot?.surfaces.coding_agent?.family, 'unsupported');
  assert.equal(PROVIDER_MANIFEST.moonshot_com?.surfaces.chat?.family, 'unsupported');
  assert.notEqual(PROVIDER_MANIFEST.moonshot?.browserSurface?.providerOrigin, 'https://www.kimi.com');
  assert.deepEqual(manifestUnsupportedCandidates().map(({ label }) => label), [
    'google/GeminiSpark', 'moonshot/KimiCode', 'moonshot/KimiWork', 'moonshot/KimiComCandidate',
    'xai/GrokBuild',
  ]);
});

// The Accounts view shows this sentence beside each product the app does not offer, and docs/providers.md repeats it.
test('each product that is not offered states what the app lacks for it', () => {
  const noBillingCheck = 'The app has no check of which account a run uses, or that it is billed to the ' +
    'subscription rather than an API key.';
  assert.deepEqual(
    Object.fromEntries(manifestUnsupportedCandidates().map(({ label, reason }) => [label, reason])),
    {
      'google/GeminiSpark': 'The app cannot identify a Spark thread exactly, tell when it has finished, cancel it ' +
        'or reopen it.',
      'moonshot/KimiCode': noBillingCheck,
      'moonshot/KimiWork': 'The app cannot recover a Kimi Work task after an interruption, and does not define ' +
        'what it would automate there.',
      'moonshot/KimiComCandidate': 'www.kimi.com is a separate site with its own sign-in and user agreement; the ' +
        'Kimi browser route covers only www.kimi.ai.',
      'xai/GrokBuild': noBillingCheck,
    },
  );
});



// The notes profile each kind of mode once, the same at every vendor, so every mode a user can connect names its kind.
test('every supported mode names its kind of mode; the chat-like Cowork is a chat', () => {
  for (const [providerId, provider] of Object.entries(PROVIDER_MANIFEST)) {
    for (const [nativeModeId, surface] of Object.entries(provider.surfaces)) {
      if (surface.family === 'unsupported') continue;
      assert.ok(manifestModeKind(providerId, nativeModeId), `${providerId}/${nativeModeId}`);
    }
  }
  assert.equal(manifestModeKind('anthropic', 'cowork'), 'chat');
  assert.equal(manifestModeKind('google', 'deep_research'), 'deep_research');
  assert.equal(manifestModeKind('openai', 'coding_agent'), 'coding_agent');
});

test('each browser contract opens a new chat on its own origin, outside any conversation path', () => {
  for (const { browserSurface } of Object.values(PROVIDER_MANIFEST)) {
    if (!browserSurface) continue;
    const newChat = new URL(browserSurface.newChatUrl);
    assert.equal(newChat.origin, browserSurface.providerOrigin);
    const conversation = browserSurface.identity.conversation;
    assert.equal(conversation.source, 'location_path');
    if (conversation.source === 'location_path') assert.equal(newChat.pathname.startsWith(conversation.prefix), false);
  }
});

test('every provider manifest this build ships passes the manifest check, and a broken copy fails it', () => {
  assertValidManifest(PROVIDER_MANIFEST);
  for (const [providerId, provider] of Object.entries(PROVIDER_MANIFEST)) {
    const [surfaceId, surface] = Object.entries(provider.surfaces)[0]!;
    const unlabelled = { ...provider, surfaces: { ...provider.surfaces, [surfaceId]: { ...surface, label: ' ' } } };
    assert.throws(() => assertValidManifest({ [providerId]: unlabelled }), /metadata is incomplete/, providerId);
    if (!provider.browserSurface) continue;
    const contract = provider.browserSurface;
    const broken = { ...provider, browserSurface: { ...contract, controls: { ...contract.controls, composer: '' } } };
    assert.throws(() => assertValidManifest({ [providerId]: broken }), /composer/, providerId);
  }
});

test('the manifest check refuses a provider under another id', () => {
  assert.throws(() => assertValidManifest({
    key: { providerId: 'different', surfaces: {} },
  }), /provider manifest key mismatch/);
});

test('the manifest check takes a supported surface\'s one data path and refuses any other shape', () => {
  const withSurface = (declaration: Record<string, unknown>) => ({
    acme: {
      providerId: 'acme',
      codingBinDefault: 'acme',
      surfaces: {
        coding_agent: {
          family: 'official_client' as const,
          capacityPoolId: 'acme-coding',
          quotaPoolId: 'acme-coding',
          accountGroup: { id: 'account', label: 'Acme' },
          label: 'acme/Coding',
          displayName: 'Acme Coding',
          kind: 'coding_agent' as const,
          termsStance: fixtureStance,
          cliConfig: unpinnableCliConfig,
          ...declaration,
        },
      },
    },
  });

  assert.throws(() => assertValidManifest(withSurface({})), /supported surface declares no data path/);
  // A mode declares one path, never a set with a default, and only a path some mode moves its files by.
  for (const dataPath of [{ supported: ['folder'], preferred: 'folder' }, 'bridge', 'upload']) {
    assert.throws(() => assertValidManifest(withSurface({ dataPath })), /invalid data path/, JSON.stringify(dataPath));
  }
  assert.throws(
    () => assertValidManifest(withSurface({ workspaceCapability: { supported: ['folder'], preferred: 'folder' } })),
    /provider surface metadata is incomplete/,
  );

  for (const dataPath of ['folder', 'reply']) {
    assert.doesNotThrow(() => assertValidManifest(withSurface({ dataPath })), dataPath);
  }
});

test('the manifest check refuses non-plain data, which would not survive being read as data', () => {
  const withSurfaceExtra = (extra: Record<string, unknown>) => ({
    acme: {
      providerId: 'acme',
      codingBinDefault: 'acme',
      surfaces: {
        coding_agent: {
          family: 'official_client' as const,
          capacityPoolId: 'acme-coding',
          quotaPoolId: 'acme-coding',
          accountGroup: { id: 'account', label: 'Acme' },
          label: 'acme/Coding',
          displayName: 'Acme Coding',
          kind: 'coding_agent' as const,
          termsStance: fixtureStance,
          cliConfig: unpinnableCliConfig,
          dataPath: 'folder' as const,
          ...extra,
        },
      },
    },
  });

  for (const value of [/not logged in/i, new Map(), new Date(0)]) {
    assert.throws(
      () => assertValidManifest(withSurfaceExtra({ probe: { gate: value } })),
      /provider manifest value is not plain data: acme\/coding_agent\.probe\.gate/,
    );
  }
  assert.doesNotThrow(() => assertValidManifest(withSurfaceExtra({})), 'a CLI factory is code, not data');
});

test('a stored native URL opens only over https on the provider\'s own browser host', async () => {
  const { manifestNativeUrl } = await import('../src/index.ts');
  assert.equal(manifestNativeUrl('anthropic', 'https://claude.ai/chat/abc')?.href, 'https://claude.ai/chat/abc');
  assert.equal(manifestNativeUrl('openai', 'https://chatgpt.com/c/1')?.host, 'chatgpt.com');
  for (const [providerId, url] of [
    ['anthropic', 'http://claude.ai/chat/abc'],
    ['anthropic', 'https://chatgpt.com/c/1'],
    ['anthropic', 'https://claude.ai.evil.example/chat'],
    ['anthropic', 'https://user:pw@claude.ai/chat'],
    ['anthropic', 'https://claude.ai:8443/chat'],
    ['openai', 'https://evilchatgpt.com/c/1'],
    ['openai', 'https://x.chatgpt.com/c/1'],
    ['openai', 'https://chatgpt.com:8443/c/1'],
    ['anthropic', 'javascript:alert(1)'],
    ['anthropic', 'not a url'],
    ['moonshot_com', 'https://www.kimi.ai/chat'],
    ['unknown', 'https://claude.ai/chat'],
  ]) assert.equal(manifestNativeUrl(providerId, url), undefined, `${providerId} ${url}`);
});

test('official-client sessions expose a copyable interactive resume command for a safe session id only', async () => {
  const { manifestResumeCommand } = await import('../src/index.ts');
  const claude = '/usr/local/bin/claude';
  assert.equal(manifestResumeCommand('anthropic', 'coding_agent', 'a1b2-c3', claude),
    '/usr/local/bin/claude --resume a1b2-c3', 'the command names the executable the account was connected with');
  assert.equal(
    manifestResumeCommand('anthropic', 'coding_agent', 'a1b2-c3', claude, 'auto'),
    '/usr/local/bin/claude --resume a1b2-c3 --permission-mode auto',
    'the command names the permission mode the session actually ran with',
  );
  assert.equal(manifestResumeCommand('anthropic', 'coding_agent', 'a1b2', '/Users/o\'n/My Tools/claude'),
    `'/Users/o'\\''n/My Tools/claude' --resume a1b2`, 'an executable path is quoted for the shell when it must be');
  assert.equal(manifestResumeCommand('openai', 'coding_agent', '019a.thread', '/opt/codex'),
    '/opt/codex resume 019a.thread');
  assert.equal(manifestResumeCommand('google', 'coding_agent', 'conv-1', '/opt/agy'), '/opt/agy --conversation conv-1');
  // A client's session id is as long as the client makes it.
  assert.equal(manifestResumeCommand('openai', 'coding_agent', 'x'.repeat(600), '/opt/codex'),
    `/opt/codex resume ${'x'.repeat(600)}`);
  assert.equal(manifestResumeCommand('anthropic', 'conversation', 'a1b2', claude), undefined,
    'browser surfaces have no CLI');
  assert.equal(manifestResumeCommand('unknown', 'coding_agent', 'a1b2', claude), undefined);
  for (const bad of ['', 'a b', 'a;rm -rf ~', '$(id)', '-flag']) {
    assert.equal(manifestResumeCommand('anthropic', 'coding_agent', bad, claude), undefined, JSON.stringify(bad));
  }
});

test('every surface carries a distinct product name a person recognizes', () => {
  const names = Object.values(PROVIDER_MANIFEST).flatMap((provider) =>
    Object.values(provider.surfaces).map(({ displayName }) => displayName));
  assert.ok(names.every((name) => name.trim() && !name.includes('/')));
  assert.equal(new Set(names).size, names.length);
  assert.equal(manifestSurfaceDisplayName('anthropic', 'cowork'), 'Claude Cowork');
  assert.equal(manifestSurfaceDisplayName('openai', 'coding_agent'), 'Codex');
  assert.equal(manifestSurfaceDisplayName('openai', 'constructor'), undefined);
  assert.equal(manifestSurfaceDisplayName('__proto__', 'chat'), undefined);
});
