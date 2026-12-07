import assert from 'node:assert/strict';
import test from 'node:test';

import { SEED_MODEL_NOTES } from '@native-ai/policy';
import {
  bindingIdOf,
  catalogTargetId,
  isRecord,
  type AccountBindingRecord,
  type AccountObservationRecord,
  type ModelNotes,
  type ResolvedTarget,
} from '@native-ai/shared';
import { claudeCodeConfig, codexConfig } from '../src/providers/official-client/cli-agent.ts';
import { PROVIDER_MANIFEST } from '../src/providers/manifest.ts';
import {
  browserSurfaceId, cliAdapterCapabilities, deriveTargets, resolveTargetSurface, trustedCapabilities,
} from '../src/providers/targets.ts';

const created = '2026-10-13T00:00:00.000Z';
const observedAt = '2026-10-13T00:05:00.000Z';
const context = { modelNotes: SEED_MODEL_NOTES };

function browser(providerId = 'openai'): AccountBindingRecord {
  const identity = { method: 'browser', providerId, browserProfileId: 'profile-1', accountId: 'a@b.c' } as const;
  return { ...identity, bindingId: bindingIdOf(identity), createdAt: created };
}

function client(providerId = 'openai'): AccountBindingRecord {
  const identity = { method: 'official_client', providerId, accountId: 'a@b.c' } as const;
  return {
    ...identity, bindingId: bindingIdOf(identity), createdAt: created,
    executable: { path: `/usr/local/bin/${providerId}-cli`, sha256: 'a'.repeat(64) },
  };
}

function observed(
  binding: AccountBindingRecord,
  answer: Partial<AccountObservationRecord> = {},
): AccountObservationRecord {
  return { bindingId: binding.bindingId, observedAt, state: 'signed_in', models: {}, ...answer };
}

const offered = (targets: ReturnType<typeof deriveTargets>) =>
  targets.map(({ entry }) => `${entry.nativeModeId}/${entry.modelId}:${entry.effortIds.join(',')}`).sort();

test('Claude Research, DeepSeek Search and ChatGPT Work are available through their bound browser account', () => {
  for (const [providerId, mode] of [['anthropic', 'research'], ['deepseek', 'search'], ['openai', 'work']] as const) {
    const binding = browser(providerId);
    const target = deriveTargets(binding, observed(binding), context)
      .find(({ entry }) => entry.nativeModeId === mode);
    assert.ok(target, `${providerId}/${mode} keeps its native catalog identity`);
    assert.equal(target.unavailable, undefined, `${providerId}/${mode} enters the planner menu`);
    assert.equal(target.entry.accountBindingId, binding.bindingId);
    const surface = resolveTargetSurface(targetOf(binding, mode), [binding]);
    assert.ok(!('status' in surface) && surface.family === 'browser', `${providerId}/${mode} resolves to its adapter`);
    assert.equal(surface.binding, binding);
    assert.ok('status' in resolveTargetSurface(targetOf(binding, mode), []), 'a missing saved binding still refuses');
    for (const state of ['signed_out', 'unreachable'] as const) {
      const unavailable = deriveTargets(binding, observed(binding, { state, reason: 'why' }), context)
        .find(({ entry }) => entry.nativeModeId === mode);
      assert.match(unavailable!.unavailable!, new RegExp(state.replace('_', ' ')));
    }
    assert.equal(deriveTargets(binding, null, context).find(({ entry }) => entry.nativeModeId === mode)!.unavailable,
      'it has not been checked yet');
  }
});

test('an enabled Work mode retains its native model identity and shared-account metadata', () => {
  const binding = browser();
  const entries = deriveTargets(binding, observed(binding, { models: { work: [{ model: 'Pro' }] } }), context);
  const work = entries.find(({ entry }) => entry.nativeModeId === 'work' && entry.modelId === 'pro');
  assert.ok(work, 'quota scope still identifies the exact native mode and model');
  assert.equal(work.unavailable, undefined);
  assert.equal(work.entry.accountBindingId, binding.bindingId);
  assert.equal(work.entry.nativeModeId, 'work');
  const surface = resolveTargetSurface(targetOf(binding, 'work', 'pro'), [binding]);
  assert.ok(!('status' in surface) && surface.family === 'browser');
  assert.equal(surface.surface.accountGroup, PROVIDER_MANIFEST.openai!.surfaces.coding_agent!.accountGroup);
});

