mod support;

use std::sync::atomic::AtomicBool;

use oxbow_core::setup::{self, CloneOptions, NewRepoOptions};
use oxbow_core::{OperationKind, Repo};
use support::Fixture;

fn identity() {
    // A machine without ~/.gitconfig can still make the first commit in these tests.
    // SAFETY: set before any thread of this test binary runs git.
    unsafe {
        for (key, value) in [
            ("GIT_AUTHOR_NAME", "Alexander"),
            ("GIT_AUTHOR_EMAIL", "alexander@example.com"),
            ("GIT_COMMITTER_NAME", "Alexander"),
            ("GIT_COMMITTER_EMAIL", "alexander@example.com"),
        ] {
            std::env::set_var(key, value);
        }
    }
}

#[test]
fn new_repository_in_a_new_folder_gets_starter_files_and_a_first_commit() {
    identity();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("Developer").join("inventory-sync");
    let options = NewRepoOptions {
        path: path.clone(),
        branch: "main".into(),
        readme: true,
        gitignore: Some("rust".into()),
        license: Some("mit".into()),
        commit: true,
    };
    let plan = setup::plan_new_repo(&options).unwrap();
    assert!(!plan.exists);
    assert_eq!(plan.writes, ["README.md", ".gitignore", "LICENSE"]);
    assert_eq!(
        plan.commands.iter().map(|c| c.display()).collect::<Vec<_>>(),
        [
            format!("git init -b main {}", path.display()),
            "git add --all".into(),
            "git commit -m 'Initial commit'".into(),
        ]
    );

    setup::create_repo(&options).unwrap();
    let repo = Repo::open(&path).unwrap();
    assert_eq!(repo.head().unwrap().branch.as_deref(), Some("main"));
    assert_eq!(
        std::fs::read_to_string(path.join("README.md")).unwrap(),
        "# inventory-sync\n"
    );
    let ignore = std::fs::read_to_string(path.join(".gitignore")).unwrap();
    assert!(ignore.starts_with("# Rust\n") && ignore.contains("target") && ignore.contains(".DS_Store"));
    let license = std::fs::read_to_string(path.join("LICENSE")).unwrap();
    assert!(license.starts_with("MIT License") && !license.contains("[year]"));
    let glance = setup::glance(&path).unwrap();
    assert_eq!(
        (glance.branch.as_deref(), glance.changed, glance.upstream),
        (Some("main"), 0, false)
    );

    // Now it is a repository: the sheet offers to open it instead.
    let again = setup::plan_new_repo(&options).unwrap();
    assert_eq!(again.repository.as_deref(), Some(path.to_str().unwrap()));
    assert!(setup::create_repo(&options).is_err());
}

#[test]
fn new_repository_in_a_folder_with_files_keeps_them() {
    identity();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("notes");
    std::fs::create_dir(&path).unwrap();
    std::fs::write(path.join(".gitignore"), "*.tmp\n").unwrap();
    std::fs::write(path.join("todo.md"), "- ship\n").unwrap();
    let options = NewRepoOptions {
        path: path.clone(),
        branch: "trunk".into(),
        readme: true,
        gitignore: Some("node".into()),
        license: None,
        commit: false,
    };
    let plan = setup::plan_new_repo(&options).unwrap();
    assert_eq!((plan.exists, plan.entries), (true, 2));
    // No README in a folder that has files; its own .gitignore stays.
    assert!(plan.writes.is_empty());
    assert_eq!(plan.kept, [".gitignore"]);
    assert_eq!(plan.commands[0].display(), "git init -b trunk");

    setup::create_repo(&options).unwrap();
    assert_eq!(std::fs::read_to_string(path.join(".gitignore")).unwrap(), "*.tmp\n");
    let glance = setup::glance(&path).unwrap();
    assert_eq!((glance.branch.as_deref(), glance.changed), (Some("trunk"), 2));
}

#[test]
fn bad_branch_names_are_refused() {
    let options = |branch: &str| NewRepoOptions {
        path: std::env::temp_dir().join("never-made"),
        branch: branch.into(),
        readme: false,
        gitignore: None,
        license: None,
        commit: false,
    };
    for bad in ["", "-x", "a b", "a..b", "main.lock", "x/"] {
        assert!(setup::plan_new_repo(&options(bad)).is_err(), "{bad:?}");
    }
    assert!(setup::plan_new_repo(&options("feature/x")).is_ok());
}

#[test]
fn clone_probe_and_glance() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "one\n", "First");
    fx.git(&["switch", "-q", "-c", "topic"]);
    fx.commit("b.txt", "two\n", "Second");
    fx.git(&["switch", "-q", "main"]);
    let url = fx.path().display().to_string();

    let github = oxbow_core::github::Client::default();
    let probe = setup::probe_remote(&url, &github).unwrap();
    assert_eq!(probe.transport, "local");
    assert_eq!(probe.default_branch.as_deref(), Some("main"));
    assert_eq!(probe.branches, 2);
    assert_eq!(probe.commits, Some(1), "the commits of main, not of every branch");
    assert!(setup::probe_remote(&format!("{url}-missing"), &github).is_err());

    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("copy");
    let options = CloneOptions {
        url: url.clone(),
        path: target.clone(),
        submodules: true,
        shallow: false,
    };
    assert_eq!(
        setup::clone_command(&options).unwrap().display(),
        format!("git clone --recurse-submodules {url} {}", target.display())
    );
    let mut lines = Vec::new();
    setup::clone(&options, &mut |line| lines.push(line.text), &AtomicBool::new(false)).unwrap();
    assert!(lines.iter().any(|l| l.starts_with("Cloning into")));
    let glance = setup::glance(&target).unwrap();
    assert_eq!(glance.branch.as_deref(), Some("main"));
    assert!(glance.upstream && glance.ahead == 0 && glance.behind == 0);

    // The folder is taken now; a failed clone leaves nothing behind.
    assert!(setup::clone(&options, &mut |_| {}, &AtomicBool::new(false)).is_err());
    let failed = CloneOptions {
        url: format!("{url}-missing"),
        path: dir.path().join("nothing"),
        submodules: false,
        shallow: true,
    };
    assert!(setup::clone(&failed, &mut |_| {}, &AtomicBool::new(false)).is_err());
    assert!(!dir.path().join("nothing").exists());
}

