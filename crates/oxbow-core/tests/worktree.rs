mod support;

use oxbow_core::{Action, FileStatus, LineKind, Repo, Side, console};
use support::Fixture;

fn lines(n: usize, changed: &[usize]) -> String {
    (1..=n)
        .map(|i| {
            if changed.contains(&i) {
                format!("line {i} changed\n")
            } else {
                format!("line {i}\n")
            }
        })
        .collect()
}

#[test]
fn working_tree_groups_staged_unstaged_and_untracked() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", &lines(5, &[]), "Root");
    fx.commit("b.txt", "b\n", "Second");
    fx.write("a.txt", &lines(5, &[2]));
    fx.git(&["add", "a.txt"]);
    fx.write("a.txt", &lines(5, &[2, 4]));
    fx.write("b.txt", "b\nmore\n");
    fx.write("new dir/notes.md", "one\ntwo\n");

    let tree = Repo::open(fx.path()).unwrap().working_tree().unwrap();
    let staged: Vec<_> = tree
        .staged
        .iter()
        .map(|f| (f.path.as_str(), f.additions, f.deletions))
        .collect();
    assert_eq!(staged, [("a.txt", 1, 1)]);
    let unstaged: Vec<_> = tree
        .unstaged
        .iter()
        .map(|f| (f.path.as_str(), f.status, f.additions))
        .collect();
    assert_eq!(
        unstaged,
        [
            ("a.txt", FileStatus::Modified, 1),
            ("b.txt", FileStatus::Modified, 1),
            ("new dir/notes.md", FileStatus::Untracked, 2)
        ]
    );
    assert_eq!(tree.file_count(), 3);
}

#[test]
fn history_status_preserves_the_index_when_refreshing_file_stats() {
    let mut fx = Fixture::new();
    for path in ["clean.txt", "conflict.txt", "rename.txt", "staged.txt", "unstaged.txt"] {
        fx.write(path, path);
    }
    fx.git(&["add", "-A"]);
    fx.git(&["commit", "-qm", "Start"]);
    fx.git(&["checkout", "-qb", "side"]);
    fx.commit("conflict.txt", "side\n", "Side");
    fx.git(&["checkout", "main"]);
    fx.commit("conflict.txt", "main\n", "Main");
    let merge = std::process::Command::new("git")
        .args(["merge", "side"])
        .current_dir(fx.path())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .output()
        .unwrap();
    assert!(!merge.status.success());
    fx.git(&["mv", "rename.txt", "renamed.txt"]);
    fx.write("staged.txt", "staged\n");
    fx.git(&["add", "staged.txt"]);
    fx.write("unstaged.txt", "unstaged\n");
    fx.write("untracked.txt", "untracked\n");
    let repo = Repo::open(fx.path()).unwrap();
    console::scope(Some(repo.workdir()), console::EntryKind::Read, "Plan Unstage", || {
        repo.plan(&Action::Unstage {
            paths: vec!["staged.txt".into()],
        })
    })
    .unwrap();
    let entries = console::entries(Some(repo.workdir()));
    assert!(
        entries
            .last()
            .unwrap()
            .commands
            .iter()
            .any(|c| c.display.contains("status --porcelain"))
    );
    let active = repo.working_files().unwrap();
    assert_eq!(
        active
            .staged
            .iter()
            .map(|file| (file.path.as_str(), file.status))
            .collect::<Vec<_>>(),
        [
            ("renamed.txt", FileStatus::Renamed),
            ("staged.txt", FileStatus::Modified)
        ]
    );
    assert_eq!(active.conflicted[0].path, "conflict.txt");
    assert!(active.unstaged.iter().any(|file| file.status == FileStatus::Untracked));
    assert!(active.unstaged.iter().any(|file| file.path == "unstaged.txt"));

    std::fs::File::open(fx.path().join("clean.txt"))
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000))
        .unwrap();
    let index = fx.path().join(".git/index");
    let before = std::fs::read(&index).unwrap();
    let history = repo.history(&oxbow_core::HistoryOptions::default()).unwrap();
    assert_eq!(
        serde_json::to_value(history.changes.unwrap()).unwrap(),
        serde_json::to_value(active).unwrap()
    );
    assert!(std::fs::read(&index).unwrap() == before, "History rewrote the index");
    repo.working_files().unwrap();
    assert!(
        std::fs::read(&index).unwrap() != before,
        "Git did not refresh the stat cache"
    );
}