test('a browser account offers every mode at its default and each model its menu offered', () => {
  const binding = browser();
  const targets = deriveTargets(binding, observed(binding, {
    models: { chat: [{ model: 'Latest' }, { model: 'GPT-5.6 Sol' }] },
  }), context);

  assert.deepEqual(offered(targets), [
    'chat/gpt-5-6-sol:provider_default', 'chat/latest:provider_default', 'chat/provider_default:provider_default',
    'deep_research/provider_default:provider_default', 'work/provider_default:provider_default',
  ]);
  const surface = { browserProfileId: 'profile-1', providerOrigin: 'https://chatgpt.com', accountId: 'a@b.c' };
  const chat = targets.find(({ entry }) => entry.nativeModeId === 'chat' && entry.modelId === 'provider_default')!;
  assert.equal(chat.entry.surfaceId, browserSurfaceId('openai', { ...surface, nativeModeId: 'chat' }));
  const latest = targets.find(({ entry }) => entry.modelId === 'latest')!;
  assert.equal(latest.entry.surfaceId,
    browserSurfaceId('openai', { ...surface, nativeModeId: 'chat', modelId: 'latest' }));
  assert.ok(targets.every(({ entry }) => entry.accountBindingId === binding.bindingId));
  assert.equal(latest.entry.operations.select_model_effort.support, 'supported');
  assert.equal(latest.entry.confidence, 'high');
  assert.equal(latest.entry.timestamp, observedAt);
});

// A browser chat reaches no folder: its turn carries its input files inline, it writes no file, and its reply is saved
// as the step's file like every step's. Its operation map says so, and the planner's brief and the guard read that map.
test('a browser chat on the reply path takes file inputs by snapshot and claims no file writes', () => {
  const contract = PROVIDER_MANIFEST.openai!.browserSurface!;
  const operations = trustedCapabilities(contract, 'chat', 'reply');
  assert.equal(operations.workspace_read.support, 'supported');
  assert.match(operations.workspace_read.limitations ?? '', /^snapshot: /);
  assert.equal(operations.workspace_write.support, 'unknown', 'the chat writes no file in the folder');
  for (const operation of ['workspace_read', 'workspace_write'] as const) {
    assert.equal(trustedCapabilities(contract, 'chat', undefined)[operation].support, 'unknown',
      `a surface with no data path moves no files: ${operation}`);
  }
  for (const providerId of ['openai', 'anthropic', 'google', 'xai', 'moonshot', 'zhipu', 'deepseek']) {
    const binding = browser(providerId);
    for (const { entry } of deriveTargets(binding, observed(binding), context)) {
      const shown = ({ support, limitations }: { support: string; limitations?: string }) => [support, limitations];
      assert.deepEqual([entry.operations.workspace_read, entry.operations.workspace_write].map(shown),
        [operations.workspace_read, operations.workspace_write].map(shown), `${providerId}/${entry.nativeModeId}`);
    }
  }
});

test('Research native PDF export is projected from its export contract without promising local conversion', () => {
  const binding = browser();
  const targets = deriveTargets(binding, observed(binding), context);
  const research = targets.find(({ entry }) => entry.nativeModeId === 'deep_research')!.entry;
  const chat = targets.find(({ entry }) => entry.nativeModeId === 'chat')!.entry;
  const declared = PROVIDER_MANIFEST.openai!.browserSurface!.modes.deep_research as unknown as Record<string, unknown>;
  assert.ok(isRecord(declared.report) && isRecord(declared.report.export));
  assert.equal(declared.report.export.name, 'Export to PDF');
  assert.equal((research as unknown as Record<string, unknown>).nativeExport, 'pdf');
  assert.equal((chat as unknown as Record<string, unknown>).nativeExport, undefined);
  assert.equal(research.liveWorkspace, false, 'native export does not grant filesystem or converter tools');
  assert.equal(research.operations.workspace_write.support, 'unknown');
  assert.match(research.operations.workspace_read.limitations ?? '', /text/i,
    'the supported input transport must not imply that a binary PDF was read');
});

