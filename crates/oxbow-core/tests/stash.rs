mod support;

use std::sync::atomic::AtomicBool;

use oxbow_core::{Action, ActionEvent, ConflictSide, DiffContext, FileStatus, OperationKind, Repo};
use support::Fixture;

fn read(fx: &Fixture, file: &str) -> String {
    std::fs::read_to_string(fx.path().join(file)).unwrap_or_default()
}

/// A stash on `main` that changes `a.txt` and adds the untracked `new.txt`.
fn stashed() -> (Fixture, Repo) {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "one\ntwo\nthree\n", "Root");
    fx.write("a.txt", "one\nTWO stashed\nthree\n");
    fx.write("new.txt", "new\n");
    let repo = Repo::open(fx.path()).unwrap();
    let push = Action::StashPush {
        message: Some("Shout two".into()),
        untracked: true,
        paths: Vec::new(),
        staged: false,
    };
    assert_eq!(
        repo.plan(&push).unwrap().commands[0].display(),
        "git stash push --include-untracked -m 'Shout two'"
    );
    repo.perform(&push).unwrap();
    (fx, repo)
}

fn apply(repo: &Repo, pop: bool) -> Action {
    let stash = &repo.stashes().unwrap()[0];
    Action::StashApply {
        index: 0,
        id: stash.id.clone(),
        pop,
        keep_index: false,
    }
}

#[test]
fn a_stash_knows_its_branch_base_and_untracked_files() {
    let (mut fx, repo) = stashed();
    let stash = &repo.stashes().unwrap()[0];
    assert_eq!(stash.branch.as_deref(), Some("main"));
    assert_eq!(stash.title, "Shout two");
    assert_eq!(stash.base, fx.git(&["rev-parse", "HEAD"]));
    assert!(stash.untracked.is_some());
    assert_eq!(fx.git(&["status", "--porcelain"]), "");
}

#[test]
fn a_stash_commit_lists_its_untracked_files_too() {
    let (_fx, repo) = stashed();
    let id = repo.stashes().unwrap()[0].id.clone();
    let files: Vec<String> = repo
        .commit_detail(&id)
        .unwrap()
        .files
        .into_iter()
        .map(|f| f.path)
        .collect();
    assert_eq!(files, ["a.txt", "new.txt"]);
    let diff = repo.commit_diff(&id, Some("new.txt"), DiffContext::Compact).unwrap();
    assert_eq!(diff.len(), 1);
    assert_eq!(diff[0].file.additions, 1);
}

#[test]
fn a_stash_shows_the_untracked_version_of_a_path_once() {
    let mut fx = Fixture::new();
    fx.commit("example.txt", "original\n", "Root");
    fx.commit("tracked.txt", "before\n", "Add tracked file");
    fx.git(&["rm", "example.txt"]);
    fx.write("example.txt", "replacement\n");
    fx.write("tracked.txt", "after\n");
    fx.git(&["stash", "push", "-u"]);

    let repo = Repo::open(fx.path()).unwrap();
    let stash = &repo.stashes().unwrap()[0];
    let id = &stash.id;
    let cancel = AtomicBool::new(false);
    let quick = repo.commit_detail_with(id, None, &cancel).unwrap();
    let paths: Vec<_> = quick.files.iter().map(|file| file.path.as_str()).collect();
    assert_eq!(paths, ["tracked.txt", "example.txt"]);
    assert_eq!(quick.files[1].status, FileStatus::Added);

    let first = repo.commit_diff_page(id, 0, 1, DiffContext::Compact, &cancel).unwrap();
    assert_eq!(first.files, quick.files.len());
    assert_eq!(first.diffs[0].file.path, paths[0]);
    assert_eq!(first.next, Some(1));
    let next = first.next.unwrap();
    let second = repo
        .commit_diff_page(id, next, 1, DiffContext::Compact, &cancel)
        .unwrap();
    assert_eq!(second.files, first.files);
    assert_eq!(second.next, None);
    assert_eq!(second.diffs.len(), 1);
    assert_eq!(second.diffs[0].file.path, paths[1]);

    let counted = repo.commit_detail_with(id, Some(next), &cancel).unwrap();
    let replacement = &counted.files[next];
    assert_eq!(replacement.path, paths[1]);
    assert_eq!(replacement.status, FileStatus::Added);
    assert_eq!((replacement.additions, replacement.deletions), (1, 0));
    assert_eq!(repo.commit_detail(id).unwrap().files.len(), paths.len());

    let file = repo.commit_diff(id, Some(paths[1]), DiffContext::Compact).unwrap();
    let untracked = repo
        .commit_diff(
            stash.untracked.as_deref().unwrap(),
            Some(paths[1]),
            DiffContext::Compact,
        )
        .unwrap();
    for diff in [&second.diffs, &file, &untracked] {
        assert_eq!(diff.len(), 1);
        assert_eq!(diff[0].file.status, FileStatus::Added);
        assert_eq!(diff[0].hunks[0].lines[0].text, "replacement");
    }
}

#[test]
fn apply_keeps_the_stash_and_pop_deletes_it() {
    let (fx, repo) = stashed();
    repo.perform(&apply(&repo, false)).unwrap();
    assert_eq!(read(&fx, "a.txt"), "one\nTWO stashed\nthree\n");
    assert_eq!(read(&fx, "new.txt"), "new\n");
    assert_eq!(repo.stashes().unwrap().len(), 1);

    let (fx, repo) = stashed();
    repo.perform(&apply(&repo, true)).unwrap();
    assert_eq!(read(&fx, "a.txt"), "one\nTWO stashed\nthree\n");
    assert!(repo.stashes().unwrap().is_empty());
}

#[test]
fn a_dropped_stash_can_be_put_back() {
    let (_fx, repo) = stashed();
    let stash = repo.stashes().unwrap()[0].clone();
    repo.perform(&Action::StashDrop {
        drop_id: Some("test-drop".into()),
        index: 0,
        id: stash.id.clone(),
    })
    .unwrap();
    assert!(repo.stashes().unwrap().is_empty());
    repo.perform(&Action::StashStore {
        drop_id: Some("test-drop".into()),
        recovery: false,
        id: stash.id.clone(),
        message: stash.message.clone(),
    })
    .unwrap();
    let back = &repo.stashes().unwrap()[0];
    assert_eq!(
        (back.id.as_str(), back.title.as_str()),
        (stash.id.as_str(), "Shout two")
    );
}

#[test]
fn put_back_restores_one_occurrence_and_rejects_replay_under_a_new_stash() {
    for identical in [false, true] {
        let (mut fx, repo) = stashed();
        let a = repo.stashes().unwrap().remove(0);
        fx.write("a.txt", "independent");
        fx.git(&["stash", "push", "-m", "B"]);
        let message = if identical { a.message.as_str() } else { "A2" };
        fx.git(&["stash", "store", "-m", message, &a.id]);
        let before = repo.stashes().unwrap();
        let token = Some("duplicate".into());
        repo.perform(&Action::StashDrop {
            drop_id: token.clone(),
            index: 0,
            id: a.id.clone(),
        })
        .unwrap();
        let put = Action::StashStore {
            drop_id: token,
            recovery: false,
            id: a.id.clone(),
            message: message.into(),
        };
        assert_eq!(repo.stashes().unwrap().len(), 2);
        repo.perform(&put).unwrap();
        assert_eq!(repo.stashes().unwrap(), before);
        fx.write("a.txt", "new stash");
        fx.git(&["stash", "push", "-m", "B"]);
        let after = repo.stashes().unwrap();
        assert!(repo.perform(&put).is_err());
        assert_eq!(repo.stashes().unwrap(), after);
    }
}

#[test]
fn external_return_after_preview_does_not_duplicate_a_stash() {
    let (mut fx, repo) = stashed();
    let a = repo.stashes().unwrap().remove(0);
    let token = Some("one".into());
    repo.perform(&Action::StashDrop {
        drop_id: token.clone(),
        index: 0,
        id: a.id.clone(),
    })
    .unwrap();
    let put = Action::StashStore {
        drop_id: token,
        recovery: false,
        id: a.id.clone(),
        message: a.message.clone(),
    };
    repo.plan(&put).unwrap();
    fx.git(&["stash", "store", "-m", &a.message, &a.id]);
    fx.write("a.txt", "independent");
    fx.git(&["stash", "push", "-m", "B"]);
    let after = repo.stashes().unwrap();
    assert!(repo.perform(&put).is_err());
    assert_eq!(repo.stashes().unwrap(), after);
}

#[test]
fn an_action_on_a_stash_that_moved_is_refused() {
    let (fx, repo) = stashed();
    let old = repo.stashes().unwrap()[0].id.clone();
    fx.write("a.txt", "another\n");
    repo.perform(&Action::StashPush {
        message: None,
        untracked: false,
        paths: Vec::new(),
        staged: false,
    })
    .unwrap();
    // stash@{0} is the new one now.
    let drop = Action::StashDrop {
        drop_id: Some("test-drop".into()),
        index: 0,
        id: old,
    };
    assert!(repo.perform(&drop).is_err());
    assert_eq!(repo.stashes().unwrap().len(), 2);
}

#[test]
fn the_check_predicts_conflicts_and_files_in_the_way() {
    let (mut fx, repo) = stashed();
    let stash = repo.stashes().unwrap()[0].clone();
    let check = repo.stash_check(0, &stash.id).unwrap();
    assert_eq!(check.conflicts, Some(vec![]));
    assert!(check.in_the_way.is_empty());

    fx.commit("a.txt", "one\n2 committed\nthree\n", "Number two");
    fx.write("new.txt", "mine\n");
    let before = fx.git(&["count-objects", "-v"]);
    let check = repo.stash_check(0, &stash.id).unwrap();
    assert_eq!(fx.git(&["count-objects", "-v"]), before);
    assert_eq!(check.conflicts, Some(vec!["a.txt".to_owned()]));
    assert_eq!(check.in_the_way, ["new.txt"]);
}

