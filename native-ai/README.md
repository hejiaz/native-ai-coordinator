# native-ai

Offline-capable product implementation of **Native AI Coordinator**. Safety boundaries are
documented per package.

## Components

| Component | Responsibility |
|---|---|
| `@native-ai/shared` | Records: workspace, task, instruction, session, turn, outcome, approval, artifact, job. |
| `@native-ai/policy` | Subscription-only nested policy, target schemas, task pins, fail-closed eligibility. |
| `@native-ai/routing` | Strict next-action envelopes, prompt hygiene, steps resolved only to what the brief offers, and step guards for a missing operation or required input. |
| `@native-ai/workspace` | Contained file transport and publication, authenticated workspace tools, durable structured local jobs, and opt-in baseline-pinned worktrees. |
| `@native-ai/endpoint` | Provider-independent native lifecycle plus discovery, usage, reopen, browser, and official-client adapters. |
| `@native-ai/coordinator` | Sole SQLite owner, canonical-schema validation/lock, durable queue and event loop, native router turns, model-notes storage and Refresh, recovery, diagnostics, and dispatch reconciliation. |
| `@native-ai/native-bridge` | Extension and native host: one installation key, exact origin/account/conversation. |
| `apps/desktop` | Sandboxed Electron/React/Vite/Forge product with typed IPC, a utility-process coordinator, exact-session open/cancel, honest usage views, editable model notes, safe file/export/deletion authority, OS-protected credentials, keep-awake while work runs, lifecycle handling, and the opt-in tailnet phone remote (loopback server plus its own page). |

The dependency direction remains inward toward shared contracts. Core scheduling never branches on a
provider name, no inference-API fallback exists, and substantive handoffs remain ordinary revision-pinned
files.

## Checks

Use the Node release the repository's `.node-version` pins, which every release build runs on. The validation
bundle runs on the `node` on PATH, or on the binary `NATIVE_AI_NODE` names, and prints that version beside the pinned
one: a pass on another release is not shown on the pinned one.

```bash
npm ci
npm run typecheck
npm test
npm run smoke
npm run build:desktop
```

Or run every offline gate from the repository root:

```bash
bash validation/run-offline.sh
```

The explicit development fake provider exercises the full desktop-to-SQLite vertical slice but is excluded
from production builds and never counts as native evidence. Production builds route each target to its
browser-bridge or official-client resolver, and dispatch stays fail-closed for each connection until that
resolver has trusted, current account/billing state and an exact target identity.

The offline suite calls no live provider endpoint.
