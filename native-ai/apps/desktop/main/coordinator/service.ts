import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import {
  CoordinatorDatabase,
  CoordinatorService,
  DurableNativeRouter,
  LocalDiagnostics,
  UpdateGate,
} from '@native-ai/coordinator';
import type { CoordinatorEvent, EndpointResolver } from '@native-ai/coordinator';
import { createDefaultPolicy } from '@native-ai/policy';
import { canonicalJson, sha256, type ArtifactRef, type JobRecord } from '@native-ai/shared';
import {
  taskFolder,
  WorkspaceMcpRuntimeManager,
  type WorkspaceMcpRuntimeConfig,
} from '@native-ai/workspace';
import type { AnyDesktopEventEnvelope, DesktopEventPayloads } from '../../shared/contracts.ts';
import type {
  DesktopInternalKind,
  DesktopInternalRequestFor,
  DesktopInternalResults,
  UtilityServiceFacade,
} from './internal-contracts.ts';
import { privateRoots, redactedMessage } from '../security/redacted-message.ts';
import { WorkspaceTransferService } from '../workspace/transfers.ts';
import { coordinatorDiagnosticContext } from './diagnostic-context.ts';
import { nativeWriteEvent } from './native-write-event.ts';
import { createWorkspaceMcpJobTools } from './workspace-mcp-jobs.ts';
import { assertWorkspaceBridgeToolAuthority } from './workspace-bridge-authority.ts';
import { requireWorkspaceAttemptAuthority } from './workspace-attempt-authority.ts';
import {
  executeDesktopInternal,
  resolveWorkspaceBridgeConfig,
} from './internal-operations.ts';
import {
  createRuntimeJobManagers,
  reconcileStartupJobs,
  recordJobResult,
  shutdownJobManagers,
} from './job-runtime.ts';
import {
  executeDesktopCommand,
} from './commands.ts';
import { executeDesktopRead } from './reads.ts';
import { recoverInterruptedOperation } from './worktree-operations.ts';
import { FAKE_DEVELOPMENT_TARGET } from '../development/fake-provider-gate.ts';
import type { ProductionProviders } from '../providers/endpoint-runtime.ts';

type FakeProviderModule = typeof import('../development/fake-provider.ts');

export interface DesktopCoordinatorRuntime {
  facade: UtilityServiceFacade;
  internal<K extends DesktopInternalKind>(
    request: DesktopInternalRequestFor<K>,
  ): Promise<DesktopInternalResults[K]>;
  subscribe(listener: (event: AnyDesktopEventEnvelope) => void): () => void;
  close(): Promise<void>;
}

export interface DesktopCoordinatorRuntimeOptions {
  /** Set only by the immutable main-process development gate. */
  fakeProviderEnabled?: boolean;
  /**
   * Production composition: verified native adapters and the account checks, both reading the saved account bindings
   * from the runtime's database. Absent, native access fails closed.
   */
  providers?: (database: CoordinatorDatabase) => ProductionProviders;
  /** Injectable monotonic wall clock for process-local preview-token expiry. */
  tokenClock?: () => number;
  /** Decrypted only by the main process and restored before startup recovery can drain durable work. */
  initialWorkspaceBridges?: readonly Omit<WorkspaceMcpRuntimeConfig, 'workspaceRoot'>[];
  /** Shared with the utility's provider runtimes so their failures land in the same serialized log. */
  diagnostics?: LocalDiagnostics;
}