#[test]
fn checking_many_stashed_paths_only_reports_collisions() {
    let mut fx = Fixture::new();
    fx.commit("base.txt", "base\n", "Root");
    for i in 0..256 {
        fx.write(&format!("f{i}.txt"), "tracked\n");
    }
    fx.git(&["add", "."]);
    for i in 0..256 {
        fx.write(&format!("u{i}.txt"), "untracked\n");
    }
    fx.git(&["stash", "push", "-u"]);
    fx.write("f42.txt", "local\n");
    fx.git(&["add", "f42.txt"]);
    fx.write("u180.txt", "local\n");
    let repo = Repo::open(fx.path()).unwrap();
    let stash = repo.stashes().unwrap()[0].clone();
    assert_eq!(
        repo.stash_check(0, &stash.id).unwrap().in_the_way,
        ["f42.txt", "u180.txt"]
    );
}

#[test]
fn a_pop_that_conflicts_is_resolved_and_finished() {
    let (mut fx, repo) = stashed();
    fx.commit("a.txt", "one\n2 committed\nthree\n", "Number two");
    // Staged before the pop: finishing must leave it staged.
    fx.write("mine.txt", "my own work\n");
    fx.git(&["add", "mine.txt"]);
    repo.perform(&apply(&repo, true)).unwrap_err();

    let op = repo.operation().unwrap().expect("an apply in progress");
    assert_eq!(op.kind, OperationKind::StashApply);
    assert_eq!(op.conflicted, 1);
    assert_eq!(
        (op.ours_label.as_str(), op.theirs_label.as_str()),
        ("main", "stash@{0}")
    );
    assert_eq!(op.message.as_deref(), Some("Shout two"));

    repo.perform(&Action::TakeFile {
        path: "a.txt".into(),
        side: ConflictSide::Theirs,
        stages: repo.conflict_file("a.txt").unwrap().stages,
    })
    .unwrap();
    let finish = repo
        .plan(&Action::Continue {
            secret_approval: None,
            message: None,
        })
        .unwrap();
    let shown: Vec<String> = finish.commands.iter().map(|c| c.display()).collect();
    assert_eq!(
        shown,
        ["git reset --quiet -- a.txt", "git stash drop --quiet stash@{0}"]
    );
    repo.perform(&Action::Continue {
        secret_approval: None,
        message: None,
    })
    .unwrap();

    assert!(repo.operation().unwrap().is_none());
    assert!(repo.stashes().unwrap().is_empty());
    assert_eq!(read(&fx, "a.txt"), "one\nTWO stashed\nthree\n");
    assert_eq!(read(&fx, "new.txt"), "new\n");
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "mine.txt");
}

#[test]
fn undo_apply_takes_back_only_what_the_stash_brought() {
    let (mut fx, repo) = stashed();
    fx.commit("a.txt", "one\n2 committed\nthree\n", "Number two");
    fx.write("mine.txt", "my own work\n");
    fx.git(&["add", "mine.txt"]);
    repo.perform(&apply(&repo, false)).unwrap_err();
    assert_eq!(repo.operation().unwrap().unwrap().kind, OperationKind::StashApply);

    repo.perform(&Action::Abort).unwrap();
    assert!(repo.operation().unwrap().is_none());
    assert_eq!(read(&fx, "a.txt"), "one\n2 committed\nthree\n");
    assert!(!fx.path().join("new.txt").exists());
    assert_eq!(read(&fx, "mine.txt"), "my own work\n");
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "mine.txt");
    assert_eq!(repo.stashes().unwrap().len(), 1);
}

#[test]
fn a_stash_becomes_a_branch() {
    let (mut fx, repo) = stashed();
    fx.commit("a.txt", "one\n2 committed\nthree\n", "Number two");
    let stash = repo.stashes().unwrap()[0].clone();
    repo.perform(&Action::StashBranch {
        index: 0,
        id: stash.id,
        name: "shout".into(),
    })
    .unwrap();
    assert_eq!(fx.git(&["branch", "--show-current"]), "shout");
    assert_eq!(read(&fx, "a.txt"), "one\nTWO stashed\nthree\n");
    assert!(repo.stashes().unwrap().is_empty());
}

#[test]
fn undo_apply_keeps_an_untracked_file_that_was_there_before() {
    let (mut fx, repo) = stashed();
    fx.commit("a.txt", "one\n2 committed\nthree\n", "Number two");
    // Made after the check before the apply, so git does not restore over it.
    fx.write("new.txt", "my own new.txt\n");
    let err = repo.perform(&apply(&repo, false)).unwrap_err();
    assert!(err.to_string().contains("already exists"), "{err}");
    assert_eq!(repo.operation().unwrap().unwrap().kind, OperationKind::StashApply);

    let undo = repo.plan(&Action::Abort).unwrap();
    assert!(undo.commands.iter().all(|c| !c.display().contains("clean")), "{undo:?}");
    repo.perform(&Action::Abort).unwrap();
    assert!(repo.operation().unwrap().is_none());
    assert_eq!(read(&fx, "a.txt"), "one\n2 committed\nthree\n");
    assert_eq!(read(&fx, "new.txt"), "my own new.txt\n");
}

#[test]
fn undo_apply_keeps_an_untracked_file_made_just_before_git_ran() {
    let (mut fx, repo) = stashed();
    fx.commit("a.txt", "one\n2 committed\nthree\n", "Number two");
    // An editor saves new.txt after Oxbow looked and before git restores the stash's files.
    let path = fx.path().join("new.txt");
    let mut on_event = |event: ActionEvent| {
        if matches!(event, ActionEvent::Command { .. }) && !path.exists() {
            std::fs::write(&path, "my own new.txt\n").unwrap();
        }
    };
    let err = repo
        .perform_with(
            &apply(&repo, false),
            &mut on_event,
            &std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        )
        .unwrap_err();
    assert!(err.to_string().contains("already exists"), "{err}");

    repo.perform(&Action::Abort).unwrap();
    assert!(repo.operation().unwrap().is_none());
    assert_eq!(read(&fx, "a.txt"), "one\n2 committed\nthree\n");
    assert_eq!(read(&fx, "new.txt"), "my own new.txt\n");
}

#[test]
fn undo_apply_works_for_a_stash_without_untracked_files() {
    for pop in [false, true] {
        let mut fx = Fixture::new();
        fx.commit("a.txt", "one\ntwo\nthree\n", "Root");
        fx.write("a.txt", "one\nTWO stashed\nthree\n");
        let repo = Repo::open(fx.path()).unwrap();
        repo.perform(&Action::StashPush {
            message: None,
            untracked: false,
            paths: Vec::new(),
            staged: false,
        })
        .unwrap();
        fx.commit("a.txt", "one\n2 committed\nthree\n", "Number two");
        repo.perform(&apply(&repo, pop)).unwrap_err();

        repo.perform(&Action::Abort).unwrap();
        assert!(repo.operation().unwrap().is_none());
        assert_eq!(read(&fx, "a.txt"), "one\n2 committed\nthree\n");
        assert_eq!(repo.stashes().unwrap().len(), 1);
    }
}

#[test]
fn undo_apply_keeps_a_restored_file_edited_after_the_plan_was_made() {
    let (mut fx, repo) = stashed();
    fx.commit("a.txt", "one\n2 committed\nthree\n", "Number two");
    repo.perform(&apply(&repo, false)).unwrap_err();
    assert_eq!(read(&fx, "new.txt"), "new\n");

    // The sheet lists new.txt for removal; then an editor saves it before Undo is pressed.
    let plan = repo.plan(&Action::Abort).unwrap();
    assert!(
        plan.commands[0]
            .before
            .as_deref()
            .unwrap_or_default()
            .contains("new.txt"),
        "{plan:?}"
    );
    fx.write("new.txt", "edit saved after the plan\n");
    // And another edit lands while git runs.
    let path = fx.path().join("other.txt");
    let mut on_event = |event: ActionEvent| {
        if matches!(event, ActionEvent::Command { .. }) && !path.exists() {
            std::fs::write(&path, "x\n").unwrap();
        }
    };
    repo.perform_with(
        &Action::Abort,
        &mut on_event,
        &std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
    )
    .unwrap();
    assert!(repo.operation().unwrap().is_none());
    assert_eq!(read(&fx, "new.txt"), "edit saved after the plan\n");
    assert_eq!(read(&fx, "a.txt"), "one\n2 committed\nthree\n");
}

/// Every file under `.git/oxbow/removed`, with its content.
fn removed(fx: &Fixture) -> Vec<String> {
    fn walk(dir: &std::path::Path, out: &mut Vec<String>) {
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            if entry.path().is_dir() {
                walk(&entry.path(), out);
            } else {
                out.push(std::fs::read_to_string(entry.path()).unwrap());
            }
        }
    }
    let mut out = Vec::new();
    walk(&fx.path().join(".git/oxbow/removed"), &mut out);
    out.sort();
    out
}

#[test]
fn undo_apply_moves_restored_files_aside_and_keeps_writes_through_an_open_file() {
    use std::io::Write;
    let (mut fx, repo) = stashed();
    fx.commit("a.txt", "one\n2 committed\nthree\n", "Number two");
    repo.perform(&apply(&repo, false)).unwrap_err();
    // An editor has new.txt open and writes to it after the undo moved it.
    let mut open = std::fs::OpenOptions::new()
        .append(true)
        .open(fx.path().join("new.txt"))
        .unwrap();

    repo.perform(&Action::Abort).unwrap();
    assert!(!fx.path().join("new.txt").exists());
    open.write_all(b"edit through the open file\n").unwrap();
    drop(open);
    assert_eq!(removed(&fx), ["new\nedit through the open file\n"]);
}

#[test]
fn each_undo_keeps_its_own_copies() {
    let (mut fx, repo) = stashed();
    fx.commit("a.txt", "one\n2 committed\nthree\n", "Number two");
    for _ in 0..2 {
        repo.perform(&apply(&repo, false)).unwrap_err();
        repo.perform(&Action::Abort).unwrap();
    }
    assert_eq!(removed(&fx), ["new\n", "new\n"]);
    assert_eq!(repo.stashes().unwrap().len(), 1);
}

/// Ten lines, `n1` … `n10`, so changes at the top and the bottom are two hunks.
const TEN: &str = "n1\nn2\nn3\nn4\nn5\nn6\nn7\nn8\nn9\nn10\n";

