import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isInsideRoot, isRecord, parseStrict, readRegularFile, RefusedFileError } from '@native-ai/shared';

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_ANCESTORS = 64;
const SETTINGS_PATHS = ['.claude/settings.json', '.claude/settings.local.json'] as const;

export type ClaudeProjectConfigurationInspection =
  | { status: 'safe'; inspectedPaths: string[] }
  | { status: 'blocked'; inspectedPaths: string[]; path: string; reason: string };

/** Inspect the Claude Code settings files a turn loads natively, from the workspace up to its repository root plus
 * the user's own settings. Everything that only shapes the work (hooks, permissions, MCP servers, instructions) loads
 * exactly as when the account holder runs `claude`; only settings that move billing off the subscription login refuse
 * the turn. */
export async function inspectClaudeProjectConfiguration(
  workspaceDir: string,
  boundaryDir?: string,
  userSettingsPath = join(homedir(), '.claude', 'settings.json'),
): Promise<ClaudeProjectConfigurationInspection> {
  const workspace = resolve(workspaceDir);
  const discovered = boundaryDir
    ? { boundary: resolve(boundaryDir) }
    : await discoverProjectBoundary(workspace);
  if ('reason' in discovered) {
    return { status: 'blocked', inspectedPaths: [], path: discovered.path, reason: discovered.reason };
  }
  const boundary = discovered.boundary;
  if (!isInsideRoot(boundary, workspace, { allowRoot: true })) {
    throw new Error('Claude project configuration boundary does not contain the workspace');
  }
  const inspectedPaths: string[] = [];
  let directory = workspace;
  const inspect = async (path: string) => {
    inspectedPaths.push(path);
    const reason = await inspectCandidate(path);
    return reason ? { status: 'blocked' as const, inspectedPaths, path, reason } : undefined;
  };
  for (let depth = 0; depth < MAX_ANCESTORS; depth += 1) {
    for (const relativePath of SETTINGS_PATHS) {
      const blocked = await inspect(join(directory, relativePath));
      if (blocked) return blocked;
    }
    if (directory === boundary) return await inspect(resolve(userSettingsPath)) ?? { status: 'safe', inspectedPaths };
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return {
    status: 'blocked', inspectedPaths, path: workspace,
    reason: 'project configuration ancestry exceeds the inspection bound',
  };
}

async function discoverProjectBoundary(
  workspace: string,
): Promise<{ boundary: string } | { path: string; reason: string }> {
  let directory = workspace;
  for (let depth = 0; depth < MAX_ANCESTORS; depth += 1) {
    const marker = join(directory, '.git');
    try {
      const stat = await lstat(marker);
      if (stat.isSymbolicLink()) return { path: marker, reason: 'repository boundary marker is a symlink' };
      if (!stat.isDirectory() && !stat.isFile()) {
        return { path: marker, reason: 'repository boundary marker is not a regular file or directory' };
      }
      return { boundary: directory };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        return { path: marker, reason: `repository boundary marker is unreadable (${code ?? 'unknown error'})` };
      }
    }
    const parent = dirname(directory);
    if (parent === directory) return { boundary: workspace };
    directory = parent;
  }
  return { path: workspace, reason: 'repository boundary discovery exceeds the inspection bound' };
}

/** Environment variables that switch Claude Code from the subscription login to API billing. */
export const CLAUDE_BILLING_ENV: readonly string[] = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];
/** Settings `env` entries that select API credentials or a non-subscription backend. */
const SETTINGS_BILLING_ENV = [
  ...CLAUDE_BILLING_ENV, 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
];
/** Settings keys that make Claude Code obtain credentials other than the subscription login. */
const SETTINGS_BILLING_KEYS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport'];

async function inspectCandidate(path: string): Promise<string | undefined> {
  let raw: string;
  try {
    raw = (await readRegularFile(path, { label: 'project configuration', maxBytes: MAX_CONFIG_BYTES })).toString();
  } catch (error) {
    if (error instanceof RefusedFileError) return error.message;
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? undefined : `project configuration is unreadable (${code ?? 'unknown error'})`;
  }
  let parsed: unknown;
  try {
    parsed = parseStrict(raw);
  } catch {
    return 'project configuration is malformed JSON';
  }
  if (!isRecord(parsed)) return 'project configuration must be a JSON object';
  const key = SETTINGS_BILLING_KEYS.find((name) => Object.hasOwn(parsed, name));
  if (key) return `settings ${key} selects credentials other than the subscription login`;
  if (parsed.env === undefined) return undefined;
  if (!isRecord(parsed.env)) return 'project configuration has malformed env';
  const variable = SETTINGS_BILLING_ENV.find((name) => Object.hasOwn(parsed.env as object, name));
  return variable ? `settings env ${variable} selects API billing` : undefined;
}