#[test]
fn hunks_can_be_staged_unstaged_and_discarded_one_by_one() {
    let mut fx = Fixture::new();
    let path = "[a].txt";
    fx.write("a.txt", &lines(30, &[]));
    fx.commit(path, &lines(30, &[]), "Root");
    fx.write("a.txt", &lines(30, &[3, 25]));
    fx.write(path, &lines(30, &[3, 25]));
    let repo = Repo::open(fx.path()).unwrap();

    let diff = repo.working_diff(path, Side::Unstaged, false).unwrap();
    assert_eq!(diff.hunks.len(), 2);
    // The front end sends back the header it was given.
    let header = |h: &oxbow_core::Hunk| h.header.clone();
    let second = header(&diff.hunks[1]);

    // Stage only the second change.
    repo.perform(&Action::StageHunk {
        path: path.into(),
        header: second.clone(),
        check: diff.hunks[1].check.clone(),
        lines: None,
    })
    .unwrap();
    let staged = repo.working_diff(path, Side::Staged, false).unwrap();
    assert_eq!(staged.hunks.len(), 1);
    assert!(
        staged.hunks[0]
            .lines
            .iter()
            .any(|l| l.kind == LineKind::Added && l.text == "line 25 changed")
    );
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), path);
    let unstaged = repo.working_diff(path, Side::Unstaged, false).unwrap();
    assert_eq!(unstaged.hunks.len(), 1);

    // Discard the first change from the working copy.
    let first = header(&unstaged.hunks[0]);
    repo.perform(&Action::DiscardHunk {
        path: path.into(),
        header: first,
        check: unstaged.hunks[0].check.clone(),
        lines: None,
    })
    .unwrap();
    assert_eq!(std::fs::read_to_string(fx.path().join(path)).unwrap(), lines(30, &[25]));

    // A stale header is refused instead of patching the wrong place.
    let err = repo
        .perform(&Action::UnstageHunk {
            path: path.into(),
            header: "@@ -1,2 +1,2 @@".into(),
            check: String::new(),
            lines: None,
        })
        .unwrap_err();
    assert!(err.to_string().contains("changed since"), "{err}");

    // Unstage it again: the working copy keeps the change.
    let staged = repo.working_diff(path, Side::Staged, false).unwrap();
    repo.perform(&Action::UnstageHunk {
        path: path.into(),
        header: header(&staged.hunks[0]),
        check: staged.hunks[0].check.clone(),
        lines: None,
    })
    .unwrap();
    let tree = repo.working_tree().unwrap();
    assert!(tree.staged.is_empty());
    assert_eq!(tree.unstaged.len(), 2);
    assert_eq!(
        std::fs::read_to_string(fx.path().join("a.txt")).unwrap(),
        lines(30, &[3, 25])
    );
}

#[test]
fn files_are_staged_discarded_and_committed() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    fx.write("a.txt", "a\nb\n");
    fx.write("junk.log", "x\n");
    fx.write("new.txt", "new\n");
    let repo = Repo::open(fx.path()).unwrap();

    let plan = repo
        .plan(&Action::Discard {
            paths: vec!["a.txt".into(), "junk.log".into()],
        })
        .unwrap();
    let shown: Vec<_> = plan.commands.iter().map(|c| c.display()).collect();
    assert_eq!(shown, ["git restore --worktree -- a.txt", "git clean -f -- junk.log"]);
    repo.perform(&Action::Discard {
        paths: vec!["a.txt".into(), "junk.log".into()],
    })
    .unwrap();
    assert!(!fx.path().join("junk.log").exists());
    assert_eq!(std::fs::read_to_string(fx.path().join("a.txt")).unwrap(), "a\n");

    repo.perform(&Action::Stage {
        paths: vec!["new.txt".into()],
    })
    .unwrap();
    let commit = Action::Commit {
        message: "Add new.txt\n\nWith a body.".into(),
        amend: false,
        empty: false,
        no_verify: false,
        secret_approval: None,
        skip_checks: false,
        sign_off: false,
        changelist: None,
    };
    assert_eq!(
        repo.plan(&commit).unwrap().commands[0].display(),
        "git -c user.useConfigOnly=true commit -m 'Add new.txt' -m 'With a body.'"
    );
    repo.perform(&commit).unwrap();
    assert!(repo.working_tree().unwrap().is_empty());
    assert_eq!(
        fx.git(&["log", "-1", "--format=%B"]).trim_end(),
        "Add new.txt\n\nWith a body."
    );

    // Unstage works before the first commit too.
    let mut empty = Fixture::new();
    empty.write("x.txt", "x\n");
    empty.git(&["add", "x.txt"]);
    let repo = Repo::open(empty.path()).unwrap();
    assert_eq!(repo.working_tree().unwrap().staged[0].additions, 1);
    repo.perform(&Action::Unstage {
        paths: vec!["x.txt".into()],
    })
    .unwrap();
    let tree = repo.working_tree().unwrap();
    assert!(tree.staged.is_empty());
    assert_eq!(tree.unstaged[0].status, FileStatus::Untracked);
}

#[test]
fn a_file_name_with_pattern_characters_means_just_that_file() {
    let mut fx = Fixture::new();
    fx.commit("a*.txt", "star\n", "Root");
    fx.commit("another.txt", "other\n", "Second");
    fx.write("a*.txt", "star changed\n");
    fx.write("another.txt", "other changed\n");
    let repo = Repo::open(fx.path()).unwrap();

    let only = vec!["a*.txt".to_owned()];
    let stage = Action::Stage { paths: only.clone() };
    let command = repo.plan(&stage).unwrap().commands.remove(0);
    if let Some(input) = &command.input {
        assert_eq!(input.as_str(), ":(literal)a*.txt\0");
        assert_eq!(command.display(), "git add --pathspec-from-file=- --pathspec-file-nul");
    } else {
        assert_eq!(command.display(), "git add -- ':(literal)a*.txt'");
    }
    repo.perform(&stage).unwrap();
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "a*.txt");
    repo.perform(&Action::Unstage { paths: only.clone() }).unwrap();
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "");

    repo.perform(&Action::Discard { paths: only }).unwrap();
    assert_eq!(std::fs::read_to_string(fx.path().join("a*.txt")).unwrap(), "star\n");
    assert_eq!(
        std::fs::read_to_string(fx.path().join("another.txt")).unwrap(),
        "other changed\n"
    );
}

#[test]
fn staged_rename_reports_line_endings_from_head_and_index() {
    use oxbow_core::commit::LineEnding::Crlf;
    use std::sync::atomic::AtomicBool;

    let mut fx = Fixture::new();
    fx.commit("before.txt", "first\r\nsecond\r\n", "Root");
    fx.git(&["mv", "before.txt", "after.txt"]);
    fx.write("after.txt", "first\nsecond\n");

    let repo = Repo::open(fx.path()).unwrap();
    let tree = repo.working_files().unwrap();
    let single = repo.working_diff("after.txt", Side::Staged, false).unwrap();
    let all = repo
        .working_diff_page(
            &tree,
            &["after.txt".into()],
            Side::Staged,
            false,
            0,
            usize::MAX,
            &AtomicBool::new(false),
        )
        .unwrap();
    for diff in [&single, &all.diffs[0]] {
        assert_eq!(diff.file.status, FileStatus::Renamed);
        assert_eq!(diff.file.old_path.as_deref(), Some("before.txt"));
        assert_eq!(diff.line_endings, Some([Some(Crlf), Some(Crlf)]));
    }
}

