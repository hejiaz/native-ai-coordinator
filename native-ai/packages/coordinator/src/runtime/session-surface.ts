import type { NativeSessionRecord } from '@native-ai/shared';

import { isRouterTurn, type CoordinatorDatabase } from '../database.ts';
import type { EndpointResolutionContext } from './contracts.ts';
import { sessionExecutionLocation } from './workspace-location.ts';
import { artifactSourceResolver } from './input-artifact-authority.ts';

export async function endpointResolutionContext(
  database: CoordinatorDatabase,
  workspaceId: string,
  session?: NativeSessionRecord,
): Promise<EndpointResolutionContext> {
  const workspace = await database.readWorkspace(workspaceId);
  if (!workspace) throw new Error(`unknown workspace: ${workspaceId}`);
  const location = session
    ? await sessionExecutionLocation(database, workspaceId, session)
    : { rootPath: workspace.rootPath };
  return {
    workspaceId,
    ...(session ? {
      sessionId: session.sessionId, receivedInputRevisions: () => receivedInputRevisions(database, session),
    } : {}),
    workspaceRoot: location.rootPath,
    additionalWorkspaceRoots: [...workspace.additionalRootPaths],
    resolveArtifact: artifactSourceResolver(database, workspaceId),
  };
}

/**
 * The exact input revisions the session's acknowledged turns carried, while the policy skips unchanged ones. A planner
 * chat counts only its turns from its latest full brief on: the router writes a full brief as if the chat held nothing,
 * as after an unparseable reply, so every file that brief says follows it is sent with it. A later turn's brief says a
 * file follows only when this does not hold it (the router's briefWriter).
 */
export async function receivedInputRevisions(
  database: CoordinatorDatabase,
  session: NativeSessionRecord,
): Promise<ReadonlySet<string>> {
  const policy = await database.readPolicy();
  if (!policy?.policy.efficiency.avoid_unchanged_uploads) return new Set();
  const turns = await database.listTurnsBySession(session.sessionId);
  const fullBrief = turns.findLastIndex((turn) => isRouterTurn(turn) && turn.briefing?.mode === 'full');
  return new Set(turns.slice(Math.max(0, fullBrief))
    .filter(({ state }) => state.delivery === 'acknowledged')
    .flatMap(({ request }) => Object.entries('inputArtifactRevisions' in request ? request.inputArtifactRevisions : {})
      .map(([artifactId, revisionHash]) => `${artifactId}@${revisionHash}`)));
}
