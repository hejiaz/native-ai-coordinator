import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { NativeAdapter } from '@native-ai/endpoint';
import type { ResolvedTarget } from '@native-ai/shared';
import { CoordinatorService, DurableNativeRouter, type CoordinatorRouter } from '../src/index.ts';
import { RouterAdapter, setup } from './native-router-support.ts';
import {
  TARGET, askUserDecision, FakeEndpoint, finishDecision, ManualClock, policy, sendDecision, SequentialIds, targets,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

/** What the extension keeps of one session's tab. */
interface Tab {
  open: boolean;
  /** How often its page loaded: as the session's first operation opened it, and again after each discard. */
  loads: number;
  held: boolean;
  discarded: boolean;
  /** How often the app let its hold go, and how often it closed it with its session. */
  holdReleases: number;
  closes: number;
}

/** Operations that open a session's tab, or find it again. */
const OPENING = new Set(['create', 'attach', 'reopen', 'identify']);
/** Operations of a turn. */
const TURN = new Set(['submit', 'observe', 'collect', 'cancel']);

/**
 * The browser's session tabs as the extension keeps them: a session's first operation opens its tab, every operation of
 * the session holds it, and only the app lets the hold go, or closes the tab with its session. The extension's idle
 * check discards every loaded tab nothing holds, and the next operation on a discarded tab loads its page again.
 */
class SessionTabs {
  readonly tabs = new Map<string, Tab>();
  /** While set, the app's releases reach no tab, as while the extension is unreachable. */
  unreachable = false;
  /** Releases the extension refused while unreachable. */
  refused = 0;

  tab(sessionId: string): Tab {
    const tab = this.tabs.get(sessionId);
    assert.ok(tab, `session ${sessionId} has a tab`);
    return tab;
  }

  /** The extension's idle check, run once nothing has driven any tab for longer than its limit. */
  idle(): void {
    for (const tab of this.tabs.values()) if (tab.open && !tab.held) tab.discarded = true;
  }

  private drive(sessionId: string): void {
    let tab = this.tabs.get(sessionId);
    if (!tab) {
      tab = { open: false, loads: 0, held: false, discarded: false, holdReleases: 0, closes: 0 };
      this.tabs.set(sessionId, tab);
    }
    if (!tab.open || tab.discarded) tab.loads += 1;
    Object.assign(tab, { open: true, discarded: false, held: true });
  }

  private reach(sessionId: string | undefined): Tab {
    if (this.unreachable) {
      this.refused += 1;
      throw new Error('native bridge is unreachable');
    }
    return this.tab(sessionId!);
  }

  /** `endpoint` as one session's adapter: each of its operations reaches that session's tab first. */
  private adapter(sessionId: string, endpoint: NativeAdapter): NativeAdapter {
    return new Proxy(endpoint, {
      get: (target, property) => {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== 'function') return value;
        const operation = String(property);
        if (!OPENING.has(operation) && !TURN.has(operation)) return value.bind(target);
        return (...args: unknown[]) => {
          this.drive(sessionId);
          return value.apply(target, args);
        };
      },
    });
  }

  /** The endpoint resolver of a browser bridge serving `endpoint`'s pages from these tabs. */
  resolver(endpoint: NativeAdapter) {
    const letGo = async (_target: ResolvedTarget, context: { sessionId?: string }) => {
      const tab = this.reach(context.sessionId);
      tab.held = false;
      tab.holdReleases += 1;
    };
    return {
      resolve: async (_target: ResolvedTarget, context: { sessionId?: string }) =>
        context.sessionId === undefined ? endpoint : this.adapter(context.sessionId, endpoint),
      releaseSession: async (_target: ResolvedTarget, context: { sessionId?: string }) => {
        const tab = this.reach(context.sessionId);
        Object.assign(tab, { open: false, held: false, discarded: false });
        tab.closes += 1;
      },
      releaseHold: letGo,
    };
  }
}

