import type { PermissionPolicy } from '@native-ai/policy';

const EXTERNAL_MUTATION_BOUNDARY =
  'Do not perform purchases, send messages, trades, transfers, treatment changes, application submissions, ' +
  'or destructive external operations without an exact provider-owned confirmation that the user explicitly ' +
  'approves. If no such native confirmation is available, stop before execution and report the action as blocked.';

/** Worker-facing expression of the enforced external-mutation permission boundary. */
export function externalMutationConstraints(permissions: PermissionPolicy): string[] {
  return permissions.external_mutations === 'ask' ? [EXTERNAL_MUTATION_BOUNDARY] : [];
}
