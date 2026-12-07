import type { BridgeOperationClient, BridgeGrant } from '@native-ai/native-bridge';
import type {
  CapabilityEvidenceSource,
  NativeOperation,
  OperationCapability,
  ResolvedTarget,
} from '@native-ai/shared';
import type { DataPath } from '@native-ai/workspace';
import type { ArtifactResolver, EndpointUnavailable, NativeAdapter } from '../../sdk/adapter.ts';

export type NativeBridgeOperationClient = BridgeOperationClient;

/** The surface one exact target of a browser account is served as: built from its binding and the provider package. */
export interface NativeBridgeSurfaceConfig {
  target: ResolvedTarget;
  grant: BridgeGrant;
  capacityPoolId: string;
  operations: Readonly<Record<NativeOperation, OperationCapability>>;
  source: CapabilityEvidenceSource;
  dataPath?: DataPath;
}

export interface NativeBridgeResolutionContext {
  workspaceRoot: string;
  additionalWorkspaceRoots: readonly string[];
  resolveArtifact?: ArtifactResolver;
  /** The coordinator session this adapter serves; it names the session's browser tab across restarts. */
  sessionId?: string;
  /** The conversation the session's record names, which finds its tab when the session is released. */
  nativeLocator?: string;
  /** The exact input revisions this session's delivered turns carried, which a snapshot need not send again. */
  receivedInputRevisions?(): Promise<ReadonlySet<string>>;
}

export interface NativeBridgeEndpointComposition {
  endpointResolver: {
    resolve(
      target: ResolvedTarget, context: NativeBridgeResolutionContext,
    ): Promise<NativeAdapter | EndpointUnavailable>;
    /** Closes the tab a closed session held; an unconfigured target holds nothing to release. */
    releaseSession(target: ResolvedTarget, context: NativeBridgeResolutionContext): Promise<void>;
    /** Lets the tab of a session the coordinator no longer holds stop being kept loaded; the page is not touched. */
    releaseHold(target: ResolvedTarget, context: NativeBridgeResolutionContext): Promise<void>;
  };
}
