import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { GOAL_STATES, parse } from '@native-ai/shared';

import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { DesktopRefused, DesktopUnreachable } from '../renderer/remote/http-transport.ts';
import { focusTrapDestination } from '../renderer/focus-trap.ts';
import {
  COMMAND_RESULTS, READ_RESULTS, REMOTE_COMMANDS, type ReadName, type ReadParams, type ReadResults,
} from '../shared/contracts.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');

interface ScreenshotManifest {
  review: { status: string };
  screenshots: Array<{ state: string; theme: string; width: number; height: number; file: string; sha256: string }>;
}

test('visual fixtures are development-only and cover every required product state', async () => {
  const app = await readFile(join(ROOT, 'native-ai/apps/desktop/renderer/app.tsx'), 'utf8');
  const fixture = await readFile(
    join(ROOT, 'native-ai/apps/desktop/renderer/development/visual-fixture.ts'),
    'utf8',
  );
  assert.match(app, /import\.meta\.env\.DEV[\s\S]+\.has\('fixture'\)[\s\S]+development\/visual-fixture/);
  assert.match(app, /await import\('\.\/development\/visual-fixture\.ts'\)/);
  for (const state of [
    'onboarding', 'new-task', 'parallel', 'build-review', 'allowance',
    'approval', 'settings', 'models', 'empty', 'loading', 'recovery', 'error', 'team',
  ]) {
    assert.ok(fixture.includes(`'${state}'`), `missing visual fixture: ${state}`);
  }
  const empty = createVisualFixture('?fixture=empty');
  const newTask = createVisualFixture('?fixture=new-task');
  const recovery = createVisualFixture('?fixture=recovery');
  const emptyBootstrap = await empty.api.read({ requestId: 'empty', read: 'bootstrap', params: {} });
  const newTaskBootstrap = await newTask.api.read({ requestId: 'new-task', read: 'bootstrap', params: {} });
  const recoveryTask = await recovery.api.read({
    requestId: 'recovery', read: 'task', params: { taskId: 'task:launch' },
  });
  assert.equal(emptyBootstrap.workspaces.length, 0);
  assert.equal(newTaskBootstrap.workspaces.length, 1);
  assert.equal(newTaskBootstrap.tasks.length, 0);
  assert.equal(recoveryTask.status, 'paused');
  assert.ok(recoveryTask.planning.frontier?.actions.some(({ lifecycle }) => lifecycle.delivery === 'unknown'));
  // The team fixture is a cross-vendor team: seats on three providers.
  const team = await createVisualFixture('?fixture=team').api.read({
    requestId: 'team', read: 'task', params: { taskId: 'task:launch' },
  });
  assert.ok(new Set(team.team.members.map(({ identity }) => identity.providerId)).size >= 3);
  assert.ok(team.team.handoffs.some(({ state }) => state === 'stale'));
});

/** Every state a fixture draws, beside the reads each answers; loading and error leave a read unanswered on purpose. */
const FIXTURES = [
  'onboarding', 'new-task', 'parallel', 'build-review', 'allowance', 'approval', 'settings', 'models',
  'empty', 'recovery', 'team', 'running', 'many-seats', 'outcome-unknown', 'failed', 'dispatch', 'stopping', 'stopped',
  'discussion', 'planner-question', 'finished', 'task-failed', 'long-timeline', 'accounts', 'accounts-no-workspace',
  'get-started', 'get-started-accounts', 'get-started-none',
];
const READS = [
  'bootstrap', 'files', 'activity', 'usage', 'subscription_resources', 'policy', 'model_notes', 'provider_setup',
  'connection_status', 'workspace_participation', 'workspace_authority', 'approvals', 'jobs', 'quit_impact',
  'update_status', 'keep_awake', 'chrome', 'remote_control', 'export_preview',
] as const;

async function fixtureRead<K extends ReadName>(
  fixture: string, read: K, params: ReadParams[K],
): Promise<ReadResults[K]> {
  const { api } = createVisualFixture(`?fixture=${fixture}`);
  const value = await api.read({ requestId: fixture, read, params } as never);
  return parse(READ_RESULTS[read], value, `${fixture} ${read}`) as ReadResults[K];
}