/** A coordinator whose one worker target is served from `tabs`, planned by `router`, on a clock the test moves. */
async function coordinator(t: TestContext, router: CoordinatorRouter) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-tab-hold-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.uniqueCreateLocators = true;
  const tabs = new SessionTabs();
  const clock = new ManualClock();
  const service = new CoordinatorService({
    database, endpointResolver: tabs.resolver(endpoint), router, clock, ids: new SequentialIds(),
    instanceId: 'controller',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  /** Drains the queue, moving the clock to each wake, for at most `forMs`. */
  const drainFor = async (forMs: number) => {
    const until = Date.parse(clock.now()) + forMs;
    for (let drained = await service.runUntilIdle(); drained.nextWakeAt && Date.parse(drained.nextWakeAt) <= until;
      drained = await service.runUntilIdle()) clock.advanceTo(drained.nextWakeAt);
  };
  const createTask = (goal: string) => service.createTask({ agentFolder: '.', workspaceId: 'workspace-1', goal });
  return { database, endpoint, service, tabs, clock, drainFor, createTask };
}

/** The worker sessions of `taskId`, in the order its turns first ran in them. */
async function workerSessions(database: Awaited<ReturnType<typeof coordinator>>['database'], taskId: string) {
  return [...new Set((await database.listAttempts(taskId)).map(({ sessionId }) => sessionId))];
}

test('a worker\'s continue after an idle gap finds its tab still loaded, and the tab is let go once, as its task ends',
  async (t) => {
    let first: string | undefined;
    let endpoint: FakeEndpoint | undefined;
    // The planner drafts in one chat, has a second worker check something that runs for a while, then continues the
    // first chat once the check is back.
    const router: CoordinatorRouter = { decide: async (input) => {
      if (input.outcomeContext.length === 0) {
        return sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'draft', artifactIds: [],
        }, input);
      }
      if (input.outcomeContext.length === 1) {
        first = input.activeSessions[0]!.sessionId;
        endpoint!.submitAsRunning = true;
        endpoint!.observeAsRunning = true;
        return sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'check', artifactIds: [],
        }, input);
      }
      if (input.outcomeContext.length === 2) {
        return sendDecision({ kind: 'continue_session', sessionId: first!, instruction: 'finish the draft', artifactIds: [] },
          input);
      }
      return finishDecision();
    } };
    const harness = await coordinator(t, router);
    const { database, tabs, clock, drainFor, createTask } = harness;
    endpoint = harness.endpoint;
    const task = await createTask('Draft, check, and finish');
    await drainFor(60_000);
    const [drafting, checking] = await workerSessions(database, task.taskId);
    assert.equal(drafting, first);
    assert.ok(checking, 'the check runs in a chat of its own');
    assert.equal((await database.readTask(task.taskId))?.state, 'active');

    // The check outlasts the extension's idle limit: nothing drives the drafting chat meanwhile.
    clock.advanceTo(new Date(Date.parse(clock.now()) + 10 * 60_000).toISOString());
    tabs.idle();
    endpoint.submitAsRunning = false;
    endpoint.observeAsRunning = false;
    await drainFor(10 * 60_000);

    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    assert.equal((await database.listAttempts(task.taskId)).filter(({ sessionId }) => sessionId === drafting).length, 2,
      'the drafting chat took the continue');
    assert.equal(tabs.tab(drafting!).loads, 1, 'the continue found the drafting chat\'s page still loaded');
    assert.deepEqual([drafting!, checking!].map((sessionId) => tabs.tab(sessionId).holdReleases), [1, 1],
      'each chat\'s tab is let go once, as the task ends');
    await drainFor(10 * 60_000);
    assert.deepEqual([drafting!, checking!].map((sessionId) => tabs.tab(sessionId).holdReleases), [1, 1],
      'and never again');
  });

