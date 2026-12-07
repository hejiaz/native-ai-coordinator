// The two-tier byte movement itself. One implementation of "get the source to the session"
// and "get the artifact back onto disk", parameterised by tier — NOT reimplemented per provider.
//
// LIVE tier:     the session reaches current files itself (folder mount or bridge) and writes the artifact
//                back. presentSource() names its own files by path; landArtifact() verifies the native-written file.
// SNAPSHOT tier: the coordinator moves bytes. presentSource() attaches the designated source to the message (for a
//                surface with no file system); landArtifact() persists the reply as the artifact with an atomic write.

import type { Dirent } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { join } from 'node:path';

import {
  atomicWrite, nowIso, openRegularFile, readRegularFile, RefusedFileError, sha256, sha256Handle,
} from '@native-ai/shared';
import type { Provenance, ReadyFileArtifactRef } from '@native-ai/shared';
import { TIER_PROVENANCE, type Tier } from './tiers.ts';
import { referencedText, resolvePublishPath, textOf } from './publish.ts';

export interface LandResult {
  provenance: Provenance;
  artifact?: ReadyFileArtifactRef;
  /** Why an attempt did not land as its tier requires. Diagnostic only; never a substitute for provenance. */
  reason?: string;
}

/** A resolved source location for this read, never another persisted artifact or execution directory. */
export type LocatedFileArtifact = ReadyFileArtifactRef & { sourceRoot: string };

export const SNAPSHOT_MAX_ARTIFACTS = 32;
const SNAPSHOT_MAX_ARTIFACT_BYTES = 1024 * 1024;
const SNAPSHOT_MAX_TOTAL_BYTES = 4 * 1024 * 1024;

export class SnapshotInputLimitError extends Error {}

/**
 * Filesystem timestamp slack. Some filesystems store 1-second-granularity mtimes, so a file written
 * immediately after the attempt started can report a timestamp up to a second BEFORE the mark. The window is
 * deliberately tiny: it tolerates timestamp granularity, not a stale artifact from a previous attempt.
 */
export const FRESHNESS_TOLERANCE_MS = 1000;

/**
 * Mark the start of an attempt window. Call this BEFORE dispatching the turn and pass the value to
 * `landArtifact` so a live-tier file can be proven to have been written by THIS attempt rather than being a
 * leftover from an earlier one (or a file the controller itself produced).
 */
export function startAttemptWindow(): number {
  return Date.now();
}

/**
 * The regular files under `folderRel` changed at or after `sinceMs` (within the timestamp slack), as workspace-relative
 * paths in path order: what a turn wrote there. Links and other entries are skipped, never followed; a missing folder
 * holds no files.
 */
export async function filesChangedSince(
  workspaceDir: string, folderRel: string, sinceMs: number,
): Promise<string[]> {
  const root = await resolvePublishPath(workspaceDir, folderRel, 'changed files folder');
  const paths: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    let entries: Dirent[];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))) {
      const path = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(join(dir, entry.name), path);
        continue;
      }
      if (!entry.isFile()) continue;
      const st = await lstat(join(dir, entry.name));
      if (Math.max(st.mtimeMs, st.ctimeMs) < sinceMs - FRESHNESS_TOLERANCE_MS) continue;
      paths.push(path);
    }
  };
  if (Number.isFinite(sinceMs)) await walk(root, folderRel);
  return paths;
}

/**
 * Whether presentSource hands `file` inline to a session on `tier` working in `workspaceDir`: every file on the snapshot
 * tier, and on the live tier a file from another checkout, whose path names no file of the session's own.
 */
export function handedInline(tier: Tier, workspaceDir: string, file: { sourceRoot: string }): boolean {
  return tier === 'snapshot' || file.sourceRoot !== workspaceDir;
}

/** A file a turn hands its session attached to its message: its text, under `name`, read from `relativePath`. */
export interface TurnAttachment {
  name: string;
  relativePath: string;
  text: string;
}

/** A turn's message text and the files attached to it (presentSource). */
export interface PresentedSource {
  text: string;
  attachments: TurnAttachment[];
}

