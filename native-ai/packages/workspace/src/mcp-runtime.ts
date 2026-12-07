import type http from 'node:http';
import { join } from 'node:path';

import { canonicalDirectory, durableId, parse, record, sha256, text, v } from '@native-ai/shared';

import { BridgeSecret, WorkspaceMcpServer, createHttpServer } from './mcp-server.ts';
import type { NativeWriteRecord } from './mcp-file-tools.ts';
import { APP_FOLDER } from './app-folder.ts';
import type { WorkspaceRoots } from './bridge.ts';
import type { WorkspaceJobToolOperations } from './mcp-job-tools.ts';
import type { AttemptToolAuthority } from './mcp-attempt-authority.ts';

/** The secrets one workspace bridge serves a connection with. */
export const WorkspaceBridgeSecretBinding = record({
  workspaceId: durableId(), connectionId: durableId(), bearerToken: BridgeSecret, pathSecret: BridgeSecret,
});
export type WorkspaceBridgeSecretBinding = v.InferOutput<typeof WorkspaceBridgeSecretBinding>;

/** One workspace bridge to start: its secrets and the folder it serves. */
const WorkspaceMcpRuntimeConfig = record({ ...WorkspaceBridgeSecretBinding.entries, workspaceRoot: text() });
export type WorkspaceMcpRuntimeConfig = v.InferOutput<typeof WorkspaceMcpRuntimeConfig>;

export interface WorkspaceMcpRuntimeStatus {
  workspaceId: string;
  connectionId: string;
  state: 'running';
  localOrigin: string;
  startedAt: string;
}

export interface WorkspaceMcpRuntimeBinding extends WorkspaceMcpRuntimeStatus {
  /** Privileged provider/tunnel setup only. This capability URL must never cross renderer IPC. */
  endpointUrl: string;
}

interface RunningBridge {
  server: http.Server;
  fingerprint: string;
  binding: WorkspaceMcpRuntimeBinding;
}

export type WorkspaceJobToolsFactory = (binding: {
  workspaceId: string;
  connectionId: string;
}) => WorkspaceJobToolOperations | undefined;

export type WorkspaceToolAuthorizer = (binding: {
  workspaceId: string;
  connectionId: string;
  tool: string;
  args: Record<string, unknown>;
}) => Promise<void>;

export interface WorkspaceAttemptFileAccess {
  resolveRoots(binding: {
    workspaceId: string;
    connectionId: string;
    authority: AttemptToolAuthority;
  }): Promise<WorkspaceRoots>;
  onNativeWrite?(binding: {
    workspaceId: string;
    connectionId: string;
    record: NativeWriteRecord & { attemptId: string; sessionId: string };
  }): void | Promise<void>;
}

/** Owns one authenticated, loopback-only provider-facing MCP endpoint per exact workspace. */
export class WorkspaceMcpRuntimeManager {
  private readonly running = new Map<string, RunningBridge>();
  private readonly now: () => string;
  private readonly jobToolsFor?: WorkspaceJobToolsFactory;
  private readonly authorizeTool?: WorkspaceToolAuthorizer;
  private readonly fileAccess?: WorkspaceAttemptFileAccess;

  constructor(
    now?: () => string,
    jobToolsFor?: WorkspaceJobToolsFactory,
    authorizeTool?: WorkspaceToolAuthorizer,
    fileAccess?: WorkspaceAttemptFileAccess,
  ) {
    this.now = now ?? (() => new Date().toISOString());
    this.jobToolsFor = jobToolsFor;
    this.authorizeTool = authorizeTool;
    this.fileAccess = fileAccess;
  }

