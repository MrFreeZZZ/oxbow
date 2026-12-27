mod support;

use oxbow_core::oplog::OperationSource;
use oxbow_core::{Action, Repo, ResetMode};
use support::Fixture;

fn read(fx: &Fixture, file: &str) -> Option<String> {
    std::fs::read_to_string(fx.path().join(file)).ok()
}

fn undo_last(repo: &Repo) {
    let log = repo.operation_log().unwrap();
    repo.perform(&Action::Restore {
        id: log[0].id.clone(),
        after: false,
    })
    .unwrap();
}

#[test]
fn stage_selection_and_undo_preserve_the_other_files_and_index() {
    let mut fx = Fixture::new();
    fx.write("already staged", "base\n");
    fx.commit("deleted", "base\n", "Start");
    fx.write("already staged", "index\n");
    fx.git(&["add", "already staged"]);
    fx.write("already staged", "worktree\n");
    let before = fx.git(&["ls-files", "--stage", "-z"]);
    std::fs::remove_file(fx.path().join("deleted")).unwrap();
    let mut paths = vec!["-dash", "[draft].txt", "a space", "apostrophe's"];
    if cfg!(unix) {
        paths.push("line\nbreak");
    }
    for path in paths.iter().copied().chain(["d.txt", "unselected"]) {
        fx.write(path, "new\n");
    }
    let repo = Repo::open(fx.path()).unwrap();
    assert!(
        repo.perform(&Action::Stage {
            paths: vec!["-dash\0unselected".into()]
        })
        .is_err()
    );
    assert_eq!(fx.git(&["ls-files", "--stage", "-z"]), before);
    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stopped = repo.perform_with(
        &Action::Stage {
            paths: vec!["-dash".into()],
        },
        &mut |event| {
            if matches!(event, oxbow_core::ActionEvent::Command { .. }) {
                cancel.store(true, std::sync::atomic::Ordering::Relaxed);
            }
        },
        &cancel,
    );
    assert!(matches!(stopped, Err(oxbow_core::Error::Cancelled)));
    assert_eq!(fx.git(&["ls-files", "--stage", "-z"]), before);

    for selection in [Vec::new(), paths.iter().copied().chain(["deleted"]).collect()] {
        repo.perform(&Action::Stage {
            paths: selection.iter().map(|path| (*path).to_owned()).collect(),
        })
        .unwrap();
        let changes = fx.git(&["diff", "--cached", "--name-only", "-z"]);
        let mut expected = selection;
        expected.push("already staged");
        expected.sort_unstable();
        assert_eq!(changes.trim_end_matches('\0').split('\0').collect::<Vec<_>>(), expected);
    }
    undo_last(&repo);
    assert_eq!(fx.git(&["ls-files", "--stage", "-z"]), before);
    for path in paths.into_iter().chain(["d.txt", "unselected"]) {
        assert_eq!(read(&fx, path).as_deref(), Some("new\n"));
    }
    assert_eq!(read(&fx, "already staged").as_deref(), Some("worktree\n"));
    assert!(read(&fx, "deleted").is_none());
}

#[cfg(any(target_os = "macos", windows))]
#[test]
fn stage_more_paths_than_the_command_line_can_hold_with_undo() {
    let mut fx = Fixture::new();
    fx.commit("already staged", "base\n", "Start");
    fx.write("already staged", "index\n");
    fx.git(&["add", "already staged"]);
    fx.write("not selected", "outside the selection\n");
    let before = fx.git(&["ls-files", "--stage", "-z"]);
    let count = if cfg!(windows) { 350 } else { 6_003 };
    let padding = "a".repeat(if cfg!(windows) { 100 } else { 185 });
    let paths: Vec<_> = (0..count)
        .map(|n| {
            let path = format!("selected/{n:04}-{padding}");
            fx.write(&path, "selected\n");
            path
        })
        .collect();
    let repo = Repo::open(fx.path()).unwrap();
    let action = Action::Stage { paths: paths.clone() };
    oxbow_core::console::scope(
        Some(fx.path()),
        oxbow_core::console::EntryKind::Action,
        "Stage files",
        || repo.perform(&action),
    )
    .unwrap();
    let entries = oxbow_core::console::entries(Some(fx.path()));
    let own: Vec<_> = entries
        .last()
        .unwrap()
        .commands
        .iter()
        .filter(|command| command.role.is_none())
        .map(|command| command.display.as_str())
        .collect();
    assert_eq!(own, ["git add --pathspec-from-file=- --pathspec-file-nul"]);
    let changes = fx.git(&["diff", "--cached", "--name-only", "-z"]);
    assert_eq!(
        changes.trim_end_matches('\0').split('\0').collect::<Vec<_>>(),
        std::iter::once("already staged")
            .chain(paths.iter().map(String::as_str))
            .collect::<Vec<_>>()
    );
    assert_eq!(repo.operation_log().unwrap().len(), 1);
    undo_last(&repo);
    assert_eq!(fx.git(&["ls-files", "--stage", "-z"]), before);
    assert!(
        paths
            .iter()
            .all(|path| read(&fx, path).as_deref() == Some("selected\n"))
    );
    assert_eq!(read(&fx, "not selected").as_deref(), Some("outside the selection\n"));
}

#[test]
fn operation_changes_are_frozen_and_distinct_from_the_restore_preview() {
    let mut fx = Fixture::new();
    let root = fx.commit("config", "original\n", "Start");
    fx.write("config", "committed\n");
    fx.write("existing", "already here\n");
    let repo = Repo::open(fx.path()).unwrap();
    let paths = vec!["config".to_owned()];
    repo.perform(&Action::Stage { paths: paths.clone() }).unwrap();
    repo.perform(&Action::Unstage { paths: paths.clone() }).unwrap();
    repo.perform(&Action::Stage { paths }).unwrap();
    let mut action = Action::Commit {
        message: "Change config".into(),
        amend: false,
        empty: false,
        no_verify: false,
        secret_approval: None,
        skip_checks: false,
        sign_off: false,
        changelist: None,
    };
    repo.perform(&action).unwrap();
    let log = repo.operation_log().unwrap();
    let tip = fx.git(&["rev-parse", "HEAD"]);
    fx.write("later", "only now\n");
    let commit = repo.operation_changes(&log[0].id, OperationSource::Commit).unwrap();
    assert!(!commit.root_commit);
    assert_eq!((&commit.from, &commit.target_id), (&root, &tip));
    assert_eq!(commit.files.len(), 1);
    assert_eq!(commit.files[0].file.path, "config");
    let live = repo.compare_snapshot(&log[0].id, true).unwrap().comparison;
    assert_eq!(live.files.len(), 1);
    assert_eq!(live.files[0].file.path, "later");

    let stage = repo.operation_changes(&log[3].id, OperationSource::Index).unwrap();
    let unstage = repo.operation_changes(&log[2].id, OperationSource::Index).unwrap();
    assert_eq!(stage.files[0].file.path, "config");
    assert_eq!(stage.from, unstage.target_id);
    assert_eq!(stage.target_id, unstage.from);
    assert!(
        repo.operation_changes(&log[3].id, OperationSource::Worktree)
            .unwrap()
            .files
            .is_empty()
    );
    assert!(repo.operation_changes("unknown", OperationSource::Worktree).is_err());

    fx.git(&["add", "later"]);
    if let Action::Commit { amend, .. } = &mut action {
        *amend = true;
    }
    repo.perform(&action).unwrap();
    let id = &repo.operation_log().unwrap()[0].id;
    assert_eq!(repo.operation_changes(id, OperationSource::Commit).unwrap().from, root);
    assert_eq!(repo.operation_changes(id, OperationSource::Head).unwrap().from, tip);
    assert_eq!(
        repo.operation_changes(&log[0].id, OperationSource::Commit)
            .unwrap()
            .target_id,
        tip
    );
}

#[test]
fn operation_changes_from_an_unborn_head_start_at_the_empty_tree() {
    let mut fx = Fixture::new();
    fx.write("first", "new file\n");
    fx.git(&["add", "first"]);
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&Action::Commit {
        message: "Initial commit".into(),
        amend: false,
        empty: false,
        no_verify: false,
        secret_approval: None,
        skip_checks: false,
        sign_off: false,
        changelist: None,
    })
    .unwrap();
    let id = repo.operation_log_tip().unwrap().unwrap();
    let repo = Repo::open(fx.path()).unwrap();
    assert!(
        repo.operation_changes(&id, OperationSource::Commit)
            .unwrap()
            .root_commit
    );
    for source in [OperationSource::Head, OperationSource::Commit] {
        let changes = repo.operation_changes(&id, source).unwrap();
        assert_eq!(changes.target_id, fx.git(&["rev-parse", "HEAD"]));
        assert_eq!(changes.files.len(), 1);
        assert_eq!(changes.files[0].file.path, "first");
        assert_eq!(changes.files[0].file.status, oxbow_core::FileStatus::Added);
    }
}

#[test]
fn empty_tree_branch_undo_and_redo_keep_successful_log_entries() {
    let mut fx = Fixture::new();
    fx.git(&["commit", "--allow-empty", "-qm", "Root"]);
    let tip = fx.git(&["rev-parse", "HEAD"]);
    let empty = fx.git(&["write-tree"]);
    fx.git(&["branch", "topic"]);
    fx.write(".git/info/exclude", "private\n");
    fx.write("private", "untouched\n");
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&Action::DeleteMergedBranch {
        branch: "topic".into(),
        base: "main".into(),
        sha: tip.clone(),
    })
    .unwrap();
    assert!(fx.git(&["branch", "--list", "topic"]).is_empty());

    // Redo is the undo of the newest Undo entry.
    for (n, present) in [true, false, true, false].into_iter().enumerate() {
        let step = repo.operation_log().unwrap().remove(0);
        assert_eq!(step.before.worktree, empty);
        assert_eq!(step.before.index.as_ref(), Some(&empty));
        let plan = repo.plan_restore(&step.id, false).unwrap();
        undo_last(&repo);
        assert!(plan.iter().any(|c| c.args[0] == "read-tree"));
        assert!(!plan.iter().any(|c| c.args[0] == "restore"));
        let log = repo.operation_log().unwrap();
        assert_eq!(log.len(), n + 2);
        assert_eq!(log[0].kind, "undo");
        assert_eq!(log[1].id, step.id);
        assert!(log.iter().all(|e| !e.failed));
        if present {
            assert_eq!(fx.git(&["rev-parse", "refs/heads/topic"]), tip);
        } else {
            assert!(fx.git(&["branch", "--list", "topic"]).is_empty());
        }
        assert_eq!(fx.git(&["rev-parse", "HEAD"]), tip);
        assert_eq!(fx.git(&["write-tree"]), empty);
        assert!(fx.git(&["status", "--porcelain"]).is_empty());
        assert_eq!(read(&fx, "private").as_deref(), Some("untouched\n"));
    }
}

#[test]
fn empty_tree_on_just_one_side_still_restores_the_worktree() {
    for deleted in [true, false] {
        let mut fx = Fixture::new();
        fx.commit("file", "base\n", "Root");
        if deleted {
            std::fs::remove_file(fx.path().join("file")).unwrap();
        } else {
            fx.git(&["rm", "--cached", "file"]);
            fx.write("file", "unstaged\n");
        }
        let index = fx.git(&["write-tree"]);
        let contents = read(&fx, "file");
        let repo = Repo::open(fx.path()).unwrap();
        repo.perform(&Action::Stage {
            paths: vec!["file".into()],
        })
        .unwrap();
        let staged = fx.git(&["write-tree"]);
        fx.write("file", "later\n");
        let step = repo.operation_log().unwrap().remove(0);
        let empty = fx.git(&["hash-object", "-t", "tree", "--stdin"]);
        assert_eq!(step.before.worktree == empty, deleted);
        assert_eq!(index == empty, !deleted);
        assert!(
            repo.plan_restore(&step.id, false)
                .unwrap()
                .iter()
                .any(|c| c.args[0] == "restore")
        );
        undo_last(&repo);
        assert_eq!(fx.git(&["write-tree"]), index);
        assert_eq!(read(&fx, "file"), contents);
        undo_last(&repo);
        assert_eq!(fx.git(&["write-tree"]), staged);
        assert_eq!(read(&fx, "file").as_deref(), Some("later\n"));
        assert!(repo.operation_log().unwrap().iter().all(|e| !e.failed));
    }
}

#[test]
fn empty_tree_restore_still_cleans_files_and_redo_recovers_them() {
    let mut fx = Fixture::new();
    fx.git(&["commit", "--allow-empty", "-qm", "Root"]);
    fx.git(&["branch", "topic"]);
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&Action::DeleteMergedBranch {
        branch: "topic".into(),
        base: "main".into(),
        sha: fx.git(&["rev-parse", "HEAD"]),
    })
    .unwrap();
    fx.write("later", "staged\n");
    fx.git(&["add", "later"]);
    fx.write("later", "working\n");
    undo_last(&repo);
    assert!(fx.git(&["ls-files"]).is_empty());
    assert!(!fx.path().join("later").exists());
    undo_last(&repo);
    assert_eq!(fx.git(&["show", ":later"]), "staged");
    assert_eq!(read(&fx, "later").as_deref(), Some("working\n"));
}

#[test]
fn undo_restores_the_state_before_an_empty_commit() {
    for unborn in [false, true] {
        let mut fx = Fixture::new();
        let head = (!unborn).then(|| fx.commit("file", "base\n", "Root"));
        fx.write("file", "staged\n");
        fx.git(&["add", "file"]);
        fx.write("file", "working\n");
        let status = fx.git(&["status", "--porcelain"]);
        let repo = Repo::open(fx.path()).unwrap();

        repo.perform(&Action::Commit {
            message: "Run CI".into(),
            amend: false,
            empty: true,
            no_verify: false,
            secret_approval: None,
            skip_checks: false,
            sign_off: false,
            changelist: None,
        })
        .unwrap();
        let id = &repo.operation_log().unwrap()[0].id;
        assert!(
            repo.operation_changes(id, OperationSource::Commit)
                .unwrap()
                .files
                .is_empty()
        );
        undo_last(&repo);

        assert_eq!(repo.head().unwrap().commit, head);
        assert_eq!(repo.head().unwrap().branch.as_deref(), Some("main"));
        assert_eq!(fx.git(&["status", "--porcelain"]), status);
        assert_eq!(fx.git(&["show", ":file"]), "staged");
        assert_eq!(read(&fx, "file").as_deref(), Some("working\n"));
    }
}

