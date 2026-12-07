import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { sha256, type ReadyFileArtifactRef } from '@native-ai/shared';
import { readReferenced } from '@native-ai/workspace';
import type { CollectResult, RecordedTurn } from '@native-ai/endpoint';

import { CoordinatorService, type CoordinatorRouter } from '../src/index.ts';
import type { PlannerDecision, RouterInput } from '@native-ai/routing';
import {
  TARGET, sendDecision, FakeClock, FakeEndpoint, finishDecision, policy, SequentialIds, targets,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

// Which files a step produced is never a path predicted before the turn: a coding turn may answer without writing it, a
// reply-only mode such as Deep Research writes no file, and a step may revise a file in place. Every step's reply is
// saved in the task folder. Additional native files are recorded at their revision within that native session's output
// directory, so a serialized continuation can revise them in place.

/** A product that writes, during its turn, the files `writes` names for the turn's objective, then replies. */
class WritingEndpoint extends FakeEndpoint {
  writes: (objective: string, outputFolder: string) => Record<string, string> = () => ({});
  sessionId: string | undefined;
  /** A file outside the folder the product exported for its reply, as a browser downloads it. */
  exportedFile: string | undefined;
  private readonly root: string;
  constructor(root: string) { super(); this.root = root; }
  override async collect(locator: string, turn: RecordedTurn): Promise<CollectResult> {
    const { request } = turn;
    if (request.requestKind === 'worker') {
      assert.ok(this.sessionId, 'the fake native writer serves a bound coordinator session');
      for (const [path, text] of Object.entries(this.writes(request.objective,
        `${request.taskFolder}/output-${sha256(this.sessionId).slice(0, 8)}`))) {
        await mkdir(dirname(join(this.root, path)), { recursive: true });
        await writeFile(join(this.root, path), text, 'utf8');
      }
      this.collectOverride = {
        provenance: 'native_export_to_local', reply: `Reply to ${request.objective}`,
        ...(this.exportedFile ? { exportedFile: this.exportedFile } : {}),
      };
    }
    return super.collect(locator, turn);
  }
}

async function run(t: TestContext, steps: (input: RouterInput, step: number) => PlannerDecision) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-step-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const endpoint = new WritingEndpoint(workspaceDir);
  endpoint.uniqueCreateLocators = true;
  const briefs: RouterInput[] = [];
  const router: CoordinatorRouter = {
    decide: async (input) => { briefs.push(structuredClone(input)); return steps(input, briefs.length); },
  };
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async (_target, context) => {
      endpoint.sessionId = context.sessionId;
      return endpoint;
    } }, router, clock: new FakeClock(),
    ids: new SequentialIds(), instanceId: 'controller',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Do the work', agentFolder: '.' });
  return { workspaceDir, endpoint, briefs, database, service, task };
}

const step = (input: RouterInput, objective: string, artifactIds: string[] = []) => sendDecision({
  kind: 'create_assignment', targetId: TARGET.targetId, objective, artifactIds,
}, input);

test('a step that answers without writing a file goes back to the planner with its reply saved as a file', async (t) => {
  const { workspaceDir, endpoint, briefs, database, service, task } = await run(t, (input, n) =>
    n === 1 ? step(input, 'fix the bug') : finishDecision());
  await service.runUntilIdle({ maxOperations: 60 });

  const [request] = endpoint.submittedRequests;
  assert.equal(request && 'output' in request, false, 'the turn is promised no file path before it runs');
  assert.equal(briefs.length, 2, 'the planner hears the step\'s answer');
  const files = briefs[1]!.artifacts;
  assert.equal(files.length, 1, 'the reply is the step\'s one file');
  const [reply] = files;
  assert.ok(reply!.relativePath.startsWith(`${request!.requestKind === 'worker' ? request.taskFolder : '?'}/`),
    'the reply is saved in the task folder');
  assert.equal(await readFile(join(workspaceDir, reply!.relativePath), 'utf8'), 'Reply to fix the bug');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'nothing paused the task');
});

