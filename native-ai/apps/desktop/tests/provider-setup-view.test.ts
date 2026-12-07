import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CoordinatorDatabase } from '@native-ai/coordinator';
import { deriveTargets } from '@native-ai/endpoint/targets';
import { SEED_MODEL_NOTES, type CatalogEntry } from '@native-ai/policy';
import { BINDING_METHODS, bindingIdOf, type AccountBindingRecord } from '@native-ai/shared';
import { publicProviderSetupMethods } from '../main/coordinator/projections.ts';
import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { targetExplanation } from '../main/coordinator/task-summary-projections.ts';
import type { ReadResults } from '../shared/contracts.ts';
import { seatIdentity, testProviders } from './canonical-fixtures.ts';
import type { DesktopAppState } from '../renderer/controller.ts';
import {
  BROWSER_CONNECTION_INSTRUCTIONS,
  DETECTION_INSTRUCTIONS,
  detectedAccountRows,
  TERMS_DISCLOSURE_INTRO,
  connectionCardModel,
  termsDisclosureGroups,
} from '../renderer/provider-setup-model.ts';

test('every packaged way to connect is named by the method an account binding records', () => {
  const methods = publicProviderSetupMethods();
  assert.ok(methods.length > 0);
  for (const { providerId, method } of methods) {
    assert.ok((BINDING_METHODS as readonly string[]).includes(method), `${providerId}: ${method}`);
  }
});

test('setup explains that browser and client accounts connect without a per-binding step', () => {
  assert.match(DETECTION_INSTRUCTIONS, /every official client installed and signed in/);
  assert.match(DETECTION_INSTRUCTIONS, /every provider account signed in to Chrome/);
  assert.match(DETECTION_INSTRUCTIONS, /checks each on its own client or page/);
  assert.match(BROWSER_CONNECTION_INSTRUCTIONS, /every native mode, model, and effort/);
  assert.doesNotMatch(`${DETECTION_INSTRUCTIONS} ${BROWSER_CONNECTION_INSTRUCTIONS}`, /export|import|binding file/i);
});

test('detection outcomes list what connected or needs attention before clients that are not installed', () => {
  const rows = detectedAccountRows({
    view: 'accounts', busy: false, policyDraft: '',
    providerSetup: {
      revision: 1, candidates: [], termsDisclosures: [],
      methods: [
        { providerId: 'openai', method: 'official_client', label: 'Codex', origin: 'local' },
        { providerId: 'anthropic', method: 'browser', label: 'Claude browser', origin: 'https://claude.ai' },
      ],
    } as never,
    detectedAccounts: [
      {
        providerId: 'openai', method: 'official_client', outcome: 'not_detected',
        detail: 'No installed official client was found.',
      },
      {
        providerId: 'anthropic', method: 'browser', connectionId: 'connection:1', outcome: 'needs_attention',
        detail: 'Sign in again.',
      },
      {
        providerId: 'anthropic', method: 'browser', connectionId: 'connection:2', outcome: 'connected',
        detail: 'Connected and verified.',
      },
      {
        method: 'browser', outcome: 'deferred', detail: 'The Chrome extension is not connected to the app.',
      },
    ],
  });
  assert.deepEqual(rows.map(({ label, outcome }) => `${label}:${outcome}`),
    ['Claude browser:needs_attention', 'Claude browser:connected', 'Chrome extension:deferred', 'Codex:not_detected']);
});

test('connection card derives its account\'s targets and bridge capability', () => {
  const state = connectionState();
  const model = connectionCardModel(state, state.connections!.connections[0]!, 'openai-codex-work', ['coding_agent']);

  assert.deepEqual(model.accountTargets.map(({ identity }) => identity.targetId),
    ['openai/coding_agent/default#provider_default']);
  assert.equal(model.bridgeCapable, true);
  assert.equal(model.workspaceBridge, undefined);
});

// The card reads the projected fact alone, not the operation list: a chat lists workspace read and write for the files
// a step hands it inline.
test('bridge capability requires a target of the account that reaches the workspace itself', () => {
  const state = connectionState();
  state.connections!.targets = state.connections!.targets.map((target) => ({ ...target, reachesWorkspace: false }));

  assert.equal(connectionCardModel(state, state.connections!.connections[0]!, 'openai-codex-work', ['coding_agent']).bridgeCapable, false);
});

