mod support;

use oxbow_core::{Action, ActionEvent, CommitCheck, Error, FailureKind, Fix, Repo, TrustKind, console, trust};
use std::sync::atomic::AtomicBool;
use std::{fs, sync::Arc};
use support::Fixture;

fn commit(skip_checks: bool) -> Action {
    Action::Commit {
        message: "Second".into(),
        amend: false,
        empty: false,
        no_verify: false,
        secret_approval: None,
        skip_checks,
        sign_off: false,
        changelist: None,
    }
}

fn check(command: &str, on: bool) -> CommitCheck {
    CommitCheck {
        command: command.into(),
        on,
    }
}

/// A repository with one commit and a staged file to commit next.
fn staged() -> Fixture {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "First");
    fx.write("b.txt", "b\n");
    fx.git(&["add", "b.txt"]);
    fx
}

fn check_reads(repo: &Repo, title: &str) -> usize {
    let log = console::entries(Some(repo.workdir()));
    let entry = log.last().unwrap();
    assert_eq!(entry.title, title);
    entry
        .commands
        .iter()
        .filter(|c| c.display.ends_with("--get-all oxbow.check"))
        .count()
}

fn perform_counting_checks(repo: &Repo, action: &Action, expected: usize) -> Result<String, Error> {
    let result = console::scope(Some(repo.workdir()), console::EntryKind::Action, "Commit", || {
        repo.perform(action)
    });
    assert_eq!(check_reads(repo, "Commit"), expected, "{action:?}");
    result
}

#[test]
fn commit_reads_checks_once_when_executing() {
    let mut fx = staged();
    let repo = Repo::open(fx.path()).unwrap();
    perform_counting_checks(&repo, &commit(false), 1).unwrap();
    assert_eq!(fx.git(&["show", "HEAD:b.txt"]), "b");
}

#[cfg(unix)]
#[test]
fn failed_checks_mask_both_streams_before_events_and_failure() {
    let mut fx = staged();
    let repo = Repo::open(fx.path()).unwrap();
    let token = concat!("gh", "p_0123456789abcdefABCDEF");
    let cut = format!("{}{token}", "x".repeat(16 * 1024 - 11));
    fx.write("check-output", &format!("{cut}\n{token}\r{token}\r\nsafe …\r\n"));
    repo.set_commit_checks(&[check(
        &format!("cat check-output; cat check-output >&2; exit 3 # {token}"),
        true,
    )])
    .unwrap();
    let mut lines = Vec::new();
    let mut commands = Vec::new();
    let err = repo
        .perform_with(
            &commit(false),
            &mut |event| match event {
                ActionEvent::Line(line) => lines.push(line),
                ActionEvent::Command { display } => commands.push(display),
                _ => {}
            },
            &Arc::new(AtomicBool::new(false)),
        )
        .unwrap_err();
    let Error::Check(failed) = err else { panic!("{err}") };
    assert!(commands.iter().any(|c| c.contains("••••••")));
    assert!(commands.iter().all(|c| !c.contains(token)));
    assert!(!failed.command.contains(token));
    assert!(!failed.output.contains("ghp_012"));
    assert_eq!(failed.output.matches("safe …").count(), 2);
    assert_eq!(failed.output.matches("••••••").count(), 4);
    assert!(lines.iter().all(|l| !l.text.contains("ghp_012")));
    for stderr in [false, true] {
        assert!(
            lines
                .iter()
                .any(|l| l.stderr == stderr && l.progress && l.text == "••••••")
        );
    }
    assert_eq!(fx.git(&["log", "-1", "--format=%s"]), "First");
}