#[test]
fn unstage_modified_file_skips_full_worktree_status() {
    for paths in [vec!["a.txt"], vec!["a.txt", "dir/[b] file"]] {
        let mut fx = Fixture::new();
        fx.write("a.txt", "base\n");
        fx.write("dir/[b] file", "base\n");
        fx.commit("dir/b file", "base\n", "Root");
        for name in ["a.txt", "dir/[b] file", "dir/b file"] {
            fx.write(name, "staged\n");
        }
        fx.git(&["add", "-A"]);
        fx.write("a.txt", "working\n");
        let before = fx.git(&["write-tree"]);
        let repo = Repo::open(fx.path()).unwrap();
        let action = Action::Unstage {
            paths: paths.iter().map(|p| p.to_string()).collect(),
        };
        let mut expected = vec!["restore".to_owned(), "--staged".into(), "--".into()];
        expected.push("a.txt".into());
        if paths.len() > 1 {
            expected.push(":(literal)dir/[b] file".into());
        }
        console::scope(Some(repo.workdir()), console::EntryKind::Action, "Unstage", || {
            assert_eq!(repo.plan(&action)?.commands[0].args, expected);
            repo.perform(&action)
        })
        .unwrap();
        let entries = console::entries(Some(repo.workdir()));
        let commands: Vec<_> = entries
            .last()
            .unwrap()
            .commands
            .iter()
            .map(|c| c.display.as_str())
            .collect();
        assert!(commands.iter().any(|c| c.contains("restore --staged")), "{commands:?}");
        assert!(
            !commands.iter().any(|c| c.contains("status --porcelain")),
            "{commands:?}"
        );
        assert_eq!(fx.git(&["show", ":a.txt"]), "base");
        assert_eq!(
            fx.git(&["show", ":dir/[b] file"]),
            if paths.len() == 1 { "staged" } else { "base" }
        );
        assert_eq!(fx.git(&["show", ":dir/b file"]), "staged");
        assert_eq!(std::fs::read_to_string(fx.path().join("a.txt")).unwrap(), "working\n");
        let reopened = Repo::open(fx.path()).unwrap();
        reopened
            .perform(&Action::Restore {
                id: reopened.operation_log().unwrap()[0].id.clone(),
                after: false,
            })
            .unwrap();
        assert_eq!(fx.git(&["write-tree"]), before);
        assert_eq!(std::fs::read_to_string(fx.path().join("a.txt")).unwrap(), "working\n");
    }
}

#[test]
fn unstage_checks_status_for_non_ascii_and_file_type_changes() {
    let mut fx = Fixture::new();
    fx.write("текст", "original\n");
    fx.commit("regular", "original\n", "Start");
    fx.write("текст", "changed\n");
    fx.git(&["add", "текст"]);
    // Set just the index mode, even on machines that cannot create a symlink.
    let blob = fx.git(&["rev-parse", ":regular"]);
    fx.git(&["update-index", "--cacheinfo", &format!("120000,{blob},regular")]);
    let repo = Repo::open(fx.path()).unwrap();
    for path in ["текст", "regular"] {
        let action = Action::Unstage {
            paths: vec![path.into()],
        };
        console::scope(Some(repo.workdir()), console::EntryKind::Action, "Unstage", || {
            repo.perform(&action)
        })
        .unwrap();
        let log = console::entries(Some(repo.workdir()));
        assert!(
            log.last()
                .unwrap()
                .commands
                .iter()
                .any(|cmd| cmd.display.contains("status --porcelain"))
        );
    }
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "");
    assert_eq!(std::fs::read_to_string(fx.path().join("текст")).unwrap(), "changed\n");
}

#[test]
fn unstaging_a_large_flat_directory_lists_status_once() {
    let mut fx = Fixture::new();
    let paths: Vec<_> = (0..2000).map(|i| format!("f{i:04}")).collect();
    for path in &paths {
        fx.write(path, "base\n");
    }
    fx.commit("other", "base\n", "Root");
    for path in &paths {
        fx.write(path, "edited\n");
    }
    fx.write("other", "keep staged\n");
    fx.git(&["add", "-A"]);
    let repo = Repo::open(fx.path()).unwrap();
    console::scope(Some(repo.workdir()), console::EntryKind::Action, "Unstage", || {
        repo.perform(&Action::Unstage { paths })
    })
    .unwrap();
    let entries = console::entries(Some(repo.workdir()));
    let commands = &entries.last().unwrap().commands;
    assert_eq!(
        commands
            .iter()
            .filter(|c| c.display.contains("status --porcelain"))
            .count(),
        1
    );
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "other");
    assert_eq!(fx.git(&["diff", "--name-only"]).lines().count(), 2000);
    assert_eq!(std::fs::read_to_string(fx.path().join("f1999")).unwrap(), "edited\n");
}

