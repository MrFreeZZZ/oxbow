mod support;
use oxbow_core::{Action, Repo};
use support::Fixture;

#[test]
fn recover_a_dropped_stash_with_new_files_without_applying_it() {
    let mut fx = Fixture::new();
    fx.commit("file", "initial", "Base");
    fx.write("file", "staged");
    fx.git(&["add", "file"]);
    fx.write("extra", "new file");
    fx.git(&["stash", "push", "-u", "-m", "Keep me"]);
    let id = fx.git(&["rev-parse", "refs/stash"]);
    fx.git(&["stash", "drop"]);
    fx.write("file", "current");
    let repo = Repo::open(fx.path()).unwrap();
    let found = repo.recovery_scan(|_| {}).unwrap();
    assert_eq!(found.stashes.len(), 1);
    assert_eq!(found.stashes[0].id, id);
    assert!(found.commits.is_empty());
    assert!(repo.commit_detail(&id).unwrap().files.iter().any(|f| f.path == "extra"));
    let action = Action::StashStore {
        drop_id: None,
        recovery: true,
        id: id.clone(),
        message: "On main: Keep me".into(),
    };
    repo.perform(&action).unwrap();
    assert_eq!(repo.stashes().unwrap()[0].id, id);
    assert_eq!(std::fs::read_to_string(fx.path().join("file")).unwrap(), "current");
    assert!(!fx.path().join("extra").exists());
    assert!(repo.perform(&action).is_err());
    let after = repo.recovery_scan(|_| {}).unwrap();
    assert!(after.stashes.is_empty() && after.commits.is_empty());
    let step = repo.operation_log().unwrap().remove(0);
    repo.perform(&Action::Restore {
        id: step.id,
        after: false,
    })
    .unwrap();
    assert!(repo.stashes().unwrap().is_empty());
}

#[test]
fn scan_finds_an_unlogged_commit_and_skips_reflog_entries_and_snapshots() {
    let mut fx = Fixture::new();
    let base = fx.commit("a", "base", "Start");
    fx.commit("b", "lost", "Reset me");
    fx.git(&["reset", "--hard", &base]);
    let other = fx.git(&["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Other"]);
    let merge = fx.git(&[
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "HEAD",
        "-p",
        &other,
        "-m",
        "WIP on main: ordinary merge",
    ]);
    let repo = Repo::open(fx.path()).unwrap();
    let rows = repo.recovery_scan(|_| {}).unwrap();
    assert!(rows.stashes.is_empty());
    assert!(rows.commits.iter().any(|e| e.id == merge));
    assert!(rows.commits.iter().all(|e| e.summary != "Reset me"));
    assert!(
        repo.plan(&Action::StashStore {
            drop_id: None,
            recovery: true,
            id: merge,
            message: "Not a stash".into()
        })
        .is_err()
    );
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), base);
    assert!(fx.git(&["status", "--porcelain"]).is_empty());
}

#[test]
fn staged_blobs_preview_and_export_without_a_path_or_a_checkout() {
    let mut fx = Fixture::new();
    fx.commit("a", "base", "Start");
    fx.write("a", "staged only\n");
    std::fs::write(fx.path().join("b"), [0, 255, 1]).unwrap();
    fx.git(&["add", "a", "b"]);
    let text = fx.git(&["rev-parse", ":a"]);
    let binary = fx.git(&["rev-parse", ":b"]);
    fx.git(&["reset", "--hard", "HEAD"]);
    let repo = Repo::open(fx.path()).unwrap();
    let result = repo.recovery_scan(|_| {}).unwrap();
    assert!(result.files.iter().any(|b| b.id == binary && b.size == 3));
    assert!(result.files.iter().any(|b| b.id == text));
    assert_eq!(repo.lost_file_text(&text).unwrap().as_deref(), Some("staged only\n"));
    assert_eq!(repo.lost_file_text(&binary).unwrap(), None);
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("export");
    repo.save_lost_file(&binary, &path).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), [0, 255, 1]);
    assert!(repo.save_lost_file(&fx.git(&["rev-parse", "HEAD"]), &path).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), [0, 255, 1]);
    assert!(fx.git(&["status", "--porcelain"]).is_empty());
}

