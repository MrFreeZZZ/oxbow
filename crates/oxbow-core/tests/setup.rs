mod support;

use std::sync::atomic::AtomicBool;

use oxbow_core::setup::{self, CloneOptions, NewRepoOptions};
use oxbow_core::{OperationKind, Repo};
use support::Fixture;

fn identity() -> bool {
    support::in_child(|cmd| {
        for role in ["AUTHOR", "COMMITTER"] {
            cmd.env(format!("GIT_{role}_NAME"), "Alexander")
                .env(format!("GIT_{role}_EMAIL"), "alexander@example.com");
        }
    })
}

#[test]
fn new_repository_in_a_new_folder_gets_starter_files_and_a_first_commit() {
    if !identity() {
        return;
    }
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
    if !identity() {
        return;
    }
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
    std::fs::create_dir(&failed.path).unwrap();
    assert!(setup::clone(&failed, &mut |_| {}, &AtomicBool::new(false)).is_err());
    assert_eq!(std::fs::read_dir(&failed.path).unwrap().count(), 0);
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
    if !identity() {
        return;
    }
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

fn proposed(path: &std::path::Path) -> NewRepoOptions {
    NewRepoOptions {
        path: path.into(),
        branch: "main".into(),
        readme: true,
        gitignore: Some("rust".into()),
        license: Some("mit".into()),
        commit: true,
    }
}

#[test]
fn create_rechecks_destination_before_init() {
    let dir = tempfile::tempdir().unwrap();
    let options = proposed(&dir.path().join("repo"));
    assert!(setup::plan_new_repo(&options).unwrap().repository.is_none());
    std::fs::create_dir(&options.path).unwrap();
    std::fs::write(options.path.join(".git"), "gitdir: broken").unwrap();
    assert!(setup::plan_new_repo(&options).is_err());
    assert!(setup::create_repo(&options).is_err());
    assert_eq!(
        std::fs::read_to_string(options.path.join(".git")).unwrap(),
        "gitdir: broken"
    );
    assert!(!options.path.join("README.md").exists());
}

#[test]
fn unsupported_repo_is_never_staged() {
    if !support::git_at_least(2, 98) {
        return;
    }
    if !support::in_child(|_| {}) {
        return;
    }
    let mut fx = Fixture::new();
    let dir = tempfile::tempdir().unwrap();
    let mut options = proposed(&dir.path().join("repo"));
    assert!(setup::plan_new_repo(&options).unwrap().repository.is_none());
    fx.git(&[
        "init",
        "-q",
        "--object-storage-format=files://alt",
        "-b",
        "main",
        options.path.to_str().unwrap(),
    ]);
    fx.path = options.path.clone();
    fx.write("work.txt", "private");
    let config = std::fs::read(fx.path().join(".git/config")).unwrap();
    for check in [true, false] {
        oxbow_core::set_secrets_check(check, &[]);
        for commit in [true, false] {
            options.commit = commit;
            assert!(setup::create_repo(&options).is_err());
            assert_eq!(fx.git(&["ls-files", "--stage"]), "");
            assert!(setup::plan_new_repo(&options).is_err());
            assert_eq!(fx.git(&["status", "--porcelain=v2"]), "? work.txt");
            assert_eq!(fx.git(&["for-each-ref"]), "");
            assert_eq!(std::fs::read(fx.path().join(".git/config")).unwrap(), config);
            assert_eq!(std::fs::read(fx.path().join("work.txt")).unwrap(), b"private");
        }
    }
}

#[cfg(unix)]
fn git_wrapper(dir: &std::path::Path, script: &str) {
    use std::os::unix::fs::PermissionsExt;
    let git = dir.join("git");
    let real = oxbow_core::config::find_on_path("git").unwrap();
    std::fs::write(
        &git,
        format!(
            "#!/bin/sh\nreal='{}'\n{script}\nexec \"$real\" \"$@\"\n",
            real.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&git, std::fs::Permissions::from_mode(0o700)).unwrap();
    oxbow_core::config::set_git_program(Some(git));
}

#[cfg(unix)]
#[test]
fn init_never_replaces_a_new_template_or_follows_a_symlink() {
    if !identity() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    for file in ["README.md", ".gitignore", "LICENSE"] {
        for link in [false, true] {
            let path = dir.path().join(format!("{file}-{link}"));
            std::fs::create_dir(&path).unwrap();
            let options = proposed(&path);
            let write = if link { "ln -s missing" } else { "echo private >" };
            git_wrapper(
                dir.path(),
                &format!(
                    r#"if test "$3" = init && test "$PWD" = '{}'; then
  "$real" "$@" || exit 1
  {write} {file}
  exit $?
fi"#,
                    path.canonicalize().unwrap().display()
                ),
            );
            assert!(setup::plan_new_repo(&options).unwrap().writes.iter().any(|f| f == file));
            assert!(setup::create_repo(&options).is_err(), "{file}");
            if link {
                assert_eq!(
                    std::fs::read_link(path.join(file)).unwrap(),
                    std::path::Path::new("missing")
                );
                assert!(!path.join("missing").exists());
            } else {
                assert_eq!(std::fs::read(path.join(file)).unwrap(), b"private\n");
            }
            assert!(!path.join(".git/index").exists());
            assert!(Repo::open(&path).unwrap().refs().unwrap().is_empty());
        }
    }
}

#[cfg(unix)]
#[test]
fn clone_cleans_partial_files_on_error_and_stop() {
    use std::time::{Duration, Instant};

    use oxbow_core::Error;

    if !support::in_child(|_| {}) {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    git_wrapper(
        dir.path(),
        r#"if test "$3" = clone; then
  # The URL and destination follow all clone options, including --progress.
  while test "$#" -gt 2; do shift; done
  mkdir -p "$2/.git/objects" || exit 1
  echo partial > "$2/.git/objects/pack" || exit 1
  case "$1" in
    fail) exit 128 ;;
    stop) echo waiting >&2; exec sleep 15 ;;
    *) exit 2 ;;
  esac
fi"#,
    );
    let neighbor = dir.path().join("neighbor");
    std::fs::write(&neighbor, "mine").unwrap();
    for (existing, stop) in [(false, false), (false, true), (true, false), (true, true)] {
        let options = CloneOptions {
            url: if stop { "stop" } else { "fail" }.into(),
            path: dir.path().join(format!("target {existing} {stop}")),
            submodules: false,
            shallow: false,
        };
        if existing {
            std::fs::create_dir(&options.path).unwrap();
        }
        let cancel = AtomicBool::new(false);
        let mut stopped_at = None;
        let result = setup::clone(
            &options,
            &mut |line| {
                if line.text == "waiting" {
                    stopped_at = Some(Instant::now());
                    cancel.store(true, std::sync::atomic::Ordering::Relaxed);
                }
            },
            &cancel,
        );
        if stop {
            assert!(matches!(result, Err(Error::Cancelled)), "{result:?}");
            assert!(stopped_at.expect("clone was waiting").elapsed() < Duration::from_secs(8));
        } else {
            assert!(
                matches!(result, Err(Error::Command { code: Some(128), .. })),
                "{result:?}"
            );
        }
        if existing {
            assert_eq!(std::fs::read_dir(&options.path).unwrap().count(), 0);
        } else {
            assert!(!options.path.exists());
        }
        assert_eq!(std::fs::read(&neighbor).unwrap(), b"mine");
        assert!(!std::fs::read_dir(dir.path()).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".oxbow-clone-")
        }));
    }
}

