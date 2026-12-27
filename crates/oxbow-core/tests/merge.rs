mod support;

use oxbow_core::{
    Action, Chunk, ConflictSide, FailureKind, MergeMethod, OperationKind, Pick, Renamed, Repo, Resolution,
};
use support::Fixture;

/// `main` and `feature` both change the second line of `a.txt`; `feature` also adds `b.txt`.
fn diverged() -> Fixture {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "one\ntwo\nthree\n", "Root");
    fx.git(&["switch", "-q", "-c", "feature"]);
    fx.commit("a.txt", "one\nTWO on feature\nthree\n", "Shout two");
    fx.commit("b.txt", "new\n", "Add b");
    fx.git(&["switch", "-q", "main"]);
    fx.commit("a.txt", "one\n2 on main\nthree\n", "Number two");
    fx
}

fn merge(branch: &str, method: MergeMethod, message: Option<&str>) -> Action {
    Action::Merge {
        branch: branch.into(),
        method,
        message: message.map(Into::into),
    }
}

fn stored_files(root: &std::path::Path) -> std::collections::BTreeMap<std::path::PathBuf, Vec<u8>> {
    fn collect(
        root: &std::path::Path,
        path: &std::path::Path,
        out: &mut std::collections::BTreeMap<std::path::PathBuf, Vec<u8>>,
    ) {
        if path.is_file() {
            out.insert(
                path.strip_prefix(root).unwrap().to_owned(),
                std::fs::read(path).unwrap(),
            );
        } else if path.is_dir() {
            for entry in std::fs::read_dir(path).unwrap() {
                collect(root, &entry.unwrap().path(), out);
            }
        }
    }
    let mut out = std::collections::BTreeMap::new();
    collect(root, root, &mut out);
    out
}

fn operation_files(fx: &Fixture) -> std::collections::BTreeMap<std::path::PathBuf, Vec<u8>> {
    let mut out = std::collections::BTreeMap::new();
    for name in [
        "MERGE_HEAD",
        "MERGE_MSG",
        "MERGE_MODE",
        "MERGE_RR",
        "ORIG_HEAD",
        "CHERRY_PICK_HEAD",
        "REBASE_HEAD",
        "REVERT_HEAD",
        "rebase-merge",
        "rebase-apply",
        "sequencer",
    ] {
        if matches!(name, "CHERRY_PICK_HEAD" | "REVERT_HEAD" | "REBASE_HEAD" | "ORIG_HEAD") {
            let check = std::process::Command::new("git")
                .current_dir(fx.path())
                .args(["rev-parse", "--verify", "--quiet", name])
                .output()
                .unwrap();
            match check.status.code() {
                Some(0) => {
                    out.insert(name.into(), check.stdout);
                }
                Some(1) => {}
                _ => panic!("cannot read {name}"),
            }
            continue;
        }
        let path = fx.path().join(".git").join(name);
        if path.is_file() {
            out.insert(name.into(), std::fs::read(path).unwrap());
        } else {
            for (file, bytes) in stored_files(&path) {
                out.insert(std::path::Path::new(name).join(file), bytes);
            }
        }
    }
    out
}

fn read(fx: &Fixture, file: &str) -> String {
    std::fs::read_to_string(fx.path().join(file)).unwrap()
}

#[test]
fn the_preview_lists_both_sides_and_predicts_the_conflict() {
    let fx = diverged();
    let repo = Repo::open(fx.path()).unwrap();
    let preview = repo.merge_preview("feature").unwrap();
    assert_eq!(preview.incoming_count, 2);
    assert_eq!(preview.incoming[0].summary, "Add b");
    assert_eq!(preview.ours_count, 1);
    assert_eq!(preview.base.unwrap().summary, "Root");
    assert_eq!(preview.conflicts.unwrap(), ["a.txt"]);
    assert_eq!((preview.files, preview.touched_here), (2, 1));
}

#[test]
fn a_preview_whose_conflict_check_fails_says_so_rather_than_guessing() {
    let mut fx = diverged();
    // The commits and trees are there, but not the file both sides changed: only the
    // in-memory merge has to read it.
    let blob = fx.git(&["rev-parse", "feature:a.txt"]);
    std::fs::remove_file(fx.path().join(".git/objects").join(&blob[..2]).join(&blob[2..])).unwrap();
    let repo = Repo::open(fx.path()).unwrap();
    let err = repo.merge_preview("feature").unwrap_err();
    assert!(err.to_string().contains("merge-tree"), "{err}");
}

#[test]
fn a_merge_whose_incoming_commits_cant_be_counted_is_not_shown_as_bringing_none() {
    let fx = diverged();
    std::fs::write(fx.path().join(".git/MERGE_HEAD"), format!("{}\n", "1".repeat(40))).unwrap();
    let repo = Repo::open(fx.path()).unwrap();
    assert!(repo.operation().is_err());
}

#[test]
fn branches_with_nothing_in_common_are_previewed_without_a_base() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "one\n", "Root");
    fx.git(&["switch", "-q", "--orphan", "other"]);
    fx.commit("b.txt", "b\n", "Elsewhere");
    fx.git(&["switch", "-q", "main"]);
    let repo = Repo::open(fx.path()).unwrap();
    let preview = repo.merge_preview("other").unwrap();
    assert!(preview.base.is_none() && preview.conflicts.is_none());
    assert_eq!((preview.incoming_count, preview.files), (1, 0));
}

#[test]
fn a_clean_merge_makes_a_merge_commit() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "one\n", "Root");
    fx.git(&["switch", "-q", "-c", "feature"]);
    fx.commit("b.txt", "b\n", "Add b");
    fx.git(&["switch", "-q", "main"]);
    let repo = Repo::open(fx.path()).unwrap();

    let preview = repo.merge_preview("feature").unwrap();
    assert_eq!(preview.conflicts.unwrap().len(), 0);
    assert_eq!(preview.ours_count, 0);

    let action = merge(
        "refs/heads/feature",
        MergeMethod::Merge,
        Some("Merge branch 'feature' into main"),
    );
    assert_eq!(
        repo.plan(&action).unwrap().commands[0].display(),
        "git merge --no-ff -m 'Merge branch '\\''feature'\\'' into main' refs/heads/feature"
    );
    repo.perform(&action).unwrap();
    // A merge commit, even though a fast-forward was possible.
    assert_eq!(fx.git(&["log", "-1", "--format=%P"]).split(' ').count(), 2);
    assert_eq!(
        fx.git(&["log", "-1", "--format=%s"]),
        "Merge branch 'feature' into main"
    );
}

#[test]
fn previews_and_merge_methods_use_the_branch_when_a_tag_shares_its_name() {
    for method in [
        MergeMethod::Merge,
        MergeMethod::Squash,
        MergeMethod::Rebase,
        MergeMethod::FastForward,
    ] {
        let mut fx = Fixture::new();
        let root = fx.commit("a.txt", "one\n", "Root");
        fx.git(&["switch", "-q", "-c", "feature"]);
        let tip = fx.commit("b.txt", "b\n", "Add b");
        fx.git(&["switch", "-q", "main"]);
        fx.git(&["tag", "feature", &root]);
        if method == MergeMethod::Rebase {
            fx.commit("c.txt", "c\n", "Add c");
        }
        let repo = Repo::open(fx.path()).unwrap();
        assert_eq!(
            repo.merge_preview("feature")
                .unwrap()
                .incoming
                .first()
                .map(|c| c.id.as_str()),
            Some(tip.as_str())
        );
        repo.perform(&merge("feature", method, Some("Bring in feature")))
            .unwrap();
        assert_eq!(read(&fx, "b.txt"), "b\n");
        match method {
            MergeMethod::Merge => {
                assert_eq!(fx.git(&["rev-parse", "HEAD^2"]), tip);
                assert_eq!(fx.git(&["log", "-1", "--format=%B"]), "Bring in feature");
            }
            MergeMethod::Rebase => assert_eq!(fx.git(&["rev-parse", "HEAD^"]), tip),
            MergeMethod::FastForward => assert_eq!(fx.git(&["rev-parse", "HEAD"]), tip),
            MergeMethod::Squash => assert_eq!(fx.git(&["rev-parse", "HEAD^"]), root),
        }
    }
}

#[test]
fn fast_forward_moves_the_branch_without_a_commit() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "one\n", "Root");
    fx.git(&["switch", "-q", "-c", "feature"]);
    let tip = fx.commit("b.txt", "b\n", "Add b");
    fx.git(&["switch", "-q", "main"]);
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::FastForward, None)).unwrap();
    assert_eq!(fx.git(&["rev-parse", "main"]), tip);
}