test('a reply-only step hands its reply to the next step as a file the planner names by its step', async (t) => {
  let replyId = '';
  const { endpoint, service, database, task } = await run(t, (input, n) => {
    if (n === 1) return step(input, 'research the topic');
    if (n === 2) {
      const [reply] = input.artifacts;
      replyId = reply!.artifactId;
      return step(input, 'write the report', [replyId]);
    }
    return finishDecision();
  });
  await service.runUntilIdle({ maxOperations: 80 });

  const second = endpoint.submittedRequests[1];
  assert.deepEqual(second?.inputArtifactIds, [replyId], 'the next step reads the research reply');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

test('a same-session continuation revises its output in place and a later step consumes the exact new revision', async (t) => {
  let revisedId = '';
  const { workspaceDir, endpoint, briefs, database, service, task } = await run(t, (input, n) => {
    if (n === 1) return step(input, 'draft the notes');
    if (n === 2) return sendDecision({ kind: 'continue_session',
      sessionId: input.activeSessions[0]!.sessionId, instruction: 'revise the notes', artifactIds: [],
    }, input);
    if (n === 3) {
      revisedId = input.artifacts.find((artifact) => artifact.revisionHash === sha256('second draft\n'))?.artifactId ?? '';
      if (revisedId) return step(input, 'read the revised notes', [revisedId]);
    }
    return finishDecision();
  });
  let originalPath = '';
  endpoint.writes = (objective, folder) => {
    if (objective === 'read the revised notes') return {};
    if (objective === 'draft the notes') originalPath = `${folder}/notes.md`;
    return { [originalPath]: objective === 'draft the notes' ? 'first draft\n' : 'second draft\n' };
  };
  await service.runUntilIdle({ maxOperations: 80 });

  const notes = (input: RouterInput) => input.artifacts.filter((artifact) => artifact.readiness === 'ready' &&
    artifact.relativePath.endsWith('/notes.md'));
  assert.equal(notes(briefs[1]!).length, 1, 'the draft is handed in with the first step');
  const [first, continued, consumer] = await database.listAttempts(task.taskId);
  assert.equal(first!.sessionId, continued!.sessionId);
  assert.notEqual(first!.request.assignmentId, continued!.request.assignmentId,
    'continuations are separate assignments in the same native session');
  const revised = notes(briefs[2]!).find((artifact) => artifact.producerAttemptId === continued!.attemptId);
  assert.ok(revised, 'the continuation hands on its new revision, not only a reply about a lost file');
  assert.equal(revised?.relativePath, originalPath);
  assert.equal(await readFile(join(workspaceDir, originalPath), 'utf8'), 'second draft\n', 'the native edit remains in place');
  assert.ok(consumer, 'the downstream step can select the revised artifact');
  assert.notEqual(consumer.sessionId, continued!.sessionId, 'the reader is an independent native session');
  assert.deepEqual(consumer.request.inputArtifactIds, [revisedId]);
  assert.equal(consumer.sendStartedAt !== undefined, true, 'the exact revision passes the real input freshness guard');
  assert.equal(await readReferenced(workspaceDir, revised as ReadyFileArtifactRef), 'second draft\n');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'the in-place revision stopped nothing');
});

test('a file an earlier step wrote is not claimed by a same-session continuation that left it as it was', async (t) => {
  const { endpoint, briefs, database, service, task } = await run(t, (input, n) =>
    n === 1 ? step(input, 'draft the notes') : n === 2 ? sendDecision({ kind: 'continue_session',
      sessionId: input.activeSessions[0]!.sessionId, instruction: 'read the notes', artifactIds: [],
    }, input) : finishDecision());
  endpoint.writes = (objective, folder) => (objective === 'draft the notes' ? { [`${folder}/notes.md`]: 'draft\n' } : {});
  await service.runUntilIdle({ maxOperations: 80 });

  const [first, second] = await database.listAttempts(task.taskId);
  assert.equal(first!.sessionId, second!.sessionId, 'the unchanged file remains inside the same native session output scope');
  const notes = briefs[2]!.artifacts.filter((artifact) => artifact.readiness === 'ready' &&
    artifact.relativePath.endsWith('/notes.md'));
  assert.deepEqual(notes.map((artifact) => artifact.producerAttemptId), [first!.attemptId]);
  const outcomes = await database.listOutcomes(task.taskId);
  assert.deepEqual(outcomes.find(({ attemptId }) => attemptId === second!.attemptId)?.artifactIds,
    [`artifact:${second!.attemptId}:reply`], 'the later step hands on only its reply');
});

// ChatGPT's Deep research report is a card the chat draws, whose Markdown export loses its sources; its PDF export
// keeps them, and the browser downloads it outside the task folder (seen 2026-10-28).
test('a file the product exported for its reply is moved beside the reply and recorded with its step', async (t) => {
  const { workspaceDir, endpoint, briefs, database, service, task } = await run(t, (input, n) =>
    n === 1 ? step(input, 'research the topic') : finishDecision());
  const downloads = await mkdtemp(join(tmpdir(), 'native-ai-downloads-'));
  t.after(() => rm(downloads, { recursive: true, force: true }));
  endpoint.exportedFile = join(downloads, 'Report title.pdf');
  // A PDF's bytes are not text: these, like a PDF export's, are not valid UTF-8.
  const pdf = Buffer.from([...Buffer.from('%PDF-1.7\n%'), 0xe2, 0xe3, 0xcf, 0xd3, 0x0a, 0x78, 0x9c, 0xff]);
  await writeFile(endpoint.exportedFile, pdf);
  await service.runUntilIdle({ maxOperations: 60 });

  const files = briefs[1]!.artifacts.map(({ relativePath }) => relativePath);
  const reply = files.find((path) => path.endsWith('.md'))!;
  assert.deepEqual(files.sort(), [reply, reply.replace(/\.md$/, '.pdf')].sort(), 'the PDF lies beside the reply');
  assert.deepEqual(await readFile(join(workspaceDir, reply.replace(/\.md$/, '.pdf'))), pdf);
  const [attempt] = await database.listAttempts(task.taskId);
  const [outcome] = await database.listOutcomes(task.taskId);
  const recorded = (await database.listArtifacts(task.taskId)).filter(({ artifactId }) =>
    outcome!.artifactIds.includes(artifactId)).map(({ relativePath }) => relativePath).sort();
  assert.deepEqual(recorded, [reply, reply.replace(/\.md$/, '.pdf')].sort(), 'the step hands on its reply and the PDF');
  assert.equal(attempt?.resultArtifactIds?.length, 2);
  await assert.rejects(stat(endpoint.exportedFile), { code: 'ENOENT' }, 'moved, not copied');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

test('an exported file that is not a PDF is refused, left where it was, and the step records nothing', async (t) => {
  const { endpoint, briefs, database, service, task } = await run(t, (input, n) =>
    n === 1 ? step(input, 'research the topic') : finishDecision());
  const downloads = await mkdtemp(join(tmpdir(), 'native-ai-downloads-'));
  t.after(() => rm(downloads, { recursive: true, force: true }));
  endpoint.exportedFile = join(downloads, 'Report title.pdf');
  await writeFile(endpoint.exportedFile, '<html>not a report</html>');
  await service.runUntilIdle({ maxOperations: 60 });

  assert.equal(briefs.length, 1, 'the step was not handed back as done');
  const [attempt] = await database.listAttempts(task.taskId);
  assert.equal(attempt?.state.artifact, 'unavailable');
  assert.match(attempt?.ambiguityReason ?? '', /exported file is not a PDF/);
  assert.equal(await readFile(endpoint.exportedFile, 'utf8'), '<html>not a report</html>');
  assert.notEqual((await database.readTask(task.taskId))?.state, 'completed');
});