#[cfg(unix)]
fn many_tracked_edits() -> Fixture {
    let mut fx = Fixture::new();
    for folder in 0..8 {
        for file in 0..132 {
            fx.write(&format!("keep/{folder}/{file}"), "base\n");
        }
    }
    fx.write("omit/saved", "outside the cone\n");
    fx.commit("stage-me", "old\n", "Base");
    for folder in 0..8 {
        for file in 0..132 {
            fx.write(&format!("keep/{folder}/{file}"), "edited\n");
        }
    }
    fx.write("stage-me", "new\n");
    fx
}

#[cfg(unix)]
fn stage_with_trace(repo: &Repo) -> Vec<String> {
    action_with_trace(repo, &stage("stage-me"))
}

#[cfg(unix)]
fn action_with_trace(repo: &Repo, action: &Action) -> Vec<String> {
    let (result, commands) = trace_action(repo, action);
    result.unwrap();
    commands
}

fn trace_action(repo: &Repo, action: &Action) -> (oxbow_core::Result<String>, Vec<String>) {
    let commands = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let observed = commands.clone();
    let result = oxbow_core::console::observe(
        move |entry| {
            if !entry.running {
                observed
                    .borrow_mut()
                    .extend(entry.commands.iter().map(|command| command.display.clone()));
            }
        },
        || {
            oxbow_core::console::scope(
                Some(repo.workdir()),
                oxbow_core::console::EntryKind::Action,
                "Perform action",
                || repo.perform(action),
            )
        },
    );
    (result, std::rc::Rc::try_unwrap(commands).unwrap().into_inner())
}

#[cfg(unix)]
fn tracked_files(count: usize) -> Fixture {
    let mut fx = Fixture::new();
    for i in 1..count {
        fx.write(&format!("files/{i}"), "base\n");
    }
    fx.commit("stage-me", "old\n", "Base");
    fx.write("stage-me", "new\n");
    fx
}

#[cfg(unix)]
#[test]
fn cold_stage_resolves_the_index_once() {
    let fx = tracked_files(20);
    let repo = Repo::open(fx.path()).unwrap();
    let commands = stage_with_trace(&repo);
    let lookups: Vec<_> = commands
        .iter()
        .filter(|cmd| cmd.contains("--git-path index") || cmd.ends_with("--git-path oxbow"))
        .collect();
    assert_eq!(lookups.len(), 1, "{lookups:?}");
    assert!(lookups[0].contains("--git-path index") && lookups[0].contains("--git-path oxbow"));
}

#[test]
fn cold_stage_uses_the_linked_worktree_index_and_keeps_the_main_one_intact() {
    let mut fx = Fixture::new();
    fx.commit("stage-me", "old\n", "Base");
    let linked = fx.path().with_file_name("linked tree");
    fx.git(&["worktree", "add", "--detach", linked.to_str().unwrap()]);
    fx.write("stage-me", "main\n");
    fx.git(&["add", "stage-me"]);
    std::fs::write(linked.join("stage-me"), "linked\n").unwrap();
    let repo = Repo::open(&linked).unwrap();
    repo.perform(&stage("stage-me")).unwrap();
    assert_eq!(fx.git(&["show", ":stage-me"]), "main");
    assert_eq!(fx.git(&["-C", linked.to_str().unwrap(), "show", ":stage-me"]), "linked");
    let log = repo.operation_log().unwrap();
    assert_eq!(log.len(), 1);
    assert_eq!(log[0].before.index, Some(fx.git(&["rev-parse", "HEAD^{tree}"])));
    assert_eq!(log[0].after.index.as_ref(), Some(&log[0].before.worktree));
    drop(repo);
    undo_last(&Repo::open(&linked).unwrap());
    assert_eq!(fx.git(&["-C", linked.to_str().unwrap(), "show", ":stage-me"]), "old");
    assert_eq!(fx.git(&["show", ":stage-me"]), "main");
}

#[cfg(unix)]
#[test]
fn cold_stage_paths_can_be_retried_after_failure_and_stop() {
    use std::{
        os::unix::fs::PermissionsExt,
        process::Command,
        sync::{Arc, atomic::AtomicBool},
    };
    // Keep the Git wrapper local to this test process.
    const CHILD: &str = "OXBOW_COLD_PATHS_TEST";
    if std::env::var_os(CHILD).is_none() {
        let output = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "cold_stage_paths_can_be_retried_after_failure_and_stop",
                "--nocapture",
            ])
            .env(CHILD, "1")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }
    let mut fx = Fixture::new();
    fx.write("stage-me", "new\n");
    let wrapper = fx.path().join(".git/test-git");
    fx.write(
        ".git/test-git",
        r#"#!/bin/sh
case "$*" in
    *"rev-parse --git-path index"*)
        if test -f .git/fail; then exit 71; fi
        case "$*" in
            *"index --git-path oxbow")
                if test -f .git/ambiguous; then
                    printf 'bad\npath\n.git/oxbow\n'
                    exit 0
                fi ;;
        esac
        if mkdir .git/first 2>/dev/null; then sleep 20; fi ;;
esac
exec git "$@"
"#,
    );
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).unwrap();
    oxbow_core::config::set_git_program(Some(wrapper));
    let repo = Repo::open(fx.path()).unwrap();
    fx.write(".git/fail", "");
    assert!(matches!(
        repo.perform(&stage("stage-me")),
        Err(oxbow_core::Error::NoUndo(..))
    ));
    std::fs::remove_file(fx.path().join(".git/fail")).unwrap();
    let cancel = Arc::new(AtomicBool::new(false));
    let entered = fx.path().join(".git/first");
    // A concurrent snapshot must finish while Stage is still waiting for its own Git.
    let other = repo.reopen().unwrap();
    let stopper = stop_when(&cancel, move || entered.exists() && other.snapshot().is_ok());
    let started = std::time::Instant::now();
    let result = repo.perform_with(&stage("stage-me"), &mut |_| {}, &cancel);
    stopper.join().unwrap();
    assert!(matches!(result, Err(oxbow_core::Error::Cancelled)), "{result:?}");
    assert!(started.elapsed() < std::time::Duration::from_secs(10));
    assert!(!fx.path().join(".git/index").exists());
    assert!(repo.operation_log().unwrap().is_empty());
    repo.perform(&stage("stage-me")).unwrap();
    assert_eq!(fx.git(&["show", ":stage-me"]), "new");
    assert_eq!(repo.operation_log().unwrap().len(), 1);

    // A newline in a path makes the combined answer ambiguous. Read each path separately.
    let index = fx.git(&["write-tree"]);
    fx.write(".git/ambiguous", "");
    let repo = Repo::open(fx.path()).unwrap();
    let commands = action_with_trace(
        &repo,
        &Action::Unstage {
            paths: vec!["stage-me".into()],
        },
    );
    assert!(commands.iter().any(|cmd| cmd.ends_with("--git-path index")));
    assert_eq!(repo.operation_log().unwrap()[0].before.index, Some(index));
}

#[cfg(unix)]
#[test]
fn few_edits_do_not_repeat_pack_probes_on_stage() {
    for count in [20, 12_000] {
        let mut fx = tracked_files(count);
        fx.write("files/1", "edit\n");
        fx.write("files/2", "edit\n");
        let repo = Repo::open(fx.path()).unwrap();
        let unstage = Action::Unstage {
            paths: vec!["stage-me".into()],
        };
        let probes = |commands: Vec<String>| {
            commands
                .into_iter()
                .filter(|cmd| {
                    cmd.starts_with("git config --includes --null --get-regexp")
                        || cmd.contains("check-attr --all")
                        || cmd.contains("diff-files")
                })
                .collect::<Vec<_>>()
        };
        let first = probes(stage_with_trace(&repo));
        assert_eq!(first.len(), if count == 20 { 0 } else { 3 }, "{first:?}");
        let mut repeated = probes(action_with_trace(&repo, &unstage));
        fx.write("outside", "extra\n");
        repeated.extend(probes(stage_with_trace(&repo)));
        assert!(repeated.is_empty(), "{count}: {repeated:?}");
        let log = repo.operation_log().unwrap();
        assert_eq!(log.len(), 3);
        assert_eq!(log[1].before, log[2].after);
        assert_eq!(log[1].after, log[2].before);
        assert_eq!(log[0].before.worktree, log[0].after.worktree);
        assert_eq!(
            fx.git(&["show", &format!("{}:outside", log[0].before.worktree)]),
            "extra"
        );
        if count == 20 {
            continue;
        }
        let discard = Action::Discard {
            paths: vec!["outside".into()],
        };
        assert_eq!(probes(action_with_trace(&repo, &discard)).len(), 6);

        // A jump past both thresholds must not leave the session on the slow path.
        for i in 3..=10_000 {
            fx.write(&format!("files/{i}"), "edit\n");
        }
        let growth = action_with_trace(&repo, &unstage);
        assert!(growth.iter().any(|cmd| cmd.contains("fast-import")));
        assert_eq!(scratch_entries(fx.path()).len(), 1);
        stage_with_trace(&repo);
        let warm = action_with_trace(&repo, &unstage);
        assert!(
            !warm
                .iter()
                .any(|cmd| cmd.contains("diff-files") || cmd.contains("fast-import"))
        );
        let entry = repo.operation_log().unwrap().remove(0);
        assert_eq!(entry.before.worktree, entry.after.worktree);
        assert_eq!(
            fx.git(&["show", &format!("{}:files/10000", entry.before.worktree)]),
            "edit"
        );
        drop(repo);
        fx.write("files/10000", "later\n");
        undo_last(&Repo::open(fx.path()).unwrap());
        assert_eq!(fx.git(&["write-tree"]), entry.before.index.unwrap());
        assert_eq!(read(&fx, "files/10000").as_deref(), Some("edit\n"));
    }
}

#[cfg(unix)]
#[test]
fn alternating_edits_trigger_packing_on_the_first_stage_after_growth() {
    let mut fx = tracked_files(2048);
    let repo = Repo::open(fx.path()).unwrap();
    stage_with_trace(&repo);
    // Sorted pairs of generated files: only the second of each pair changes.
    for path in fx.git(&["ls-files"]).lines().skip(1).step_by(2) {
        fx.write(path, "updated\n");
    }
    let growth = stage_with_trace(&repo);
    assert!(growth.iter().any(|cmd| cmd.contains("fast-import")));
    assert_eq!(scratch_entries(fx.path()).len(), 1);
    assert_eq!(fx.git(&["show", ":stage-me"]), "updated");
}

#[cfg(unix)]
#[test]
fn undo_scratch_and_pack_thresholds_still_apply_after_few_edits() {
    let fx = tracked_files(1_100);
    for i in 1..127 {
        fx.write(&format!("files/{i}"), "edit\n");
    }
    let repo = Repo::open(fx.path()).unwrap();
    stage_with_trace(&repo);
    assert!(scratch_entries(fx.path()).is_empty());
    fx.write("files/127", "edit\n");
    fx.write("stage-me", "another\n");
    stage_with_trace(&repo);
    fx.write("stage-me", "again\n");
    stage_with_trace(&repo);
    assert_eq!(scratch_entries(fx.path()).len(), 1);
    drop(repo);
    for i in 128..1023 {
        fx.write(&format!("files/{i}"), "edit\n");
    }
    for count in [1023, 1024] {
        if count == 1024 {
            fx.write("files/1023", "edit\n");
        }
        fx.write("stage-me", &format!("{count}\n"));
        let repo = Repo::open(fx.path()).unwrap();
        let commands = stage_with_trace(&repo);
        assert_eq!(commands.iter().any(|cmd| cmd.contains("fast-import")), count == 1024);
    }
}

#[cfg(unix)]
#[test]
fn snapshots_reap_abandoned_indexes_and_leave_a_live_owner_alone() {
    const CHILD: &str = "OXBOW_TEST_ABANDON_SCRATCH";
    if let Some(path) = std::env::var_os(CHILD) {
        let repo = Repo::open(path).unwrap();
        repo.snapshot().unwrap();
        repo.perform(&Action::Stage {
            paths: vec!["file".into()],
        })
        .unwrap();
        // Model termination without running the repository's destructors.
        std::process::exit(0);
    }

    let mut fx = Fixture::new();
    for (key, value) in [("core.autocrlf", "false"), ("core.fsmonitor", "false")] {
        fx.git(&["config", key, value]);
    }
    for n in 0..160 {
        fx.write(&format!("edit-{n:03}"), "before\n");
    }
    fx.commit("file", "before\n", "Root");
    for n in 0..160 {
        fx.write(&format!("edit-{n:03}"), "after\n");
    }
    fx.write("file", "after\n");
    let oxbow = fx.path().join(".git/oxbow");
    let child = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "snapshots_reap_abandoned_indexes_and_leave_a_live_owner_alone",
        ])
        .env(CHILD, fx.path())
        .output()
        .unwrap();
    assert!(child.status.success(), "{}", String::from_utf8_lossy(&child.stdout));
    let abandoned = std::fs::read_dir(&oxbow)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.join(".leased").is_file())
        .expect("the stopped process left its leased directory behind");
    assert_eq!(scratch_entries(fx.path()).len(), 1);
    let live = oxbow.join("snapshot-indexes-live");
    let unleased = oxbow.join("snapshot-indexes-unleased");
    for dir in [&live, &unleased] {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("snapshot-1-0.index"), b"scratch").unwrap();
    }
    let owner = std::fs::File::open(&live).unwrap();
    owner.try_lock().unwrap();
    std::fs::File::create(live.join(".leased")).unwrap();
    let repo = Repo::open(fx.path()).unwrap();
    let id = repo.operation_log().unwrap().remove(0).id;
    repo.perform(&Action::Restore { id, after: false }).unwrap();
    assert!(!abandoned.exists());
    assert!(live.join("snapshot-1-0.index").is_file());
    assert!(unleased.join("snapshot-1-0.index").is_file());
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "");
    assert_eq!(read(&fx, "file").as_deref(), Some("after\n"));

    drop(repo);
    drop(owner);
    let reopened = Repo::open(fx.path()).unwrap();
    reopened.snapshot().unwrap();
    assert!(!live.exists());
}