#[cfg(unix)]
#[test]
fn execution_reads_the_current_checks_and_logs_the_changes_by_checks_and_hooks() {
    use std::os::unix::fs::PermissionsExt;

    let mut fx = staged();
    let repo = Repo::open(fx.path()).unwrap();
    let action = commit(false);
    repo.set_commit_checks(&[check("exit 1", true)]).unwrap();
    let preview = console::scope(Some(fx.path()), console::EntryKind::Read, "Preview", || {
        repo.plan(&action)
    })
    .unwrap();
    assert_eq!(preview.commands[0].before.as_deref(), Some("exit 1"));
    assert_eq!(check_reads(&repo, "Preview"), 1);
    assert_eq!(
        repo.plan_with_backup(&action, None).unwrap().commands[0].before,
        preview.commands[0].before
    );

    repo.set_commit_checks(&[check("echo checked > b.txt", true), check("git add b.txt", true)])
        .unwrap();
    fx.write(
        ".git/hooks/commit-msg",
        "#!/bin/sh\necho rewritten > \"$1\"\necho later > b.txt\n",
    );
    fs::set_permissions(
        fx.path().join(".git/hooks/commit-msg"),
        fs::Permissions::from_mode(0o700),
    )
    .unwrap();
    perform_counting_checks(&repo, &action, 1).unwrap();
    assert_eq!(fx.git(&["log", "-1", "--format=%s"]), "rewritten");
    assert_eq!(fx.git(&["show", "HEAD:b.txt"]), "checked");
    let log = repo.operation_log().unwrap();
    assert_eq!(log.len(), 1);
    assert_eq!(log[0].head_after.commit, Some(fx.git(&["rev-parse", "HEAD"])));
    let tree = fx.git(&["rev-parse", "HEAD^{tree}"]);
    assert_eq!(log[0].before.index.as_ref(), Some(&tree));
    assert_eq!(log[0].before.worktree, tree);
    assert_eq!(log[0].after.index.as_ref(), Some(&tree));
    assert_eq!(fx.git(&["show", &format!("{}:b.txt", log[0].after.worktree)]), "later");
}

#[test]
fn internal_commit_plans_do_not_read_checks_again() {
    use oxbow_core::changelists::{ChangelistEdit, Moving};

    for kind in ["amend", "empty", "list"] {
        let mut fx = staged();
        let repo = Repo::open(fx.path()).unwrap();
        let mut action = commit(false);
        let Action::Commit {
            amend,
            empty,
            changelist,
            ..
        } = &mut action
        else {
            unreachable!()
        };
        *amend = kind == "amend";
        *empty = kind == "empty";
        if kind == "list" {
            fx.write("a.txt", "from list\n");
            let view = repo
                .edit_changelists(&ChangelistEdit::Create {
                    name: "List".into(),
                    moving: Some(Moving::Files {
                        paths: vec!["a.txt".into()],
                    }),
                })
                .unwrap();
            *changelist = Some(view.lists[0].id.clone());
        }
        repo.set_commit_checks(&[check("echo ok", true)]).unwrap();
        assert_eq!(
            repo.plan(&action).unwrap().commands[0].before.as_deref(),
            Some("echo ok")
        );
        perform_counting_checks(&repo, &action, 1).unwrap();
        assert_eq!(fx.git(&["log", "-1", "--format=%s"]), "Second");
        assert_eq!(
            fx.git(&["show", "HEAD:a.txt"]),
            if kind == "list" { "from list" } else { "a" }
        );
        assert_eq!(
            fx.git(&["diff", "--cached", "--name-only"]),
            if kind == "amend" { "" } else { "b.txt" }
        );
    }
}

#[test]
fn checks_are_kept_in_the_repository_config_in_order() {
    let mut fx = staged();
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.commit_checks().unwrap(), []);

    let checks = [check("ruff check .", true), check("npm test", false), check("  ", true)];
    repo.set_commit_checks(&checks).unwrap();
    assert_eq!(
        fx.git(&["config", "--local", "--get-all", "oxbow.check"]),
        "ruff check .\n# npm test"
    );
    assert_eq!(repo.commit_checks().unwrap(), checks[..2]);

    let replacement = [check("npm test", true), check("cargo test", false)];
    repo.set_commit_checks(&replacement).unwrap();
    assert_eq!(repo.commit_checks().unwrap(), replacement);
    assert_eq!(fx.git(&["config", "--local", "user.name"]), "Alexander");
    repo.set_commit_checks(&[]).unwrap();
    assert_eq!(repo.commit_checks().unwrap(), []);
}

#[test]
fn a_failed_replacement_leaves_the_original_config_intact() {
    let mut fx = staged();
    fx.git(&["config", "--add", "oxbow.check", "old"]);
    fx.git(&["config", "--add", "oxbow.check", "# disabled"]);
    let repo = Repo::open(fx.path()).unwrap();
    let config = repo.common_dir().join("config");
    let before = fs::read(&config).unwrap();

    // Git cannot start with a NUL in an argument, after the first add has succeeded.
    let err = repo
        .set_commit_checks(&[check("new", true), check("invalid\0argument", true)])
        .unwrap_err();
    assert!(matches!(err, Error::GitNotFound(_)), "{err}");
    assert_eq!(fs::read(&config).unwrap(), before);
    assert_eq!(
        repo.commit_checks().unwrap(),
        [check("old", true), check("disabled", false)]
    );
    assert!(!config.with_extension("lock").exists());
}

