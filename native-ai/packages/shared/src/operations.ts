import type { NativeOperation } from './types.ts';

/** What every native turn needs of its target: its session is reused, so it must reattach its exact chat. */
export const ROUTER_DISPATCH_OPERATIONS = Object.freeze([
  'attach',
  'submit',
  'observe',
  'collect',
] satisfies NativeOperation[]);

/**
 * What a worker dispatch needs of its target, the one rule planning, its brief, the send and a forward read: every
 * worker's reply is saved as a file by the coordinator, so no dispatch needs workspace write, and one that names no
 * file input never needs workspace read. Each caller states its inputs, from the turn it holds.
 */
export function requiredOperationsForWorkerDispatch(
  additional: readonly NativeOperation[] | undefined,
  inputs: 'files' | 'none',
): NativeOperation[] {
  return [...new Set([...ROUTER_DISPATCH_OPERATIONS, ...inputs === 'files' ? ['workspace_read' as const] : [], ...additional ?? []])];
}