#[cfg(unix)]
#[test]
fn stage_and_undo_work_in_the_same_session_after_the_scratch_folder_is_removed() {
    let mut fx = Fixture::new();
    fx.commit("file", "before\n", "Root");
    fx.write("file", "after\n");
    let repo = Repo::open(fx.path()).unwrap();
    let root = fx.path().join(".git/oxbow");
    let scratch = || {
        std::fs::read_dir(&root)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| path.join(".leased").is_file())
            .unwrap()
    };
    repo.snapshot().unwrap();
    let removed = scratch();
    std::fs::remove_dir_all(&removed).unwrap();

    repo.perform(&Action::Stage {
        paths: vec!["file".into()],
    })
    .unwrap();
    let replacement = scratch();
    assert_ne!(replacement, removed);
    assert!(std::fs::File::open(replacement).unwrap().try_lock().is_err());
    assert_eq!(fx.git(&["show", ":file"]), "after");
    let id = repo.operation_log().unwrap().remove(0).id;
    repo.perform(&Action::Restore { id, after: false }).unwrap();
    assert_eq!(fx.git(&["show", ":file"]), "before");
    assert_eq!(read(&fx, "file").as_deref(), Some("after\n"));
}

#[cfg(unix)]
fn scratch_entries(repo: &std::path::Path) -> Vec<std::path::PathBuf> {
    std::fs::read_dir(repo.join(".git/oxbow"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("snapshot-indexes-")
        })
        .flat_map(|path| std::fs::read_dir(path).unwrap())
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.file_name().unwrap() != ".leased")
        .collect()
}

#[cfg(unix)]
#[test]
fn packed_cold_snapshot_keeps_a_reusable_index_and_persists_undo() {
    let mut fx = many_tracked_edits();
    // Let the worktree metadata clear the conservative two-second window.
    std::thread::sleep(std::time::Duration::from_secs(3));
    let repo = Repo::open(fx.path()).unwrap();
    let commands = stage_with_trace(&repo);
    assert!(
        commands
            .iter()
            .any(|cmd| cmd.contains("fast-import") && cmd.contains("--export-marks=")),
        "{commands:?}"
    );
    let repo_path = fx.path().to_path_buf();
    let scratch = || scratch_entries(&repo_path);
    let kept = scratch();
    assert_eq!(kept.len(), 1);
    let first = repo.operation_log().unwrap().remove(0);
    let blob = fx.git(&["rev-parse", &format!("{}:keep/3/31", first.before.worktree)]);
    let pack_dir = fx.path().join(".git/objects/pack");
    let packed = std::fs::read_dir(pack_dir).unwrap().any(|entry| {
        let index = entry.unwrap().path();
        index.extension().is_some_and(|ext| ext == "idx")
            && fx.git(&["verify-pack", "-v", index.to_str().unwrap()]).contains(&blob)
    });
    assert!(packed);
    assert!(
        !fx.path()
            .join(format!(".git/objects/{}/{}", &blob[..2], &blob[2..]))
            .exists()
    );

    let file = fx.path().join("keep/4/50");
    let modified = file.metadata().unwrap().modified().unwrap();
    std::fs::write(&file, "update\n").unwrap();
    std::fs::File::options()
        .write(true)
        .open(&file)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    fx.write("stage-me", "newer\n");
    let commands = stage_with_trace(&repo);
    assert!(
        !commands
            .iter()
            .any(|cmd| cmd.contains("fast-import") || cmd.starts_with("git add -u -- "))
    );
    assert_eq!(
        commands.iter().filter(|cmd| cmd.contains("check-attr --all")).count(),
        2,
        "{commands:?}"
    );
    assert_eq!(scratch(), kept);
    let second = repo.operation_log().unwrap().remove(0);
    assert_eq!(
        fx.git(&["show", &format!("{}:keep/4/50", second.before.worktree)]),
        "update"
    );
    drop(repo);
    assert!(scratch().is_empty());

    let reopened = Repo::open(fx.path()).unwrap();
    undo_last(&reopened);
    assert_eq!(fx.git(&["write-tree"]), second.before.index.unwrap());
    assert_eq!(read(&fx, "keep/4/50").as_deref(), Some("update\n"));
    reopened
        .perform(&Action::Restore {
            id: first.id,
            after: false,
        })
        .unwrap();
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "");
    assert_eq!(read(&fx, "stage-me").as_deref(), Some("new\n"));
    assert_eq!(read(&fx, "keep/4/50").as_deref(), Some("edited\n"));
}

#[cfg(unix)]
#[test]
fn untracked_files_keep_the_tracked_snapshot_warm() {
    let mut fx = many_tracked_edits();
    let repo = Repo::open(fx.path()).unwrap();
    repo.warm_undo_index(&Default::default()).unwrap();
    let kept = scratch_entries(fx.path());
    assert_eq!(kept.len(), 1);
    fx.write("new-outside", "external\n");
    let mut commands = stage_with_trace(&repo);
    commands.extend(action_with_trace(
        &repo,
        &Action::Unstage {
            paths: vec!["stage-me".into()],
        },
    ));
    commands.extend(stage_with_trace(&repo));
    let log = repo.operation_log().unwrap();
    assert_eq!(log.len(), 3);
    for step in &log {
        assert_eq!(step.before.worktree, log[0].before.worktree);
        assert_eq!(step.before.worktree, step.after.worktree);
        for (path, expected) in [("keep/4/50", "edited"), ("new-outside", "external")] {
            assert_eq!(fx.git(&["show", &format!("{}:{path}", step.before.worktree)]), expected);
        }
    }
    let repeated: Vec<_> = commands
        .iter()
        .filter(|cmd| cmd.contains("fast-import") || cmd.contains("diff-files"))
        .collect();
    assert!(repeated.is_empty(), "{repeated:?}");
    assert_eq!(scratch_entries(fx.path()), kept);
    let cached = std::process::Command::new("git")
        .current_dir(fx.path())
        .env("GIT_INDEX_FILE", &kept[0])
        .args(["ls-files", "--", "new-outside", "stage-me"])
        .output()
        .unwrap();
    assert!(cached.status.success());
    assert_eq!(cached.stdout, b"stage-me\n");
    drop(repo);
    assert!(scratch_entries(fx.path()).is_empty());
}

#[cfg(unix)]
#[test]
fn each_untracked_version_is_restorable_after_the_session_closes() {
    let mut fx = many_tracked_edits();
    let repo = Repo::open(fx.path()).unwrap();
    let file = fx.path().join("outside");
    let mut steps = Vec::new();
    for change in ["new", "edited", "deleted", "recreated", "renamed", "ignored", "tracked"] {
        match change {
            "deleted" => std::fs::remove_file(&file).unwrap(),
            "renamed" => std::fs::rename(&file, fx.path().join("moved")).unwrap(),
            "ignored" => {
                std::fs::rename(fx.path().join("moved"), &file).unwrap();
                fx.write(".git/info/exclude", "outside\n");
            }
            "tracked" => {
                fx.git(&["add", "-f", "outside"]);
                fx.write("outside", "worktree");
            }
            _ => fx.write("outside", change),
        }
        fx.write("stage-me", change);
        let index = fx.git(&["write-tree"]);
        repo.perform(&stage("stage-me")).unwrap();
        let entry = repo.operation_log().unwrap().remove(0);
        assert_eq!(entry.before.index.as_ref(), Some(&index));
        assert_eq!(entry.before.worktree, entry.after.worktree);
        assert_eq!(scratch_entries(fx.path()).len(), 1);
        let expected = match change {
            "deleted" | "ignored" | "renamed" => None,
            "tracked" => Some("worktree"),
            _ => Some(change),
        };
        let moved = (change == "renamed").then_some("recreated");
        steps.push((entry.id, index, change, expected, moved));
    }
    drop(repo);
    assert!(scratch_entries(fx.path()).is_empty());
    fx.write(".git/info/exclude", "");
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.operation_log().unwrap().len(), steps.len());
    for (id, index, change, expected, moved) in steps.into_iter().rev() {
        repo.perform(&Action::Restore { id, after: false }).unwrap();
        assert_eq!(fx.git(&["write-tree"]), index);
        assert_eq!(read(&fx, "stage-me").as_deref(), Some(change));
        assert_eq!(read(&fx, "outside").as_deref(), expected, "{change}");
        assert_eq!(read(&fx, "moved").as_deref(), moved);
        assert_eq!(read(&fx, "keep/4/50").as_deref(), Some("edited\n"));
    }
}

#[cfg(unix)]
#[test]
fn untracked_size_links_and_directory_replacements_are_checked_each_time() {
    let mut fx = many_tracked_edits();
    let large = std::fs::File::create(fx.path().join("large")).unwrap();
    let limit = 50 * 1024 * 1024;
    large.set_len(limit).unwrap();
    fx.write("dir/child", "inside\n");
    let repo = Repo::open(fx.path()).unwrap();
    repo.warm_undo_index(&Default::default()).unwrap();
    let kept = scratch_entries(fx.path());
    assert_eq!(kept.len(), 1);
    repo.perform(&stage("stage-me")).unwrap();
    let first = repo.operation_log().unwrap().remove(0).before.worktree;
    assert_eq!(
        fx.git(&["cat-file", "-s", &format!("{first}:large")]),
        limit.to_string()
    );
    assert_eq!(fx.git(&["show", &format!("{first}:dir/child")]), "inside");
    large.set_len(limit + 1).unwrap();
    std::fs::remove_file(fx.path().join("dir/child")).unwrap();
    std::fs::remove_dir(fx.path().join("dir")).unwrap();
    std::os::unix::fs::symlink("keep", fx.path().join("dir")).unwrap();
    fx.write("stage-me", "changed\n");
    repo.perform(&stage("stage-me")).unwrap();
    let second = repo.operation_log().unwrap().remove(0).before.worktree;
    assert_eq!(fx.git(&["ls-tree", &second, "large"]), "");
    assert!(fx.git(&["ls-tree", &second, "dir"]).starts_with("120000 "));
    assert_eq!(fx.git(&["show", &format!("{second}:dir")]), "keep");
    assert_eq!(scratch_entries(fx.path()), kept);
}

#[cfg(unix)]
#[test]
fn commit_snapshots_reread_untracked_files_changed_by_hooks() {
    use std::os::unix::fs::PermissionsExt;

    let mut fx = many_tracked_edits();
    fx.write("outside", "before\n");
    fx.write(".git/hooks/pre-commit", "#!/bin/sh\necho during > outside\n");
    fx.write(
        ".git/hooks/post-commit",
        "#!/bin/sh\necho after > outside\necho saved > keep/4/50\n",
    );
    for hook in ["pre-commit", "post-commit"] {
        std::fs::set_permissions(
            fx.path().join(".git/hooks").join(hook),
            std::fs::Permissions::from_mode(0o700),
        )
        .unwrap();
    }
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&stage("stage-me")).unwrap();
    let commands = action_with_trace(
        &repo,
        &Action::Commit {
            message: "Only the selected file".into(),
            amend: false,
            empty: false,
            no_verify: false,
            secret_approval: None,
            skip_checks: false,
            sign_off: false,
            changelist: None,
        },
    );
    let entry = repo.operation_log().unwrap().remove(0);
    for (tree, outside, neighbor) in [
        (&entry.before.worktree, "before", "edited"),
        (&entry.after.worktree, "after", "saved"),
    ] {
        assert_eq!(fx.git(&["show", &format!("{tree}:outside")]), outside);
        assert_eq!(fx.git(&["show", &format!("{tree}:keep/4/50")]), neighbor);
    }
    assert_eq!(fx.git(&["diff", "--name-only", "HEAD^", "HEAD"]), "stage-me");
    assert!(!commands.iter().any(|cmd| cmd.contains("fast-import")));
    drop(repo);
    let reopened = Repo::open(fx.path()).unwrap();
    undo_last(&reopened);
    assert_eq!(read(&fx, "outside").as_deref(), Some("before\n"));
    assert_eq!(read(&fx, "keep/4/50").as_deref(), Some("edited\n"));
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "stage-me");
}

#[cfg(unix)]
#[test]
fn a_cold_snapshot_without_prewrite_keeps_its_worktree_index() {
    let mut fx = Fixture::new();
    for n in 0..1100 {
        fx.write(&format!("file-{n:04}"), "base\n");
    }
    fx.commit("stage-me", "old\n", "Root");
    for n in 0..200 {
        fx.write(&format!("file-{n:04}"), "edited\n");
    }
    fx.write("stage-me", "first\n");
    let repo = Repo::open(fx.path()).unwrap();
    let first = stage_with_trace(&repo);
    assert!(!first.iter().any(|cmd| cmd.contains("fast-import")), "{first:?}");
    let kept = scratch_entries(fx.path());
    assert_eq!(kept.len(), 1);
    fx.write("stage-me", "second\n");
    stage_with_trace(&repo);
    assert_eq!(scratch_entries(fx.path()), kept);
    undo_last(&repo);
    assert_eq!(fx.git(&["show", ":stage-me"]), "first");
    assert_eq!(read(&fx, "stage-me").as_deref(), Some("second\n"));
}

#[cfg(unix)]
#[test]
fn large_sparse_and_filtered_snapshots_use_the_regular_path() {
    for (mode, warm) in ["sparse", "filter", "attributes", "coarse"]
        .into_iter()
        .flat_map(|mode| [(mode, false), (mode, true)])
    {
        let mut fx = many_tracked_edits();
        let warmed = warm.then(|| {
            fx.write("outside", "new file\n");
            let repo = Repo::open(fx.path()).unwrap();
            repo.warm_undo_index(&Default::default()).unwrap();
            assert_eq!(scratch_entries(fx.path()).len(), 1);
            repo
        });
        match mode {
            "sparse" => {
                sparse_checkout_keep(&mut fx, support::git_at_least(2, 32));
                assert!(!fx.path().join("omit/saved").exists());
            }
            "filter" | "attributes" => {
                let file = if mode == "filter" {
                    ".git/info/attributes"
                } else {
                    ".gitattributes"
                };
                fx.write(file, "keep/4/50 filter=upper\n");
                fx.git(&["config", "filter.upper.clean", "tr a-z A-Z"]);
            }
            _ => {
                fx.git(&["config", "core.checkStat", "minimal"]);
            }
        }
        let repo = warmed.unwrap_or_else(|| Repo::open(fx.path()).unwrap());
        let commands = stage_with_trace(&repo);
        assert!(scratch_entries(fx.path()).is_empty());
        assert!(
            !commands
                .iter()
                .any(|cmd| cmd.contains("fast-import") || cmd.starts_with("git add -u -- ")),
            "{commands:?}"
        );
        let entry = repo.operation_log().unwrap().remove(0);
        if warm {
            assert_eq!(
                fx.git(&["show", &format!("{}:outside", entry.before.worktree)]),
                "new file"
            );
        }
        if mode == "sparse" {
            assert_eq!(
                fx.git(&["show", &format!("{}:omit/saved", entry.before.worktree)]),
                "outside the cone"
            );
            assert!(!fx.path().join("omit/saved").exists());
        } else {
            assert_eq!(
                fx.git(&["show", &format!("{}:keep/4/50", entry.before.worktree)]),
                if matches!(mode, "filter" | "attributes") {
                    "EDITED"
                } else {
                    "edited"
                }
            );
        }
    }
}

