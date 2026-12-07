# Native bridge

This package is the provider-neutral security and transport boundary for the first-party browser
extension. It contains:

- a Manifest V3 service worker that checks each request once, as it arrives: its exact provider-origin/profile/account
  target, at a provider origin its own provider contracts name, in a mode that contract declares. It drives only
  tabs it opened for that target, each behind the extension's own page in the extension's window, given focus
  emulation while an operation runs in it (see below);
- a top-frame content script for the allowlisted first-party origins, driven by each provider's surface-profile
  contract (checked by tests, as it ships in the same build) for identity markers and semantic controls;
- an account read (`identify`) that names only a provider origin: the extension opens that origin's new-chat page in
  a tab of its own for the read, driven as every tab is, reads the signed-in account and, by the mode the page
  shows, the models its menu offers (or why the menu was not read), closes the tab on every path, and answers within
  the same time budget as every other operation. A page that shows no account by then answers a null account and why;
  one that never loads or answers fails by name. It keeps no account of its own; each read answers its request;
- connection authentication with one Ed25519 installation key: the host challenges every connection afresh, and
  the app answers with the key's private half, which it keeps in the OS-protected credential store;
- a native-messaging host loop using Chromium's four-byte little-endian stdio framing; and
- a fixed operation allowlist with explicit `unsupported` and `unknown` results.

There is no HTTP listener, provider credential handling, active-tab lookup, or provider endpoint call here.
Browser login remains provider-owned. The package does not claim any live-provider evidence.

The packaged app's native-host mode is the stdio entrypoint Chromium launches through the native-host manifest; the
`native-ai-native-host` package binary runs the same host from source. Both take exactly `--config` and the absolute
path of the data root's `native-bridge/host.json`, and refuse anything else. The host then exposes one owner-only Unix
socket so the desktop utility can submit a request.
Each connection carries one request: the host sends a fresh challenge, the utility answers it with the installation
key, and only then sends the request, which names its exact target as plain data. A wrong key, a request sent before
the answer, an answer replayed from another connection, and a message beyond the size limit are each refused before
anything reaches the browser; the app answers a refused request as one no page step answered, having sent nothing (an
extension of another build is the one refusal it throws by its own error). A host refuses only before it relays,
and a refused connection relays nothing: once the host takes a connection's request, bytes the connection sends later
are not decoded and a message that arrived with the request is passed over, so a relayed request is answered by the
browser's response, or by the host's own answer when it loses it, never by a refusal. The host keeps no grants and reads nothing of the request but its id: it relays the
request to the extension and the response back, and the extension and the app each check what they receive once.
No TCP or HTTP control port is opened. When the host exits at once (for example before the app has provisioned
it), the service worker reconnects with a doubling delay capped at 20 seconds; a host that answers resets it.

## Browser operations

The service worker maps the host lifecycle operations to a small content-script vocabulary:

| Host operation | Content operation |
|---|---|
| `discover` | `identify` |
| `open_session` | `create_or_attach` |
| `reopen` | `reopen` (attaches the exact conversation and only observes its settings) |
| `prepare_turn` | `prepare` |
| `send_turn` | `submit` |
| `observe`, `collect` | same-named operation |
| `release_hold` | none (ends the tab's hold; touches no page) |
| `identify` | `account`, on a tab of its own (see above) |

Every request carries the complete provider/profile/account grant. A session operation also carries the session's
opaque claim (`session:` plus a hash of the coordinator session id, so a restarted coordinator names the same claim)
and, once known, its conversation. The coordinator never names a tab. The extension keeps only the ids of the tabs it
opened (bounded, 256), and finds a session's tab by the conversation it shows; only a pending new chat, whose
conversation the provider has not minted yet, is found by its claim, held in browser-session storage. The extension
takes the surface profile from its own provider contract for the request's origin and mode, naming as models those
the request names; nothing registers a profile or a grant with it. The extension drives only tabs it opened, and a tab
at a session's exact conversation URL that it adopts (see below); it never looks up the active tab.

- Every tab the extension opens sits behind the extension's own page, the active tab of the window that holds only
  that page and the extension's tabs (opened unfocused over the primary display's work area, the size its pages' layout
  is read at, when there is none); no tab is ever made active, and a tab found elsewhere is moved there. The window is
  then the account-holder's: it is never moved, restored or focused again, and may be minimized, moved or covered.
  Chrome hides such a tab, so each operation first gives its tab focus emulation (`Emulation.setFocusEmulationEnabled`,
  the one command the `debugger` permission is used for), and its page reads visible and draws. A held session tab
  (see below) keeps it between operations, so its page draws while its reply is generated; any other tab ends it as
  its operation ends.