// Gemini Deep Research answers one turn with one run; a second turn in that chat starts, replaces or interrupts the run.
// Its target claims no next turn, so the planner is offered no continue_session into it, and the guard refuses one. A
// chat mode still takes next turns.
test('a Deep Research chat takes one turn: its target cannot activate an idle turn, and a plain chat still can', () => {
  const binding = browser('google');
  const targets = deriveTargets(binding, observed(binding), context);
  const support = (nativeModeId: string) => targets.filter(({ entry }) => entry.nativeModeId === nativeModeId)
    .map(({ entry }) => entry.operations.activate_idle_turn.support);
  assert.ok(support('deep_research').length > 0, 'the account offers Deep Research');
  assert.ok(support('deep_research').every((value) => value !== 'supported'), `deep_research: ${support('deep_research')}`);
  assert.ok(support('chat').length > 0 && support('chat').every((value) => value === 'supported'), `chat: ${support('chat')}`);
  for (const { entry } of targets) {
    for (const operation of ['create', 'attach', 'submit', 'observe', 'collect'] as const) {
      assert.equal(entry.operations[operation].support, 'supported', `${entry.nativeModeId}: ${operation}`);
    }
  }
});

test('a browser account offers the efforts its package declares, not the efforts its observation lists', () => {
  const binding = browser();
  const targets = deriveTargets(binding, observed(binding, {
    models: { chat: [{ model: 'GPT-5.6 Sol', efforts: ['high'] }] },
  }), context);

  assert.deepEqual(offered(targets), [
    'chat/gpt-5-6-sol:provider_default', 'chat/provider_default:provider_default',
    'deep_research/provider_default:provider_default', 'work/provider_default:provider_default',
  ]);
});

test('a browser mode with no model menu offers its default only, and every mode offers the models its menu listed', () => {
  const deepseek = browser('deepseek');
  assert.deepEqual(offered(deriveTargets(deepseek, observed(deepseek, { models: { chat: [{ model: 'Expert' }] } }),
    context)), ['chat/provider_default:provider_default', 'search/provider_default:provider_default']);
  const google = browser('google');
  assert.deepEqual(offered(deriveTargets(google, observed(google, {
    models: { chat: [{ model: 'Fast' }], deep_research: [{ model: 'Fast' }] },
  }), context)), [
    'chat/fast:provider_default', 'chat/provider_default:provider_default', 'deep_research/fast:provider_default',
    'deep_research/provider_default:provider_default',
  ]);
  assert.equal(deriveTargets(deepseek, observed(deepseek), context)[0]!.entry.operations.select_model_effort.support,
    'unknown', 'a page with no model menu claims no settings selection');
});

test('a browser account\'s targets are available only while its latest observation is signed in', () => {
  const binding = browser();
  assert.ok(deriveTargets(binding, observed(binding), context).every(({ unavailable }) => unavailable === undefined));
  for (const state of ['signed_out', 'unreachable'] as const) {
    const targets = deriveTargets(binding, observed(binding, { state, reason: 'why' }), context);
    assert.ok(targets.length > 0);
    assert.ok(targets.every(({ unavailable, entry }) => entry.confidence === 'unknown' &&
      unavailable === `its latest check found it ${state.replace('_', ' ')}: why`), 'each says why, from the check');
  }
  const unchecked = deriveTargets(binding, null, context);
  assert.deepEqual(offered(unchecked),
    ['chat/provider_default:provider_default', 'deep_research/provider_default:provider_default',
      'work/provider_default:provider_default']);
  assert.ok(unchecked.every(({ unavailable, entry }) =>
    unavailable === 'it has not been checked yet' && entry.timestamp === created));
});