#[test]
fn a_merge_that_conflicts_is_resolved_pick_by_pick_and_committed() {
    let mut fx = diverged();
    let repo = Repo::open(fx.path()).unwrap();
    assert!(repo.operation().unwrap().is_none());

    let err = repo
        .perform(&merge("feature", MergeMethod::Merge, Some("Bring in feature")))
        .unwrap_err();
    assert_eq!(
        repo.explain_failure(&merge("feature", MergeMethod::Merge, None), &err)
            .kind,
        FailureKind::Conflict
    );

    let op = repo.operation().unwrap().expect("a merge in progress");
    assert_eq!(op.kind, OperationKind::Merge);
    assert_eq!(op.branch.as_deref(), Some("main"));
    assert_eq!(op.incoming.as_deref(), Some("feature"));
    assert_eq!(op.incoming_count, 2);
    assert_eq!(op.conflicted, 1);
    assert_eq!((op.ours_label.as_str(), op.theirs_label.as_str()), ("main", "feature"));
    assert_eq!(op.yours, ConflictSide::Ours);
    assert_eq!(op.message.as_deref(), Some("Bring in feature"));

    let file = repo.conflict_file("a.txt").unwrap();
    assert!(file.base && file.ours && file.theirs && !file.binary);
    assert_eq!(
        file.chunks,
        [
            Chunk::Same {
                lines: vec!["one".into()]
            },
            Chunk::Conflict {
                ours: vec!["2 on main".into()],
                base: vec!["two".into()],
                theirs: vec!["TWO on feature".into()],
            },
            Chunk::Same {
                lines: vec!["three".into()]
            },
        ]
    );

    // A pick count that doesn't match the file is refused, and nothing is written.
    let wrong = Action::Resolve {
        path: "a.txt".into(),
        picks: vec![],
        text: None,
        stages: None,
    };
    assert!(repo.perform(&wrong).is_err());

    let resolve = Action::Resolve {
        path: "a.txt".into(),
        picks: vec![Pick::TheirsThenOurs.into()],
        text: None,
        stages: None,
    };
    assert_eq!(repo.plan(&resolve).unwrap().commands[0].display(), "git add -- a.txt");
    repo.perform(&resolve).unwrap();
    assert_eq!(read(&fx, "a.txt"), "one\nTWO on feature\n2 on main\nthree\n");
    assert_eq!(repo.operation().unwrap().unwrap().conflicted, 0);

    let finish = Action::Continue {
        secret_approval: None,
        message: None,
    };
    assert_eq!(
        repo.plan(&finish).unwrap().commands[0].display(),
        "git commit -m 'Bring in feature'"
    );
    repo.perform(&finish).unwrap();
    assert!(repo.operation().unwrap().is_none());
    // Without git's "# Conflicts:" comment lines.
    assert_eq!(fx.git(&["log", "-1", "--format=%B"]), "Bring in feature");
    assert_eq!(fx.git(&["log", "-1", "--format=%P"]).split(' ').count(), 2);
}

#[test]
fn resolving_keeps_bytes_that_are_not_utf8() {
    // `café` in Latin-1 on a line both sides keep; the next line conflicts.
    let mut fx = Fixture::new();
    let write = |fx: &Fixture, bytes: &[u8]| std::fs::write(fx.path().join("a.txt"), bytes).unwrap();
    write(&fx, b"caf\xe9\nbase\n");
    fx.git(&["add", "a.txt"]);
    fx.git(&["commit", "-q", "-m", "Root"]);
    fx.git(&["switch", "-q", "-c", "feature"]);
    write(&fx, b"caf\xe9\ntheirs \xe9\n");
    fx.git(&["commit", "-q", "-am", "Theirs"]);
    fx.git(&["switch", "-q", "main"]);
    write(&fx, b"caf\xe9\nours\n");
    fx.git(&["commit", "-q", "-am", "Ours"]);
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();

    let file = repo.conflict_file("a.txt").unwrap();
    assert_eq!(file.chunks.len(), 2);
    repo.perform(&Action::Resolve {
        path: "a.txt".into(),
        picks: vec![Pick::OursThenTheirs.into()],
        text: None,
        stages: None,
    })
    .unwrap();
    let bytes = std::fs::read(fx.path().join("a.txt")).unwrap();
    assert_eq!(bytes, b"caf\xe9\nours\ntheirs \xe9\n");
    // The index holds the same bytes.
    assert_eq!(fx.git(&["rev-parse", ":a.txt"]), fx.git(&["hash-object", "a.txt"]));
}

#[test]
fn a_line_that_looks_like_a_conflict_marker_keeps_the_rest_of_the_file() {
    // Lines both sides keep, after the conflict: one starts like Oxbow's own marker.
    let tail = format!(
        "{} example\n{}\n{} end\nIMPORTANT TAIL\n",
        "<".repeat(13),
        "=".repeat(13),
        ">".repeat(13)
    );
    let mut fx = Fixture::new();
    fx.commit("a.txt", &format!("one\nbase\n{tail}"), "Root");
    fx.git(&["switch", "-q", "-c", "feature"]);
    fx.commit("a.txt", &format!("one\ntheirs\n{tail}"), "Theirs");
    fx.git(&["switch", "-q", "main"]);
    fx.commit("a.txt", &format!("one\nours\n{tail}"), "Ours");
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();

    let file = repo.conflict_file("a.txt").unwrap();
    assert_eq!(file.chunks.len(), 3);
    repo.perform(&Action::Resolve {
        path: "a.txt".into(),
        picks: vec![Pick::Ours.into()],
        text: None,
        stages: None,
    })
    .unwrap();
    assert_eq!(read(&fx, "a.txt"), format!("one\nours\n{tail}"));
}

#[test]
fn abort_puts_everything_back() {
    let mut fx = diverged();
    let before = fx.git(&["rev-parse", "HEAD"]);
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    assert_eq!(
        repo.plan(&Action::Abort).unwrap().commands[0].display(),
        "git merge --abort"
    );
    repo.perform(&Action::Abort).unwrap();
    assert!(repo.operation().unwrap().is_none());
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), before);
    assert_eq!(fx.git(&["status", "--porcelain"]), "");
}

#[test]
fn a_rebase_that_conflicts_names_the_sides_and_continues() {
    let mut fx = diverged();
    fx.git(&["switch", "-q", "feature"]);
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("main", MergeMethod::Rebase, None)).unwrap_err();

    let op = repo.operation().unwrap().expect("a rebase in progress");
    assert_eq!(op.kind, OperationKind::Rebase);
    assert_eq!(op.branch.as_deref(), Some("feature"));
    assert_eq!(op.incoming.as_deref(), Some("main"));
    assert_eq!(op.step, Some((1, 2)));
    assert_eq!(op.commit.as_ref().unwrap().summary, "Shout two");
    // In a rebase, "ours" is the new base and the user's commit is "theirs".
    assert_eq!((op.ours_label.as_str(), op.theirs_label.as_str()), ("main", "feature"));
    assert_eq!(op.yours, ConflictSide::Theirs);

    let file = repo.conflict_file("a.txt").unwrap();
    let [base, upstream, replay] = repo.conflict_revisions("a.txt", &file.stages).unwrap();
    assert_eq!(upstream.unwrap().rev, fx.git(&["rev-parse", "HEAD"]).trim());
    assert_eq!(replay.unwrap().rev, op.commit.as_ref().unwrap().id);
    assert_eq!(base.unwrap().rev, fx.git(&["rev-parse", "REBASE_HEAD^"]).trim());

    // The rebase is not a detached HEAD with lost commits.
    let history = repo.history(&Default::default()).unwrap();
    assert!(history.operation.is_some());
    assert!(history.rows.iter().all(|r| !r.no_branch));
    assert_eq!(history.rows[0].summary, "Rebase in progress");

    repo.perform(&Action::TakeFile {
        path: "a.txt".into(),
        side: ConflictSide::Theirs,
        stages: repo.conflict_file("a.txt").unwrap().stages,
    })
    .unwrap();
    assert_eq!(read(&fx, "a.txt"), "one\nTWO on feature\nthree\n");
    assert_eq!(
        repo.plan(&Action::Continue {
            secret_approval: None,
            message: None
        })
        .unwrap()
        .commands[0]
            .display(),
        "git rebase --continue"
    );
    // No editor opens: the commit keeps its message.
    repo.perform(&Action::Continue {
        secret_approval: None,
        message: None,
    })
    .unwrap();
    assert!(repo.operation().unwrap().is_none());
    assert_eq!(fx.git(&["branch", "--show-current"]), "feature");
    assert_eq!(fx.git(&["log", "--format=%s", "-3"]), "Add b\nShout two\nNumber two");
}

#[test]
fn a_squash_that_conflicts_keeps_the_chosen_message() {
    let mut fx = diverged();
    let repo = Repo::open(fx.path()).unwrap();
    let action = merge("feature", MergeMethod::Squash, Some("Feature in one commit"));
    let plan = repo.plan(&action).unwrap();
    let source = fx.git(&["rev-parse", "refs/heads/feature"]);
    assert_eq!(plan.commands[0].display(), format!("git merge --squash {source}"));
    assert_eq!(
        plan.commands[1].display(),
        "git commit --cleanup=verbatim -m 'Feature in one commit'"
    );
    repo.perform(&action).unwrap_err();

    let op = repo.operation().unwrap().expect("a squash in progress");
    assert_eq!(op.kind, OperationKind::Squash);
    assert_eq!(op.message.as_deref(), Some("Feature in one commit"));
    // SQUASH_MSG does not say which branch it was, so Oxbow remembers.
    assert_eq!(op.theirs_label, "feature");
    repo.perform(&Action::TakeFile {
        path: "a.txt".into(),
        side: ConflictSide::Ours,
        stages: repo.conflict_file("a.txt").unwrap().stages,
    })
    .unwrap();
    // Whitespace alone must use the recorded message.
    repo.perform(&Action::Continue {
        secret_approval: None,
        message: Some("   ".into()),
    })
    .unwrap();
    assert!(repo.operation().unwrap().is_none());
    assert_eq!(fx.git(&["log", "-1", "--format=%s %P"]).split(' ').count(), 5);
    assert_eq!(fx.git(&["log", "-1", "--format=%s"]), "Feature in one commit");
    assert_eq!(read(&fx, "b.txt"), "new\n");
}

