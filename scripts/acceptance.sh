#!/usr/bin/env bash
# Runs the acceptance scenarios (app/e2e/scenarios.mjs; docs/testing/acceptance.md says what each checks)
# on the real app: built with `tauri build`, opened under Xvfb and driven through tauri-driver,
# with real git on fixtures made afresh. Linux only, as tauri-driver has no macOS WebDriver; the
# Mac checklist in docs/testing/acceptance.md covers the rest.
#   scripts/acceptance.sh                  build the app, then run every scenario
#   scripts/acceptance.sh staging two      only the scenarios whose name has one of these words
#   OXBOW_LOCAL_MCP=1 scripts/acceptance.sh  build and check a local app through Tauri MCP
# Prints one line a scenario; logs and a picture of each failure go to target/acceptance/.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd -P)
local_mcp=${OXBOW_LOCAL_MCP:-0}
if [ "$local_mcp" = 1 ] && command -v node >/dev/null; then
  node "$root/scripts/tauri-mcp.mjs" require-server
fi

out="$root/target/acceptance"
rm -rf "$out"
mkdir -p "$out"

missing=()
for tool in tauri-driver WebKitWebDriver Xvfb node git; do
  command -v "$tool" >/dev/null || missing+=("$tool")
done
app=${OXBOW_APP:-}
if [ -z "$app" ]; then
  command -v npx >/dev/null || missing+=(npx)
fi
if [ ${#missing[@]} -gt 0 ]; then
  echo "acceptance: missing ${missing[*]}." >&2
  echo "  sudo apt-get install webkit2gtk-driver xvfb; cargo install tauri-driver --locked" >&2
  exit 2
fi

if [ -z "$app" ]; then
  echo "acceptance: building the app (log: target/acceptance/build.log)…"
  target="$root/target"
  args=(--no-bundle)
  if [ "$local_mcp" = 1 ]; then
    target="$root/target/tauri-mcp-acceptance"
    args+=(--features tauri-mcp-test --config "$root/app/src-tauri/tauri.mcp-test.conf.json")
  fi
  if ! (
    cd "$root/app" || exit
    if [ "$local_mcp" = 1 ]; then export CARGO_TARGET_DIR="$target"; fi
    npx tauri build "${args[@]}"
  ) >"$out/build.log" 2>&1; then
    tail -n 20 "$out/build.log" >&2
    exit 1
  fi
  app="$target/release/oxbow"
fi
app=$(cd "$(dirname "$app")" && pwd)/$(basename "$app")

# Everything the app keeps (settings, recent repositories, drafts) goes to a folder of this run.
home=$(mktemp -d)
pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
  rm -rf "$home" 2>/dev/null || true
}
trap cleanup EXIT

if [ -z "${DISPLAY:-}" ]; then
  export DISPLAY=:97
  Xvfb "$DISPLAY" -screen 0 1600x1000x24 -nolisten tcp >"$out/xvfb.log" 2>&1 &
  pids+=($!)
  sleep 1
fi

export HOME="$home/home" XDG_CONFIG_HOME="$home/config" XDG_DATA_HOME="$home/data" XDG_CACHE_HOME="$home/cache"
mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME"
export GIT_CONFIG_GLOBAL="$HOME/.gitconfig"
git config --global user.name "Acceptance"
git config --global user.email "acceptance@example.com"
git config --global init.defaultBranch main
git config --global safe.bareRepository explicit
# The fixtures' submodules come from folders, which git refuses for submodules by default.
git config --global protocol.file.allow always

tauri-driver --port 4444 >"$out/driver.log" 2>&1 &
pids+=($!)
for _ in $(seq 50); do
  curl -s http://127.0.0.1:4444/status >/dev/null 2>&1 && break
  sleep 0.2
done

OXBOW_APP="$app" OXBOW_HOME="$home" OXBOW_OUT="$out" node "$root/app/e2e/run.mjs" "$@"
