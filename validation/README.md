# Validation bundle

## Offline checks

From a checkout with dependencies already installed:

```bash
bash validation/run-offline.sh
```

This runs on the `node` on PATH (or the binary named by `NATIVE_AI_NODE`), printing its version beside the one
`.node-version` pins, which every release build uses; a pass on another release is not shown on the pinned one.
It checks uncommitted (staged and unstaged) changes for whitespace errors (a clean checkout leaves that step nothing
to check), runs the validation and product test suites, then the product TypeScript projects and the
endpoint smoke test, builds the desktop entry points (checking that the main-process bundles load only Node
built-ins, `electron`, and their own chunks), and parses repository JSON.

Two groups of tests need a binary and report `NOT_RUN` without it:

- `CHROME_PATH`: the browser bridge's tests in a real Chrome, against local fixture pages only.
- `ELECTRON_PATH` (the pinned Electron) and `NATIVE_AI_PACKAGED_APP` (a packaged build): the desktop's real-Electron
  tests.

The bundle never calls a provider endpoint, drives a signed-in browser or a native client, or signs or notarizes a
package.

Set `OFFLINE_TEST_RESULTS_DIR` to keep the per-suite executed-test reports
(NDJSON records of file, test name, status, and source SHA-256 written by
`lib/executed-test-reporter.mjs`) in that directory instead of a temporary one.

An offline pass shows that each test ran and passed against the source in the checkout. It does not show that a
provider's live page or client still behaves as the fixtures do, and it is not a release check.

## macOS release build

On a Mac, from a checkout of the commit to release:

```bash
bash validation/macos-package.sh
```

It prints the Node it runs on beside the one `.node-version` pins. In order, it empties the build folder, installs
the pinned dependencies (`npm ci`, then the pinned Electron), runs the product's typecheck, tests and smoke test,
builds the DMG and ZIP, then checks what it built: the packaged app and the app inside the mounted DMG verify, the
signature is ad hoc, neither the bundle nor its extracted `app.asar` holds a credential, the bridge's sockets bind
under your home folder, and the desktop's real-Electron tests pass against the packaged app. It stops at the first
step that fails, names the command that failed, and removes the DMG and ZIP: the two files under
`native-ai/apps/desktop/out/make` are there only when every check passed. Nothing is signed with a Developer ID or
notarized.

## Live validation

Live checks are not part of this bundle.