#[cfg(unix)]
#[test]
fn a_squash_whose_commit_is_stopped_still_names_the_branch_and_the_message() {
    use std::os::unix::fs::PermissionsExt;
    let mut fx = Fixture::new();
    fx.commit("a.txt", "one\n", "Root");
    fx.git(&["switch", "-q", "-c", "feature"]);
    fx.commit("b.txt", "b\n", "Add b");
    fx.git(&["switch", "-q", "main"]);
    let hook = fx.path().join(".git/hooks/pre-commit");
    std::fs::write(&hook, "#!/bin/sh\necho no >&2\nexit 1\n").unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    let repo = Repo::open(fx.path()).unwrap();
    let action = merge("feature", MergeMethod::Squash, Some("Feature in one commit"));
    repo.perform(&action).unwrap_err();

    let op = repo.operation().unwrap().expect("a squash in progress");
    assert_eq!(op.kind, OperationKind::Squash);
    assert_eq!(op.theirs_label, "feature");
    assert_eq!(op.message.as_deref(), Some("Feature in one commit"));

    // Finished, the note goes with it.
    std::fs::remove_file(&hook).unwrap();
    repo.perform(&Action::Continue {
        secret_approval: None,
        message: op.message.clone(),
    })
    .unwrap();
    assert!(repo.operation().unwrap().is_none());
    assert!(!fx.path().join(".git/OXBOW_SQUASH_SOURCE").exists());
    assert_eq!(fx.git(&["log", "-1", "--format=%s"]), "Feature in one commit");
}

#[test]
fn a_file_deleted_on_one_side_is_kept_or_deleted_whole() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "one\n", "Root");
    fx.git(&["switch", "-q", "-c", "feature"]);
    fx.git(&["rm", "-q", "a.txt"]);
    fx.git(&["commit", "-q", "-m", "Remove a"]);
    fx.git(&["switch", "-q", "main"]);
    fx.commit("a.txt", "one more", "Change a");
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();

    let file = repo.conflict_file("a.txt").unwrap();
    assert!(file.ours && !file.theirs && file.chunks.is_empty());
    let [base, ours, theirs] = repo.conflict_syntax("a.txt", &file.stages, [true; 3]).unwrap();
    assert_eq!(base.unwrap().text, "one\n");
    assert_eq!(ours.unwrap().text, "one more");
    assert!(theirs.is_none());
    let take = Action::TakeFile {
        path: "a.txt".into(),
        side: ConflictSide::Theirs,
        stages: repo.conflict_file("a.txt").unwrap().stages,
    };
    assert_eq!(
        repo.plan(&take).unwrap().commands[0].display(),
        "git rm --quiet -- a.txt"
    );
    fx.write("a.txt", "resolved externally\n");
    assert_stale_take_keeps_file_and_index(&repo, &mut fx, "a.txt", &take);
    repo.perform(&Action::TakeFile {
        path: "a.txt".into(),
        side: ConflictSide::Theirs,
        stages: repo.conflict_file("a.txt").unwrap().stages,
    })
    .unwrap();
    assert!(!fx.path().join("a.txt").exists());
    assert_eq!(repo.operation().unwrap().unwrap().conflicted, 0);
}

#[test]
fn a_squash_message_from_git_lists_the_commits() {
    let mut fx = diverged();
    fx.git(&["switch", "-q", "-c", "clean", "feature"]);
    fx.git(&["switch", "-q", "main"]);
    fx.git(&["reset", "-q", "--hard", "HEAD~1"]);
    // Started from the command line: git writes its own SQUASH_MSG.
    fx.git(&["merge", "-q", "--squash", "clean"]);
    let repo = Repo::open(fx.path()).unwrap();
    let op = repo.operation().unwrap().expect("a squash waiting for its commit");
    assert_eq!(op.message.as_deref(), Some("Squash 2 commits\n\n- Shout two\n- Add b"));
}

#[cfg(unix)]
#[test]
fn a_conflicted_symlink_is_taken_whole_and_its_target_left_alone() {
    use std::os::unix::fs::symlink;
    let mut fx = Fixture::new();
    for name in ["base.txt", "ours.txt", "theirs.txt"] {
        fx.write(name, &format!("{name} content\n"));
    }
    symlink("base.txt", fx.path().join("link")).unwrap();
    fx.git(&["add", "-A"]);
    fx.git(&["commit", "-q", "-m", "Root"]);
    fx.git(&["switch", "-q", "-c", "feature"]);
    std::fs::remove_file(fx.path().join("link")).unwrap();
    symlink("theirs.txt", fx.path().join("link")).unwrap();
    fx.git(&["commit", "-q", "-am", "Point at theirs"]);
    fx.git(&["switch", "-q", "main"]);
    std::fs::remove_file(fx.path().join("link")).unwrap();
    symlink("ours.txt", fx.path().join("link")).unwrap();
    fx.git(&["commit", "-q", "-am", "Point at ours"]);
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();

    let file = repo.conflict_file("link").unwrap();
    assert!(file.link && file.chunks.is_empty());
    // Line by line would write through the link into ours.txt: refused.
    let err = repo
        .perform(&Action::Resolve {
            path: "link".into(),
            picks: vec![Pick::Theirs.into()],
            text: None,
            stages: None,
        })
        .unwrap_err();
    assert!(err.to_string().contains("whole"), "{err}");
    assert_eq!(read(&fx, "ours.txt"), "ours.txt content\n");

    let stale = Action::TakeFile {
        path: "link".into(),
        side: ConflictSide::Theirs,
        stages: file.stages,
    };
    repo.plan(&stale).unwrap();
    std::fs::remove_file(fx.path().join("link")).unwrap();
    symlink("base.txt", fx.path().join("link")).unwrap();
    assert_stale_take_keeps_file_and_index(&repo, &mut fx, "link", &stale);
    repo.perform(&Action::TakeFile {
        path: "link".into(),
        side: ConflictSide::Theirs,
        stages: repo.conflict_file("link").unwrap().stages,
    })
    .unwrap();
    let target = std::fs::read_link(fx.path().join("link")).unwrap();
    assert_eq!(target.to_str(), Some("theirs.txt"));
    assert_eq!(read(&fx, "ours.txt"), "ours.txt content\n");
}

#[test]
fn a_conflict_takes_lines_written_by_hand() {
    let fx = diverged();
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    let file = repo.conflict_file("a.txt").unwrap();
    assert!(file.text && file.renamed.is_none());

    repo.perform(&Action::Resolve {
        path: "a.txt".into(),
        picks: vec![Resolution::Lines {
            lines: vec!["2, as both meant".into(), "".into()],
        }],
        text: None,
        stages: None,
    })
    .unwrap();
    assert_eq!(read(&fx, "a.txt"), "one\n2, as both meant\n\nthree\n");
    assert_eq!(repo.operation().unwrap().unwrap().conflicted, 0);
}

/// Both sides change the last line of a CRLF file that ends without a line break.
fn crlf_conflict() -> Fixture {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "one\r\ntwo\r\nthree", "Root");
    fx.git(&["switch", "-q", "-c", "feature"]);
    fx.commit("a.txt", "one\r\ntwo\r\nTHREE", "Shout three");
    fx.git(&["switch", "-q", "main"]);
    fx.commit("a.txt", "one\r\ntwo\r\n3", "Number three");
    fx
}

#[test]
fn closing_markers_do_not_supply_a_final_newline_to_stage_picks() {
    for (pick, expected) in [
        (Pick::Ours, "3"),
        (Pick::Theirs, "THREE"),
        (Pick::Base, "three"),
        (Pick::OursThenTheirs, "3\r\nTHREE"),
        (Pick::TheirsThenOurs, "THREE\r\n3"),
    ] {
        let fx = crlf_conflict();
        let repo = Repo::open(fx.path()).unwrap();
        repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
        let file = repo.conflict_file("a.txt").unwrap();
        assert!(file.open_end);
        assert!(file.worktree.unwrap().ends_with('\n'));
        repo.perform(&Action::Resolve {
            path: "a.txt".into(),
            picks: vec![pick.into()],
            text: None,
            stages: Some(file.stages),
        })
        .unwrap();
        assert_eq!(read(&fx, "a.txt"), format!("one\r\ntwo\r\n{expected}"));
    }
}