#[cfg(unix)]
#[test]
fn idle_undo_warmup_only_keeps_an_index_and_stage_checks_the_latest_files() {
    let mut fx = many_tracked_edits();
    let repo = Repo::open(fx.path()).unwrap();
    let before = fx.git(&["write-tree"]);
    let stop = Default::default();
    repo.warm_undo_index(&stop).unwrap();
    assert_eq!(fx.git(&["write-tree"]), before);
    assert!(repo.operation_log().unwrap().is_empty());
    let repo_path = fx.path().to_path_buf();
    let scratch = || scratch_entries(&repo_path).into_iter().next().unwrap();
    let kept = scratch();

    let path = fx.path().join("keep/4/50");
    let mtime = path.metadata().unwrap().modified().unwrap();
    std::fs::write(&path, "update\n").unwrap();
    std::fs::File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    fx.write("stage-me", "external edit\n");
    let commands = stage_with_trace(&repo);
    let step = repo.operation_log().unwrap().remove(0);
    assert!(!commands.iter().any(|cmd| cmd.starts_with("git add -u -- ")));
    assert_eq!(scratch(), kept);
    assert_eq!(fx.git(&["show", ":stage-me"]), "external edit");
    assert_eq!(
        fx.git(&["show", &format!("{}:keep/4/50", step.before.worktree)]),
        "update"
    );
    // Untracked files created after warmup also belong to a real Undo snapshot.
    fx.write("new-outside", "not present during warmup\n");
    fx.write("stage-me", "another edit\n");
    stage_with_trace(&repo);
    let step = repo.operation_log().unwrap().remove(0);
    assert_eq!(
        fx.git(&["show", &format!("{}:new-outside", step.before.worktree)]),
        "not present during warmup"
    );
}

#[test]
fn a_discard_is_undone_with_untracked_files_and_staged_changes() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    fx.write("a.txt", "a staged\n");
    fx.git(&["add", "a.txt"]);
    fx.write("a.txt", "a staged\nand more\n");
    fx.write("notes/new.txt", "new\n");
    let repo = Repo::open(fx.path()).unwrap();

    repo.perform(&Action::Discard {
        paths: vec!["a.txt".into(), "notes/new.txt".into()],
    })
    .unwrap();
    assert_eq!(read(&fx, "a.txt").unwrap(), "a staged\n");
    assert!(read(&fx, "notes/new.txt").is_none());

    let log = repo.operation_log().unwrap();
    assert_eq!(log[0].title, "Discard changes in 2 files");
    assert_eq!(log[0].kind, "discard");
    let plan = repo
        .plan(&Action::Restore {
            id: log[0].id.clone(),
            after: false,
        })
        .unwrap();
    let shown: Vec<_> = plan.commands.iter().map(|c| c.display()).collect();
    assert!(shown.iter().any(|c| c.starts_with("git read-tree ")), "{shown:?}");
    assert!(shown.last().unwrap().starts_with("git restore --source="), "{shown:?}");

    undo_last(&repo);
    assert_eq!(read(&fx, "a.txt").unwrap(), "a staged\nand more\n");
    assert_eq!(read(&fx, "notes/new.txt").unwrap(), "new\n");
    // The staged version is staged again.
    assert_eq!(fx.git(&["show", ":a.txt"]), "a staged");
    let log = repo.operation_log().unwrap();
    assert_eq!(log[0].title, "Undo “Discard changes in 2 files”");
}

#[cfg(unix)]
#[test]
fn a_reused_snapshot_index_checks_external_file_and_index_changes() {
    let mut fx = Fixture::new();
    for (key, value) in [
        ("core.autocrlf", "false"),
        ("core.fsmonitor", "false"),
        ("core.trustctime", "true"),
        ("core.checkstat", "default"),
    ] {
        fx.git(&["config", key, value]);
    }
    for n in 0..160 {
        fx.write(&format!("file-{n:03}"), "base\n");
    }
    fx.commit("stage-me", "old\n", "Root");
    for n in 0..160 {
        fx.write(&format!("file-{n:03}"), "edit\n");
    }
    fx.write("file-060", "edit\r\n");
    let dir = fx.path();
    let repo = Repo::open(dir).unwrap();
    let scratch = || {
        scratch_entries(dir)
            .into_iter()
            .next()
            .expect("a costly snapshot keeps its working index for the next snapshot")
    };
    repo.snapshot().unwrap();
    repo.snapshot().unwrap();
    let kept = scratch();
    let repo = repo.reopen().unwrap();
    let same_time = dir.join("file-050");
    let modified = same_time.metadata().unwrap().modified().unwrap();
    std::fs::write(&same_time, "new!\n").unwrap();
    std::fs::File::options()
        .write(true)
        .open(&same_time)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    fx.write("stage-me", "new\n");
    repo.perform(&Action::Stage {
        paths: vec!["stage-me".into()],
    })
    .unwrap();
    assert_eq!(scratch(), kept);
    let entry = repo.operation_log().unwrap().remove(0);
    assert_eq!(
        fx.git(&["show", &format!("{}:file-050", entry.before.worktree)]),
        "new!"
    );

    std::fs::remove_file(fx.path().join("file-051")).unwrap();
    let deleted = repo.snapshot().unwrap();
    assert_eq!(deleted, Repo::open(fx.path()).unwrap().snapshot().unwrap());
    fx.write("file-051", "returned\n");
    let restored = repo.snapshot().unwrap();
    assert_ne!(restored, deleted);
    assert_eq!(restored, Repo::open(fx.path()).unwrap().snapshot().unwrap());

    fx.write(".git/info/attributes", "file-060 text eol=lf\n");
    let normalized = repo.snapshot().unwrap();
    assert_ne!(normalized, restored);
    assert_eq!(normalized, Repo::open(fx.path()).unwrap().snapshot().unwrap());
    std::fs::remove_file(fx.path().join(".git/info/attributes")).unwrap();

    fx.write("new-file", "untracked\n");
    fx.git(&["add", "file-052"]);
    fx.git(&["rm", "--cached", "file-053"]);
    let reopened = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.snapshot().unwrap(), reopened.snapshot().unwrap());
    reopened
        .perform(&Action::Restore {
            id: entry.id,
            after: false,
        })
        .unwrap();
    assert_eq!(read(&fx, "file-050").as_deref(), Some("new!\n"));
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "");
}

#[test]
fn commit_requires_git_identity_before_saving_undo() {
    const CHILD: &str = "OXBOW_TEST_COMMIT_IDENTITY";
    let mode = std::env::var(CHILD);
    if mode.is_err() {
        let config = tempfile::tempdir().unwrap();
        for mode in ["defaults", "environment"] {
            let mut child = std::process::Command::new(std::env::current_exe().unwrap());
            child
                .args(["--exact", "commit_requires_git_identity_before_saving_undo"])
                .env(CHILD, mode)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", config.path().join(mode))
                .env_remove("GIT_CONFIG_PARAMETERS")
                .env_remove("GIT_CONFIG_COUNT")
                .env_remove("GIT_AUTHOR_NAME")
                .env_remove("GIT_AUTHOR_EMAIL")
                .env_remove("GIT_COMMITTER_NAME")
                .env_remove("GIT_COMMITTER_EMAIL")
                .env("EMAIL", "inferred@example.com");
            if mode == "environment" {
                child
                    .env("GIT_AUTHOR_NAME", "Environment Author")
                    .env("GIT_AUTHOR_EMAIL", "author@example.com")
                    .env("GIT_COMMITTER_NAME", "Environment Committer")
                    .env("GIT_COMMITTER_EMAIL", "committer@example.com");
            }
            let output = child.output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stdout));
        }
        return;
    }

    let mut fx = Fixture::new();
    fx.git(&["config", "--unset", "user.name"]);
    fx.git(&["config", "--unset", "user.email"]);
    fx.write("a.txt", "a\n");
    fx.git(&["add", "a.txt"]);
    let repo = Repo::open(fx.path()).unwrap();
    let action = Action::Commit {
        message: "First commit".into(),
        amend: false,
        empty: false,
        no_verify: false,
        secret_approval: None,
        skip_checks: false,
        sign_off: false,
        changelist: None,
    };
    if mode.as_deref() == Ok("environment") {
        repo.perform(&action).unwrap();
        assert_eq!(
            fx.git(&["show", "-s", "--format=%an <%ae> %cn <%ce>"]),
            "Environment Author <author@example.com> Environment Committer <committer@example.com>"
        );
        return;
    }
    let error = repo.perform(&action).unwrap_err();
    let failure = serde_json::to_value(repo.explain_failure(&action, &error)).unwrap();
    assert_eq!(failure["kind"], "commitIdentity");
    assert!(repo.head().unwrap().commit.is_none());
    assert!(repo.operation_log().unwrap().is_empty());
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "a.txt");

    fx.git(&["config", "user.name", "Local Author"]);
    fx.git(&["config", "user.email", ""]);
    assert!(matches!(repo.perform(&action), Err(oxbow_core::Error::CommitIdentity)));
    assert!(repo.operation_log().unwrap().is_empty());
    fx.git(&["config", "user.email", "local@example.com"]);
    let config_file = fx.path().join(".git/config");
    let config = std::fs::read_to_string(&config_file).unwrap();
    std::fs::write(&config_file, format!("{config}\n[user]\nname\n")).unwrap();
    let invalid = oxbow_core::console::scope(
        Some(fx.path()),
        oxbow_core::console::EntryKind::Action,
        "Reject valueless identity",
        || repo.perform(&action),
    );
    assert!(invalid.is_err());
    let log = oxbow_core::console::entries(Some(fx.path()));
    let checked = log
        .iter()
        .find(|entry| entry.title == "Reject valueless identity")
        .unwrap();
    assert!(
        checked
            .commands
            .iter()
            .any(|command| command.display.contains("var GIT_AUTHOR_IDENT"))
    );
    assert!(repo.operation_log().unwrap().is_empty());
    std::fs::write(config_file, config).unwrap();
    repo.perform(&action).unwrap();
    let first_author = fx.git(&["show", "-s", "--format=%an <%ae>"]);
    assert_eq!(first_author, "Local Author <local@example.com>");

    fx.git(&["config", "--unset", "user.name"]);
    fx.git(&["config", "--unset", "user.email"]);
    fx.git(&["config", "committer.name", "Local Committer"]);
    fx.git(&["config", "committer.email", "committer@example.com"]);
    let mut amendment = action.clone();
    if let Action::Commit { amend, .. } = &mut amendment {
        *amend = true;
    }
    repo.perform(&amendment).unwrap();
    assert_eq!(fx.git(&["show", "-s", "--format=%an <%ae>"]), first_author);
    assert_eq!(
        fx.git(&["show", "-s", "--format=%cn <%ce>"]),
        "Local Committer <committer@example.com>"
    );

    fx.git(&["config", "--unset", "committer.name"]);
    fx.git(&["config", "--unset", "committer.email"]);
    let global = std::path::PathBuf::from(std::env::var_os("GIT_CONFIG_GLOBAL").unwrap());
    std::fs::write(&global, "[user]\nname = Global User\nemail = global@example.com\n").unwrap();
    fx.write("a.txt", "global\n");
    fx.git(&["add", "a.txt"]);
    repo.perform(&action).unwrap();
    assert_eq!(
        fx.git(&["show", "-s", "--format=%an <%ae>"]),
        "Global User <global@example.com>"
    );

    std::fs::write(&global, "[includeIf \"onbranch:main\"]\npath = identity\n").unwrap();
    std::fs::write(
        global.with_file_name("identity"),
        "[user]\nname = Included User\nemail = included@example.com\n",
    )
    .unwrap();
    fx.write("a.txt", "conditional\n");
    fx.git(&["add", "a.txt"]);
    repo.perform(&action).unwrap();
    assert_eq!(
        fx.git(&["show", "-s", "--format=%an <%ae>"]),
        "Included User <included@example.com>"
    );
}

#[test]
fn a_commit_and_a_hard_reset_are_undone_and_redone() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    let root = fx.git(&["rev-parse", "HEAD"]);
    fx.write("a.txt", "b\n");
    fx.git(&["add", "a.txt"]);
    let repo = Repo::open(fx.path()).unwrap();

    repo.perform(&Action::Commit {
        message: "Change a".into(),
        amend: false,
        empty: false,
        no_verify: false,
        secret_approval: None,
        skip_checks: false,
        sign_off: false,
        changelist: None,
    })
    .unwrap();
    let commit = fx.git(&["rev-parse", "HEAD"]);
    let log = repo.operation_log().unwrap();
    assert_eq!(log[0].title, "Commit to main");
    assert_eq!(log[0].detail, "Change a");

    // Undo the commit: main goes back and the change is staged again.
    undo_last(&repo);
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), root);
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "a.txt");

    // Undo the undo: the commit is back.
    undo_last(&repo);
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), commit);
    assert_eq!(fx.git(&["status", "--porcelain"]), "");

    // A hard reset with uncommitted work, undone.
    fx.write("a.txt", "work in progress\n");
    repo.perform(&Action::Reset {
        commit: root.clone(),
        mode: ResetMode::Hard,
    })
    .unwrap();
    assert_eq!(read(&fx, "a.txt").unwrap(), "a\n");
    undo_last(&repo);
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), commit);
    assert_eq!(read(&fx, "a.txt").unwrap(), "work in progress\n");
}

