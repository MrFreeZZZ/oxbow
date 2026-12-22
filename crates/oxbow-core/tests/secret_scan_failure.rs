//! This test binary has its own Git program setting.
#![cfg(unix)]
mod support;

use oxbow_core::{Action, Repo, console};
use std::os::unix::fs::PermissionsExt;
use support::Fixture;

// Each shim changes the program setting for this test binary.
static GIT_PROGRAM: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[test]
fn git_index_path_is_exact_and_is_rechecked_after_the_scan() {
    let _guard = GIT_PROGRAM.lock().unwrap();
    let mut fx = Fixture::new();
    fx.commit("base", "base", "First");
    fx.write("demo", concat!("DB_PASS", "WORD=", "syntheticHidden345\n"));
    fx.git(&["add", "demo"]);
    for path in [".git/alternate \r", ".git/second"] {
        std::fs::copy(fx.path().join(".git/index"), fx.path().join(path)).unwrap();
    }
    fx.git(&["restore", "--staged", "demo"]);
    let repo = Repo::open(fx.path()).unwrap();
    let executable = fx.path().join(".git/git-shim");
    fx.write(
        ".git/git-shim",
        r#"#!/bin/sh
if test -z "$GIT_INDEX_FILE"; then
    export GIT_INDEX_FILE="$(printf '.git/alternate \r')"
    if test -e .git/switched; then export GIT_INDEX_FILE=.git/second; fi
fi
case " $* " in
    *" diff --cached "*) if test -e .git/switch; then touch .git/switched; fi ;;
esac
exec git "$@"
"#,
    );
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
    oxbow_core::config::set_git_program(Some(executable));
    assert_eq!(repo.staged_secrets().unwrap().len(), 1);
    fx.write(".git/switch", "");
    assert!(matches!(repo.staged_secrets(), Err(oxbow_core::Error::Changed(_))));
    oxbow_core::config::set_git_program(None);
}

#[test]
fn scan_failure_never_exports_git_output() {
    let _guard = GIT_PROGRAM.lock().unwrap();
    let mut fx = Fixture::new();
    fx.commit("base", "base", "First");
    fx.write("demo", "safe");
    fx.git(&["add", "demo"]);
    let repo = Repo::open(fx.path()).unwrap();
    let action = Action::Commit {
        message: "Example".into(),
        amend: false,
        empty: false,
        no_verify: false,
        secret_approval: None,
        skip_checks: false,
        sign_off: false,
        changelist: None,
    };
    for (count, stderr) in [(0, false), (1, false), (1, true), (51, false)] {
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join("git");
        std::fs::write(
            &executable,
            format!(
                r#"#!/bin/sh
case " $* " in
  *" diff --cached "*" --no-textconv "*)
    if test {count} = 0; then git "$@" | head -n 3; exit 0; fi
    printf 'diff --git a/demo b/demo\n--- a/demo\n+++ b/demo\n@@ -0,0 +1,{count} @@\n'
    i=0
    while [ "$i" -lt {count} ]; do echo '+DB_PASSWORD=syntheticHidden345'; i=$((i+1)); done
    if {stderr}; then echo 'syntheticHidden678' >&2; fi
    exit 1 ;;
esac
exec git "$@"
"#
            ),
        )
        .unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        oxbow_core::config::set_git_program(Some(executable));
        let result = console::scope(Some(fx.path()), console::EntryKind::Action, "Commit", || {
            repo.perform(&action)
        });
        let error = result.unwrap_err();
        let failure = repo.explain_failure(&action, &error);
        assert!(failure.secrets.is_none());
        assert!(!serde_json::to_string(&failure).unwrap().contains("syntheticHidden"));
        assert!(!error.to_string().contains("syntheticHidden"));
        let log = std::fs::read_to_string(fx.path().join(".git/oxbow/console.jsonl")).unwrap();
        assert!(!log.contains("syntheticHidden"));
        assert_eq!(fx.git(&["log", "-1", "--format=%s"]), "First");
        let new = dir.path().join("new");
        std::fs::create_dir(&new).unwrap();
        std::fs::write(new.join("demo"), "safe").unwrap();
        let error = oxbow_core::setup::create_repo(&oxbow_core::NewRepoOptions {
            path: new.clone(),
            branch: "main".into(),
            readme: false,
            gitignore: None,
            license: None,
            commit: true,
        })
        .unwrap_err();
        assert!(!error.to_string().contains("syntheticHidden"));
        assert!(!new.join(".git/refs/heads/main").exists());
        oxbow_core::config::set_git_program(None);
    }
}