#[test]
fn stash_staged_keeps_what_is_not_staged() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", TEN, "Root");
    fx.commit("c.txt", "c\n", "Second");
    fx.write("a.txt", &TEN.replace("n1\n", "N1 staged\n"));
    fx.write("b.txt", "new and staged\n");
    fx.git(&["add", "a.txt", "b.txt"]);
    fx.write(
        "a.txt",
        &TEN.replace("n1\n", "N1 staged\n").replace("n10\n", "N10 not staged\n"),
    );
    fx.write("c.txt", "c not staged\n");
    let repo = Repo::open(fx.path()).unwrap();

    let push = Action::StashPush {
        message: Some("Staged bits".into()),
        untracked: true,
        paths: Vec::new(),
        staged: true,
    };
    let plan = repo.plan(&push).unwrap();
    assert_eq!(plan.commands[0].display(), "git stash push --staged -m 'Staged bits'");
    repo.perform(&push).unwrap();

    assert_eq!(repo.stashes().unwrap()[0].title, "Staged bits");
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "", "nothing is staged");
    assert_eq!(read(&fx, "a.txt"), TEN.replace("n10\n", "N10 not staged\n"));
    assert_eq!(read(&fx, "c.txt"), "c not staged\n");
    assert!(!fx.path().join("b.txt").exists());
    let stashed = fx.git(&["stash", "show", "--name-only", "stash@{0}"]);
    assert_eq!(stashed, "a.txt\nb.txt");
    assert!(!fx.git(&["stash", "show", "-p", "stash@{0}"]).contains("N10"));
}

#[test]
fn a_hunk_goes_into_a_stash_and_out_of_the_file() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", TEN, "Root");
    let edited = TEN.replace("n1\n", "N1 top\n").replace("n10\n", "N10 bottom\n");
    fx.write("a.txt", &edited);
    let repo = Repo::open(fx.path()).unwrap();
    let diff = repo.working_diff("a.txt", oxbow_core::Side::Unstaged, false).unwrap();
    assert_eq!(diff.hunks.len(), 2);
    let top = &diff.hunks[0];
    let action = Action::StashHunk {
        path: "a.txt".into(),
        header: top.header.clone(),
        check: top.check.clone(),
        lines: None,
        message: None,
    };
    let shown: Vec<String> = repo
        .plan(&action)
        .unwrap()
        .commands
        .iter()
        .map(|c| c.display())
        .collect();
    assert_eq!(shown.len(), 2, "{shown:?}");
    assert!(shown[0].starts_with("git stash store -m 'WIP on main: "), "{shown:?}");
    assert!(
        shown[0].ends_with(" Root'") || shown[0].contains(" Root' "),
        "{shown:?}"
    );
    assert_eq!(shown[1], "git apply --reverse -");
    repo.perform(&action).unwrap();

    assert_eq!(read(&fx, "a.txt"), TEN.replace("n10\n", "N10 bottom\n"));
    let stash = &repo.stashes().unwrap()[0];
    assert_eq!(stash.branch.as_deref(), Some("main"));
    assert_eq!(stash.base, fx.git(&["rev-parse", "HEAD"]));
    let patch = fx.git(&["stash", "show", "-p", "stash@{0}"]);
    assert!(patch.contains("+N1 top") && !patch.contains("N10"), "{patch}");

    // It comes back like any stash; git wants the file it changes without other edits.
    fx.git(&["checkout", "--", "a.txt"]);
    repo.perform(&apply(&repo, true)).unwrap();
    assert_eq!(read(&fx, "a.txt"), TEN.replace("n1\n", "N1 top\n"));
    assert!(repo.stashes().unwrap().is_empty());
}

#[test]
fn picked_lines_go_into_a_stash_and_staged_changes_stay() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", TEN, "Root");
    // n1 is staged; n9 and n10 changed in the file, one hunk, of which only n10 is picked.
    fx.write("a.txt", &TEN.replace("n1\n", "N1 staged\n"));
    fx.git(&["add", "a.txt"]);
    let edited = TEN
        .replace("n1\n", "N1 staged\n")
        .replace("n9\n", "N9 stays\n")
        .replace("n10\n", "N10 picked\n");
    fx.write("a.txt", &edited);
    let repo = Repo::open(fx.path()).unwrap();
    let diff = repo.working_diff("a.txt", oxbow_core::Side::Unstaged, false).unwrap();
    assert_eq!(diff.hunks.len(), 1);
    let hunk = &diff.hunks[0];
    let picked: Vec<usize> = hunk
        .lines
        .iter()
        .enumerate()
        .filter(|(_, l)| l.text.contains("10") && l.kind != oxbow_core::LineKind::Context)
        .map(|(i, _)| i)
        .collect();
    assert_eq!(picked.len(), 2, "n10 and N10 picked");
    repo.perform(&Action::StashHunk {
        path: "a.txt".into(),
        header: hunk.header.clone(),
        check: hunk.check.clone(),
        lines: Some(picked),
        message: Some("Bottom line".into()),
    })
    .unwrap();

    assert_eq!(read(&fx, "a.txt"), edited.replace("N10 picked\n", "n10\n"));
    assert_eq!(
        fx.git(&["show", ":a.txt"]) + "\n",
        TEN.replace("n1\n", "N1 staged\n"),
        "the staged change stays staged"
    );
    let stash = &repo.stashes().unwrap()[0];
    assert_eq!(stash.title, "Bottom line");
    let patch = fx.git(&["stash", "show", "-p", "stash@{0}"]);
    assert!(patch.contains("+N10 picked"), "{patch}");
    assert!(!patch.contains("N9") && !patch.contains("N1 staged"), "{patch}");
    // Nothing of it is staged in the stash: --index brings back no staged lines.
    assert_eq!(fx.git(&["diff", "stash@{0}^1", "stash@{0}^2"]), "");
}

#[test]
fn stashing_lines_is_undone_whole() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", TEN, "Root");
    let edited = TEN.replace("n5\n", "N5\n");
    fx.write("a.txt", &edited);
    let repo = Repo::open(fx.path()).unwrap();
    let diff = repo.working_diff("a.txt", oxbow_core::Side::Unstaged, false).unwrap();
    let hunk = &diff.hunks[0];
    repo.perform(&Action::StashHunk {
        path: "a.txt".into(),
        header: hunk.header.clone(),
        check: hunk.check.clone(),
        lines: None,
        message: Some("Five".into()),
    })
    .unwrap();
    assert_eq!(read(&fx, "a.txt"), TEN);
    assert_eq!(repo.stashes().unwrap().len(), 1);

    let log = repo.operation_log().unwrap();
    assert_eq!(log[0].kind, "stash");
    repo.perform(&Action::Restore {
        id: log[0].id.clone(),
        after: false,
    })
    .unwrap();
    assert_eq!(read(&fx, "a.txt"), edited);
    assert!(repo.stashes().unwrap().is_empty());
}

#[test]
fn a_hunk_that_changed_since_it_was_shown_is_refused() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", TEN, "Root");
    fx.write("a.txt", &TEN.replace("n5\n", "N5\n"));
    let repo = Repo::open(fx.path()).unwrap();
    let diff = repo.working_diff("a.txt", oxbow_core::Side::Unstaged, false).unwrap();
    let hunk = diff.hunks[0].clone();
    fx.write("a.txt", &TEN.replace("n5\n", "N5 again\n"));
    let err = repo
        .perform(&Action::StashHunk {
            path: "a.txt".into(),
            header: hunk.header,
            check: hunk.check,
            lines: None,
            message: None,
        })
        .unwrap_err();
    assert!(err.to_string().contains("changed since it was shown"), "{err}");
    assert!(repo.stashes().unwrap().is_empty());
    assert_eq!(read(&fx, "a.txt"), TEN.replace("n5\n", "N5 again\n"));
}

#[test]
fn lines_next_to_staged_changes_are_refused_with_the_way_out() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", TEN, "Root");
    fx.write("a.txt", &TEN.replace("n5\n", "N5 staged\n"));
    fx.git(&["add", "a.txt"]);
    let edited = TEN.replace("n5\n", "N5 staged\n").replace("n6\n", "N6\n");
    fx.write("a.txt", &edited);
    let repo = Repo::open(fx.path()).unwrap();
    let diff = repo.working_diff("a.txt", oxbow_core::Side::Unstaged, false).unwrap();
    let hunk = &diff.hunks[0];
    let err = repo
        .perform(&Action::StashHunk {
            path: "a.txt".into(),
            header: hunk.header.clone(),
            check: hunk.check.clone(),
            lines: None,
            message: None,
        })
        .unwrap_err();
    assert!(err.to_string().contains("next to staged changes"), "{err}");
    assert!(repo.stashes().unwrap().is_empty());
    assert_eq!(read(&fx, "a.txt"), edited);
    assert!(
        repo.operation_log().unwrap().is_empty(),
        "no failed step in the Operation Log"
    );
}

#[test]
fn stashing_picked_lines_preserves_missing_final_newlines() {
    for edited in ["A\nb\nc", "A\nb\nC"] {
        let mut fx = Fixture::new();
        fx.commit("eof.txt", "a\nb\nc", "Root");
        fx.write("eof.txt", edited);
        let repo = Repo::open(fx.path()).unwrap();
        let hunk = repo
            .working_diff("eof.txt", oxbow_core::Side::Unstaged, false)
            .unwrap()
            .hunks
            .remove(0);
        let picked = hunk
            .lines
            .iter()
            .enumerate()
            .filter(|(_, line)| line.kind != oxbow_core::LineKind::Context && line.text.eq_ignore_ascii_case("a"))
            .map(|(i, _)| i)
            .collect();
        repo.perform(&Action::StashHunk {
            path: "eof.txt".into(),
            header: hunk.header,
            check: hunk.check,
            lines: Some(picked),
            message: Some("First line".into()),
        })
        .unwrap();
        assert_eq!(
            std::fs::read(fx.path().join("eof.txt")).unwrap(),
            edited.replacen('A', "a", 1).as_bytes()
        );
        for (object, expected) in [(":eof.txt", "a\nb\nc"), ("stash@{0}:eof.txt", "A\nb\nc")] {
            let output = std::process::Command::new("git")
                .args(["show", object])
                .current_dir(fx.path())
                .output()
                .unwrap();
            assert!(output.status.success());
            assert_eq!(output.stdout, expected.as_bytes());
        }
    }
}

