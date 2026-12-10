# Architecture

The coordinator is a local-first TypeScript monorepo: an Electron/React desktop app over a single SQLite
coordinator process. It never runs a model itself. All the substantive work is done by a native
subscription product — an official CLI or the provider's own web UI — and results move between products as
ordinary files.

```mermaid
flowchart TB
  UI[Desktop app<br/>Electron + React] -- typed IPC --> C[Coordinator<br/>utility process, sole SQLite owner]
  C --> P[Policy<br/>subscription-only eligibility]
  C --> RT[Routing<br/>next-action envelope + guards]
  C --> E[Endpoint<br/>native session lifecycle]
  E --> CLI[Official CLIs<br/>Claude Code, Codex, Antigravity]
  E --> NB[Browser-extension bridge<br/>exact origin/account/conversation]
  C --> W[Workspace<br/>contained files, revisions, jobs]
```

## Components

| Package | Responsibility |
|---|---|
| `@native-ai/shared` | Canonical records: workspace, task, instruction, native session, assignment, attempt, outcome, event, approval, artifact, usage, job, worktree. |
| `@native-ai/policy` | Subscription-only policy, target schemas, task pins, fail-closed eligibility. |
| `@native-ai/routing` | Strict decision envelopes, prompt hygiene, hand-offs resolved only to what the brief offers, and guards for a missing operation or required input. |
| `@native-ai/workspace` | Contained file transport and publication, authenticated workspace tools, durable local jobs, opt-in baseline-pinned worktrees. |
| `@native-ai/endpoint` | Provider-independent native lifecycle plus discovery, usage, reopen, browser, and official-client adapters. |
| `@native-ai/native-bridge` | Extension and native host: one installation key, exact origin/account/conversation. |
| `@native-ai/coordinator` | Sole SQLite owner: schema validation, durable queue and event loop, native router turns, model-notes storage and Refresh, recovery, diagnostics, dispatch reconciliation. |
| `apps/desktop` | Sandboxed Electron/React/Vite/Forge app: typed IPC, exact-session open/cancel, usage views, file/export/deletion authority, OS-protected credentials, and the opt-in phone remote (loopback-only listener the app publishes to the owner's tailnet with Tailscale Serve, paired devices, fixed command allowlist). |

Dependencies point inward toward the shared contracts. Core scheduling never branches on a provider name.

## Lifecycle of a task

1. **Goal.** You describe a goal and choose a workspace folder and, optionally, pins (a provider, a session,
   a privacy constraint).
2. **Eligibility.** The targets each connected account offers come from its provider package and its latest
   check. Policy keeps those that are allowed, that the package can drive, and whose account was last found
   signed in to its subscription, within the workspace's accounts and grants and not blocked by a red line.
   Unknown facts stay unknown; they never default to "available".
3. **Availability.** An eligible target is offered only while it has usage left: not reported exhausted
   (until the reported end passes) and, when remaining usage is known, not below your reserve. Unknown usage is
   offered unless your policy requires known usage. This is the only deterministic routing judgment.
4. **Planning.** Each task has its own planner conversation, in a chat or an official client you choose. Its
   first turn gets a full brief (the task, the offered and unavailable options with your model notes, usage
   windows, your planner instructions, and task state); later turns get only what changed. It returns one JSON
   decision: hand work to one or more sessions (each to an offered target, or continuing one of the task's sessions,
   with the files it takes; a hand-off may take another one's output and then waits for it), ask you, wait for work
   under way, or finish. The coordinator waits for work under way before it asks the planner again.
5. **Guards.** Deterministic checks validate the envelope against the offered set, grants and capacity, and a
   decision acts only while its task is on the instruction and policy revisions it was planned under. A router
   cannot invent a target id or send work to an unavailable one.
6. **Dispatch.** The endpoint opens or reattaches to the **exact** native session — provider, account,
   profile, conversation — and submits. A turn records the instruction and policy revisions it was composed
   under, once, and its send begins only after one check that its task is active and still on both and that its
   exact target is still eligible. Transport acknowledgment is not completion.
7. **Handoff.** The product writes its result as files in the workspace. The coordinator records a
   revision-pinned artifact and candidate evidence tied to the producing attempt. A model-written receipt is not required.
8. **Recovery.** If the app or machine restarts mid-dispatch, the coordinator reconciles against native state
   before doing anything else. An action that may already have started is never blindly re-sent.

The task view shows this lifecycle as a team: the planner, one seat per native session (named by the
manifest's product display name), the shared files each seat produced or received, and the work still waiting
for a seat. It is a read-only projection of the same durable records (`team-projection.ts`). A hand-off line is
the exact pinned revision a dispatch carried, and is marked stale when the file has since moved on. Replay
rebuilds the stage from recorded events alone, so it never offers an approval or claims a file is fresh.

## Routing

The router sees, per offered target: provider, native mode, account, model, effort, whether you marked it
preferred, supported operations, its provider package's integration maturity, its remaining usage (percent
left, the share usable above your reserve, and which window binds), and the model notes that describe it.
Unavailable targets are listed with the reason and when they return, so waiting for a reset is a choice.
Separately it sees each subscription resource's usage windows (for example a 5-hour and a weekly window) with
percent used, reset time, and which window binds, plus your planning preferences and the task's turns and new
assignments left.

**Model notes** (Settings › Planner, *What the planner knows about each model*) are a document you own: a short dated note of
strengths and weaknesses (each at most 600 characters) for each kind of mode, each vendor and each model, plus the plan you hold with each
provider and planner instructions the router reads on every full brief. The router sees each note's text and
date only. Speed, cost and remaining usage are the app's own facts, not the notes'. Every change is a revision you can undo, and a locked entry is never changed by anything but you.
**Refresh from the web** runs an ordinary, visible task in the chat you choose for it, which reads the vendors' own pages for
the providers you connected and replies in Markdown, one vendor a turn, each fact citing its page; a section with an uncited fact,
a list of subject areas, or no strengths or weaknesses is left out, and the refresh says why. The rest is merged
into the current notes as one new revision (locked entries kept), and the pages it cited stay with that refresh,
shown under the notes, never in them. The official CLIs' model lists come from the same notes, so a new
model does not need an app update.

Design choices worth knowing:

- **The planner is a native product, not a local heuristic.** Judgment about which product is best for a
  piece of work lives in the model you trust as planner, informed by the facts above.
- **Thin planning over whole sessions.** The planner works one level above the sessions, as a person juggling
  several AI apps would: it decides who takes which piece of work, with which files, and reads what comes back. It
  never directs a session's turns or tool calls; each session plans and runs its own work with its own tools.
- **No cross-provider effort ranking.** "High" effort on one provider is not assumed comparable to "high" on
  another.
- **Guards, not scores.** Deterministic code enforces policy, availability, and capacity; it does not rank,
  score, or tag targets, and does not try to outguess the planner's choice among offered targets.
- **Bounded prompt.** Lists are truncated with explicit markers, lines and text fields are byte-capped, the
  whole prompt has a hard size limit, and artifact bodies never enter the routing prompt text: a chat planner gets
  a step's new text files as attachments, not again while its chat holds them, and a planner in an official client gets their paths.

Known gaps: a delta turn assumes the native chat still holds the earlier brief; a product that silently
compacts its history may lose detail until the next full brief (a new session or a failed parse).

## Storage and recovery

- One SQLite database, owned by one utility process; the renderer never touches it directly.
- Dispatch is recorded before it is sent. On restart, "possibly started" dispatches are reconciled against
  the native session before any retry.
- Artifacts are pinned to the exact file revision a product produced, so a reviewing session reviews what was
  actually written.