/**
 * Present the task source to the session according to tier.
 *  - SNAPSHOT: every resolved, revision-pinned text artifact, read from its producer checkout, is attached to the
 *    message whole; the message never holds a file's contents. After `body`, one sentence names each attached file by
 *    its path and the name it is attached under. The harness pinned its revision, so the turn names none.
 *    Unsupported required files fail the whole presentation; naming a file does not mean it was delivered.
 *  - LIVE: files in the execution checkout remain native file references; a file from another checkout, which the
 *    session cannot open, follows the message inline under its path (a coding client takes no attachment).
 *  - With no file to hand over: `body` unchanged.
 *  - An artifact whose exact revision (`artifactId@revisionHash`) is in `received` is named as sent earlier, not sent
 *    again: an earlier turn of this conversation already holds those bytes.
 *  - A planner turn, given the `headings` its brief names its files by, names each file by its heading right after
 *    the brief, which says what each is; a file the conversation already received is left out.
 */
export async function presentSource(opts: {
  tier: Tier;
  workspaceDir: string;
  body: string;
  artifacts?: readonly LocatedFileArtifact[];
  received?: ReadonlySet<string>;
  headings?: Readonly<Record<string, string>>;
}): Promise<PresentedSource> {
  const { tier, workspaceDir, body, artifacts = [], received, headings } = opts;
  const snapshots = artifacts.filter((artifact) => handedInline(tier, workspaceDir, artifact));
  if (snapshots.length === 0) return { text: body, attachments: [] };
  if (snapshots.length > SNAPSHOT_MAX_ARTIFACTS) {
    throw new SnapshotInputLimitError(
      `snapshot input exceeds ${SNAPSHOT_MAX_ARTIFACTS} artifacts; narrow or split the artifact set`,
    );
  }
  const sent: string[] = [];
  const handed: { heading: string; relativePath: string; text: string }[] = [];
  let totalBytes = 0;
  for (const artifact of snapshots) {
    const absolute = await resolvePublishPath(artifact.sourceRoot, artifact.relativePath, 'artifact reference');
    if (receivedEarlier(received, artifact)) {
      sent.push(artifact.relativePath);
      continue;
    }
    const bytes = referencedText(await snapshotInput(absolute, artifact.relativePath), artifact);
    if (bytes === undefined) {
      throw new SnapshotInputLimitError(`${artifact.relativePath} is not text; this input needs a native file reader. ` +
        'Select its text report explicitly or use a session that can read the original file.');
    }
    totalBytes += Buffer.byteLength(bytes, 'utf8');
    if (totalBytes > SNAPSHOT_MAX_TOTAL_BYTES) {
      throw new SnapshotInputLimitError('snapshot input exceeds 4 MiB total; narrow or split the artifacts');
    }
    handed.push({ heading: headings?.[artifact.artifactId] ?? artifact.relativePath,
      relativePath: artifact.relativePath, text: bytes });
  }
  const earlier = sent.length ? [`Sent earlier in this chat, unchanged: ${sent.join(', ')}.`] : [];
  if (tier === 'live') {
    const inlined = handed.map(({ heading, text }) =>
      `--- ${heading} ---\n${text}${text.endsWith('\n') ? '' : '\n'}--- end ---`);
    return { attachments: [], text: [body, ...earlier,
      ...inlined.length ? [`The files you are given follow in full.\n${inlined.join('\n')}`] : []].join('\n\n') };
  }
  const names = attachmentNames(handed.map(({ relativePath }) => relativePath));
  const attachments = handed.map(({ relativePath, text }, index) => ({ name: names[index]!, relativePath, text }));
  const named = handed.map(({ heading, relativePath }, index) => {
    const { name } = attachments[index]!;
    return `- ${heading} (${name === relativePath ? 'attached' : `attached as ${name}`})`;
  });
  // A planner's brief says what each file is; a worker's turn says only that its files are attached.
  const lead = headings ? 'Attached to this message:' : 'The files you are given are attached to this message:';
  return { attachments, text: [body, ...headings ? [] : earlier,
    ...named.length ? [`${lead}\n${named.join('\n')}`] : []].join('\n\n') };
}

/** The longest file name a page takes a file by. */
const MAX_ATTACHMENT_NAME_LENGTH = 255;