#[cfg(target_os = "macos")]
#[test]
fn clone_gets_the_dialog_but_probes_and_timer_fetches_are_noninteractive() {
    use std::os::unix::fs::PermissionsExt;
    use std::process::Command;

    const CHILD: &str = "OXBOW_TEST_CLONE_ASKPASS";
    if let Some(path) = std::env::var_os(CHILD) {
        let root = std::path::PathBuf::from(path);
        oxbow_core::console::set_outside_dir(root.clone());
        let mut fx = Fixture::new();
        fx.git(&["remote", "add", "origin", "https://example.invalid/repo"]);
        oxbow_core::config::set_git_program(Some(root.join("git")));
        let target = root.join("copy");
        let options = CloneOptions {
            url: "https://example.invalid/repo".into(),
            path: target.clone(),
            submodules: true,
            shallow: false,
        };
        let mut output = Vec::new();
        let err = oxbow_core::console::scope(None, oxbow_core::console::EntryKind::Action, "Clone fixture", || {
            setup::clone(&options, &mut |line| output.push(line.text), &AtomicBool::new(false))
        })
        .unwrap_err();
        assert!(
            err.to_string().contains("fixture refusal after checking askpass"),
            "{err}"
        );
        assert!(!target.exists());
        std::fs::create_dir(&target).unwrap();
        assert!(setup::clone(&options, &mut |_| {}, &AtomicBool::new(false)).is_err());
        assert!(target.is_dir());
        assert!(!output.join("\n").contains("test-credential"));
        assert!(!err.to_string().contains("test-credential"));
        assert!(
            !serde_json::to_string(&oxbow_core::console::entries(None))
                .unwrap()
                .contains("test-credential")
        );

        assert!(setup::probe_remote(&options.url, &Default::default()).is_ok());
        let repo = Repo::open(fx.path()).unwrap();
        repo.run(&repo.auto_fetch().unwrap().command).unwrap();
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    let wrapper = dir.path().join("git");
    let real = oxbow_core::config::find_on_path("git").unwrap();
    std::fs::write(
        &wrapper,
        r#"#!/bin/sh
shift 2
case "$1" in
  clone)
    test -x "$SSH_ASKPASS" && test "$SSH_ASKPASS_REQUIRE" = force &&
      test "$GIT_ASKPASS" = /test-credential ||
      { echo 'clone did not keep Git askpass and add SSH askpass' >&2; exit 97; }
    test -z "${DISPLAY+x}" ||
      { echo 'clone set DISPLAY for askpass' >&2; exit 97; }
    shift
    for path do :; done
    mkdir -p "$path/.git"
    echo 'fixture refusal after checking askpass' >&2
    exit 128 ;;
  ls-remote|fetch)
    test -z "$GIT_ASKPASS" && test "$GIT_TERMINAL_PROMPT" = 0 &&
      test "$SSH_ASKPASS_REQUIRE" = never
    exit $? ;;
esac
exec "$OXBOW_TEST_REAL_GIT" "$@"
"#,
    )
    .unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).unwrap();
    let out = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "clone_gets_the_dialog_but_probes_and_timer_fetches_are_noninteractive",
        ])
        .env(CHILD, dir.path())
        .env("OXBOW_TEST_REAL_GIT", real)
        .env("GIT_ASKPASS", "/test-credential")
        .env_remove("DISPLAY")
        .env_remove("SSH_ASKPASS")
        .env_remove("SSH_ASKPASS_REQUIRE")
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stdout));
}

#[test]
fn glance_sees_a_merge_that_stopped() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "one\n", "First");
    fx.git(&["switch", "-q", "-c", "topic"]);
    fx.commit("a.txt", "topic\n", "Topic");
    fx.git(&["switch", "-q", "main"]);
    fx.commit("a.txt", "main\n", "Main");
    let _ = std::process::Command::new("git")
        .args(["merge", "topic"])
        .current_dir(fx.path())
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .output();
    let glance = setup::glance(fx.path()).unwrap();
    assert_eq!(glance.operation, Some(OperationKind::Merge));
    assert_eq!(glance.conflicts, 1);
}

#[test]
fn the_first_commit_waits_when_the_folder_holds_a_secret() {
    identity();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("billing");
    std::fs::create_dir(&path).unwrap();
    // A fake key, split so that secret scanners don't take this file for a leak.
    let key = concat!("AKIA", "Q7XKZ3M4P2LJ6WVB");
    std::fs::write(path.join("deploy.env"), format!("AWS_ACCESS_KEY_ID={key}\n")).unwrap();
    let options = NewRepoOptions {
        path: path.clone(),
        branch: "main".into(),
        readme: false,
        gitignore: None,
        license: None,
        commit: true,
    };
    let found = setup::create_repo(&options).unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].path, "deploy.env");
    // The repository is there with the file staged, and no commit yet.
    let repo = Repo::open(&path).unwrap();
    assert!(repo.head().unwrap().commit.is_none());
    assert_eq!(repo.working_tree().unwrap().staged.len(), 1);
}