test('an official client\'s targets are available only while it is signed in and billed to the subscription', () => {
  const binding = client('anthropic');
  const signedIn = (billing: AccountObservationRecord['billing']) =>
    deriveTargets(binding, observed(binding, billing ? { billing } : {}), context);
  assert.ok(signedIn('subscription').every(({ unavailable }) => unavailable === undefined));
  for (const [billing, why] of [
    ['api', 'its latest check found it billed to an API key, not its subscription'],
    ['unknown', 'its client does not report its billing, so subscription use is unverified'],
  ] as const) assert.ok(signedIn(billing).every(({ unavailable }) => unavailable === why), billing);
  assert.ok(signedIn(undefined).every(({ unavailable }) => unavailable !== undefined),
    'billing not read is not the subscription');
  for (const state of ['signed_out', 'unreachable'] as const) {
    assert.ok(deriveTargets(binding, observed(binding, { state, reason: 'why', billing: 'subscription' }), context)
      .every(({ unavailable }) => unavailable !== undefined));
  }
  assert.ok(deriveTargets(binding, null, context).every(({ unavailable }) => unavailable !== undefined));
});

test('a provider\'s plain chat and its official client\'s coding mode can plan; its other browser modes cannot', () => {
  const planModes = (binding: AccountBindingRecord) => [...new Set(deriveTargets(binding, observed(binding, {
    billing: 'subscription',
  }), context).filter(({ entry }) => entry.planner === true).map(({ entry }) => entry.nativeModeId))];
  const binding = browser('openai');
  assert.deepEqual(deriveTargets(binding, observed(binding, { billing: 'subscription' }), context)
    .filter(({ entry }) => entry.nativeModeId !== 'chat').filter(({ entry }) => 'planner' in entry), [],
    'a mode its package does not mark carries no planner bit');
  for (const providerId of ['openai', 'google', 'xai', 'moonshot', 'zhipu', 'deepseek']) {
    assert.deepEqual(planModes(browser(providerId)), ['chat'], providerId);
  }
  assert.deepEqual(planModes(browser('anthropic')), ['cowork'], 'claude.ai\'s composer');
  // Official clients run their planner-specific native mode through the same session path.
  for (const providerId of ['openai', 'anthropic', 'google']) {
    assert.deepEqual(planModes(client(providerId)), ['coding_agent'], providerId);
  }
  assert.ok(deriveTargets(client('google'), observed(client('google'), { billing: 'subscription' }), context).length);
});

test('Codex offers exactly the models it listed, each with its own efforts', () => {
  const binding = client();
  const targets = deriveTargets(binding, observed(binding, {
    billing: 'subscription',
    models: { coding_agent: [{ model: 'gpt-5.6-sol', efforts: ['low', 'high'] }, { model: 'gpt-5.5', efforts: [] }] },
  }), context);
  assert.deepEqual(offered(targets), [
    'coding_agent/gpt-5.5:provider_default', 'coding_agent/gpt-5.6-sol:provider_default,low,high',
    'coding_agent/provider_default:provider_default',
  ]);
  const sol = targets.find(({ entry }) => entry.modelId === 'gpt-5.6-sol')!.entry;
  assert.equal(sol.surfaceId, `${binding.bindingId}/openai/coding_agent/gpt-5.6-sol`);
  assert.equal(sol.source, 'maintainer_experiment');
  assert.equal(sol.confidence, 'medium');
  const capabilities = cliAdapterCapabilities(codexConfig('/usr/local/bin/openai-cli'));
  assert.deepEqual(sol.operations, capabilities.operations);
  assert.equal(sol.planner, true, 'it may plan, as a chat may');
  assert.equal(targets.find(({ entry }) => entry.modelId === 'provider_default')!.entry.source, 'policy_assessment');
  assert.deepEqual(offered(deriveTargets(binding, observed(binding, { billing: 'subscription' }), context)),
    ['coding_agent/provider_default:provider_default'], 'an unread list offers only the native default');
});

