// Official clients as the desktop offers and runs them for planning, end to end on this machine: a fake Claude Code and
// a fake Codex saved as the app saves a connected client, checked signed in to the subscription and allowed, under the
// desktop runtime with the production official-client runtime.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { CoordinatorDatabase } from '@native-ai/coordinator';
import { createDefaultPolicy, updatePolicyToggle, type UserPolicy } from '@native-ai/policy';
import { bindingIdOf, catalogTargetId, type ResolvedTarget } from '@native-ai/shared';

import {
  fakeRuns, installFakeClient, setFakeBehaviour, type FakeClientKind,
} from '../../../packages/endpoint/tests/official-client-fakes.js';
import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { createProductionCliRuntime } from '../main/providers/official-client.ts';
import { resolveExecutableIdentity } from '../main/security/executable-identity.ts';
import type { DesktopAppState } from '../renderer/controller.ts';
import { plannerIdentities, plannerTargets, refreshTargets } from '../renderer/policy-view-model.ts';
import type { ReadResults } from '../shared/contracts.ts';
import { testProviders } from './canonical-fixtures.ts';

const PROVIDERS = { claude: 'anthropic', codex: 'openai' } as const;
const ACCOUNT = 'person@example.com';

/**
 * A machine on which each fake client in `kinds` is saved as connected to `ACCOUNT`, its latest check signed in to its
 * subscription, in a workspace it takes part in, under a policy that allows each client's coding target at its
 * defaults (and with `planner`, that client's target chosen as the planner). The desktop runtime runs the production
 * official-client runtime over them.
 */
async function machine(t: TestContext, kinds: readonly FakeClientKind[], planner?: FakeClientKind) {
  const previousHome = process.env.HOME;
  // Claude Code's settings check before each turn reads the user's own settings, so the user is a scratch one.
  const home = await mkdtemp(join(tmpdir(), 'native-ai-cli-planner-home-'));
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-cli-planner-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-cli-planner-workspace-'));
  process.env.HOME = home;
  t.after(async () => {
    process.env.HOME = previousHome;
    await Promise.all([home, userDataDir, workspaceRoot].map((dir) => rm(dir, { recursive: true, force: true })));
  });
  const at = new Date().toISOString();
  const seeding = await CoordinatorDatabase.open({ userDataDir });
  const clients = new Map<FakeClientKind, { executable: string; target: ResolvedTarget }>();
  let policy: UserPolicy = createDefaultPolicy();
  for (const kind of kinds) {
    const executable = await installFakeClient(userDataDir, kind, { account: ACCOUNT });
    const identity = { method: 'official_client', providerId: PROVIDERS[kind], accountId: ACCOUNT } as const;
    const bindingId = bindingIdOf(identity);
    await seeding.saveAccountBinding({
      ...identity, bindingId, executable: await resolveExecutableIdentity(executable), createdAt: at,
    });
    await seeding.saveAccountObservation({
      bindingId, observedAt: at, state: 'signed_in', billing: 'subscription', models: {},
    });
    const { entry } = (await seeding.readTargets()).find(({ entry: candidate }) =>
      candidate.accountBindingId === bindingId && candidate.nativeModeId === 'coding_agent' &&
      candidate.modelId === 'provider_default')!;
    const target: ResolvedTarget = {
      targetId: catalogTargetId(entry.surfaceId, 'provider_default'), surfaceId: entry.surfaceId,
      key: { providerId: PROVIDERS[kind], accountBindingId: bindingId, nativeModeId: 'coding_agent',
        modelId: 'provider_default', effortId: 'provider_default' },
    };
    policy = updatePolicyToggle(policy, target.key, true);
    clients.set(kind, { executable, target });
  }
  if (planner) policy = { ...policy, router: { ...policy.router, planner: clients.get(planner)!.target.key } };
  await seeding.savePolicy(policy, 0, at);
  await seeding.putWorkspace({
    workspaceId: 'workspace', rootPath: workspaceRoot, additionalRootPaths: [], displayName: 'Clients',
    accountParticipation: [...clients.values()].map(({ target }) => ({ accountBindingId: target.key.accountBindingId,
      accountGroupId: target.key.providerId === 'openai' ? 'openai-codex-work' : 'anthropic' })),
  }, at);
  seeding.close();
  let database: CoordinatorDatabase | undefined;
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, {
    fakeProviderEnabled: false,
    providers: (opened) => {
      database = opened;
      const cli = createProductionCliRuntime(userDataDir, opened, { environment: {} });
      return testProviders({
        endpointResolver: cli.endpointResolver,
        accountObserver: { observe: (binding) => binding.method === 'official_client' ? cli.observe(binding)
          : Promise.reject(new Error('no browser account in this test')) },
      })();
    },
  });
  t.after(() => runtime.close());
  /** The renderer's state holding the connections and the workspace's saved membership. */
  const connections = async () => ({
    connections: await runtime.facade.read({ requestId: `request:connections:${Date.now()}`,
      read: 'connection_status', params: {} }) as ReadResults['connection_status'],
    workspaceParticipation: await runtime.facade.read({ requestId: `request:participation:${Date.now()}`,
      read: 'workspace_participation', params: { workspaceId: 'workspace' } }) as ReadResults['workspace_participation'],
  }) as unknown as DesktopAppState;
  return { runtime, database: () => database!, clients, policy, connections };
}

