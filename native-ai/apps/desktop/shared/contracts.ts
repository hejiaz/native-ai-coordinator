/**
 * Renderer-visible desktop contract. Paths, SQL, credentials, adapter handles, and shell commands are
 * deliberately absent: the renderer addresses durable records and the main process resolves authority.
 */

export type { TaskConstraints, TaskPlanningPreferences } from '@native-ai/shared';
export * from './contracts/commands.ts';
export * from './contracts/events.ts';
export * from './contracts/reads.ts';
export * from './contracts/api.ts';
export * from './contracts/remote.ts';

import type { NativeAIAPI } from './contracts/api.ts';

declare global {
  interface Window {
    nativeAI: NativeAIAPI;
  }
}
