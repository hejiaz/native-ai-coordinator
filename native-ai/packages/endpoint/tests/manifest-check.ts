import { validateSurfaceContract } from '../../native-bridge/tests/surface-check.js';

import { SurfaceMetadata, v } from '@native-ai/shared';

import type { ProviderManifest } from '../src/index.ts';

/**
 * The check a provider manifest passes. The manifest ships in the build, so tests hold it to this check and nothing
 * runs it again at run time: each provider under its own id, its browser contract valid, and every surface complete,
 * honestly disclosed, and plain data.
 */
export function assertValidManifest(manifest: Readonly<Record<string, ProviderManifest>>): void {
  for (const [key, provider] of Object.entries(manifest)) {
    if (key !== provider.providerId) throw new Error(`provider manifest key mismatch: ${key}/${provider.providerId}`);
    if (provider.browserSurface) validateSurfaceContract(provider.browserSurface);
    assertPlainData(provider.browserSurface, `${key}.browserSurface`);
    assertPlainData(provider.connectionMethods, `${key}.connectionMethods`);
    for (const [surfaceId, surface] of Object.entries(provider.surfaces)) {
      const at = `${key}/${surfaceId}`;
      assertPlainData(surface, at);
      const { family: _family, cliConfig: _cliConfig, unsupportedReason: _reason, ...metadata } = surface;
      const checked = v.safeParse(SurfaceMetadata, metadata);
      if (!checked.success) {
        const field = checked.issues[0].path?.[0]?.key;
        const subject = field === 'termsStance' ? 'terms stance' :
          field === 'dataPath' ? 'data path' : 'metadata';
        const problem = subject === 'data path' ? 'invalid data path' : `${subject} is incomplete`;
        throw new Error(`provider surface ${problem}: ${at}: ${checked.issues[0].message}`);
      }
      if (surface.family !== 'unsupported' && !surface.dataPath) {
        throw new Error(`supported surface declares no data path: ${at}`);
      }
      if (surface.family === 'official_client' && !surface.cliConfig) {
        throw new Error(`official-client surface has no CLI config: ${at}`);
      }
      if (surface.family === 'unsupported' && !surface.unsupportedReason) {
        throw new Error(`unsupported surface has no reason: ${at}`);
      }
    }
  }
}

/** Manifest data is plain: a RegExp, Map or Date would not survive being read as data. CLI factories are code. */
function assertPlainData(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((child, index) => assertPlainData(child, `${path}[${index}]`));
  } else if (value !== null && typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error(`provider manifest value is not plain data: ${path}`);
    }
    for (const [key, child] of Object.entries(value)) assertPlainData(child, `${path}.${key}`);
  }
}
