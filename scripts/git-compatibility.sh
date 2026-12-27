#!/usr/bin/env bash
# One compatibility job. Keep Cargo's toolchain and cache but give Git a clean profile.
set -euo pipefail

hash=${1:?expected sha1 or sha256}
refs=${2:?expected files or reftable}
version=${3:-2.98.0}
case "$hash:$refs" in
  sha1:files|sha1:reftable|sha256:files|sha256:reftable) ;;
  *) exit 2 ;;
esac
out="target/git-compatibility/$hash-$refs"
if [[ "$version" == legacy ]]; then out="target/git-compatibility/legacy-$hash-$refs"; fi
mkdir -p "$out"
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"
HOME=$(mktemp -d)
export HOME XDG_CONFIG_HOME="$HOME/.config" GIT_CONFIG_NOSYSTEM=1 CARGO_TERM_COLOR=never
export GIT_DEFAULT_HASH="$hash"
unset GIT_DEFAULT_REF_FORMAT GIT_DEFAULT_REF_STORAGE_FORMAT GIT_DEFAULT_OBJECT_STORAGE_FORMAT
unset GIT_REF_STORAGE_FORMAT GIT_REFERENCE_BACKEND GIT_OBJECT_STORAGE_FORMAT GIT_OBJECT_DIRECTORY
unset GIT_CONFIG_GLOBAL GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
{
  git rev-parse --verify HEAD
  uname -smr
  command -v git
  git version --build-options
} | tee "$out/formats.log"
git_version=$(git version)
case "$version" in
  legacy)
    [[ "$hash:$refs" == sha1:files ]]
    if ! grep -Eq '^git version 2\.(4[5-9]|[5-8][0-9]|9[0-7])\.' "$out/formats.log"; then
      echo "The legacy check requires Git 2.45 through 2.97." >&2
      exit 1
    fi
    flag=--show-ref-format
    ;;
  *)
    [[ "$git_version" == "git version $version" ]]
    export GIT_DEFAULT_REF_STORAGE_FORMAT="$refs"
    flag=--show-ref-storage-format
    ;;
esac

{
  git init -q "$HOME/probe"
  actual_hash=$(git -C "$HOME/probe" rev-parse --show-object-format)
  actual_refs=$(git -C "$HOME/probe" rev-parse "$flag")
  echo "Requested $hash/$refs, observed $actual_hash/$actual_refs"
  [[ "$actual_hash:$actual_refs" == "$hash:$refs" ]]
  if [[ "$version" != legacy ]]; then
    [[ "$(git -C "$HOME/probe" rev-parse --show-object-storage-format)" == files ]]
  fi
} | tee -a "$out/formats.log"

failed=0
IFS=. read -r major minor _ <<< "${git_version#git version }"
[[ "$major" =~ ^[0-9]+$ && "$minor" =~ ^[0-9]+$ ]]
# Rust's harness reports a version-gated early return as a pass. Keep the tests
# enabled, but distinguish those returns from exercised cases in the artifact.
run_suite() {
  local name=$1
  shift
  local log="$out/$name.log"
  if ! cargo test --locked --no-fail-fast "$@" > "$log" 2>&1; then
    failed=1
    grep -E 'FAILED|panicked|^error' "$log" || tail -30 "$log"
  fi
  awk -v suite="$name" -v major="$major" -v minor="$minor" '
    BEGIN {
      minimum["disabled_hook_is_not_blamed_for_cleanup"] = 98
      minimum["host_include_is_rechecked_before_force_push"] = 98
      minimum["a_remote_only_in_a_matching_host_include_protects_published_commits"] = 98
      minimum["unsupported_repo_is_never_staged"] = 98
      minimum["custom_storage_cannot_look_like_empty_history"] = 98
      minimum["forced_storage_cannot_hide_or_replace_a_repository"] = 98
      minimum["a_late_clone_refusal_leaves_the_checkout_and_reports_its_location"] = 98
      minimum["mixed_storage_is_checked_even_if_history_has_no_submodules"] = 98
      minimum["reftable_undo_restores_the_branch_index_and_original_tag_object"] = 49
      minimum["reftable_keeps_live_stashes_and_their_parents_out_of_recovery"] = 49
      minimum["reftable_repositories_use_gits_reflog_reader_when_supported"] = 49
      minimum["reftable_pull_keeps_automatic_updates_off_for_a_backup_in_range"] = 49
    }
    function older_than(major_min, minor_min) {
      return major < major_min || (major == major_min && minor < minor_min)
    }
    # A test can re-exec its own binary with --exact. Only the last summary
    # before the next Cargo target describes the whole suite.
    function finish_target() {
      pass += passed
      fail += failures
      ignored += omitted
      passed = failures = omitted = 0
    }
    /^[[:space:]]+(Running |Doc-tests )/ { finish_target() }
    /^test result:/ {
      passed = $4
      omitted = $8
      # Never hide a failed child, even if its parent reports success.
      if ($6 > failures) failures = $6
    }
    / \.\.\. ignored/ {print}
    /^test .* \.\.\. ok$/ {
      if ($2 in minimum && older_than(2, minimum[$2])) {
        skipped++
        printf "%s skipped: requires Git 2.%d\n", $2, minimum[$2]
      }
      if (older_than(2, 49) && $2 == "candidate_pages_cover_every_tip_once")
        print "candidate pages: only the migration step skipped (requires Git 2.49)"
    }
    END {
      finish_target()
      printf "%s: %d passed, %d failed, %d ignored, %d version skips\n", suite, pass-skipped, fail, ignored, skipped
      if (pass <= skipped || fail) exit 1
    }' "$log" | tee -a "$out/counts.log" || failed=1
}
: > "$out/counts.log"
run_suite core -p oxbow-core
run_suite app -p oxbow-app
export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=init.defaultBranch GIT_CONFIG_VALUE_0=main
export GIT_CONFIG_KEY_1=safe.bareRepository GIT_CONFIG_VALUE_1=explicit
run_suite protected -p oxbow-core --test formats --test history --test setup --test submodules --test tags --test worktrees
exit "$failed"