test('every fixture answers its reads in exactly the shapes the coordinator replies with', async () => {
  for (const fixture of FIXTURES) {
    const bootstrap = await fixtureRead(fixture, 'bootstrap', {});
    const workspaceId = bootstrap.workspaceId ?? 'workspace:studio';
    for (const read of READS) {
      const params = read === 'activity' || read === 'usage' ? { taskId: 'task:launch' }
        : ['files', 'subscription_resources', 'workspace_participation', 'workspace_authority', 'jobs',
          'export_preview'].includes(read) ? { workspaceId } : {};
      await fixtureRead(fixture, read, params as never);
    }
    if (bootstrap.activeTaskId) {
      const task = await fixtureRead(fixture, 'task', { taskId: bootstrap.activeTaskId });
      assert.equal(task.taskId, bootstrap.activeTaskId, `${fixture} shows the task it opens`);
    }
  }
});

// A paired phone can drive a fixture through these commands, so each answer must be one the main process accepts.
test('every fixture answers each command a paired phone sends in exactly the shape the coordinator replies with',
  async () => {
    for (const fixture of FIXTURES) {
      const { api } = createVisualFixture(`?fixture=${fixture}`);
      for (const command of REMOTE_COMMANDS) {
        const value = await api.command({ requestId: fixture, command, expectedRevision: 1, payload: {} } as never);
        parse(COMMAND_RESULTS[command], value, `${fixture} ${command}`);
      }
    }
  });