#[test]
fn the_last_selected_stage_controls_its_own_final_lf() {
    let mut fx = Fixture::new();
    fx.commit("a", "X\n", "Base");
    fx.git(&["switch", "-q", "-c", "topic"]);
    fx.commit("a", "B\n", "Incoming");
    fx.git(&["switch", "-q", "main"]);
    fx.commit("a", "A", "Current");
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("topic", MergeMethod::Merge, None)).unwrap_err();
    let file = repo.conflict_file("a").unwrap();
    assert!(file.open_end);
    assert_eq!(file.open_stages, [false, true, false]);
    for (pick, side) in [
        (Pick::Ours, Some(ConflictSide::Ours)),
        (Pick::Theirs, Some(ConflictSide::Theirs)),
        (Pick::Base, None),
    ] {
        let diff = repo
            .conflict_review("a", &file.stages, side, &[pick.into()], None)
            .unwrap();
        assert!(diff.before_exists && diff.after_exists && diff.hunks.is_empty());
    }
}

#[test]
fn typed_lines_keep_the_line_endings_of_the_file() {
    let fx = crlf_conflict();
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    repo.perform(&Action::Resolve {
        path: "a.txt".into(),
        picks: vec![Resolution::Lines {
            lines: vec!["Three".into(), "and four".into()],
        }],
        text: None,
        stages: None,
    })
    .unwrap();
    assert_eq!(read(&fx, "a.txt"), "one\r\ntwo\r\nThree\r\nand four");

    let fx = crlf_conflict();
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    // Picks and text at once are refused.
    assert!(
        repo.perform(&Action::Resolve {
            path: "a.txt".into(),
            picks: vec![Pick::Ours.into()],
            text: Some("x".into()),
            stages: None,
        })
        .is_err()
    );
    repo.perform(&Action::Resolve {
        path: "a.txt".into(),
        picks: vec![],
        text: Some("one\nTwo\nThree".into()),
        stages: None,
    })
    .unwrap();
    assert_eq!(read(&fx, "a.txt"), "one\r\nTwo\r\nThree");
    assert_eq!(repo.operation().unwrap().unwrap().conflicted, 0);
}

#[test]
fn typed_text_is_refused_for_a_file_that_is_not_utf8() {
    let mut fx = Fixture::new();
    let write = |fx: &Fixture, bytes: &[u8]| std::fs::write(fx.path().join("a.txt"), bytes).unwrap();
    write(&fx, b"caf\xe9\nbase\n");
    fx.git(&["add", "a.txt"]);
    fx.git(&["commit", "-q", "-m", "Root"]);
    fx.git(&["switch", "-q", "-c", "feature"]);
    write(&fx, b"caf\xe9\ntheirs\n");
    fx.git(&["commit", "-q", "-am", "Theirs"]);
    fx.git(&["switch", "-q", "main"]);
    write(&fx, b"caf\xe9\nours\n");
    fx.git(&["commit", "-q", "-am", "Ours"]);
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();

    assert!(!repo.conflict_file("a.txt").unwrap().text);
    let err = repo
        .perform(&Action::Resolve {
            path: "a.txt".into(),
            picks: vec![Resolution::Lines {
                lines: vec!["x".into()],
            }],
            text: None,
            stages: None,
        })
        .unwrap_err();
    assert!(err.to_string().contains("UTF-8"), "{err}");
    // Nothing was written: the file still has git's markers.
    assert!(
        std::fs::read(fx.path().join("a.txt"))
            .unwrap()
            .starts_with(b"caf\xe9\n<<<<<<<")
    );
}

#[test]
fn squash_rename_metadata_uses_the_commit_that_actually_conflicted() {
    let mut fx = Fixture::new();
    let root = fx.commit("old.txt", "one\ntwo\nthree\nfour\nfive\nsix\n", "Root");
    fx.git(&["switch", "-q", "-c", "feature"]);
    fx.git(&["mv", "old.txt", "new.txt"]);
    let tip = fx.commit("new.txt", "one\nTWO\nthree\nfour\nfive\nsix\n", "Rename and shout");
    fx.git(&["switch", "-q", "main"]);
    fx.commit("old.txt", "one\n2\nthree\nfour\nfive\nsix\n", "Number two");
    fx.git(&["tag", "feature", &root]);
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge(
        "refs/heads/feature",
        MergeMethod::Squash,
        Some("Feature in one commit"),
    ))
    .unwrap_err();

    let expected = Some(Renamed {
        from: "old.txt".into(),
        side: ConflictSide::Theirs,
    });
    assert_eq!(repo.operation().unwrap().unwrap().theirs_label, "feature");
    assert_eq!(repo.conflict_file("new.txt").unwrap().renamed, expected);

    // The note pins the original source even if the branch moves while resolving.
    fx.git(&["update-ref", "refs/heads/feature", &root, &tip]);
    let reopened = Repo::open(fx.path()).unwrap();
    assert_eq!(reopened.conflict_file("new.txt").unwrap().renamed, expected);
}

#[test]
fn a_legacy_squash_note_keeps_gits_original_resolution_of_an_ambiguous_name() {
    let mut fx = Fixture::new();
    fx.commit("old.txt", "one\ntwo\nthree\nfour\nfive\nsix\n", "Root");
    fx.git(&["branch", "feature"]);
    fx.git(&["switch", "-q", "--detach"]);
    fx.git(&["mv", "old.txt", "new.txt"]);
    fx.commit("new.txt", "one\nTWO\nthree\nfour\nfive\nsix\n", "Rename and shout");
    fx.git(&["tag", "feature"]);
    fx.git(&["switch", "-q", "main"]);
    fx.commit("old.txt", "one\n2\nthree\nfour\nfive\nsix\n", "Number two");

    let output = std::process::Command::new("git")
        .args(["merge", "--squash", "feature"])
        .current_dir(fx.path())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    fx.write(".git/OXBOW_SQUASH_SOURCE", "feature\n");

    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.operation().unwrap().unwrap().theirs_label, "feature");
    assert_eq!(
        repo.conflict_file("new.txt").unwrap().renamed,
        Some(Renamed {
            from: "old.txt".into(),
            side: ConflictSide::Theirs,
        })
    );
}

#[test]
fn a_file_renamed_on_one_side_says_where_it_came_from() {
    let mut fx = Fixture::new();
    fx.commit("old.txt", "one\ntwo\nthree\nfour\nfive\nsix\n", "Root");
    fx.git(&["switch", "-q", "-c", "feature"]);
    fx.git(&["mv", "old.txt", "new.txt"]);
    fx.commit("new.txt", "one\nTWO\nthree\nfour\nfive\nsix\n", "Rename and shout");
    fx.git(&["switch", "-q", "main"]);
    fx.commit("old.txt", "one\n2\nthree\nfour\nfive\nsix\n", "Number two");
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();

    let file = repo.conflict_file("new.txt").unwrap();
    assert_eq!(
        file.renamed,
        Some(Renamed {
            from: "old.txt".into(),
            side: ConflictSide::Theirs
        })
    );
    assert_eq!(file.chunks.len(), 3);

    let [base, ours, theirs] = repo.conflict_revisions("new.txt", &file.stages).unwrap();
    assert_eq!(base.unwrap().path, "old.txt");
    assert_eq!(ours.unwrap().path, "old.txt");
    assert_eq!(theirs.unwrap().path, "new.txt");

    // The other way round: main renamed it, feature changed the old name.
    let mut fx = Fixture::new();
    fx.commit("old.txt", "one\ntwo\nthree\nfour\nfive\nsix\n", "Root");
    fx.git(&["switch", "-q", "-c", "feature"]);
    fx.commit("old.txt", "one\nTWO\nthree\nfour\nfive\nsix\n", "Shout");
    fx.git(&["switch", "-q", "main"]);
    fx.git(&["mv", "old.txt", "new.txt"]);
    fx.commit("new.txt", "one\n2\nthree\nfour\nfive\nsix\n", "Rename and number");
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    let renamed = repo.conflict_file("new.txt").unwrap().renamed.unwrap();
    assert_eq!((renamed.from.as_str(), renamed.side), ("old.txt", ConflictSide::Ours));
}

#[test]
fn the_merge_tool_comes_from_the_git_config() {
    let mut fx = diverged();
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();

    fx.git(&["config", "merge.tool", "vimdiff"]);
    let tool = repo.merge_tool().unwrap();
    assert!(tool.terminal && !tool.gui);
    assert!(
        repo.open_merge_tool("a.txt")
            .unwrap_err()
            .to_string()
            .contains("terminal")
    );

    fx.git(&["config", "merge.guitool", "vscode"]);
    let tool = repo.merge_tool().unwrap();
    assert_eq!((tool.label.as_str(), tool.terminal, tool.gui), ("VS Code", false, true));
    assert_eq!(
        repo.merge_tool_command("a.txt").unwrap().display(),
        "git -c mergetool.keepBackup=false mergetool --no-prompt --gui -- a.txt"
    );

    // A custom tool that "merges" by taking feature's side: git stages the file once it quits.
    fx.git(&["config", "merge.guitool", "take"]);
    fx.git(&["config", "mergetool.take.cmd", "cp \"$REMOTE\" \"$MERGED\""]);
    fx.git(&["config", "mergetool.take.trustExitCode", "true"]);
    assert!(repo.open_merge_tool("a.txt").unwrap());
    assert_eq!(read(&fx, "a.txt"), "one\nTWO on feature\nthree\n");
    assert_eq!(repo.operation().unwrap().unwrap().conflicted, 0);
    assert!(!fx.path().join("a.txt.orig").exists());
}