#[test]
fn stashing_only_an_added_line_after_unterminated_context_preserves_bytes() {
    for ending in ["", "\n"] {
        let mut fx = Fixture::new();
        fx.commit("eof.txt", "one\ntwo", "Root");
        fx.write("eof.txt", &format!("one\nTWO\nextra{ending}"));
        let repo = Repo::open(fx.path()).unwrap();
        let hunk = repo
            .working_diff("eof.txt", oxbow_core::Side::Unstaged, false)
            .unwrap()
            .hunks
            .remove(0);
        let picked = hunk
            .lines
            .iter()
            .enumerate()
            .filter(|(_, line)| line.kind == oxbow_core::LineKind::Added && line.text == "TWO")
            .map(|(i, _)| i)
            .collect::<Vec<_>>();
        assert_eq!(picked.len(), 1);
        repo.perform(&Action::StashHunk {
            path: "eof.txt".into(),
            header: hunk.header,
            check: hunk.check,
            lines: Some(picked),
            message: Some("Added line".into()),
        })
        .unwrap();
        assert_eq!(
            std::fs::read(fx.path().join("eof.txt")).unwrap(),
            format!("one\nextra{ending}").as_bytes()
        );
        let stashed = format!("one\ntwo\nTWO{ending}");
        for (object, expected) in [(":eof.txt", "one\ntwo"), ("stash@{0}:eof.txt", stashed.as_str())] {
            let output = std::process::Command::new("git")
                .args(["show", object])
                .current_dir(fx.path())
                .output()
                .unwrap();
            assert!(output.status.success());
            assert_eq!(output.stdout, expected.as_bytes());
        }
    }
}

#[test]
fn stashing_a_picked_removal_preserves_the_final_newline() {
    let mut fx = Fixture::new();
    fx.commit("eof.txt", "one\ntwo", "Root");
    fx.write("eof.txt", "one\nTWO\nextra\n");
    let repo = Repo::open(fx.path()).unwrap();
    let hunk = repo
        .working_diff("eof.txt", oxbow_core::Side::Unstaged, false)
        .unwrap()
        .hunks
        .remove(0);
    let picked = hunk
        .lines
        .iter()
        .position(|line| line.kind == oxbow_core::LineKind::Removed && line.text == "two")
        .unwrap();
    repo.perform(&Action::StashHunk {
        path: "eof.txt".into(),
        header: hunk.header,
        check: hunk.check,
        lines: Some(vec![picked]),
        message: None,
    })
    .unwrap();
    assert_eq!(
        std::fs::read(fx.path().join("eof.txt")).unwrap(),
        b"one\ntwo\nTWO\nextra\n"
    );
    let output = std::process::Command::new("git")
        .args(["show", "stash@{0}:eof.txt"])
        .current_dir(fx.path())
        .output()
        .unwrap();
    assert!(output.status.success());
    assert_eq!(output.stdout, b"one\n");
}

#[test]
fn picked_files_reject_a_switched_branch_even_at_the_same_commit() {
    let (mut fx, repo) = stashed();
    let id = repo.stashes().unwrap()[0].id.clone();
    let apply = picked(&repo, &id, &["a.txt"]);
    let take = Action::StashTakeVersion {
        head: repo.head().unwrap(),
        index: 0,
        id,
        path: "a.txt".into(),
    };
    repo.plan(&apply).unwrap();
    repo.plan(&take).unwrap();
    fx.git(&["switch", "-c", "elsewhere"]);
    for action in [apply, take] {
        assert!(repo.perform(&action).is_err());
        assert_eq!(fx.git(&["status", "--porcelain"]), "");
    }
}

#[test]
fn stash_edits_need_an_undoable_index_even_without_an_operation() {
    let (mut fx, repo) = stashed();
    let before = repo.stashes().unwrap();
    fx.commit("a.txt", "conflict", "Conflicting change");
    assert!(
        !std::process::Command::new("git")
            .args(["stash", "apply"])
            .current_dir(fx.path())
            .output()
            .unwrap()
            .status
            .success()
    );
    assert!(!fx.git(&["ls-files", "-u"]).is_empty());
    assert!(repo.operation().unwrap().is_none());
    let rename = Action::StashRename {
        index: 0,
        id: before[0].id.clone(),
        message: "New title".into(),
    };
    for action in [remove_files(0, &before[0].id, &["a.txt"]), rename] {
        assert_stash_blocked(&repo, &action);
    }
    assert_eq!(repo.stashes().unwrap(), before);
}

fn picked(repo: &Repo, id: &str, paths: &[&str]) -> Action {
    Action::StashApplyFiles {
        head: repo.head().unwrap(),
        index: 0,
        id: id.into(),
        paths: paths.iter().map(|p| p.to_string()).collect(),
    }
}

fn undo_last(repo: &Repo) {
    repo.perform(&Action::Restore {
        id: repo.operation_log().unwrap()[0].id.clone(),
        after: false,
    })
    .unwrap();
}

#[test]
fn picked_files_keep_the_stash_index_and_other_work_and_can_be_undone() {
    let (mut fx, repo) = stashed();
    let before = repo.stashes().unwrap();
    let id = &before[0].id;
    fx.write("other", "staged\n");
    fx.git(&["add", "other"]);
    fx.write("other", "on disk\n");
    let index = fx.git(&["write-tree"]);
    repo.perform(&picked(&repo, id, &["new.txt"])).unwrap();
    assert_eq!(read(&fx, "new.txt"), "new\n");
    assert_eq!(read(&fx, "a.txt"), "one\ntwo\nthree\n");
    undo_last(&repo);
    assert!(!fx.path().join("new.txt").exists());
    repo.perform(&picked(&repo, id, &["a.txt", "new.txt"])).unwrap();
    assert_eq!(read(&fx, "new.txt"), "new\n");
    assert_eq!(read(&fx, "a.txt"), "one\nTWO stashed\nthree\n");
    assert_eq!(read(&fx, "other"), "on disk\n");
    assert_eq!(fx.git(&["write-tree"]), index);
    assert_eq!(repo.stashes().unwrap(), before);
}

#[test]
fn picked_files_refuse_collisions_dirty_paths_and_a_moved_stash_as_one_unit() {
    let (mut fx, repo) = stashed();
    let id = &repo.stashes().unwrap()[0].id;
    for paths in [&[][..], &["."], &["a.txt", "not-here"]] {
        assert!(repo.plan(&picked(&repo, id, paths)).is_err());
    }
    let apply = picked(&repo, id, &["a.txt", "new.txt"]);
    repo.plan(&apply).unwrap();
    fx.write("new.txt", "mine");
    assert!(repo.perform(&apply).is_err());
    assert_eq!(read(&fx, "new.txt"), "mine");
    assert_eq!(read(&fx, "a.txt"), "one\ntwo\nthree\n");
    std::fs::remove_file(fx.path().join("new.txt")).unwrap();
    fx.write("a.txt", "my own edit\none\ntwo\nthree\n");
    fx.git(&["add", "a.txt"]);
    assert!(repo.perform(&apply).is_err());
    assert!(!fx.path().join("new.txt").exists());
    fx.git(&["stash", "push"]);
    assert!(repo.perform(&apply).is_err());
    assert!(repo.compare_stash_with_working_copy(0, id, None).is_err());
    let saved = fx.path().join("file.patch");
    fx.write("file.patch", "keep");
    assert!(repo.save_stash_patch(0, id, None, &saved).is_err());
    assert_eq!(read(&fx, "file.patch"), "keep");
}

#[test]
fn stash_comparison_and_patch_include_exact_tracked_and_untracked_paths() {
    let mut fx = Fixture::new();
    fx.write("old", "renamed\n");
    fx.write("deleted", "delete\n");
    fx.commit("other", "base\n", "Start");
    fx.git(&["mv", "old", "new"]);
    fx.git(&["rm", "deleted"]);
    fx.write("dir/[x]", "no newline");
    fx.write("dir/x", "neighbor");
    std::fs::write(fx.path().join("binary"), [0, 0xff, 5]).unwrap();
    fx.git(&["stash", "push", "-u"]);
    let repo = Repo::open(fx.path()).unwrap();
    let id = &repo.stashes().unwrap()[0].id;
    fx.write("other", "unrelated");
    fx.git(&["add", "other"]);
    fx.write("dir/unrelated", "do not archive");
    let index = fx.git(&["write-tree"]);
    let comparison = repo.compare_stash_with_working_copy(0, id, None).unwrap();
    let files = repo.tree_files(&comparison.from, &comparison.target_id).unwrap();
    assert_eq!(files.len(), 5);
    assert!(files.iter().any(|file| file.path == "binary" && file.binary));
    assert!(
        files
            .iter()
            .all(|file| !file.path.contains("unrelated") && file.path != "other")
    );
    let one = repo.compare_stash_with_working_copy(0, id, Some("dir/[x]")).unwrap();
    assert_eq!(one.files.len(), 1);
    assert_eq!(one.files[0].file.path, "dir/[x]");
    let dir = tempfile::tempdir().unwrap();
    let patch = dir.path().join("file.patch");
    repo.save_stash_patch(0, id, Some(&["dir/[x]".into()]), &patch).unwrap();
    fx.git(&["apply", "--check", patch.to_str().unwrap()]);
    assert!(!std::fs::read_to_string(&patch).unwrap().contains("dir/x"));
    repo.save_stash_patch(0, id, None, &patch).unwrap();
    fx.git(&["apply", patch.to_str().unwrap()]);
    assert_eq!(std::fs::read(fx.path().join("binary")).unwrap(), [0, 0xff, 5]);
    assert_eq!(read(&fx, "dir/[x]"), "no newline");
    assert_eq!(read(&fx, "new"), "renamed\n");
    assert!(!fx.path().join("old").exists());
    assert!(!fx.path().join("deleted").exists());
    assert_eq!(fx.git(&["write-tree"]), index);
    assert!(
        repo.compare_stash_with_working_copy(0, id, None)
            .unwrap()
            .files
            .is_empty()
    );
}

