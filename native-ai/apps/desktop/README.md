# Native AI Coordinator desktop

This package is the secure Electron/React desktop surface for the durable coordinator.

- `main/` is a composition layer over small services for the utility-process coordinator, production
  endpoint bootstraps, workspace transfers, updates, OS dialogs, safe previews, export/deletion,
  credentials, navigation policy, and receiver-side IPC validation.
- `preload/` exposes only the typed `window.nativeAI.command`, `.read`, and `.subscribe` capability.
- `shared/` defines bounded durable-ID requests. Renderer messages contain no SQL, credentials, adapter
  handles, shell authority, or absolute filesystem paths.
- `renderer/` provides onboarding, task conversation and control, files, native-session inspection,
  activity, policy/catalog, approvals, jobs, export/deletion previews, and quit-impact views. The task view
  opens on the team stage (`views/task/team-*.tsx`): the planner, a seat per native session, revision-pinned
  hand-off lines to the shared files, the waiting work, the targets the planner could still seat, and an
  event replay. The phone remote shows the same team as a compact roster.

The coordinator and its SQLite database run in one Electron utility process. Native provider operations fail
closed with typed `unsupported` results until a verified subscription-backed endpoint is configured; there
is no inference-API fallback. The fake provider remains available only in an unpackaged development build
with the explicit `--enable-fake-provider` launch flag. In that mode it seeds an isolated synthetic
subscription catalog and exercises onboarding, durable routing, assignment, local artifact publication,
outcome collection, and completion. The UI labels every such run as synthetic offline behavior.

A connection is a saved account binding and the latest observation of that account; its targets follow from the
two. Packaged browser onboarding installs the per-user native-messaging host and reveals the bundled extension. At
each launch, and on request, the app asks the extension in every browser profile which account is signed in at each
provider origin (the extension reads it in a tab of its own, behind its window's own page, with focus emulation),
saves a binding for each new account, and checks every saved browser binding the same way. While the extension
cannot be reached, that detection is deferred and runs again each minute, and Accounts and Get started offer *Open
Chrome* (on macOS, `open -b com.google.Chrome`, which starts Chrome or hands a running Chrome the request, never
restarting it) and, in a packaged app, the three steps that add the extension: *Copy* installs the extension's folder
and puts its path on the clipboard, *Open Chrome's extensions page* asks Chrome for `chrome://extensions`, and Load
unpacked takes the path through Go to Folder. These are main-process commands the phone cannot send; where none can
work the strip shows its text alone. Main
reaches the bridge with the one installation key, whose private half it keeps with `safeStorage`. A connection's
targets are available only while its latest observation finds the account signed in (and, for an official client,
billed to the subscription); disconnecting removes the binding.

Official-client onboarding finds installed clients, or uses a native executable chooser. The account the client
reports names the binding, and the client's own account and model reads make each observation. Inherited
inference-API billing variables are forbidden and a discovered binary never proves subscription billing: an
observation's billing is what the signed-in client reports, and `unknown` otherwise.

Cross-workspace files use a separate one-use preview/execute flow. The renderer sees only durable IDs and a
relative destination. Execution rechecks both workspaces and the exact source artifact revision/hash, grants
only that transfer, and uses exclusive creation so an existing destination is never overwritten.

Local jobs use `LocalJobManager` and the coordinator's canonical SQLite job records. Jobs run only from
workspace job templates the user created by picking an executable in a native dialog; each template pins that
executable's SHA-256. Renderer requests contain only an opaque template ID and a bounded structured argument
array, never executable paths, environment variables, or shell text. Active jobs
are cancelled during orderly quit, while prior-process work is reopened as orphaned rather than relaunched.

While a task is active, a native turn is in flight, or a local job runs, main holds an Electron
`powerSaveBlocker` (`prevent-app-suspension`), so idle sleep does not interrupt the work and the phone remote
stays reachable. Coordinator events trigger the check, with a 30-second backstop, and the blocker is released
once the work ends, on quit, or when the check fails. **Keep awake while tasks run** in
Settings › General turns it off (`autonomy.keep_awake_while_working`, on by default). Closing a
laptop lid still sleeps it; the existing suspend/resume path then pauses and reconciles the work.

Generated-file deletion is distinct from application-record and provider-side deletion. Generated files and
application records have separate preview-pinned execution paths; provider-side deletion remains unsupported
until a verified native operation exists. macOS builds are ad-hoc signed downloads without Developer ID
signing or notarization; packaging signs every app in a Forge `postPackage` hook. The credential-free HTTPS
updater needs a Developer ID-signed build and a configured feed, which these downloads do not have, so it
stays inert (it sets no feed and never checks; Settings › General says updates are off) and a newer build
is installed over the old one. The offline suite does not establish Keychain behaviour, DMG launch, or
compatibility with the real provider pages.

## Remote control over your tailnet

Remote control is off by default. When the owner turns it on under **Settings › Phone**, main starts a small HTTP
server bound to `127.0.0.1` only, serves a phone-sized "drive tasks" page from it, and publishes that port to the
owner's own tailnet by running the installed Tailscale's `serve` command (HTTPS on the Mac's MagicDNS name). It
checks Tailscale's reported Serve configuration before and after: it refuses to turn on while Tailscale already
serves another application or **Tailscale Funnel** is on (Funnel publishes to the public internet, and this surface
is meant for the tailnet only), and turning it off withdraws only its own route. Tailscale's own sign-in and HTTPS
approvals stay in Tailscale. Every request must pass all of these checks:

1. The TCP peer is loopback, so only the local `tailscale serve` proxy can reach the server.
2. The `Tailscale-User-Login` header equals the configured owner login. Tailscale Serve adds the header for
   tailnet users and drops client-supplied copies (confirm this against current Tailscale docs).
3. The `Host` header equals the configured `*.ts.net` machine name exactly.
4. A paired-device cookie (`__Host-`, HttpOnly, Secure, SameSite=Strict). Pairing needs a one-time,
   five-minute code shown on the desktop. Pairing attempts are rate-limited, only a hash of each device secret
   is stored, and devices can be revoked individually. Revoking a device also closes its open event stream. At
   most 16 devices can be paired; pairing another is refused, without spending the code, until one is revoked.
5. Every POST must carry the exact `Origin` and a per-device CSRF header.

The phone can send only a fixed allowlist of commands (create, instruct, pause/resume/stop a task, send session
input, decide approvals, refresh a subscription resource) and reads. Files, jobs, policy, provider setup,
export/deletion, and remote-control settings stay desktop-only. The event stream carries only validated
change notifications, never file bodies or credentials. Errors are sanitized. The server sends no CORS headers
and limits request bodies to 256 KiB. Changing the owner login or tailnet host forgets every paired device.

With the packaged macOS app, turning phone access on, pairing a phone, and reading a finished task on it while the
Mac was locked were checked. On an iPhone over a real tailnet, pairing, the home-screen app, live updates, pause,
resume, stop, adding an instruction, deciding an approval, revoking a device and changing the host name were
checked against this server with a stand-in desktop. Android has not been tried.

### Add to Home Screen

After pairing, you can open the remote from a home-screen icon instead of a browser tab. In iOS Safari, tap
**Share**, then **Add to Home Screen**. In Android Chrome, open the menu and choose **Add to Home screen** or
**Install app** (menu names vary by browser version). The icon opens the same tailnet
page, full screen, and passes the same checks. There is no service worker and nothing is cached for offline use:
a stale cached page could send stale commands, so the remote only works while the desktop is reachable.
Adding it to the home screen was checked on an iPhone in Safari; Android has not been tried.