/** The longest extension a numbered attachment name keeps; a longer one is left out, so the number always fits. */
const MAX_KEPT_EXTENSION_LENGTH = 32;

/**
 * The names the files at `paths` are attached under, one each, in order, no two alike and none longer than a file
 * name may be: a file's own name, or, where another file of the turn has the same one, its whole path with each '/'
 * as '__'; a name another file already took, or one too long, is the file's own name numbered.
 */
export function attachmentNames(paths: readonly string[]): string[] {
  const base = (path: string) => path.slice(path.lastIndexOf('/') + 1);
  const taken = new Set<string>();
  return paths.map((path) => {
    const own = base(path);
    const shared = paths.some((other) => other !== path && base(other) === own);
    const preferred = shared ? path.replaceAll('/', '__') : own;
    let name = preferred;
    for (let count = 2; taken.has(name) || name.length > MAX_ATTACHMENT_NAME_LENGTH; count += 1) {
      const dot = own.lastIndexOf('.');
      const [stem, extension] = dot > 0 && own.length - dot <= MAX_KEPT_EXTENSION_LENGTH
        ? [own.slice(0, dot), own.slice(dot)] : [own, ''];
      const suffix = `-${count}${extension}`;
      name = `${stem.slice(0, MAX_ATTACHMENT_NAME_LENGTH - suffix.length)}${suffix}`;
    }
    taken.add(name);
    return name;
  });
}

/**
 * Whether presentSource leaves `file` out of a turn as received earlier: its exact revision is in `received`, the
 * `artifactId@revisionHash` of each file an earlier turn of the conversation carried.
 */
export function receivedEarlier(
  received: ReadonlySet<string> | undefined, file: { artifactId: string; revisionHash: string },
): boolean {
  return received?.has(`${file.artifactId}@${file.revisionHash}`) ?? false;
}

/**
 * Whether presentSource can inline `file`, read from its source checkout, on its own: a text file within the per-file
 * bound. Whether a turn's files fit together, by their count and their total, is presentSource's to say as it
 * composes them.
 */
export async function inlinesAlone(file: { sourceRoot: string; relativePath: string }): Promise<boolean> {
  try {
    const absolute = await resolvePublishPath(file.sourceRoot, file.relativePath, 'artifact reference');
    return textOf(await snapshotInput(absolute, file.relativePath)) !== undefined;
  } catch (error) {
    if (error instanceof RefusedFileError) return false;
    throw error;
  }
}

/** The bytes of a snapshot input at `absolute`, refused past the per-file bound. */
function snapshotInput(absolute: string, relativePath: string): Promise<Buffer> {
  return readRegularFile(absolute, { maxBytes: SNAPSHOT_MAX_ARTIFACT_BYTES, label: `snapshot input ${relativePath}` });
}

/**
 * Lands a file the product exported outside the workspace (a browser's download: a report's PDF, a document a reply
 * wrote) at `outRel`, preserving the exact bytes and native-export provenance. The source is removed only after the
 * file is written. A relative path, a link, a non-regular file, or a PDF whose bytes are not a PDF are refused and
 * left where they are.
 */
export async function moveExportedFile(opts: {
  workspaceDir: string; source: string; outRel: string; workspaceId: string; artifactId: string;
  producerAttemptId: string; producerAssignmentId?: string;
}): Promise<ReadyFileArtifactRef> {
  const { workspaceDir, source, outRel } = opts;
  if (!isAbsolute(source)) throw new RefusedFileError('exported file is not an absolute path');
  const bytes = await readRegularFile(source, { label: 'exported file' });
  if (/\.pdf$/i.test(source) && !bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    throw new RefusedFileError('exported file is not a PDF');
  }
  await atomicWrite(await resolvePublishPath(workspaceDir, outRel, 'exported file path'), bytes);
  await rm(source);
  return readyArtifact(opts, sha256(bytes), 'snapshot');
}