#[test]
fn a_backup_uses_the_reviewed_tip_and_never_overwrites_an_existing_branch() {
    let mut fx = Fixture::new();
    let base = fx.commit("a", "base", "Start");
    let tip = fx.commit("a", "tip", "Next");
    let repo = Repo::open(fx.path()).unwrap();
    let backup = oxbow_core::plan::BackupBranch {
        name: "backup/main-before-reset".into(),
        source: Some("main".into()),
        commit: tip.clone(),
    };
    let action = Action::Reset {
        commit: base.clone(),
        mode: oxbow_core::ResetMode::Hard,
    };
    let plan = repo.plan_with_backup(&action, Some(&backup)).unwrap();
    assert_eq!(plan.commands.len(), 2);
    assert_eq!(
        plan.commands[0].args,
        ["branch", "--no-track", "backup/main-before-reset", &tip]
    );
    fx.git(&["branch", "backup/main-before-reset", &base]);
    assert!(repo.plan_with_backup(&action, Some(&backup)).is_err());
    fx.git(&["branch", "-D", "backup/main-before-reset"]);
    fx.git(&["switch", "-c", "different"]);
    assert!(repo.plan_with_backup(&action, Some(&backup)).is_err());
    fx.git(&["switch", "main"]);
    fx.commit("a", "moved", "Later");
    assert!(repo.plan_with_backup(&action, Some(&backup)).is_err());
}

#[test]
fn rebase_with_a_backup_preserves_the_original_tip_even_with_update_refs() {
    let mut fx = Fixture::new();
    fx.commit("base", "base", "Start");
    fx.git(&["branch", "topic"]);
    fx.commit("a", "main", "Main");
    fx.git(&["switch", "topic"]);
    let old = fx.commit("b", "topic", "Topic");
    fx.git(&["config", "rebase.updateRefs", "true"]);
    let repo = Repo::open(fx.path()).unwrap();
    let action = Action::Merge {
        branch: "refs/heads/main".into(),
        method: oxbow_core::MergeMethod::Rebase,
        message: None,
    };
    let backup = oxbow_core::plan::BackupBranch {
        name: "backup/topic-before-rebase".into(),
        source: Some("topic".into()),
        commit: old.clone(),
    };
    repo.perform_with_backup(&action, &mut |_| {}, &Default::default(), false, Some(&backup))
        .unwrap();
    assert_eq!(fx.git(&["rev-parse", "backup/topic-before-rebase"]), old);
    assert_ne!(fx.git(&["rev-parse", "HEAD"]), old);
    assert_eq!(repo.operation_log().unwrap().len(), 1);
}

#[test]
fn deleting_an_unmerged_branch_keeps_its_tip_in_the_requested_backup() {
    let mut fx = Fixture::new();
    let main = fx.commit("a", "base", "Start");
    fx.git(&["switch", "-c", "dev"]);
    let old = fx.commit("a", "new", "Work");
    fx.git(&["switch", "main"]);
    let repo = Repo::open(fx.path()).unwrap();
    let backup = oxbow_core::plan::BackupBranch {
        name: "backup/dev-before-delete".into(),
        source: Some("dev".into()),
        commit: old.clone(),
    };
    let action = Action::DeleteBranch {
        name: "dev".into(),
        force: true,
        upstream: None,
    };
    repo.perform_with_backup(&action, &mut |_| {}, &Default::default(), false, Some(&backup))
        .unwrap();
    assert_eq!(fx.git(&["rev-parse", &backup.name]), old);
    assert!(fx.git(&["branch", "--list", "dev"]).is_empty());
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), main);
}

#[test]
fn stop_interrupts_a_scan_before_fsck() {
    let mut fx = Fixture::new();
    fx.commit("a", "base", "Start");
    let repo = Repo::open(fx.path()).unwrap();
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let result = oxbow_core::cli::stoppable(&stop, || {
        repo.recovery_scan(|stage| {
            if stage.contains("object database") {
                stop.store(true, std::sync::atomic::Ordering::Relaxed);
            }
        })
    });
    assert!(matches!(result, Err(oxbow_core::Error::Cancelled)));
}

#[test]
fn a_later_rebase_does_not_move_an_existing_backup() {
    let mut fx = Fixture::new();
    fx.commit("base", "base", "Base");
    fx.git(&["branch", "topic"]);
    fx.commit("a", "main", "Main");
    fx.git(&["switch", "topic"]);
    let old = fx.commit("b", "topic", "Topic");
    fx.git(&["branch", "backup/topic-before-delete", &old]);
    fx.git(&["config", "rebase.updateRefs", "true"]);
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&Action::Merge {
        branch: "refs/heads/main".into(),
        method: oxbow_core::MergeMethod::Rebase,
        message: None,
    })
    .unwrap();
    assert_eq!(fx.git(&["rev-parse", "backup/topic-before-delete"]), old);
    assert_ne!(fx.git(&["rev-parse", "topic"]), old);
}