#[test]
fn typed_text_is_written_exactly_with_its_last_line_breaks() {
    for (typed, written) in [
        ("one\nMERGED\nthree\n", "one\nMERGED\nthree\n"),
        ("one\nMERGED\nthree", "one\nMERGED\nthree"),
        ("one\nMERGED\nthree\n\n", "one\nMERGED\nthree\n\n"),
        ("one\r\nMERGED\r\nthree\r\n", "one\nMERGED\nthree\n"),
        ("", ""),
        ("\n", "\n"),
    ] {
        let fx = diverged();
        let repo = Repo::open(fx.path()).unwrap();
        repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
        let file = repo.conflict_file("a.txt").unwrap();
        assert!(!file.open_end);
        repo.perform(&Action::Resolve {
            path: "a.txt".into(),
            picks: vec![],
            text: Some(typed.into()),
            stages: Some(file.stages),
        })
        .unwrap();
        assert_eq!(read(&fx, "a.txt"), written, "typed {typed:?}");
    }

    // A file without a line break at its end says so, and CRLF text keeps CRLF.
    let fx = crlf_conflict();
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    assert!(repo.conflict_file("a.txt").unwrap().open_end);
    repo.perform(&Action::Resolve {
        path: "a.txt".into(),
        picks: vec![],
        text: Some("one\ntwo\nTHREE\n".into()),
        stages: None,
    })
    .unwrap();
    assert_eq!(read(&fx, "a.txt"), "one\r\ntwo\r\nTHREE\r\n");

    // Every line deleted: an empty file, with no line break added.
    let fx = crlf_conflict();
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    repo.perform(&Action::Resolve {
        path: "a.txt".into(),
        picks: vec![],
        text: Some(String::new()),
        stages: None,
    })
    .unwrap();
    assert_eq!(read(&fx, "a.txt"), "");
}

#[test]
fn choices_made_for_other_versions_are_refused() {
    let mut fx = diverged();
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    let before = repo.conflict_file("a.txt").unwrap().stages;
    assert_eq!(before.split(' ').count(), 3);

    // Abort, change main's side, and merge the same branch again: other versions.
    repo.perform(&Action::Abort).unwrap();
    fx.commit("a.txt", "one\nNEW main value\nthree\n", "New value");
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    let after = repo.conflict_file("a.txt").unwrap().stages;
    assert_ne!(before, after);

    let stale = Action::Resolve {
        path: "a.txt".into(),
        picks: vec![],
        text: Some("old result\n".into()),
        stages: Some(before),
    };
    let err = repo.perform(&stale).unwrap_err();
    assert!(err.to_string().contains("changed since it was shown"), "{err}");
    assert_eq!(repo.operation().unwrap().unwrap().conflicted, 1);

    repo.perform(&Action::Resolve {
        path: "a.txt".into(),
        picks: vec![Pick::Ours.into()],
        text: None,
        stages: Some(after),
    })
    .unwrap();
    assert_eq!(read(&fx, "a.txt"), "one\nNEW main value\nthree\n");
}

#[test]
fn review_compares_the_live_resolution_without_writing_the_worktree_or_index() {
    let mut fx = diverged();
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    let file = repo.conflict_file("a.txt").unwrap();
    let index = fx.git(&["ls-files", "--stage"]);
    let review = |side, picks: &[Resolution], text| repo.conflict_review("a.txt", &file.stages, side, picks, text);
    let ours = Some(ConflictSide::Ours);
    assert!(review(ours, &[Pick::Ours.into()], None).unwrap().hunks.is_empty());
    let both = review(None, &[Pick::TheirsThenOurs.into()], None).unwrap().hunks;
    let lines: Vec<_> = both[0].lines.iter().map(|l| l.text.as_str()).collect();
    assert_eq!(lines, ["one", "two", "TWO on feature", "2 on main", "three"]);
    let typed = review(Some(ConflictSide::Theirs), &[], Some("one\nmanual"))
        .unwrap()
        .hunks;
    assert_eq!(typed[0].lines.last().unwrap().text, "manual");
    assert!(typed[0].lines.last().unwrap().no_eol);
    assert_eq!(file.worktree.unwrap(), read(&fx, "a.txt"));
    assert_eq!(fx.git(&["ls-files", "--stage"]), index);
    fx.write("a.txt", "external edit");
    assert!(review(ours, &[Pick::Ours.into()], None).is_err());

    let external = "one\r\nmanual\nthree";
    fx.write("a.txt", external);
    let version = repo.conflict_file("a.txt").unwrap().stages;
    let mixed = repo
        .conflict_review("a.txt", &version, ours, &[], Some(external))
        .unwrap();
    let result: Vec<_> = mixed.hunks[0].lines.iter().filter(|l| l.new_line.is_some()).collect();
    assert!(result[0].cr && !result[1].cr && result[2].no_eol);
}

#[test]
fn analysis_reads_exact_versions_and_the_selected_line_range() {
    let mut fx = diverged();
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    let file = repo.conflict_file("a.txt").unwrap();
    let [base, ours, theirs] = repo.conflict_revisions("a.txt", &file.stages).unwrap();
    assert_eq!(base.unwrap().rev, fx.git(&["rev-parse", "main^"]).trim());
    assert_eq!(ours.unwrap().rev, fx.git(&["rev-parse", "main"]).trim());
    let right = theirs.unwrap();
    assert_eq!(right.rev, fx.git(&["rev-parse", "feature"]).trim());
    let history = repo
        .conflict_history(&right.path, &right.rev, 2, 3, &false.into())
        .unwrap();
    assert_eq!(history.entries.len(), 2);
    assert_eq!(history.entries[0].0.summary, "Shout two");
    assert_eq!(history.entries[0].1[0].new_start, 2);
    assert!(!history.more);
    for (side, expected) in [
        (ConflictSide::Ours, "2 on main"),
        (ConflictSide::Theirs, "TWO on feature"),
    ] {
        let diff = repo.conflict_comparison("a.txt", &file.stages, side).unwrap().hunks;
        assert_eq!(diff[0].lines[0].text, "one");
        assert_eq!(diff[0].lines[1].text, "two");
        assert_eq!(diff[0].lines[2].text, expected);
    }
    fx.write("a.txt", "external edit");
    assert!(repo.conflict_revisions("a.txt", &file.stages).is_err());
    assert!(
        repo.conflict_comparison("a.txt", &file.stages, ConflictSide::Ours)
            .is_err()
    );
}

#[test]
fn base_replaces_only_the_chosen_conflict() {
    let mut fx = Fixture::new();
    fx.commit("a", "old\nkeep\nstart\n", "Root");
    fx.git(&["switch", "-q", "-c", "feature"]);
    fx.commit("a", "right\nkeep\nend\n", "Incoming");
    fx.git(&["switch", "-q", "main"]);
    fx.commit("a", "left\nkeep\nfinish\n", "Current");
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    let file = repo.conflict_file("a").unwrap();
    repo.perform(&Action::Resolve {
        path: "a".into(),
        picks: vec![Pick::Base.into(), Pick::Theirs.into()],
        text: None,
        stages: Some(file.stages),
    })
    .unwrap();
    assert_eq!(std::fs::read(fx.path().join("a")).unwrap(), b"old\nkeep\nend\n");
}

#[test]
fn conflict_syntax_loads_only_requested_stages_and_rejects_stale_requests() {
    let fx = diverged();
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    let file = repo.conflict_file("a.txt").unwrap();
    let [base, ours, theirs] = repo
        .conflict_syntax("a.txt", &file.stages, [false, true, true])
        .unwrap();
    assert!(base.is_none());
    assert_eq!(ours.unwrap().lines, [1, 2, 3]);
    assert_eq!(theirs.unwrap().text, "one\nTWO on feature\nthree\n");
    let [base, ours, theirs] = repo
        .conflict_syntax("a.txt", &file.stages, [true, false, false])
        .unwrap();
    assert_eq!(base.unwrap().text, "one\ntwo\nthree\n");
    assert!(ours.is_none() && theirs.is_none());
    fx.write("a.txt", "external edit\n");
    assert!(repo.conflict_syntax("a.txt", &file.stages, [true; 3]).is_err());
}

#[test]
fn conflict_syntax_skips_an_oversized_stage_even_when_only_a_small_stage_is_requested() {
    let mut fx = Fixture::new();
    fx.write("large", &"x".repeat(8 * 1024 * 1024 + 1));
    fx.write("small", "short\n");
    let large = fx.git(&["hash-object", "-w", "large"]);
    let small = fx.git(&["hash-object", "-w", "small"]);
    let repo = Repo::open(fx.path()).unwrap();
    let index = format!("100644 {small} 2\tconflict\n100644 {large} 3\tconflict\n");
    repo.run_with_input(
        &oxbow_core::cli::GitCommand::new(["update-index", "--index-info"]),
        Some(index.as_bytes()),
    )
    .unwrap();
    let version = format!("2:100644:{small} 3:100644:{large}\nworktree:missing");
    let syntax = repo
        .conflict_syntax("conflict", &version, [false, true, false])
        .unwrap();
    assert!(syntax.iter().all(Option::is_none));
}