- A create takes an owned spare on the profile's new-chat page (the content script selects the mode) or opens a tab
  there, and holds it under its claim. A create the page refuses gives the tab back a spare, let go.
- An attach or reopen finds an owned tab showing its conversation, else adopts a tab at the conversation's exact URL
  (as a browser start restores one, under a new id, perhaps not yet loaded), else opens the exact URL in a new owned
  tab. One find-or-open runs per conversation at a time, so concurrent attaches never open it twice, and every session
  of one conversation shares its tab. A discarded tab is never loaded again in place (an inactive tab Chrome loads
  again after a discard lays out at 0x0), nor adopted: an owned one at the conversation is replaced by a new tab
  opened there, and stays the session's tab until that tab is recorded, then is closed.
- `close_session` closes the session's tab, by its conversation or its pending chat's claim, and forgets it.
- Session-less `discover` borrows a spare for one operation, so a create cannot take it mid-read; the borrow is never
  stored, so a service-worker restart finds the tab a spare again. Overlapping discoveries never wait for each other:
  each borrows or opens a tab, and one that finishes while another idle new-chat spare exists closes its own, so one
  spare remains.
- Every operation of a session holds the session's tab once its check finds the tab the session's, whatever the
  operation (a create, an attach, a reopen, a read of the page, a turn's) and whatever its page answers, until the app
  sends `release_hold`. Whether the app holds a session is the app's to know: it sends `release_hold` once it no longer
  holds the session (its task ended, with no turn of it running), and once after any attach or reopen of a session it
  no longer holds. A pending chat's loaded page is its only copy until its first turn mints a conversation, so it is
  held from its create. While held the tab is kept from auto-discard and the idle sweep skips it, whatever address its
  page moves to, and it keeps the focus emulation an operation gives it; `release_hold` ends all three. A spare, and
  the tab a session-less discovery borrows, keep the browser's discard policy. A closed session's tab is closed by
  `close_session` instead.
- A service-worker restart keeps the store as is. An extension update or reload keeps the stored tabs that still
  show a provider page and reloads each one not discarded, so the new content script runs. Any other start (a browser
  start, or a disable and re-enable that left pages open with orphaned content scripts) keeps no stored tab id, so a
  stale id never names the account-holder's own tab, and injects the content script into open provider pages through
  the `scripting` permission; the script runs once per page.
- Neither the extension nor the page keeps a turn. Every observe and collect carries what the app's turn record
  holds: where the turn began on the page (its anchor), the start of its request's text, and when it started; a
  collect also names the reply its observation saw. A page that reloaded, a new content script, or another tab of
  the same conversation reads the turn by them alone. Nothing is ever resent; only a page that loaded before the
  turn started may report it unsent.
- A session with no tab (the account-holder closed it, or the browser restarted) finds, adopts or opens its
  conversation's tab by its next operation, so a running coordinator carries on without a manual reattach. A session
  whose first turn had not yet recorded its conversation, and whose pending chat's tab is gone or discarded, is
  reported lost (`SESSION_TAB_LOST`): nothing can reach that turn again, so it is never resent. The app ends a lost
  router turn and closes its chat, so the next route opens a new one; a lost worker turn stays unknown for the
  account-holder.

The service worker checks the tab's owner and its URL against the grant's origin and the session's conversation once per
operation, sends only to frame 0, and relays the content script's answer as it came, refusing only one that names an
exported file (the worker names that file from the download); an identify's offered model names are page text, which the
app checks as they enter, and a request carrying them back is refused unless each is such a name. A read of a session's
page answers with that page once, as its value. Every other response reports the tab it ran in and, once known, its
conversation. The app checks the fields it reads of each bridge result once. The field rules (`isBridgeField`,
`isIdentityText`, `isUrlText`, `isExactHttpsOrigin`, `isConversationOn`, `isPageText`) are plain JavaScript in
`protocol-contract.js`, and the fields the app reads of each operation's result value are one table in
`bridge-results.js` (exported as `@native-ai/native-bridge/bridge-results`); the app checks the bridge's answer by them,
so no hop keeps a rule of its own.
The content script takes the request and profile its own service worker sends as checked there, and checks only the
page: once before the steps that press it, reading the origin, account and conversation the page shows (and, before a
bound chat is reopened or a turn is written or sent, the settings too), and once more for the operation's own step,
whose answer names the page as those steps left it; the app does not check them again. A collect reads only the
reply its observation named.
A page that shows another account than the request's answers `ANOTHER_ACCOUNT`, which the app keeps as that account's
latest observation, signed out, so planning stops offering it until a check finds it again. One whose account the page
check cannot read answers `NO_ACCOUNT` with the reason, having sent nothing (a read of a turn cannot say); the app reads
that as an unread page, not an answer about the account, and an operation so answered made nothing, as its `sent`
says. Only an identify that finds no account writes signed out.

Surface profiles are data, not downloaded code. Each provider's contract ships in the extension and in the app's
provider manifest alike; a profile resolved from it declares an exact provider origin, browser-profile ID, identity
selectors, and optional semantic control selectors. Tests check every shipped contract and the profile each of its
modes resolves to; nothing checks them again at run time. Missing controls return
`unsupported`; missing, ambiguous, stale, or mismatched observations return `unknown`.
A created chat starts on the new-chat page with no conversation. The provider mints the conversation URL on the
first submit, and a pending session adopts it only through a reading of its own first turn that finds the page is
that turn's chat (it began on an empty chat and shows that turn's message), so a create can never adopt another chat.
A restarted coordinator reaches a submitted first turn by the same claim and adopts the conversation that turn
minted. Several sessions on one account run side by side, each in its own tab.