#[test]
fn a_linked_worktree_updates_the_shared_config() {
    let mut fx = staged();
    let linked = fx.path().with_file_name("linked");
    fx.git(&["worktree", "add", "--detach", linked.to_str().unwrap()]);
    let checks = [check("cargo test", true)];
    Repo::open(&linked).unwrap().set_commit_checks(&checks).unwrap();
    assert_eq!(Repo::open(fx.path()).unwrap().commit_checks().unwrap(), checks);
}

#[cfg(unix)]
#[test]
fn a_symlinked_config_uses_the_target_lock_and_keeps_its_mode() {
    use std::os::unix::fs::{PermissionsExt, symlink};

    let fx = staged();
    let config = fx.path().join(".git/config");
    let target = config.with_file_name("settings");
    fs::rename(&config, &target).unwrap();
    fs::set_permissions(&target, fs::Permissions::from_mode(0o640)).unwrap();
    symlink("settings", &config).unwrap();
    let repo = Repo::open(fx.path()).unwrap();
    let lock = target.with_extension("lock");
    fs::write(&lock, "another writer").unwrap();
    let checks = [check("cargo test", true)];
    assert!(repo.set_commit_checks(&checks).is_err());
    assert_eq!(fs::read_to_string(&lock).unwrap(), "another writer");
    assert_eq!(repo.commit_checks().unwrap(), []);
    fs::remove_file(lock).unwrap();

    repo.set_commit_checks(&checks).unwrap();
    assert!(config.is_symlink());
    assert_eq!(fs::metadata(&target).unwrap().permissions().mode() & 0o777, 0o640);
    assert_eq!(repo.commit_checks().unwrap(), checks);
}

#[cfg(unix)]
#[test]
fn a_failing_check_stops_the_commit_until_skipped() {
    let mut fx = staged();
    let repo = Repo::open(fx.path()).unwrap();
    repo.set_commit_checks(&[
        check("echo lint ok", true),
        check("touch off-ran", false),
        check(
            "echo 'b.txt:1: missing docstring'; echo 'found 1 error' >&2; exit 3",
            true,
        ),
        check("touch after-ran", true),
    ])
    .unwrap();

    let mut shown = Vec::new();
    let err = repo
        .perform_with(
            &commit(false),
            &mut |event| {
                if let ActionEvent::Command { display } = event {
                    shown.push(display);
                }
            },
            &Arc::new(AtomicBool::new(false)),
        )
        .unwrap_err();
    let Error::Check(failed) = &err else { panic!("{err}") };
    assert!(failed.command.ends_with("exit 3"), "{}", failed.command);
    assert_eq!(failed.code, Some(3));
    // What it printed on both streams; two pipes, so their lines may come in either order.
    let mut lines: Vec<&str> = failed.output.lines().collect();
    lines.sort();
    assert_eq!(lines, ["b.txt:1: missing docstring", "found 1 error"]);
    assert_eq!(shown.len(), 2, "{shown:?}");
    assert!(shown[0].ends_with("'echo lint ok'"), "{shown:?}");
    assert!(!fx.path().join("off-ran").exists(), "a check turned off runs not");
    assert!(
        !fx.path().join("after-ran").exists(),
        "the first failure stops the rest"
    );
    assert_eq!(fx.git(&["log", "-1", "--format=%s"]), "First", "nothing was committed");
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "b.txt", "still staged");

    let failure = repo.explain_failure(&commit(false), &err);
    assert_eq!(failure.kind, FailureKind::Check);
    assert_eq!(failure.check.as_deref(), Some(&failed.command));
    assert_eq!(failure.output, failed.output);

    perform_counting_checks(&repo, &commit(true), 0).unwrap();
    assert_eq!(fx.git(&["log", "-1", "--format=%s"]), "Second");
    assert!(!fx.path().join("after-ran").exists());
}

