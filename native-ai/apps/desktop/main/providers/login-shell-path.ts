import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';

import { minimalChildEnvironment } from '@native-ai/shared';

const PATH_MARKER = '__native_ai_login_path__';

/** PATH as the user's login shell sets it, or undefined when the shell cannot say. */
export function readLoginShellPath(shell = process.env.SHELL): Promise<string | undefined> {
  return new Promise((resolve) => {
    const program = shell && isAbsolute(shell) ? shell : '/bin/zsh';
    // Profile scripts may print; only the text after the marker is the PATH.
    const script = `printf '%s%s' '${PATH_MARKER}' "$PATH"`;
    execFile(program, ['-lc', script], { timeout: 5_000, maxBuffer: 64 * 1024 }, (error, stdout) => {
      const index = error ? -1 : stdout.lastIndexOf(PATH_MARKER);
      resolve(index >= 0 ? stdout.slice(index + PATH_MARKER.length).trim() || undefined : undefined);
    });
  });
}

let resolved: Promise<string | undefined> | undefined;

/**
 * The login shell's PATH, read once per launch. A packaged app launched from Finder inherits only launchd's PATH, which
 * holds neither npm-installed clients nor the `node` they run with; detection and every utility child use this one.
 */
export function loginShellPath(): Promise<string | undefined> {
  return resolved ??= readLoginShellPath();
}

/** The utility's environment: the minimal inherited one, its data directory, and the login shell's PATH when known. */
export function utilityEnvironment(
  inherited: Readonly<Record<string, string | undefined>>,
  userDataDir: string,
  path: string | undefined,
): Record<string, string> {
  return minimalChildEnvironment(inherited, { NATIVE_AI_USER_DATA_DIR: userDataDir, ...(path ? { PATH: path } : {}) });
}