test('the fixtures draw every state the screens show, each with the data that makes it that state', async () => {
  const task = (fixture: string, taskId = 'task:launch') => fixtureRead(fixture, 'task', { taskId });
  const bootstrap = (fixture: string) => fixtureRead(fixture, 'bootstrap', {});
  const activities = async (fixture: string) => (await task(fixture, (await bootstrap(fixture)).activeTaskId))
    .team.members.map(({ identity, activity }) => `${identity.displayName}:${activity}`);

  // The task list holds tasks that need the owner, running ones, and finished and stopped ones: every task state.
  const rail = (await bootstrap('running')).tasks;
  assert.deepEqual(new Set(rail.map(({ status }) => status)), new Set(GOAL_STATES));
  assert.deepEqual(new Set(rail.flatMap(({ attention }) => attention.map(({ kind }) => kind))),
    new Set(['approval', 'question']));

  const many = (await task('many-seats', (await bootstrap('many-seats')).activeTaskId!)).team.members;
  assert.ok(many.filter(({ role }) => role === 'worker').length > 4, 'more seats than fit one row');
  assert.ok(many.some(({ activity, current }) => activity === 'done' && current?.state === 'completed'));
  assert.ok(many.some(({ activity, current }) => activity === 'idle' && current === undefined));
  assert.ok(many.some(({ activity }) => activity === 'closed'));

  assert.deepEqual((await activities('stopping')).filter((seat) => seat.endsWith(':stopping')).length, 2);
  assert.ok((await activities('stopping')).some((seat) => seat.endsWith(':stopped')));
  assert.ok((await activities('stopped')).every((seat) => seat.endsWith(':stopped')),
    'a cancellation requested, then acknowledged');

  const failed = await task('failed', (await bootstrap('failed')).activeTaskId!);
  assert.ok(failed.team.members.some(({ activity, current }) => activity === 'failed' && current?.state === 'failed'));
  const dispatch = await fixtureRead('dispatch', 'approvals', {});
  assert.ok(dispatch.items.some(({ decision, target }) => decision === 'pending' &&
    target?.displayName === 'Codex'));

  const question = await task('planner-question', (await bootstrap('planner-question')).activeTaskId!);
  assert.ok(question.conversation.some(({ kind }) => kind === 'question'), 'a coordinator question');
  assert.ok(question.conversation.some(({ kind }) => kind === 'side_question'), 'a session question');
  assert.equal(question.planning.latestDecision?.kind, 'ask');

  const finished = await task('finished', (await bootstrap('finished')).activeTaskId!);
  assert.equal(finished.status, 'completed');
  const relevance = finished.conversation.flatMap((item) => item.kind === 'native_outcome' ? [item.relevance] : []);
  assert.ok(relevance.includes('late') && relevance.includes('superseded'), 'a late and a superseded answer');
  assert.ok(finished.conversation.every((item) =>
    (item.kind !== 'native_outcome' && item.kind !== 'direct_answer') || item.producer),
  'every answer names its maker');
  assert.equal((await task('task-failed', (await bootstrap('task-failed')).activeTaskId!)).status, 'stopped');

  const long = await task('long-timeline');
  assert.equal(long.team.timelineTruncated, true);
  assert.ok(long.team.timeline.length >= 100);

  const unknown = await task('outcome-unknown');
  assert.ok(unknown.team.members.some(({ activity }) => activity === 'uncertain'));

  // Accounts: a signed-out account and a disabled mode.
  const accounts = await fixtureRead('accounts', 'connection_status', {});
  assert.ok(accounts.connections.some(({ status, checkedAt }) => status === 'not_connected' && checkedAt));
  assert.ok(accounts.targets.some(({ policyStatus }) => policyStatus === 'disabled'));
  const accountsRail = await bootstrap('accounts');
  assert.deepEqual([accountsRail.activeTaskId, accountsRail.tasks.length], [undefined, rail.length],
    'Accounts keeps the task list beside it and opens no task');
  const elsewhere = await bootstrap('accounts-no-workspace');
  assert.equal(elsewhere.workspaceId, undefined);
  assert.ok((await fixtureRead('accounts-no-workspace', 'connection_status', {})).connections.length > 0);
  for (const fixture of ['get-started', 'get-started-none']) {
    assert.deepEqual((await fixtureRead(fixture, 'connection_status', {})).connections, [], `${fixture}: no account`);
  }
  assert.equal((await bootstrap('get-started')).workspaceId, undefined);
  assert.ok((await bootstrap('get-started-none')).workspaceId);
  const found = await fixtureRead('get-started-accounts', 'connection_status', {});
  assert.deepEqual(found.connections.map(({ status }) => status), ['connected']);

  // The phone page and the export dialog render from the stock fixture.
  assert.equal((await fixtureRead('running', 'remote_control', {})).state, 'running');
  assert.ok((await fixtureRead('running', 'export_preview', { workspaceId: 'workspace:studio' })).entries.length > 0);
  const approvals = (await fixtureRead('running', 'approvals', {})).items;
  assert.ok(approvals.filter(({ decision }) => decision === 'pending').every(({ target }) => target),
    'each pending approval names where it would send the step');
});

test('no fixture shows a session observing the native-default sentinel, which only a request can name', async () => {
  for (const fixture of FIXTURES) {
    const bootstrap = await fixtureRead(fixture, 'bootstrap', {});
    const identities = bootstrap.sessions.map(({ identity }) => identity);
    if (bootstrap.activeTaskId) {
      const task = await fixtureRead(fixture, 'task', { taskId: bootstrap.activeTaskId });
      identities.push(...task.team.members.map(({ identity }) => identity),
        ...task.sessions.map(({ identity }) => identity));
    }
    for (const { targetId, observedModel, observedEffort } of identities) {
      assert.ok(observedModel !== 'provider_default' && observedEffort !== 'provider_default',
        `${fixture}: ${targetId} observed ${observedModel} · ${observedEffort}`);
    }
  }
});

test('what detecting accounts finds while getting started is named by the fixture\'s setup methods', async () => {
  for (const fixture of ['get-started-accounts', 'get-started-none']) {
    const { api } = createVisualFixture(`?fixture=${fixture}`);
    const { methods } = await fixtureRead(fixture, 'provider_setup', {});
    const { results } = await api.command({
      requestId: fixture, command: 'connect_detected_accounts', expectedRevision: 1, payload: {},
    } as never) as { results: Array<{ providerId?: string; method: string }> };
    assert.ok(results.length > 0, `${fixture}: detection finds something to say`);
    for (const { providerId, method } of results.filter((result) => result.providerId !== undefined)) {
      assert.ok(methods.some((offered) => offered.providerId === providerId && offered.method === method),
        `${fixture}: ${providerId} ${method} has a setup method to name it`);
    }
  }
});

