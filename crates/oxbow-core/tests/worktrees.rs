mod support;

use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::SystemTime;

use std::path::{Path, PathBuf};

use oxbow_core::{
    Action, Error, FolderCache, FolderState, GoneWhy, HistoryOptions, Repo, Worktree, console, gone_folder,
    reconnect_folder,
};
use support::Fixture;

/// `main` with two commits and a branch `fix/login` off the first.
fn repo_with_branch() -> Fixture {
    let mut fx = Fixture::new();
    fx.commit("app.rs", "one\n", "First");
    fx.git(&["branch", "fix/login"]);
    fx.commit("app.rs", "two\n", "Second");
    fx
}

/// A folder next to the repository's, like the sheet suggests.
fn sibling(fx: &Fixture, name: &str) -> String {
    fx.path().parent().unwrap().join(name).display().to_string()
}

fn shown(repo: &Repo, action: &Action) -> Vec<String> {
    repo.plan(action)
        .unwrap()
        .commands
        .iter()
        .map(|c| c.display())
        .collect()
}

#[test]
fn history_reports_the_same_single_worktree_as_git() {
    let fx = repo_with_branch();
    let repo = Repo::open(fx.path()).unwrap();
    let history = repo.history(&HistoryOptions::default()).unwrap();
    assert_eq!(history.worktrees, repo.worktree_list().unwrap());
    assert!(!history.reads.iter().any(|cmd| cmd.contains("worktree list")));
}

