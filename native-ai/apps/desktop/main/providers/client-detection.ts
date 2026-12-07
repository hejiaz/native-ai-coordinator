import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

import { PROVIDER_MANIFEST } from '@native-ai/endpoint/manifest';
import { canonicalExecutable } from '@native-ai/shared';

import { loginShellPath } from './login-shell-path.ts';

export interface ClientDetectionEnvironment {
  home: string;
  /** PATH as the user's login shell sets it, the one the utility and its children run with. */
  loginShellPath(): Promise<string | undefined>;
  isExecutableFile(path: string): Promise<boolean>;
}

/**
 * Where official-client installers put their executables when the login shell does not say; last, the folder of the
 * Codex the ChatGPT app bundles for itself, used only where no published client is installed.
 */
const STANDARD_DIRECTORIES = (home: string): string[] => [
  join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', join(home, '.npm-global', 'bin'),
  join(home, '.bun', 'bin'), '/Applications/ChatGPT.app/Contents/Resources',
];

/**
 * Finds the installed official client for one provider by its executable name: on the login-shell PATH, then in the
 * standard install directories. Selection only; the caller still verifies the executable identity and observes the
 * signed-in account before anything is bound.
 */
export async function detectOfficialClient(
  providerId: string,
  environment: ClientDetectionEnvironment = defaultClientDetectionEnvironment(),
): Promise<string | undefined> {
  const name = Object.hasOwn(PROVIDER_MANIFEST, providerId)
    ? PROVIDER_MANIFEST[providerId]!.codingBinDefault : undefined;
  if (!name) return undefined;
  const shellPath = await environment.loginShellPath().catch(() => undefined);
  const directories = [
    ...(shellPath ?? '').split(delimiter).filter((directory) => isAbsolute(directory)),
    ...STANDARD_DIRECTORIES(environment.home),
  ];
  const candidates = [...new Set(directories.map((directory) => join(directory, name)))];
  for (const candidate of candidates) {
    if (await environment.isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

export function defaultClientDetectionEnvironment(): ClientDetectionEnvironment {
  return {
    home: homedir(),
    loginShellPath,
    isExecutableFile: (path) => canonicalExecutable(path).then(() => true, () => false),
  };
}