/** Owns the real coordinator in the utility process. Unconfigured native access remains explicit. */
export async function createDesktopCoordinatorRuntime(
  userDataDir: string,
  options: DesktopCoordinatorRuntimeOptions = {},
): Promise<DesktopCoordinatorRuntime> {
  // The fake adapter is loaded only behind the main-process development gate, so production never executes it.
  const fake: FakeProviderModule | undefined = options.fakeProviderEnabled
    ? await import('../development/fake-provider.ts')
    : undefined;
  const database = await CoordinatorDatabase.open({ userDataDir, targets: fake?.fakeDevelopmentTargets });
  const diagnostics = options.diagnostics ?? new LocalDiagnostics({ directory: join(userDataDir, 'diagnostics') });
  const roots = privateRoots(userDataDir);
  const updateGate = new UpdateGate();
  let diagnosticWriteError: string | undefined;
  const recordDiagnostic = async (
    level: 'debug' | 'info' | 'warn' | 'error',
    event: string,
    fields?: Record<string, unknown>,
  ): Promise<void> => {
    const result = await diagnostics.append({ level, event, at: new Date().toISOString(), ...(fields ? { fields } : {}) });
    // Latched: a lost entry leaves a gap for this run even after later writes succeed.
    diagnosticWriteError = result.ok ? diagnosticWriteError : 'Some diagnostic entries could not be recorded.';
  };
  await recordDiagnostic('info', 'runtime_started');
  const fakeProviderEnabled = fake !== undefined;
  if (fake) await ensureFakeDevelopmentConfiguration(database, fake);
  else if (!(await database.readPolicy())) await database.savePolicy(createDefaultPolicy(), 0);
  const fallbackResolver: EndpointResolver = {
    resolve: async (target) => fake && target.targetId === FAKE_DEVELOPMENT_TARGET.targetId
      ? new fake.FakeDevelopmentAdapter()
      : { status: 'unknown', operation: 'open', detail: 'no native provider connection is configured' },
  };
  const providers = options.providers?.(database);
  const endpointResolver = providers?.endpointResolver ?? fallbackResolver;
  const instanceId = `desktop-${process.pid}-${randomUUID()}`;
  const router = new DurableNativeRouter({ database, instanceId });
  const service = new CoordinatorService({
    database,
    endpointResolver,
    router,
    instanceId,
    ...(providers ? { accountObserver: providers.accountObserver } : {}),
  });
  const workspaceTransfers = new WorkspaceTransferService(database, options.tokenClock);
  const subscribers = new Set<(event: AnyDesktopEventEnvelope) => void>();
  const emit = (event: AnyDesktopEventEnvelope['event'], payload: AnyDesktopEventEnvelope['payload']): void => {
    const cursor = database.currentChangeCursor();
    const envelope = { event, cursor, payload } as AnyDesktopEventEnvelope;
    for (const subscriber of subscribers) subscriber(envelope);
  };
  const jobManagers = createRuntimeJobManagers(database, instanceId, (jobId) => emit('job_changed', { jobId }));
  const workspaceBridges = new WorkspaceMcpRuntimeManager(
    undefined,
    ({ workspaceId, connectionId }) => createWorkspaceMcpJobTools({
      database, jobManagers, workspaceId, connectionId,
      wakeCoordinator: () => drain(),
    }),
    ({ workspaceId, connectionId, tool }) =>
      assertWorkspaceBridgeToolAuthority(database, workspaceId, connectionId, tool),
    {
      resolveRoots: async ({ workspaceId, connectionId, authority }) => {
        const { task, workspace, worktree } = await requireWorkspaceAttemptAuthority(
          database, workspaceId, connectionId, authority.attemptId, authority.sessionId,
        );
        const root = worktree?.rootPath ?? workspace.rootPath;
        return { workspace: root, working: join(root, taskFolder(task)) };
      },
      onNativeWrite: async ({ workspaceId, connectionId, record }) => {
        const { attempt, worktree } = await requireWorkspaceAttemptAuthority(
          database, workspaceId, connectionId, record.attemptId, record.sessionId,
        );
        const artifact: ArtifactRef = {
          artifactId: `artifact:native-write:${record.writeId}`,
          workspaceId,
          relativePath: record.relPath,
          revisionHash: record.sha256,
          producerAttemptId: attempt.attemptId,
          producerAssignmentId: attempt.request.assignmentId,
          readiness: record.readiness,
          provenance: 'native_write',
          accessMethod: 'live',
          sourceTimestamp: record.ts,
          ...(worktree ? {
            worktreeId: worktree.worktreeId,
            baseCommit: worktree.baselineCommit,
          } : {}),
        };
        await database.recordNativeWrite(attempt.taskId, artifact, nativeWriteEvent(attempt.taskId, record), record.ts);
        emit('state_changed', { scope: 'files', entityId: attempt.taskId });
      },
    },
  );
  if (options.initialWorkspaceBridges?.length) {
    const configs = [];
    for (const binding of options.initialWorkspaceBridges) {
      configs.push(await resolveWorkspaceBridgeConfig(database, binding));
    }
    await workspaceBridges.restore(configs);
  }
  await service.start();
  // The diagnostics of announced events, written without holding up the event. Close waits for them, so none is
  // written once the runtime has closed.
  const eventDiagnostics = new Set<Promise<void>>();
  const unsubscribeService = service.subscribe((event) => {
    emit('state_changed', stateChangeOfEvent(event));
    // A task change follows every operation that wrote; the operation's own events already say what happened.
    if (event.type === 'task_changed') return;
    const written: Promise<void> = coordinatorDiagnosticContext(database, event, roots)
      .then((fields) => recordDiagnostic(
        ['operation_failed', 'routing_blocked', 'routing_rejected', 'configuration_changed'].includes(event.type)
          ? 'warn'
          : 'info',
        `coordinator_${event.type}`,
        fields,
      ))
      .finally(() => { eventDiagnostics.delete(written); });
    eventDiagnostics.add(written);
  });
  let wakeTimer: NodeJS.Timeout | undefined;
  const scheduleWake = (nextWakeAt: string | null): void => {
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = undefined;
    if (!nextWakeAt) return;
    const delay = Math.max(0, Date.parse(nextWakeAt) - Date.now());
    wakeTimer = setTimeout(() => {
      wakeTimer = undefined;
      void drain().catch(() => {});
    }, Math.min(delay, 2_147_483_647));
    wakeTimer.unref?.();
  };
  const drain = rerunningDrain(() => service.runUntilIdle().then((result) => {
    scheduleWake(result.nextWakeAt);
    return result;
  }));
  const recordJob = (job: JobRecord) => recordJobResult(database, job, drain);
  for (const workspace of await database.listWorkspaces()) {
    await reconcileStartupJobs(await jobManagers.require(workspace.workspaceId), recordJob);
    for (const listed of await database.listWorktrees(workspace.workspaceId)) {
      if (listed.state === 'removed') continue;
      const worktree = await recoverInterruptedOperation(database, listed);
      await reconcileStartupJobs(await jobManagers.require(workspace.workspaceId, worktree), recordJob);
    }
  }
  void drain().catch(() => {});
  return {
    facade: {
      command: async (request) => {
        let receiptPending = false;
        try {
          const receipt = await database.beginDesktopCommand(
            request.requestId,
            request.command,
            sha256(canonicalJson({
              command: request.command,
              expectedRevision: request.expectedRevision,
              payload: request.payload,
            })),
            new Date().toISOString(),
          );
          if (receipt.status === 'completed') return receipt.result as never;
          if (receipt.status === 'failed') throw new Error(receipt.detail);
          if (receipt.status === 'pending') {
            throw new Error('command outcome is unknown; refresh durable state before issuing a new request');
          }
          receiptPending = true;
          const result = await executeDesktopCommand(
            request, service, database, workspaceTransfers,
          );
          if (request.command === 'set_workspace_participation' && isAcceptedMutation(result)) {
            for (const bridge of workspaceBridges.list().filter(({ workspaceId }) =>
              workspaceId === request.payload.workspaceId)) {
              try {
                await assertWorkspaceBridgeToolAuthority(database, bridge.workspaceId, bridge.connectionId);
              } catch {
                await workspaceBridges.stop(bridge.workspaceId, bridge.connectionId);
              }
            }
          }
          if (request.command === 'disconnect_connection' && isAcceptedMutation(result)) {
            for (const bridge of workspaceBridges.list().filter(({ connectionId }) =>
              connectionId === request.payload.connectionId)) {
              await workspaceBridges.stop(bridge.workspaceId, bridge.connectionId);
            }
          }
          await database.finishDesktopCommand(request.requestId, result, new Date().toISOString());
          receiptPending = false;
          // Whatever a command wrote, every window and the phone read the whole app again.
          emit('state_changed', { scope: 'bootstrap' });
          return result;
        } catch (error) {
          if (receiptPending) {
            await database.failDesktopCommand(
              request.requestId,
              error instanceof Error ? error.message : 'command failed',
              new Date().toISOString(),
            ).catch(() => {});
          }
          await recordDiagnostic('error', 'command_failed', { operation: request.command });
          throw error;
        } finally {
          // Any command may leave ready work; a drain already running takes it or runs once more.
          const drained = drain().catch(() => recordDiagnostic('error', 'drain_failed'));
          if (fakeProviderEnabled) await drained;
        }
      },
      read: async (request) => {
        try {
          return await executeDesktopRead(
            request, service, database, workspaceTransfers,
            fakeProviderEnabled, workspaceBridges,
          );
        } catch (error) {
          await recordDiagnostic('error', 'read_failed', { operation: request.read });
          throw error;
        }
      },
    },
    internal: async (request) => {
      try {
        return await executeDesktopInternal(request, {
          service,
          database,
          jobManagers,
          workspaceBridges,
          userDataDir,
          emit,
          fakeProviderEnabled,
          drain,
          diagnostics,
          diagnosticWriteError: () => diagnosticWriteError,
          updateGate,
          ...(providers ? { providers } : {}),
        });
      } catch (error) {
        // The failure's own reason (the extension not connected, say), not its name alone, with no private path or
        // secret its message holds: the log and the support bundle that lists it leave the machine when shared.
        await recordDiagnostic('error', 'internal_operation_failed', {
          operation: request.kind, detail: redactedMessage(error, roots),
        });
        throw error;
      }
    },
    subscribe: (listener) => {
      subscribers.add(listener);
      return () => { subscribers.delete(listener); };
    },
    close: async () => {
      // No pass starts once close begins, and the one running ends after the operation it holds, which records its
      // result before anything closes.
      await Promise.all([drain.close(), service.pauseDispatch()]);
      if (wakeTimer) clearTimeout(wakeTimer);
      await shutdownJobManagers(await jobManagers.opened());
      await workspaceBridges.stopAll();
      await Promise.allSettled(eventDiagnostics);
      await recordDiagnostic('info', 'runtime_stopped');
      unsubscribeService();
      await service.shutdown();
      database.close();
    },
  };
}

