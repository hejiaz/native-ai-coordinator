import { SchemaError } from '@native-ai/shared';

export class BridgeProtocolError extends SchemaError {}
export class BridgeAuthenticationError extends BridgeProtocolError {}

/** Why a browser account cannot be reached: no host serves its browser profile, so nothing about the account was seen. */
export const BRIDGE_HOST_UNREACHABLE = 'The Chrome extension is not connected to the app.';
export class BridgeHostUnreachableError extends BridgeProtocolError {
  constructor() { super(BRIDGE_HOST_UNREACHABLE); }
}

/**
 * Why a browser profile's extension is refused while it reloads: it said hello running another build than the one the
 * app installed where Chrome loads it, and the host asked it to reload into that one.
 */
export const BRIDGE_EXTENSION_RELOADING = 'The Chrome extension is reloading into the build this app installed.';
export class BridgeExtensionReloadingError extends BridgeProtocolError {
  constructor() { super(BRIDGE_EXTENSION_RELOADING); }
}

/**
 * Why a browser profile's extension stays refused: its running build does not match the app, and an automatic reload
 * is unavailable or has already been attempted. The mismatch does not identify its cause.
 */
export const BRIDGE_EXTENSION_RELOAD =
  'The Chrome extension\'s running build does not match this app. The connection remains blocked until the installed ' +
  'build is running.';
export class BridgeExtensionReloadError extends BridgeProtocolError {
  constructor() { super(BRIDGE_EXTENSION_RELOAD); }
}
