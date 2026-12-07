// Publication guards and stable references.
//
// A consumer must not unknowingly read a DIFFERENT revision after the producer starts editing the same
// path. So a handoff carries a stable reference (relative path, content hash, producer, optional
// instruction revision, source timestamp), and a consumer can check freshness before it reads.
//
// There are two write situations:
//   - the app controls the write (SNAPSHOT tier): stage + atomic rename, then reference — publishArtifact().
//   - a direct native write (LIVE tier): `landArtifact()` owns freshness verification and reference creation.
// Hashing is lazy (per referenced artifact), not a repository-wide sweep after every event.

import { atomicWrite, nowIso, readRegularFile, sha256, sha256File } from '@native-ai/shared';
import type { ReadyFileArtifactRef } from '@native-ai/shared';
export type { ArtifactRef } from '@native-ai/shared';
import { WorkspaceBoundaryError, WorkspaceBridge } from './bridge.ts';

/** Public publication and transport APIs enforce the workspace boundary themselves; callers need not pre-sanitize.
 *  Resolves through the same lexical + realpath boundary as the MCP bridge, on a bridge that writes nothing. */
export async function resolvePublishPath(workspaceDir: string, relPath: string, label: string): Promise<string> {
  if (!relPath.trim()) throw new WorkspaceBoundaryError(`${label}: empty path`);
  const bridge = new WorkspaceBridge({ workspace: workspaceDir, working: workspaceDir });
  return bridge.resolveInsideWorkspace(relPath, label);
}

/** App-controlled publication (SNAPSHOT tier): atomic-write the bytes, then return a stable reference. */
export async function publishArtifact(opts: {
  artifactId: string;
  workspaceDir: string;
  workspaceId: string;
  relPath: string;
  bytes: string;
  producerAttemptId: string;
  producerAssignmentId?: string;
}): Promise<ReadyFileArtifactRef> {
  const abs = await resolvePublishPath(opts.workspaceDir, opts.relPath, 'publish artifact');
  await atomicWrite(abs, opts.bytes);
  return {
    artifactId: opts.artifactId,
    workspaceId: opts.workspaceId,
    relativePath: opts.relPath,
    revisionHash: sha256(opts.bytes),
    producerAttemptId: opts.producerAttemptId,
    producerAssignmentId: opts.producerAssignmentId,
    readiness: 'ready',
    provenance: 'controller_authored',
    accessMethod: 'controller',
    sourceTimestamp: nowIso(),
  };
}

/** Freshness check: is the artifact at `ref.relPath` still the exact revision the reference names? A false
 *  result means the producer (or a concurrent editor) changed the bytes since the reference was minted — the
 *  consumer must not silently read the new revision as if it were the referenced one. */
export async function isFresh(workspaceDir: string, ref: ReadyFileArtifactRef): Promise<boolean> {
  const abs = await resolvePublishPath(workspaceDir, ref.relativePath, 'artifact reference');
  try {
    return await sha256File(abs, 'artifact') === ref.revisionHash;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Read the bytes a reference points at, but only when they still match the referenced revision. Throws on a
 *  divergent revision rather than returning surprising bytes. */
export async function readReferenced(workspaceDir: string, ref: ReadyFileArtifactRef): Promise<string> {
  const abs = await resolvePublishPath(workspaceDir, ref.relativePath, 'artifact reference');
  const text = referencedText(await readRegularFile(abs, { label: 'artifact' }), ref);
  if (text === undefined) throw new Error(`artifact ${ref.relativePath} is not supported text`);
  return text;
}

/** Check the raw bytes against the reference (the same bytes isFresh hashes), then read them as textOf does. */
export function referencedText(raw: Uint8Array, ref: ReadyFileArtifactRef): string | undefined {
  if (sha256(raw) !== ref.revisionHash) {
    throw new StaleReferenceError(`artifact ${ref.relativePath} changed since it was referenced (${ref.revisionHash.slice(0, 12)}…)`);
  }
  return textOf(raw);
}

/** The raw bytes decoded as strict UTF-8; undefined for a file that is not text, such as a PDF. */
export function textOf(raw: Uint8Array): string | undefined {
  const text = decodeUtf8(raw);
  // A PDF container needs a native file reader even when its encoding happens to be entirely UTF-8.
  return text?.startsWith('%PDF-') ? undefined : text;
}

/** Strict UTF-8 decode; undefined for bytes a lenient decode would silently replace. A leading BOM is kept, so
 *  the text is exactly the raw bytes isFresh and referencedText check. */
function decodeUtf8(raw: Uint8Array): string | undefined {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw); } catch { return undefined; }
}

export class StaleReferenceError extends Error {}