test('a client that lists no models offers the models the notes name for it, each at the efforts the notes name', () => {
  const binding = client('anthropic');
  const notes: ModelNotes = { ...SEED_MODEL_NOTES, models: [...SEED_MODEL_NOTES.models, {
    providerId: 'anthropic', modelId: 'claude-7', cliModelId: 'claude-7', efforts: ['low', 'high'],
    updatedAt: created, locked: false, origin: 'refresh',
  }] };
  const targets = deriveTargets(binding, observed(binding, {
    billing: 'subscription', models: { coding_agent: [{ model: 'reported-but-unused' }] },
  }), { modelNotes: notes });
  assert.deepEqual(offered(targets), [
    'coding_agent/claude-7:provider_default,low,high',
    'coding_agent/claude-fable-5:provider_default,low,medium,high,xhigh,max',
    'coding_agent/claude-haiku-4-5:provider_default',
    'coding_agent/claude-opus-4-6:provider_default,low,medium,high,max',
    'coding_agent/claude-opus-4-7:provider_default,low,medium,high,xhigh,max',
    'coding_agent/claude-opus-4-8:provider_default,low,medium,high,xhigh,max',
    'coding_agent/claude-opus-5-5:provider_default',
    'coding_agent/claude-opus-5:provider_default,low,medium,high,xhigh,max',
    'coding_agent/claude-sonnet-4-6:provider_default,low,medium,high,max',
    'coding_agent/claude-sonnet-5:provider_default,low,medium,high,xhigh,max',
    'coding_agent/fable:provider_default', 'coding_agent/haiku:provider_default',
    'coding_agent/provider_default:provider_default', 'coding_agent/sonnet:provider_default',
  ]);
  assert.equal(targets.find(({ entry }) => entry.modelId === 'claude-7')!.entry.source, 'product_doc');
});

test('Claude Code selects both model and effort', () => {
  const binding = client('anthropic');
  const targets = deriveTargets(binding, observed(binding, { billing: 'subscription' }), context);
  const capabilities = cliAdapterCapabilities(claudeCodeConfig('/usr/local/bin/claude'));
  assert.ok(targets.length > 0);
  for (const { entry } of targets) {
    assert.deepEqual(entry.operations, capabilities.operations);
    assert.equal(entry.operations.select_model_effort.support, 'supported');
    assert.equal(entry.operations.select_model_effort.limitations, undefined);
  }
});

test('derived targets each name a distinct surface with one valid target per effort', () => {
  const bindings = [browser(), client(), client('anthropic')];
  const entries = bindings.flatMap((binding) => deriveTargets(binding, observed(binding, {
    ...binding.method === 'official_client' ? { billing: 'subscription' } : {},
  }), context).map(({ entry }) => entry));
  assert.equal(new Set(entries.map(({ surfaceId }) => surfaceId)).size, entries.length);
  for (const { surfaceId, effortIds } of entries) {
    assert.equal(new Set(effortIds).size, effortIds.length);
    for (const effortId of effortIds) assert.doesNotThrow(() => catalogTargetId(surfaceId, effortId));
  }
});

/** The target of `binding` in one mode, at the given model and effort. */
function targetOf(binding: AccountBindingRecord, nativeModeId: string, modelId = 'provider_default',
  effortId = 'provider_default', providerId = binding.providerId): ResolvedTarget {
  const surfaceId = `${providerId}/${nativeModeId}/${modelId}`;
  return {
    targetId: `${surfaceId}#${effortId}`, surfaceId,
    key: { providerId, accountBindingId: binding.bindingId, nativeModeId, modelId, effortId },
  };
}

