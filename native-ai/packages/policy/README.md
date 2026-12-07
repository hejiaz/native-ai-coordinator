# @native-ai/policy

User policy, the catalog entry schema, and the deterministic eligibility intersection. Two **separate** inputs —
the targets a connected account offers and a user-owned nested policy — and neither can manufacture the other. No
provider branches, no inference; the whole package is ordinary deterministic filtering.

```text
Eligible = targets the connected accounts offer   (derived, never stored)
         ∩ global user policy                      (nesting rules)
         ∩ workspace participation and task constraints
         ∩ operations the provider package supports (every required op is 'supported')
         ∩ accounts last found signed in to their subscription
```

## Targets

What a connected account offers now — never what the user permits. A target is derived when it is read, from the
provider package (modes, operations, planner flag, integration maturity) and the account's latest
observation (signed in, billing, models). A `DerivedTarget` is a `CatalogEntry` and whether it is available now.

- Operation support is **three-valued** (`supported` / `unsupported` / `unknown`), each with its own evidence class.
  Only an explicit `supported` counts — a successful connection does not promote every operation, and `unknown`
  fails closed.
- `catalogEntryForTarget()` resolves an entry on every identity axis; a partial match is never authoritative.

## User policy

What the user permits/prefers, resolved by its nesting rules:

- `enabled: false` at any ancestor (account/mode/model) excludes all descendants.
- Missing is **not** enabled; an empty allowed-effort set makes a model ineligible.
- A provider's `accounts` are keyed by the exact account binding (`accountBindingId`), each with its own mode tree; a
  binding not listed fails closed. At most two: one browser account and one official client.
  `accountKindConflicts()` names a policy whose two accounts are not of two known, different binding methods; the
  coordinator refuses to save it.
- The router's planner is the one the user chooses, in the shape a task pins its planner: an exact target key
  (`providerId`, `accountBindingId`, `nativeModeId`, `modelId`, `effortId`), or none until they choose one. A new
  task starts from that choice.
- A newly offered target stays off until the user enables it, since missing is not enabled.
- `provider_default` is the sentinel for a surface with no selectable effort.
- `validatePolicy()` rejects a bad edit whole (no partial apply), so the caller keeps the last valid policy.

## Eligibility

```ts
import { resolveEligibility } from '@native-ai/policy';

// Each target answers three questions: allowed, supported, available now.
const { eligible, excluded } = resolveEligibility({ targets, policy, task });
// task pins narrow global eligibility and never widen a denial.
// `eligible` is exact ResolvedTarget[] for @native-ai/routing; `excluded` names why each target was left out.
```

Depends only on `@native-ai/shared`.