test('no official client is offered to refresh the model notes, though it is allowed and available', async (t) => {
  const { clients, policy, connections } = await machine(t, ['claude', 'codex']);
  const state = await connections();
  const coding = state.connections!.targets.filter(({ identity }) =>
    [...clients.values()].some(({ target }) => target.targetId === identity.targetId));
  assert.equal(coding.length, 2, 'both clients\' coding targets are listed');
  for (const target of coding) {
    assert.deepEqual([target.availability, target.policyStatus, target.searchesWeb],
      ['available', 'enabled', false], target.identity.targetId);
  }
  assert.deepEqual(refreshTargets(state, policy), [], 'the refresh stays on chats that search the web');
});

test('Claude Code\'s coding surface, once allowed, is offered in the planner picker, as is Codex\'s', async (t) => {
  const { clients, policy, connections } = await machine(t, ['claude', 'codex']);
  const state = await connections();
  const coding = [...clients.values()].map(({ target }) => target.targetId).sort();
  assert.deepEqual(plannerTargets(state, policy).map(({ identity }) => identity.targetId).sort(), coding,
    'Settings offers both');
  assert.deepEqual(plannerIdentities(state).map(({ targetId }) => targetId).sort(), coding,
    'the Plan dialog and New task offer both');
});

/** A planner's reply: one decision, as the brief asks for it. */
const ASK = JSON.stringify({ kind: 'ask', question: 'Which notes?' });
const FINISH = JSON.stringify({ kind: 'finish', answer: 'Nothing is left to tidy.' });

/** Runs the coordinator until `done` says so, as the app's loop runs it while a client works. */
async function settle(runtime: Awaited<ReturnType<typeof machine>>['runtime'], done: () => Promise<boolean>) {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline;) {
    await runtime.internal({ kind: 'run_until_idle' });
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail('the coordinator did not settle');
}