#[test]
fn restore_to_here_goes_back_several_steps() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    let repo = Repo::open(fx.path()).unwrap();
    let dir = fx.path().to_path_buf();
    let commit = |text: &str| {
        std::fs::write(dir.join("a.txt"), text).unwrap();
        repo.perform(&Action::Stage {
            paths: vec!["a.txt".into()],
        })
        .unwrap();
        repo.perform(&Action::Commit {
            message: text.trim().into(),
            amend: false,
            empty: false,
            no_verify: false,
            secret_approval: None,
            skip_checks: false,
            sign_off: false,
            changelist: None,
        })
        .unwrap();
    };
    commit("one\n");
    let one = fx.git(&["rev-parse", "HEAD"]);
    commit("two\n");
    commit("three\n");
    let log = repo.operation_log().unwrap();
    assert_eq!(log.len(), 6);
    // Right after the commit of "one".
    let first_commit = &log[4];
    assert_eq!(first_commit.detail, "one");
    repo.perform(&Action::Restore {
        id: first_commit.id.clone(),
        after: true,
    })
    .unwrap();
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), one);
    assert_eq!(read(&fx, "a.txt").unwrap(), "one\n");
    assert_eq!(fx.git(&["status", "--porcelain"]), "");
}

#[test]
fn deleted_branches_tags_and_stashes_come_back() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    fx.git(&["branch", "topic"]);
    fx.git(&["tag", "-a", "v1", "-m", "Version one"]);
    let tag = fx.git(&["rev-parse", "v1"]);
    fx.write("a.txt", "stashed\n");
    fx.git(&["stash", "push", "-m", "keep me"]);
    let repo = Repo::open(fx.path()).unwrap();

    repo.perform(&Action::DeleteBranch {
        name: "topic".into(),
        force: false,
        upstream: None,
    })
    .unwrap();
    repo.perform(&Action::DeleteTag {
        name: "v1".into(),
        remote: None,
    })
    .unwrap();
    let stash = repo.stashes().unwrap()[0].id.clone();
    repo.perform(&Action::StashDrop {
        drop_id: None,
        index: 0,
        id: stash,
    })
    .unwrap();
    assert!(repo.stashes().unwrap().is_empty());

    let log = repo.operation_log().unwrap();
    assert_eq!(log[2].title, "Delete branch topic");
    // Restoring to before the first step undoes all three.
    repo.perform(&Action::Restore {
        id: log[2].id.clone(),
        after: false,
    })
    .unwrap();
    assert_eq!(fx.git(&["branch", "--list", "topic"]), "topic");
    assert_eq!(fx.git(&["rev-parse", "v1"]), tag);
    assert_eq!(fx.git(&["stash", "list"]), "stash@{0}: On main: keep me");
}

fn assert_pruned(fx: &Fixture, oid: &str) {
    let output = std::process::Command::new("git")
        .current_dir(fx.path())
        .args(["cat-file", "-e", oid])
        .output()
        .unwrap();
    assert!(!output.status.success(), "{oid} still exists after gc");
}

#[test]
fn restoring_an_earlier_step_recovers_an_annotated_tag_pruned_after_a_later_deletion() {
    let mut fx = Fixture::new();
    fx.commit("a", "base\n", "Start");
    fx.git(&["tag", "-a", "v1", "-m", "Original annotation"]);
    let tag = fx.git(&["rev-parse", "refs/tags/v1"]);
    let repo = Repo::open(fx.path()).unwrap();
    fx.write("a", "changed\n");
    repo.perform(&stage("a")).unwrap();
    let id = repo.operation_log_tip().unwrap().unwrap();
    repo.perform(&Action::DeleteTag {
        name: "v1".into(),
        remote: None,
    })
    .unwrap();
    fx.git(&["gc", "--prune=now"]);
    assert_pruned(&fx, &tag);
    repo.perform(&Action::Restore { id, after: true }).unwrap();
    assert_eq!(fx.git(&["rev-parse", "refs/tags/v1"]), tag);
    assert_eq!(fx.git(&["show", ":a"]), "changed");
}

#[test]
fn pruned_steps_disappear_from_the_log_tip_and_restore_without_touching_other_steps() {
    let mut fx = Fixture::new();
    fx.commit("a", "base\n", "Start");
    let repo = Repo::open(fx.path()).unwrap();
    fx.write("a", "first\n");
    repo.perform(&stage("a")).unwrap();
    let id = repo.operation_log_tip().unwrap().unwrap();
    // First pack the object and read it while this repository stays open.
    fx.git(&["gc", "--prune=now"]);
    assert_eq!(repo.operation_log_tip().unwrap().as_ref(), Some(&id));
    fx.git(&["reflog", "expire", "--expire=all", "refs/oxbow/oplog"]);
    fx.git(&["gc", "--prune=now"]);
    assert_pruned(&fx, &id);
    assert!(repo.operation_log().unwrap().is_empty());
    assert_eq!(repo.operation_log_tip().unwrap(), None);
    assert!(repo.operation_changes(&id, OperationSource::Index).is_err());
    let err = repo.perform(&Action::Restore { id, after: false }).unwrap_err();
    assert!(err.to_string().contains("no longer in the Operation Log"), "{err}");
    assert_eq!(fx.git(&["show", ":a"]), "first");
    fx.write("a", "second\n");
    repo.perform(&stage("a")).unwrap();
    let log = repo.operation_log().unwrap();
    assert_eq!(log.len(), 1);
    assert_eq!(repo.operation_log_tip().unwrap().as_ref(), Some(&log[0].id));
    undo_last(&repo);
    assert_eq!(fx.git(&["show", ":a"]), "first");
}

#[test]
fn writes_compact_expired_steps_without_redirecting_legacy_duplicate_selectors() {
    let mut fx = Fixture::new();
    fx.commit("a", "base\n", "Start");
    let repo = Repo::open(fx.path()).unwrap();
    fx.write("a", "first\n");
    repo.perform(&stage("a")).unwrap();
    let file = fx.path().join(".git/oxbow/oplog.jsonl");
    let original = std::fs::read_to_string(&file).unwrap();
    let mut step = repo.operation_log().unwrap().remove(0);
    step.time = 0;
    let expired = serde_json::to_string(&step).unwrap();
    std::fs::write(&file, format!("{expired}\n{original}")).unwrap();
    let late = format!("{}:1", step.id);
    assert_eq!(repo.operation_log_tip().unwrap().as_ref(), Some(&late));
    fx.write("a", "second\n");
    repo.perform(&stage("a")).unwrap();
    repo.operation_changes(&late, OperationSource::Index).unwrap();
    assert!(repo.operation_changes(&step.id, OperationSource::Index).is_err());
    let text = std::fs::read_to_string(&file).unwrap();
    std::fs::write(&file, text.replace(&original, &format!("{expired}\n"))).unwrap();
    let second = repo.operation_log_tip().unwrap();
    fx.write("a", "third\n");
    repo.perform(&stage("a")).unwrap();
    let text = std::fs::read_to_string(&file).unwrap();
    assert_eq!(text.lines().count(), 2);
    assert!(!text.contains(&expired));
    assert!(repo.operation_changes(&late, OperationSource::Index).is_err());
    assert_eq!(Some(&repo.operation_log().unwrap()[1].id), second.as_ref());
}

#[test]
fn repeated_steps_keep_distinct_snapshot_commits() {
    let mut fx = Fixture::new();
    fx.commit("a", "base\n", "Root");
    fx.write("a", "edit\n");
    let repo = Repo::open(fx.path()).unwrap();
    let before = repo.snapshot().unwrap();
    fx.git(&["add", "a"]);
    let after = repo.snapshot().unwrap();
    let mut ids = std::collections::BTreeSet::new();
    for _ in 0..4 {
        let entry = repo.record(&stage("a"), &before, &after, false).unwrap().unwrap();
        assert!(ids.insert(entry.id));
    }
    drop(repo);
    let log = Repo::open(fx.path()).unwrap().operation_log().unwrap();
    assert_eq!(log.len(), 4);
    for step in log {
        assert!(ids.remove(&step.id));
        assert_eq!(fx.git(&["cat-file", "-t", &step.id]), "commit");
    }
    assert_eq!(fx.git(&["log", "--all", "--format=%s"]), "Root");
}

#[test]
fn repeated_steps_in_an_old_log_restore_their_own_refs_stash_and_index() {
    let mut fx = Fixture::new();
    let head = fx.commit("a", "base\n", "Root");
    fx.git(&["branch", "topic"]);
    fx.write("a", "stashed\n");
    fx.git(&["stash", "push", "-m", "saved"]);
    let stash = fx.git(&["rev-parse", "refs/stash"]);
    fx.write("a", "edit\n");
    fx.write("new", "untracked\n");
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&stage("a")).unwrap();
    repo.perform(&Action::Unstage {
        paths: vec!["a".into()],
    })
    .unwrap();
    repo.perform(&Action::DeleteBranch {
        name: "topic".into(),
        force: false,
        upstream: None,
    })
    .unwrap();
    repo.perform(&Action::StashDrop {
        drop_id: None,
        index: 0,
        id: stash.clone(),
    })
    .unwrap();
    repo.perform(&stage("a")).unwrap();
    drop(repo);

    // Both Stage commits used to be identical within a second. Recreate that log regardless
    // of the clock. The trees are identical, but the intervening steps matter for Restore.
    let path = fx.path().join(".git/oxbow/oplog.jsonl");
    let text = std::fs::read_to_string(&path).unwrap();
    let mut lines: Vec<_> = text.lines().collect();
    lines[4] = lines[0];
    let old = lines.join("\n") + "\n";
    std::fs::write(&path, &old).unwrap();
    let repo = Repo::open(fx.path()).unwrap();
    let log = repo.operation_log().unwrap();
    assert_eq!(log.len(), 5);
    let (early, late) = (&log[4].id, &log[0].id);
    assert_ne!(early, late);
    let mut first: oxbow_core::OpEntry = serde_json::from_str(lines[0]).unwrap();
    assert!(repo.plan_restore(&first.id, true).is_err());
    assert!(repo.operation_changes(&first.id, OperationSource::Index).is_err());
    for id in [early, late] {
        assert_eq!(
            repo.operation_changes(id, OperationSource::Index).unwrap().files.len(),
            1
        );
    }
    assert_eq!(std::fs::read_to_string(&path).unwrap(), old);

    for after in [false, true] {
        for (id, topic) in [(early, true), (late, false)] {
            let repo = Repo::open(fx.path()).unwrap();
            let comparison = repo.compare_snapshot(id, after).unwrap();
            assert_eq!(comparison.refs.len(), 1);
            assert_eq!(comparison.refs[0].name, "refs/heads/topic");
            assert_eq!(comparison.refs[0].before.is_some(), topic);
            fx.write("a", "outside\n");
            fx.write("new", "outside\n");
            repo.perform(&Action::Restore { id: id.clone(), after }).unwrap();
            assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
            assert_eq!(
                fx.git(&["for-each-ref", "--format=%(objectname)", "refs/heads/topic"]),
                if topic { &head } else { "" }
            );
            assert_eq!(
                fx.git(&["stash", "list", "--format=%H"]),
                if topic { &stash } else { "" }
            );
            assert_eq!(fx.git(&["show", ":a"]), if after { "edit" } else { "base" });
            assert_eq!(std::fs::read(fx.path().join("a")).unwrap(), b"edit\n");
            assert_eq!(std::fs::read(fx.path().join("new")).unwrap(), b"untracked\n");
        }
    }

    // Expiring the first occurrence must not redirect a stale request to the second.
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(text.starts_with(&old));
    first.time = 0;
    std::fs::write(
        &path,
        text.replacen(lines[0], &serde_json::to_string(&first).unwrap(), 1),
    )
    .unwrap();
    assert!(repo.compare_snapshot(early, false).is_err());
    assert!(repo.plan_restore(early, true).is_err());
    repo.compare_snapshot(late, false).unwrap();
    // A malformed line containing a selector instead of an object ID cannot claim it.
    let mut invalid = log[0].clone();
    invalid.id = early.clone();
    let text = std::fs::read_to_string(&path).unwrap();
    std::fs::write(&path, text + &serde_json::to_string(&invalid).unwrap() + "\n").unwrap();
    assert!(repo.compare_snapshot(early, true).is_err());

    let saved = std::fs::read(&path).unwrap();
    let before = repo.snapshot().unwrap();
    for id in [early.clone(), format!("{}:999", first.id), first.id.clone()] {
        let (result, commands) = trace_action(&repo, &Action::Restore { id, after: true });
        assert!(
            result
                .unwrap_err()
                .to_string()
                .contains("no longer in the Operation Log")
        );
        assert!(commands.iter().any(|cmd| cmd.contains("write-tree")));
        assert!(
            !commands
                .iter()
                .any(|cmd| cmd.contains("ls-tree") && cmd.contains(&first.id)),
            "{commands:?}"
        );
        assert_eq!(std::fs::read(&path).unwrap(), saved);
        assert_eq!(repo.snapshot().unwrap(), before);
    }
}

#[test]
fn the_log_adds_nothing_to_the_history_and_skips_steps_that_changed_nothing() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    fx.write("a.txt", "b\n");
    fx.git(&["add", "a.txt"]);
    let repo = Repo::open(fx.path()).unwrap();
    // Staging what is already staged changes nothing.
    repo.perform(&Action::Stage {
        paths: vec!["a.txt".into()],
    })
    .unwrap();
    assert!(repo.operation_log().unwrap().is_empty());

    repo.perform(&Action::Discard {
        paths: vec!["a.txt".into()],
    })
    .ok();
    repo.perform(&Action::Unstage {
        paths: vec!["a.txt".into()],
    })
    .unwrap();
    assert_eq!(repo.operation_log().unwrap().len(), 1);
    assert_eq!(fx.git(&["log", "--all", "--format=%s"]), "Root");
    assert_eq!(
        fx.git(&["rev-parse", "refs/oxbow/oplog"]),
        fx.git(&["rev-parse", "HEAD"])
    );

    repo.perform(&Action::ClearOperationLog).unwrap();
    assert!(repo.operation_log().unwrap().is_empty());
}

