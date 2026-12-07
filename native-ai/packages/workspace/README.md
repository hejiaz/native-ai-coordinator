# @native-ai/workspace

Local-folder ↔ endpoint management. The provider-neutral home for moving bytes between
the local workspace and a native session, so file handling is **not** reimplemented vendor-by-vendor.

## The two tiers

Native surfaces offer several access methods; for moving bytes they collapse into **two tiers**, by *who moves the bytes*:

| Tier | Data path (`DataPath`) | Provenance | Who moves the bytes |
|---|---|---|---|
| **LIVE** | `folder` | `native_write` | the native session reaches current files itself and writes the artifact back |
| **SNAPSHOT** | `reply` | `native_export_to_local` | the coordinator seeds a snapshot in and collects + validates the exported result out |

Each mode declares its one data path (`dataPath`) and delegates the movement here. `tierOf(dataPath)` is the only
place the path→tier mapping lives.

## API

```ts
import { tierOf, presentSource, landArtifact, startAttemptWindow, publishArtifact, isFresh } from '@native-ai/workspace';

const tier = tierOf(dataPath);                 // 'live' | 'snapshot'

// Getting the source to the session:
const { text, attachments } = await presentSource({ tier, workspaceDir, body, artifacts });
//   LIVE      -> body, plus inline only the files from outside the workspace (the session reads the rest itself)
//   SNAPSHOT  -> body naming each exact revision-pinned file, which goes in `attachments`

const attemptStartedAtMs = startAttemptWindow();   // BEFORE dispatching the turn

// Getting the artifact back onto disk (after the turn completes):
const landed = await landArtifact({
  tier, workspaceDir, workspaceId, artifactId, producerAttemptId, outRel, reply, attemptStartedAtMs,
});
//   LIVE     -> verify the native-written file (regular file, non-empty, CHANGED INSIDE THIS ATTEMPT)
//                                                                    => native_write
//   SNAPSHOT -> write exactly the reply it is given as the artifact  => native_export_to_local
//   anything else                                        => { provenance: 'unknown', reason: '…' }
```

Nothing that fails its tier ever returns a fabricated pass; it returns `{ provenance: 'unknown' }` with a
`reason`.

### Live-tier freshness is attempt-relative

A live-tier file that merely *exists* proves nothing — it may be a leftover from an earlier attempt, or a
file the controller itself seeded. `landArtifact` therefore requires the attempt mark
(`attemptStartedAtMs`) taken with `startAttemptWindow()`
**before** dispatch, and accepts the file only when `max(mtime, ctime) >= attemptStart − 1s`
(`FRESHNESS_TOLERANCE_MS`, which absorbs coarse filesystem timestamps, not a stale artifact). Omitting the
mark is not "skip the check": freshness is unprovable, so the result is `unknown`.

## Publication guards

`publishArtifact` (app-controlled, atomic write) and freshness-gated `landArtifact` mint a stable
`ArtifactRef` (relative path, content hash, producer, timestamp). `isFresh` / `readReferenced` let a consumer
detect a divergent later edit instead of silently reading a different revision.

## The bridge (LIVE-tier transport for cloud sessions)

`WorkspaceBridge` (reads within the authorized workspace root, writes confined to one task's folder,
`taskFolder(task)`: `.native-ai/tasks/<creation day>-<8 hex>/`, inside a `.native-ai/` folder that ignores itself
in Git) and
`WorkspaceMcpServer` (`handleRpc`) + `createHttpServer` expose the workspace as MCP tools
(`workspace_list/read/search/write/publish`, plus the attempt-scoped `job_*` tools for user-approved local job
templates) to a native cloud session over one documented protocol — the authorized workspace/tool bridge. No
shell, secret, or permission-management tool is exposed.

**Path guards apply to reads as well as writes.** Traversal (`..`), absolute/drive/UNC paths, null bytes, and
symlinks that resolve outside the workspace are rejected *before* the file is opened — for `workspace_read`,
`workspace_list` and `workspace_search` as much as for `workspace_write`. Lexical containment alone is not
enough: an in-workspace symlink opens an out-of-workspace file. Directory walks skip symlinks entirely.

**The HTTP surface is closed by default.** `createHttpServer` throws `HttpAuthConfigError` unless it is given
both a non-empty `bearerToken` **and** a non-empty `pathSecret`, and both are checked — in constant time —
identically on every method (`GET`, `POST`, `DELETE`, and anything unsupported). The one exception is the
CORS preflight (`OPTIONS`), which browsers cannot send an `Authorization` header on; it still has to hit the
capability path and returns nothing but CORS headers. Resource caps (`HTTP_DEFAULTS`; the connection and SSE caps are
overridable on the auth object). A request body is not capped: what a client writes is taken whole.

| Limit | Default | Behaviour beyond it |
|---|---|---|
| `maxConnections` | 32 | the listener stops accepting further sockets |
| `maxSseStreams` | 8 | `GET` gets `503` instead of holding another stream open |
| `headersTimeoutMs` / `requestTimeoutMs` | 15 s / 60 s | slow-loris style requests are dropped |

Depends only on `@native-ai/shared`. No provider or browser code here.

## Tests

`npm test --workspace @native-ai/workspace` (`node --test test/`, Node ≥ 24 for native TypeScript).
