import { isAbsolute } from 'node:path';

import { resolveContained } from '@native-ai/shared';

export const DEFAULT_APP_ORIGIN = 'app://native-ai';

export interface BrowserWindowSecurityPolicy {
  webPreferences: Readonly<{
    preload: string;
    contextIsolation: true;
    sandbox: true;
    nodeIntegration: false;
    nodeIntegrationInWorker: false;
    webviewTag: false;
    webSecurity: true;
    allowRunningInsecureContent: false;
    experimentalFeatures: false;
    devTools: boolean;
  }>;
}

/** Values for Electron's BrowserWindow constructor; the Electron entry point spreads them into the window's options. */
export function buildBrowserWindowSecurityPolicy(
  preload: string,
  options: { development?: boolean } = {},
): Readonly<BrowserWindowSecurityPolicy> {
  if (!isAbsolute(preload)) throw new TypeError('preload path must be absolute');
  const webPreferences = Object.freeze({
    preload,
    contextIsolation: true as const,
    sandbox: true as const,
    nodeIntegration: false as const,
    nodeIntegrationInWorker: false as const,
    webviewTag: false as const,
    webSecurity: true as const,
    allowRunningInsecureContent: false as const,
    experimentalFeatures: false as const,
    devTools: options.development === true,
  });
  return Object.freeze({ webPreferences });
}

/** Static policy for the app-owned renderer. Remote/generated content is never a script or frame source. */
export function buildContentSecurityPolicy(): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

export type NavigationDecision = 'allow' | 'deny';

export function decideNavigation(candidateUrl: string, appOrigin = DEFAULT_APP_ORIGIN): NavigationDecision {
  try {
    const candidate = new URL(candidateUrl);
    const trusted = new URL(appOrigin);
    if (candidate.username || candidate.password) return 'deny';
    return candidate.protocol === trusted.protocol && candidate.host === trusted.host ? 'allow' : 'deny';
  } catch {
    return 'deny';
  }
}

/**
 * The real path of the file an app:// request names in `rendererRoot`, or undefined when the request is for another
 * host, malformed, or resolves (following links) to the root itself or outside it.
 */
export async function appAssetPath(rendererRoot: string, requestUrl: string): Promise<string | undefined> {
  const url = new URL(requestUrl);
  if (url.host !== new URL(DEFAULT_APP_ORIGIN).host) return undefined;
  try {
    return await resolveContained(rendererRoot, decodeURIComponent(url.pathname).replace(/^\/+/u, ''));
  } catch {
    return undefined;
  }
}

export function decidePopup(_candidateUrl: string): Readonly<{ action: 'deny' }> {
  return POPUP_DENIED;
}

/** The app grants no ambient Chromium permission. A feature that needs one must add an explicit, tested broker. */
export function decidePermission(_permission: string): false {
  return false;
}

const POPUP_DENIED = Object.freeze({ action: 'deny' as const });