  async start(input: WorkspaceMcpRuntimeConfig): Promise<WorkspaceMcpRuntimeBinding> {
    const config = parse(WorkspaceMcpRuntimeConfig, input, 'workspace MCP config');
    const workspaceRoot = await canonicalDirectory(config.workspaceRoot, 'workspace root');
    const fingerprint = sha256(JSON.stringify({ ...config, workspaceRoot }));
    const key = workspaceBridgeBindingKey(config.workspaceId, config.connectionId);
    const existing = this.running.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new Error(`workspace MCP endpoint is already running for ${config.workspaceId}`);
      }
      return { ...existing.binding };
    }

    // Without attempt-scoped file access, writes go in the app folder; a write makes its own parent folders.
    const working = join(workspaceRoot, APP_FOLDER);
    const mcp = new WorkspaceMcpServer(
      { workspace: workspaceRoot, working },
      this.fileAccess?.onNativeWrite
        ? (record) => {
            if (!record.attemptId || !record.sessionId) {
              throw new Error('attempt-scoped native write lost its attempt authority');
            }
            return this.fileAccess!.onNativeWrite!({
              workspaceId: config.workspaceId,
              connectionId: config.connectionId,
              record: {
                ...record,
                attemptId: record.attemptId,
                sessionId: record.sessionId,
              },
            });
          }
        : undefined,
      config.connectionId,
      this.jobToolsFor?.({ workspaceId: config.workspaceId, connectionId: config.connectionId }),
      this.authorizeTool
        ? (tool, args) => this.authorizeTool!({
            workspaceId: config.workspaceId, connectionId: config.connectionId, tool, args,
          })
        : undefined,
      this.fileAccess
        ? {
            resolveRoots: (authority) => this.fileAccess!.resolveRoots({
              workspaceId: config.workspaceId,
              connectionId: config.connectionId,
              authority,
            }),
          }
        : undefined,
    );
    const server = createHttpServer(mcp, {
      bearerToken: config.bearerToken,
      pathSecret: config.pathSecret,
    });
    await listenLoopback(server);
    const address = server.address();
    if (!address || typeof address === 'string') {
      server.closeAllConnections();
      server.close();
      throw new Error('workspace MCP endpoint did not expose a TCP address');
    }
    const localOrigin = `http://127.0.0.1:${address.port}`;
    const binding: WorkspaceMcpRuntimeBinding = {
      workspaceId: config.workspaceId,
      connectionId: config.connectionId,
      state: 'running',
      localOrigin,
      startedAt: this.now(),
      endpointUrl: `${localOrigin}/${config.pathSecret}`,
    };
    this.running.set(key, { server, fingerprint, binding });
    return { ...binding };
  }

  status(workspaceId: string, connectionId: string): WorkspaceMcpRuntimeStatus | null {
    const running = this.running.get(workspaceBridgeBindingKey(workspaceId, connectionId));
    if (!running) return null;
    const { endpointUrl: _secretUrl, ...status } = running.binding;
    return { ...status };
  }

  list(): WorkspaceMcpRuntimeStatus[] {
    return [...this.running.values()]
      .map(({ binding: { endpointUrl: _endpointUrl, ...status } }) => ({ ...status }))
      .sort((left, right) => left.workspaceId.localeCompare(right.workspaceId) ||
        left.connectionId.localeCompare(right.connectionId));
  }

  async stop(workspaceId: string, connectionId: string): Promise<boolean> {
    const key = workspaceBridgeBindingKey(workspaceId, connectionId);
    const running = this.running.get(key);
    if (!running) return false;
    this.running.delete(key);
    running.server.closeAllConnections();
    await new Promise<void>((resolvePromise, reject) => {
      running.server.close((error) => error ? reject(error) : resolvePromise());
    });
    return true;
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.running.values()].map(({ binding }) =>
      this.stop(binding.workspaceId, binding.connectionId)));
  }

  /** Recreates persisted bindings after restart; partial recovery is rolled back fail-closed. */
  async restore(configs: readonly WorkspaceMcpRuntimeConfig[]): Promise<WorkspaceMcpRuntimeBinding[]> {
    const newlyStarted: string[] = [];
    try {
      const bindings: WorkspaceMcpRuntimeBinding[] = [];
      for (const config of configs) {
        const key = workspaceBridgeBindingKey(config.workspaceId, config.connectionId);
        const existed = this.running.has(key);
        bindings.push(await this.start(config));
        if (!existed) newlyStarted.push(key);
      }
      return bindings;
    } catch (error) {
      await Promise.all(newlyStarted.map((key) => {
        const running = this.running.get(key);
        return running ? this.stop(running.binding.workspaceId, running.binding.connectionId) : Promise.resolve(false);
      }));
      throw error;
    }
  }
}

export function workspaceBridgeBindingKey(workspaceId: string, connectionId: string): string {
  return `${workspaceId}\0${connectionId}`;
}

async function listenLoopback(server: http.Server): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolvePromise();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });
}
