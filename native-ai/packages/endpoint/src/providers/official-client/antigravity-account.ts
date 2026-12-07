import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isRecord, shellWord, readOwnerOnlyFile } from '@native-ai/shared';
import type { CliAccountObservation, CliAccountProbeRunner } from './cli-configs.ts';


/** The official client's status-line metadata owns account identity and subscription tier. */
export function classifyAgyAccount(value: unknown): CliAccountObservation {
  const unknown = { status: 'unknown', billing: 'unknown', nativeAccountId: null } as const;
  if (!isRecord(value) || value.product !== 'antigravity' || typeof value.email !== 'string' ||
      !value.email.trim() || !['Google AI Pro', 'Google AI Ultra'].includes(String(value.plan_tier))) return unknown;
  return { status: 'available', billing: 'subscription_verified', nativeAccountId: value.email.trim() };
}

const UNKNOWN = { status: 'unknown', billing: 'unknown', nativeAccountId: null } as const;
export const AGY_SUBSCRIPTION_SETTINGS = { useG1Credits: false } as const;
const SUBSCRIPTION_SETTINGS = JSON.stringify(AGY_SUBSCRIPTION_SETTINGS);

/**
 * Native login remains in the official client. Print mode intentionally disables its status-line hook, so macOS's
 * terminal recorder runs one prompt-free observation. The exec shell records its own group; a watchdog and the
 * caller both terminate only that group. Nothing changes the user's HOME, trust decisions or saved settings.
 */
export async function readAgyAccount(
  bin: string, cwd: string, runner: CliAccountProbeRunner, env?: Record<string, string>,
): Promise<CliAccountObservation> {
  if (process.platform !== 'darwin') return UNKNOWN;
  const config = await runner(bin, ['--settings', SUBSCRIPTION_SETTINGS, '-p', '/config', '--output-format', 'json'],
    cwd, env, { timeoutMs: 10_000 });
  if (config.code !== 0 || config.timedOut || config.aborted) return UNKNOWN;
  let settings: unknown;
  try {
    const output = JSON.parse(config.stdout);
    settings = output.command?.name === 'config' && output.num_turns === 0 ? output.command.data?.config : undefined;
  } catch { return UNKNOWN; }
  // The native settings owner must report the ordinary subscription path, with no custom provider or paid overage.
  if (!isRecord(settings) || settings.gcp !== null || settings.customModelsConfig !== null ||
      settings.modelProvider !== '' || settings.useG1Credits !== false) return UNKNOWN;
  const dir = await mkdtemp(join(tmpdir(), 'native-ai-agy-account-'));
  const identity = join(dir, 'identity.json');
  const owner = join(dir, 'owner');
  // Native status metadata is a documented public payload, not a credential file. Keep it briefly in this private
  // directory, whole, and return only identity/tier. Base macOS utilities also work in the fused packaged app.
  const command = `umask 077; /bin/cat > ${shellWord(identity)}`;
  // script gives its child a separate process group; its shell proves it is the group leader before exec.
  // The watchdog also bounds a late startup, including a caller timeout before the owner file is available.
  const wrapper = `test -d "$1" || exit 1\n` +
    `group=$(/bin/ps -o pgid= -p $$)\n` +
    `test "$(echo "$group" | tr -d ' ')" = "$$" || exit 1\n` +
    `printf '%s\\n' "$$" > "$1/owner" || exit 1\n` +
    `(trap '' TERM; sleep 8; kill -TERM -$$ 2>/dev/null; sleep 1; kill -KILL -$$ 2>/dev/null) &\n` +
    `shift; exec "$@"`;
  try {
    const help = await runner(bin, ['--help'], cwd, env, { timeoutMs: 10_000 });
    if (help.code !== 0 || !(help.stdout + help.stderr).includes('--settings')) return UNKNOWN;
    // Node's stdin pipe is a socket on macOS; script rejects tcgetattr on it. Supply /dev/null explicitly.
    const run = await runner('/bin/sh', ['-c', 'exec /usr/bin/script "$@" </dev/null', 'agy-terminal',
      '-q', '/dev/null', '/bin/sh', '-c', wrapper, 'agy-account', dir,
      bin, '--settings', JSON.stringify({ ...AGY_SUBSCRIPTION_SETTINGS, statusLine: { type: 'command', enabled: true, command } })],
    cwd, env, { timeoutMs: 10_000 });
    if (run.aborted) return UNKNOWN;
    const metadata = await readOwnerOnlyFile(identity, 'utf8');
    const observed: unknown = JSON.parse(metadata);
    if (!isRecord(observed) || !['idle', 'initializing'].includes(String(observed.agent_state))) return UNKNOWN;
    return classifyAgyAccount(observed);
  } catch {
    return UNKNOWN;
  } finally {
    try {
      const pid = (await readFile(owner, 'utf8')).trim();
      if (/^[1-9][0-9]*$/.test(pid) && Number.isSafeInteger(Number(pid))) {
        const signal = (value: NodeJS.Signals) => {
          try { process.kill(-Number(pid), value); } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
          }
        };
        signal('SIGTERM');
        await new Promise((resolve) => setTimeout(resolve, 100));
        signal('SIGKILL');
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