#[test]
fn conflict_syntax_skips_unusable_text_or_non_file_stages() {
    let mut fx = Fixture::new();
    let repo = Repo::open(fx.path()).unwrap();
    fx.write("small", "short\n");
    let small = fx.git(&["hash-object", "-w", "small"]);
    let mut cases = vec![("120000", small.clone()), ("160000", "a".repeat(small.len()))];
    for data in [
        b"binary\0text\n".to_vec(),
        b"invalid\xff\n".to_vec(),
        b"x\n".repeat(100_001),
    ] {
        std::fs::write(fx.path().join("blob"), data).unwrap();
        cases.push(("100644", fx.git(&["hash-object", "-w", "blob"])));
    }
    for (mode, other) in cases {
        let input = format!("100644 {small} 2\tconflict\n{mode} {other} 3\tconflict\n");
        repo.run_with_input(
            &oxbow_core::GitCommand::new(["update-index", "--index-info"]),
            Some(input.as_bytes()),
        )
        .unwrap();
        let version = format!("2:100644:{small} 3:{mode}:{other}\nworktree:missing");
        // A stage above the line limit is skipped on its own; its small neighbor needn't be requested.
        let sources = repo
            .conflict_syntax("conflict", &version, [false, false, true])
            .unwrap();
        assert!(sources.iter().all(Option::is_none), "{mode} {other}");
    }
    fx.git(&["update-index", "--force-remove", "conflict"]);
    let input = format!("100644 {small} 2\tconflict\n");
    repo.run_with_input(
        &oxbow_core::GitCommand::new(["update-index", "--index-info"]),
        Some(input.as_bytes()),
    )
    .unwrap();
    let only_ours = format!("2:100644:{small}\nworktree:missing");
    assert!(
        repo.conflict_syntax("conflict", &only_ours, [true; 3])
            .unwrap()
            .iter()
            .all(Option::is_none)
    );
}

#[test]
fn decisions_and_drafts_go_stale_when_only_the_working_file_changes() {
    for text in [None, Some("Oxbow draft\n".to_owned())] {
        let fx = diverged();
        let repo = Repo::open(fx.path()).unwrap();
        repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
        let shown = repo.conflict_file("a.txt").unwrap();
        fx.write("a.txt", "externally resolved\n");
        let next = repo.conflict_file("a.txt").unwrap();
        assert_ne!(shown.stages, next.stages, "old drafts must stop fitting too");
        let action = Action::Resolve {
            path: "a.txt".into(),
            picks: if text.is_none() {
                vec![Pick::Ours.into()]
            } else {
                vec![]
            },
            text,
            stages: Some(shown.stages),
        };
        assert!(
            repo.perform(&action)
                .unwrap_err()
                .to_string()
                .contains("changed since it was shown")
        );
        assert_eq!(read(&fx, "a.txt"), "externally resolved\n");
        assert_eq!(repo.operation().unwrap().unwrap().conflicted, 1);
    }
}

#[test]
fn a_same_size_working_edit_changes_the_conflict_version() {
    let fx = diverged();
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    fx.write("a.txt", "first\n");
    let time = std::fs::metadata(fx.path().join("a.txt")).unwrap().modified().unwrap();
    let first = repo.conflict_file("a.txt").unwrap();
    fx.write("a.txt", "other\n");
    std::fs::File::options()
        .write(true)
        .open(fx.path().join("a.txt"))
        .unwrap()
        .set_modified(time)
        .unwrap();
    assert_ne!(first.stages, repo.conflict_file("a.txt").unwrap().stages);
}

fn assert_stale_take_keeps_file_and_index(repo: &Repo, fx: &mut Fixture, path: &str, action: &Action) {
    let bytes = std::fs::read(fx.path().join(path)).unwrap();
    let link = std::fs::read_link(fx.path().join(path)).ok();
    let index = fx.git(&["ls-files", "--stage"]);
    let logged = repo.operation_log().unwrap().len();
    for err in [repo.plan(action).unwrap_err(), repo.perform(action).unwrap_err()] {
        assert!(
            err.to_string().contains("changed since it was shown; open it again"),
            "{err}"
        );
    }
    assert_eq!(std::fs::read(fx.path().join(path)).unwrap(), bytes);
    assert_eq!(std::fs::read_link(fx.path().join(path)).ok(), link);
    assert_eq!(fx.git(&["ls-files", "--stage"]), index);
    assert_eq!(repo.operation_log().unwrap().len(), logged);
}

#[test]
fn taking_a_binary_side_refuses_external_edits_until_reopened() {
    for side in [ConflictSide::Ours, ConflictSide::Theirs] {
        let mut fx = Fixture::new();
        fx.commit("a.bin", "\0base", "Root");
        fx.git(&["switch", "-qc", "feature"]);
        fx.commit("a.bin", "\0them", "Theirs");
        fx.git(&["switch", "-q", "main"]);
        fx.commit("a.bin", "\0ours", "Ours");
        let repo = Repo::open(fx.path()).unwrap();
        repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
        let file = repo.conflict_file("a.bin").unwrap();
        assert!(file.binary);
        let action = Action::TakeFile {
            path: "a.bin".into(),
            side,
            stages: file.stages,
        };
        repo.plan(&action).unwrap();
        // Same size, but different content; metadata alone cannot protect this edit.
        fx.write("a.bin", "\0edit");
        assert_stale_take_keeps_file_and_index(&repo, &mut fx, "a.bin", &action);
        repo.perform(&Action::TakeFile {
            path: "a.bin".into(),
            side,
            stages: repo.conflict_file("a.bin").unwrap().stages,
        })
        .unwrap();
        assert_eq!(
            std::fs::read(fx.path().join("a.bin")).unwrap(),
            if side == ConflictSide::Ours {
                b"\0ours"
            } else {
                b"\0them"
            }
        );
        assert_eq!(repo.operation().unwrap().unwrap().conflicted, 0);
    }
}

#[test]
fn taking_a_side_refuses_an_external_index_resolution() {
    let mut fx = diverged();
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    let action = Action::TakeFile {
        path: "a.txt".into(),
        side: ConflictSide::Ours,
        stages: repo.conflict_file("a.txt").unwrap().stages,
    };
    repo.plan(&action).unwrap();
    // Only the index changes; the working file remains exactly as it was shown.
    fx.git(&["add", "a.txt"]);
    assert_stale_take_keeps_file_and_index(&repo, &mut fx, "a.txt", &action);
}

#[test]
fn reviewing_a_working_resolution_preserves_exact_bytes() {
    for result in ["one\r\nmanual\nthree\r\n", "", "manual without newline"] {
        let fx = diverged();
        let repo = Repo::open(fx.path()).unwrap();
        repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
        fx.write("a.txt", result);
        let shown = repo.conflict_file("a.txt").unwrap();
        assert_eq!(shown.worktree.as_deref(), Some(result));
        repo.perform(&Action::Resolve {
            path: "a.txt".into(),
            picks: vec![],
            text: shown.worktree,
            stages: Some(shown.stages),
        })
        .unwrap();
        assert_eq!(std::fs::read(fx.path().join("a.txt")).unwrap(), result.as_bytes());
        let mut fx = fx;
        assert!(fx.git(&["ls-files", "-u"]).is_empty());
    }
}

#[test]
fn editing_an_external_result_follows_its_working_line_endings() {
    for (working, written) in [("external\r\n", "edited\r\n"), ("external\n", "edited\n")] {
        let fx = diverged();
        let repo = Repo::open(fx.path()).unwrap();
        repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
        fx.write("a.txt", working);
        let shown = repo.conflict_file("a.txt").unwrap();
        repo.perform(&Action::Resolve {
            path: "a.txt".into(),
            picks: vec![],
            text: Some("edited\n".into()),
            stages: Some(shown.stages),
        })
        .unwrap();
        assert_eq!(read(&fx, "a.txt"), written);
    }
}

#[test]
fn partial_external_text_and_custom_markers_are_read_verbatim() {
    let mut fx = diverged();
    fx.git(&["config", "merge.conflictStyle", "zdiff3"]);
    fx.write(".gitattributes", "a.txt conflict-marker-size=12\n");
    fx.git(&["add", ".gitattributes"]);
    fx.git(&["commit", "-qm", "Set markers"]);
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    let original = read(&fx, "a.txt");
    assert!(original.contains("<<<<<<<<<<<<"));
    let partial = original.replace("one\n", "manual edit\r\n");
    fx.write("a.txt", &partial);
    let file = repo.conflict_file("a.txt").unwrap();
    assert_eq!(file.worktree.as_deref(), Some(partial.as_str()));
    assert_eq!(read(&fx, "a.txt"), partial);
}