#[cfg(unix)]
#[test]
fn failed_clone_keeps_an_unrelated_destination() {
    if !support::in_child(|_| {}) {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("target");
    git_wrapper(
        dir.path(),
        &format!(
            r#"if test "$3" = clone; then
  mkdir -p '{0}'
  echo private > '{0}/foreign'
  exit 128
fi"#,
            path.display()
        ),
    );
    let options = CloneOptions {
        url: dir.path().join("source").display().to_string(),
        path: path.clone(),
        submodules: false,
        shallow: false,
    };
    assert!(setup::clone(&options, &mut |_| {}, &AtomicBool::new(false)).is_err());
    assert_eq!(std::fs::read(path.join("foreign")).unwrap(), b"private\n");
}

#[test]
fn clone_keeps_the_checkout_if_the_destination_is_taken_during_transfer() {
    let mut fx = Fixture::new();
    fx.commit("a", "sample", "Root");
    for existing in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("target");
        if existing {
            std::fs::create_dir(&path).unwrap();
        }
        let options = CloneOptions {
            url: fx.path().display().to_string(),
            path: path.clone(),
            submodules: false,
            shallow: false,
        };
        let error = setup::clone(
            &options,
            &mut |_| {
                std::fs::create_dir_all(&path).unwrap();
                std::fs::write(path.join("a"), "foreign").unwrap();
            },
            &AtomicBool::new(false),
        )
        .unwrap_err();
        assert_eq!(std::fs::read(path.join("a")).unwrap(), b"foreign");
        assert!(!path.join(".git").exists());
        let parent = if existing { path.as_path() } else { dir.path() };
        let checkout = std::fs::read_dir(parent)
            .unwrap()
            .map(|entry| entry.unwrap())
            .find(|entry| entry.file_name().to_string_lossy().starts_with(".oxbow-clone-"))
            .unwrap()
            .path()
            .join("repo");
        assert!(error.to_string().contains(&checkout.display().to_string()), "{error}");
        assert_eq!(std::fs::read(checkout.join("a")).unwrap(), b"sample");
    }
}