#[test]
fn stash_visited_in_head_is_recoverable_only_after_it_is_dropped() {
    let mut fx = Fixture::new();
    fx.commit("a", "base", "Start");
    fx.write("a", "changed");
    fx.write("extra", "untracked");
    fx.git(&["stash", "push", "-u", "-m", "Inspect"]);
    let id = fx.git(&["rev-parse", "refs/stash"]);
    fx.git(&["switch", "--detach", &id]);
    fx.git(&["switch", "main"]);
    let repo = Repo::open(fx.path()).unwrap();
    assert!(repo.recovery_scan(|_| {}).unwrap().stashes.is_empty());
    fx.git(&["stash", "drop"]);
    assert!(repo.reflog_entries().unwrap().iter().any(|e| e.id == id));
    let scan = repo.recovery_scan(|_| {}).unwrap();
    assert!(scan.commits.is_empty());
    assert_eq!(scan.stashes.len(), 1);
    assert_eq!(scan.stashes[0].id, id);
    repo.perform(&Action::StashStore {
        drop_id: None,
        id: id.clone(),
        message: scan.stashes[0].summary.clone(),
        recovery: true,
    })
    .unwrap();
    assert_eq!(repo.stashes().unwrap()[0].id, id);
    assert!(fx.git(&["status", "--porcelain"]).is_empty());
}

#[test]
fn export_refuses_links_directories_relative_paths_and_git_metadata() {
    let mut fx = Fixture::new();
    fx.commit("a", "base", "Start");
    let id = fx.git(&["rev-parse", "HEAD:a"]);
    let repo = Repo::open(fx.path()).unwrap();
    let folder = tempfile::tempdir().unwrap();
    let target = folder.path().join("export");
    std::fs::write(&target, b"preserve").unwrap();
    for path in [
        std::path::Path::new("relative"),
        folder.path(),
        &fx.path().join(".git/hooks/post-checkout"),
        &fx.path().join(".git/config"),
    ] {
        assert!(repo.save_lost_file(&id, path).is_err());
    }
    #[cfg(unix)]
    {
        let link = folder.path().join("link");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(repo.save_lost_file(&id, &link).is_err());
        let meta = folder.path().join("meta");
        std::os::unix::fs::symlink(fx.path().join(".git"), &meta).unwrap();
        assert!(repo.save_lost_file(&id, &meta.join("hooks/post-checkout")).is_err());
    }
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let cancelled = oxbow_core::cli::stoppable(&stop, || repo.save_lost_file(&id, &target));
    assert!(matches!(cancelled, Err(oxbow_core::Error::Cancelled)));
    assert_eq!(std::fs::read(&target).unwrap(), b"preserve");
    repo.save_lost_file(&id, &target).unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"base");
}

#[test]
fn large_non_blobs_are_errors_and_large_and_invalid_utf8_files_export_verbatim() {
    let mut fx = Fixture::new();
    fx.commit("a", "base", "Start");
    let large = vec![b'x'; 8 * 1024 * 1024 + 1];
    std::fs::write(fx.path().join("large"), &large).unwrap();
    std::fs::write(fx.path().join("invalid"), [0xff, 0x80]).unwrap();
    let commit = fx.git(&["commit-tree", "HEAD^{tree}", "-F", "large"]);
    let repo = Repo::open(fx.path()).unwrap();
    assert!(repo.lost_file_text(&commit).is_err());
    let folder = tempfile::tempdir().unwrap();
    let target = folder.path().join("export");
    for name in ["invalid", "large"] {
        let id = fx.git(&["hash-object", "-w", name]);
        assert_eq!(repo.lost_file_text(&id).unwrap(), None);
        repo.save_lost_file(&id, &target).unwrap();
        assert_eq!(
            std::fs::read(&target).unwrap(),
            std::fs::read(fx.path().join(name)).unwrap()
        );
    }
}

#[test]
fn fsck_errors_and_objects_disappearing_during_scan_leave_other_candidates() {
    let mut fx = Fixture::new();
    fx.commit("a", "base", "Start");
    let missing = fx.git(&["rev-parse", "HEAD:a"]);
    let keep = fx.git(&["commit-tree", "HEAD^{tree}", "-m", "Keep"]);
    let remove = fx.git(&["commit-tree", "HEAD^{tree}", "-m", "Remove"]);
    fx.write("anonymous", "found");
    let found = fx.git(&["hash-object", "-w", "anonymous"]);
    fx.write("anonymous", "vanished");
    let vanished = fx.git(&["hash-object", "-w", "anonymous"]);
    let unlink = |id: &str| {
        std::fs::remove_file(fx.path().join(".git/objects").join(&id[..2]).join(&id[2..])).unwrap();
    };
    unlink(&missing);
    let fsck = std::process::Command::new("git")
        .current_dir(fx.path())
        .args(["fsck", "--no-reflogs", "--unreachable", "--no-progress"])
        .output()
        .unwrap();
    assert!(!fsck.status.success());
    assert!(String::from_utf8_lossy(&fsck.stdout).contains(&keep));
    let repo = Repo::open(fx.path()).unwrap();
    let result = repo
        .recovery_scan(|stage| {
            if stage.contains("file contents") {
                unlink(&vanished);
            }
            if stage.contains("commit") {
                unlink(&remove);
            }
        })
        .unwrap();
    assert_eq!(result.commits.len(), 1);
    assert_eq!(result.commits[0].id, keep);
    assert_eq!(result.files.len(), 1);
    assert_eq!(result.files[0].id, found);
}

