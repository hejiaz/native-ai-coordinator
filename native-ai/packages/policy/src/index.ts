// @native-ai/policy — capability catalog, user policy, and the deterministic eligibility intersection.
// Two SEPARATE inputs, neither of which can manufacture the other:
//   - capability.ts: the app-owned catalog of what interfaces + the connected account currently expose, with
//     three-valued operation support (fails closed on 'unknown').
//   - policy.ts: the user-owned nested policy of what is permitted/preferred, resolved by its nesting rules
//     (a disabled ancestor excludes descendants; missing is not enabled; empty effort set is ineligible).
//   - model-notes-seed.ts: the model notes a new install starts from; the user owns them after.
//   - eligibility.ts: the set intersection that runs BEFORE the router reasons, producing the
//     `eligible` catalog @native-ai/routing consumes.
//
// This package holds no provider branches and runs no inference. Depends only on @native-ai/shared.

export * from './capability.ts';
export * from './model-notes-seed.ts';
export * from './policy.ts';
export * from './eligibility.ts';
