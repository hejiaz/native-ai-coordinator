import type { BrowserAccountIdentityDescriptor, BrowserSurfaceProfile } from '../types/surface-profile.d.ts';
import type { BrowserSurfaceContract } from '../types/surface-contract.d.ts';

export function validateSurfaceContract<T extends BrowserSurfaceContract>(input: T): T;
export function validateSurfaceProfile(input: unknown, grant?: unknown): BrowserSurfaceProfile;
export function validateAccountIdentityDescriptor(input: unknown, label?: string): BrowserAccountIdentityDescriptor;