#[test]
fn unstaging_a_rename_unstages_both_paths() {
    let mut fx = Fixture::new();
    fx.commit("src/old.txt", "keep me\n", "Root");
    fx.write("dst/new.txt", "first version\n");
    fx.git(&["add", "dst/new.txt"]);
    let repo = Repo::open(fx.path()).unwrap();
    let action = Action::Unstage {
        paths: vec!["dst/new.txt".into()],
    };
    assert_eq!(
        repo.plan(&action).unwrap().commands[0].args,
        ["restore", "--staged", "--", "dst/new.txt"]
    );
    // The index changed outside Oxbow after confirmation. The same destination
    // is now a rename. Performing the action must discover its other half.
    fx.git(&["mv", "-f", "src/old.txt", "dst/new.txt"]);
    let renamed = &repo.working_tree().unwrap().staged[0];
    assert_eq!(
        (renamed.path.as_str(), renamed.old_path.as_deref()),
        ("dst/new.txt", Some("src/old.txt"))
    );
    let before = fx.git(&["write-tree"]);
    repo.perform(&action).unwrap();
    assert_eq!(fx.git(&["diff", "--cached", "--name-status"]), "");
    assert_eq!(
        std::fs::read_to_string(fx.path().join("dst/new.txt")).unwrap(),
        "keep me\n"
    );
    repo.perform(&Action::Restore {
        id: repo.operation_log().unwrap()[0].id.clone(),
        after: false,
    })
    .unwrap();
    assert_eq!(fx.git(&["write-tree"]), before);
}

#[test]
fn unstage_keeps_unborn_case_copy_and_directory_replacement_semantics() {
    let mut fx = Fixture::new();
    fx.write("a.txt", "base\n");
    fx.git(&["add", "a.txt"]);
    let repo = Repo::open(fx.path()).unwrap();
    let unstage = |path: &str| Action::Unstage {
        paths: vec![path.to_owned()],
    };
    let args = |path: &str| repo.plan(&unstage(path)).unwrap().commands.remove(0).args;
    assert_eq!(args("a.txt"), ["rm", "--cached", "-r", "--quiet", "--", "a.txt"]);
    repo.perform(&unstage("a.txt")).unwrap();
    assert_eq!(fx.git(&["ls-files"]), "");
    fx.commit("a.txt", "base\n", "Root");
    fx.git(&["mv", "a.txt", "temp"]);
    fx.git(&["mv", "temp", "A.txt"]);
    assert_eq!(args("A.txt"), ["restore", "--staged", "--", "A.txt", "a.txt"]);
    fx.git(&["mv", "A.txt", "temp"]);
    fx.git(&["mv", "temp", "a.txt"]);
    fx.git(&["config", "status.renames", "copies"]);
    fx.write("a.txt", "other\n");
    fx.write("copy.txt", "base\n");
    fx.git(&["add", "-A"]);
    assert_eq!(
        repo.working_files()
            .unwrap()
            .staged
            .iter()
            .find(|f| f.path == "copy.txt")
            .unwrap()
            .status,
        FileStatus::Copied
    );
    assert_eq!(args("copy.txt"), ["restore", "--staged", "--", "copy.txt", "a.txt"]);
    fx.git(&["rm", "-f", "copy.txt", "a.txt"]);
    fx.write("a.txt/nested", "base\n");
    fx.git(&["add", "-A"]);
    assert_eq!(
        args("a.txt/nested"),
        ["restore", "--staged", "--", "a.txt/nested", "a.txt"]
    );
}

#[test]
fn a_hunk_edited_after_it_was_shown_is_refused() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "one\ntwo\nthree\n", "Root");
    fx.write("a.txt", "one\nfirst edit\nthree\n");
    let repo = Repo::open(fx.path()).unwrap();
    let seen = repo.working_diff("a.txt", Side::Unstaged, false).unwrap().hunks[0].clone();

    // Another editor saves a new line in the same place: same `@@` header, other text.
    fx.write("a.txt", "one\nnew important edit\nthree\n");
    let fresh = repo.working_diff("a.txt", Side::Unstaged, false).unwrap().hunks[0].clone();
    assert_eq!(fresh.header, seen.header);

    let err = repo
        .perform(&Action::DiscardHunk {
            path: "a.txt".into(),
            header: seen.header.clone(),
            check: seen.check.clone(),
            lines: None,
        })
        .unwrap_err();
    assert!(err.to_string().contains("changed since"), "{err}");
    assert_eq!(
        std::fs::read_to_string(fx.path().join("a.txt")).unwrap(),
        "one\nnew important edit\nthree\n"
    );
}

#[test]
fn a_hunk_whose_line_endings_changed_after_it_was_shown_is_refused() {
    // The text on screen stays the same; only the bytes git would apply differ.
    for (shown, saved) in [("new\n", "new"), ("new\n", "new\r\n")] {
        let mut fx = Fixture::new();
        fx.commit("a.txt", "old\n", "Root");
        fx.write("a.txt", shown);
        let repo = Repo::open(fx.path()).unwrap();
        let seen = repo.working_diff("a.txt", Side::Unstaged, false).unwrap().hunks[0].clone();
        fx.write("a.txt", saved);
        let fresh = repo.working_diff("a.txt", Side::Unstaged, false).unwrap().hunks[0].clone();
        assert_eq!(
            (fresh.header.as_str(), fresh.lines.len()),
            (seen.header.as_str(), seen.lines.len())
        );

        for action in [
            Action::DiscardHunk {
                path: "a.txt".into(),
                header: seen.header.clone(),
                check: seen.check.clone(),
                lines: None,
            },
            Action::StageHunk {
                path: "a.txt".into(),
                header: seen.header.clone(),
                check: seen.check.clone(),
                lines: None,
            },
        ] {
            let err = repo.perform(&action).unwrap_err();
            assert!(err.to_string().contains("changed since"), "{saved:?}: {err}");
        }
        assert_eq!(std::fs::read(fx.path().join("a.txt")).unwrap(), saved.as_bytes());
        assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "");
    }
}