#[test]
fn copying_ignored_files_uses_the_new_branch_and_preserves_existing_files() {
    let mut fx = repo_with_branch();
    fx.write(
        ".gitignore",
        ".env.local\nnested/\nbranch-file\nexists\nmissing\nlinked/\n",
    );
    fx.git(&["add", ".gitignore"]);
    fx.git(&["commit", "-qm", "Ignore local files"]);
    fx.git(&["switch", "-qc", "copy-target"]);
    fx.write("branch-file", "tracked destination");
    fx.git(&["add", "-f", "branch-file"]);
    fx.git(&["commit", "-qm", "Track one local file on this branch"]);
    fx.git(&["switch", "main"]);
    fx.write(".env.local", "PRIVATE TEST CONTENT");
    fx.write("nested/local tests.json", "second");
    fx.write("branch-file", "ignored on the source");
    fx.write("exists", "original source");
    fx.write("not-ignored", "leave in the original worktree");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(fx.path().join("nested"), fx.path().join("linked")).unwrap();
        std::os::unix::fs::symlink(fx.path().join(".env.local"), fx.path().join("linked-file")).unwrap();
    }
    let target = PathBuf::from(sibling(&fx, "with-files"));
    std::fs::create_dir(&target).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // A post-checkout hook can make the ignored destination before copying starts.
        fx.write(".git/hooks/post-checkout", "#!/bin/sh\nprintf keep > exists\n");
        std::fs::set_permissions(
            fx.path().join(".git/hooks/post-checkout"),
            std::fs::Permissions::from_mode(0o700),
        )
        .unwrap();
    }
    let mut paths = vec![
        ".env.local",
        "nested/local tests.json",
        "branch-file",
        "missing",
        "../outside",
        "not-ignored",
        ".env.local",
    ];
    if cfg!(unix) {
        paths.extend(["exists", "linked/local tests.json", "linked-file"]);
    }
    let action = serde_json::from_value::<Action>(serde_json::json!({
        "kind": "worktreeAdd", "path": target, "branch": "copy-target", "create": false,
        "copy": { "source": fx.path(), "paths": paths },
    }))
    .unwrap();
    let repo = Repo::open(fx.path()).unwrap();
    let result = console::scope(Some(fx.path()), console::EntryKind::Action, "Add Worktree", || {
        repo.perform(&action)
    })
    .unwrap();
    let log = console::entries(Some(fx.path()));
    let entry = log.iter().find(|entry| entry.title == "Add Worktree").unwrap();
    assert!(
        entry
            .commands
            .iter()
            .any(|command| command.role.is_none() && command.display.starts_with("git worktree add"))
    );
    assert!(
        entry
            .commands
            .iter()
            .any(|command| command.role.as_deref() == Some("copy ignored files")
                && command.display.starts_with("git worktree list"))
    );
    assert!(
        entry
            .commands
            .iter()
            .any(|command| command.role.as_deref() == Some("copy ignored files")
                && command.display.starts_with("git check-ignore")
                && command.code == Some(1))
    );
    assert!(
        !entry
            .commands
            .iter()
            .any(|command| command.role.is_none() && command.code == Some(1))
    );
    assert_eq!(
        std::fs::read_to_string(target.join(".env.local")).unwrap_or_else(|err| panic!("{err}: {result}")),
        "PRIVATE TEST CONTENT"
    );
    assert_eq!(
        std::fs::read_to_string(target.join("nested/local tests.json")).unwrap(),
        "second"
    );
    assert_eq!(
        std::fs::read_to_string(target.join("branch-file")).unwrap(),
        "tracked destination"
    );
    assert!(
        result.contains("branch-file") && result.contains("missing") && result.contains("../outside"),
        "{result}"
    );
    assert!(!result.contains("PRIVATE TEST CONTENT"), "{result}");
    assert!(result.contains("duplicate path"), "{result}");
    assert!(!target.join("not-ignored").exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::read_to_string(target.join("exists")).unwrap(), "keep");
        assert!(!target.join("linked").exists());
        assert!(!target.join("linked-file").exists());
        assert!(result.contains("permission denied or a linked path"), "{result}");
        assert_eq!(
            std::fs::metadata(target.join(".env.local"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
}

#[test]
fn worktree_copy_configuration_rejects_non_relative_and_duplicate_paths() {
    let fx = Fixture::new();
    let repo = Repo::open(fx.path()).unwrap();
    let key = oxbow_core::worktrees::WORKTREE_FILES_CONFIG;
    repo.set_local_config(key, Some(r#"[".env","nested/setting"]"#))
        .unwrap();
    for bad in [r#"[".env",".env"]"#, r#"["../.env"]"#, r#"["C:temp"]"#] {
        assert!(repo.set_local_config(key, Some(bad)).is_err(), "{bad}");
    }
    assert_eq!(repo.worktree_copy_files().unwrap(), [".env", "nested/setting"]);
}

#[test]
fn worktree_copy_batches_ignore_checks_and_verifies_the_source_worktree() {
    let mut fx = repo_with_branch();
    fx.write(".gitignore", ".env.*\n");
    fx.git(&["add", ".gitignore"]);
    fx.git(&["commit", "-qm", "Ignore local files"]);
    let repo = Repo::open(fx.path()).unwrap();
    let paths = (0..5).map(|id| format!(".env.{id}")).collect::<Vec<_>>();
    for path in &paths {
        fx.write(path, "private settings");
    }
    let copy = |name, source| Action::WorktreeAdd {
        path: sibling(&fx, name),
        branch: name.into(),
        create: true,
        start: None,
        copy: Some(oxbow_core::worktrees::WorktreeCopy {
            source,
            paths: paths.clone(),
        }),
    };
    let wrong = copy("wrong-source", sibling(&fx, "unrelated"));
    let result = repo.perform(&wrong).unwrap();
    assert!(
        result.contains("couldn’t verify the source and new worktree"),
        "{result}"
    );
    let right = copy("right-source", fx.path().display().to_string());
    console::scope(Some(fx.path()), console::EntryKind::Action, "Batch copy", || {
        repo.perform(&right)
    })
    .unwrap();
    let entry = console::entries(Some(fx.path()))
        .into_iter()
        .find(|entry| entry.title == "Batch copy")
        .unwrap();
    let checks = entry
        .commands
        .iter()
        .filter(|command| command.display.starts_with("git check-ignore"))
        .count();
    assert_eq!(checks, paths.len() * 2 + 1);
    for path in &paths {
        assert!(!Path::new(&sibling(&fx, "wrong-source")).join(path).exists());
        assert!(Path::new(&sibling(&fx, "right-source")).join(path).exists());
    }
}

#[test]
fn copy_rechecks_source_eligibility_before_opening_later_paths() {
    let mut fx = repo_with_branch();
    fx.write(".gitignore", ".env.*\n");
    fx.git(&["add", ".gitignore"]);
    fx.git(&["commit", "-qm", "Ignore local files"]);
    fx.write(".env.first", "first");
    fx.write(".env.second", "second");
    let repo = Repo::open(fx.path()).unwrap();
    let target = sibling(&fx, "source-changed");
    let action = Action::WorktreeAdd {
        path: target.clone(),
        branch: "source-changed".into(),
        create: true,
        start: None,
        copy: Some(oxbow_core::worktrees::WorktreeCopy {
            source: fx.path().display().to_string(),
            paths: vec![".env.first".into(), ".env.second".into()],
        }),
    };
    let result = repo
        .perform_with(
            &action,
            &mut |event| {
                if matches!(
                    event,
                    oxbow_core::ActionEvent::Part {
                        state: oxbow_core::action::PartState::Done,
                        ..
                    }
                ) {
                    fx.git(&["add", "-f", ".env.second"]);
                }
            },
            &Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
    assert!(result.contains("copied 1 of 2"), "{result}");
    let target = Path::new(&target);
    assert!(target.join(".env.first").exists());
    assert!(!target.join(".env.second").exists());
}

#[test]
fn copying_one_ignored_file_uses_a_singular_count() {
    let mut fx = repo_with_branch();
    fx.commit(".gitignore", ".env.local\n", "Ignore a local file");
    fx.write(".env.local", "local settings");
    let action = Action::WorktreeAdd {
        path: sibling(&fx, "with-one-file"),
        branch: "with-one-file".into(),
        create: true,
        start: None,
        copy: Some(oxbow_core::worktrees::WorktreeCopy {
            source: fx.path().display().to_string(),
            paths: vec![".env.local".into()],
        }),
    };
    let result = Repo::open(fx.path()).unwrap().perform(&action).unwrap();
    assert_eq!(result, "Created with-one-file and copied 1 of 1 file.");
}

#[test]
fn stopping_copy_leaves_the_linked_worktree_and_files_already_copied() {
    let mut fx = repo_with_branch();
    fx.write(".gitignore", ".env.*\n");
    fx.git(&["add", ".gitignore"]);
    fx.git(&["commit", "-qm", "Ignore local files"]);
    let repo = Repo::open(fx.path()).unwrap();
    let linked = sibling(&fx, "linked-source");
    repo.perform(&Action::WorktreeAdd {
        path: linked.clone(),
        branch: "source".into(),
        create: true,
        start: None,
        copy: None,
    })
    .unwrap();
    let linked_repo = Repo::open(&linked).unwrap();
    std::fs::write(Path::new(&linked).join(".env.first"), "from linked").unwrap();
    std::fs::write(Path::new(&linked).join(".env.second"), "not copied").unwrap();
    let target = PathBuf::from(sibling(&fx, "stopped-copy"));
    let action = Action::WorktreeAdd {
        path: target.display().to_string(),
        branch: "target".into(),
        create: true,
        start: None,
        copy: Some(oxbow_core::worktrees::WorktreeCopy {
            source: linked,
            paths: vec![".env.first".into(), ".env.second".into()],
        }),
    };
    let cancel = Arc::new(AtomicBool::new(false));
    let result = linked_repo
        .perform_with(
            &action,
            &mut |event| {
                if matches!(
                    event,
                    oxbow_core::ActionEvent::Part {
                        state: oxbow_core::action::PartState::Done,
                        ..
                    }
                ) {
                    cancel.store(true, std::sync::atomic::Ordering::Relaxed);
                }
            },
            &cancel,
        )
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(target.join(".env.first")).unwrap(),
        "from linked"
    );
    assert!(!target.join(".env.second").exists());
    assert!(
        result.contains("copied 1 of 2") && result.contains("\".env.second\" (stopped)"),
        "{result}"
    );
    assert!(Repo::open(target).is_ok());
}

#[test]
fn stopping_worktree_add_before_it_runs_does_not_create_the_folder_or_copy_files() {
    let mut fx = repo_with_branch();
    fx.write(".gitignore", ".env\n");
    fx.git(&["add", ".gitignore"]);
    fx.git(&["commit", "-qm", "Ignore local files"]);
    fx.write(".env", "private settings");
    let repo = Repo::open(fx.path()).unwrap();
    let target = sibling(&fx, "stopped-add");
    let action = Action::WorktreeAdd {
        path: target.clone(),
        branch: "stop-now".into(),
        create: true,
        start: None,
        copy: Some(oxbow_core::worktrees::WorktreeCopy {
            source: fx.path().display().to_string(),
            paths: vec![".env".into()],
        }),
    };
    let cancel = Arc::new(AtomicBool::new(true));
    assert!(matches!(
        repo.perform_with(&action, &mut |_| {}, &cancel),
        Err(Error::Cancelled)
    ));
    assert!(!Path::new(&target).exists());
    assert_eq!(
        std::fs::read_to_string(fx.path().join(".env")).unwrap(),
        "private settings"
    );
}

#[test]
fn adding_a_worktree_checks_the_branch_out_in_a_new_folder() {
    let fx = repo_with_branch();
    let repo = Repo::open(fx.path()).unwrap();
    let path = sibling(&fx, "repo-fix-login");
    let add = Action::WorktreeAdd {
        path: path.clone(),
        branch: "fix/login".into(),
        create: false,
        start: None,
        copy: None,
    };
    assert_eq!(shown(&repo, &add), ["git worktree add ../repo-fix-login fix/login"]);
    repo.perform(&add).unwrap();

    let list = repo.worktrees().unwrap();
    assert_eq!(list.len(), 2);
    assert!(list[0].main && list[0].current);
    assert_eq!(list[0].branch.as_deref(), Some("main"));
    assert_eq!(list[1].name, "repo-fix-login");
    assert_eq!(list[1].branch.as_deref(), Some("fix/login"));
    assert!(!list[1].main && !list[1].current && !list[1].missing);
    assert!(std::path::Path::new(&path).join("app.rs").is_file());

    // The history knows them too, and they are not in the Operation Log.
    let history = repo.history(&HistoryOptions::default()).unwrap();
    assert_eq!(history.worktrees.len(), 2);
    assert!(repo.operation_log().unwrap().is_empty());
}

#[test]
fn a_new_branch_is_made_where_asked() {
    let mut fx = repo_with_branch();
    let first = fx.git(&["rev-parse", "fix/login"]);
    fx.git(&["tag", "fix/login", "refs/heads/main"]);
    let repo = Repo::open(fx.path()).unwrap();
    let add = Action::WorktreeAdd {
        path: sibling(&fx, "repo-spike"),
        branch: "spike/cache".into(),
        create: true,
        start: Some("fix/login".into()),
        copy: None,
    };
    assert_eq!(
        shown(&repo, &add),
        ["git worktree add -b spike/cache ../repo-spike refs/heads/fix/login"]
    );
    repo.perform(&add).unwrap();
    assert_eq!(fx.git(&["rev-parse", "spike/cache"]), first);
    let list = repo.worktrees().unwrap();
    assert_eq!(list[1].branch.as_deref(), Some("spike/cache"));
    assert_eq!(list[1].head.as_deref(), Some(first.as_str()));
}

#[test]
fn the_other_folder_opens_as_a_repository_of_its_own() {
    let fx = repo_with_branch();
    let path = sibling(&fx, "repo-fix-login");
    let main = Repo::open(fx.path()).unwrap();
    main.perform(&Action::WorktreeAdd {
        path: path.clone(),
        branch: "fix/login".into(),
        create: false,
        start: None,
        copy: None,
    })
    .unwrap();

    let linked = Repo::open(&path).unwrap();
    let history = linked.history(&HistoryOptions::default()).unwrap();
    assert_eq!(history.head.branch.as_deref(), Some("fix/login"));
    let here: Vec<_> = history.worktrees.iter().filter(|t| t.current).collect();
    assert_eq!(here.len(), 1);
    assert_eq!(here[0].name, "repo-fix-login");
    assert!(history.worktrees[0].main && !history.worktrees[0].current);
}

#[test]
fn a_status_that_fails_is_not_counted_as_no_changes() {
    let fx = repo_with_branch();
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&Action::WorktreeAdd {
        path: sibling(&fx, "repo-broken"),
        branch: "broken".into(),
        create: true,
        start: None,
        copy: None,
    })
    .unwrap();
    // A damaged index: the folder is there, but `git status` can't read it.
    let index = fx.path().join(".git/worktrees/repo-broken/index");
    std::fs::write(&index, "not an index").unwrap();
    let list = repo.worktrees().unwrap();
    let broken = list.iter().find(|w| w.name == "repo-broken").unwrap();
    assert!(!broken.missing);
    assert_eq!(broken.changed, None);
    assert!(broken.status_error.as_deref().is_some_and(|e| e.contains("index")));
    let main = list.iter().find(|w| w.current).unwrap();
    assert_eq!(main.changed, Some(0));
    assert_eq!(main.status_error, None);
}

#[test]
fn removing_a_worktree_with_changes_forces_or_stashes_them() {
    let mut fx = repo_with_branch();
    let repo = Repo::open(fx.path()).unwrap();
    for name in ["repo-a", "repo-b"] {
        repo.perform(&Action::WorktreeAdd {
            path: sibling(&fx, name),
            branch: name.into(),
            create: true,
            start: None,
            copy: None,
        })
        .unwrap();
        let folder = std::path::Path::new(&sibling(&fx, name)).to_path_buf();
        std::fs::write(folder.join("app.rs"), "edited\n").unwrap();
        std::fs::write(folder.join("notes.txt"), "new\n").unwrap();
    }
    let list = repo.worktrees().unwrap();
    assert_eq!(list[1].changed, Some(2));
    assert_eq!(list[2].changed, Some(2));

    // git refuses a plain remove while there are changes.
    let a = sibling(&fx, "repo-a");
    let plain = Action::WorktreeRemove {
        path: a.clone(),
        force: false,
        stash: false,
    };
    assert!(repo.perform(&plain).is_err());
    let forced = Action::WorktreeRemove {
        path: a.clone(),
        force: true,
        stash: false,
    };
    assert_eq!(shown(&repo, &forced), ["git worktree remove --force ../repo-a"]);
    repo.perform(&forced).unwrap();
    assert!(!std::path::Path::new(&a).exists());
    // The branch stays.
    assert!(!fx.git(&["rev-parse", "repo-a"]).is_empty());

    let b = sibling(&fx, "repo-b");
    let stashed = Action::WorktreeRemove {
        path: b.clone(),
        force: true,
        stash: true,
    };
    assert_eq!(
        shown(&repo, &stashed),
        [
            "git -C ../repo-b stash push --include-untracked -m 'repo-b before removing it'",
            "git worktree remove ../repo-b",
        ]
    );
    repo.perform(&stashed).unwrap();
    assert!(!std::path::Path::new(&b).exists());
    assert_eq!(
        fx.git(&["stash", "list", "--format=%s"]),
        "On repo-b: repo-b before removing it"
    );
    assert_eq!(repo.worktrees().unwrap().len(), 1);
}

#[test]
fn locked_missing_and_moved_worktrees() {
    let fx = repo_with_branch();
    let repo = Repo::open(fx.path()).unwrap();
    let path = sibling(&fx, "repo-usb");
    repo.perform(&Action::WorktreeAdd {
        path: path.clone(),
        branch: "fix/login".into(),
        create: false,
        start: None,
        copy: None,
    })
    .unwrap();

    let lock = Action::WorktreeLock {
        path: path.clone(),
        reason: Some("on the USB drive".into()),
    };
    assert_eq!(
        shown(&repo, &lock),
        ["git worktree lock --reason 'on the USB drive' ../repo-usb"]
    );
    repo.perform(&lock).unwrap();
    assert_eq!(repo.worktrees().unwrap()[1].locked.as_deref(), Some("on the USB drive"));

    // Removing a locked one unlocks it first.
    let remove = Action::WorktreeRemove {
        path: path.clone(),
        force: false,
        stash: false,
    };
    assert_eq!(
        shown(&repo, &remove),
        ["git worktree unlock ../repo-usb", "git worktree remove ../repo-usb"]
    );

    repo.perform(&Action::WorktreeUnlock { path: path.clone() }).unwrap();
    assert_eq!(repo.worktrees().unwrap()[1].locked, None);

    // Moved by hand: missing, until git is told where it went.
    let moved = sibling(&fx, "repo-moved");
    std::fs::rename(&path, &moved).unwrap();
    assert!(repo.worktrees().unwrap()[1].missing);
    let repair = Action::WorktreeRepair { path: moved.clone() };
    assert_eq!(shown(&repo, &repair), ["git worktree repair ../repo-moved"]);
    repo.perform(&repair).unwrap();
    let list = repo.worktrees().unwrap();
    assert!(!list[1].missing);
    assert_eq!(list[1].name, "repo-moved");

    // Deleted: prune forgets it, and its branch can be checked out again.
    std::fs::remove_dir_all(&moved).unwrap();
    assert!(repo.worktrees().unwrap()[1].missing);
    assert_eq!(shown(&repo, &Action::WorktreePrune), ["git worktree prune --verbose"]);
    repo.perform(&Action::WorktreePrune).unwrap();
    assert_eq!(repo.worktrees().unwrap().len(), 1);
}

/// The states `folder_states` reads of `trees`, in the order they came.
fn states(repo: &Repo, trees: &[Worktree], cache: &FolderCache, since: Option<SystemTime>) -> Vec<FolderState> {
    let cancel = Arc::new(AtomicBool::new(false));
    let mut out = Vec::new();
    repo.folder_states(trees, &[], cache, since, 4, &cancel, &mut |s| out.push(s))
        .unwrap();
    out
}

/// A repository with a second worktree on `fix/login` at `../repo-fix-login`.
fn with_worktree() -> (Fixture, Repo, String) {
    let fx = repo_with_branch();
    let repo = Repo::open(fx.path()).unwrap();
    let path = sibling(&fx, "repo-fix-login");
    repo.perform(&Action::WorktreeAdd {
        path: path.clone(),
        branch: "fix/login".into(),
        create: false,
        start: None,
        copy: None,
    })
    .unwrap();
    (fx, repo, path)
}

#[test]
fn the_history_lists_the_worktrees_and_their_changes_come_after() {
    let (_fx, repo, path) = with_worktree();
    std::fs::write(std::path::Path::new(&path).join("notes.txt"), "draft\n").unwrap();
    let history = repo.history(&HistoryOptions::default()).unwrap();
    let other = &history.worktrees[1];
    // Not counted yet, which is not the same as no changes.
    assert!(other.pending && other.changed.is_none() && other.status_error.is_none());
    assert!(!history.worktrees[0].pending);

    let read = states(&repo, &history.worktrees, &FolderCache::default(), None);
    assert_eq!(read.len(), 1);
    // git names the folder by its real path: on macOS /private/var/… for the /var/… made here.
    let real = |p: &str| std::fs::canonicalize(p).unwrap();
    assert_eq!((real(&read[0].path), read[0].changed), (real(&path), Some(1)));
    let mut trees = history.worktrees.clone();
    trees[1].take_state(&read[0]);
    assert_eq!(trees, repo.worktrees().unwrap());
}

#[test]
fn a_folder_that_shows_no_change_is_not_read_again_unless_asked_afresh() {
    let (mut fx, repo, path) = with_worktree();
    let folder = std::path::Path::new(&path);
    std::fs::write(folder.join("one.txt"), "1\n").unwrap();
    let trees = repo.worktree_list().unwrap();
    let cache = FolderCache::default();
    assert_eq!(states(&repo, &trees, &cache, None)[0].changed, Some(1));

    // A new file moves neither HEAD nor the index: the kept state answers.
    std::fs::write(folder.join("two.txt"), "2\n").unwrap();
    assert_eq!(states(&repo, &trees, &cache, None)[0].changed, Some(1));
    // Asked afresh, as when the window comes back to the front: read again.
    assert_eq!(
        states(&repo, &trees, &cache, Some(SystemTime::now()))[0].changed,
        Some(2)
    );

    // Staging there changes its index, which is read again by itself.
    std::fs::write(folder.join("three.txt"), "3\n").unwrap();
    fx.git(&["-C", &path, "add", "three.txt"]);
    assert_eq!(states(&repo, &trees, &cache, None)[0].changed, Some(3));
}

#[test]
fn a_stopped_read_of_the_folders_answers_nothing() {
    let (_fx, repo, _path) = with_worktree();
    let trees = repo.worktree_list().unwrap();
    let cancel = Arc::new(AtomicBool::new(true));
    let mut got = Vec::new();
    let result = repo.folder_states(&trees, &[], &FolderCache::default(), None, 4, &cancel, &mut |s| {
        got.push(s)
    });
    assert!(matches!(result, Err(Error::Cancelled)));
    assert!(got.is_empty());
}

#[test]
fn a_stopped_read_runs_no_more_git() {
    let (_fx, repo, _path) = with_worktree();
    let stop = Arc::new(AtomicBool::new(true));
    let result = oxbow_core::cli::stoppable(&stop, || repo.run(&oxbow_core::GitCommand::new(["status"])));
    assert!(matches!(result, Err(Error::Cancelled)));
    let history = oxbow_core::cli::stoppable(&stop, || repo.history(&HistoryOptions::default()));
    assert!(matches!(history, Err(Error::Cancelled)));
}

/// The repository with `fix/login` checked out in a worktree next to it, open there.
fn linked() -> (Fixture, PathBuf, Repo) {
    let fx = repo_with_branch();
    let path = PathBuf::from(sibling(&fx, "repo-login"));
    fx_git(&fx, &["worktree", "add", "-q", path.to_str().unwrap(), "fix/login"]);
    let repo = Repo::open(&path).unwrap();
    (fx, path, repo)
}

fn fx_git(fx: &Fixture, args: &[&str]) {
    let out = std::process::Command::new("git")
        .args(args)
        .current_dir(fx.path())
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
}

#[test]
fn a_worktree_whose_folder_is_gone_says_so_instead_of_reading_half_a_history() {
    let (fx, path, repo) = linked();
    assert_eq!(gone_folder(&path, &[fx.path().to_path_buf()]), None);
    std::fs::remove_dir_all(&path).unwrap();
    assert!(matches!(
        repo.history(&HistoryOptions::default()),
        Err(Error::FolderGone { .. })
    ));

    // Without the repository it belonged to, nothing more is known.
    let gone = gone_folder(&path, &[]).unwrap();
    assert_eq!(gone.why, GoneWhy::Missing);
    assert_eq!(gone.name, "repo-login");
    assert_eq!(gone.worktree, None);

    // The main folder still has its records: the branch, and the folder to open instead.
    let gone = gone_folder(&path, &[fx.path().to_path_buf()]).unwrap();
    assert_eq!(gone.why, GoneWhy::Missing);
    let worktree = gone.worktree.unwrap();
    assert_eq!(worktree.branch.as_deref(), Some("fix/login"));
    assert_eq!(worktree.main_branch.as_deref(), Some("main"));
    assert_eq!(worktree.locked, None);
    let main = worktree.main.unwrap();
    assert!(Path::new(&main).canonicalize().unwrap() == fx.path().canonicalize().unwrap());

    // The window that had the worktree open knows the main folder: its shared Git folder's parent.
    let common = repo.common_dir();
    assert_eq!(common.file_name().and_then(|name| name.to_str()), Some(".git"));
    let known = [common.parent().unwrap().to_path_buf()];
    assert!(gone_folder(&path, &known).unwrap().worktree.is_some());
}

#[test]
fn a_moved_worktree_is_found_next_to_where_it_was_and_reconnected() {
    let (fx, path, _repo) = linked();
    let moved = PathBuf::from(sibling(&fx, "login-old"));
    std::fs::rename(&path, &moved).unwrap();
    let known = [fx.path().to_path_buf()];
    let gone = gone_folder(&path, &known).unwrap();
    assert_eq!(gone.why, GoneWhy::Moved);
    assert_eq!(gone.found.as_deref().map(Path::new), Some(moved.as_path()));

    // Another folder is not taken for it.
    let other = PathBuf::from(sibling(&fx, "something-else"));
    std::fs::create_dir(&other).unwrap();
    let err = reconnect_folder(&path, &other, &known).unwrap_err();
    assert!(err.to_string().contains("isn't the worktree repo-login"), "{err}");

    let open = reconnect_folder(&path, &moved, &known).unwrap();
    assert_eq!(open, moved.canonicalize().unwrap());
    let repo = Repo::open(&open).unwrap();
    assert_eq!(repo.head().unwrap().branch.as_deref(), Some("fix/login"));
    let main = Repo::open(fx.path()).unwrap();
    let list = main.worktrees().unwrap();
    assert!(!list[1].missing);
    assert_eq!(list[1].name, "login-old");
}

#[test]
fn a_moved_main_folder_is_reconnected_with_its_worktrees() {
    let (fx, path, _repo) = linked();
    let moved = fx.path().with_file_name("repo-moved");
    std::fs::rename(fx.path(), &moved).unwrap();
    let known = [path.clone()];
    assert_eq!(gone_folder(fx.path(), &known).unwrap().why, GoneWhy::Missing);
    let open = reconnect_folder(fx.path(), &moved, &known).unwrap();
    // On Windows, gix can return the same folder without the verbatim path prefix.
    assert_eq!(open.canonicalize().unwrap(), moved.canonicalize().unwrap());
    // The worktree finds its repository again.
    let repo = Repo::open(&path).unwrap();
    assert_eq!(repo.head().unwrap().branch.as_deref(), Some("fix/login"));
    std::fs::rename(&moved, fx.path()).unwrap();
}

#[test]
fn a_folder_on_a_disk_that_isnt_connected_names_the_disk() {
    let gone = gone_folder(Path::new("/Volumes/Oxbow Test Disk 7/src/acme"), &[]).unwrap();
    assert_eq!(gone.why, GoneWhy::Disk);
    assert_eq!(gone.disk.as_deref(), Some("Oxbow Test Disk 7"));
    let gone = gone_folder(Path::new("/media/someone/USB 7/acme"), &[]).unwrap();
    assert_eq!(gone.disk.as_deref(), Some("USB 7"));
}

#[test]
fn a_locked_worktree_says_why_it_is_kept() {
    let (fx, path, _repo) = linked();
    fx_git(
        &fx,
        &[
            "worktree",
            "lock",
            "--reason",
            "on the USB drive",
            path.to_str().unwrap(),
        ],
    );
    std::fs::remove_dir_all(&path).unwrap();
    let gone = gone_folder(&path, &[fx.path().to_path_buf()]).unwrap();
    assert_eq!(gone.worktree.unwrap().locked.as_deref(), Some("on the USB drive"));
}

#[test]
fn missing_worktrees_share_main_branch_only_within_one_refresh() {
    let (fx, path, _) = linked();
    let second = path.with_file_name("other-worktree");
    fx_git(&fx, &["worktree", "add", "-b", "other", second.to_str().unwrap()]);
    std::fs::rename(&path, path.with_file_name("moved-one")).unwrap();
    std::fs::rename(&second, path.with_file_name("moved-two")).unwrap();
    let known = [fx.path().to_owned()];
    let mut refresh = oxbow_core::GoneFolders::default();
    let branch = |path: &Path, batch: &mut oxbow_core::GoneFolders| {
        batch.get(path, &known).unwrap().worktree.unwrap().main_branch.unwrap()
    };
    assert_eq!(branch(&path, &mut refresh), "main");
    fx_git(&fx, &["switch", "-c", "next"]);
    assert_eq!(branch(&second, &mut refresh), "main");
    assert_eq!(branch(&second, &mut Default::default()), "next");
}
