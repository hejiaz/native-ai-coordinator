import assert from 'node:assert/strict';
import { manifestAccountGroup } from '@native-ai/endpoint';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { MODEL_NOTES_LIMITS, type EventRecord, type ModelNotes, type SurfaceKey } from '@native-ai/shared';
import type { PlannerDecision } from '@native-ai/routing';
import { CoordinatorService, refreshInstruction, refreshRepliesFromEvents } from '../src/index.ts';
import {
  TARGET, SEARCH, FakeClock, FakeEndpoint, SequentialIds, targetsWithSearch, sendDecision, finishDecision,
  policyWithSearch,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

const SOURCE = 'https://example.com/model-card';
/** The fixture clock's first reading. */
const NOW = '2026-09-19T00:01:00.000Z';
const FRESH = '2026-09-01T00:00:00.000Z';
const STALE = '2026-08-18T00:00:00.000Z';

const seed = (updatedAt = FRESH) => ({ updatedAt, locked: false, origin: 'seed' as const });
const mine = { updatedAt: FRESH, locked: true, origin: 'user' as const };

const NOTES: ModelNotes = {
  version: 3,
  plannerInstructions: 'Prefer the browser chat for research.',
  plans: {},
  modes: [],
  vendors: [{ providerId: 'openai', strengths: 'old vendor words', ...seed() }],
  models: [
    { providerId: 'openai', modelId: 'gpt-x', strengths: 'old best at', ...seed() },
    { providerId: 'anthropic', modelId: 'claude-y', strengths: 'my own words', ...mine },
  ],
};

function replyEvent(reply: string): EventRecord {
  return { type: 'native_reply', payload: { reply } } as unknown as EventRecord;
}

/** A subject's section of a refresh reply, its facts citing SOURCE. */
function section(heading: string, strengths: string, weaknesses = 'slower than its siblings'): string {
  return [heading, `- strengths: ${strengths} ([card](${SOURCE}), 2026-10-17)`,
    `- weaknesses: ${weaknesses} ([card](${SOURCE}), 2026-10-16)`, ''].join('\n');
}

/** The subjects a brief lists, under their section headings. */
function subjects(brief: string): string[] {
  const lines = brief.split('\n');
  const start = lines.indexOf('Subjects, in the order of the turns:') + 1;
  return lines.slice(start, lines.indexOf('', start));
}

/**
 * A service whose router, the fake chat, sends one reply-only assignment and then finishes, with DeepSeek Search as the
 * chat the user set to refresh the notes unless `refreshTarget` says otherwise. The connected accounts offer DeepSeek
 * Search, a chat, and the fake vendor's model in a mode of no kind, so its refresh lists the chat mode, vendor deepseek,
 * and vendor fake with its model.
 */
async function refreshFixture(
  t: test.TestContext, options: { reply?: string; refreshTarget?: SurfaceKey | null; notes?: ModelNotes } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-notes-refresh-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  await mkdir(workspaceRoot);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const refreshTarget = options.refreshTarget === undefined ? SEARCH.key : options.refreshTarget;
  await database.savePolicy({ ...policyWithSearch(), model_notes: { refresh_target: refreshTarget } }, 0);
  offerTargets(database, targetsWithSearch());
  await database.saveModelNotes(options.notes ?? NOTES, 0);
  const endpoint = new FakeEndpoint();
  endpoint.collectOverride = {
    provenance: 'native_export_to_local',
    reply: options.reply ?? '',
  };
  let assigned = false;
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed): Promise<PlannerDecision> => {
      if (assigned) return finishDecision();
      assigned = true;
      return sendDecision({
        kind: 'create_assignment', targetId: SEARCH.targetId,
        objective: 'Refresh the model notes', artifactIds: [],
      }, routed);
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'notes-refresh',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceRoot, displayName: 'Fixture',
    accountParticipation: [{ accountBindingId: TARGET.key.accountBindingId, accountGroupId: 'account' }, { accountBindingId: SEARCH.key.accountBindingId,
      accountGroupId: manifestAccountGroup(SEARCH.key.providerId, SEARCH.key.nativeModeId).id }],
  });
  return { database, service };
}