test('a fixture draws the phone that cannot reach its desktop: every read fails as the network does', async () => {
  const { api } = createVisualFixture('?fixture=unreachable');
  for (const read of ['bootstrap', 'approvals'] as const) {
    await assert.rejects(api.read({ requestId: read, read, params: {} } as never),
      (error: unknown) => error instanceof DesktopUnreachable);
  }
});

test('a fixture draws the phone its desktop refuses at this address: every read is refused as a 403 is', async () => {
  const { api } = createVisualFixture('?fixture=refused');
  for (const read of ['bootstrap', 'approvals'] as const) {
    await assert.rejects(api.read({ requestId: read, read, params: {} } as never),
      (error: unknown) => error instanceof DesktopRefused);
  }
});

/** Every desktop state the reviewed screenshots show, each at the widest and the minimum window in opposite themes. */
const REVIEWED_DESKTOP = [
  'get-started', 'get-started-accounts', 'get-started-none', 'new-task', 'parallel', 'build-review',
  'allowance', 'approval', 'settings', 'accounts', 'accounts-no-workspace', 'loading', 'recovery', 'error',
  'running', 'seat-panel', 'replay', 'many-seats', 'outcome-unknown', 'failed', 'dispatch', 'stopping', 'stopped',
  'discussion', 'planner-question', 'finished', 'task-failed', 'long-timeline',
];
/** The phone's task list, task and approvals in both themes, out of reach, pairing, and the measured iPhone. */
const REVIEWED_PHONE = ['remote-tasks', 'remote-task', 'remote-approvals', 'remote-unreachable', 'remote-pairing',
  'remote-iphone'];
const IPHONE_VIEWPORTS = ['393x695', '393x793', '852x393', '852x283'];

test('reviewed screenshot matrix is content-addressed at every supported viewport', async () => {
  const directory = join(ROOT, 'artifacts/ui-review');
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) as ScreenshotManifest;
  assert.equal(manifest.review.status, 'reviewed');
  const size = ({ width, height }: { width: number; height: number }) => `${width}x${height}`;
  const shots = (state: string) => manifest.screenshots.filter((shot) => shot.state === state)
    .map((shot) => `${shot.theme}:${size(shot)}`).sort();
  assert.deepEqual(new Set(manifest.screenshots.map(({ state }) => state)),
    new Set([...REVIEWED_DESKTOP, ...REVIEWED_PHONE]));
  assert.deepEqual(new Set(manifest.screenshots.map(size)),
    new Set(['1440x900', '1200x800', '1024x700', '390x844', ...IPHONE_VIEWPORTS]));
  for (const viewport of new Set(manifest.screenshots.map(size))) {
    assert.deepEqual(new Set(manifest.screenshots.filter((shot) => size(shot) === viewport).map(({ theme }) => theme)),
      new Set(['light', 'dark']), `${viewport} must cover both themes`);
  }
  for (const state of REVIEWED_DESKTOP) {
    const at = shots(state).filter((shot) => !shot.endsWith('1200x800'));
    assert.ok(at.length === 2 && at.some((shot) => shot.endsWith(':1440x900'))
      && at.some((shot) => shot.endsWith(':1024x700')) && at[0]!.split(':')[0] !== at[1]!.split(':')[0],
    `${state} is reviewed at 1440x900 and 1024x700 in opposite themes: ${at.join(', ')}`);
  }
  assert.deepEqual(manifest.screenshots.filter((shot) => size(shot) === '1200x800')
    .map((shot) => `${shot.state}:${shot.theme}`).sort(),
  ['new-task:dark', 'new-task:light', 'settings:dark', 'settings:light']);
  for (const state of ['remote-tasks', 'remote-task', 'remote-approvals']) {
    assert.deepEqual(shots(state), ['dark:390x844', 'light:390x844'], `${state} in both themes on the phone`);
  }
  assert.deepEqual(shots('remote-iphone'), ['dark', 'light'].flatMap((theme) =>
    IPHONE_VIEWPORTS.map((viewport) => `${theme}:${viewport}`)).sort(), 'the iPhone at each measured viewport');
  assert.ok(manifest.screenshots.every(({ state, width }) => state.startsWith('remote-') === (width < 1000)),
    'the phone viewports are the remote surface only');
  assert.equal(new Set(manifest.screenshots.map(({ state, theme, width, height }) =>
    `${state}:${theme}:${width}x${height}`)).size, manifest.screenshots.length);
  assert.equal(new Set(manifest.screenshots.map(({ sha256 }) => sha256)).size, manifest.screenshots.length);
  for (const screenshot of manifest.screenshots) {
    const bytes = await readFile(join(directory, screenshot.file));
    assert.equal(bytes.subarray(1, 4).toString('ascii'), 'PNG');
    assert.equal(bytes.readUInt32BE(16), screenshot.width);
    assert.equal(bytes.readUInt32BE(20), screenshot.height);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), screenshot.sha256);
  }
});