#[test]
fn nothing_runs_when_the_state_before_cant_be_saved_unless_chosen() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    fx.write("a.txt", "edited\n");
    let repo = Repo::open(fx.path()).unwrap();
    // Where the snapshot's scratch index goes is a file: no snapshot can be taken.
    std::fs::write(fx.path().join(".git/oxbow"), "in the way").unwrap();
    let discard = Action::Discard {
        paths: vec!["a.txt".into()],
    };
    let never = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let err = repo.perform_with(&discard, &mut |_| {}, &never).unwrap_err();
    assert!(matches!(err, oxbow_core::Error::NoUndo(..)));
    // Said in plain words, not as the system's «File exists (os error 17)».
    assert!(err.to_string().contains("a file named .git/oxbow"), "{err}");
    assert_eq!(
        oxbow_core::classify_failure(&err, false),
        oxbow_core::FailureKind::NoUndo
    );
    assert_eq!(read(&fx, "a.txt").unwrap(), "edited\n");

    // Chosen: it runs, and says it isn't in the log.
    let mut events = Vec::new();
    repo.perform_without_undo(&discard, &mut |e| events.push(e), &never)
        .unwrap();
    assert_eq!(read(&fx, "a.txt").unwrap(), "a\n");
    assert!(
        events
            .iter()
            .any(|e| matches!(e, oxbow_core::ActionEvent::NotLogged { .. }))
    );
}

#[test]
fn a_step_that_cant_be_written_is_reported_apart_from_the_action() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    fx.write("a.txt", "edited\n");
    let repo = Repo::open(fx.path()).unwrap();
    // The log's file is a folder: the step can't be written down.
    std::fs::create_dir_all(fx.path().join(".git/oxbow/oplog.jsonl")).unwrap();
    let mut events = Vec::new();
    repo.perform_with(
        &Action::Discard {
            paths: vec!["a.txt".into()],
        },
        &mut |e| events.push(e),
        &std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
    )
    .unwrap();
    assert_eq!(read(&fx, "a.txt").unwrap(), "a\n");
    let reasons: Vec<&String> = events
        .iter()
        .filter_map(|e| match e {
            oxbow_core::ActionEvent::NotLogged { reason } => Some(reason),
            _ => None,
        })
        .collect();
    assert_eq!(reasons.len(), 1);
}

#[test]
fn a_step_written_down_reports_nothing() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    fx.write("a.txt", "edited\n");
    let repo = Repo::open(fx.path()).unwrap();
    let mut events = Vec::new();
    repo.perform_with(
        &Action::Discard {
            paths: vec!["a.txt".into()],
        },
        &mut |e| events.push(e),
        &std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
    )
    .unwrap();
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, oxbow_core::ActionEvent::NotLogged { .. }))
    );
    assert_eq!(repo.operation_log().unwrap().len(), 1);
}

#[test]
fn a_log_that_cant_be_read_is_an_error_not_an_empty_log() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    let repo = Repo::open(fx.path()).unwrap();
    assert!(repo.operation_log().unwrap().is_empty());
    std::fs::create_dir_all(fx.path().join(".git/oxbow/oplog.jsonl")).unwrap();
    let err = repo.operation_log().unwrap_err().to_string();
    assert!(err.starts_with("oplog.jsonl: "), "{err}");
}

#[test]
fn a_snapshot_is_whole_while_something_else_holds_the_index() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    fx.write("a.txt", "edited\n");
    fx.write("new.txt", "new\n");
    let repo = Repo::open(fx.path()).unwrap();
    let before = repo.snapshot().unwrap();

    // A `git status` or a commit in a terminal holds index.lock for a moment.
    let lock = fx.path().join(".git/index.lock");
    std::fs::write(&lock, "").unwrap();
    assert_eq!(repo.snapshot().unwrap(), before);
    std::fs::remove_file(&lock).unwrap();

    // Snapshots taken side by side, as a compare next to a step takes them.
    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                for _ in 0..4 {
                    assert_eq!(repo.snapshot().unwrap(), before);
                }
            });
        }
    });
}

#[test]
fn a_step_taken_during_a_merge_with_conflicts_cant_be_gone_back_to() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    fx.git(&["checkout", "-q", "-b", "topic"]);
    fx.commit("a.txt", "topic\n", "Topic");
    fx.git(&["checkout", "-q", "main"]);
    fx.commit("a.txt", "main\n", "Main");
    let _ = std::process::Command::new("git")
        .args(["merge", "-q", "topic"])
        .current_dir(fx.path())
        .output()
        .unwrap();
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&Action::CreateBranch {
        name: "fix".into(),
        start: None,
        switch: false,
        publish: None,
        fetch: None,
        stash: false,
    })
    .unwrap();
    let id = repo.operation_log().unwrap()[0].id.clone();
    let err = repo.plan_restore(&id, false).unwrap_err();
    assert!(err.to_string().contains("conflict stages"), "{err}");
}

/// Set `cancel` from another thread once `ready` holds.
#[cfg(unix)]
fn stop_when(
    cancel: &std::sync::Arc<std::sync::atomic::AtomicBool>,
    ready: impl Fn() -> bool + Send + 'static,
) -> std::thread::JoinHandle<()> {
    let stop = cancel.clone();
    std::thread::spawn(move || {
        let start = std::time::Instant::now();
        while !ready() && start.elapsed() < std::time::Duration::from_secs(20) {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
    })
}

#[cfg(unix)]
#[test]
fn pack_snapshot_handles_stop_external_edits_and_git_failure() {
    use std::os::unix::fs::PermissionsExt;
    use std::process::Command;
    use std::sync::{Arc, atomic::AtomicBool};

    // The test Git program is process-wide. Other Operation Log tests keep running real Git.
    const CHILD: &str = "OXBOW_TEST_PACK_SNAPSHOT";
    let Ok(scenario) = std::env::var(CHILD) else {
        for scenario in [
            "stop",
            "edit",
            "failure",
            "attrs-before",
            "attrs-after",
            "warm-stop",
            "add-stop",
            "add-retry",
            "copy-failure",
        ] {
            let output = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "pack_snapshot_handles_stop_external_edits_and_git_failure",
                    "--nocapture",
                ])
                .env(CHILD, scenario)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{scenario}: {}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }
        return;
    };

    let mut fx = many_tracked_edits();
    fx.write("outside", "new file\n");
    let wrapper = fx.path().join(".git/test-git");
    let edited = fx.path().join("keep/4/50");
    let timestamp = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_750_000_000);
    std::fs::File::options()
        .write(true)
        .open(&edited)
        .unwrap()
        .set_modified(timestamp)
        .unwrap();
    std::fs::copy(&edited, fx.path().join(".git/reference-time")).unwrap();
    std::fs::File::options()
        .write(true)
        .open(fx.path().join(".git/reference-time"))
        .unwrap()
        .set_modified(timestamp)
        .unwrap();
    if scenario.starts_with("attrs-") {
        fx.git(&["config", "filter.upper.clean", "tr a-z A-Z"]);
    }
    if matches!(scenario.as_str(), "edit" | "attrs-before" | "attrs-after") {
        std::thread::sleep(std::time::Duration::from_secs(3));
    }
    fx.write(
        ".git/test-git",
        r#"#!/bin/sh
set -e
attributes() {
    printf 'keep/4/50 filter=upper\n' > .git/info/attributes
}
# copy_index preserves the mode, so reopening the copy to set its mtime fails.
# Git itself can still replace the tracked index via its lock file.
if [ "$OXBOW_TEST_PACK_SNAPSHOT" = copy-failure ] && [ -n "${GIT_INDEX_FILE:-}" ]; then
    case "$*" in
        *"add -u")
            git "$@"
            chmod 400 "$GIT_INDEX_FILE"
            printf '%s' "$GIT_INDEX_FILE" > .git/tracked-index
            exit 0 ;;
        *"add --pathspec-from-file=- --pathspec-file-nul")
            printf '%s' "$GIT_INDEX_FILE" > .git/untracked-index ;;
    esac
fi
case "${GIT_INDEX_FILE:-}:$*" in
    ?*:*"add --pathspec-from-file=- --pathspec-file-nul")
        case "$OXBOW_TEST_PACK_SNAPSHOT" in
            add-stop) touch .git/add-entered; sleep 20 ;;
            add-retry) if mkdir .git/failed-once 2>/dev/null; then git "$@"; exit 88; fi ;;
        esac
        ;;
    */snapshot-marked-*.index:*"add -u")
        git show :keep/4/50 > .git/marked-content
        if [ "$OXBOW_TEST_PACK_SNAPSHOT" = attrs-after ]; then
            git "$@"
            attributes
            exit 0
        fi
        ;;
esac
for arg; do
    if [ "$arg" = fast-import ]; then
        touch .git/pack-entered
        case "$OXBOW_TEST_PACK_SNAPSHOT" in
            stop) sleep 20 ;;
            warm-stop) if mkdir .git/warming 2>/dev/null; then sleep 20; fi ;;
            edit) git "$@"; printf 'update\n' > keep/4/50; touch -r .git/reference-time keep/4/50; exit 0 ;;
            failure) exit 88 ;;
            attrs-before) git "$@"; attributes; exit 0 ;;
        esac
    fi
done
exec git "$@"
"#,
    );
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).unwrap();
    oxbow_core::config::set_git_program(Some(wrapper));
    let repo = Repo::open(fx.path()).unwrap();
    let before = fx.git(&["write-tree"]);
    let entered = fx.path().join(".git/pack-entered");
    let cancel = Arc::new(AtomicBool::new(false));
    if scenario == "copy-failure" {
        // Root can reopen read-only files for writing.
        if Command::new("id").arg("-u").output().unwrap().stdout == b"0\n" {
            return;
        }
        let commands = stage_with_trace(&repo);
        assert_eq!(commands.iter().filter(|cmd| cmd.contains("add -u")).count(), 1);
        let tracked = read(&fx, ".git/tracked-index").unwrap();
        assert_eq!(read(&fx, ".git/untracked-index").unwrap(), tracked);
        assert!(scratch_entries(fx.path()).is_empty());
        let step = repo.operation_log().unwrap().remove(0);
        assert_eq!(
            fx.git(&["show", &format!("{}:outside", step.before.worktree)]),
            "new file"
        );
        assert_eq!(
            fx.git(&["show", &format!("{}:keep/4/50", step.before.worktree)]),
            "edited"
        );
        return;
    }
    if scenario == "warm-stop" {
        std::thread::scope(|scope| {
            let warmup = scope.spawn(|| repo.warm_undo_index(&cancel));
            let started = std::time::Instant::now();
            while !fx.path().join(".git/warming").exists() {
                assert!(started.elapsed() < std::time::Duration::from_secs(10));
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            fx.write("outside", "during warmup\n");
            repo.perform(&stage("stage-me")).unwrap();
            cancel.store(true, std::sync::atomic::Ordering::Relaxed);
            assert!(matches!(warmup.join().unwrap(), Err(oxbow_core::Error::Cancelled)));
        });
        let step = repo.operation_log().unwrap().remove(0);
        assert_eq!(
            fx.git(&["show", &format!("{}:outside", step.before.worktree)]),
            "during warmup"
        );
        assert_eq!(scratch_entries(fx.path()).len(), 1);
        drop(repo);
        assert!(scratch_entries(fx.path()).is_empty());
        return;
    }
    if scenario.starts_with("add-") {
        repo.warm_undo_index(&Default::default()).unwrap();
        assert_eq!(scratch_entries(fx.path()).len(), 1);
    }
    if scenario == "add-retry" {
        let commands = stage_with_trace(&repo);
        assert!(fx.path().join(".git/failed-once").exists());
        assert_eq!(commands.iter().filter(|cmd| cmd.contains("add -u")).count(), 2);
        let step = repo.operation_log().unwrap().remove(0);
        assert_eq!(
            fx.git(&["show", &format!("{}:outside", step.before.worktree)]),
            "new file"
        );
        assert_eq!(scratch_entries(fx.path()).len(), 1);
        return;
    }
    if !scenario.ends_with("stop") {
        let commands = stage_with_trace(&repo);
        assert!(entered.exists());
        let step = repo.operation_log().unwrap().remove(0);
        let expected = match scenario.as_str() {
            "edit" => "update",
            "attrs-before" | "attrs-after" => "EDITED",
            _ => "edited",
        };
        if matches!(scenario.as_str(), "edit" | "attrs-before" | "attrs-after") {
            assert!(commands.iter().any(|cmd| cmd.contains("--export-marks=")));
        }
        let marked = read(&fx, ".git/marked-content");
        if matches!(scenario.as_str(), "edit" | "attrs-after") {
            assert_eq!(marked.as_deref(), Some("edited\n"));
        } else {
            assert!(marked.is_none());
        }
        assert_eq!(
            fx.git(&["show", &format!("{}:keep/4/50", step.before.worktree)]),
            expected
        );
        assert_eq!(edited.metadata().unwrap().modified().unwrap(), timestamp);
        return;
    }

    let marker = if scenario == "add-stop" {
        fx.path().join(".git/add-entered")
    } else {
        entered.clone()
    };
    let stopper = stop_when(&cancel, move || marker.exists());
    let started = std::time::Instant::now();
    let result = repo.perform_with(
        &Action::Stage {
            paths: vec!["stage-me".into()],
        },
        &mut |_| {},
        &cancel,
    );
    stopper.join().unwrap();
    assert!(matches!(result, Err(oxbow_core::Error::Cancelled)), "{result:?}");
    assert!(
        started.elapsed() < std::time::Duration::from_secs(10),
        "{:?}",
        started.elapsed()
    );
    assert!(entered.exists());
    assert_eq!(fx.git(&["write-tree"]), before);
    assert!(repo.operation_log().unwrap().is_empty());
    assert!(scratch_entries(fx.path()).is_empty());
}

#[cfg(unix)]
#[test]
fn stop_ends_the_snapshot_before_an_action_and_nothing_runs() {
    let mut fx = Fixture::new();
    // A clean filter that takes long: saving the files for Undo runs it on the changed file.
    fx.commit(".gitattributes", "slow.txt filter=slow\n", "Attributes");
    fx.commit("slow.txt", "a\n", "Slow");
    fx.git(&["config", "filter.slow.clean", "touch filter-ran; sleep 20; cat"]);
    fx.write("slow.txt", "edited\n");
    fx.write("b.txt", "new\n");
    let _ = std::fs::remove_file(fx.path().join("filter-ran"));
    let repo = Repo::open(fx.path()).unwrap();
    let logged = repo.operation_log().unwrap().len();

    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let ran = fx.path().join("filter-ran");
    let stopper = stop_when(&cancel, move || ran.exists());
    let started = std::time::Instant::now();
    let err = repo
        .perform_with(
            &Action::Stage {
                paths: vec!["b.txt".into()],
            },
            &mut |_| {},
            &cancel,
        )
        .unwrap_err();
    stopper.join().unwrap();
    assert!(matches!(err, oxbow_core::Error::Cancelled), "{err}");
    assert!(
        started.elapsed() < std::time::Duration::from_secs(10),
        "Stop waited for the snapshot: {:?}",
        started.elapsed()
    );
    // The action never ran, and there is no step to undo.
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "");
    assert_eq!(repo.operation_log().unwrap().len(), logged);
}