#[test]
fn stash_take_version_uses_the_untracked_parent_only_for_the_picked_file() {
    let (mut fx, repo) = stashed();
    fx.write("new.txt", "mine");
    let index = fx.git(&["write-tree"]);
    repo.perform(&Action::StashTakeVersion {
        head: repo.head().unwrap(),
        index: 0,
        id: repo.stashes().unwrap()[0].id.clone(),
        path: "new.txt".into(),
    })
    .unwrap();
    assert_eq!(read(&fx, "new.txt"), "new\n");
    assert_eq!(read(&fx, "a.txt"), "one\ntwo\nthree\n");
    assert_eq!(fx.git(&["write-tree"]), index);
    undo_last(&repo);
    assert_eq!(read(&fx, "new.txt"), "mine");
}

#[test]
fn rename_a_stash_preserves_order_identity_and_undo() {
    let (mut fx, repo) = stashed();
    for message in ["second", "third"] {
        fx.write("a.txt", message);
        fx.git(&["stash", "push", "-m", message]);
    }
    let before = repo.stashes().unwrap();
    for index in [1, 0, 2] {
        let rename = Action::StashRename {
            index,
            id: before[index].id.clone(),
            message: "New   title".into(),
        };
        if index == 0
            && repo
                .plan(&rename)
                .is_err_and(|e| e.to_string().contains("Update Git to a version with git reflog write"))
        {
            assert_eq!(repo.stashes().unwrap(), before);
            continue;
        }
        repo.perform(&rename).unwrap();
        let mut expected = before.clone();
        expected[index].message = "On main: New title".into();
        expected[index].title = "New title".into();
        assert_eq!(repo.stashes().unwrap(), expected);
        undo_last(&repo);
        assert_eq!(repo.stashes().unwrap(), before);
    }
}

#[test]
fn applying_a_deletion_will_not_remove_a_now_untracked_file() {
    let mut fx = Fixture::new();
    fx.commit("old", "matching content\n", "Start");
    fx.git(&["rm", "old"]);
    fx.git(&["stash", "push"]);
    fx.git(&["rm", "old"]);
    fx.git(&["commit", "-m", "Deleted upstream"]);
    fx.write("old", "matching content\n");
    let repo = Repo::open(fx.path()).unwrap();
    let action = picked(&repo, &repo.stashes().unwrap()[0].id, &["old"]);
    assert!(repo.perform(&action).is_err());
    assert_eq!(read(&fx, "old"), "matching content\n");
}

#[test]
fn rename_rechecks_every_copy_before_removing_the_old_entries() {
    let (mut fx, repo) = stashed();
    fx.write("a.txt", "second");
    fx.git(&["stash", "push", "-m", "second"]);
    let before = repo.stashes().unwrap();
    let rename = Action::StashRename {
        index: 1,
        id: before[1].id.clone(),
        message: "new title".into(),
    };
    let previous = repo.operation_log().unwrap()[0].id.clone();
    let mut changed = false;
    let result = repo.perform_with(
        &rename,
        &mut |event| {
            if let ActionEvent::Command { display } = event
                && display.starts_with("git reflog delete")
            {
                fx.write("a.txt", "concurrent");
                fx.git(&["stash", "push", "-m", "concurrent"]);
                changed = true;
            }
        },
        &Default::default(),
    );
    assert!(changed);
    assert!(result.is_err());
    let after = repo.stashes().unwrap();
    assert_eq!(after[0].title, "concurrent");
    assert_eq!(after.len(), 5);
    // A later Undo must not claim the concurrent stash as part of our failed rename.
    assert_eq!(repo.operation_log().unwrap()[0].id, previous);
    assert!(repo.plan_restore(&previous, false).is_err());
    for record in before {
        assert!(
            after
                .iter()
                .any(|entry| entry.id == record.id && entry.message == record.message)
        );
    }
}

#[test]
fn a_failed_write_mid_rename_keeps_all_original_stash_entries() {
    let (mut fx, repo) = stashed();
    fx.write("a.txt", "second");
    fx.git(&["stash", "push", "-m", "second"]);
    let before = repo.stashes().unwrap();
    let rename = Action::StashRename {
        index: 1,
        id: before[1].id.clone(),
        message: "new title".into(),
    };
    let mut stores = 0;
    let result = repo.perform_with(
        &rename,
        &mut |event| {
            if let ActionEvent::Command { display } = event
                && display.starts_with("git stash store")
            {
                stores += 1;
                if stores == 2 {
                    fx.write(
                        if fx.path().join(".git/reftable").is_dir() {
                            ".git/reftable/tables.list.lock"
                        } else {
                            ".git/refs/stash.lock"
                        },
                        "busy",
                    );
                }
            }
        },
        &Default::default(),
    );
    assert_eq!(stores, 2);
    assert!(result.is_err());
    let after = repo.stashes().unwrap();
    assert_eq!(after.len(), before.len() + 1);
    for (entry, original) in after.iter().skip(1).zip(before) {
        assert_eq!(entry.id, original.id);
        assert_eq!(entry.message, original.message);
    }
}

#[test]
fn picking_a_rename_does_not_restore_the_unchecked_replacement_at_its_source() {
    let mut fx = Fixture::new();
    fx.commit("old", "renamed\n", "Start");
    fx.git(&["mv", "old", "new"]);
    fx.write("old", "separate untracked replacement\n");
    fx.git(&["stash", "push", "-u"]);
    // Some Git versions also put the replacement in the tracked tree.
    // Keep it solely in the third parent to exercise a rename plus an untracked source.
    let saved = fx.git(&[
        "commit-tree",
        "stash^2^{tree}",
        "-p",
        "HEAD",
        "-p",
        "stash^2",
        "-p",
        "stash^3",
        "-m",
        "Rename",
    ]);
    fx.git(&["stash", "store", &saved]);
    let repo = Repo::open(fx.path()).unwrap();
    let id = &repo.stashes().unwrap()[0].id;
    let dir = tempfile::tempdir().unwrap();
    let patch = dir.path().join("rename.patch");
    repo.save_stash_patch(0, id, Some(&["new".into()]), &patch).unwrap();
    let contents = std::fs::read_to_string(&patch).unwrap();
    assert!(!contents.contains("separate untracked replacement"));
    assert!(contents.contains("rename from old"), "{contents}");
    repo.perform(&picked(&repo, id, &["new"])).unwrap();
    assert!(!fx.path().join("old").exists());
    assert_eq!(read(&fx, "new"), "renamed\n");
    undo_last(&repo);
    repo.perform(&picked(&repo, id, &["new", "old"])).unwrap();
    assert_eq!(read(&fx, "old"), "separate untracked replacement\n");
    assert_eq!(read(&fx, "new"), "renamed\n");
}

#[test]
fn stash_selected_patch_exports_one_applicable_subset_or_leaves_the_destination_untouched() {
    let mut fx = Fixture::new();
    fx.write("old", "renamed\n");
    fx.commit("other", "base\n", "Start");
    fx.git(&["mv", "old", "new"]);
    fx.write("other", "unchecked\n");
    fx.write("dir/[x]", "no newline");
    fx.write("dir/x", "unchecked");
    fx.git(&["stash", "push", "-u"]);
    let repo = Repo::open(fx.path()).unwrap();
    let id = &repo.stashes().unwrap()[0].id;
    let dir = tempfile::tempdir().unwrap();
    let patch = dir.path().join("selected.patch");
    std::fs::write(&patch, b"keep").unwrap();
    for invalid in [vec![], vec!["new".into(), "missing".into()]] {
        assert!(repo.save_stash_patch(0, id, Some(&invalid), &patch).is_err());
        assert_eq!(std::fs::read(&patch).unwrap(), b"keep");
    }
    let index = fx.git(&["write-tree"]);
    let paths = ["new".into(), "dir/[x]".into()];
    repo.save_stash_patch(0, id, Some(&paths), &patch).unwrap();
    assert_eq!(fx.git(&["write-tree"]), index);
    assert!(fx.git(&["status", "--porcelain"]).is_empty());
    assert_eq!(&repo.stashes().unwrap()[0].id, id);
    fx.git(&["apply", patch.to_str().unwrap()]);
    assert_eq!(read(&fx, "new"), "renamed\n");
    assert!(!fx.path().join("old").exists());
    assert_eq!(read(&fx, "dir/[x]"), "no newline");
    assert_eq!(read(&fx, "other"), "base\n");
    assert!(!fx.path().join("dir/x").exists());
}

fn remove_files(index: usize, id: &str, paths: &[&str]) -> Action {
    Action::StashRemoveFiles {
        index,
        id: id.into(),
        paths: paths.iter().map(|p| p.to_string()).collect(),
    }
}

#[test]
fn stash_edits_skip_worktree_snapshots_and_only_undo_the_stash_list() {
    use oxbow_core::console::{EntryKind, entries, scope};

    let (mut fx, repo) = stashed();
    fx.write("a.txt", "second");
    fx.git(&["stash", "push", "-m", "second"]);
    let original = repo.stashes().unwrap();
    for action in [
        Action::StashRename {
            index: 1,
            id: original[1].id.clone(),
            message: "new title".into(),
        },
        remove_files(1, &original[1].id, &["new.txt"]),
    ] {
        fx.write("a.txt", "unstaged");
        fx.write("local", "untracked");
        scope(Some(fx.path()), EntryKind::Action, "Edit stash", || {
            repo.perform(&action)
        })
        .unwrap();
        let log = entries(Some(fx.path()));
        let snapshot: Vec<_> = log
            .last()
            .unwrap()
            .commands
            .iter()
            .filter(|command| command.role.as_deref() == Some("snapshot for Undo"))
            .map(|command| command.display.as_str())
            .collect();
        assert!(
            !snapshot
                .iter()
                .any(|cmd| cmd.starts_with("git ls-files -z -o") || cmd.starts_with("git add ")),
            "{snapshot:?}"
        );
        let reopened = Repo::open(fx.path()).unwrap();
        let edited = reopened.stashes().unwrap();
        assert_ne!(edited, original);
        let id = reopened.operation_log().unwrap()[0].id.clone();
        assert!(reopened.compare_snapshot(&id, false).is_err());
        fx.git(&["add", "a.txt"]);
        fx.write("a.txt", "later");
        fx.write("local", "updated");
        undo_last(&reopened);
        assert_eq!(reopened.stashes().unwrap(), original);
        assert_eq!(fx.git(&["show", ":a.txt"]), "unstaged");
        assert_eq!(read(&fx, "a.txt"), "later");
        assert_eq!(read(&fx, "local"), "updated");
        undo_last(&reopened);
        assert_eq!(reopened.stashes().unwrap(), edited);
        undo_last(&reopened);
        assert_eq!(reopened.stashes().unwrap(), original);
    }
}

