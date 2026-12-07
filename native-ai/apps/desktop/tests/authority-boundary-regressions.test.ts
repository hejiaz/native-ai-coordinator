import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CoordinatorDatabase } from '@native-ai/coordinator';
import { bindingIdOf } from '@native-ai/shared';

import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { executeDesktopCommand } from '../main/coordinator/commands.ts';
import { testProviders } from './canonical-fixtures.ts';

const OBSERVED_AT = '2026-09-19T12:00:00.000Z';

test('session cancellation never reports an invented revision when the session disappears', async () => {
  let reads = 0;
  const database = {
    readSession: async () => reads++ === 0 ? {
      sessionId: 'session:one', controlRevision: 4, updatedAt: OBSERVED_AT,
    } : undefined,
  } as unknown as import('@native-ai/coordinator').CoordinatorDatabase;
  const service = {
    requestSessionCancellation: async () => ({
      status: 'queued' as const, attemptId: 'attempt:one', taskId: 'task:one',
    }),
  } as unknown as import('@native-ai/coordinator').CoordinatorService;

  const result = await executeDesktopCommand({
    requestId: 'request:cancel', command: 'cancel_session', expectedRevision: 4,
    payload: { sessionId: 'session:one', turnId: 'attempt:one' },
  }, service, database, null as never);

  assert.deepEqual(result, {
    status: 'blocked', detail: 'The exact native session disappeared after cancellation was queued.',
  });
});

test('session input is gated on the exact session turn, not the churning whole-task revision', async () => {
  // The renderer observed the task at control revision 7. A background dispatch then churned the task
  // to control revision 8 without touching the session (controlRevision bumps on every dispatch). A
  // queued input carrying the still-current session revision must still be delivered: the whole-task
  // revision is the wrong domain for a session-scoped input, so a whole-task revision check must not refuse it.
  const churnedTask = { taskId: 'task:one', controlRevision: 8, instructionRevision: 3, state: 'active' };
  let sentInput: {
    expectedSessionRevision?: number;
    expectedTaskRevision?: number;
    expectedInstructionRevision?: number;
  } | undefined;
  const database = {
    readTask: async () => churnedTask,
  } as unknown as import('@native-ai/coordinator').CoordinatorDatabase;
  const service = {
    sendSessionInput: async (input: typeof sentInput) => {
      sentInput = input;
      return { ...churnedTask, controlRevision: 9 };
    },
  } as unknown as import('@native-ai/coordinator').CoordinatorService;

  const result = await executeDesktopCommand({
    requestId: 'request:queue-after-churn', command: 'send_session_input', expectedRevision: 7,
    payload: {
      taskId: 'task:one', sessionId: 'session:one', content: 'Use the corrected constraint.', mode: 'queue',
      expectedSessionRevision: 4,
    },
  }, service, database, null as never);

  assert.deepEqual(result, { acceptedRevision: 3 },
    'it answers the task\'s revision as its read names it: the instruction revision');
  assert.ok(sentInput, 'the input must reach the coordinator service rather than being rejected by task churn');
  assert.equal(sentInput.expectedSessionRevision, 4, 'the exact session revision precondition is preserved');
  assert.equal(
    sentInput.expectedTaskRevision, undefined,
    'the handler must not re-introduce the churning whole-task revision as a session-input precondition',
  );
});

test('a participant never connected is refused', async (context) => {
  const userDataDir = await temporaryDirectory(context);
  const database = await CoordinatorDatabase.open({ userDataDir });
  await database.putWorkspace(workspace(userDataDir));
  const identity = {
    method: 'browser', providerId: 'openai', browserProfileId: 'profile-a', accountId: 'owner-a',
  } as const;
  await database.saveAccountBinding({ ...identity, bindingId: bindingIdOf(identity), createdAt: OBSERVED_AT });
  database.close();

  const runtime = await createDesktopCoordinatorRuntime(userDataDir, { providers: testProviders() });
  context.after(async () => { await runtime.close(); });

  const participation = await runtime.facade.read({
    requestId: 'request-read-participation', read: 'workspace_participation', params: { workspaceId: 'workspace-a' },
  });
  await assert.rejects(runtime.facade.command({
    requestId: 'request-unconnected-participant', command: 'set_workspace_participation',
    expectedRevision: participation.revision,
    payload: { workspaceId: 'workspace-a', accountParticipation: [{ accountBindingId: 'account-b', accountGroupId: 'account' }] },
  }), /requires a connected provider account: account-b/);
});

async function temporaryDirectory(context: test.TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'native-ai-authority-boundary-'));
  await mkdir(join(directory, 'workspace'));
  context.after(async () => { await rm(directory, { recursive: true, force: true }); });
  return directory;
}

function workspace(userDataDir: string) {
  return {
    workspaceId: 'workspace-a', rootPath: join(userDataDir, 'workspace'), additionalRootPaths: [],
    displayName: 'Workspace A', accountParticipation: [{ accountBindingId: 'account-a', accountGroupId: 'account' }],
  };
}