/**
 * One drain at a time; a request made while it runs makes it run once more, so no queued work waits for a timer.
 * Once `close` is called no pass starts, and it resolves when the pass running then has ended.
 */
export function rerunningDrain<T>(pass: () => Promise<T>): (() => Promise<T>) & { close(): Promise<void> } {
  let running: Promise<T> | undefined;
  let again = false;
  let closed = false;
  const passes = async (): Promise<T> => {
    try {
      for (;;) {
        again = false;
        const result = await pass();
        if (!again || closed) return result;
      }
    } finally {
      running = undefined;
    }
  };
  const drain = (): Promise<T> => {
    if (closed) return Promise.reject(new Error('the coordinator runtime is closed'));
    if (running) again = true;
    return running ??= passes();
  };
  return Object.assign(drain, {
    close: async () => {
      closed = true;
      await running?.catch(() => {});
    },
  });
}

function isAcceptedMutation(value: unknown): value is { acceptedRevision: number } {
  return typeof value === 'object' && value !== null &&
    Number.isSafeInteger((value as { acceptedRevision?: unknown }).acceptedRevision);
}

async function ensureFakeDevelopmentConfiguration(
  database: CoordinatorDatabase,
  fake: FakeProviderModule,
): Promise<void> {
  if (!(await database.readPolicy())) await database.savePolicy(fake.fakeDevelopmentPolicy(), 0);
}

/**
 * The window's wake-up for a coordinator event: what it names decides how wide a window reads again. A reading of a
 * subscription pool names the task whose turn made it, for its diagnostic, but the pool is every task's, so the
 * wake-up names no task.
 */
export function stateChangeOfEvent(event: CoordinatorEvent): DesktopEventPayloads['state_changed'] {
  const global = event.type === 'subscription_resource_observed' || event.type === 'subscription_resource_unknown';
  return {
    scope: event.type === 'workspace_changed' ? 'bootstrap' : event.type === 'model_notes_changed' ? 'policy' : 'task',
    ...(event.taskId && !global ? { entityId: event.taskId } : {}),
  };
}
