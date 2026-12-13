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
        id: id.clone(),
        message: scan.stashes[0].summary.clone(),
        recovery: true,
    })
    .unwrap();
    assert_eq!(repo.stashes().unwrap()[0].id, id);
    assert!(fx.git(&["status", "--porcelain"]).is_empty());
}