#[test]
fn restore_across_stash_edits_keeps_the_list_until_the_replacements_are_verified() {
    let (mut fx, repo) = stashed();
    fx.write("a.txt", "unrelated");
    fx.git(&["stash", "push", "-m", "unrelated"]);
    let id = repo.stashes().unwrap()[1].id.clone();
    let rename = |message: &str| Action::StashRename {
        index: 1,
        id: id.clone(),
        message: message.to_string(),
    };
    repo.perform(&rename("First")).unwrap();
    let first = repo.stashes().unwrap();
    let point = repo.operation_log().unwrap()[0].id.clone();
    repo.perform(&rename("Second")).unwrap();
    repo.perform(&remove_files(1, &id, &["new.txt"])).unwrap();
    let last = repo.stashes().unwrap();
    fx.write("a.txt", "local");
    let restore = Action::Restore { id: point, after: true };
    let plan = repo.plan(&restore).unwrap();
    assert!(plan.commands.iter().all(|command| {
        let line = command.display();
        line.starts_with("git stash store") || line.starts_with("git reflog ")
    }));
    repo.perform(&restore).unwrap();
    assert_eq!(repo.stashes().unwrap(), first);
    undo_last(&repo);
    assert_eq!(repo.stashes().unwrap(), last);
    assert_eq!(read(&fx, "a.txt"), "local");
}

fn assert_stash_blocked(repo: &Repo, action: &Action) {
    let message = "Finish the current operation and resolve index conflicts first.";
    assert_eq!(repo.perform(action).unwrap_err().to_string(), message);
    assert_eq!(repo.plan(action).unwrap_err().to_string(), message);
    let result = repo.perform_without_undo(action, &mut |_| {}, &Default::default());
    assert_eq!(result.unwrap_err().to_string(), message);
}

#[test]
fn stash_edits_keep_the_conflict_guard_without_a_worktree_snapshot() {
    let (mut fx, repo) = stashed();
    fx.commit("other.txt", "base", "Add another file");
    fx.write("other.txt", "another");
    fx.git(&["stash", "push", "-m", "another"]);
    fx.commit("other.txt", "conflict", "Conflicting change");
    let original = repo.stashes().unwrap();
    let id = &original[1].id;
    let actions = [
        Action::StashRename {
            index: 1,
            id: id.clone(),
            message: "New title".into(),
        },
        Action::StashApplyFiles {
            head: repo.head().unwrap(),
            index: 1,
            id: id.clone(),
            paths: vec!["a.txt".into()],
        },
        Action::StashTakeVersion {
            head: repo.head().unwrap(),
            index: 1,
            id: id.clone(),
            path: "a.txt".into(),
        },
        remove_files(1, id, &["new.txt"]),
    ];
    for action in &actions {
        repo.plan(action).unwrap();
    }
    repo.perform(&apply(&repo, false)).unwrap_err();
    assert!(repo.operation().unwrap().is_some());
    let index = fx.git(&["ls-files", "-u"]);
    assert!(!index.is_empty());
    let clean = read(&fx, "a.txt");
    let log = repo.operation_log().unwrap();
    for action in &actions {
        assert_stash_blocked(&repo, action);
        assert_eq!(repo.stashes().unwrap(), original);
        assert_eq!(fx.git(&["ls-files", "-u"]), index);
        assert_eq!(read(&fx, "a.txt"), clean);
        assert_eq!(repo.operation_log().unwrap(), log);
    }
    repo.perform(&Action::Abort).unwrap();
    assert!(repo.operation().unwrap().is_none());
    assert_eq!(repo.stashes().unwrap(), original);
    assert!(
        !repo
            .operation_log()
            .unwrap()
            .iter()
            .any(|entry| entry.title.starts_with("Rename a stash"))
    );
}

#[test]
fn pending_merge_blocks_stash_actions_even_with_a_resolved_index() {
    let (mut fx, repo) = stashed();
    let original = repo.stashes().unwrap();
    let id = &original[0].id;
    fx.git(&["switch", "-c", "incoming"]);
    fx.commit("other.txt", "incoming", "Add another file");
    fx.git(&["switch", "main"]);
    fx.git(&["merge", "--no-ff", "--no-commit", "incoming"]);
    assert_eq!(repo.operation().unwrap().unwrap().kind, OperationKind::Merge);
    assert!(fx.git(&["ls-files", "-u"]).is_empty());
    let index = fx.git(&["write-tree"]);
    for action in [
        picked(&repo, id, &["a.txt"]),
        Action::StashTakeVersion {
            head: repo.head().unwrap(),
            index: 0,
            id: id.clone(),
            path: "a.txt".into(),
        },
        Action::StashRename {
            index: 0,
            id: id.clone(),
            message: "New title".into(),
        },
    ] {
        assert_stash_blocked(&repo, &action);
    }
    assert_eq!(fx.git(&["write-tree"]), index);
    assert_eq!(read(&fx, "a.txt"), "one\ntwo\nthree\n");
    assert_eq!(repo.stashes().unwrap(), original);
}

#[test]
fn restoring_a_stash_only_step_does_not_guess_at_later_changes() {
    let (mut fx, repo) = stashed();
    let stash = repo.stashes().unwrap()[0].id.clone();
    repo.perform(&remove_files(0, &stash, &["new.txt"])).unwrap();
    let id = repo.operation_log().unwrap()[0].id.clone();
    fx.write("a.txt", "external edit");
    repo.perform(&Action::Stage {
        paths: vec!["a.txt".into()],
    })
    .unwrap();
    assert!(repo.plan_restore(&id, true).is_err());
    assert!(repo.perform(&Action::Restore { id, after: true }).is_err());
    assert_eq!(fx.git(&["show", ":a.txt"]), "external edit");
}

#[test]
fn remove_files_from_older_stash_preserves_staging_other_stashes_and_undo() {
    let mut fx = Fixture::new();
    fx.write("old", "renamed\n");
    fx.write("keep", "original\n");
    fx.commit("edit", "base\n", "Start");
    fx.git(&["mv", "old", "new"]);
    fx.write("edit", "stage\n");
    fx.write("keep", "staged\n");
    fx.git(&["add", "edit", "keep"]);
    fx.write("edit", "modified\n");
    fx.write("keep", "working\n");
    fx.write("dir/[x]", "remove");
    fx.write("dir/x", "keep");
    fx.git(&["stash", "push", "-u", "-m", "Mixed"]);
    fx.write("edit", "another");
    fx.git(&["stash", "push", "-m", "Newer"]);
    fx.write("edit", "my index");
    fx.git(&["add", "edit"]);
    fx.write("edit", "my changes");
    fx.write("dir/[x]", "my untracked");
    let index = fx.git(&["write-tree"]);
    let repo = Repo::open(fx.path()).unwrap();
    let before = repo.stashes().unwrap();
    let action = remove_files(1, &before[1].id, &["new", "edit", "dir/[x]"]);
    repo.plan(&action).unwrap();
    assert_eq!(repo.stashes().unwrap(), before);
    repo.perform(&action).unwrap();
    let after = repo.stashes().unwrap();
    assert_eq!(after.len(), 2);
    assert_eq!(after[0], before[0]);
    assert_ne!(after[1].id, before[1].id);
    assert_eq!(after[1].message, before[1].message);
    assert_eq!(after[1].base, before[1].base);
    assert_eq!(fx.git(&["show", "stash@{1}^2:keep"]), "staged");
    assert_eq!(fx.git(&["show", "stash@{1}:keep"]), "working");
    for tree in ["stash@{1}", "stash@{1}^2"] {
        assert_eq!(fx.git(&["show", &format!("{tree}:edit")]), "base");
        assert_eq!(fx.git(&["show", &format!("{tree}:old")]), "renamed");
        assert!(!fx.git(&["ls-tree", tree, "new"]).contains("new"));
    }
    assert_eq!(fx.git(&["ls-tree", "-r", "--name-only", "stash@{1}^3"]), "dir/x");
    let mut check_disk = || {
        assert_eq!(fx.git(&["write-tree"]), index);
        assert_eq!(read(&fx, "edit"), "my changes");
        assert_eq!(read(&fx, "dir/[x]"), "my untracked");
    };
    check_disk();
    undo_last(&repo);
    assert_eq!(repo.stashes().unwrap(), before);
    check_disk();
}

#[test]
fn remove_stash_files_refuses_empty_unknown_moved_and_entire_stash() {
    let (mut fx, repo) = stashed();
    let before = repo.stashes().unwrap();
    let id = &before[0].id;
    for paths in [
        &[][..],
        &["missing", "a.txt"],
        &["a.txt", "a.txt"],
        &["a.txt", "new.txt"],
    ] {
        assert!(repo.perform(&remove_files(0, id, paths)).is_err());
    }
    assert_eq!(repo.stashes().unwrap(), before);
    fx.write("a.txt", "newer");
    fx.git(&["stash", "push"]);
    let moved = repo.stashes().unwrap();
    assert!(repo.perform(&remove_files(0, id, &["a.txt"])).is_err());
    assert_eq!(repo.stashes().unwrap(), moved);
}

#[test]
fn remove_last_untracked_file_leaves_an_applicable_tracked_stash() {
    let (mut fx, repo) = stashed();
    let before = repo.stashes().unwrap();
    repo.perform(&remove_files(0, &before[0].id, &["new.txt"])).unwrap();
    assert!(repo.stashes().unwrap()[0].untracked.is_none());
    fx.git(&["stash", "apply", "--index"]);
    assert_eq!(read(&fx, "a.txt"), "one\nTWO stashed\nthree\n");
    assert!(!fx.path().join("new.txt").exists());
}

#[test]
fn remove_stash_files_refuses_a_directory_swap_that_would_erase_an_unchecked_child() {
    let mut fx = Fixture::new();
    fx.commit("item", "was a file", "Root");
    fx.git(&["rm", "item"]);
    fx.write("item/other", "must stay");
    fx.git(&["add", "item/other"]);
    fx.git(&["stash", "push"]);
    let repo = Repo::open(fx.path()).unwrap();
    let before = repo.stashes().unwrap();
    assert!(repo.perform(&remove_files(0, &before[0].id, &["item"])).is_err());
    assert_eq!(repo.stashes().unwrap(), before);
}

