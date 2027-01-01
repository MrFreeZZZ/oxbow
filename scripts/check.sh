#!/usr/bin/env bash
# Runs the checks quietly: each one's full output goes to target/check/<name>.log, and only a
# one-line summary, or the errors of the checks that failed, reach the terminal.
#   scripts/check.sh            checks for changes since preview, excluding docs (auto)
#   scripts/check.sh agents     context selection and Git review snapshots
#   scripts/check.sh docs       Markdown, local code map, version pins and changelog
#   scripts/check.sh ui         Svelte front end: npm test, svelte-check
#   scripts/check.sh mockups    component lookup, fixtures and portable Svelte previews
#   scripts/check.sh core       oxbow-core: cargo fmt, clippy, cargo test -p oxbow-core
#   scripts/check.sh tauri      app/src-tauri: cargo fmt, clippy, cargo test -p oxbow-app
#   scripts/check.sh release    distribution, third-party notices, benchmarks and workflow validation
#   scripts/check.sh all        everything
# Several groups can be given at once: scripts/check.sh ui core
set -uo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
logs="$root/target/check"
mkdir -p "$logs"
cd "$root"

# What changed against preview: committed on this branch, staged, unstaged and untracked.
# Older clones without preview fall back to main.
changed_files() {
  # The newer fork point of the two, as either ref can be behind in a fresh clone.
  local bases base
  bases=$(for ref in refs/remotes/origin/preview refs/heads/preview; do git merge-base HEAD "$ref" 2>/dev/null; done)
  if [ -z "$bases" ]; then
    bases=$(for ref in refs/remotes/origin/main refs/heads/main; do git merge-base HEAD "$ref" 2>/dev/null; done)
  fi
  [ -n "$bases" ] || return 1
  base=$(git merge-base --independent $bases | head -n 1)
  { git diff --name-only "$base"; git ls-files --others --exclude-standard; } | sort -u
}

groups=("$@")
if [ ${#groups[@]} -eq 0 ] || [ "${groups[0]}" = auto ]; then
  if files=$(changed_files); then
    groups=()
    grep -qE '^scripts/(agent-(context|review|tools\.test)\.mjs|check\.sh)$' <<<"$files" && groups+=(agents)
    grep -qE '^app/(src/|tests/|package|tsconfig|svelte\.config|vite\.config|index\.html)' <<<"$files" && groups+=(ui)
    grep -qE '^(app/mockups/|scripts/mockups\.mjs)' <<<"$files" && groups+=(mockups)
    grep -qE '^(crates/|Cargo\.|rust-toolchain\.toml|rustfmt\.toml)' <<<"$files" && groups+=(core)
    grep -qE '^(app/src-tauri/|Cargo\.|rust-toolchain\.toml|scripts/tauri-mcp[./])' <<<"$files" && groups+=(tauri)
    grep -qE '^(BUILDING\.md|THIRD-PARTY-NOTICES\.txt|Cargo\.(toml|lock)|crates/[^/]+/Cargo\.toml|app/(package(-lock)?\.json|src-tauri/(Cargo\.toml|deb/|tauri\.conf\.json|update-channels\.json))|\.github/workflows/|app/e2e/(commitPerf|diffSyntaxPerf)\.mjs|scripts/(check\.sh|third-party-notices\.|diff-syntax-perf\.|commit-perf\.|git-compatibility|release\.|macos-(package|runner)\.|versioning\.|publish-release\.|updater-test\.))' <<<"$files" && groups+=(release)
    if [ ${#groups[@]} -eq 0 ]; then
      echo "check: no applicable automatic checks"
      exit 0
    fi
  else
    groups=(agents ui mockups core tauri release)
  fi
fi

want_agents=0 want_docs=0 want_ui=0 want_mockups=0 want_core=0 want_tauri=0 want_release=0
for g in "${groups[@]}"; do
  case $g in
    agents) want_agents=1 ;;
    docs) want_docs=1 want_agents=1 ;;
    ui) want_ui=1 ;;
    mockups) want_mockups=1 ;;
    core) want_core=1 ;;
    tauri) want_tauri=1 ;;
    release) want_release=1 ;;
    all) want_agents=1 want_docs=1 want_ui=1 want_mockups=1 want_core=1 want_tauri=1 want_release=1 ;;
    *) echo "check: unknown group '$g' (agents, docs, ui, mockups, core, tauri, release, all)" >&2; exit 2 ;;
  esac
done

passed=() failed=()

