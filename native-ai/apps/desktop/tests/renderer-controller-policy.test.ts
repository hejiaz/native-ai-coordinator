import assert from 'node:assert/strict';
import test from 'node:test';

import { validatePolicy } from '@native-ai/policy';
import type { AnyCommandEnvelope } from '../shared/contracts.ts';
import { createDesktopAppController } from '../renderer/controller.ts';
import { fakeDevelopmentPolicy } from '../main/development/fake-provider.ts';
import { seatIdentity } from './canonical-fixtures.ts';
import { emptyRead, fakeApi, sequentialIds } from './renderer-controller-support.ts';

test('renderer controller previews the exact policy JSON before save', async () => {
  const commands: AnyCommandEnvelope[] = [];
  const policyJson = '{"schema_version":1}';
  const api = fakeApi(async (request) => {
    commands.push(request);
    if (request.command === 'save_policy') return {
      acceptedRevision: 5,
      cancellationResults: [{
        sessionId: 'session:running', status: 'failed', detail: 'native cancellation transport unavailable',
      }],
    };
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return { revision: 0, workspaces: [], tasks: [] };
    if (request.read === 'policy') return { revision: 4, policyJson };
    if (request.read === 'policy_preview') return {
      revision: 4, eligibleTargetIds: ['target:1'], errors: [],
      affectedQueuedAttemptIds: ['attempt:queued'], affectedActiveSessionIds: ['session:running'],
    };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());

  await controller.start();
  controller.editPolicy(policyJson);
  await controller.previewPolicy();
  assert.deepEqual(controller.getState().policyPreview?.eligibleTargetIds, ['target:1']);
  await controller.savePolicy(true);
  assert.equal(
    controller.getState().notice,
    'Policy saved. Cancellation could not be requested for session:running: native cancellation transport unavailable.',
  );

  const saved = commands.find((request) => request.command === 'save_policy');
  assert.deepEqual(saved, {
    requestId: 'request:13', command: 'save_policy', expectedRevision: 4,
    payload: { policyJson, cancelAffectedActiveTurns: true },
  });
  assert.equal(controller.getState().policyPreview, undefined);
});

test('renderer refuses to save a policy whose preview reports errors and never dispatches save_policy', async () => {
  const commands: AnyCommandEnvelope[] = [];
  const policyJson = '{"schema_version":1}';
  const api = fakeApi(async (request) => {
    commands.push(request);
    if (request.command === 'save_policy') return { acceptedRevision: 5, cancellationResults: [] };
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return { revision: 0, workspaces: [], tasks: [] };
    if (request.read === 'policy') return { revision: 4, policyJson };
    if (request.read === 'policy_preview') return {
      revision: 4, eligibleTargetIds: [],
      errors: ['schema_version must be a positive integer'],
      affectedQueuedAttemptIds: [], affectedActiveSessionIds: [],
    };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());

  await controller.start();
  controller.editPolicy(policyJson);
  await controller.previewPolicy();
  assert.deepEqual(controller.getState().policyPreview?.errors, ['schema_version must be a positive integer']);

  await assert.rejects(controller.savePolicy(true), /Resolve policy preview errors before saving\./);

  assert.equal(commands.some((request) => request.command === 'save_policy'), false);
  assert.equal(controller.getState().error, 'Resolve policy preview errors before saving.');
  assert.equal(controller.getState().notice, undefined);
  assert.deepEqual(controller.getState().policyPreview?.errors, ['schema_version must be a positive integer']);
});

test('renderer tree editing updates the same canonical policy JSON draft', async () => {
  const policyJson = JSON.stringify(fakeDevelopmentPolicy());
  const api = fakeApi(async (request) => {
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return { revision: 0, workspaces: [], tasks: [] };
    if (request.read === 'policy') return { revision: 3, policyJson };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());

  await controller.start();
  controller.editPolicyTree({
    providerId: 'fake-development', accountBindingId: 'fake-development-account',
    nativeModeId: 'work', modelId: 'fake-model', effortId: 'provider_default',
  }, false);

  const edited = validatePolicy(JSON.parse(controller.getState().policyDraft));
  assert.equal(edited.providers['fake-development']?.accounts['fake-development-account']?.modes.work?.models['fake-model']?.efforts.provider_default, false);
  assert.equal(controller.getState().policyPreview, undefined);
});

test('editing a policy draft that repeats a key reports it and leaves the draft as written', async () => {
  const policy = fakeDevelopmentPolicy();
  const policyJson = JSON.stringify(policy).replace('{', `{"schema_version":${policy.schema_version},`);
  const api = fakeApi(async (request) => {
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return { revision: 0, workspaces: [], tasks: [] };
    if (request.read === 'policy') return { revision: 3, policyJson };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());

  await controller.start();
  controller.editPolicyTree({
    providerId: 'fake-development', accountBindingId: 'fake-development-account', nativeModeId: 'work',
  }, false);
  assert.match(controller.getState().error ?? '', /duplicate object key/);
  assert.equal(controller.getState().policyDraft, policyJson);
});

test('ticking a model that offers one effort ticks that effort, and a model with several leaves the choice open', async () => {
  const target = (modelId: string, effortId: string) => ({
    identity: seatIdentity({ targetId: `openai/personal/chat/${modelId}/${effortId}`, providerId: 'openai',
      accountBindingId: 'personal', nativeModeId: 'chat', modelId, effortId }),
    surfaceId: `openai/chat/${modelId}`, policyStatus: 'disabled', supportedOperations: ['submit'],
  });
  const api = fakeApi(async (request) => {
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return { revision: 0, workspaces: [], tasks: [] };
    if (request.read === 'policy') return { revision: 3, policyJson: JSON.stringify(fakeDevelopmentPolicy()) };
    if (request.read === 'connection_status') return {
      revision: 1, connections: [],
      targets: [target('gpt-x', 'provider_default'), target('gpt-y', 'low'), target('gpt-y', 'high')],
    } as never;
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.start();
  const path = { providerId: 'openai', accountBindingId: 'personal', nativeModeId: 'chat' };

  controller.editPolicyTree({ ...path, modelId: 'gpt-x' }, true);
  controller.editPolicyTree({ ...path, modelId: 'gpt-y' }, true);

  const models = () => JSON.parse(controller.getState().policyDraft).providers.openai.accounts.personal.modes.chat.models;
  assert.deepEqual(models()['gpt-x'], { enabled: true, efforts: { provider_default: true } });
  assert.deepEqual(models()['gpt-y'], { enabled: true, efforts: {} });
  controller.editPolicyTree({ ...path, modelId: 'gpt-x' }, false);
  assert.deepEqual(models()['gpt-x'], { enabled: false, efforts: { provider_default: true } });
});

test('renderer bulk enable turns on every discovered target of one provider account in the policy draft', async () => {
  const target = (accountBindingId: string, nativeModeId: string, modelId: string) => ({
    identity: seatIdentity({ targetId: `openai/${accountBindingId}/${nativeModeId}/${modelId}`, providerId: 'openai',
      accountBindingId, nativeModeId, modelId, effortId: 'provider_default' }),
    surfaceId: `openai/${nativeModeId}`, policyStatus: 'disabled', supportedOperations: ['submit'],
  });
  const api = fakeApi(async (request) => {
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return { revision: 0, workspaces: [], tasks: [] };
    if (request.read === 'policy') return { revision: 3, policyJson: JSON.stringify(fakeDevelopmentPolicy()) };
    if (request.read === 'connection_status') return {
      revision: 1, connections: [],
      targets: [target('personal', 'chat', 'provider_default'), target('personal', 'coding_agent', 'gpt-x'),
        target('work', 'chat', 'provider_default')],
    } as never;
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());

  await controller.start();
  controller.enableAllPolicyTargets('openai', [target('personal', 'chat', 'provider_default').identity,
    target('personal', 'coding_agent', 'gpt-x').identity]);

  const edited = validatePolicy(JSON.parse(controller.getState().policyDraft));
  assert.equal(controller.getState().error, undefined);
  const personal = edited.providers.openai?.accounts.personal;
  assert.deepEqual(Object.keys(edited.providers.openai?.accounts ?? {}), ['personal']);
  assert.equal(personal?.modes.chat?.models.provider_default?.efforts.provider_default, true);
  assert.equal(personal?.modes.coding_agent?.models['gpt-x']?.efforts.provider_default, true);
  assert.ok(edited.providers['fake-development'], 'other providers are untouched');
  assert.equal(controller.getState().policyPreview, undefined);
});

test('renderer enables a provider\'s browser account and official client together, one account of each kind', async () => {
  const target = (accountBindingId: string, nativeModeId: string) => ({
    identity: seatIdentity({ targetId: `openai/${accountBindingId}/${nativeModeId}`, providerId: 'openai',
      accountBindingId, nativeModeId, modelId: 'provider_default', effortId: 'provider_default' }),
    surfaceId: `openai/${accountBindingId}/${nativeModeId}`, policyStatus: 'disabled', supportedOperations: ['submit'],
  });
  const connection = (connectionId: string, method: string) => ({
    connectionId, revision: 1, providerId: 'openai', method, status: 'connected', billing: 'subscription',
  });
  const api = fakeApi(async (request) => {
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return { revision: 0, workspaces: [], tasks: [] };
    if (request.read === 'policy') return { revision: 3, policyJson: JSON.stringify(fakeDevelopmentPolicy()) };
    if (request.read === 'connection_status') return {
      revision: 1,
      connections: [connection('web-one', 'browser'), connection('web-two', 'browser'),
        connection('cli', 'official_client')],
      targets: [target('web-one', 'chat'), target('web-two', 'work'), target('cli', 'coding_agent')],
    } as never;
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.start();
  const accounts = () => Object.keys(validatePolicy(JSON.parse(controller.getState().policyDraft)).providers.openai?.accounts ?? {})
    .sort();

  controller.enableAllPolicyTargets('openai', [target('web-one', 'chat').identity]);
  controller.enableAllPolicyTargets('openai', [target('cli', 'coding_agent').identity]);
  assert.deepEqual(accounts(), ['cli', 'web-one']);
  controller.editPolicyTree({ providerId: 'openai', accountBindingId: 'web-two', nativeModeId: 'work' }, true);
  assert.deepEqual(accounts(), ['cli', 'web-two'], 'another browser account replaces the first');
  assert.equal(controller.getState().error, undefined);
});

test('renderer loads the model notes, keeps edits as a draft, saves at the read revision, and undoes', async () => {
  const commands: AnyCommandEnvelope[] = [];
  let stored = { revision: 2, notes: {
    version: 3 as const, plannerInstructions: 'Prefer the browser chat.', plans: {}, modes: [], vendors: [], models: [{
      providerId: 'openai', modelId: 'gpt-x', strengths: 'Refactors.',
      updatedAt: '2026-09-20T00:00:00.000Z', locked: false, origin: 'seed' as const,
    }],
  } };
  const api = fakeApi(async (request) => {
    commands.push(request);
    if (request.command === 'save_model_notes') {
      stored = { revision: 3, notes: JSON.parse(request.payload.notesJson) };
      return { acceptedRevision: 3 };
    }
    if (request.command === 'undo_model_notes') return { acceptedRevision: 4 };
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return { revision: 0, workspaces: [], tasks: [] };
    if (request.read === 'policy') return { revision: 3, policyJson: JSON.stringify(fakeDevelopmentPolicy()) };
    if (request.read === 'model_notes') return stored;
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.start();
  assert.deepEqual(controller.getState().modelNotes, stored);
  assert.equal(controller.getState().modelNotesDraft, undefined);

  const draft = { ...stored.notes, plannerInstructions: 'Prefer Codex for code.' };
  controller.editModelNotes(draft);
  assert.deepEqual(controller.getState().modelNotesDraft, draft);
  controller.discardModelNotes();
  assert.equal(controller.getState().modelNotesDraft, undefined);

  controller.editModelNotes(draft);
  await controller.saveModelNotes();
  const save = commands.find(({ command }) => command === 'save_model_notes');
  assert.equal(save?.expectedRevision, 2, 'the save is pinned to the revision the draft was edited from');
  assert.deepEqual(JSON.parse((save?.payload as { notesJson: string }).notesJson), draft);
  assert.equal(controller.getState().modelNotes?.revision, 3);
  assert.equal(controller.getState().modelNotesDraft, undefined, 'a saved draft is cleared');

  await controller.undoModelNotes();
  const undo = commands.find(({ command }) => command === 'undo_model_notes');
  assert.equal(undo?.expectedRevision, 3);
  assert.match(controller.getState().notice ?? '', /restored/i);
});

test('a model-notes draft saves at the revision it was edited from, so a newer refresh raises a conflict', async () => {
  const commands: AnyCommandEnvelope[] = [];
  const notes = { version: 3 as const, plannerInstructions: 'base', plans: {}, modes: [], vendors: [], models: [] };
  let stored = { revision: 5, notes };
  const api = fakeApi(async (request) => {
    commands.push(request);
    if (request.command !== 'save_model_notes') throw new Error(`unexpected command ${request.command}`);
    if (request.expectedRevision !== stored.revision) throw new Error('model notes revision conflict');
    stored = { revision: stored.revision + 1, notes: JSON.parse(request.payload.notesJson) };
    return { acceptedRevision: stored.revision };
  }, async (request) => {
    if (request.read === 'bootstrap') return { revision: 0, workspaces: [], tasks: [] };
    if (request.read === 'policy') return { revision: 3, policyJson: JSON.stringify(fakeDevelopmentPolicy()) };
    if (request.read === 'model_notes') return stored;
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.start();

  controller.editModelNotes({ ...notes, plannerInstructions: 'first edit' });
  // A background notes refresh lands while the user is still editing; the full event refresh re-reads it.
  stored = { revision: 6, notes: { ...notes, plannerInstructions: 'web refreshed' } };
  await controller.refresh();
  const draft = { ...notes, plannerInstructions: 'second edit' };
  controller.editModelNotes(draft);
  await assert.rejects(() => controller.saveModelNotes(), /revision conflict/);
  assert.equal(commands[0]?.expectedRevision, 5, 'the save is pinned to the revision the draft started from');
  assert.equal(stored.notes.plannerInstructions, 'web refreshed', 'the refreshed notes are not silently replaced');
  assert.deepEqual(controller.getState().modelNotesDraft, draft, 'the rejected draft is kept for the user');

  controller.discardModelNotes();
  controller.editModelNotes(draft);
  await controller.saveModelNotes();
  assert.equal(commands[1]?.expectedRevision, 6, 'a draft restarted after discarding is based on the current notes');
  assert.equal(controller.getState().modelNotesDraftRevision, undefined);
});

test('renderer refresh runs in the selected workspace at the read revision, refuses over a draft, and reloads the status', async () => {
  const commands: AnyCommandEnvelope[] = [];
  const notes = { version: 3 as const, plannerInstructions: '', plans: {}, modes: [], vendors: [], models: [] };
  let stored: { revision: number; notes: typeof notes; refresh: unknown } = { revision: 5, notes, refresh: null };
  const api = fakeApi(async (request) => {
    commands.push(request);
    if (request.command !== 'refresh_model_notes') throw new Error(`unexpected command ${request.command}`);
    stored = { ...stored, refresh: { taskId: 'task-refresh', startedAt: '2026-09-23T10:00:00.000Z', state: 'running' } };
    return { acceptedRevision: 5, taskId: 'task-refresh' };
  }, async (request) => {
    if (request.read === 'bootstrap') return { revision: 0, workspaces: [], tasks: [], workspaceId: 'workspace-1' };
    if (request.read === 'policy') return { revision: 3, policyJson: JSON.stringify(fakeDevelopmentPolicy()) };
    if (request.read === 'model_notes') return stored;
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.start();

  controller.editModelNotes({ ...notes, plannerInstructions: 'unsaved' });
  await assert.rejects(() => controller.refreshModelNotes(false), /Save or discard/);
  assert.equal(commands.length, 0, 'a refresh never runs over unsaved edits');
  controller.discardModelNotes();

  await controller.refreshModelNotes(true);
  assert.equal(commands[0]?.expectedRevision, 5);
  assert.deepEqual(commands[0]?.payload, { workspaceId: 'workspace-1', everything: true },
    'Refresh everything asks about every note, not only the stale ones');
  assert.equal(controller.getState().modelNotes?.refresh?.state, 'running');
  assert.match(controller.getState().notice ?? '', /Refresh started/);
});

test('turning on all accounts approves each for the workspace and allows every model it offers, saved through the '
  + 'policy\'s own preview, and refuses over unsaved policy changes', async () => {
  const commands: AnyCommandEnvelope[] = [];
  const target = (accountBindingId: string, providerId: string, nativeModeId: string, modelId: string) => ({
    identity: seatIdentity({ targetId: `${providerId}/${accountBindingId}/${nativeModeId}/${modelId}`, providerId,
      accountBindingId, nativeModeId, modelId, effortId: 'provider_default' }),
    surfaceId: `${providerId}/${nativeModeId}`, policyStatus: 'disabled', supportedOperations: ['submit'],
  });
  const connection = (connectionId: string, providerId: string, method: string) => ({
    connectionId, revision: 1, providerId, method, status: 'connected', billing: 'subscription',
  });
  let saved = JSON.stringify(fakeDevelopmentPolicy(), null, 2);
  const api = fakeApi(async (request) => {
    commands.push(request);
    if (request.command === 'set_workspace_participation') return { acceptedRevision: 7 };
    if (request.command === 'save_policy') {
      saved = (request.payload as { policyJson: string }).policyJson;
      return { acceptedRevision: 4, cancellationResults: [] };
    }
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return {
      revision: 1, workspaceId: 'workspace:one', workspaces: [{ workspaceId: 'workspace:one', displayName: 'Project' }],
      tasks: [],
    };
    if (request.read === 'policy') return { revision: 3, policyJson: saved };
    if (request.read === 'policy_preview') return {
      revision: 3, eligibleTargetIds: [], errors: [],
      affectedQueuedAttemptIds: [], affectedActiveSessionIds: [],
    };
    if (request.read === 'workspace_participation') return {
      revision: 6, workspaceId: 'workspace:one',
      accountParticipation: [{ accountBindingId: 'claude-web', accountGroupId: 'anthropic-chat' }],
    };
    if (request.read === 'connection_status') return {
      revision: 1,
      connections: [connection('chatgpt-web', 'openai', 'browser'), connection('codex', 'openai', 'official_client'),
        connection('claude-web', 'anthropic', 'browser')],
      targets: [target('chatgpt-web', 'openai', 'chat', 'gpt-x'), target('codex', 'openai', 'coding_agent', 'gpt-x'),
        target('claude-web', 'anthropic', 'chat', 'opus')],
    } as never;
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.start();
  const members = [{ accountBindingId: 'chatgpt-web', accountGroupId: 'openai-chat' },
    { accountBindingId: 'codex', accountGroupId: 'openai-codex' },
    { accountBindingId: 'claude-web', accountGroupId: 'anthropic-chat' }];

  controller.editPolicyTree({ providerId: 'openai', accountBindingId: 'chatgpt-web', nativeModeId: 'chat' }, true);
  await assert.rejects(controller.useAllAccounts(members), /Save or discard your policy changes first\./);
  assert.equal(commands.length, 0, 'nothing is sent over unsaved changes');
  controller.editPolicy(controller.getState().policy!.policyJson);

  await controller.useAllAccounts(members);
  assert.deepEqual(commands.map(({ command, expectedRevision }) => `${command}@${expectedRevision}`),
    ['set_workspace_participation@6', 'save_policy@3']);
  assert.deepEqual(commands[0]!.payload, { workspaceId: 'workspace:one', accountParticipation: members });
  assert.deepEqual(commands[1]!.payload, { policyJson: saved, 
    cancelAffectedActiveTurns: false });
  const policy = validatePolicy(JSON.parse(saved));
  assert.equal(policy.providers.openai?.accounts['chatgpt-web']?.modes.chat?.models['gpt-x']?.efforts.provider_default,
    true);
  assert.equal(policy.providers.openai?.accounts.codex?.modes.coding_agent?.models['gpt-x']?.efforts.provider_default,
    true);
  assert.equal(policy.providers.anthropic?.accounts['claude-web']?.modes.chat?.models.opus?.efforts.provider_default,
    true);
  const state = controller.getState();
  assert.equal(state.policyDraft, saved, 'the saved policy is the draft again');
  assert.equal(state.policyPreview, undefined);
  assert.equal(state.notice, 'Every account is on, with every model it offers.');
});