Submit reports only that the intended UI control was activated; delivery remains `unknown` until native observation.
Prepare returns a durable response-list anchor, which the app keeps with the turn and sends with its submit. A
reading places the turn by that anchor on whatever page it reaches and refuses zero/multiple post-anchor responses
rather than selecting the latest reply or resending. A tool mode whose profile declares `confirmAfterSubmit` controls
(a provider-owned, accessibly named confirmation, such as a research plan's start button) is started by the first
observation that finds that control on the page that sent the turn: it activates it once, without a prompt, because
the run is what the submitted turn asked for. While the confirmation shows, the turn reports `running` and collect
refuses, so the plan is never collected as the reply. A finished run whose report panel the page does not draw (its
panel closed, as on a page loaded again after the run ended) is opened the same way: the first observation on that
page load presses the run card's open control (the profile's `run.open`) once, and the report the panel it draws holds
is read as any reply; collect presses nothing. A panel drawn is open and is never pressed. The run completes only
when its card explicitly marks it done, its report has text, and the busy control is absent. Missing or blank reports
stay running within the caller's wait deadline; silence is no native failure evidence. No coordinator state is
written into provider page storage.

A plain reply finishes only when it has text, the busy control is absent, and the contract's `response.finished`
marker belongs to that reply's own keyed turn unit. Other turns' actions and elapsed quiet time prove nothing.
A null terminal marker means capture evidence is missing, so the turn stays running. Framed research reports use
their own explicit completed status. No provider page offers a steer, cancel, approval, or usage control this
extension drives, so the bridge has no such operations; the adapter reports cancel as unsupported.

## Installation key and installation boundary

`host/com.native_ai.coordinator.template.json` is deliberately not installable until packaging replaces every
placeholder. The exported validators reject unresolved values.
The extension ID must be the exact packaged extension ID, and the manifest path must be the absolute path of
the signed host launcher, which passes the data root's private absolute config path. The bridge's socket lives in a
short owner-only folder in the home folder; a home whose path would make it longer than the 103-byte Unix socket
limit is refused by name.

`host.json` (schema version 3) holds only the installation key's public half. The desktop app writes it whenever it
serves the bridge. The socket is not configured; it is derived from the data root that holds the config. The host
serves its profile's socket from the browser's first hello, keyed or not, and reads the key at each connection, so a
key the app writes or replaces takes effect without restarting the host. Besides the browser closing its channel,
the host exits only when its own executable is replaced.

The running extension must be the build the app installed. A host run from the installed app publishes the extension
the app bundles to the data root's `extension` folder, which Chrome loads unpacked, and stamps the bundle's digest
into a generated `build.js` module. Chrome's manifest registration version is derived from the same digest;
both generated fields are excluded from its input. The publisher checks payload bytes and generated fields before
skipping publication. An installed host stops if publication fails and takes its expected build from successful
publication. The extension's hello names the full build imported by its executing worker code. A hello
naming another build is refused: every connection on its profile's socket is answered by name, nothing is relayed,
and the extension is asked once to reload, which reads the folder again. The extension reloads at most once per
installed build; asked again for the same build, it declines and stays refused. This bounds reload attempts; it does
not establish why Chrome still runs different code.

The desktop main process creates the installation key once and keeps its private half in Electron `safeStorage`. It
passes it in memory, over Electron's private main-to-utility channel, to the bridge client, which uses it only to
answer connection challenges. The key is never accepted from an environment variable and is not written into the
native manifest, host config, extension package/storage, workspace, diagnostics, or exports. The app creates the key
the first time it starts and writes `host.json` at every start; a key that cannot be read leaves the bridge
unavailable, and the app says why.

## Local verification

From this directory, with the repository's existing dependencies:

```sh
npm test
npm run typecheck
```

The tests are synthetic and offline. They do not establish browser compatibility, provider UI support,
billing state, or native session behavior.
