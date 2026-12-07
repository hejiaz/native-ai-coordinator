#!/usr/bin/env bash
set -euo pipefail

VALIDATION_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${VALIDATION_DIR}/.." && pwd)"

# The checks run on the Node found here, which may be another release than the one a release build uses: that one is
# the release .node-version pins, printed beside the one found. NATIVE_AI_NODE names a specific Node binary when the
# one on PATH is missing or not the one to run.
select_node() {
  local candidate="${NATIVE_AI_NODE:-$(command -v node || true)}"
  if [[ -n "${candidate}" ]] && "${candidate}" -e '' >/dev/null 2>&1; then
    printf '%s\n' "${candidate}"
    return
  fi
  printf '%s\n' "No working Node found; put the release .node-version names on PATH or set NATIVE_AI_NODE." >&2
  exit 1
}

NODE_BIN="$(select_node)"
export CI=1
export NATIVE_AI_OFFLINE=1
export NATIVE_AI_LIVE_PROBES=0
# OFFLINE_TEST_RESULTS_DIR lets a wrapping gate keep the executed-test NDJSON reports.
if [[ -n "${OFFLINE_TEST_RESULTS_DIR:-}" ]]; then
  TEST_RESULTS_DIR="${OFFLINE_TEST_RESULTS_DIR}"
  mkdir -p "${TEST_RESULTS_DIR}"
else
  TEST_RESULTS_DIR="$(mktemp -d)"
  trap 'rm -rf "${TEST_RESULTS_DIR}"' EXIT
fi

run_step() {
  local label="$1"
  local directory="$2"
  shift 2
  printf '\n==> %s\n' "${label}"
  (
    cd "${directory}"
    "$@"
  )
}

# Each test step runs bounded (validation/lib/bounded-run.mjs), and each test under its own timeout, so no hang can stall
# the gate; a step that outlives its bound is ended and names what was still running.
TEST_STEP_BOUND_SECONDS="${TEST_STEP_BOUND_SECONDS:-1800}"
run_test_step() {
  local label="$1"
  local directory="$2"
  local report="$3"
  shift 3
  run_step "${label}" "${directory}" \
    "${NODE_BIN}" "${REPO_ROOT}/validation/lib/bounded-run.mjs" "${TEST_STEP_BOUND_SECONDS}" \
    "${NODE_BIN}" --test --test-timeout=180000 \
    --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter="${REPO_ROOT}/validation/lib/executed-test-reporter.mjs" \
    --test-reporter-destination="${report}" \
    "$@"
}

require_file() {
  if [[ ! -f "$1" ]]; then
    printf 'Missing required file: %s\n' "$1" >&2
    exit 1
  fi
}

NATIVE_AI_DIR="${REPO_ROOT}/native-ai"
NATIVE_TSC="${NATIVE_AI_DIR}/node_modules/typescript/bin/tsc"
VITE="${NATIVE_AI_DIR}/node_modules/vite/bin/vite.js"

require_file "${NATIVE_TSC}"
require_file "${VITE}"

printf 'Offline validation with %s (%s); release builds use Node %s, which .node-version pins.\n' "${NODE_BIN}" \
  "$("${NODE_BIN}" --version)" "$(tr -d '[:space:]' < "${REPO_ROOT}/.node-version")"
printf 'Live provider probes and native bridge round trips are intentionally excluded.\n'

# The whitespace check takes a second, so it runs before the long suites and fails the gate at once.
# Against HEAD so staged edits are checked too; a clean checkout has nothing to check.
run_step "git diff whitespace check" "${REPO_ROOT}" git diff --check HEAD

run_test_step "validation contract self-tests" "${REPO_ROOT}" \
  "${TEST_RESULTS_DIR}/validation.ndjson" "validation/tests/*.test.mjs"
run_test_step "native-ai tests" "${NATIVE_AI_DIR}" \
  "${TEST_RESULTS_DIR}/native-ai.ndjson" \
  "packages/*/test/*.test.ts" \
  "packages/*/tests/*.test.ts" \
  "packages/*/tests/*.test.js" \
  "apps/*/tests/*.test.ts"
# The real-Chrome tests drive the shipped extension against local fixture pages only; they need a Chrome to run.
if [[ -n "${CHROME_PATH:-}" ]]; then
  run_test_step "native bridge in real Chrome" "${NATIVE_AI_DIR}" \
    "${TEST_RESULTS_DIR}/native-ai-chrome.ndjson" --test-concurrency=1 \
    "packages/native-bridge/tests/chrome/*.test.js"