/**
 * Land a completed turn's artifact onto disk according to tier, returning explicit provenance.
 *  - LIVE: the session wrote the file itself (folder or bridge). Verify it is a regular file (never a
 *    link or a FIFO), AND was written inside THIS attempt's window; that is `native_write`. Existence alone proves
 *    nothing: a file left by an earlier attempt (or seeded by the controller) would otherwise be reported as
 *    a native write the session never made. The caller therefore MUST supply the attempt mark
 *    (`attemptStartedAtMs`, taken with `startAttemptWindow()` BEFORE dispatch); without it freshness is
 *    unprovable and the result is `unknown` — fail closed, not a fabricated pass.
 *  - SNAPSHOT: the reply the surface gave is the artifact; persist exactly its bytes with an atomic write; that is
 *    `native_export_to_local`. The coordinator writes these bytes itself during the call, so they are fresh by
 *    construction.
 * Anything that does not satisfy its tier returns `{ provenance: 'unknown' }` — never a fabricated pass.
 */
export async function landArtifact(opts: {
  tier: Tier;
  workspaceDir: string;
  workspaceId: string;
  artifactId: string;
  producerAttemptId: string;
  producerAssignmentId?: string;
  outRel: string;
  /** The surface's reply, which is the artifact on the snapshot tier. */
  reply?: string;
  /** Epoch ms marking the start of this attempt (see `startAttemptWindow()`). Required for the live tier. */
  attemptStartedAtMs?: number;
}): Promise<LandResult> {
  const { tier, workspaceDir, outRel, reply, attemptStartedAtMs } = opts;
  // Guard the transport API itself. Callers are not assumed to have passed through WorkspaceBridge first;
  // both native reads and controller-authored snapshot writes must remain inside the authorized workspace.
  const abs = await resolvePublishPath(workspaceDir, outRel, 'artifact path');

  if (tier === 'snapshot') {
    if (reply === undefined) return { provenance: 'unknown', reason: 'snapshot tier: no reply supplied' };
    await atomicWrite(abs, reply);
    return { provenance: TIER_PROVENANCE.snapshot, artifact: readyArtifact(opts, sha256(reply), 'snapshot') };
  }

  if (attemptStartedAtMs === undefined || !Number.isFinite(attemptStartedAtMs)) {
    return {
      provenance: 'unknown',
      reason: 'live tier: no attempt window supplied (attemptStartedAtMs); native-write freshness unprovable',
    };
  }
  const label = `live tier: ${outRel}`;
  let handle: Awaited<ReturnType<typeof openRegularFile>> | undefined;
  try {
    handle = await openRegularFile(abs, { label });
    const st = await handle.stat();
    // ctime as well as mtime: a rename-into-place (atomic write by the native side) moves ctime, and an
    // artifact whose mtime was preserved from a copy still gets a current ctime.
    const changedMs = Math.max(st.mtimeMs, st.ctimeMs);
    if (changedMs < attemptStartedAtMs - FRESHNESS_TOLERANCE_MS) {
      return {
        provenance: 'unknown',
        reason:
          `${label} predates this attempt (changed ${new Date(changedMs).toISOString()}, ` +
          `attempt started ${new Date(attemptStartedAtMs).toISOString()}); not a native write by this attempt`,
      };
    }
    // The revision is the raw bytes', so a file that is not text, such as an exported PDF, lands as it is.
    return { provenance: TIER_PROVENANCE.live, artifact: readyArtifact(opts, await sha256Handle(handle), 'live') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { provenance: 'unknown', reason: `${label} does not exist` };
    }
    if (error instanceof RefusedFileError) return { provenance: 'unknown', reason: error.message };
    throw error;
  } finally {
    await handle?.close();
  }
}

function readyArtifact(
  opts: {
    artifactId: string;
    workspaceId: string;
    producerAttemptId: string;
    producerAssignmentId?: string;
    outRel: string;
  },
  revisionHash: string,
  tier: Tier,
): ReadyFileArtifactRef {
  return {
    artifactId: opts.artifactId,
    workspaceId: opts.workspaceId,
    relativePath: opts.outRel,
    revisionHash,
    producerAttemptId: opts.producerAttemptId,
    producerAssignmentId: opts.producerAssignmentId,
    readiness: 'ready',
    provenance: TIER_PROVENANCE[tier],
    accessMethod: tier,
    sourceTimestamp: nowIso(),
  };
}