const OPENAI_CHAT = [{ providerId: 'openai', nativeModeId: 'chat', modelId: 'gpt-x' }];

test('the refresh asks for strengths and weaknesses that tell each subject from its siblings, each citing its dated page',
  () => {
    const brief = refreshInstruction({ ...NOTES, vendors: [] }, OPENAI_CHAT, NOW)!;
    assert.match(brief, /vendor's own current pages/);
    assert.match(brief, /what kinds of work it handles well/);
    assert.match(brief, /Leave out speed, prices, plan limits and access/);
    assert.match(brief, new RegExp(`at most ${MODEL_NOTES_LIMITS.fact} characters.*Cite one source page as a Markdown link`));
    assert.match(brief, /```markdown\n## vendor <id>\n- strengths: [^\n]+\n- weaknesses: /);
    assert.match(brief, /\n### mode <chat \| work \| deep_research \| coding_agent>\n/);
    assert.match(brief, /\nDo not write a file\.$/);
    // "Markdown only" would make the worker drop the outcome receipt it must append.
    assert.doesNotMatch(brief, /only Markdown|nothing else|JSON/);
  });

// A worker is sent its step alone (owner, 2026-11-28), and the reply shape this request sets is what the app parses, so
// the request asks its planner to hand each step the file that holds it, which the brief's TASK section names.
test('the refresh asks its planner to hand each step this request\'s file, which holds the reply shape', () => {
  const brief = refreshInstruction({ ...NOTES, vendors: [] }, OPENAI_CHAT, NOW)!;
  assert.match(brief.split('\n')[1]!, /Hand each step this request's own file as an input: its step replies in the shape this request sets\./);
});

test('the refresh asks for its section inside one Markdown code block, whose text a chat page shows as written, and a '
  + 'fenced reply reads as its section', () => {
  // A chat page renders Markdown: a reply collected from its rendering keeps a heading's and a link's words only.
  const rendered = 'Modes\nmode chat\n\nstrengths: Better than Work for exploration. (ChatGPT — Release Notes, 2026-07-16)';
  assert.throws(() => refreshRepliesFromEvents([replyEvent(rendered)]), /the refresh replies hold no section/);
  const brief = refreshInstruction({ ...NOTES, vendors: [] }, OPENAI_CHAT, NOW)!;
  assert.match(brief, /Reply with the section inside one ```markdown code block, so its headings and links show as /);
  // A client that replies in plain text keeps the fence lines; they end a fact, and are no part of it.
  const fenced = `\`\`\`markdown\n## vendor openai\n- strengths: fenced words ([card](${SOURCE}), 2026-10-17)\n\`\`\``;
  const { replies } = refreshRepliesFromEvents([replyEvent(fenced)]);
  assert.deepEqual(replies[0]!.vendors.map(({ strengths }) => strengths), ['fenced words']);
});

test('the refresh asks for practical capabilities a planner can act on, not benchmark scores or percentages', () => {
  const brief = refreshInstruction({ ...NOTES, vendors: [] }, OPENAI_CHAT, NOW)!;
  // The planner needs to know what kind of work each model handles, not "scores 69.9% on FrontierSWE v2".
  assert.match(brief, /what kind[s]? of (work|task)/i,
    'the brief should ask for what kind of work each subject handles');
  assert.match(brief, /not benchmark/i,
    'the brief should explicitly exclude benchmark scores');
  // The old "No subject-area lists" blocked the practical descriptions a planner needs.
  assert.doesNotMatch(brief, /No subject-area lists/,
    'the brief should not block subject-area descriptions');
});

test('the brief stresses the character limit so facts stay within it, not buried after a long instruction', () => {
  const brief = refreshInstruction({ ...NOTES, vendors: [] }, OPENAI_CHAT, NOW)!;
  // The limit must be near the shape instruction the model reads last, not only in the middle of a paragraph.
  const templateIndex = brief.indexOf('```markdown');
  const limitMention = brief.lastIndexOf(`${MODEL_NOTES_LIMITS.fact}`);
  assert.ok(limitMention > templateIndex - 300,
    'the character limit should appear near the reply template, not only far above it');
});

test('the refresh asks only about stale or missing notes: a fresh note is not asked, a 31-day-old one is, and a locked '
  + 'one never is', () => {
  const detected = [...OPENAI_CHAT, { providerId: 'anthropic', nativeModeId: 'coding_agent', modelId: 'claude-y' }];
  const current = { ...NOTES, modes: [{ modeKind: 'chat' as const, strengths: 'talks', ...seed() }],
    vendors: [{ providerId: 'openai', strengths: 'fresh', ...seed() },
      { providerId: 'anthropic', strengths: 'old', ...seed(STALE) }] };
  assert.deepEqual(subjects(refreshInstruction(current, detected, NOW)!), [
    '## Modes', '- mode coding_agent',
    '## vendor anthropic', '- vendor anthropic', '- anthropic models its CLI accepts that the notes do not name',
  ], 'the fresh chat mode, the fresh vendor openai and its fresh gpt-x, and the locked claude-y are not asked about');
  const later = new Date(Date.parse(FRESH) + 31 * 24 * 60 * 60 * 1000).toISOString();
  assert.deepEqual(subjects(refreshInstruction(current, detected, later)!), [
    '## Modes', '- mode chat', '- mode coding_agent',
    '## vendor anthropic', '- vendor anthropic', '- anthropic models its CLI accepts that the notes do not name',
    '## vendor openai', '- vendor openai', '- openai model gpt-x',
  ]);
});

test('Refresh everything asks about every unlocked note; with every note current, the refresh asks nothing', () => {
  const current = { ...NOTES, modes: [{ modeKind: 'chat' as const, strengths: 'talks', ...seed() }] };
  assert.equal(refreshInstruction(current, OPENAI_CHAT, NOW), undefined);
  assert.deepEqual(subjects(refreshInstruction(current, OPENAI_CHAT, NOW, true)!), [
    '## Modes', '- mode chat', '## vendor openai', '- vendor openai', '- openai model gpt-x',
  ]);
  const locked = { ...current, modes: current.modes.map((note) => ({ ...note, locked: true })),
    vendors: current.vendors.map((note) => ({ ...note, locked: true })),
    models: current.models.map((note) => ({ ...note, locked: true })) };
  assert.equal(refreshInstruction(locked, OPENAI_CHAT, NOW, true), undefined, 'a locked note is never asked about');
});

test('the refresh gives one section per connected vendor, in id order, each of its models once however many modes '
  + 'offer it, after the Modes', () => {
  const brief = refreshInstruction({ ...NOTES, vendors: [], models: [] }, [
    { providerId: 'openai', nativeModeId: 'chat', modelId: 'gpt-6.1-sol' },
    { providerId: 'openai', nativeModeId: 'coding_agent', modelId: 'gpt-6-1-sol' },
    { providerId: 'google', nativeModeId: 'deep_research', modelId: 'provider_default' },
    { providerId: 'deepseek', nativeModeId: 'search', modelId: 'provider_default' },
  ], NOW)!;
  assert.deepEqual(subjects(brief), [
    '## Modes', '- mode chat', '- mode deep_research', '- mode coding_agent',
    '## vendor deepseek', '- vendor deepseek',
    '## vendor google', '- vendor google',
    '## vendor openai', '- vendor openai', '- openai model gpt-6.1-sol',
    '- openai models its CLI accepts that the notes do not name',
  ]);
  assert.match(brief, /^Work through the 4 sections below one at a time, in order: one step per section, each /m);
  assert.doesNotMatch(brief, /anthropic|claude-y/, 'a vendor no account connects is not refreshed');
});

test('a CLI model whose efforts no note gives is asked about however fresh its note, and a vendor whose CLI alone is '
  + 'left to ask gets no section', () => {
  const cli = (modelId: string, more: object = {}) =>
    ({ providerId: 'anthropic', modelId, strengths: 'hard work', cliModelId: `claude-${modelId}`,
      aliases: [`claude-${modelId}`], ...seed(), ...more });
  const notes = { ...NOTES, vendors: [{ providerId: 'anthropic', strengths: 'careful', ...seed() }],
    modes: [{ modeKind: 'coding_agent' as const, strengths: 'edits files', ...seed() }],
    models: [cli('opus-x'), cli('sonnet-x', { efforts: ['low', 'high'] })] };
  const detected = [{ providerId: 'anthropic', nativeModeId: 'coding_agent', modelId: 'claude-sonnet-x' }];
  assert.deepEqual(subjects(refreshInstruction(notes, detected, NOW)!), [
    '## vendor anthropic', '- anthropic model opus-x', '- anthropic models its CLI accepts that the notes do not name',
  ]);
  const known = { ...notes, models: [cli('opus-x', { efforts: ['low'] }), cli('sonnet-x', { efforts: ['low'] })] };
  assert.equal(refreshInstruction(known, detected, NOW), undefined);
});

// A vendor's note is read by a planner choosing among the modes the user has: what its other products, developer APIs
// or open weights do tells that planner nothing, and a long note crowds every planner turn (owner, 2026-12-04).
test('the refresh asks of a vendor only what the modes the user has from it do, in one short sentence a line', () => {
  const detected = [...OPENAI_CHAT, { providerId: 'openai', nativeModeId: 'deep_research', modelId: 'provider_default' },
    { providerId: 'deepseek', nativeModeId: 'chat', modelId: 'provider_default' }];
  const brief = refreshInstruction({ ...NOTES, vendors: [] }, detected, NOW, true)!;
  assert.match(brief, /\nThe modes I use, by vendor:\n- deepseek: chat\n- openai: chat, deep_research\n/);
  assert.match(brief, /for a vendor, what the modes I use from it do well that other vendors' do not, and what they do /);
  assert.match(brief, /never its other products, developer APIs or open weights/);
  assert.match(brief, new RegExp(`one short sentence, about 30 words and at most ${MODEL_NOTES_LIMITS.fact} characters`));
  assert.doesNotMatch(brief, /what its products do well/);
});

test('the refresh says what the plan the user holds with a connected vendor allows, and names no other plan', () => {
  const brief = refreshInstruction({ ...NOTES, plans: { openai: 'Plus', google: 'AI Pro' } }, OPENAI_CHAT, NOW, true)!;
  assert.match(brief, /\nMy plans \(say what that plan allows\):\n- openai: Plus\n/);
  assert.doesNotMatch(brief, /AI Pro/, 'a plan with a vendor not connected is not named');
  assert.doesNotMatch(refreshInstruction(NOTES, OPENAI_CHAT, NOW, true)!, /My plans/);
});

test('a refresh reply read against its brief reads each subject it listed, a model in any spelling, and a model its '
  + 'CLI accepts, and refuses each other section, saying why', () => {
  const brief = refreshInstruction({ ...NOTES, vendors: [], models: [] }, [
    { providerId: 'openai', nativeModeId: 'chat', modelId: 'gpt-6-1-sol' },
    { providerId: 'openai', nativeModeId: 'coding_agent', modelId: 'provider_default' },
  ], NOW)!;
  const reply = ['## Modes', section('### mode chat', 'answers at once'),
    '## vendor openai', section('', 'broad tools').trimStart(),
    section('### model GPT-6.1 Sol', 'deeper than its siblings'),
    '### model gpt-new', 'CLI: gpt-new · efforts: low, high', '',
    section('### mode work', 'not under Modes, so passed over'),
    '## vendor google', section('', 'not connected').trimStart(),
  ].join('\n');
  const { replies, refused } = refreshRepliesFromEvents([replyEvent(reply)], brief);
  assert.deepEqual(refused, ['vendor google: the brief did not list this subject']);
  const [read] = replies;
  assert.deepEqual(read!.modes.map(({ modeKind }) => modeKind), ['chat']);
  assert.deepEqual(read!.vendors.map(({ providerId }) => providerId), ['openai']);
  assert.deepEqual(read!.models.map(({ modelId, cliModelId, efforts }) => [modelId, cliModelId, efforts]),
    [['GPT-6.1 Sol', undefined, undefined], ['gpt-new', 'gpt-new', ['low', 'high']]]);
});

test('every reply of a refresh is read in order, one vendor a turn, and a turn that holds no section is passed over',
  () => {
    const first = `Here is the first section.\n## vendor openai\n${section('', 'first part').trimStart()}\nShall I go on?`;
    const between = 'Should I also cover {Anthropic, Google}? I will do Google next.';
    // A page's quoted, bolded rendering, citing its page as a plain address.
    const second = `> ## vendor google\n> - **strengths:** second part (${SOURCE}, 2026-10-17)`;
    const { replies, refused } = refreshRepliesFromEvents([replyEvent(first), replyEvent(between), replyEvent(second)]);
    assert.deepEqual(refused, []);
    assert.deepEqual(replies.map(({ vendors }) => vendors.map(({ providerId, strengths }) => [providerId, strengths])),
      [[['openai', 'first part']], [['google', 'second part']]]);
    assert.deepEqual(replies[1]!.sources, [{ providerId: 'google', fact: 'strengths', url: SOURCE }]);
    assert.throws(() => refreshRepliesFromEvents([replyEvent('No notes today.')]), /the refresh replies hold no section/);
    assert.throws(() => refreshRepliesFromEvents([]), /without a chat reply/);
  });

test('refresh is an ordinary task pinned to the chat the user set, recorded as running, and one runs at a time',
  async (t) => {
  const { database, service } = await refreshFixture(t);
  const { taskId } = await service.refreshModelNotes('workspace-1');

  const task = (await database.readTask(taskId))!;
  assert.equal(task.state, 'active');
  assert.equal(task.goal, refreshInstruction(NOTES, [TARGET.key, SEARCH.key], NOW));
  assert.deepEqual(subjects(task.goal), ['## Modes', '- mode chat', '## vendor deepseek', '- vendor deepseek',
    '## vendor fake', '- vendor fake', '- fake model model']);
  assert.deepEqual(task.constraints, {
    pinProviders: ['deepseek'], pinSurfaces: ['search'], pinModels: ['provider_default'],
    pinEfforts: ['provider_default'],
  }, 'pinned to exactly the chat the user set, never to a shipped vendor');
  assert.equal(task.agentFolder, '.', 'its sessions start in the workspace folder itself');
  assert.deepEqual(await database.readModelNotesRefresh(),
    { taskId, startedAt: task.createdAt, state: 'running' });
  await assert.rejects(() => service.refreshModelNotes('workspace-1'), /already running/);
  assert.equal((await database.listTasks()).length, 1, 'a refused refresh creates no task');
});

test('with every note current, Refresh starts no task and offers Refresh everything, which starts one', async (t) => {
  const current: ModelNotes = { ...NOTES, modes: [{ modeKind: 'chat', strengths: 'talks', ...seed() }],
    vendors: ['deepseek', 'fake'].map((providerId) => ({ providerId, strengths: 'known', ...seed() })),
    models: [{ providerId: 'fake', modelId: 'model', strengths: 'known', ...seed() }] };
  const { database, service } = await refreshFixture(t, { notes: current });
  await assert.rejects(() => service.refreshModelNotes('workspace-1'),
    { message: 'Every note is current. Choose Refresh everything to ask about them all again.' });
  assert.deepEqual(await database.listTasks(), []);
  assert.equal(await database.readModelNotesRefresh(), null);
  const { taskId } = await service.refreshModelNotes('workspace-1', true);
  assert.match((await database.readTask(taskId))!.goal, /\n- fake model model\n/);
});

// Seen 2026-11-17: Settings had a chat set to refresh the notes and no planner, so the refresh task paused at once with
// "No planner is chosen". The chat the user set to refresh the notes plans its refresh (owner, 2026-11-17).
test('the chat set to refresh the notes is the refresh task\'s planner, whatever Settings names or leaves unset',
  async (t) => {
  const { database, service } = await refreshFixture(t);
  const current = (await database.readPolicy())!;
  await database.savePolicy({ ...current.policy, router: { ...current.policy.router, planner: null } },
    current.revision);
  const { taskId } = await service.refreshModelNotes('workspace-1');
  const task = (await database.readTask(taskId))!;
  assert.deepEqual(task.planningPreferences.planner, SEARCH.key, 'the refresh chat plans its own refresh');
  await service.runUntilIdle();
  assert.doesNotMatch((await database.readTask(taskId))!.pauseReason ?? '', /planner/,
    'the refresh does not wait for a planner');
});

test('with no chat set to refresh the notes, Refresh starts no task and says to choose one', async (t) => {
  const { database, service } = await refreshFixture(t, { refreshTarget: null });
  await assert.rejects(() => service.refreshModelNotes('workspace-1'),
    /Choose the chat that refreshes the model notes in Settings › Planner\./);
  assert.deepEqual(await database.listTasks(), []);
  assert.equal(await database.readModelNotesRefresh(), null);
});

// The refresh reads vendor pages, which a chat that does not search the web cannot: DeepSeek's chat with Search off
// refuses the refresh for want of web access.
test('a chat whose mode does not search the web, such as DeepSeek\'s chat, starts no refresh and says to choose one '
  + 'that does', async (t) => {
  for (const refreshTarget of [{ ...SEARCH.key, nativeModeId: 'chat' }, TARGET.key]) {
    const { database, service } = await refreshFixture(t, { refreshTarget });
    await assert.rejects(() => service.refreshModelNotes('workspace-1'), { message: 'The chat set to refresh the model '
      + 'notes does not search the web. Choose one that does in Settings › Planner.' }, refreshTarget.providerId);
    assert.deepEqual(await database.listTasks(), []);
    assert.equal(await database.readModelNotesRefresh(), null);
  }
});

// The chat set to refresh the notes plans the refresh (owner, 2026-11-17); DeepSeek Search searches the web but its
// provider package does not mark it as able to plan, so it would pause the refresh with no planner.
test('a chat that searches the web but cannot plan, such as DeepSeek Search, starts no refresh and says to choose one '
  + 'that can', async (t) => {
  const { database, service } = await refreshFixture(t);
  const [fake, search] = targetsWithSearch();
  const { planner: _planner, ...cannotPlan } = search!.entry;
  offerTargets(database, [fake!, { ...search!, entry: cannotPlan }]);
  await assert.rejects(() => service.refreshModelNotes('workspace-1'), { message: 'The chat set to refresh the model '
    + 'notes cannot plan its refresh. Choose one that can in Settings › Planner.' });
  assert.deepEqual(await database.listTasks(), []);
  assert.equal(await database.readModelNotesRefresh(), null);
});

test('two refreshes requested at once start one task, and the other is refused before it creates any', async (t) => {
  const { database, service } = await refreshFixture(t);
  const results = await Promise.allSettled([
    service.refreshModelNotes('workspace-1'),
    service.refreshModelNotes('workspace-1'),
  ]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
  assert.match(String((results.find(({ status }) => status === 'rejected') as PromiseRejectedResult).reason), /already running/);
  assert.equal((await database.listTasks()).length, 1);
});

// The refresh lists the chat mode, vendor deepseek's stale note and the fake model no note describes; the user locks
// vendor deepseek's note while it runs, so the reply names a locked note its brief listed.
test('a completed refresh merges the reply as a new revision that keeps locked notes, and undo restores it', async (t) => {
  const reply = ['Here are your notes.', '## Modes', section('### mode chat', 'answers at once'),
    '## vendor deepseek', section('', 'a refresh must not overwrite this').trimStart(),
    '## vendor fake', section('### model model', 'a model the notes did not know')].join('\n');
  const started = { ...NOTES, vendors: [{ providerId: 'deepseek', strengths: 'old words', ...seed(STALE) }] };
  const { database, service } = await refreshFixture(t, { notes: started, reply });
  const { taskId } = await service.refreshModelNotes('workspace-1');
  const locked = { ...started, vendors: [{ providerId: 'deepseek', strengths: 'my own words', ...mine }] };
  await database.saveModelNotes(locked, 1);
  await service.runUntilIdle();

  assert.equal((await database.readTask(taskId))?.state, 'completed');
  const { revision, notes } = await database.readModelNotes();
  assert.equal(revision, 3);
  assert.equal(notes.plannerInstructions, NOTES.plannerInstructions);
  assert.deepEqual(notes.modes.map(({ modeKind, strengths, origin, locked: lock }) => [modeKind, strengths, origin, lock]),
    [['chat', 'answers at once', 'refresh', false]]);
  assert.deepEqual(notes.vendors, locked.vendors, 'the locked note is kept exactly');
  const model = notes.models.find(({ providerId }) => providerId === 'fake');
  assert.equal(model?.weaknesses, 'slower than its siblings');
  assert.equal(model?.origin, 'refresh');
  const refresh = await database.readModelNotesRefresh();
  assert.equal(refresh?.state, 'applied');
  assert.equal(refresh?.appliedRevision, 3);
  assert.deepEqual(refresh?.sources?.slice(0, 2), [
    { modeKind: 'chat', fact: 'strengths', url: SOURCE },
    { modeKind: 'chat', fact: 'weaknesses', url: SOURCE },
  ], 'each fact\'s page is kept with the refresh that cited it');
  assert.doesNotMatch(JSON.stringify(notes), /example\.com/, 'and never in the notes');

  assert.equal(await database.applyModelNotesRefresh(taskId, [], '2026-09-20T00:00:00.000Z'), null,
    'a reply is applied at most once');
  await database.failModelNotesRefresh(taskId, 'a late settle pass', '2026-09-20T00:00:00.000Z');
  assert.deepEqual(await database.readModelNotesRefresh(), refresh, 'an applied refresh is never marked failed afterwards');

  await database.undoModelNotes(3);
  assert.deepEqual((await database.readModelNotes()).notes, locked);
});

test('a refresh reply with no section that keeps the rules leaves the notes unchanged and records why', async (t) => {
  for (const [reply, detail] of [
    ['The models are all great.', /^the refresh replies hold no section$/],
    ['## vendor fake\n- strengths: coding, writing', /^vendor fake: its strengths list subject areas; /],
    [`## vendor fake\n- strengths: ${'x'.repeat(MODEL_NOTES_LIMITS.fact + 1)}`, /^vendor fake: its strengths run past 600 /],
    // The notes hold an unlocked note on this model, but the refresh asks about connected vendors only.
    [section('## vendor openai', 'not asked about'), /^vendor openai: the brief did not list this subject$/],
    ['## vendor fake\n- other: no fact', /^vendor fake: it states no strengths or weaknesses$/],
  ] as const) {
    const { database, service } = await refreshFixture(t, { reply });
    await service.refreshModelNotes('workspace-1');
    await service.runUntilIdle();

    assert.deepEqual(await database.readModelNotes().then(({ revision, notes }) => ({ revision, notes })),
      { revision: 1, notes: NOTES }, reply);
    const refresh = await database.readModelNotesRefresh();
    assert.equal(refresh?.state, 'failed', reply);
    assert.match(refresh?.detail ?? '', detail);
  }
});

test('a refresh applies every section that keeps the rules, and records why it left out each other one', async (t) => {
  const reply = ['## vendor fake', section('', 'kept').trimStart(), section('### model model', 'also kept'),
    section('## vendor openai', 'not asked about'), section('## vendor fake', 'said twice')].join('\n');
  const { database, service } = await refreshFixture(t, { reply });
  await service.refreshModelNotes('workspace-1');
  await service.runUntilIdle();

  const { revision, notes } = await database.readModelNotes();
  assert.equal(revision, 2);
  assert.deepEqual(notes.vendors.map(({ providerId, strengths }) => [providerId, strengths]),
    [['openai', 'old vendor words'], ['fake', 'kept']]);
  const refresh = await database.readModelNotesRefresh();
  assert.equal(refresh?.state, 'applied');
  assert.equal(refresh?.detail, 'vendor openai: the brief did not list this subject; '
    + 'vendor fake: it repeats a subject this reply already gave');
});

test('a stopped refresh task fails the refresh without touching the notes, and a new refresh may start', async (t) => {
  const { database, service } = await refreshFixture(t);
  const { taskId } = await service.refreshModelNotes('workspace-1');
  await service.stopTask(taskId);

  const refresh = await database.readModelNotesRefresh();
  assert.equal(refresh?.state, 'failed');
  assert.match(refresh?.detail ?? '', /stopped/);
  assert.equal((await database.readModelNotes()).revision, 1);
  const next = await service.refreshModelNotes('workspace-1');
  assert.notEqual(next.taskId, taskId);
});

test('a paused refresh task keeps the refresh running, and it applies once the task resumes and completes', async (t) => {
  const { database, service } = await refreshFixture(t, { reply: section('## vendor fake', 'refreshed after a pause') });
  const { taskId } = await service.refreshModelNotes('workspace-1');
  await service.pauseTask(taskId);
  await service.runUntilIdle();
  assert.equal((await database.readModelNotesRefresh())?.state, 'running');

  await service.resumeTask(taskId);
  await service.runUntilIdle();
  assert.equal((await database.readModelNotesRefresh())?.state, 'applied');
  assert.match((await database.readModelNotes()).notes.vendors.at(-1)!.strengths ?? '', /^refreshed after a pause/);
});

test('a refresh whose notes changed meanwhile merges into the current notes, not the ones it started from', async (t) => {
  const { database, service } = await refreshFixture(t, { reply: section('## vendor fake', 'refreshed strengths') });
  await service.refreshModelNotes('workspace-1');
  const edited = { ...NOTES, plannerInstructions: 'Edited while the refresh ran.' };
  await database.saveModelNotes(edited, 1);
  await service.runUntilIdle();

  const { revision, notes } = await database.readModelNotes();
  assert.equal(revision, 3);
  assert.equal(notes.plannerInstructions, 'Edited while the refresh ran.');
  assert.match(notes.vendors.at(-1)!.strengths ?? '', /^refreshed strengths/);
});

test('starting a refresh tells the UI once, so the running refresh shows before anything else happens', async (t) => {
  const { service } = await refreshFixture(t);
  const emitted: string[] = [];
  service.subscribe(({ type }) => emitted.push(type));
  await service.refreshModelNotes('workspace-1');
  assert.equal(emitted.filter((type) => type === 'model_notes_changed').length, 1);
});

test('a refresh whose running row cannot be recorded stops the task it created, and a later refresh may start', async (t) => {
  const { database, service } = await refreshFixture(t);
  const begin = database.beginModelNotesRefresh;
  database.beginModelNotesRefresh = async () => { throw new Error('the running row was refused'); };
  await assert.rejects(() => service.refreshModelNotes('workspace-1'), /the running row was refused/);
  const [orphan] = await database.listTasks();
  assert.equal(orphan?.state, 'stopped', 'no refresh task is left running without its refresh row');
  assert.equal(await database.readModelNotesRefresh(), null);

  database.beginModelNotesRefresh = begin;
  const { taskId } = await service.refreshModelNotes('workspace-1');
  assert.equal((await database.readModelNotesRefresh())?.taskId, taskId);
});

test('a reply whose merge would break the notes (here, past the subject limit) fails the refresh and leaves the notes '
  + 'readable', async (t) => {
  // The limit's worth of vendor notes, none of a connected vendor; the reply adds vendor fake, one past the limit.
  const full = { ...NOTES, vendors: Array.from({ length: MODEL_NOTES_LIMITS.subjects }, (_, index) =>
    ({ providerId: `vendor-${index}`, strengths: 'old', ...seed() })) };
  const { database, service } = await refreshFixture(t, { notes: full, reply: section('## vendor fake', 'new') });
  await service.refreshModelNotes('workspace-1');
  await service.runUntilIdle();

  const refresh = await database.readModelNotesRefresh();
  assert.equal(refresh?.state, 'failed');
  assert.match(refresh?.detail ?? '', /^model notes\.vendors /);
  assert.deepEqual(await database.readModelNotes().then(({ revision, notes }) => ({ revision, notes })),
    { revision: 1, notes: full });
});

test('a CLI model whose pages list no effort ends its CLI line at the id, and reads with no efforts', () => {
  const brief = refreshInstruction({ ...NOTES, vendors: [], models: [] }, [
    { providerId: 'openai', nativeModeId: 'coding_agent', modelId: 'provider_default' },
  ], NOW)!;
  assert.match(brief, /where its pages list none, end the line at the id\./,
    'the brief says what the line is when no effort is listed');
  const reply = ['## vendor openai', section('', 'broad tools').trimStart(),
    '### model gpt-plain', 'CLI: gpt-plain', ''].join('\n');
  const [read] = refreshRepliesFromEvents([replyEvent(reply)], brief).replies;
  assert.deepEqual(read!.models.map(({ modelId, efforts }) => [modelId, efforts]), [['gpt-plain', undefined]],
    'no effort is written, so none is offered');
});
