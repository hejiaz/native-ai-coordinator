import type { CommandName } from './commands.ts';
import type { ReadName } from './reads.ts';

/**
 * Remote control ("Drive tasks") scope. A paired phone reaches the desktop only through
 * `tailscale serve` on the owner's tailnet, and only these command/read names cross that boundary.
 * Setup, policy, grants, exports, deletion, jobs, and remote-control configuration stay desktop-only.
 */
export const REMOTE_COMMANDS = Object.freeze([
  'create_task',
  'add_instruction',
  'send_session_input',
  'pause_task',
  'resume_task',
  'stop_task',
  'decide_approval',
  'refresh_subscription_resource',
] as const satisfies readonly CommandName[]);

/** `approvals` is required so a remote decision can carry the exact approval revision and digest. */
export const REMOTE_READS = Object.freeze([
  'bootstrap',
  'task',
  'activity',
  'usage',
  'subscription_resources',
  'session',
  'approvals',
] as const satisfies readonly ReadName[]);

export type RemoteCommandName = typeof REMOTE_COMMANDS[number];
export type RemoteReadName = typeof REMOTE_READS[number];

export function isRemoteCommand(name: string): name is RemoteCommandName {
  return (REMOTE_COMMANDS as readonly string[]).includes(name);
}

export function isRemoteRead(name: string): name is RemoteReadName {
  return (REMOTE_READS as readonly string[]).includes(name);
}

export const REMOTE_ROUTES = Object.freeze({
  command: '/api/command',
  read: '/api/read',
  events: '/api/events',
  pair: '/api/pair',
  session: '/api/session',
});

export const REMOTE_CSRF_HEADER = 'x-native-ai-csrf';
/** `__Host-` binds the cookie to the exact host, `Secure`, and `Path=/`, with no Domain attribute. */
export const REMOTE_DEVICE_COOKIE = '__Host-native-ai-device';
export const REMOTE_MAX_BODY_BYTES = 256 * 1024;
export const REMOTE_MAX_DEVICES = 16;
export const REMOTE_DEFAULT_PORT = 47_615;

/** The letters and digits a pairing code draws on: none of 0, 1, I or O, which read alike. */
export const PAIRING_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const PAIRING_CODE_LENGTH = 10;
export const PAIRING_CODE_PATTERN = new RegExp(`^[${PAIRING_CODE_ALPHABET}]{${PAIRING_CODE_LENGTH}}$`, 'u');

/** The one private HTTPS route, shared by execution and diagnostic text. */
export function remoteServeArguments(port: number): string[] {
  return ['serve', '--bg', '--https=443', '--set-path=/', `http://127.0.0.1:${port}`];
}

export function remoteServeCommand(port: number): string {
  return `tailscale ${remoteServeArguments(port).join(' ')}`;
}