#[test]
fn remove_stash_files_refuses_directory_swaps_across_the_untracked_parent() {
    for (original, replacement) in [("item", "item/other"), ("item/other", "item")] {
        let mut fx = Fixture::new();
        fx.commit(original, "original", "Root");
        fx.git(&["rm", original]);
        fx.write(replacement, "must stay");
        fx.git(&["stash", "push", "-u"]);
        let repo = Repo::open(fx.path()).unwrap();
        let before = repo.stashes().unwrap();
        let action = remove_files(0, &before[0].id, &[original]);
        assert!(repo.perform(&action).is_err(), "restored {original} over {replacement}");
        assert_eq!(repo.stashes().unwrap(), before);
    }
}

#[test]
fn failed_restore_records_a_completed_stash_replacement() {
    let (fx, repo) = stashed();
    let original = repo.stashes().unwrap();
    // Restore to the full snapshot after Push. Undo of the stash edit alone
    // never runs read-tree, so only a full restore can hit the index lock.
    let id = repo.operation_log().unwrap()[0].id.clone();
    repo.perform(&remove_files(0, &original[0].id, &["new.txt"])).unwrap();
    let edited = repo.stashes().unwrap();
    let previous = repo.operation_log().unwrap()[0].id.clone();
    let mut locked = false;
    let result = repo.perform_with(
        &Action::Restore {
            id: id.clone(),
            after: true,
        },
        &mut |event| {
            if let ActionEvent::Command { display } = event
                && display.starts_with("git read-tree")
            {
                fx.write(".git/index.lock", "");
                locked = true;
            }
        },
        &Default::default(),
    );
    assert!(locked && result.is_err());
    std::fs::remove_file(fx.path().join(".git/index.lock")).unwrap();
    assert_eq!(repo.stashes().unwrap(), original);
    let last = &repo.operation_log().unwrap()[0];
    assert_ne!(last.id, previous);
    assert!(last.failed);
    undo_last(&repo);
    assert_eq!(repo.stashes().unwrap(), edited);
}

#[test]
fn interrupted_stash_restore_does_not_claim_a_concurrent_push() {
    let (mut fx, repo) = stashed();
    let stash = repo.stashes().unwrap()[0].id.clone();
    repo.perform(&remove_files(0, &stash, &["new.txt"])).unwrap();
    let id = repo.operation_log().unwrap()[0].id.clone();
    let mut pushed = false;
    let result = repo.perform_with(
        &Action::Restore {
            id: id.clone(),
            after: false,
        },
        &mut |event| {
            if let ActionEvent::Command { display } = event
                && display.starts_with("git reflog delete")
            {
                fx.write("a.txt", "concurrent");
                fx.git(&["stash", "push", "-m", "concurrent"]);
                pushed = true;
            }
        },
        &Default::default(),
    );
    assert!(pushed && result.is_err());
    assert_eq!(repo.stashes().unwrap()[0].title, "concurrent");
    assert_eq!(repo.operation_log().unwrap()[0].id, id);
    assert!(repo.plan_restore(&id, false).is_err());
}

#[test]
fn interrupted_file_removal_keeps_the_original_and_never_undoes_a_concurrent_push() {
    let (mut fx, repo) = stashed();
    let before = repo.stashes().unwrap();
    let previous = repo.operation_log().unwrap()[0].id.clone();
    let mut changed = false;
    let result = repo.perform_with(
        &remove_files(0, &before[0].id, &["a.txt"]),
        &mut |event| {
            if let ActionEvent::Command { display } = event
                && display.starts_with("git reflog delete")
            {
                fx.write("a.txt", "concurrent");
                fx.git(&["stash", "push", "-m", "concurrent"]);
                changed = true;
            }
        },
        &Default::default(),
    );
    assert!(changed && result.is_err());
    let after = repo.stashes().unwrap();
    assert_eq!(after[0].title, "concurrent");
    assert_eq!(after.last().unwrap().id, before[0].id);
    assert_eq!(repo.operation_log().unwrap()[0].id, previous);
    assert!(repo.plan_restore(&previous, false).is_err());
}

#[test]
fn stash_previews_and_comparisons_leave_the_repository_object_store_unchanged() {
    let mut fx = Fixture::new();
    fx.write("dir/keep", "keep\n");
    fx.commit("dir/edit", "original\n", "Start");
    fx.write("dir/keep", "also stashed\n");
    fx.write("dir/edit", "stashed\n");
    fx.write("dir/new", "untracked\n");
    fx.git(&["stash", "push", "-u"]);
    let repo = Repo::open(fx.path()).unwrap();
    let id = &repo.stashes().unwrap()[0].id;
    let before = fx.git(&["count-objects", "-v"]);
    let remove = remove_files(0, id, &["dir/edit"]);
    let preview = repo.plan(&remove).unwrap();
    assert_eq!(fx.git(&["count-objects", "-v"]), before);
    repo.plan(&picked(&repo, id, &["dir/edit"])).unwrap();
    assert_eq!(fx.git(&["count-objects", "-v"]), before);
    repo.plan(&Action::StashTakeVersion {
        head: repo.head().unwrap(),
        index: 0,
        id: id.clone(),
        path: "dir/edit".into(),
    })
    .unwrap();
    assert_eq!(fx.git(&["count-objects", "-v"]), before);
    fx.write("dir/edit", "only on disk\n");
    let pair = repo.compare_stash_with_working_copy(0, id, None).unwrap();
    for i in 1..=4 {
        fx.write("dir/edit", &format!("changed again {i}\n"));
        repo.clone()
            .compare_stash_with_working_copy(0, id, Some("dir/edit"))
            .unwrap();
    }
    let fresh = repo.reopen().unwrap();
    let (from, to) = (&pair.from, &pair.target_id);
    assert_eq!(fresh.tree_files(from, to).unwrap().len(), 3);
    let page = fresh
        .tree_diff_page(from, to, 0, 100, DiffContext::Compact, &AtomicBool::new(false))
        .unwrap();
    assert_eq!(page.files, 3);
    let file = fresh
        .tree_diff(from, to, Some("dir/edit"), DiffContext::Compact)
        .unwrap();
    let new = file[0].new.as_ref().unwrap();
    assert_eq!(fresh.source_size(new), Some(13));
    assert_eq!(fresh.read_source(new).unwrap(), b"only on disk\n");
    assert_eq!(fx.git(&["count-objects", "-v"]), before);
    repo.perform(&remove).unwrap();
    assert_eq!(preview.commands[0].args.last().unwrap(), &repo.stashes().unwrap()[0].id);
}

#[test]
fn stash_comparison_samples_large_binary_files_from_its_own_object_store() {
    let (mut fx, repo) = stashed();
    let id = &repo.stashes().unwrap()[0].id;
    let before = fx.git(&["count-objects", "-v"]);
    std::fs::write(fx.path().join("a.txt"), vec![0u8; 16 * 1024 * 1024 + 1]).unwrap();
    let pair = repo.compare_stash_with_working_copy(0, id, Some("a.txt")).unwrap();
    let diff = repo
        .tree_diff(&pair.from, &pair.target_id, None, DiffContext::Compact)
        .unwrap();
    assert!(diff[0].file.binary);
    assert_eq!(fx.git(&["count-objects", "-v"]), before);
}

#[test]
fn stash_comparison_explains_a_directory_in_place_of_a_file() {
    let (fx, repo) = stashed();
    let id = &repo.stashes().unwrap()[0].id;
    fx.write("new.txt/other", "keep");
    let error = repo.compare_stash_with_working_copy(0, id, None).unwrap_err();
    assert!(
        error
            .to_string()
            .contains("Another file or folder is in the way of new.txt."),
        "{error}"
    );
}

#[test]
fn stash_third_parent_boundary_is_available_even_without_counting() {
    let (_fx, repo) = stashed();
    let id = repo.stashes().unwrap()[0].id.clone();
    assert!(matches!(
        repo.commit_detail_with(&id, None, &AtomicBool::new(true)),
        Err(oxbow_core::Error::Cancelled)
    ));
    for count in [None, Some(0)] {
        let detail = repo.commit_detail_with(&id, count, &AtomicBool::new(false)).unwrap();
        assert_eq!(detail.untracked_count, 1);
        assert_eq!(
            detail.files[detail.files.len() - detail.untracked_count].path,
            "new.txt"
        );
        if detail.counted {
            assert_eq!(detail.files.last().unwrap().additions, 1);
        }
    }
}

#[test]
fn rename_repeated_entries_checks_for_reflog_write_once() {
    use oxbow_core::console::{EntryKind, entries, scope};

    let (mut fx, repo) = stashed();
    let id = repo.stashes().unwrap()[0].id.clone();
    let rename = |index| Action::StashRename {
        index,
        id: id.clone(),
        message: "Another title".into(),
    };
    if repo
        .plan(&rename(0))
        .is_err_and(|e| e.to_string().contains("Update Git to a version with git reflog write"))
    {
        return;
    }
    for message in ["second", "third"] {
        fx.git(&["reflog", "write", "refs/stash", &id, &id, message]);
    }
    let plan = scope(Some(fx.path()), EntryKind::Read, "Rename repeated stash", || {
        repo.plan(&rename(2))
    })
    .unwrap();
    let log = entries(Some(fx.path()));
    assert_eq!(
        log.last()
            .unwrap()
            .commands
            .iter()
            .filter(|cmd| cmd.display == "git reflog -h")
            .count(),
        1
    );
    assert_eq!(
        plan.commands
            .iter()
            .filter(|cmd| cmd.display().starts_with("git reflog write "))
            .count(),
        3
    );
}