#[cfg(unix)]
#[test]
fn checks_that_pass_let_the_commit_through_from_the_top_folder() {
    let mut fx = staged();
    let repo = Repo::open(fx.path()).unwrap();
    repo.set_commit_checks(&[check("pwd > where.txt", true), check("test -f b.txt", true)])
        .unwrap();
    // The sheet shows them before the commit, unless they are skipped.
    let shown = |action: &Action| repo.plan(action).unwrap().commands[0].before.clone();
    assert_eq!(
        shown(&commit(false)).as_deref(),
        Some("pwd > where.txt && test -f b.txt")
    );
    assert_eq!(shown(&commit(true)), None);
    repo.perform(&commit(false)).unwrap();
    assert_eq!(fx.git(&["log", "-1", "--format=%s"]), "Second");
    let where_ = std::fs::read_to_string(fx.path().join("where.txt")).unwrap();
    assert_eq!(
        std::path::Path::new(where_.trim()).canonicalize().unwrap(),
        fx.path().canonicalize().unwrap()
    );
}

#[cfg(unix)]
#[test]
fn stop_ends_a_running_check() {
    let fx = staged();
    let repo = Repo::open(fx.path()).unwrap();
    repo.set_commit_checks(&[check("sleep 30", true)]).unwrap();
    let cancel = std::sync::Arc::new(AtomicBool::new(false));
    let stop = cancel.clone();
    let stopper = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(300));
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
    });
    let started = std::time::Instant::now();
    let err = repo.perform_with(&commit(false), &mut |_| {}, &cancel).unwrap_err();
    stopper.join().unwrap();
    assert!(matches!(err, Error::Cancelled), "{err}");
    assert!(started.elapsed() < std::time::Duration::from_secs(10));
}

#[cfg(unix)]
#[test]
fn a_restricted_repository_runs_no_checks() {
    let mut fx = staged();
    let repo = Repo::open(fx.path()).unwrap();
    repo.set_commit_checks(&[check("touch ran; exit 1", true), check("touch off", false)])
        .unwrap();

    // A check that runs is a setting that runs a program; one turned off is not.
    let found = trust::scan(fx.path()).unwrap();
    let checks: Vec<_> = found.iter().filter(|f| f.kind == TrustKind::Check).collect();
    assert_eq!(checks.len(), 1, "{found:?}");
    assert_eq!(
        (checks[0].key.as_str(), checks[0].value.as_str()),
        ("oxbow.check", "touch ran; exit 1")
    );

    trust::restrict(fx.path(), &found).unwrap();
    let shown = repo.plan(&commit(false)).map(|p| p.commands[0].before.clone());
    let done = perform_counting_checks(&repo, &commit(false), 0);
    trust::lift(fx.path());
    done.unwrap();
    assert_eq!(shown.unwrap(), None, "none is shown either");
    assert!(!fx.path().join("ran").exists());
    assert_eq!(fx.git(&["log", "-1", "--format=%s"]), "Second");
}

#[cfg(unix)]
#[test]
fn adding_to_an_older_commit_and_to_the_last_one_runs_the_checks_too() {
    let mut fx = Fixture::new();
    fx.commit("r.txt", "r\n", "Root");
    fx.commit("a.txt", "a\n", "First");
    let first = fx.git(&["rev-parse", "HEAD"]);
    fx.commit("b.txt", "b\n", "Second");
    let top = fx.git(&["rev-parse", "HEAD"]);
    let repo = Repo::open(fx.path()).unwrap();
    repo.set_commit_checks(&[check("exit 1", true)]).unwrap();

    fx.write("c.txt", "c\n");
    fx.git(&["add", "c.txt"]);
    let add = |skip_checks| Action::AddToCommit {
        commit: first.clone(),
        secret_approval: None,
        skip_checks,
    };
    assert_eq!(
        repo.plan(&add(false)).unwrap().commands[0].before.as_deref(),
        Some("exit 1")
    );
    let err = perform_counting_checks(&repo, &add(false), 1).unwrap_err();
    assert!(matches!(err, Error::Check(_)), "{err}");
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), top, "nothing was rewritten");
    perform_counting_checks(&repo, &add(true), 0).unwrap();
    assert_eq!(fx.git(&["show", "--format=", "--name-only", "HEAD~1"]), "a.txt\nc.txt");

    repo.set_commit_checks(&[check("echo success", true)]).unwrap();
    fx.write("c.txt", "updated\n");
    fx.git(&["add", "c.txt"]);
    let update = Action::AddToCommit {
        commit: fx.git(&["rev-parse", "HEAD~1"]),
        secret_approval: None,
        skip_checks: false,
    };
    perform_counting_checks(&repo, &update, 1).unwrap();
    assert_eq!(fx.git(&["show", "HEAD~1:c.txt"]), "updated");
    repo.set_commit_checks(&[check("exit 1", true)]).unwrap();

    fx.write("d.txt", "d\n");
    let last = |skip_checks| Action::Fix {
        fix: Fix::AddToLast {
            paths: vec!["d.txt".into()],
            secret_approval: None,
            skip_checks,
        },
        expect: repo.fix_state().unwrap().expect,
    };
    let preview = repo.plan(&last(false)).unwrap();
    assert_eq!(preview.commands.last().unwrap().before.as_deref(), Some("exit 1"));
    let initial = last(false);
    let err = perform_counting_checks(&repo, &initial, 1).unwrap_err();
    assert!(matches!(err, Error::Check(_)), "{err}");
    assert_eq!(fx.git(&["show", "--format=", "--name-only", "HEAD"]), "b.txt");
    let retry = repo.explain_failure(&initial, &err).retry_fix_expect.unwrap();
    let Action::Fix {
        fix: Fix::AddToLast { paths, .. },
        ..
    } = initial
    else {
        unreachable!()
    };
    repo.perform(&Action::Fix {
        expect: *retry,
        fix: Fix::AddToLast {
            paths,
            skip_checks: true,
            secret_approval: None,
        },
    })
    .unwrap();
    assert_eq!(fx.git(&["show", "--format=", "--name-only", "HEAD"]), "b.txt\nd.txt");
}