#[test]
fn new_files_are_counted_once_until_they_change() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    fx.write("new.txt", "a\nb\nc\n");
    let old = |fx: &mut Fixture, when: &str| {
        let status = std::process::Command::new("touch")
            .args(["-d", when, "new.txt"])
            .current_dir(fx.path())
            .status()
            .unwrap();
        assert!(status.success());
    };
    old(&mut fx, "2020-01-01 00:00:00");
    let repo = Repo::open(fx.path()).unwrap();
    let count = |repo: &Repo| {
        let tree = repo.working_tree().unwrap();
        let file = tree.unstaged.iter().find(|f| f.path == "new.txt").unwrap().clone();
        (file.additions, file.uncounted)
    };
    assert_eq!(count(&repo), (3, false));
    // Same size and time of change: the count is not read again.
    fx.write("new.txt", "abcde\n");
    old(&mut fx, "2020-01-01 00:00:00");
    assert_eq!(count(&repo), (3, false));
    old(&mut fx, "2021-01-01 00:00:00");
    assert_eq!(count(&repo), (1, false));

    // Past the bytes one reading counts, the rest wait for the next ones.
    let big = "x\n".repeat(4 * 1024 * 1024);
    for i in 0..5 {
        fx.write(&format!("big{i}.txt"), &big);
    }
    let tree = repo.working_tree().unwrap();
    let waiting = tree.unstaged.iter().filter(|f| f.uncounted).count();
    assert!(waiting >= 1);
    assert!(
        tree.unstaged
            .iter()
            .filter(|f| f.path.starts_with("big"))
            .all(|f| f.uncounted || f.additions == 4 * 1024 * 1024)
    );

    // Each refresh of the app opens the repository afresh: the counts stay, so the files left
    // waiting get theirs in the next readings instead of the first ones being read again.
    for i in 0..5 {
        let status = std::process::Command::new("touch")
            .args(["-d", "2020-01-01 00:00:00", &format!("big{i}.txt")])
            .current_dir(fx.path())
            .status()
            .unwrap();
        assert!(status.success());
    }
    let mut repo = repo;
    let mut waiting = usize::MAX;
    for _ in 0..4 {
        repo = repo.reopen().unwrap();
        let now = repo
            .working_tree()
            .unwrap()
            .unstaged
            .iter()
            .filter(|f| f.uncounted)
            .count();
        assert!(now < waiting || now == 0, "{now} still waiting after {waiting}");
        waiting = now;
    }
    assert_eq!(waiting, 0);
    // A count kept from before the reopen: same size and time of change.
    fx.write("new.txt", "a\nb\nc\n");
    old(&mut fx, "2021-01-01 00:00:00");
    assert_eq!(count(&repo.reopen().unwrap()), (1, false));
}

#[test]
fn a_commit_with_sign_off_ends_with_the_committers_line() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    fx.write("a.txt", "a changed\n");
    fx.git(&["add", "a.txt"]);
    let repo = Repo::open(fx.path()).unwrap();
    let action = Action::Commit {
        message: "Change a".into(),
        amend: false,
        empty: false,
        no_verify: false,
        secret_approval: None,
        skip_checks: false,
        sign_off: true,
        changelist: None,
    };
    let shown = repo.plan(&action).unwrap().commands[0].display();
    assert!(
        shown.starts_with("git -c user.useConfigOnly=true commit") && shown.contains(" --signoff -m 'Change a'"),
        "{shown}"
    );
    repo.perform(&action).unwrap();
    assert_eq!(
        fx.git(&["log", "-1", "--format=%B"]),
        "Change a\n\nSigned-off-by: Alexander <alexander@example.com>"
    );
}

#[test]
fn recent_messages_are_yours_newest_first_and_each_once() {
    let mut fx = Fixture::new();
    assert!(Repo::open(fx.path()).unwrap().recent_messages(10).unwrap().is_empty());
    fx.commit("a.txt", "1\n", "Fix the build");
    fx.write("b.txt", "b\n");
    fx.git(&["add", "b.txt"]);
    fx.git(&[
        "commit",
        "-q",
        "-m",
        "Someone else's",
        "--author=Other <other@example.com>",
    ]);
    fx.commit("a.txt", "2\n", "Add a test\n\nWith a body.");
    fx.commit("a.txt", "3\n", "Fix the build");
    fx.git(&["switch", "-q", "-c", "side", "HEAD~1"]);
    fx.commit("c.txt", "c\n", "On the side");
    fx.git(&["switch", "-q", "main"]);
    fx.git(&["merge", "-q", "--no-ff", "-m", "Merge side", "side"]);
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(
        repo.recent_messages(10).unwrap(),
        ["On the side", "Fix the build", "Add a test\n\nWith a body."]
    );
    assert_eq!(repo.recent_messages(1).unwrap(), ["On the side"]);
}

#[test]
fn files_listed_before_their_lines_are_counted_show_the_same_diffs() {
    use std::sync::atomic::AtomicBool;
    let mut fx = Fixture::new();
    fx.commit("a.txt", &lines(5, &[]), "Root");
    fx.commit("long.txt", &lines(60, &[]), "Long");
    fx.commit("blob.bin", "\0old", "Binary");
    fx.write("a.txt", &lines(5, &[2]));
    fx.git(&["add", "a.txt"]);
    fx.write("a.txt", &lines(5, &[2, 4]));
    // Past the limit of 10 changed lines: its patch is never read, counted or not.
    fx.write("long.txt", &lines(60, &(1..=30).collect::<Vec<_>>()));
    std::fs::write(fx.path().join("blob.bin"), b"\0new").unwrap();
    fx.write("new.md", "one\ntwo\n");
    let mut repo = Repo::open(fx.path()).unwrap();
    repo.set_diff_options(oxbow_core::DiffOptions {
        max_lines: 10,
        ..Default::default()
    });

    let listed = repo.working_files().unwrap();
    assert!(!listed.counted);
    assert!(listed.unstaged.iter().all(|f| f.additions == 0 && !f.binary));
    let mut counted = listed.clone();
    repo.count_lines(&mut counted).unwrap();
    let whole = repo.working_tree().unwrap();
    assert!(counted.counted && whole.counted);
    assert_eq!(
        serde_json::to_value(&counted).unwrap(),
        serde_json::to_value(&whole).unwrap()
    );

    let never = AtomicBool::new(false);
    for side in [Side::Unstaged, Side::Staged] {
        let list = if side == Side::Staged {
            &whole.staged
        } else {
            &whole.unstaged
        };
        let paths: Vec<String> = list.iter().map(|f| f.path.clone()).collect();
        let page = |tree| {
            let page = repo
                .working_diff_page(tree, &paths, side, false, 0, usize::MAX, &never)
                .unwrap();
            serde_json::to_value(&page).unwrap()
        };
        assert_eq!(page(&listed), page(&whole), "{side:?}");
    }
    let long = repo.working_diff_page(
        &listed,
        &["long.txt".into()],
        Side::Unstaged,
        false,
        0,
        usize::MAX,
        &never,
    );
    assert!(long.unwrap().diffs[0].limited);
}