#[test]
fn rerere_reuse_is_reviewed_without_recreating_the_conflict() {
    for autoupdate in ["false", "true"] {
        let mut fx = diverged();
        fx.git(&["config", "rerere.enabled", "true"]);
        fx.git(&["config", "rerere.autoupdate", autoupdate]);
        let repo = Repo::open(fx.path()).unwrap();
        repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
        fx.write("a.txt", "one\nrecorded resolution\nthree\n");
        fx.git(&["rerere"]);
        fx.git(&["merge", "--abort"]);
        // An unrelated rerere entry must survive resolving this file and refused Undo.
        fx.write(".git/rr-cache/unrelated/sentinel", "keep this record\n");
        repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
        let result = read(&fx, "a.txt");
        let cache = stored_files(&fx.path().join(".git/rr-cache"));
        assert_eq!(result, "one\nrecorded resolution\nthree\n");
        if autoupdate == "false" {
            assert!(!fx.git(&["ls-files", "-u"]).is_empty());
            let file = repo.conflict_file("a.txt").unwrap();
            assert_eq!(file.worktree.as_deref(), Some(result.as_str()));
            repo.perform(&Action::Resolve {
                path: "a.txt".into(),
                picks: vec![],
                text: file.worktree,
                stages: Some(file.stages),
            })
            .unwrap();
            let entry = &repo.operation_log().unwrap()[0];
            assert!(entry.before.index.is_none());
            assert!(
                repo.plan_restore(&entry.id, false)
                    .unwrap_err()
                    .to_string()
                    .contains("conflict stages")
            );
        } else {
            assert!(fx.git(&["ls-files", "-u"]).is_empty());
            assert!(repo.conflict_file("a.txt").is_err());
        }
        assert_eq!(read(&fx, "a.txt"), result);
        assert_eq!(stored_files(&fx.path().join(".git/rr-cache")), cache);
        assert_eq!(read(&fx, ".git/rr-cache/unrelated/sentinel"), "keep this record\n");
    }
}

#[test]
fn resolve_undo_is_refused_for_merge_rebase_and_cherry_pick_without_changing_anything() {
    for kind in ["merge", "rebase", "cherry-pick"] {
        let mut fx = diverged();
        let incoming = fx.git(&["rev-parse", "feature~1"]);
        let args = match kind {
            "merge" => vec!["merge", "feature"],
            "rebase" => vec!["rebase", "feature"],
            _ => vec!["cherry-pick", incoming.as_str()],
        };
        assert!(
            !std::process::Command::new("git")
                .args(args)
                .current_dir(fx.path())
                .output()
                .unwrap()
                .status
                .success()
        );
        fx.write(".git/rr-cache/unrelated/sentinel", "untouched\n");
        fx.write("local.txt", "unrelated unstaged\n");
        fx.write("staged.txt", "unrelated staged\n");
        fx.git(&["add", "staged.txt"]);
        let repo = Repo::open(fx.path()).unwrap();
        let file = repo.conflict_file("a.txt").unwrap();
        let metadata = repo.operation().unwrap();
        let metadata_bytes = operation_files(&fx);
        let cache = stored_files(&fx.path().join(".git/rr-cache"));
        let action = Action::Resolve {
            path: "a.txt".into(),
            picks: vec![],
            text: Some("resolved\n".into()),
            stages: Some(file.stages),
        };
        assert!(matches!(
            repo.not_kept(&action).unwrap()[0],
            oxbow_core::NotKept::ConflictState
        ));
        repo.perform(&action).unwrap();
        let entry = &repo.operation_log().unwrap()[0];
        assert!(entry.before.index.is_none());
        assert!(entry.before.operation && entry.after.operation);
        assert!(entry.after.index.is_some());
        let index = fx.git(&["ls-files", "--stage"]);
        let restore = Action::Restore {
            id: entry.id.clone(),
            after: false,
        };
        assert!(repo.perform(&restore).is_err());
        assert_eq!(fx.git(&["ls-files", "--stage"]), index);
        assert!(fx.git(&["ls-files", "-u"]).is_empty());
        assert_eq!(read(&fx, "a.txt"), "resolved\n");
        assert_eq!(read(&fx, "local.txt"), "unrelated unstaged\n");
        assert_eq!(read(&fx, "staged.txt"), "unrelated staged\n");
        assert_eq!(read(&fx, ".git/rr-cache/unrelated/sentinel"), "untouched\n");
        assert_eq!(repo.operation().unwrap().unwrap().kind, metadata.unwrap().kind);
        assert_eq!(operation_files(&fx), metadata_bytes);
        assert_eq!(stored_files(&fx.path().join(".git/rr-cache")), cache);
        assert!(repo.compare_snapshot(&entry.id, false).is_ok());
        let saved = fx.path().join("recovered-copy.txt");
        repo.save_file_at(&entry.before.worktree, "a.txt", &saved).unwrap();
        assert!(!std::fs::read(saved).unwrap().is_empty());
        assert_eq!(read(&fx, "a.txt"), "resolved\n");
        assert_eq!(fx.git(&["ls-files", "--stage"]), index);
    }
}

#[test]
fn external_git_add_invalidates_resolve_and_mergetool_requests() {
    let mut fx = diverged();
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    let file = repo.conflict_file("a.txt").unwrap();
    fx.write("a.txt", "external result\n");
    fx.git(&["add", "a.txt"]);
    let action = Action::Resolve {
        path: "a.txt".into(),
        picks: vec![],
        text: Some("old draft\n".into()),
        stages: Some(file.stages.clone()),
    };
    assert!(repo.perform(&action).is_err());
    assert!(repo.open_merge_tool_checked("a.txt", &file.stages).is_err());
    assert_eq!(read(&fx, "a.txt"), "external result\n");
    assert!(fx.git(&["ls-files", "-u"]).is_empty());
}

#[test]
fn failed_mergetool_restores_the_prelaunch_file_and_a_stale_request_never_launches() {
    let mut fx = diverged();
    fx.git(&["config", "merge.tool", "partial"]);
    fx.git(&[
        "config",
        "mergetool.partial.cmd",
        "printf 'partial result\\n' > \"$MERGED\"; exit 1",
    ]);
    fx.git(&["config", "mergetool.partial.trustExitCode", "true"]);
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    fx.write("a.txt", "prelaunch partial result\n");
    let before = repo.conflict_file("a.txt").unwrap();
    assert!(!repo.open_merge_tool_checked("a.txt", &before.stages).unwrap());
    let file = repo.conflict_file("a.txt").unwrap();
    assert_eq!(file.worktree.as_deref(), Some("prelaunch partial result\n"));
    fx.write("a.txt", "external edit\n");
    assert!(repo.open_merge_tool_checked("a.txt", &file.stages).is_err());
    assert_eq!(read(&fx, "a.txt"), "external edit\n");
}

#[test]
fn finishing_the_merge_does_not_make_resolved_operation_snapshots_restorable() {
    let fx = diverged();
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    let file = repo.conflict_file("a.txt").unwrap();
    repo.perform(&Action::Resolve {
        path: "a.txt".into(),
        picks: vec![],
        text: Some("resolved\n".into()),
        stages: Some(file.stages),
    })
    .unwrap();
    let resolve = repo.operation_log().unwrap()[0].clone();
    repo.perform(&Action::Continue {
        secret_approval: None,
        message: None,
    })
    .unwrap();
    assert!(repo.operation().unwrap().is_none());
    let finish = repo.operation_log().unwrap()[0].clone();
    let head = repo.head().unwrap().commit;
    for (entry, after) in [(&resolve, false), (&resolve, true), (&finish, false)] {
        assert!(repo.plan_restore(&entry.id, after).is_err());
        assert!(
            repo.perform(&Action::Restore {
                id: entry.id.clone(),
                after
            })
            .is_err()
        );
        assert_eq!(repo.head().unwrap().commit, head);
        assert_eq!(read(&fx, "a.txt"), "resolved\n");
        assert!(repo.compare_snapshot(&entry.id, after).is_ok());
    }
}

#[test]
fn working_resolution_uses_literal_paths_and_keeps_other_conflicts_and_edits() {
    let mut fx = Fixture::new();
    let path = ":(glob)*?[name].txt";
    fx.commit(path, "base\n", "Root");
    fx.commit("other.txt", "base\n", "Other root");
    fx.commit("unrelated.txt", "base\n", "Unrelated root");
    fx.git(&["switch", "-qc", "feature"]);
    fx.commit(path, "theirs\n", "Theirs");
    fx.commit("other.txt", "theirs\n", "Other theirs");
    fx.git(&["switch", "-q", "main"]);
    fx.commit(path, "ours\n", "Ours");
    fx.commit("other.txt", "ours\n", "Other ours");
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    fx.write("unrelated.txt", "staged unrelated\n");
    fx.git(&["add", "unrelated.txt"]);
    fx.write("unrelated.txt", "unstaged unrelated\n");
    fx.write(path, "working result\r\n");
    let before = fx.git(&["ls-files", "-u", "--", "other.txt"]);
    let unrelated = fx.git(&["show", ":0:unrelated.txt"]);
    let file = repo.conflict_file(path).unwrap();
    repo.perform(&Action::Resolve {
        path: path.into(),
        picks: vec![],
        text: file.worktree,
        stages: Some(file.stages),
    })
    .unwrap();
    let entries = repo.operation_log().unwrap();
    assert_eq!(entries[0].title, format!("Resolve {path}"));
    assert!(entries[0].before.index.is_none() && entries[0].after.index.is_none());
    assert!(repo.plan_restore(&entries[0].id, false).is_err());
    assert_eq!(read(&fx, path), "working result\r\n");
    assert_eq!(fx.git(&["ls-files", "-u", "--", "other.txt"]), before);
    assert_eq!(fx.git(&["show", ":0:unrelated.txt"]), unrelated);
    assert_eq!(read(&fx, "unrelated.txt"), "unstaged unrelated\n");
}