#[test]
fn custom_storage_cannot_look_like_empty_history() {
    if !support::git_at_least(2, 98) {
        eprintln!("custom storage requires Git 2.98");
        return;
    }
    for flag in [
        "--object-storage-format=files://alt",
        "--ref-storage-format=files://refs-other",
        "--ref-storage-format=reftable://refs-other",
    ] {
        let mut fx = Fixture::new();
        fx.git(&["init", "-q", "-b", "main", flag, "nested"]);
        fx.path.push("nested");
        fx.git(&["config", "user.name", "Test"]);
        fx.git(&["config", "user.email", "test@example.org"]);
        let oid = fx.commit("a", "original", "Root");
        assert!(Repo::open(fx.path()).is_err(), "{flag}");
        assert!(setup::create_repo(&proposed(fx.path())).is_err());
        assert_eq!(fx.git(&["rev-parse", "HEAD"]), oid);
        assert!(fx.git(&["status", "--porcelain=v2"]).is_empty());
    }
}

#[test]
fn forced_storage_cannot_hide_or_replace_a_repository() {
    const SOURCE: &str = "OXBOW_STORAGE_SOURCE";
    if let Some(path) = std::env::var_os(SOURCE) {
        let options = proposed(std::path::Path::new(&path));
        assert!(Repo::open(&options.path).is_err());
        assert!(setup::plan_new_repo(&options).is_err());
        assert!(setup::create_repo(&options).is_err());
        return;
    }
    if !support::git_at_least(2, 98) {
        return;
    }
    for (flag, key, value) in [
        (
            "--object-storage-format=files://alt",
            "GIT_OBJECT_STORAGE_FORMAT",
            "files",
        ),
        (
            "--object-storage-format=files",
            "GIT_OBJECT_STORAGE_FORMAT",
            "files://alt",
        ),
        ("--object-storage-format=files", "GIT_OBJECT_DIRECTORY", ".git/alt"),
        ("--ref-storage-format=files", "GIT_REF_STORAGE_FORMAT", "reftable"),
        ("--ref-storage-format=reftable", "GIT_REFERENCE_BACKEND", "files"),
        (
            "--ref-storage-format=reftable://refs-other",
            "GIT_REF_STORAGE_FORMAT",
            "reftable",
        ),
    ] {
        let mut fx = Fixture::new();
        fx.git(&["init", "-q", "-b", "main", flag, "nested"]);
        fx.path.push("nested");
        for populated in [false, true] {
            if populated {
                fx.commit("a", "sample", "Root");
                fx.write("a", "work");
            }
            let config = std::fs::read(fx.path().join(".git/config")).unwrap();
            let index = std::fs::read(fx.path().join(".git/index")).ok();
            let refs = fx.git(&["for-each-ref"]);
            let head = fx.git(&["symbolic-ref", "HEAD"]);
            assert!(!support::in_child(|cmd| {
                cmd.env(SOURCE, fx.path()).env(key, value);
            }));
            assert_eq!(std::fs::read(fx.path().join(".git/config")).unwrap(), config);
            assert_eq!(std::fs::read(fx.path().join(".git/index")).ok(), index);
            assert_eq!(fx.git(&["for-each-ref"]), refs);
            assert_eq!(fx.git(&["symbolic-ref", "HEAD"]), head);
            assert!(!fx.path().join("README.md").exists());
            if populated {
                assert_eq!(fx.git(&["show", "HEAD:a"]), "sample");
                assert_eq!(std::fs::read(fx.path().join("a")).unwrap(), b"work");
            }
        }
    }
}