#[test]
fn picked_lines_preserve_exact_eof_bytes_in_both_directions() {
    // Exercise unchanged EOF context, an unpicked EOF replacement, and a picked EOF
    // replacement, including adding/removing the final newline and CRLF.
    for (base, edited, pick, staged) in [
        ("a\nb\nc", "A\nb\nc", "a", "A\nb\nc"),
        ("a\nb", "A\nB", "a", "A\nb"),
        ("a\nb", "A\nB", "b", "a\nB"),
        ("a\nb", "A\nB\n", "a", "A\nb"),
        ("a\nb\n", "A\nB", "a", "A\nb\n"),
        ("a\r\nb", "A\r\nB", "a", "A\r\nb"),
    ] {
        let mut fx = Fixture::new();
        fx.commit("eof.txt", base, "Root");
        fx.write("eof.txt", edited);
        let repo = Repo::open(fx.path()).unwrap();
        let hunk = repo
            .working_diff("eof.txt", Side::Unstaged, false)
            .unwrap()
            .hunks
            .remove(0);
        let selected = |hunk: &oxbow_core::Hunk| {
            hunk.lines
                .iter()
                .enumerate()
                .filter(|(_, line)| line.kind != LineKind::Context && line.text.eq_ignore_ascii_case(pick))
                .map(|(i, _)| i)
                .collect::<Vec<_>>()
        };
        let picked = selected(&hunk);
        assert_eq!(picked.len(), 2);
        repo.perform(&Action::StageHunk {
            path: "eof.txt".into(),
            header: hunk.header,
            check: hunk.check,
            lines: Some(picked),
        })
        .unwrap();
        let index = || {
            let output = std::process::Command::new("git")
                .args(["show", ":eof.txt"])
                .current_dir(fx.path())
                .output()
                .unwrap();
            assert!(output.status.success());
            output.stdout
        };
        assert_eq!(index(), staged.as_bytes(), "{base:?} -> {edited:?}, pick {pick}");
        assert_eq!(std::fs::read(fx.path().join("eof.txt")).unwrap(), edited.as_bytes());
        let hunk = repo
            .working_diff("eof.txt", Side::Staged, false)
            .unwrap()
            .hunks
            .remove(0);
        let picked = selected(&hunk);
        repo.perform(&Action::UnstageHunk {
            path: "eof.txt".into(),
            header: hunk.header,
            check: hunk.check,
            lines: Some(picked),
        })
        .unwrap();
        assert_eq!(index(), base.as_bytes());
        assert_eq!(std::fs::read(fx.path().join("eof.txt")).unwrap(), edited.as_bytes());
    }
}

#[test]
fn adding_selected_lines_after_an_unterminated_line_keeps_them_separate() {
    for (base, edited, side, kind, pick, expected) in [
        (
            "one\ntwo",
            "one\nTWO\nextra",
            Side::Unstaged,
            LineKind::Added,
            "TWO",
            "one\ntwo\nTWO",
        ),
        (
            "one\ntwo",
            "one\nTWO\nextra",
            Side::Unstaged,
            LineKind::Added,
            "extra",
            "one\ntwo\nextra",
        ),
        (
            "one\nTWO\nextra",
            "one\ntwo",
            Side::Staged,
            LineKind::Removed,
            "extra",
            "one\ntwo\nextra",
        ),
        (
            "one\ntwo",
            "one\nTWO\nextra\n",
            Side::Unstaged,
            LineKind::Added,
            "TWO",
            "one\ntwo\nTWO\n",
        ),
        (
            "one\nTWO\nextra\n",
            "one\ntwo",
            Side::Staged,
            LineKind::Removed,
            "extra",
            "one\ntwo\nextra\n",
        ),
        (
            "one\ntwo",
            "one\nTWO\nextra",
            Side::Staged,
            LineKind::Removed,
            "two",
            "one\ntwo\nTWO\nextra",
        ),
        (
            "one\ntwo",
            "one\nTWO\nextra\n",
            Side::Staged,
            LineKind::Removed,
            "two",
            "one\ntwo\nTWO\nextra\n",
        ),
    ] {
        let mut fx = Fixture::new();
        fx.commit("eof.txt", base, "Root");
        fx.write("eof.txt", edited);
        if side == Side::Staged {
            fx.git(&["add", "eof.txt"]);
        }
        let repo = Repo::open(fx.path()).unwrap();
        let hunk = repo.working_diff("eof.txt", side, false).unwrap().hunks.remove(0);
        let picked = hunk
            .lines
            .iter()
            .enumerate()
            .filter(|(_, line)| line.kind == kind && line.text == pick)
            .map(|(i, _)| i)
            .collect::<Vec<_>>();
        assert_eq!(picked.len(), 1);
        let action = if side == Side::Staged {
            Action::UnstageHunk {
                path: "eof.txt".into(),
                header: hunk.header,
                check: hunk.check,
                lines: Some(picked),
            }
        } else {
            Action::StageHunk {
                path: "eof.txt".into(),
                header: hunk.header,
                check: hunk.check,
                lines: Some(picked),
            }
        };
        repo.perform(&action).unwrap();
        let output = std::process::Command::new("git")
            .args(["show", ":eof.txt"])
            .current_dir(fx.path())
            .output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout, expected.as_bytes(), "{side:?}: {pick}");
        assert_eq!(std::fs::read(fx.path().join("eof.txt")).unwrap(), edited.as_bytes());
    }
}