test('a target resolves only through the saved binding it names, of its own provider and method', () => {
  const chatgpt = browser();
  const claude = browser('anthropic');
  const codex = client();
  const saved = [chatgpt, claude, codex];
  const resolved = resolveTargetSurface(targetOf(chatgpt, 'chat'), saved);
  assert.ok(!('status' in resolved) && resolved.family === 'browser');
  assert.equal(resolved.binding, chatgpt);
  assert.equal(resolved.contract.providerOrigin, 'https://chatgpt.com');
  assert.equal(resolved.surface.capacityPoolId, 'openai-chat');
  assert.equal(resolved.dataPath, 'reply');

  assert.deepEqual(resolveTargetSurface(targetOf(browser('xai'), 'chat'), saved), {
    status: 'unknown', operation: 'open', detail: 'no saved account binding is the one this target names',
  });
  // Another provider's account, or the same provider's account by another method, never serves the target.
  const mismatch = { status: 'failed', operation: 'open', detail: 'the account binding does not match the target' };
  assert.deepEqual(resolveTargetSurface(targetOf(claude, 'chat', undefined, undefined, 'openai'), saved), mismatch);
  assert.deepEqual(resolveTargetSurface(targetOf(chatgpt, 'coding_agent'), saved), mismatch);
  assert.deepEqual(resolveTargetSurface(targetOf(codex, 'chat'), saved), mismatch);
});

test('a mode no provider package serves resolves to no surface', () => {
  const saved = [browser(), browser('google')];
  assert.deepEqual(resolveTargetSurface(targetOf(browser(), 'chat', undefined, undefined, 'missing'), saved), {
    status: 'unsupported', operation: 'open', detail: 'no provider package serves missing/chat',
  });
  for (const nativeModeId of ['constructor', '__proto__', 'nope']) {
    assert.equal((resolveTargetSurface(targetOf(browser(), nativeModeId), saved) as { status: string }).status,
      'unsupported', nativeModeId);
  }
  assert.deepEqual(resolveTargetSurface(targetOf(browser('google'), 'spark'), saved), {
    status: 'unsupported', operation: 'open',
    detail: 'The app cannot identify a Spark thread exactly, tell when it has finished, cancel it or reopen it.',
  });
  const google = client('google');
  const antigravity = resolveTargetSurface(targetOf(google, 'coding_agent'), [google]);
  assert.ok(!('status' in antigravity) && antigravity.family === 'official_client');
});

test('an official-client target runs its client at its model and effort; a default leaves the client its own', () => {
  const codex = client();
  const pinned = resolveTargetSurface(targetOf(codex, 'coding_agent', 'gpt-5.5', 'high'), [codex]);
  assert.ok(!('status' in pinned) && pinned.family === 'official_client');
  assert.equal(pinned.binding, codex);
  assert.equal(pinned.config.bin, '/usr/local/bin/openai-cli', 'the binding names the executable');
  assert.match(pinned.config.makeCreateArgv('prompt', 'worker').join(' '), /model_reasoning_effort="high" -c model="gpt-5.5"/);
  const fallback = resolveTargetSurface(targetOf(codex, 'coding_agent'), [codex]);
  assert.ok(!('status' in fallback) && fallback.family === 'official_client');
  assert.doesNotMatch(fallback.config.makeCreateArgv('prompt', 'worker').join(' '), /model=|model_reasoning_effort/);
});

test('no official-client target resolves to a permission bypass', () => {
  for (const providerId of ['openai', 'anthropic']) {
    const binding = client(providerId);
    const resolved = resolveTargetSurface(targetOf(binding, 'coding_agent', 'some-model'), [binding]);
    assert.ok(!('status' in resolved) && resolved.family === 'official_client', providerId);
    const { makeCreateArgv, makeResumeArgv } = resolved.config;
    const argv = [...makeCreateArgv('p', 'worker'), ...makeResumeArgv('s', 'p', 'worker')].join(' ');
    assert.doesNotMatch(argv, /bypassPermissions|dangerously-skip-permissions|danger-full-access|(^| )-y( |$)/);
  }
});

test('an incompatible terms stance is disclosure only: it never refuses a target', () => {
  for (const [providerId, nativeModeId] of [['openai', 'chat'], ['anthropic', 'cowork']] as const) {
    const binding = browser(providerId);
    const resolved = resolveTargetSurface(targetOf(binding, nativeModeId), [binding]);
    assert.ok(!('status' in resolved), JSON.stringify(resolved));
    assert.equal(resolved.surface.termsStance.label, 'incompatible');
  }
});