#[test]
fn octopus_merge_is_neither_a_stash_nor_a_source_of_untracked_files() {
    let mut fx = Fixture::new();
    let base = fx.commit("a", "base", "Start");
    let side = fx.git(&["commit-tree", "HEAD^{tree}", "-p", &base, "-m", "index on main: side"]);
    fx.write("third-only", "third");
    fx.git(&["add", "third-only"]);
    let tree = fx.git(&["write-tree"]);
    let third = fx.git(&["commit-tree", &tree, "-m", "Unrelated root"]);
    let merge = fx.git(&[
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        &base,
        "-p",
        &side,
        "-p",
        &third,
        "-m",
        "Octopus",
    ]);
    let repo = Repo::open(fx.path()).unwrap();
    let recovery = repo.recovery_scan(|_| {}).unwrap();
    assert!(recovery.stashes.is_empty());
    assert!(recovery.commits.iter().any(|e| e.id == merge && e.parents.len() == 3));
    assert!(repo.commit_detail(&merge).unwrap().files.is_empty());
}

#[test]
fn reftable_keeps_live_stashes_and_their_parents_out_of_recovery() {
    let mut fx = Fixture::files();
    fx.commit("a", "base", "Start");
    let mut ids = Vec::new();
    for name in ["first", "second"] {
        fx.write("a", name);
        fx.write("extra", name);
        fx.git(&["stash", "push", "-u", "-m", name]);
        ids.push(fx.git(&["rev-parse", "refs/stash"]));
    }
    if !fx.migrate_to_reftable() {
        return;
    }
    let repo = Repo::open(fx.path()).unwrap();
    let scan = repo.recovery_scan(|_| {}).unwrap();
    assert!(scan.stashes.is_empty() && scan.commits.is_empty());
    let stashes = repo.stashes().unwrap();
    assert_eq!(stashes.len(), 2);
    assert_eq!(stashes[0].id, ids[1]);
    assert_eq!(stashes[1].id, ids[0]);
    // Git 2.50 can resolve the older selector to the newest entry after migration.
    let apply = Action::StashApply {
        index: 1,
        id: ids[0].clone(),
        pop: true,
        keep_index: false,
    };
    if fx.git(&["rev-parse", "stash@{1}"]) == ids[0] {
        repo.plan(&apply).unwrap();
        fx.git(&["stash", "drop", "stash@{1}"]);
    } else {
        let error = repo.perform(&apply).unwrap_err();
        assert!(error.to_string().contains("could not resolve stash@{1}"), "{error}");
        assert_eq!(repo.stashes().unwrap(), stashes);
        assert_eq!(fx.git(&["status", "--porcelain"]), "");
        // Delete by reflog position without relying on revision lookup.
        fx.git(&["reflog", "delete", "--rewrite", "--updateref", "refs/stash@{1}"]);
    }
    let recovered = repo.recovery_scan(|_| {}).unwrap().stashes;
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].id, ids[0]);
}

#[test]
fn recovery_uses_original_blob_bytes_and_size_despite_replace_refs() {
    let mut fx = Fixture::new();
    fx.commit("base", "Start", "Start");
    fx.write("a", "original");
    let id = fx.git(&["hash-object", "-w", "a"]);
    fx.write("a", "a longer substitute");
    let replacement = fx.git(&["hash-object", "-w", "a"]);
    fx.git(&["replace", &id, &replacement]);
    let repo = Repo::open(fx.path()).unwrap();
    let output = fx.path().join("export");
    repo.save_lost_file(&id, &output).unwrap();
    assert_eq!(std::fs::read(&output).unwrap(), b"original");
    assert_eq!(repo.lost_file_text(&id).unwrap().as_deref(), Some("original"));
    let scan = repo.recovery_scan(|_| {}).unwrap();
    assert!(scan.files.iter().any(|file| file.id == id && file.size == 8));
}

#[test]
fn broken_stash_ref_does_not_hide_other_recoverable_work() {
    let mut fx = Fixture::new();
    fx.commit("a", "base", "Start");
    let lost = fx.git(&["commit-tree", "HEAD^{tree}", "-m", "Unrelated"]);
    fx.write(".git/refs/stash", "invalid\n");
    let repo = Repo::open(fx.path()).unwrap();
    let scan = repo.recovery_scan(|_| {}).unwrap();
    assert!(scan.commits.iter().any(|entry| entry.id == lost));
}