#[test]
fn discarding_a_picked_removal_preserves_the_final_newline() {
    let mut fx = Fixture::new();
    fx.commit("eof.txt", "one\ntwo", "Root");
    fx.write("eof.txt", "one\nTWO\nextra\n");
    let repo = Repo::open(fx.path()).unwrap();
    let hunk = repo
        .working_diff("eof.txt", Side::Unstaged, false)
        .unwrap()
        .hunks
        .remove(0);
    let picked = hunk
        .lines
        .iter()
        .position(|line| line.kind == LineKind::Removed && line.text == "two")
        .unwrap();
    repo.perform(&Action::DiscardHunk {
        path: "eof.txt".into(),
        header: hunk.header,
        check: hunk.check,
        lines: Some(vec![picked]),
    })
    .unwrap();
    assert_eq!(
        std::fs::read(fx.path().join("eof.txt")).unwrap(),
        b"one\ntwo\nTWO\nextra\n"
    );
}

#[test]
fn a_staged_copy_reports_only_the_destination_line_endings() {
    use oxbow_core::commit::LineEnding::Crlf;

    let mut fx = Fixture::new();
    let content = "first\r\nsecond\r\n".repeat(20);
    fx.commit("source.txt", &content, "Root");
    fx.git(&["config", "status.renames", "copies"]);
    fx.write("copy.txt", &content);
    fx.write("source.txt", &format!("{content}updated\r\n"));
    fx.git(&["add", "source.txt", "copy.txt"]);

    let diff = Repo::open(fx.path())
        .unwrap()
        .working_diff("copy.txt", Side::Staged, false)
        .unwrap();
    assert_eq!(diff.file.status, FileStatus::Copied);
    assert_eq!(diff.line_endings, Some([None, Some(Crlf)]));
}

fn empty_commit_action() -> Action {
    serde_json::from_value(serde_json::json!({
        "kind": "commit",
        "message": "Run CI\n\nRe-run the checks.",
        "amend": false,
        "empty": true,
        "signOff": true,
    }))
    .unwrap()
}

#[test]
fn empty_commit_keeps_staged_and_unstaged_changes() {
    let mut fx = Fixture::new();
    let parent = fx.commit("file.txt", "Original\n", "Root");
    fx.write("file.txt", "Staged\n");
    fx.git(&["add", "file.txt"]);
    fx.write("file.txt", "Working copy\n");
    fx.write("untracked.txt", "Untracked\n");
    let before = fx.git(&["status", "--porcelain"]);
    let tree = fx.git(&["rev-parse", "HEAD^{tree}"]);

    Repo::open(fx.path()).unwrap().perform(&empty_commit_action()).unwrap();

    assert_eq!(fx.git(&["rev-parse", "HEAD^1"]), parent);
    assert_eq!(fx.git(&["rev-parse", "HEAD^{tree}"]), tree);
    assert_eq!(fx.git(&["status", "--porcelain"]), before);
    assert_eq!(
        fx.git(&["log", "-1", "--format=%B"]),
        "Run CI\n\nRe-run the checks.\n\nSigned-off-by: Alexander <alexander@example.com>"
    );
}

#[test]
fn empty_commit_can_start_a_repository_with_staged_files() {
    let mut fx = Fixture::new();
    fx.write("file.txt", "Staged\n");
    fx.git(&["add", "file.txt"]);
    let before = fx.git(&["status", "--porcelain"]);

    Repo::open(fx.path()).unwrap().perform(&empty_commit_action()).unwrap();

    assert_eq!(fx.git(&["branch", "--show-current"]), "main");
    assert!(fx.git(&["ls-tree", "-r", "HEAD"]).is_empty());
    assert_eq!(fx.git(&["status", "--porcelain"]), before);
}

#[test]
fn empty_commit_can_start_a_repository_without_an_index() {
    let mut fx = Fixture::new();
    assert!(!fx.path().join(".git/index").exists());
    Repo::open(fx.path()).unwrap().perform(&empty_commit_action()).unwrap();

    assert_eq!(fx.git(&["branch", "--show-current"]), "main");
    assert!(fx.git(&["ls-tree", "-r", "HEAD"]).is_empty());
}

#[test]
fn empty_commit_uses_the_identity_configured_for_the_current_branch() {
    let mut fx = Fixture::new();
    fx.commit("file.txt", "Original\n", "Root");
    fx.write(".git/main-identity", "[user]\n\temail = main@example.com\n");
    fx.git(&["config", "includeIf.onbranch:main.path", "main-identity"]);

    Repo::open(fx.path()).unwrap().perform(&empty_commit_action()).unwrap();

    assert_eq!(
        fx.git(&["log", "-1", "--format=%ae %ce"]),
        "main@example.com main@example.com"
    );
}