#[test]
fn picked_patch_preview_is_bounded_even_for_long_lines_and_apply_uses_the_full_patch() {
    let mut fx = Fixture::new();
    fx.commit("root", "root\n", "Start");
    let body = format!("{}\n{}", "🦦".repeat(12_000), "more\n".repeat(50_000));
    fx.write("long", &body);
    fx.git(&["stash", "push", "-u"]);
    let repo = Repo::open(fx.path()).unwrap();
    let action = picked(&repo, &repo.stashes().unwrap()[0].id, &["long"]);
    let preview = serde_json::to_value(repo.plan(&action).unwrap()).unwrap();
    let command = &preview["commands"][0];
    let input = command["input"].as_str().unwrap();
    assert!(input.len() < 8192);
    assert!(input.starts_with("@@"));
    assert!(input.lines().nth(1).unwrap().ends_with('…'));
    assert_eq!(input.lines().count(), 16);
    assert_eq!(command["patchLineCount"], 50_002);
    repo.perform(&action).unwrap();
    assert_eq!(read(&fx, "long"), body);
}

#[test]
fn picked_patch_stops_an_oversized_diff_but_exports_all_binary_bytes() {
    use oxbow_core::console;
    let mut fx = Fixture::new();
    fx.commit("root", "root\n", "Start");
    // Incompressible data becomes more than 16 MiB in Git's binary patch.
    let mut data = vec![0; 14 * 1024 * 1024];
    let mut state = 17_u64;
    for block in data.as_chunks_mut::<8>().0 {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        *block = state.to_le_bytes();
    }
    std::fs::write(fx.path().join("image"), &data).unwrap();
    fx.git(&["stash", "push", "-u"]);
    let repo = Repo::open(fx.path()).unwrap();
    let id = &repo.stashes().unwrap()[0].id;
    let action = picked(&repo, id, &["image"]);
    let error = console::scope(Some(repo.workdir()), console::EntryKind::Read, "Apply", || {
        repo.plan(&action)
    })
    .unwrap_err();
    assert!(error.to_string().contains("too large"), "{error}");
    let log = console::entries(Some(repo.workdir()));
    let diff = log
        .last()
        .unwrap()
        .commands
        .iter()
        .find(|c| c.display.starts_with("git diff --no-color"))
        .unwrap();
    assert_ne!(diff.code, Some(0), "the diff should stop at the size limit");
    let patch = fx.path().join("saved.patch");
    repo.save_stash_patch(0, id, Some(&["image".into()]), &patch).unwrap();
    assert!(patch.metadata().unwrap().len() > 16 * 1024 * 1024);
    fx.git(&["apply", "saved.patch"]);
    assert_eq!(std::fs::read(fx.path().join("image")).unwrap(), data);
}

#[test]
fn picked_files_check_only_literal_paths_and_reject_unsafe_index_and_worktree_states() {
    use oxbow_core::console;
    let mut fx = Fixture::new();
    fx.write("dir/[x]", "before\n");
    fx.write("dir/x", "untouched\n");
    fx.commit("another", "base\n", "Start");
    fx.write("dir/[x]", "saved\n");
    fx.write("another", "saved\n");
    fx.write("new", "saved\n");
    fx.git(&["stash", "push", "-u"]);
    fx.write("dir/x", "unrelated edit\n");
    let repo = Repo::open(fx.path()).unwrap();
    let action = picked(&repo, &repo.stashes().unwrap()[0].id, &["dir/[x]", "another", "new"]);
    console::scope(Some(repo.workdir()), console::EntryKind::Read, "Apply", || {
        repo.plan(&action)
    })
    .unwrap();
    let log = console::entries(Some(repo.workdir()));
    let commands = &log.last().unwrap().commands;
    for prefix in [
        "git ls-files -v -z",
        "git --no-optional-locks status --porcelain --no-renames -uno -z",
    ] {
        let cmd = commands.iter().find(|c| c.display.starts_with(prefix)).unwrap();
        assert_eq!(cmd.display, format!("{prefix} -- another ':(literal)dir/[x]' new"));
    }
    for flag in ["assume-unchanged", "skip-worktree"] {
        fx.git(&["update-index", &format!("--{flag}"), "dir/[x]"]);
        let error = repo.plan(&action).unwrap_err();
        assert!(error.to_string().contains("current index state"), "{error}");
        fx.git(&["update-index", &format!("--no-{flag}"), "dir/[x]"]);
    }
    fx.write("new", "mine");
    assert!(
        repo.plan(&action)
            .unwrap_err()
            .to_string()
            .contains("untracked file new")
    );
    std::fs::remove_file(fx.path().join("new")).unwrap();
    fx.write("dir/[x]", "local\n");
    for staged in [false, true] {
        if staged {
            fx.git(&["add", ":(literal)dir/[x]"]);
        }
        let error = repo.plan(&action).unwrap_err();
        assert!(
            error.to_string().contains("Commit or stash your changes to dir/[x]"),
            "{error}"
        );
    }
}

#[test]
fn picked_files_exclude_submodules_but_the_whole_stash_still_exports() {
    let mut fx = Fixture::new();
    let oid = fx.commit("root", "root\n", "Start");
    fx.git(&["update-index", "--add", "--cacheinfo", "160000", &oid, "lib"]);
    std::fs::create_dir(fx.path().join("lib")).unwrap();
    fx.write("root", "saved\n");
    fx.git(&["stash", "push"]);
    let repo = Repo::open(fx.path()).unwrap();
    let id = &repo.stashes().unwrap()[0].id;
    let error = repo.plan(&picked(&repo, id, &["root", "lib"])).unwrap_err();
    assert!(error.to_string().contains("submodule"), "{error}");
    let error = repo.plan(&remove_files(0, id, &["lib"])).unwrap_err();
    assert!(error.to_string().contains("submodule"), "{error}");
    let patch = fx.path().join("saved.patch");
    assert!(repo.save_stash_patch(0, id, Some(&["lib".into()]), &patch).is_err());
    assert!(!patch.exists());
    repo.save_stash_patch(0, id, Some(&["root".into()]), &patch).unwrap();
    assert!(!read(&fx, "saved.patch").contains("160000"));
    repo.save_stash_patch(0, id, None, &patch).unwrap();
    assert!(read(&fx, "saved.patch").contains("160000"));
}

#[test]
fn picked_files_check_every_path_across_command_line_batches() {
    use oxbow_core::console;
    let mut fx = Fixture::new();
    fx.commit("root", "root\n", "Start");
    let paths = (0..256)
        .map(|i| format!("{i:03}-{}", "x".repeat(100)))
        .collect::<Vec<_>>();
    for path in &paths {
        fx.write(path, "saved\n");
    }
    fx.git(&["stash", "push", "-u"]);
    let repo = Repo::open(fx.path()).unwrap();
    let names = paths.iter().map(String::as_str).collect::<Vec<_>>();
    let action = picked(&repo, &repo.stashes().unwrap()[0].id, &names);
    console::scope(Some(repo.workdir()), console::EntryKind::Read, "Apply", || {
        repo.plan(&action)
    })
    .unwrap();
    let log = console::entries(Some(repo.workdir()));
    for prefix in [
        "git ls-files -v -z -- ",
        "git --no-optional-locks status --porcelain --no-renames -uno -z -- ",
    ] {
        let batches = log
            .last()
            .unwrap()
            .commands
            .iter()
            .filter_map(|cmd| cmd.display.strip_prefix(prefix))
            .collect::<Vec<_>>();
        assert!(batches.len() > 1);
        assert_eq!(batches.join(" "), paths.join(" "));
    }
    fx.write(names.last().unwrap(), "local\n");
    assert!(repo.plan(&action).unwrap_err().to_string().contains("untracked file"));
}

#[test]
fn put_back_and_recovery_require_full_local_stash_ids_before_any_write() {
    let (mut fx, repo) = stashed();
    let a = repo.stashes().unwrap().remove(0);
    let token = Some("full-id".into());
    repo.perform(&Action::StashDrop {
        drop_id: token.clone(),
        index: 0,
        id: a.id.clone(),
    })
    .unwrap();
    fx.write("a.txt", "index");
    fx.git(&["add", "a.txt"]);
    fx.write("a.txt", "work");
    let index = fx.git(&["write-tree"]);
    let store = |id: &str, recovery| Action::StashStore {
        id: id.into(),
        message: a.message.clone(),
        drop_id: if recovery { None } else { token.clone() },
        recovery,
    };
    for recovery in [true, false] {
        repo.plan(&store(&a.id, recovery)).unwrap();
        let other = if a.id.len() == 64 {
            a.id[..40].to_string()
        } else {
            format!("{}{}", a.id, "0".repeat(24))
        };
        for bad in [
            other,
            "z".repeat(a.id.len()),
            "0".repeat(a.id.len()),
            a.id[..7].to_string(),
        ] {
            let action = store(&bad, recovery);
            let mut ran = Vec::new();
            assert!(repo.plan(&action).unwrap_err().to_string().contains("stash commit ID"));
            assert!(
                repo.perform_with(&action, &mut |event| ran.push(event), &Default::default())
                    .is_err()
            );
            assert!(ran.is_empty(), "{ran:?}");
            assert!(repo.stashes().unwrap().is_empty());
            assert_eq!(fx.git(&["write-tree"]), index);
            assert_eq!(read(&fx, "a.txt"), "work");
        }
    }
    repo.perform(&store(&a.id, false)).unwrap();
    assert!(repo.plan(&store(&a.id.to_uppercase(), true)).is_err());
    assert_eq!(repo.stashes().unwrap(), [a]);
    assert_eq!(fx.git(&["write-tree"]), index);
    assert_eq!(read(&fx, "a.txt"), "work");
}

#[test]
fn another_object_with_the_same_message_does_not_consume_put_back() {
    let (mut fx, repo) = stashed();
    let a = repo.stashes().unwrap().remove(0);
    let token = Some("independent".into());
    repo.perform(&Action::StashDrop {
        drop_id: token.clone(),
        index: 0,
        id: a.id.clone(),
    })
    .unwrap();
    fx.write("a.txt", "different");
    fx.git(&["stash", "push", "-m", "Shout two"]);
    let b = repo.stashes().unwrap().remove(0);
    assert_eq!(a.message, b.message);
    assert_ne!(a.id, b.id);
    let put = Action::StashStore {
        id: a.id.clone(),
        message: a.message.clone(),
        drop_id: token,
        recovery: false,
    };
    repo.perform(&put).unwrap();
    let back = repo.stashes().unwrap();
    assert_eq!(back[0], a);
    assert_eq!(back[1].id, b.id);
    fx.git(&["stash", "drop"]);
    assert!(repo.perform(&put).is_err());
    assert_eq!(repo.stashes().unwrap(), [b]);
}