// A target reaches the workspace while it supports both workspace read and write on the live tier. A browser chat
// claims only workspace read, for the files a step hands it inline, and does not reach the folder.
test('a target reaches the workspace while it reads and writes the folder itself; a chat taking files inline does not',
  () => {
    const createdAt = '2026-10-20T00:00:00.000Z';
    const signedIn = (binding: AccountBindingRecord) => deriveTargets(binding, {
      bindingId: binding.bindingId, observedAt: createdAt, state: 'signed_in', models: {}, billing: 'subscription',
    }, { modelNotes: SEED_MODEL_NOTES }).map(({ entry }) => entry);
    const codexIdentity = { method: 'official_client', providerId: 'openai', accountId: 'a@b.c' } as const;
    const kimiIdentity = {
      method: 'browser', providerId: 'moonshot', browserProfileId: 'profile-1', accountId: 'a@b.c',
    } as const;
    const [codex] = signedIn({
      ...codexIdentity, bindingId: bindingIdOf(codexIdentity), createdAt,
      executable: { path: '/usr/local/bin/codex', sha256: 'a'.repeat(64) },
    });
    const readOnly = { ...codex!, operations: { ...codex!.operations,
      workspace_write: { support: 'unknown', evidence: 'maintainer_experiment' } } } as const;
    const kimi = signedIn({ ...kimiIdentity, bindingId: bindingIdOf(kimiIdentity), createdAt });
    const shown = (entry: CatalogEntry) => {
      const { reachesWorkspace, supportedOperations } = targetExplanation(entry, 'provider_default', undefined);
      const lists = ['workspace_read', 'workspace_write'].every((operation) => supportedOperations.includes(operation));
      return `${entry.providerId}/${entry.nativeModeId} reaches ${reachesWorkspace} lists ${lists}`;
    };

    assert.deepEqual([codex!, readOnly, kimi[0]!].map(shown), [
      'openai/coding_agent reaches true lists true',
      'openai/coding_agent reaches false lists false',
      'moonshot/chat reaches false lists false',
    ]);
  });

// Seen live 2026-12-01: Gemini Deep research often runs an hour or stalls. Its provider package says so, and the target
// carries it to the Accounts page, so the owner expects it; its plain chat carries nothing.
test('a target carries what its provider package says to expect of its mode, and only a mode that says it', () => {
  const createdAt = '2026-12-01T00:00:00.000Z';
  const identity = {
    method: 'browser', providerId: 'google', browserProfileId: 'profile-1', accountId: 'a@b.c',
  } as const;
  const binding = { ...identity, bindingId: bindingIdOf(identity), createdAt };
  const entries = deriveTargets(binding, {
    bindingId: binding.bindingId, observedAt: createdAt, state: 'signed_in', models: {}, billing: 'subscription',
  }, { modelNotes: SEED_MODEL_NOTES }).map(({ entry }) => entry);
  const expected = Object.fromEntries(entries.map((entry) =>
    [entry.nativeModeId, targetExplanation(entry, 'provider_default', undefined).expectation]));
  assert.deepEqual(Object.keys(expected).sort(), ['chat', 'deep_research']);
  assert.equal(expected.chat, undefined);
  assert.match(expected.deep_research ?? '', /^Often slow, and sometimes stalls/);
});

// Kimi's chat, like every browser chat, takes a step's input files inline and its reply lands as the step's output: it
// never reaches the folder, so its account is not offered the switch that lets its product read and write the folder's
// files. Codex works in the folder itself and is.
test('the connection card offers the workspace bridge to an official client and to no browser account', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-connection-bridge-'));
  const createdAt = '2026-10-20T00:00:00.000Z';
  const kimi = { method: 'browser', providerId: 'moonshot', browserProfileId: 'profile-1', accountId: 'a@b.c' } as const;
  const codex = { method: 'official_client', providerId: 'openai', accountId: 'a@b.c' } as const;
  const database = await CoordinatorDatabase.open({ userDataDir });
  await database.saveAccountBinding({ ...kimi, bindingId: bindingIdOf(kimi), createdAt });
  await database.saveAccountBinding({
    ...codex, bindingId: bindingIdOf(codex), createdAt,
    executable: { path: '/usr/local/bin/codex', sha256: 'a'.repeat(64) },
  });
  database.close();
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, { providers: testProviders() });
  // The runtime closes before its folder goes, so nothing it started writes into it then.
  t.after(() => runtime.close());
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const connections = await runtime.facade.read({
    requestId: 'request:status', read: 'connection_status', params: {},
  }) as ReadResults['connection_status'];
  const state: DesktopAppState = { view: 'accounts', busy: false, policyDraft: '', connections };

  assert.deepEqual(connections.connections.map((connection) =>
    `${connection.providerId} ${connection.method} ${connectionCardModel(state, connection, connection.modes[0]!.accountGroup.id, connection.modes.map(({ nativeModeId }) => nativeModeId)).bridgeCapable}`).sort(),
  ['moonshot browser false', 'openai official_client true']);
});

test('participation follows workspace admission of the connection account', () => {
  const state = connectionState();
  assert.equal(connectionCardModel(state, state.connections!.connections[0]!, 'openai-codex-work', ['coding_agent']).participates, false);

  state.workspaceParticipation = { ...state.workspaceParticipation!, accountParticipation: [{ accountBindingId: 'account:one', accountGroupId: 'openai-codex-work' }] };
  assert.equal(connectionCardModel(state, state.connections!.connections[0]!, 'openai-codex-work', ['coding_agent']).participates, true);
});