#[test]
fn empty_commit_advances_detached_head_in_a_linked_worktree() {
    let mut fx = Fixture::new();
    let parent = fx.commit("file.txt", "Original\n", "Root");
    let linked = fx.path().join("../linked");
    fx.git(&["worktree", "add", "--detach", linked.to_str().unwrap(), &parent]);
    let linked = Repo::open(&linked).unwrap();

    linked.perform(&empty_commit_action()).unwrap();

    assert_eq!(fx.git(&["rev-parse", "main"]), parent);
    let head = linked.head().unwrap();
    assert!(head.branch.is_none());
    let commit = linked.commit_detail(head.commit.as_deref().unwrap()).unwrap();
    assert_eq!(commit.parents, [parent]);
    assert!(commit.files.is_empty());
}

#[test]
fn empty_commit_refuses_to_finish_a_pending_merge() {
    let mut fx = Fixture::new();
    let parent = fx.commit("file.txt", "Original\n", "Root");
    fx.git(&["switch", "-c", "topic"]);
    fx.commit("topic.txt", "Topic\n", "Add topic");
    fx.git(&["switch", "main"]);
    fx.git(&["merge", "--no-commit", "--no-ff", "topic"]);

    let err = Repo::open(fx.path())
        .unwrap()
        .perform(&empty_commit_action())
        .unwrap_err();

    assert!(err.to_string().contains("finish the current Git operation"), "{err}");
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), parent);
    assert!(fx.path().join(".git/MERGE_HEAD").is_file());
}

#[cfg(any(unix, windows))]
#[test]
fn empty_commit_refuses_files_added_by_a_hook() {
    let mut fx = Fixture::new();
    let parent = fx.commit("file.txt", "Original\n", "Root");
    fx.write("file.txt", "Edited\n");
    let before = fx.git(&["status", "--porcelain"]);
    let hooks = ".git/owner's-{first,second}";
    fx.git(&["config", "core.hooksPath", hooks]);
    fx.write(&format!("{hooks}/pre-commit"), "#!/bin/sh\ngit add file.txt\n");
    // Git can cache the tree after pre-commit, before this hook resets the temporary index.
    fx.write(
        &format!("{hooks}/prepare-commit-msg"),
        "#!/bin/sh\ngit reset -q HEAD -- file.txt\n",
    );
    fx.write(
        &format!("{hooks}/post-commit"),
        "#!/bin/sh\ngit symbolic-ref --short HEAD > .git/post-ran\n",
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for hook in ["pre-commit", "prepare-commit-msg", "post-commit"] {
            std::fs::set_permissions(fx.path().join(hooks).join(hook), std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    let err = Repo::open(fx.path())
        .unwrap()
        .perform(&empty_commit_action())
        .unwrap_err();

    assert!(err.to_string().contains("changed the files"), "{err}");
    assert!(!fx.path().join(".git/post-ran").exists());
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), parent);
    assert_eq!(fx.git(&["status", "--porcelain"]), before);

    fx.write(&format!("{hooks}/pre-commit"), "#!/bin/sh\nexit 0\n");
    Repo::open(fx.path()).unwrap().perform(&empty_commit_action()).unwrap();

    assert_eq!(fx.git(&["rev-parse", "HEAD^1"]), parent);
    assert_eq!(
        std::fs::read_to_string(fx.path().join(".git/post-ran")).unwrap().trim(),
        "main"
    );
    assert_eq!(fx.git(&["status", "--porcelain"]), before);
}

#[test]
fn empty_commit_refuses_disabled_tree_checks() {
    let mut fx = Fixture::new();
    let parent = fx.commit("file.txt", "Original\n", "Root");
    fx.git(&["config", "hook.prepare-commit-msg.enabled", "false"]);
    fx.git(&["config", "oxbow.check", "exit 1"]);
    let repo = Repo::open(fx.path()).unwrap();
    let mut skipped = empty_commit_action();
    let Action::Commit { no_verify, .. } = &mut skipped else {
        unreachable!()
    };
    *no_verify = true;

    for (action, disabled_msg_hook) in [(skipped, false), (empty_commit_action(), true)] {
        fx.git(&[
            "config",
            "hook.commit-msg.enabled",
            if disabled_msg_hook { "false" } else { "true" },
        ]);
        let err = repo.perform(&action).unwrap_err();
        assert!(err.to_string().contains("disable the file check"), "{err}");
    }
    assert!(repo.operation_log().unwrap().is_empty());
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), parent);
}

#[test]
fn empty_commit_refuses_amend_and_changelist() {
    let mut fx = Fixture::new();
    let parent = fx.commit("file.txt", "Original\n", "Root");
    let repo = Repo::open(fx.path()).unwrap();
    for (amend, changelist) in [(true, None), (false, Some("a list"))] {
        let action: Action = serde_json::from_value(serde_json::json!({
            "kind": "commit",
            "message": "Run CI",
            "empty": true,
            "amend": amend,
            "changelist": changelist,
        }))
        .unwrap();
        let err = repo.perform(&action).unwrap_err();
        assert!(err.to_string().contains("can't amend or take a changelist"), "{err}");
        assert!(repo.operation_log().unwrap().is_empty());
    }
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), parent);
}

#[cfg(any(unix, windows))]
#[test]
fn empty_commit_does_not_run_repository_hooks_when_restricted() {
    use oxbow_core::trust;

    let mut fx = Fixture::new();
    let parent = fx.commit("file.txt", "Original\n", "Root");
    fx.write(".git/hooks/post-commit", "#!/bin/sh\ntouch .git/post-ran\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(
            fx.path().join(".git/hooks/post-commit"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
    }
    let found = trust::scan(fx.path()).unwrap();
    assert!(found.iter().any(|entry| entry.kind == oxbow_core::TrustKind::Hook));
    trust::restrict(fx.path(), &found).unwrap();
    let result = Repo::open(fx.path()).unwrap().perform(&empty_commit_action());
    trust::lift(fx.path());

    result.unwrap();
    assert_eq!(fx.git(&["rev-parse", "HEAD^1"]), parent);
    assert!(!fx.path().join(".git/post-ran").exists());
}
