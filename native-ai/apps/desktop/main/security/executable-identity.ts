import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { canonicalExecutable, sha256File } from '@native-ai/shared';

export interface ExecutableIdentity {
  path: string;
  sha256: string;
}

/** The team whose valid code signature a file carries, or undefined for an unsigned or invalidly signed file. */
export type SigningTeam = (path: string) => Promise<string | undefined>;

/** Resolves and hashes a regular executable through a no-follow file handle. */
export async function resolveExecutableIdentity(selectedPath: string): Promise<ExecutableIdentity> {
  const path = await canonicalExecutable(selectedPath, 'selected executable');
  return { path, sha256: await sha256File(path, 'selected executable') };
}

/**
 * The pinned executable's path, once the file there is the one pinned, or a changed file `follows` accepts as the same
 * program (an official client's own signed update, see `clientUpdate`).
 */
export async function verifyExecutableIdentity(
  expected: ExecutableIdentity,
  follows: (path: string) => Promise<boolean> = async () => false,
): Promise<string> {
  const current = await resolveExecutableIdentity(expected.path);
  if (current.path !== expected.path) throw new Error('executable identity changed');
  if (current.sha256 !== expected.sha256 && !await follows(current.path)) {
    throw new Error('executable hash changed; explicit reconfiguration is required');
  }
  return current.path;
}

/**
 * An official client's own update in place: the file at its pinned path still validly signed by the team the pin
 * recorded (owner, 2026-12-02: agy updates itself about daily). A pin with no team follows nothing.
 */
export function clientUpdate(teamId: string | undefined, signingTeam: SigningTeam): (path: string) => Promise<boolean> {
  return async (path) => teamId !== undefined && await signingTeam(path) === teamId;
}

/** The signing team `codesign -dv` names, if any: a platform binary's "not set" is none. */
export function signingTeamOf(description: string): string | undefined {
  const team = /^TeamIdentifier=(.+)$/m.exec(description)?.[1]?.trim();
  return team && team !== 'not set' ? team : undefined;
}

/** Runs `codesign` with these arguments; rejects where it exits other than 0. */
export type Codesign = (args: string[]) => Promise<{ stderr: string }>;

/** The team of a file's code signature, once `codesign` finds the signature valid; none for any failure. */
export function codesignTeamWith(codesign: Codesign): SigningTeam {
  return async (path) => {
    try {
      // A self-signed certificate may name any team; Apple's chain (Developer ID) is what says the team signed it.
      await codesign(['--verify', '--strict', '-R=anchor apple generic', path]);
      const { stderr } = await codesign(['-dv', path]);
      return signingTeamOf(stderr);
    } catch {
      return undefined;
    }
  };
}

const run = promisify(execFile);
export const codesignTeam = codesignTeamWith((args) => run('/usr/bin/codesign', args));