else
  printf '\n==> native bridge in real Chrome: NOT_RUN (set CHROME_PATH to run it)\n'
fi
# The real-Electron tests need the pinned Electron binary (ELECTRON_PATH) or the packaged app, and each reports NOT_RUN
# without it; the check of the release that binary is unpacked from needs neither.
run_test_step "desktop in real Electron" "${NATIVE_AI_DIR}" \
  "${TEST_RESULTS_DIR}/native-ai-electron.ndjson" --test-concurrency=1 \
  "apps/desktop/tests/electron/*.test.ts"
run_step "native-ai typecheck" "${NATIVE_AI_DIR}" \
  "${NODE_BIN}" "${NATIVE_TSC}" -p tsconfig.json
run_step "desktop typecheck (includes renderer .tsx)" "${NATIVE_AI_DIR}" \
  "${NODE_BIN}" "${NATIVE_TSC}" -p apps/desktop/tsconfig.json
run_step "native-ai endpoint smoke" "${NATIVE_AI_DIR}" \
  "${NODE_BIN}" packages/endpoint/smoke.ts
run_step "desktop main build" "${NATIVE_AI_DIR}/apps/desktop" \
  "${NODE_BIN}" "${VITE}" build --config vite.main.config.ts
run_step "desktop preload build" "${NATIVE_AI_DIR}/apps/desktop" \
  "${NODE_BIN}" "${VITE}" build --config vite.preload.config.ts
run_step "desktop utility build" "${NATIVE_AI_DIR}/apps/desktop" \
  "${NODE_BIN}" "${VITE}" build --config vite.worker.config.ts
# Forge packages only .vite, so a main-process bundle may load only Node built-ins, electron, and its own chunks.
run_step "desktop bundles load no unpackaged modules" "${NATIVE_AI_DIR}/apps/desktop" \
  "${NODE_BIN}" --input-type=module - .vite/build <<'NODE'
import { readdir, readFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { join } from 'node:path';

const directory = process.argv[2];
const allowed = new Set(['electron', ...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
const unpackaged = [];
for (const name of (await readdir(directory)).filter((file) => file.endsWith('.cjs')).sort()) {
  const source = await readFile(join(directory, name), 'utf8');
  for (const match of source.matchAll(/\brequire\((?:"([^"]+)"|'([^']+)')\)/g)) {
    const specifier = match[1] ?? match[2];
    if (!specifier.startsWith('.') && !allowed.has(specifier)) unpackaged.push(`${name}: ${specifier}`);
  }
}
if (unpackaged.length > 0) throw new Error(`Desktop bundles load modules the packaged app does not ship:\n${unpackaged.join('\n')}`);
console.log('Desktop bundles load only Node built-ins, electron, and bundled chunks.');
NODE
run_step "desktop renderer build" "${NATIVE_AI_DIR}/apps/desktop" \
  "${NODE_BIN}" "${VITE}" build --config vite.renderer.config.ts
run_step "desktop remote-control build" "${NATIVE_AI_DIR}/apps/desktop" \
  "${NODE_BIN}" "${VITE}" build --config vite.remote.config.ts

run_step "JSON parse validation" "${REPO_ROOT}" \
  "${NODE_BIN}" --input-type=module - "${REPO_ROOT}" <<'NODE'
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const root = process.argv[2];
const excludedDirectories = new Set([
  '.git',
  '.vite',
  'dist',
  'node_modules',
  'out',
]);
// JSON_PARSE_SKIP lists path fragments, separated by ":", for folders whose .json files are payloads rather than
// JSON documents.
const skippedFragments = (process.env.JSON_PARSE_SKIP ?? '').split(':').filter(Boolean);
let count = 0;

async function validate(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!excludedDirectories.has(entry.name)) {
        await validate(path);
      }
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.json')) {
      continue;
    }
    if (skippedFragments.some((fragment) => path.includes(fragment))) {
      continue;
    }
    try {
      JSON.parse(await readFile(path, 'utf8'));
      count += 1;
    } catch (error) {
      throw new Error(`Invalid JSON: ${path}: ${error.message}`);
    }
  }
}

await validate(root);
console.log(`Validated ${count} JSON files.`);
NODE

printf '\nOffline validation passed. Live/native/macOS items remain NOT_RUN.\n'