test('planner UI exposes semantic state, keyboard navigation, drawer, SVG icons, and deterministic themes', async () => {
  const [shell, taskView, panel, timeline, setup, controls, icons, app, base, components, tokens, layout] =
    await Promise.all([
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/app-shell.tsx'), 'utf8').then(async (shell) =>
      shell + await readFile(join(ROOT, 'native-ai/apps/desktop/renderer/rail.tsx'), 'utf8')),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/views/task/task-view.tsx'), 'utf8'),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/components/panel.tsx'), 'utf8'),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/components/thread.tsx'), 'utf8'),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/views/accounts/accounts-view.tsx'), 'utf8'),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/components/segmented.tsx'), 'utf8'),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/icons.tsx'), 'utf8'),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/app.tsx'), 'utf8'),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/styles/base.css'), 'utf8'),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/styles/components.css'), 'utf8'),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/styles/tokens.css'), 'utf8'),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/styles/layout.css'), 'utf8'),
  ]);
  assert.match(shell, /<main aria-label=/);
  assert.match(shell, /<nav aria-label=/);
  assert.match(panel, /\(min-width: 1368px\)/, 'a panel docks only where 720 px of canvas remain');
  assert.match(taskView, /useDocked\(\)/);
  assert.match(controls, /role="radiogroup"/);
  assert.match(controls, /aria-checked=/);
  assert.match(controls, /tabIndex=/);
  assert.match(controls, /ArrowRight/);
  // Below that the panel opens as a drawer: a labelled modal dialog.
  assert.match(panel, /aria-labelledby=\{labelId\} aria-modal="true"/);
  assert.match(timeline, /RELEVANCE_WORDS\[/, 'an answer says when it is late or answers an earlier instruction');
  assert.match(setup, /Not supported yet/);
  const visual = createVisualFixture('?fixture=build-review');
  const task = await visual.api.read({ requestId: 'visual-task', read: 'task', params: { taskId: 'task:launch' } });
  assert.equal(task.planning.frontier?.actions[0]?.inputArtifacts?.[0]?.revisionHash, 'sha256:51af…9c2e');
  const setupState = await visual.api.read({ requestId: 'visual-setup', read: 'provider_setup', params: {} });
  assert.equal(setupState.candidates?.[0]?.displayName, 'Gemini Spark');
  assert.match(icons, /<svg/);
  assert.match(icons, /aria-hidden="true"/);
  assert.doesNotMatch(shell, /↻/);
  assert.match(app, /dataset\.theme = theme/);
  assert.match(app, /dataset\.visualFixture/);
  assert.match(base, /prefers-reduced-motion:\s*reduce/);
  assert.match(tokens, /:root\[data-theme='dark'\]/);
  // A finished state's colour is a per-theme token (--done), not a duplicated dark-mode selector override, so the
  // theme flip lives once in tokens.css, where --done carries its light and dark value (see tokens.test.ts).
  assert.match(components, /\.status\.tone-done[\s\S]*?color:\s*var\(--done\)/);
  assert.match(tokens, /--done: light-dark\(/);
  assert.match(layout, /@media \(max-width:\s*1199px\), \(max-height:\s*759px\)/);
  const primitives = await readFile(join(ROOT, 'native-ai/apps/desktop/renderer/styles/primitives.css'), 'utf8');
  assert.match(primitives, /\.panel-layer[^{]*\{[^}]*position:\s*fixed/);
  assert.match(primitives, /\.modal-scrim/);
});

test('team stage is a labelled, keyboard-reachable surface whose motion stops for fixtures and reduced motion', async () => {
  const [stage, foot, seat, css, styles, components] = await Promise.all([
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/views/task/team-stage.tsx'), 'utf8'),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/views/task/stage-foot.tsx'), 'utf8'),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/components/seat-card.tsx'), 'utf8'),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/styles/stage.css'), 'utf8'),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/styles.css'), 'utf8'),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/styles/components.css'), 'utf8'),
  ]);
  assert.match(stage, /aria-label="Team"/);
  assert.match(foot, /<Segmented label="Team view mode"/, 'Live and Replay are one radio group, its choice checked');
  assert.match(foot, /aria-live="polite"/);
  assert.match(foot, /aria-label="Replay position"/);
  assert.match(seat, /aria-expanded=/);
  assert.match(styles, /styles\/stage\.css/);
  assert.doesNotMatch(styles, /styles\/team\.css/, 'one stylesheet for the stage');
  assert.match(css, /:root\[data-visual-fixture\][^{]*\.stage-line/);
  assert.match(css, /prefers-reduced-motion:\s*reduce[\s\S]+\.stage-line \{ animation: none !important; \}/);
  assert.match(components, /prefers-reduced-motion:\s*reduce[\s\S]+\.status::before \{ animation: none !important; \}/,
    'a moving state\'s dot stops for reduced motion');
  // One row of cards, capped and centred, so lines never cross a card; when the cards do not fit the stage takes
  // rows instead of scrolling sideways.
  assert.match(css, /\.stage-seats \{[^}]*grid-template-columns:\s*repeat\(var\(--cards\), minmax\(0, 360px\)\)/);
  assert.doesNotMatch(css, /overflow-x:\s*auto/);
  assert.doesNotMatch(css, /marker|arrow/, 'no arrowheads and no ports');
});