#[test]
fn unsupported_storage_defaults_stop_before_creating_the_destination() {
    if std::env::var_os("OXBOW_BAD_STORAGE").is_none() {
        for (key, value) in [
            ("GIT_DEFAULT_OBJECT_STORAGE_FORMAT", "files://alt"),
            ("GIT_DEFAULT_REF_STORAGE_FORMAT", "files://refs-other"),
            ("GIT_DEFAULT_REF_STORAGE_FORMAT", "reftable://refs-other"),
        ] {
            assert!(!support::in_child(|cmd| {
                cmd.env("OXBOW_BAD_STORAGE", "1").env(key, value);
            }));
        }
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let options = proposed(&dir.path().join("not created"));
    assert!(setup::plan_new_repo(&options).is_err());
    assert!(setup::create_repo(&options).is_err());
    assert!(!options.path.exists());
}

#[cfg(unix)]
#[test]
fn a_late_clone_refusal_leaves_the_checkout_and_reports_its_location() {
    if !support::git_at_least(2, 98) || !support::in_child(|_| {}) {
        return;
    }
    let mut fx = Fixture::new();
    let id = fx.commit("a", "sample", "Root");
    let dir = tempfile::tempdir().unwrap();
    git_wrapper(
        dir.path(),
        r#"if test "$3" = clone; then
  shift 3
  exec "$real" clone --ref-storage-format=files://other "$@"
fi"#,
    );
    for existing in [false, true] {
        let path = dir.path().join(format!("target {existing}"));
        if existing {
            std::fs::create_dir(&path).unwrap();
        }
        let options = CloneOptions {
            url: fx.path().display().to_string(),
            path: path.clone(),
            submodules: false,
            shallow: false,
        };
        let error = setup::clone(&options, &mut |_| {}, &AtomicBool::new(false)).unwrap_err();
        assert!(error.to_string().contains(&path.display().to_string()), "{error}");
        assert_eq!(std::fs::read(path.join("a")).unwrap(), b"sample");
        let old = std::mem::replace(&mut fx.path, path);
        assert_eq!(fx.git(&["rev-parse", "HEAD"]), id);
        fx.path = old;
    }
}

#[test]
fn create_clone_and_sync_keep_the_selected_formats() {
    use oxbow_core::Action;
    if !identity() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let mut fx = Fixture::new();
    for commit in [false, true] {
        let mut options = proposed(&dir.path().join(format!("new {commit}")));
        options.commit = commit;
        setup::create_repo(&options).unwrap();
        fx.path = options.path.clone();
        fx.check_defaults();
        let repo = Repo::open(fx.path()).unwrap();
        assert_eq!(repo.head().unwrap().commit.is_some(), commit);
        assert!(setup::plan_new_repo(&options).unwrap().repository.is_some());
        assert!(setup::create_repo(&options).is_err());
        let target = dir.path().join(format!("clone {commit}"));
        let clone = CloneOptions {
            url: fx.path().display().to_string(),
            path: target.clone(),
            submodules: false,
            shallow: false,
        };
        setup::clone(&clone, &mut |_| {}, &AtomicBool::new(false)).unwrap();
        let source = fx.path.clone();
        fx.path = target.clone();
        fx.check_defaults();
        let copy = Repo::open(&target).unwrap().reopen().unwrap();
        assert_eq!(copy.head().unwrap().commit, repo.head().unwrap().commit);
        if !commit {
            continue;
        }
        fx.path = source;
        let next = fx.commit("a", "next", "Next");
        copy.perform(&Action::Fetch {
            remote: Some("origin".into()),
        })
        .unwrap();
        copy.perform(&Action::Pull {
            remote: "origin".into(),
            branch: "main".into(),
            fetch_first: false,
            submodules: false,
            mode: None,
        })
        .unwrap();
        assert_eq!(copy.reopen().unwrap().head().unwrap().commit, Some(next.clone()));
        fx.git(&["switch", "-q", "-c", "other"]);
        fx.path = target;
        let sent = fx.commit("b", "sent", "Sent");
        copy.reopen()
            .unwrap()
            .perform(&Action::Push {
                expected_head: Some(sent.clone()),
                remote: "origin".into(),
                branch: "main".into(),
                upstream: "main".into(),
                set_upstream: false,
                force: false,
                lease: None,
                no_verify: false,
                submodules: false,
                merge_request: None,
            })
            .unwrap();
        fx.path = options.path;
        assert_eq!(fx.git(&["rev-parse", "refs/heads/main"]), sent);
    }
}

#[cfg(unix)]
#[test]
fn init_cannot_claim_a_repository_that_appears_before_publication() {
    if !identity() {
        return;
    }
    oxbow_core::set_secrets_check(false, &[]);
    for (exists, after_init) in [(false, false), (true, false), (false, true), (true, true)] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("project");
        if exists {
            std::fs::create_dir(&path).unwrap();
        }
        let mut fx = Fixture::new();
        let head = fx.commit("a", "base", "Existing");
        fx.git(&["branch", "preserve"]);
        fx.write("a", "staged");
        fx.git(&["add", "a"]);
        let refs = fx.git(&["for-each-ref"]);
        let index = std::fs::read(fx.path().join(".git/index")).unwrap();
        let config = std::fs::read(fx.path().join(".git/config")).unwrap();
        let init = if after_init { r#""$real" "$@" || exit 1"# } else { "" };
        let done = if after_init { "exit 0" } else { "" };
        git_wrapper(
            dir.path(),
            &format!(
                r#"if test "$3" = init; then
  {init}
  mkdir -p '{0}'
  mv '{1}/.git' '{0}/.git' || exit 1
  echo private > '{0}/a'
  echo unrelated > '{0}/other'
  {done}
fi"#,
                path.display(),
                fx.path().display()
            ),
        );
        let mut options = proposed(&path);
        options.readme = false;
        options.gitignore = None;
        options.license = None;
        assert!(setup::plan_new_repo(&options).unwrap().writes.is_empty());
        let result = setup::create_repo(&options);
        fx.path = path.clone();
        assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
        assert_eq!(fx.git(&["for-each-ref"]), refs);
        assert_eq!(std::fs::read(path.join(".git/index")).unwrap(), index);
        assert_eq!(std::fs::read(path.join(".git/config")).unwrap(), config);
        assert_eq!(std::fs::read(path.join("a")).unwrap(), b"private\n");
        assert_eq!(std::fs::read(path.join("other")).unwrap(), b"unrelated\n");
        assert!(matches!(result, Err(oxbow_core::Error::Git(_))));
    }
}

#[cfg(unix)]
#[test]
fn reopen_revalidates_git_and_storage_and_build_options_follow_the_executable() {
    if !support::in_child(|_| {}) {
        return;
    }
    let mut fx = Fixture::new();
    let dir = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let trace = dir.path().join("calls");
    let script = format!("echo \"$*\" >> '{}'", trace.display());
    let counts = || {
        let log = std::fs::read_to_string(&trace).unwrap();
        (
            log.matches("version --build-options").count(),
            log.matches("rev-parse --show-object-format").count(),
        )
    };
    git_wrapper(dir.path(), &script);
    let options = proposed(&dir.path().join("new"));
    setup::plan_new_repo(&options).unwrap();
    setup::plan_new_repo(&options).unwrap();
    let repo = Repo::open(fx.path()).unwrap();
    let repo = repo.reopen().unwrap();
    assert_eq!(counts(), (1, 1));
    fx.git(&["config", "core.logAllRefUpdates", "always"]);
    let repo = repo.reopen().unwrap();
    assert_eq!(counts(), (1, 2));
    let objects = fx.path().join(".git/objects");
    std::fs::rename(&objects, fx.path().join(".git/old-objects")).unwrap();
    std::fs::create_dir(&objects).unwrap();
    let repo = repo.reopen().unwrap();
    assert_eq!(counts(), (1, 3));
    git_wrapper(other.path(), &script);
    let repo = repo.reopen().unwrap();
    assert_eq!(counts(), (2, 4));
    git_wrapper(other.path(), &format!("{script}\n# updated binary"));
    let repo = repo.reopen().unwrap();
    assert_eq!(counts(), (3, 5));
    git_wrapper(other.path(), "exit 1");
    assert!(repo.reopen().is_err());
}
