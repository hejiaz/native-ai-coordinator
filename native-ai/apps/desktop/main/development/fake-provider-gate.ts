import { accountSurfaceId, catalogTargetId, type ResolvedTarget } from '@native-ai/shared';

// The launch gate and the fake target's identity. Always bundled; the fake adapter itself is loaded only when enabled.

export const FAKE_PROVIDER_LABEL = 'FAKE PROVIDER — DEVELOPMENT ONLY' as const;
export const FAKE_PROVIDER_FLAG = '--enable-fake-provider' as const;

export interface FakeProviderBuildState {
  /** Set by the desktop build configuration, never by an IPC message. */
  buildFlavor: 'development' | 'production';
  /** Electron's app.isPackaged value. */
  isPackaged: boolean;
  /** Process launch arguments, owned by the main process. */
  argv: readonly string[];
}

export type FakeProviderStatus =
  | { enabled: true; label: typeof FAKE_PROVIDER_LABEL }
  | { enabled: false };

export function fakeProviderStatus(state: FakeProviderBuildState): FakeProviderStatus {
  const enabled = state.buildFlavor === 'development' &&
    !state.isPackaged &&
    state.argv.includes(FAKE_PROVIDER_FLAG);
  return enabled ? { enabled: true, label: FAKE_PROVIDER_LABEL } : { enabled: false };
}

export const FAKE_DEVELOPMENT_KEY = Object.freeze({
  providerId: 'fake-development',
  accountBindingId: 'fake-development-account',
  nativeModeId: 'work',
  modelId: 'fake-model',
  effortId: 'provider_default',
} as const satisfies ResolvedTarget['key']);

const FAKE_SURFACE_ID = accountSurfaceId(FAKE_DEVELOPMENT_KEY.accountBindingId,
  `${FAKE_DEVELOPMENT_KEY.providerId}/${FAKE_DEVELOPMENT_KEY.nativeModeId}/${FAKE_DEVELOPMENT_KEY.modelId}`);

export const FAKE_DEVELOPMENT_TARGET: ResolvedTarget = Object.freeze({
  targetId: catalogTargetId(FAKE_SURFACE_ID, FAKE_DEVELOPMENT_KEY.effortId),
  surfaceId: FAKE_SURFACE_ID,
  key: FAKE_DEVELOPMENT_KEY,
});
