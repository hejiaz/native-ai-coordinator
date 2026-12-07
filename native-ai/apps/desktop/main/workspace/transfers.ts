import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';

import { CoordinatorDatabase } from '@native-ai/coordinator';
import type { GrantRecord, ReadyFileArtifactRef, WorkspaceRecord } from '@native-ai/shared';
import { transferArtifactAcrossWorkspaces, WorkspaceBridge } from '@native-ai/workspace';
import { snapshotRevision } from '../coordinator/projections.ts';
import { OneUseTokenStore } from '../security/one-use-token-store.ts';

interface TransferPlan {
  revision: number;
  sourceArtifact: ReadyFileArtifactRef;
  sourceWorkspace: WorkspaceRecord;
  destinationTaskId: string;
  destinationWorkspace: WorkspaceRecord;
  destinationRelativePath: string;
}

export interface WorkspaceTransferPreview {
  revision: number;
  previewToken: string;
  sourceArtifactId: string;
  sourceWorkspaceId: string;
  sourceRevisionHash: string;
  destinationTaskId: string;
  destinationWorkspaceId: string;
  destinationRelativePath: string;
  warning: string;
}

/** Owns one-use explicit transfer approvals; absolute paths never leave the utility process. */
export class WorkspaceTransferService {
  private readonly previews: OneUseTokenStore<TransferPlan>;
  private readonly database: CoordinatorDatabase;

  constructor(database: CoordinatorDatabase, now: () => number = Date.now) {
    this.database = database;
    this.previews = new OneUseTokenStore({
      prefix: 'workspace-transfer-preview',
      now,
      overflow: 'evict_oldest',
    });
  }

  async preview(input: {
    sourceArtifactId: string;
    destinationTaskId: string;
    destinationRelativePath: string;
  }): Promise<WorkspaceTransferPreview> {
    const plan = await this.plan(input);
    const previewToken = this.previews.issue(plan);
    return {
      revision: plan.revision,
      previewToken,
      sourceArtifactId: plan.sourceArtifact.artifactId,
      sourceWorkspaceId: plan.sourceWorkspace.workspaceId,
      sourceRevisionHash: plan.sourceArtifact.revisionHash,
      destinationTaskId: plan.destinationTaskId,
      destinationWorkspaceId: plan.destinationWorkspace.workspaceId,
      destinationRelativePath: plan.destinationRelativePath,
      warning: 'This explicitly copies one exact artifact revision into a different workspace.',
    };
  }

  async execute(previewToken: string, expectedRevision: number): Promise<{
    acceptedRevision: number;
    artifactId: string;
  }> {
    let approved: TransferPlan;
    try {
      approved = this.previews.take(previewToken);
    } catch {
      throw new Error('workspace transfer preview is missing or stale');
    }
    if (approved.revision !== expectedRevision) {
      throw new Error('workspace transfer preview is missing or stale');
    }
    const current = await this.plan({
      sourceArtifactId: approved.sourceArtifact.artifactId,
      destinationTaskId: approved.destinationTaskId,
      destinationRelativePath: approved.destinationRelativePath,
    });
    if (current.revision !== approved.revision) throw new Error('workspace transfer preview is stale');
    const at = new Date().toISOString();
    const grant: GrantRecord = {
      grantId: `grant:transfer:${randomUUID()}`,
      workspaceId: current.sourceWorkspace.workspaceId,
      kind: 'transfer',
      subjectId: current.destinationWorkspace.workspaceId,
      state: 'active',
      revision: 1,
      payload: {
        sourceArtifactId: current.sourceArtifact.artifactId,
        sourceRevisionHash: current.sourceArtifact.revisionHash,
        destinationRelativePath: current.destinationRelativePath,
      },
      updatedAt: at,
    };
    await this.database.putGrant(grant);
    let createdPath: string | undefined;
    let artifactPersisted = false;
    try {
      const transferred = await transferArtifactAcrossWorkspaces({
        sourceWorkspaceId: current.sourceWorkspace.workspaceId,
        sourceWorkspaceDir: current.sourceWorkspace.rootPath,
        sourceArtifact: current.sourceArtifact,
        destinationWorkspaceId: current.destinationWorkspace.workspaceId,
        destinationWorkspaceDir: current.destinationWorkspace.rootPath,
        destinationArtifactId: `artifact:transfer:${randomUUID()}`,
        destinationRelativePath: current.destinationRelativePath,
        transferGrant: grant,
      });
      createdPath = await new WorkspaceBridge({
        workspace: current.destinationWorkspace.rootPath,
        working: current.destinationWorkspace.rootPath,
      }).resolveInsideWorkspace(current.destinationRelativePath, 'cross-workspace transfer cleanup');
      await this.database.completeArtifactTransfer(
        current.destinationTaskId,
        transferred.artifact,
        { ...grant, state: 'revoked', revision: 2, updatedAt: at },
        at,
      );
      artifactPersisted = true;
      return { acceptedRevision: current.revision, artifactId: transferred.artifact.artifactId };
    } catch (error) {
      await this.database.putGrant({
        ...grant, state: 'revoked', revision: 2, updatedAt: new Date().toISOString(),
      }).catch(() => {});
      if (createdPath && !artifactPersisted) await fs.rm(createdPath, { force: true }).catch(() => {});
      throw error;
    }
  }

  private async plan(input: {
    sourceArtifactId: string;
    destinationTaskId: string;
    destinationRelativePath: string;
  }): Promise<TransferPlan> {
    const [sourceArtifact, destinationTask] = await Promise.all([
      this.database.readArtifact(input.sourceArtifactId),
      this.database.readTask(input.destinationTaskId),
    ]);
    if (!sourceArtifact || sourceArtifact.readiness !== 'ready' || !sourceArtifact.revisionHash ||
        !sourceArtifact.sourceTimestamp) {
      throw new Error('workspace transfer source must be an exact ready file artifact');
    }
    if (!destinationTask) throw new Error(`unknown destination task: ${input.destinationTaskId}`);
    const [sourceWorkspace, destinationWorkspace] = await Promise.all([
      this.database.readWorkspace(sourceArtifact.workspaceId),
      this.database.readWorkspace(destinationTask.workspaceId),
    ]);
    if (!sourceWorkspace || !destinationWorkspace) throw new Error('workspace transfer boundary is unavailable');
    if (sourceWorkspace.workspaceId === destinationWorkspace.workspaceId) {
      throw new Error('workspace transfer requires two distinct workspaces');
    }
    await new WorkspaceBridge({
      workspace: destinationWorkspace.rootPath,
      working: destinationWorkspace.rootPath,
    }).resolveInsideWorkspace(input.destinationRelativePath, 'cross-workspace transfer preview');
    const revision = snapshotRevision({
      sourceArtifactId: input.sourceArtifactId,
      sourceRevisionHash: sourceArtifact.revisionHash,
      sourceTimestamp: sourceArtifact.sourceTimestamp,
      destinationTaskId: input.destinationTaskId,
      destinationTaskRevision: destinationTask.instructionRevision,
      destinationWorkspaceId: destinationWorkspace.workspaceId,
      destinationRelativePath: input.destinationRelativePath,
    });
    return {
      revision,
      sourceArtifact: sourceArtifact as ReadyFileArtifactRef,
      sourceWorkspace,
      destinationTaskId: input.destinationTaskId,
      destinationWorkspace,
      destinationRelativePath: input.destinationRelativePath,
    };
  }
}
