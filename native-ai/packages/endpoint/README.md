# @native-ai/endpoint

The **endpoint module**: it makes a native AI surface (a ChatGPT/Claude/Gemini session, a coding CLI, a
future provider) usable as a **persistent routable endpoint** through one small, provider-independent
lifecycle interface. The core knows only opaque ids; provider knowledge lives in independently registered
provider packages. Local-folder ↔ endpoint movement lives in the separate `@native-ai/workspace` module; the
adapters here delegate to it.

## The E1–E8 endpoint lifecycle

A surface counts as a persistent routable endpoint only when a local controller can drive all eight stages.
Code and tests use these labels:

| Stage | Meaning | Adapter surface |
|---|---|---|
| E1 | Identify: read the product, mode, and configuration, and the account a page shows | `identify()` |
| E2 | Create a new session, or attach to an exact existing one | `create()` / `attach()` |
| E3 | Submit an instruction without blocking on the reply | `submit()` |
| E4 | Observe the real attempt state | `observe()` |
| E5 | Collect a verified result | `collect()` |
| E6 | Continue the same session on a later turn; another session is a detected divergence | `submit()` on its locator |
| E7 | Recover after a controller interruption: a distinct controller reattaches the exact session without a duplicate submission | `attach()` + `observe()`/`collect()` |
| E8 | Operate unattended: no routine foreground or manual intervention, including a controller disconnect and exact reattachment | unattended envelope |

## Layout

```
src/
├── index.ts                       # public API (re-exports sdk, connection, providers)
├── connection.ts                  # ConnectionService: validated HTTPS provider sign-in launch
├── sdk/
│   ├── adapter.ts                 # NativeAdapter + TurnRequest/attempt/capability contracts
│   ├── subscription-resources.ts  # validated subscription usage-window observations
│   └── codex-app-server.ts        # Codex app-server control session: account check, then rate-limit read
└── providers/                     # independently registered provider packages
    ├── manifest.ts                # sole provider/surface declaration, probe/report aliases, terms stances
    ├── targets.ts                 # an account's targets, and resolveTargetSurface: the surface and binding serving one
    ├── browser/native-bridge-adapter.ts (+ native-bridge-accounts/-contracts/-values)
    │                              # extension adapter and account identify (desktop production browser path)
    └── official-client/cli-agent.ts, cli-configs.ts, claude-project-config.ts
                                   # unmodified official CLIs (Codex / Claude Code / Antigravity: antigravity.ts,
                                   # antigravity-account.ts)
```

## The universal interface (`sdk/adapter.ts`)

Every adapter accepts the same neutral `TurnRequest` and implements `identify`, `create`/`attach`,
nonblocking `submit`, `observe`, `collect`, and `cancel`. `capabilities()` returns an explicit record for
every operation. Endpoint opening and cancellation return typed unsupported/unknown/failed results; an
unavailable surface is never relabeled as another product.

An official client reads its account once per turn, at `preflight`, not at `identify`, where it also checks once the
inherited billing environment and the project configuration. Each launch of the client runs the executable its binding
names then, after its hash is verified, so a session's adapter follows a reconnected client. An adapter keeps no turn or
session state of its own: `submit`, `observe` and `collect` take the coordinator's turn record (its request, its
state, and what its send recorded: anchor, start and reply id) and the locator the session record holds, so an
adapter resolved after a restart reads a turn exactly as the one that sent it. An operation that finds its account
not usable (another account on the page, or an official client's preflight read finding it signed out, on another
account or billed off its subscription) throws `NativeAccountUnusableError` with that answer, which the coordinator
keeps as the account's latest observation. A page that drew no account marker is unread: an operation that sends
nothing fails having made nothing, an observe reads its turn unknown, a collect fails as a read that cannot say (tried
again, then held), and only the identify answers that no account is signed in. So is an official client's account read that
answered nothing, or a help it could not read: the turn fails unsent, and only the check answers for the account. A
turn the client failed at its sign-in prompt is classified `authentication` and answers nothing about the account.

## Resolving a target (`providers/targets.ts`)

`resolveTargetSurface(target, savedBindings)` is the one check that a target may be served: its provider package
serves the target's mode, and the saved binding the target names belongs to the target's provider and uses that mode's
method. It returns the surface with that binding (and for an official client, the config that runs the target's model
and effort through the binding's executable), or typed unavailability. **All** provider-specific knowledge — browser
UI profile, tab-match origin, capacity pool, coverage aliases, and access-method model gating — lives in
`PROVIDER_MANIFEST`, which ships in the build: tests check it, and nothing checks it again at run time. Callers pass
one exact `ResolvedTarget`; they never branch on a provider name, and they never hardcode a "cheapest" model (that is
a caller policy).

The desktop app's production resolvers build their adapters from what it returns: browser surfaces through
`createNativeBridgeEndpointComposition` (`@native-ai/endpoint/native-bridge`) and official clients through
`CliAgentAdapter`. Each takes the exact target the send check approved and does not derive it again; the client adapter
checks billing and the account at each turn's preflight, and never silently substitutes settings.

## File movement (`@native-ai/workspace`)

The adapters do not hand-roll file handling. Both the browser adapter (`native-bridge-adapter`) and the
`cli-agent` present a turn's source through `presentTurnSource` (`sdk/adapter.ts`), over the two-tier transport in
`@native-ai/workspace` (`presentSource`), and the coordinator lands each turn's artifact there (`landArtifact`). The authorized workspace bridge lives there too. A surface's data path is the one its manifest
declares (`dataPath`: `folder` = LIVE → `native_write`; `reply` = SNAPSHOT → `native_export_to_local`); a surface
that declares none offers no workspace operation, so a task that needs one fails closed. The
mechanism→tier mapping and byte movement are that module's job. Input paths are resolved from canonical
artifact IDs at submit time rather than accepted as an unrelated path parameter.