#[test]
fn checks_cannot_introduce_secrets() {
    for case in ["commit", "amend", "fixup"] {
        let mut fx = staged();
        let head = fx.git(&["rev-parse", "HEAD"]);
        let repo = Repo::open(fx.path()).unwrap();
        let mut action = commit(false);
        if case == "fixup" {
            action = Action::AddToCommit {
                commit: head.clone(),
                secret_approval: None,
                skip_checks: false,
            };
        } else if let Action::Commit { amend, .. } = &mut action {
            *amend = case == "amend";
        }
        repo.set_commit_checks(&[check(
            "echo DB_PASSWORD=examplePass4321 > b.txt && git add b.txt && echo ran >> runs",
            true,
        )])
        .unwrap();
        let result = repo.perform(&action);
        assert!(matches!(result, Err(Error::Secrets(_))), "{case}: {result:?}");
        assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
        assert_eq!(fx.git(&["show", ":b.txt"]), "DB_PASSWORD=examplePass4321");
        assert_eq!(fs::read_to_string(fx.path().join("runs")).unwrap().lines().count(), 1);
        assert!(repo.operation_log().unwrap().is_empty());
    }
}

#[test]
fn only_uses_the_checked_worktree_version() {
    let mut fx = staged();
    let head = fx.git(&["rev-parse", "HEAD"]);
    let repo = Repo::open(fx.path()).unwrap();
    fx.write("a.txt", "edit\n");
    let other = fx.git(&["rev-parse", ":b.txt"]);
    repo.set_commit_checks(&[check("echo DB_PASSWORD=examplePass4321 > a.txt", true)])
        .unwrap();
    let action = Action::Fix {
        fix: Fix::AddToLast {
            paths: vec!["a.txt".into()],
            secret_approval: None,
            skip_checks: false,
        },
        expect: repo.fix_state().unwrap().expect,
    };
    let result = repo.perform(&action);
    assert!(matches!(result, Err(Error::Changed(_))), "{result:?}");
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(fx.git(&["rev-parse", ":b.txt"]), other);
}

#[test]
fn only_uses_one_path_set_across_staging() {
    for create in [true, false] {
        let mut fx = Fixture::new();
        let original = "one\ntwo\nthree\nfour\n";
        let head = fx.commit("source", original, "First");
        fx.git(&["mv", "source", "target"]);
        if create {
            fx.write("target", "unrelated\n");
            fx.git(&["add", "target"]);
            fx.write("target", original);
        } else {
            fx.write("target", "unrelated\n");
        }
        let repo = Repo::open(fx.path()).unwrap();
        let action = Action::Fix {
            fix: Fix::AddToLast {
                paths: vec!["target".into()],
                secret_approval: None,
                skip_checks: false,
            },
            expect: repo.fix_state().unwrap().expect,
        };
        let result = repo.perform(&action);
        assert!(matches!(result, Err(Error::Changed(_))), "{result:?}");
        assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
        assert_eq!(fx.git(&["ls-tree", "--name-only", "HEAD"]), "source");
        assert_eq!(fx.git(&["ls-files"]), "target");
    }
}