# run <name> <filter> <command…>: runs the command with its output in the log; on failure prints
# the lines the filter picks (the last 30 lines when it picks none), at most 60.
run() {
  local name=$1 filter=$2
  shift 2
  local log="$logs/$name.log"
  if "$@" >"$log" 2>&1; then
    passed+=("$name")
    return
  fi
  failed+=("$name")
  echo "✗ $name (full log: ${log#"$root"/})"
  local picked
  picked=$("$filter" <"$log" | head -n 60)
  [ -n "$picked" ] || picked=$(tail -n 30 "$log")
  sed 's/^/  /' <<<"$picked"
}

# Rust errors and warnings with their location and the source lines under them.
rust_errors() { grep -E -A6 '^(error|warning)(\[|:)' | grep -vE '^(warning|error): (build failed|could not compile|.* generated [0-9]+ warnings?)'; }
# Failing tests: their names, panics and assertion lines.
rust_tests() { grep -E '^(---- |thread .* panicked| *(left|right):|assertion|error(\[|:)|test .* FAILED)'; }
# Node's test runner: what the failing test files printed (the assertion and where) and their names.
node_tests() {
  grep -E '^(# |not ok )' \
    | grep -vE '^# (Subtest:|tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) |^# Node\.js |^# +at .*(node:internal|node_modules)'
}
# svelte-check: errors and warnings with their file.
svelte_errors() { grep -E -B1 -A2 '^(Error|Warn)'; }

ensure_node_modules() {
  [ -d app/node_modules ] || (cd app && npm ci --no-audit --no-fund) >"$logs/npm-install.log" 2>&1
}

if [ $want_agents = 1 ]; then
  run agent-tools node_tests node --test scripts/agent-tools.test.mjs
fi

if [ $want_release = 1 ]; then
  run commit-perf node_tests node --test scripts/commit-perf.test.mjs
  run diff-syntax-perf node_tests node --test scripts/diff-syntax-perf.test.mjs
  run distribution node_tests node --test scripts/release.test.mjs
  run macos-runner node_tests node --test scripts/macos-runner.test.mjs
  run updater-fixture cat node --check scripts/updater-test.mjs
  run actionlint cat actionlint -no-color
fi

if [ $want_docs = 1 ] || [ $want_ui = 1 ] || [ $want_mockups = 1 ] || [ $want_release = 1 ] || [ $want_tauri = 1 ]; then
  if ensure_node_modules; then
    if [ $want_release = 1 ] || [ $want_tauri = 1 ]; then
      # CI has already built the frontend. A standalone local check may start without target/.
      if [ "${GITHUB_ACTIONS:-}" = true ]; then
        run notices cat node scripts/third-party-notices.mjs --check
      else
        run notices cat node scripts/third-party-notices.mjs --write
      fi
    fi
    if [ $want_release = 1 ]; then
      run notices-tests node_tests node --test scripts/third-party-notices.test.mjs
    fi
    if [ $want_docs = 1 ]; then
      run docs-tests node_tests node --test scripts/check-docs.test.mjs
      run docs cat node scripts/check-docs.mjs
      if grep -q 'public checkout only' "$logs/docs.log"; then
        echo "docs: public checkout only (local notes absent)"
      fi
    fi
    if [ $want_ui = 1 ]; then
      run npm-test node_tests sh -c 'cd app && npm test'
      run svelte-check svelte_errors sh -c 'cd app && npm run check -- --output human'
    fi
    if [ $want_mockups = 1 ]; then
      run mockups node_tests node --test app/mockups/mockups.test.mjs
    fi
  else
    failed+=(npm-install)
    echo "✗ npm-install (full log: target/check/npm-install.log)"
    tail -n 20 "$logs/npm-install.log" | sed 's/^/  /'
  fi
fi

if [ $want_core = 1 ] || [ $want_tauri = 1 ]; then
  run fmt cat cargo fmt --all --check -- --color never
  if [ $want_tauri = 1 ]; then
    run tauri-mcp-config node_tests node --test scripts/tauri-mcp.test.mjs
    run clippy rust_errors cargo clippy --workspace --all-targets -- -D warnings
  else
    run clippy rust_errors cargo clippy -p oxbow-core --all-targets -- -D warnings
  fi
  [ $want_core = 1 ] && run test-core rust_tests cargo test -p oxbow-core
  [ $want_tauri = 1 ] && run test-tauri rust_tests cargo test -p oxbow-app
fi

if [ ${#failed[@]} -eq 0 ]; then
  echo "check: all green (${passed[*]})"
  exit 0
fi
echo "check: FAILED ${failed[*]}${passed[*]:+; passed ${passed[*]}}"
exit 1