for (const kind of ['claude', 'codex'] as const) {
  test(`a task planned by ${kind === 'claude' ? 'Claude Code' : 'Codex'} sends the brief as a planner's turn, acts `
    + 'on the decision its reply holds, and resumes the planner\'s own session for the next planner turn', async (t) => {
    const { runtime, database, clients } = await machine(t, [kind], kind);
    const { executable, target } = clients.get(kind)!;
    await setFakeBehaviour(executable, { account: ACCOUNT, turn: { reply: ASK } });
    const { revision } = await runtime.facade.read({ requestId: 'request:bootstrap', read: 'bootstrap', params: {} });
    const { taskId } = await runtime.facade.command({ requestId: 'request:create', command: 'create_task',
      expectedRevision: revision, payload: { workspaceId: 'workspace', goal: 'Tidy the notes.', agentFolder: '.' } });
    const settled = (count: number) => async () =>
      (await database().listRoutingRuns(taskId)).filter(({ state }) => state !== 'running').length >= count;
    await settle(runtime, settled(1));
    const [first] = await database().listRoutingRuns(taskId);
    const firstTurn = await database().readRouterTurn(first!.routingRunId);
    assert.ok(firstTurn, `the planner was sent its brief: ${JSON.stringify(first!.payload)}`);
    assert.equal(firstTurn.reply, ASK, 'the reply the client printed reached the router');
    assert.equal(first!.state, 'completed');
    assert.deepEqual(first!.payload.decision, { kind: 'ask', question: 'Which notes?' },
      'and became its decision');

    const planner = (await database().readSession(firstTurn.sessionId))!;
    assert.equal(planner.purpose, 'router');
    // The mode its turns ran with, which its shown resume command names.
    assert.equal(planner.permissionMode, kind === 'claude' ? 'auto' : undefined);
    // A worker session of the same client on the same account, which no planner turn may continue.
    await database().putSession('workspace', {
      sessionId: 'worker-session', controlRevision: 1, purpose: 'worker', requested: target,
      nativeLocator: `${kind}-worker-session`, observedModel: null, observedEffort: null,
      evidence: 'control_observed', workspaceBindingIds: ['workspace'], state: 'ready', controllerInstanceId: null,
      updatedAt: new Date().toISOString(),
    });

    await setFakeBehaviour(executable, { account: ACCOUNT, turn: { reply: FINISH } });
    const task = await runtime.facade.read({ requestId: 'request:task', read: 'task', params: { taskId } });
    await runtime.facade.command({ requestId: 'request:answer', command: 'add_instruction',
      expectedRevision: task.revision, payload: { taskId, text: 'The notes in notes/.' } });
    await settle(runtime, async () => (await database().readTask(taskId))?.state === 'completed');
    const runs = await database().listRoutingRuns(taskId);
    const secondTurn = (await database().readRouterTurn(runs.at(-1)!.routingRunId))!;
    assert.equal(secondTurn.reply, FINISH);
    assert.deepEqual(runs.at(-1)!.payload.decision,
      { kind: 'finish', answer: 'Nothing is left to tidy.' });
    assert.equal(secondTurn.sessionId, planner.sessionId, 'the task\'s next planner turn went to its planner session');

    const turns = (await fakeRuns(executable)).filter((argv) => argv[0] === '-p' || argv[0] === 'exec');
    assert.equal(turns.length, 2, turns.map((argv) => argv.join(' ')).join('\n'));
    const [fresh, resumed] = turns as [string[], string[]];
    const session = planner.nativeLocator!;
    assert.equal(session, kind === 'claude' ? 'claude-session-1' : 'codex-thread-1');
    // Each turn is sent its brief as the prompt, the full one first, then what changed. The full brief asks the planner
    // to write nothing, whichever client it is.
    assert.match(fresh.at(-1)!, /^ROLE\nCoordinate the task: /);
    assert.ok(fresh.at(-1)!.includes('\nYour no-write limit is yours alone; '), fresh.at(-1));
    assert.match(resumed.at(-1)!, /^UPDATE since your last brief\./);
    if (kind === 'claude') {
      // An ordinary session in auto mode, as every turn runs, pre-approved no edit and denied the write tools.
      // Its reply is held to the decision's schema, whose steps go only to the menu's one option.
      const denied = ['--disallowedTools', 'Write,Edit,NotebookEdit,EnterWorktree'];
      const held = (argv: string[]) => ['--json-schema', argv.at(-3)!];
      assert.deepEqual(fresh.slice(0, -1), ['-p', '--permission-mode', 'auto', ...denied, '--output-format',
        'stream-json', '--verbose', ...held(fresh), '--']);
      assert.deepEqual(resumed.slice(0, -1), ['-p', '--resume', session, '--permission-mode', 'auto', ...denied,
        '--output-format', 'stream-json', '--verbose', ...held(resumed), '--']);
      assert.deepEqual(JSON.parse(fresh.at(-3)!).properties.steps.anyOf[0].items.properties.to.enum,
        ['anthropic/coding_agent']);
    } else {
      assert.equal(fresh[fresh.indexOf('-s') + 1], 'read-only', fresh.join(' '));
      assert.deepEqual(resumed.slice(0, 3), ['exec', 'resume', session]);
      assert.ok(resumed.includes('sandbox_mode=read-only'), resumed.join(' '));
      for (const argv of turns) assert.ok(argv.includes('--output-schema'), argv.join(' '));
    }
    assert.ok(!resumed.includes(`${kind}-worker-session`), 'never a worker\'s session');
  });
}
