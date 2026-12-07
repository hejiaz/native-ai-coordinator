import type { BrowserSurfaceContract } from './surface-contract.d.ts';

export const PROVIDER_CONTRACTS: readonly Readonly<{ providerId: string; contract: BrowserSurfaceContract }>[];
export function contractAt(origin: unknown): BrowserSurfaceContract | undefined;