test('a resumed task\'s planner finds its chat\'s tab still loaded, and the tab is let go once, as the task ends',
  async (t) => {
    const { database } = await setup(t, false);
    const adapter = new RouterAdapter();
    // Each create makes a conversation of its own, so the worker's chat is not the planner's.
    adapter.create = async () => {
      adapter.createCalls++;
      adapter.identityLocator = `thread:${adapter.createCalls}`;
      return { locator: adapter.identityLocator };
    };
    // The planner sends one step, asks the owner about its answer, and finishes once the owner resumes the task.
    const replies = [
      { kind: 'send', steps: [{ to: 'fake/work/model', instruction: 'Answer directly.' }] },
      { kind: 'ask', question: 'Is this the answer you wanted?' },
      { kind: 'finish' },
    ];
    adapter.collect = async (locator?: string) => locator === 'thread:1'
      ? { provenance: 'native_write' as const, reply: JSON.stringify(replies.shift()) }
      : { provenance: 'native_write' as const, reply: 'The answer.' };
    const tabs = new SessionTabs();
    const router = new DurableNativeRouter({ database, instanceId: 'native-router' });
    const service = new CoordinatorService({
      database, endpointResolver: tabs.resolver(adapter), router, instanceId: 'coordinator',
    });
    await service.start();
    const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
    await service.runUntilIdle();
    assert.equal((await database.readTask(task.taskId))?.state, 'paused', 'the planner asked the owner');
    const sessions = await database.listSessions('workspace');
    const planner = sessions.find(({ purpose }) => purpose === 'router')!.sessionId;
    const worker = sessions.find(({ purpose }) => purpose === 'worker')!.sessionId;
    assert.deepEqual([planner, worker].map((sessionId) => tabs.tab(sessionId).holdReleases), [0, 0],
      'a paused task keeps its chats\' tabs held');

    // The owner answers long after the extension's idle limit.
    tabs.idle();
    await service.resumeTask(task.taskId);
    await service.runUntilIdle();

    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    assert.equal(replies.length, 0, 'the planner was asked again after the resume');
    assert.equal(tabs.tab(planner).loads, 1, 'the resumed planner found its chat\'s page still loaded');
    assert.deepEqual([planner, worker].map((sessionId) => tabs.tab(sessionId).holdReleases), [1, 1],
      'each chat\'s tab is let go once, as the task ends');
  });

test('a stopped task\'s tab is let go once, and its session\'s close closes it once', async (t) => {
  const router: CoordinatorRouter = { decide: async (input) => input.outcomeContext.length === 0
    ? sendDecision({ kind: 'create_assignment', targetId: TARGET.targetId, objective: 'draft', artifactIds: [] }, input)
    : askUserDecision('Shall I go on?') };
  const { database, service, tabs, drainFor, createTask } = await coordinator(t, router);
  const task = await createTask('Draft and ask');
  await drainFor(60_000);
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  const [session] = await workerSessions(database, task.taskId);
  assert.equal(tabs.tab(session!).holdReleases, 0, 'the paused task\'s chat is held');

  await service.stopTask(task.taskId);
  await drainFor(10 * 60_000);
  assert.equal(tabs.tab(session!).holdReleases, 1, 'the stop lets the chat\'s tab go once');
  assert.equal(tabs.tab(session!).closes, 0, 'the chat stays open');

  await service.closeSession(session!, (await database.readSession(session!))!.updatedAt);
  await drainFor(10 * 60_000);
  assert.deepEqual([tabs.tab(session!).holdReleases, tabs.tab(session!).closes], [1, 1],
    'the close closes the tab once');
});

test('a closed session\'s release the extension refuses is tried again by the one wait rule, and reaches its tab once',
  async (t) => {
    const router: CoordinatorRouter = { decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'draft', artifactIds: [],
      }, input)
      : finishDecision() };
    const { database, service, tabs, drainFor, createTask } = await coordinator(t, router);
    const task = await createTask('Draft');
    await drainFor(60_000);
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    const [session] = await workerSessions(database, task.taskId);

    tabs.unreachable = true;
    await service.closeSession(session!, (await database.readSession(session!))!.updatedAt);
    await drainFor(60_000);
    assert.ok(tabs.refused > 1, 'the close is tried again while the extension does not answer');
    assert.equal(tabs.tab(session!).closes, 0);

    tabs.unreachable = false;
    await drainFor(60_000);
    assert.equal(tabs.tab(session!).closes, 1, 'the close reaches the tab once the extension answers');
    await drainFor(10 * 60_000);
    assert.equal(tabs.tab(session!).closes, 1, 'and never again');
    assert.equal(await database.pendingQueueCount(), 0, 'nothing is left owed');
  });
