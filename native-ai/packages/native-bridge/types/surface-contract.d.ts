import type { BrowserModeMetadata } from '@native-ai/shared';
import type {
  BrowserControlTarget,
  BrowserRunObjects,
  BrowserReportDescriptor,
  BrowserDocumentDescriptor,
  BrowserSurfaceControls,
  BrowserSurfaceProfile,
} from './surface-profile.d.ts';

/** What one native mode changes in its provider's contract. */
export interface BrowserSurfaceMode extends BrowserModeMetadata {
  /** Provider-owned controls this mode shows after submit and needs activated before its run starts. */
  confirmAfterSubmit?: readonly BrowserControlTarget[];
  /** The run a confirmation starts, read by its own objects; declared with confirmAfterSubmit alone. */
  run?: BrowserRunObjects;
  report?: BrowserReportDescriptor;
  document?: BrowserDocumentDescriptor;
  /** A chat in this mode takes one turn: a next turn there would start, replace or interrupt its run. */
  oneTurn?: true;
}

/** A provider's one browser surface declaration; a runtime profile is resolved from it per browser profile and mode. */
export interface BrowserSurfaceContract extends Omit<BrowserSurfaceProfile, 'browserProfileId' | 'controls'> {
  controls: Omit<BrowserSurfaceControls, 'confirmAfterSubmit' | 'run' | 'report'>;
  modes: Readonly<Record<string, BrowserSurfaceMode>>;
}

export function resolveSurfaceProfile(
  contract: BrowserSurfaceContract,
  input: { browserProfileId: string; nativeModeId: string; offeredModelNames?: readonly string[] },
): BrowserSurfaceProfile;
export function effortIds(contract: BrowserSurfaceContract): string[];