test('conversation surfaces use real selectors with full reduced-motion coverage', async () => {
  const [timeline, components, thread, base] = await Promise.all([
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/components/thread.tsx'), 'utf8'),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/styles/components.css'), 'utf8'),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/styles/thread.css'), 'utf8'),
    readFile(join(ROOT, 'native-ai/apps/desktop/renderer/styles/base.css'), 'utf8'),
  ]);
  // Each speaker is a real class the thread emits and the stylesheet styles, never a selector that matches nothing,
  // such as `:has(.status)`.
  assert.doesNotMatch(components, /:has\(\.status\)/);
  for (const speaker of ['msg-you', 'msg-team', 'msg-question', 'msg-system']) {
    assert.match(timeline, new RegExp(`className=[{"'\`][^>]*${speaker}`), `the thread emits ${speaker}`);
    assert.match(thread, new RegExp(`\\.${speaker}\\b[^{]*\\{`), `and the stylesheet styles ${speaker}`);
  }
  // The calm timeline does not surface opaque internal identifiers (assignment/attempt/session); it reads an
  // instruction's sessions only to name the products that hold it.
  assert.doesNotMatch(timeline, /\b(item|message)\.(assignmentId|attemptId|sessionId)\b/);
  // Reduced-motion: the infinite loading shimmer is disabled for users who request reduced motion, not only
  // under the visual test fixture (components.css :root[data-visual-fixture]).
  assert.match(base, /prefers-reduced-motion[\s\S]+animation-duration/);
});

test('focus trap cycles only at the modal boundaries', () => {
  assert.equal(focusTrapDestination(0, 4, true), 3);
  assert.equal(focusTrapDestination(3, 4, false), 0);
  assert.equal(focusTrapDestination(1, 4, true), undefined);
  assert.equal(focusTrapDestination(2, 4, false), undefined);
  assert.equal(focusTrapDestination(0, 0, false), undefined);
});