test('the live workspace bridge of the connection is surfaced', () => {
  const state = connectionState();
  state.workspaceAuthority = {
    ...state.workspaceAuthority!,
    workspaceBridges: [{
      workspaceId: 'workspace:one', connectionId: 'account:one',
      state: 'running', reachability: 'loopback_only', providerAttachment: 'unverified',
    }],
  };

  const { workspaceBridge } = connectionCardModel(state, state.connections!.connections[0]!, 'openai-codex-work', ['coding_agent']);
  assert.equal(workspaceBridge?.connectionId, 'account:one');
});

test('terms disclosure groups surface the highest-tension routes first and drop empty postures', () => {
  const groups = termsDisclosureGroups([
    {
      providerId: 'openai', nativeModeId: 'work', displayName: 'ChatGPT Work', label: 'ambiguous',
      clauseRef: 'OpenAI Terms of Use',
      personalUseRationale: 'The Output-extraction clause has no personal-use qualifier and you own your Output.',
    },
    {
      providerId: 'anthropic', nativeModeId: 'cowork', displayName: 'Claude Cowork',
      label: 'incompatible', clauseRef: 'Anthropic Consumer Terms',
      personalUseRationale: 'A broad standalone automation ban; disclosed as the highest-tension route.',
    },
    {
      providerId: 'openai', nativeModeId: 'platform', displayName: 'Platform', label: 'compatible',
      clauseRef: 'Developer terms',
      personalUseRationale: 'A first-party clause permits programmatic personal use.',
      documentedPermission: 'Developer terms allow automated access under the account holder key.',
    },
  ]);

  assert.deepEqual(groups.map((group) => group.label), ['incompatible', 'ambiguous', 'compatible']);
  assert.match(groups[0]!.heading, /highest tension/i);
  assert.deepEqual(
    groups[0]!.disclosures.map((disclosure) => `${disclosure.providerId}/${disclosure.nativeModeId}`),
    ['anthropic/cowork'],
  );
  assert.equal(groups[2]!.disclosures[0]!.documentedPermission,
    'Developer terms allow automated access under the account holder key.');
});

test('terms disclosure omits postures with no routes and the intro never gates a run', () => {
  const groups = termsDisclosureGroups([
    { providerId: 'openai', nativeModeId: 'work', displayName: 'ChatGPT Work', label: 'ambiguous',
      clauseRef: 'OpenAI Terms of Use', personalUseRationale: 'x' },
  ]);

  assert.deepEqual(groups.map((group) => group.label), ['ambiguous']);
  assert.match(TERMS_DISCLOSURE_INTRO, /personal, noncommercial/i);
  assert.match(TERMS_DISCLOSURE_INTRO, /never gates a run/i);
});

function connectionState(): DesktopAppState {
  return {
    view: 'accounts', busy: false, policyDraft: '',
    bootstrap: {
      revision: 1, workspaceId: 'workspace:one', developmentMode: 'FAKE PROVIDER — DEVELOPMENT ONLY',
      workspaces: [{ workspaceId: 'workspace:one', displayName: 'Workspace' }], tasks: [], sessions: [],
    },
    providerSetup: { revision: 1, methods: [], termsDisclosures: [] },
    workspaceParticipation: { revision: 0, workspaceId: 'workspace:one', accountParticipation: [] },
    workspaceAuthority: { revision: 0, workspaceId: 'workspace:one' },
    connections: {
      revision: 1, subscriptionAccounts: [],
      connections: [{
        connectionId: 'account:one', revision: 3, providerId: 'openai', method: 'official_client',
        modes: [{ nativeModeId: 'coding_agent', accountGroup: { id: 'openai-codex-work', label: 'Codex + Work' } }],
        label: 'Codex app', accountName: 'owner@example.com', status: 'connected', billing: 'subscription',
        checkedAt: null,
      }],
      targets: [{
        identity: seatIdentity({ targetId: 'openai/coding_agent/default#provider_default', providerId: 'openai',
          accountBindingId: 'account:one', nativeModeId: 'coding_agent', modelId: 'provider_default',
          effortId: 'provider_default' }),
        surfaceId: 'openai/coding_agent/default', availability: 'available',
        policyStatus: 'enabled', plans: false, searchesWeb: false, reachesWorkspace: true,
        supportedOperations: ['workspace_read', 'workspace_write'],
        settingEvidence: 'maintainer_experiment', confidence: 'high',
      }, {
        identity: seatIdentity({ targetId: 'openai/chat/other#provider_default', providerId: 'openai',
          accountBindingId: 'account:other', nativeModeId: 'chat', modelId: 'provider_default',
          effortId: 'provider_default' }),
        surfaceId: 'openai/chat/other', availability: 'available',
        policyStatus: 'enabled', plans: false, searchesWeb: false, reachesWorkspace: false,
        supportedOperations: ['workspace_read', 'workspace_write'],
        settingEvidence: 'maintainer_experiment', confidence: 'high',
      }],
    },
  };
}
