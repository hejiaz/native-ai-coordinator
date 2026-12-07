import type { BindingMethod } from '@native-ai/shared';

export interface ConnectionMethodManifest {
  providerId: string;
  method: BindingMethod;
  label: string;
  signInUrl: string;
}

export interface ExternalLauncher { openExternal(url: string): Promise<void> }

export interface ConnectionServiceOptions {
  providers: readonly ConnectionMethodManifest[];
  launcher: ExternalLauncher;
}

export class ConnectionService {
  private readonly providers: ReadonlyMap<string, ConnectionMethodManifest>;
  private readonly launcher: ExternalLauncher;

  constructor(options: ConnectionServiceOptions) {
    const providers = new Map<string, ConnectionMethodManifest>();
    for (const provider of options.providers) {
      if (!provider.providerId.trim() || !provider.label.trim()) {
        throw new Error('provider connection manifest identity is incomplete');
      }
      const url = validatedSignInUrl(provider.signInUrl);
      if (url.username || url.password) throw new Error(`provider sign-in URL contains credentials: ${provider.providerId}`);
      const key = connectionKey(provider.providerId, provider.method);
      if (providers.has(key)) throw new Error(`duplicate provider connection method: ${key}`);
      providers.set(key, Object.freeze({ ...provider }));
    }
    this.providers = providers;
    this.launcher = options.launcher;
  }

  async beginOnboarding(providerId: string, method: BindingMethod): Promise<{
    status: 'launched'; providerId: string; method: BindingMethod; origin: string;
  }> {
    const provider = this.providers.get(connectionKey(providerId, method));
    if (!provider) throw new Error(`provider connection method is not registered: ${providerId}/${method}`);
    const url = validatedSignInUrl(provider.signInUrl);
    await this.launcher.openExternal(url.href);
    return { status: 'launched', providerId, method, origin: url.origin };
  }
}

function validatedSignInUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('provider sign-in URL is invalid'); }
  if (url.protocol !== 'https:') throw new Error('provider sign-in URL must use HTTPS');
  return url;
}

function connectionKey(providerId: string, method: BindingMethod): string {
  return `${providerId}\0${method}`;
}