#[test]
fn stop_pressed_before_an_action_starts_runs_nothing() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    fx.write("b.txt", "new\n");
    let repo = Repo::open(fx.path()).unwrap();
    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let err = repo
        .perform_with(
            &Action::Stage {
                paths: vec!["b.txt".into()],
            },
            &mut |_| {},
            &cancel,
        )
        .unwrap_err();
    assert!(matches!(err, oxbow_core::Error::Cancelled), "{err}");
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "");
    assert!(repo.operation_log().unwrap().is_empty());
}

#[cfg(unix)]
#[test]
fn an_action_stopped_while_it_runs_is_still_written_down_for_undo() {
    stopped_commit(false);
    stopped_commit(true);
}

#[cfg(unix)]
fn stopped_commit(empty: bool) {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    if !empty {
        fx.write("a.txt", "edited\n");
        fx.git(&["add", "a.txt"]);
    }
    // The hook changes a file and then hangs: Stop ends it after it changed the file.
    let hook = fx.path().join(".git/hooks/pre-commit");
    std::fs::write(&hook, "#!/bin/sh\necho made > hook-made.txt\nsleep 20\n").unwrap();
    let mut permissions = std::fs::metadata(&hook).unwrap().permissions();
    std::os::unix::fs::PermissionsExt::set_mode(&mut permissions, 0o755);
    std::fs::set_permissions(&hook, permissions).unwrap();
    let repo = Repo::open(fx.path()).unwrap();

    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let made = fx.path().join("hook-made.txt");
    let stopper = stop_when(&cancel, move || made.exists());
    // Even with Stop set around it the way a read's is, the writing down isn't stopped.
    let err = oxbow_core::cli::stoppable(&cancel, || {
        repo.perform_with(
            &Action::Commit {
                message: "Second".into(),
                amend: false,
                empty,
                secret_approval: None,
                skip_checks: true,
                no_verify: false,
                sign_off: false,
                changelist: None,
            },
            &mut |_| {},
            &cancel,
        )
    })
    .unwrap_err();
    stopper.join().unwrap();
    assert!(matches!(err, oxbow_core::Error::Cancelled), "{err}");
    let log = repo.operation_log().unwrap();
    assert_eq!(log.len(), 1, "the stopped step isn't in the Operation Log");
    // Undo takes back the file the hook made.
    undo_last(&repo);
    assert_eq!(read(&fx, "hook-made.txt"), None);
}

#[test]
fn a_repository_opened_again_still_knows_where_git_keeps_its_files() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "one\n", "Root");
    let repo = Repo::open(fx.path()).unwrap();
    fx.write("a.txt", "two\n");
    repo.perform(&Action::Stage {
        paths: vec!["a.txt".into()],
    })
    .unwrap();

    // As each read of the history opens it again.
    let repo = repo.reopen().unwrap();
    fx.write("a.txt", "three\n");
    oxbow_core::console::scope(
        Some(fx.path()),
        oxbow_core::console::EntryKind::Action,
        "Unstage",
        || {
            repo.perform(&Action::Unstage {
                paths: vec!["a.txt".into()],
            })
        },
    )
    .unwrap();
    let entries = oxbow_core::console::entries(Some(fx.path()));
    let ran: Vec<&str> = entries
        .iter()
        .filter(|entry| entry.title == "Unstage")
        .flat_map(|entry| &entry.commands)
        .map(|ran| ran.display.as_str())
        .collect();
    assert!(ran.iter().any(|ran| ran.starts_with("git restore")), "{ran:?}");
    assert!(!ran.iter().any(|ran| ran.contains("--git-path")), "{ran:?}");
    assert_eq!(repo.operation_log().unwrap().len(), 2);
}

/// Run `action` in a Console entry named `title`.
fn perform_as(repo: &Repo, fx: &Fixture, title: &str, action: Action) {
    oxbow_core::console::scope(Some(fx.path()), oxbow_core::console::EntryKind::Action, title, || {
        repo.perform(&action)
    })
    .unwrap();
}

/// Wait until the watch's count has moved on from `from` and then stayed still for a moment.
fn settled(watch: &oxbow_core::Watch, from: u64) {
    let started = std::time::Instant::now();
    let mut last = (watch.seen().unwrap(), std::time::Instant::now());
    while started.elapsed() < std::time::Duration::from_secs(5) {
        std::thread::sleep(std::time::Duration::from_millis(10));
        let now = watch.seen().unwrap();
        if now != last.0 {
            last = (now, std::time::Instant::now());
        } else if now != from && last.1.elapsed() > std::time::Duration::from_millis(300) {
            return;
        }
    }
    panic!("the watch saw no change");
}

fn staged(fx: &mut Fixture) -> String {
    fx.git(&["diff", "--cached", "--name-only"])
}

/// A repository with `a.txt` and `b.txt` committed, watched as the window watches it, with
/// `a.txt` saved and staged once and the watch caught up: the next save is the one that must stay.
fn watched_after_a_stage() -> (Fixture, Repo, oxbow_core::Watch) {
    let mut fx = Fixture::new();
    fx.write("a.txt", "a1\n");
    fx.commit("b.txt", "b1\n", "Root");
    let repo = Repo::open(fx.path()).unwrap();
    let watch = repo.watch(|_| {}).unwrap();
    assert!(watch.files);
    let from = watch.seen().unwrap();
    fx.write("a.txt", "first edit\n");
    settled(&watch, from);
    repo.perform(&stage("a.txt")).unwrap();
    (fx, repo, watch)
}

fn stage(path: &str) -> Action {
    Action::Stage {
        paths: vec![path.into()],
    }
}

// The watch hears of a save only a moment later: none of these waits for it before the step.

#[test]
fn undo_of_a_stage_keeps_the_file_as_saved_just_before_it() {
    let (mut fx, repo, _watch) = watched_after_a_stage();
    fx.write("a.txt", "second edit\n");
    repo.perform(&stage("a.txt")).unwrap();
    undo_last(&repo);
    assert_eq!(read(&fx, "a.txt").as_deref(), Some("second edit\n"));
    assert_eq!(fx.git(&["show", ":a.txt"]), "first edit");
}

#[test]
fn undo_of_a_stage_keeps_another_file_saved_just_before_it() {
    let (fx, repo, _watch) = watched_after_a_stage();
    fx.write("b.txt", "b2\n");
    fx.write("a.txt", "second edit\n");
    repo.perform(&stage("a.txt")).unwrap();
    undo_last(&repo);
    assert_eq!(read(&fx, "b.txt").as_deref(), Some("b2\n"));
    assert_eq!(read(&fx, "a.txt").as_deref(), Some("second edit\n"));
}

#[test]
fn undo_of_a_stage_keeps_a_new_file_made_just_before_it() {
    let (mut fx, repo, _watch) = watched_after_a_stage();
    fx.write("new.txt", "new\n");
    repo.perform(&stage("new.txt")).unwrap();
    undo_last(&repo);
    assert_eq!(read(&fx, "new.txt").as_deref(), Some("new\n"));
    assert_eq!(fx.git(&["status", "--porcelain", "--", "new.txt"]), "?? new.txt");
}

#[test]
fn saving_staging_and_undoing_in_quick_turns_loses_no_save() {
    let (mut fx, repo, _watch) = watched_after_a_stage();
    for turn in 0..5 {
        let text = format!("turn {turn}\n");
        fx.write("a.txt", &text);
        repo.perform(&stage("a.txt")).unwrap();
        undo_last(&repo);
        assert_eq!(read(&fx, "a.txt").as_deref(), Some(text.as_str()), "turn {turn}");
        // Unstaged again: the index is as before this turn's step.
        assert_eq!(fx.git(&["show", ":a.txt"]), "first edit", "turn {turn}");
    }
}

#[test]
fn what_is_staged_outside_between_two_steps_is_kept_by_undo() {
    let mut fx = Fixture::new();
    fx.write("a.txt", "a1\n");
    fx.commit("b.txt", "b1\n", "Root");
    let repo = Repo::open(fx.path()).unwrap();
    let watch = repo.watch(|_| {}).unwrap();
    let from = watch.seen().unwrap();
    fx.write("a.txt", "a2\n");
    fx.write("b.txt", "b2\n");
    settled(&watch, from);
    perform_as(
        &repo,
        &fx,
        "Stage",
        Action::Stage {
            paths: vec!["a.txt".into()],
        },
    );
    // Staged in a terminal: the watch counts no change of files for it, the index stages more.
    fx.git(&["add", "b.txt"]);
    perform_as(
        &repo,
        &fx,
        "Unstage",
        Action::Unstage {
            paths: vec!["a.txt".into()],
        },
    );
    assert_eq!(staged(&mut fx), "b.txt");
    undo_last(&repo);
    assert_eq!(staged(&mut fx), "a.txt\nb.txt");
}

#[test]
fn a_longer_expiry_of_the_logs_own_ref_counts() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    fx.git(&["config", "gc.reflogExpireUnreachable", "40.days"]);
    fx.git(&["config", "gc.refs/oxbow/oplog.reflogExpireUnreachable", "5.days"]);
    fx.write("a.txt", "b\n");
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&Action::Stage {
        paths: vec!["a.txt".into()],
    })
    .unwrap();
    let log = repo.operation_log().unwrap();
    assert_eq!(log[0].expires, log[0].time + 5 * 86_400);
}

#[test]
fn undo_switch_refuses_a_branch_taken_by_another_worktree() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "root\n", "Root");
    fx.git(&["switch", "-qc", "topic"]);
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&Action::Switch {
        branch: "main".into(),
        stash: false,
        keep: None,
    })
    .unwrap();
    let action = Action::Restore {
        id: repo.operation_log().unwrap()[0].id.clone(),
        after: false,
    };
    // Planning before the other checkout succeeds; execution must check again.
    repo.plan(&action).unwrap();
    let other = fx.path().parent().unwrap().join("other");
    fx.git(&["worktree", "add", other.to_str().unwrap(), "topic"]);
    let before = fx.git(&["status", "--porcelain=v2", "--branch"]);
    assert!(repo.plan(&action).unwrap_err().to_string().contains("checked out"));
    assert!(repo.perform(&action).unwrap_err().to_string().contains("checked out"));
    assert_eq!(fx.git(&["status", "--porcelain=v2", "--branch"]), before);
    assert_eq!(repo.head().unwrap().branch.as_deref(), Some("main"));
    fx.git(&["-C", other.to_str().unwrap(), "switch", "--detach"]);
    repo.perform(&action).unwrap();
    assert_eq!(repo.head().unwrap().branch.as_deref(), Some("topic"));
}

fn restore_refuses_a_ref_taken_by_another_worktree(created: bool) {
    for after in [false, true] {
        let mut fx = Fixture::new();
        fx.commit("a.txt", "root\n", "Root");
        let root = fx.git(&["rev-parse", "HEAD"]);
        fx.commit("a.txt", "next\n", "Next");
        if !created {
            fx.git(&["branch", "topic", &root]);
        }
        let repo = Repo::open(fx.path()).unwrap();
        // Restore to Here on this step must also check refs changed by newer steps.
        fx.write("notes.txt", "notes\n");
        repo.perform(&Action::Stage {
            paths: vec!["notes.txt".into()],
        })
        .unwrap();
        let earlier = repo.operation_log().unwrap()[0].id.clone();
        let before = repo.snapshot().unwrap();
        fx.git(&["branch", "-f", "topic", "HEAD"]);
        let later = repo.snapshot().unwrap();
        let entry = repo
            .record(
                &Action::CreateBranch {
                    name: "topic".into(),
                    start: None,
                    switch: false,
                    publish: None,
                    fetch: None,
                    stash: false,
                },
                &before,
                &later,
                false,
            )
            .unwrap()
            .unwrap();
        let action = Action::Restore {
            id: if after { earlier } else { entry.id },
            after,
        };
        repo.plan(&action).unwrap();
        let other = fx.path().parent().unwrap().join("other");
        let path = other.to_str().unwrap();
        fx.git(&["worktree", "add", path, "topic"]);
        std::fs::write(other.join("a.txt"), "external work\n").unwrap();
        let tip = fx.git(&["rev-parse", "topic"]);
        let status = fx.git(&["status", "--porcelain=v2", "--branch"]);
        let other_status = fx.git(&["-C", path, "status", "--porcelain=v2", "--branch"]);
        for err in [repo.plan(&action).unwrap_err(), repo.perform(&action).unwrap_err()] {
            let message = err.to_string();
            assert!(message.contains("topic") && message.contains(path), "{message}");
        }
        assert_eq!(fx.git(&["rev-parse", "topic"]), tip);
        assert_eq!(fx.git(&["status", "--porcelain=v2", "--branch"]), status);
        assert_eq!(
            fx.git(&["-C", path, "status", "--porcelain=v2", "--branch"]),
            other_status
        );
        assert_eq!(std::fs::read_to_string(other.join("a.txt")).unwrap(), "external work\n");
        fx.git(&["-C", path, "switch", "--detach"]);
        repo.perform(&action).unwrap();
        assert_eq!(fx.git(&["branch", "--list", "topic"]).is_empty(), created);
        if !created {
            assert_eq!(fx.git(&["rev-parse", "topic"]), root);
        }
    }
}

#[test]
fn restore_refuses_to_move_a_branch_in_another_worktree() {
    restore_refuses_a_ref_taken_by_another_worktree(false);
}

#[test]
fn restore_refuses_to_delete_a_branch_in_another_worktree() {
    restore_refuses_a_ref_taken_by_another_worktree(true);
}