#[test]
fn external_binary_results_and_deletions_are_staged_without_overwriting_and_go_stale() {
    for delete in [false, true] {
        let mut fx = Fixture::new();
        fx.commit("a.bin", "\0base", "Root");
        fx.git(&["switch", "-qc", "feature"]);
        fx.commit("a.bin", "\0theirs", "Theirs");
        fx.git(&["switch", "-q", "main"]);
        fx.commit("a.bin", "\0ours", "Ours");
        let repo = Repo::open(fx.path()).unwrap();
        repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
        let stale = Action::ResolveWorking {
            path: "a.bin".into(),
            stages: repo.conflict_file("a.bin").unwrap().stages,
        };
        if delete {
            std::fs::remove_file(fx.path().join("a.bin")).unwrap();
        } else {
            fx.write("a.bin", "\0external\r\nexact\n");
        }
        let index = fx.git(&["ls-files", "--stage"]);
        assert!(repo.plan(&stale).is_err());
        assert!(repo.perform(&stale).is_err());
        assert_eq!(fx.git(&["ls-files", "--stage"]), index);
        let shown = repo.conflict_file("a.bin").unwrap();
        assert!(shown.worktree.is_none());
        let action = Action::ResolveWorking {
            path: "a.bin".into(),
            stages: shown.stages,
        };
        assert!(matches!(
            repo.not_kept(&action).unwrap()[0],
            oxbow_core::NotKept::ConflictState
        ));
        repo.perform(&action).unwrap();
        assert!(fx.git(&["ls-files", "-u"]).is_empty());
        if delete {
            assert!(!fx.path().join("a.bin").exists());
        } else {
            assert_eq!(
                std::fs::read(fx.path().join("a.bin")).unwrap(),
                b"\0external\r\nexact\n"
            );
        }
        assert!(repo.plan_restore(&repo.operation_log().unwrap()[0].id, false).is_err());
    }
}

#[test]
fn base_is_unavailable_for_add_add_and_does_not_change_the_index() {
    let mut fx = Fixture::new();
    fx.commit("root", "common", "Root");
    fx.git(&["switch", "-q", "-c", "feature"]);
    fx.commit("a", "new", "Incoming");
    fx.git(&["switch", "-q", "main"]);
    fx.commit("a", "different", "Current");
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    let file = repo.conflict_file("a").unwrap();
    let stages = fx.git(&["ls-files", "-u"]);
    assert!(!file.base);
    assert!(
        repo.conflict_review("a", &file.stages, None, &[], Some("draft"))
            .is_err()
    );
    assert!(
        repo.conflict_review("a", &file.stages, Some(ConflictSide::Ours), &[], Some("draft"))
            .is_ok()
    );
    assert!(repo.conflict_comparison("a", &file.stages, ConflictSide::Ours).is_err());
    assert!(repo.conflict_revisions("a", &file.stages).unwrap()[0].is_none());
    repo.perform(&Action::Resolve {
        path: "a".into(),
        picks: vec![Pick::Base.into()],
        text: None,
        stages: Some(file.stages),
    })
    .unwrap_err();
    assert_eq!(fx.git(&["ls-files", "-u"]), stages);
}

#[test]
fn review_distinguishes_an_empty_file_from_a_deletion_in_both_directions() {
    let mut fx = Fixture::new();
    fx.commit("a", "base\n", "Root");
    fx.commit("b", "", "Empty ancestor");
    fx.git(&["switch", "-q", "-c", "feature"]);
    fx.git(&["rm", "a", "b"]);
    fx.git(&["commit", "-qm", "Remove"]);
    fx.git(&["switch", "-q", "main"]);
    fx.commit("a", "", "Empty");
    fx.commit("b", "new\n", "Fill");
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    let file = repo.conflict_file("a").unwrap();
    let index = fx.git(&["ls-files", "-u"]);
    for (side, pick, before, after) in [
        (ConflictSide::Ours, Pick::Theirs, true, false),
        (ConflictSide::Theirs, Pick::Ours, false, true),
        (ConflictSide::Ours, Pick::Ours, true, true),
        (ConflictSide::Theirs, Pick::Theirs, false, false),
    ] {
        let diff = repo
            .conflict_review("a", &file.stages, Some(side), &[pick.into()], None)
            .unwrap();
        assert_eq!(
            serde_json::to_value(diff).unwrap(),
            serde_json::json!({ "beforeExists": before, "afterExists": after, "hunks": [] })
        );
    }
    let b = repo.conflict_file("b").unwrap();
    let removed = repo.conflict_comparison("b", &b.stages, ConflictSide::Theirs).unwrap();
    assert!(removed.before_exists && !removed.after_exists && removed.hunks.is_empty());
    assert_eq!(fx.git(&["ls-files", "-u"]), index);
    assert_eq!(read(&fx, "a"), "");
}

#[test]
fn base_restores_a_modified_deleted_file_byte_for_byte() {
    let mut fx = Fixture::new();
    fx.commit("a", "old\r\ncontent", "Root");
    fx.git(&["switch", "-q", "-c", "feature"]);
    fx.git(&["rm", "a"]);
    fx.git(&["commit", "-qm", "Remove"]);
    fx.git(&["switch", "-q", "main"]);
    fx.commit("a", "different\n", "Current");
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&merge("feature", MergeMethod::Merge, None)).unwrap_err();
    let file = repo.conflict_file("a").unwrap();
    assert!(repo.conflict_revisions("a", &file.stages).unwrap()[2].is_none());
    let original = fx.git(&["rev-parse", ":1:a"]);
    let deletion = repo
        .conflict_review(
            "a",
            &file.stages,
            Some(ConflictSide::Ours),
            &[Pick::Theirs.into()],
            None,
        )
        .unwrap();
    assert!(deletion.before_exists && !deletion.after_exists);
    assert_eq!(deletion.hunks[0].new_lines, 0);
    assert!(
        repo.conflict_review("a", &file.stages, None, &[Pick::Base.into()], None)
            .unwrap()
            .hunks
            .is_empty()
    );
    repo.perform(&Action::Resolve {
        path: "a".into(),
        picks: vec![Pick::Base.into()],
        text: None,
        stages: Some(file.stages),
    })
    .unwrap();
    assert_eq!(fx.git(&["rev-parse", ":a"]), original);
}

#[test]
fn clean_squash_checks_index_before_commit() {
    let mut fx = Fixture::new();
    fx.commit("base", "base", "Root");
    fx.git(&["switch", "-c", "feature"]);
    let source = fx.commit(
        "feature.env",
        concat!("DB_PASS", "WORD=", "syntheticSample789\n"),
        "Add settings",
    );
    fx.git(&["switch", "main"]);
    let head = fx.commit("other", "other", "Unrelated work");
    let repo = Repo::open(fx.path()).unwrap();
    let result = repo.perform(&merge("feature", MergeMethod::Squash, Some("#123 demo")));
    assert!(matches!(result, Err(oxbow_core::Error::Secrets(_))), "{result:?}");
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "feature.env");
    let op = repo.operation().unwrap().unwrap();
    assert_eq!(op.kind, OperationKind::Squash);
    assert_eq!(op.message.as_deref(), Some("#123 demo"));
    assert!(
        std::fs::read_to_string(fx.path().join(".git/OXBOW_SQUASH_SOURCE"))
            .unwrap()
            .lines()
            .any(|id| id == source)
    );
    fx.write("feature.env", "region=demo\n");
    fx.git(&["add", "feature.env"]);
    repo.perform(&Action::Continue {
        secret_approval: None,
        message: None,
    })
    .unwrap();
    assert_eq!(fx.git(&["log", "-1", "--format=%s"]), "#123 demo");
    assert_eq!(fx.git(&["show", "HEAD:feature.env"]), "region=demo");
}

#[test]
fn continue_checks_resolved_index() {
    for kind in [MergeMethod::Merge, MergeMethod::Squash] {
        let mut fx = diverged();
        let head = fx.git(&["rev-parse", "HEAD"]);
        let repo = Repo::open(fx.path()).unwrap();
        repo.perform(&merge("feature", kind, Some("Resolve"))).unwrap_err();
        fx.write("a.txt", concat!("DB_PASS", "WORD=", "syntheticSample789\n"));
        fx.git(&["add", "a.txt"]);
        let before = operation_files(&fx);
        let action = Action::Continue {
            secret_approval: None,
            message: None,
        };
        let result = repo.perform(&action);
        assert!(matches!(result, Err(oxbow_core::Error::Secrets(_))), "{result:?}");
        assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
        assert_eq!(operation_files(&fx), before);
        fx.write("a.txt", "Resolved\n");
        fx.git(&["add", "a.txt"]);
        repo.perform(&action).unwrap();
        assert_eq!(fx.git(&["show", "HEAD:a.txt"]), "Resolved");
        assert!(repo.operation().unwrap().is_none());
    }
}
