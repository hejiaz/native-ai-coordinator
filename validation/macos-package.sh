#!/usr/bin/env bash
# Builds the macOS release on this Mac, from this checkout, and checks what it built. In order: empties the build
# folder (so the checks test the app this run builds), installs the pinned dependencies, runs the product's checks,
# builds the DMG and ZIP, then checks the packaged app and the app inside the mounted DMG, the ad-hoc signature, the
# bundle for credentials, the bridge sockets under this home, and the packaged app in real Electron (Launch Services
# included). It stops at the first step that fails, names the command that failed, and leaves no DMG or ZIP: the two
# files under native-ai/apps/desktop/out/make are there only when every check passed. Nothing is signed with a
# Developer ID or notarized.
#
#   bash validation/macos-package.sh
set -euo pipefail

if [[ "$(uname -s)" != Darwin ]]; then
  printf 'This build needs macOS; this is %s.\n' "$(uname -s)" >&2
  exit 1
fi

cd "$(dirname "${BASH_SOURCE[0]}")/../native-ai"
printf 'Building with Node %s; .node-version pins %s.\n' "$(node --version)" "$(tr -d '[:space:]' < ../.node-version)"
# Named under TMPDIR: on macOS 26 a bare mktemp -d ignores TMPDIR.
work="$(mktemp -d "${TMPDIR:-/tmp}/macos-package.XXXXXX")"
mount="$work/native-ai-dmg"
mounted=0
current='Empty the build folder'
cleanup() {
  status=$?
  if (( mounted )) && ! hdiutil detach "$mount"; then
    printf 'The image is still mounted at %s. Detach it, then remove that folder.\n' "$mount" >&2
  else
    rm -rf "$work"
  fi
  if (( status )); then
    rm -rf apps/desktop/out/make
    printf 'Stopped in "%s". No DMG or ZIP is left under native-ai/apps/desktop/out/make.\n' "$current" >&2
  fi
}
trap cleanup EXIT
trap 'printf "Failed: %s\n" "$BASH_COMMAND" >&2' ERR
step() {
  current="$1"
  printf '\n==> %s\n' "$1"
}

rm -rf apps/desktop/out

step 'Install pinned dependencies'
# npm ci leaves the electron package's binary unfetched; its own installer unpacks the pinned release. Install scripts
# run in the foreground, so an optional native package that fails to build (appdmg's) says why here.
npm ci --foreground-scripts
npx install-electron

step 'Verify product before packaging'
npm run typecheck
npm test
npm run smoke

step 'Build DMG and ZIP'
npm run make --workspace @native-ai/desktop

step 'Inspect packaged application and mountable DMG'
app_path="$(find apps/desktop/out -type d -name '*.app' -print -quit)"
dmg_path="$(find apps/desktop/out/make -type f -name '*.dmg' -print -quit)"
test -n "$app_path"
test -x "$app_path/Contents/MacOS/Native AI Coordinator"
test -n "$dmg_path"
mkdir -p "$mount"
hdiutil attach -nobrowse -readonly -mountpoint "$mount" "$dmg_path"
mounted=1
test -d "$mount/Native AI Coordinator.app"
codesign --verify --deep --strict --verbose=2 "$mount/Native AI Coordinator.app"
hdiutil detach "$mount"
mounted=0

step 'Verify the ad-hoc signature'
codesign --verify --deep --strict --verbose=2 "$app_path"
# Read once: a reader that stops at its match would end codesign while it still writes.
details="$(codesign -dv "$app_path" 2>&1)"
grep -q 'Signature=adhoc' <<<"$details"
if grep -q '^Authority=' <<<"$details"; then
  printf 'The app is signed by an identity; a release build is ad-hoc signed.\n' >&2
  exit 1
fi

step 'Scan the bundle for credentials'
# app.asar is binary, so grep -I skips it; scan an extracted copy as well.
node_modules/.bin/asar extract "$app_path/Contents/Resources/app.asar" "$work/native-ai-asar"
if grep -rIl -E 'sk-[A-Za-z0-9]{20,}|ANTHROPIC_API_KEY=|OPENAI_API_KEY=|BEGIN (RSA |EC )?PRIVATE KEY' "$app_path" \
  "$work/native-ai-asar"; then
  printf 'The files above hold what looks like a credential.\n' >&2
  exit 1
fi

step 'Bind the bridge sockets under this home and the macOS socket limit'
NATIVE_AI_REAL_HOME_SOCKETS=1 node --test apps/desktop/tests/socket-path-matrix.test.ts

step 'Check the packaged binary, Launch Services and the coordinator utility in real Electron'
export NATIVE_AI_PACKAGED_APP="$PWD/$app_path/Contents/MacOS/Native AI Coordinator"
export ELECTRON_PATH="$PWD/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
export NATIVE_AI_LAUNCH_SERVICES=1
node --test --test-concurrency=1 --test-timeout=300000 'apps/desktop/tests/electron/*.test.ts'

printf '\nBuilt and checked:\n'
find "$PWD/apps/desktop/out/make" -type f \( -name '*.dmg' -o -name '*.zip' \) -print