#[test]
fn restore_keeps_stashes_created_outside_this_worktrees_log() {
    for linked in [false, true] {
        for after in [false, true] {
            let mut fx = Fixture::new();
            fx.commit("a.txt", "root\n", "Root");
            let repo = Repo::open(fx.path()).unwrap();
            fx.write("a.txt", "staged\n");
            repo.perform(&Action::Stage {
                paths: vec!["a.txt".into()],
            })
            .unwrap();
            let earlier = repo.operation_log().unwrap()[0].id.clone();
            fx.git(&["stash", "push", "-m", "original"]);
            let original = repo.stashes().unwrap()[0].id.clone();
            repo.perform(&Action::StashDrop {
                drop_id: None,
                index: 0,
                id: original,
            })
            .unwrap();
            let action = Action::Restore {
                id: if after {
                    earlier
                } else {
                    repo.operation_log().unwrap()[0].id.clone()
                },
                after,
            };
            repo.plan(&action).unwrap();
            let folder = if linked {
                let other = fx.path().parent().unwrap().join("other");
                fx.git(&["worktree", "add", "-b", "topic", other.to_str().unwrap()]);
                other
            } else {
                fx.path().to_path_buf()
            };
            std::fs::write(folder.join("external.txt"), "irreplaceable work\n").unwrap();
            if linked {
                Repo::open(&folder)
                    .unwrap()
                    .perform(&Action::StashPush {
                        message: Some("external".into()),
                        untracked: true,
                        paths: vec![],
                        staged: false,
                    })
                    .unwrap();
            } else {
                fx.git(&["stash", "push", "--include-untracked", "-m", "external"]);
            }
            let list = fx.git(&["stash", "list", "--format=%H %gs"]);
            let reflog = fx.git(&["reflog", "show", "--format=%H %gs", "refs/stash"]);
            let status = fx.git(&["status", "--porcelain=v2", "--branch"]);
            for err in [repo.plan(&action).unwrap_err(), repo.perform(&action).unwrap_err()] {
                assert!(matches!(err, oxbow_core::Error::Changed(_)), "{err}");
                assert!(err.to_string().contains("stash list changed"), "{err}");
            }
            assert_eq!(fx.git(&["stash", "list", "--format=%H %gs"]), list);
            assert_eq!(fx.git(&["reflog", "show", "--format=%H %gs", "refs/stash"]), reflog);
            assert_eq!(fx.git(&["show", "stash@{0}^3:external.txt"]), "irreplaceable work");
            assert_eq!(fx.git(&["status", "--porcelain=v2", "--branch"]), status);
        }
    }
}

#[test]
fn restore_checks_external_stash_changes_between_logged_steps() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "root\n", "Root");
    let repo = Repo::open(fx.path()).unwrap();
    fx.write("a.txt", "first\n");
    repo.perform(&Action::StashPush {
        message: Some("first".into()),
        untracked: true,
        paths: vec![],
        staged: false,
    })
    .unwrap();
    let first = repo.operation_log().unwrap()[0].id.clone();
    fx.write("external.txt", "external\n");
    fx.git(&["stash", "push", "--include-untracked", "-m", "external"]);
    fx.write("a.txt", "last\n");
    repo.perform(&Action::StashPush {
        message: Some("last".into()),
        untracked: true,
        paths: vec![],
        staged: false,
    })
    .unwrap();
    let list = fx.git(&["stash", "list", "--format=%H %gs"]);
    let action = Action::Restore {
        id: first,
        after: false,
    };
    assert!(
        repo.plan(&action)
            .unwrap_err()
            .to_string()
            .contains("stash list changed")
    );
    assert!(
        repo.perform(&action)
            .unwrap_err()
            .to_string()
            .contains("stash list changed")
    );
    assert_eq!(fx.git(&["stash", "list", "--format=%H %gs"]), list);
    assert_eq!(fx.git(&["show", "stash@{1}^3:external.txt"]), "external");
    // Each contiguous part can still be undone safely on its own.
    undo_last(&repo);
    assert_eq!(repo.stashes().unwrap().len(), 2);
}

#[test]
fn restore_accepts_contiguous_stash_steps_and_an_already_restored_list() {
    for already in [false, true] {
        let mut fx = Fixture::new();
        fx.commit("a.txt", "root\n", "Root");
        let repo = Repo::open(fx.path()).unwrap();
        for message in ["first", "last"] {
            fx.write("a.txt", message);
            repo.perform(&Action::StashPush {
                message: Some(message.into()),
                untracked: true,
                paths: vec![],
                staged: false,
            })
            .unwrap();
        }
        let log = repo.operation_log().unwrap();
        let action = Action::Restore {
            id: log[1].id.clone(),
            after: false,
        };
        if already {
            fx.git(&["stash", "clear"]);
        }
        repo.perform(&action).unwrap();
        assert!(repo.stashes().unwrap().is_empty());
        assert_eq!(read(&fx, "a.txt").unwrap(), "first");
    }
}

#[test]
fn checking_out_unicode_tags_keeps_their_names_in_the_log_and_can_be_undone() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "root\n", "Root");
    let root = fx.git(&["rev-parse", "HEAD"]);
    let repo = Repo::open(fx.path()).unwrap();
    for tag in ["123456ä", "123456😀", "ветка-длинная", "release-2026.11"] {
        fx.git(&["tag", tag]);
        let action = Action::Detach {
            commit: tag.into(),
            stash: false,
        };
        let title = format!("Check out {tag}");
        assert_eq!(repo.action_title(&action), title);
        let plan = repo.plan(&action).unwrap();
        assert!(plan.commands.iter().any(|c| c.args.iter().any(|arg| arg == tag)));
        repo.perform(&action).unwrap();
        assert!(repo.head().unwrap().branch.is_none());
        assert_eq!(fx.git(&["rev-parse", "HEAD"]), root);
        assert_eq!(repo.operation_log().unwrap()[0].title, title);
        undo_last(&repo);
        assert_eq!(repo.head().unwrap().branch.as_deref(), Some("main"));
    }
}

fn assert_snapshot_preserves_index_and_config(repo: &Repo, fx: &Fixture) {
    let state = || {
        [
            ".git/index",
            ".git/config",
            ".git/config.worktree",
            ".git/info/sparse-checkout",
        ]
        .map(|path| {
            let path = fx.path().join(path);
            path.try_exists().unwrap().then(|| std::fs::read(path).unwrap())
        })
    };
    let before = state();
    repo.snapshot().unwrap();
    assert_eq!(state(), before);
}

#[test]
fn undo_keeps_edits_hidden_by_index_flags() {
    for flag in ["--assume-unchanged", "--skip-worktree"] {
        let mut fx = Fixture::new();
        fx.commit("hidden.txt", "original\n", "Base");
        fx.commit("visible.txt", "old\n", "Other");
        fx.git(&["update-index", flag, "hidden.txt"]);
        let flags = fx.git(&["ls-files", "-v", "hidden.txt"]);
        fx.write("hidden.txt", "precious local edit\n");
        fx.write("visible.txt", "visible edit\n");
        let repo = Repo::open(fx.path()).unwrap();
        assert_snapshot_preserves_index_and_config(&repo, &fx);
        assert_eq!(read(&fx, "hidden.txt").unwrap(), "precious local edit\n");
        repo.perform(&Action::Stage {
            paths: vec!["visible.txt".into()],
        })
        .unwrap();
        assert_eq!(
            fx.git(&["ls-files", "-v", "hidden.txt"]),
            flags,
            "snapshot changed the real index"
        );
        let log = repo.operation_log().unwrap();
        assert_eq!(
            fx.git(&["show", &format!("{}:hidden.txt", log[0].before.worktree)]),
            "precious local edit",
            "{flag}"
        );
        fx.write("hidden.txt", "later edit\n");
        undo_last(&repo);
        assert_eq!(read(&fx, "hidden.txt").unwrap(), "precious local edit\n", "{flag}");
        assert_eq!(fx.git(&["show", ":visible.txt"]), "old");
        assert_eq!(
            fx.git(&["ls-files", "-v", "hidden.txt"]),
            flags,
            "Undo changed the index flags"
        );
        undo_last(&repo);
        assert_eq!(read(&fx, "hidden.txt").unwrap(), "later edit\n", "{flag}");
        assert_eq!(fx.git(&["show", ":visible.txt"]), "visible edit");
        assert_eq!(fx.git(&["ls-files", "-v", "hidden.txt"]), flags);
    }
}

fn sparse_checkout_keep(fx: &mut Fixture, sparse_index: bool) {
    if sparse_index {
        fx.git(&["sparse-checkout", "init", "--cone", "--sparse-index"]);
    } else {
        fx.git(&["sparse-checkout", "init", "--cone"]);
    }
    fx.git(&["sparse-checkout", "set", "keep"]);
}

#[test]
fn a_snapshot_keeps_absent_sparse_files_and_edits_outside_the_cone() {
    for (sparse_index, outside) in [(false, true), (false, false), (true, true), (true, false)] {
        if sparse_index && !support::git_at_least(2, 32) {
            continue;
        }
        let mut fx = Fixture::new();
        fx.commit("keep/a.txt", "kept\n", "Base");
        fx.commit("omit/b.txt", "omitted\n", "Outside");
        fx.commit("omit/c.txt", "other omitted\n", "More");
        sparse_checkout_keep(&mut fx, sparse_index);
        assert!(!fx.path().join("omit/b.txt").exists());
        if outside {
            fx.write("omit/c.txt", "edited outside cone\n");
        }
        fx.write("keep/a.txt", "changed\n");
        let repo = Repo::open(fx.path()).unwrap();
        assert_snapshot_preserves_index_and_config(&repo, &fx);
        assert!(!fx.path().join("omit/b.txt").exists());
        assert_eq!(
            read(&fx, "omit/c.txt").as_deref(),
            outside.then_some("edited outside cone\n")
        );
        repo.perform(&Action::Stage {
            paths: vec!["keep/a.txt".into()],
        })
        .unwrap();
        let step = &repo.operation_log().unwrap()[0];
        assert_eq!(
            fx.git(&["show", &format!("{}:omit/b.txt", step.before.worktree)]),
            "omitted"
        );
        assert_eq!(
            fx.git(&["show", &format!("{}:omit/c.txt", step.before.worktree)]),
            if outside {
                "edited outside cone"
            } else {
                "other omitted"
            }
        );
        assert!(!fx.path().join("omit/b.txt").exists());
        if outside {
            fx.write("omit/c.txt", "later edit\n");
        }
        for (staged, edit) in [("kept", "edited outside cone\n"), ("changed", "later edit\n")] {
            undo_last(&repo);
            assert_eq!(fx.git(&["show", ":keep/a.txt"]), staged);
            assert!(!fx.path().join("omit/b.txt").exists());
            assert_eq!(fx.path().join("omit/c.txt").exists(), outside);
            assert_eq!(read(&fx, "omit/c.txt").as_deref(), outside.then_some(edit));
        }
    }
}

#[test]
fn reftable_undo_restores_the_branch_index_and_original_tag_object() {
    let mut fx = Fixture::files();
    let base = fx.commit("base", "a", "Base");
    let tip = fx.commit("local", "b", "Local");
    fx.git(&["branch", "other", &base]);
    fx.git(&["tag", "-am", "Annotation", "saved"]);
    let tag = fx.git(&["rev-parse", "refs/tags/saved"]);
    fx.git(&["symbolic-ref", "refs/remotes/origin/HEAD", "refs/heads/main"]);
    if !fx.migrate_to_reftable() {
        return;
    }
    let repo = Repo::open(fx.path()).unwrap();
    let history = repo.history(&Default::default()).unwrap();
    assert_eq!(history.refs.len(), 3);
    assert!(history.refs.iter().any(|r| r.name == "saved" && r.target == tip));
    assert!(history.refs.iter().any(|r| r.name == "other" && r.target == base));
    repo.perform(&Action::Reset {
        commit: base.clone(),
        mode: ResetMode::Hard,
    })
    .unwrap();
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), base);
    undo_last(&repo);
    assert_eq!(fx.git(&["rev-parse", "refs/heads/main"]), tip);
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), tip);
    assert_eq!(fx.git(&["status", "--porcelain"]), "");
    assert_eq!(read(&fx, "local").as_deref(), Some("b"));
    repo.perform(&Action::DeleteTag {
        name: "saved".into(),
        remote: None,
    })
    .unwrap();
    assert_eq!(fx.git(&["tag", "-l"]), "");
    undo_last(&repo);
    assert_eq!(fx.git(&["rev-parse", "refs/tags/saved"]), tag);

    fx.git(&["switch", "--detach", &base]);
    let head = repo.head().unwrap();
    assert_eq!(head.branch, None);
    assert_eq!(head.commit, Some(base));
    repo.snapshot().unwrap();
}

#[test]
fn undo_never_follows_a_replacement_symbolic_branch_or_tag() {
    for name in ["refs/heads/topic", "refs/tags/topic"] {
        for late in [false, true] {
            let mut fx = Fixture::new();
            let old = fx.commit("a", "one", "First");
            let tip = fx.commit("a", "two", "Second");
            fx.git(&["update-ref", name, &old]);
            let repo = Repo::open(fx.path()).unwrap();
            let before = repo.snapshot().unwrap();
            fx.git(&["update-ref", name, &tip]);
            fx.git(&["branch", "also-changed"]);
            let after = repo.snapshot().unwrap();
            let entry = repo
                .record(
                    &Action::CreateBranch {
                        name: "also-changed".into(),
                        start: None,
                        switch: false,
                        publish: None,
                        fetch: None,
                        stash: false,
                    },
                    &before,
                    &after,
                    false,
                )
                .unwrap()
                .unwrap();
            let action = Action::Restore {
                id: entry.id,
                after: false,
            };
            repo.plan(&action).unwrap();
            if !late {
                fx.git(&["symbolic-ref", name, "refs/heads/main"]);
                assert!(repo.plan(&action).is_err());
            }
            let result = repo.perform_with(
                &action,
                &mut |event| {
                    if late
                        && matches!(event,oxbow_core::ActionEvent::Command{display} if display.contains("update-ref"))
                    {
                        fx.git(&["symbolic-ref", name, "refs/heads/main"]);
                    }
                },
                &Default::default(),
            );
            assert!(result.is_err());
            assert_eq!(fx.git(&["symbolic-ref", name]), "refs/heads/main");
            for branch in ["main", "also-changed", "HEAD"] {
                assert_eq!(fx.git(&["rev-parse", branch]), tip);
            }
            assert_eq!(fx.git(&["show", ":a"]), "two");
            assert_eq!(read(&fx, "a").unwrap(), "two");
        }
    }
}
