//! Reads of the working copy: changes and their diffs, file previews, submodules and
//! worktrees, and the checks shown before an action.

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use oxbow_core::worktree::WorkingCounts;
use oxbow_core::{
    ChangelistEdit, Changelists, CommitBrief, DeletionCheck, DiffPage, FileDiff, MergePreview, PatchPreview, Side,
    Source, StashCheck, WorkingTree,
};
use serde::Serialize;
use tauri::State;

use crate::session::{RepoRequest, Session, at, current, current_full, read};
use crate::{CommandResult, open_in};

/// Bytes of one side of a picture read at most to preview it.
const MAX_PREVIEW_BYTES: u64 = 32 * 1024 * 1024;

fn read_preview(repo: &oxbow_core::Repo, source: &Source, max_bytes: Option<u64>) -> oxbow_core::Result<Vec<u8>> {
    repo.read_source_within(source, max_bytes.unwrap_or(MAX_PREVIEW_BYTES).min(MAX_PREVIEW_BYTES))
}

/// The bytes of one side of a file diff, for an image or a bounded code preview.
#[tauri::command]
pub(crate) async fn source_bytes(
    window: RepoRequest,
    session: State<'_, Session>,
    source: Source,
    max_bytes: Option<u64>,
) -> CommandResult<tauri::ipc::Response> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read a file", move || {
        read_preview(&repo, &source, max_bytes)
    })
    .await
    .map(tauri::ipc::Response::new)
}

#[cfg(test)]
#[test]
fn source_preview_honors_both_the_requested_limit_and_the_backend_limit() {
    let fixture = oxbow_core::cli::private_temp_folder("oxbow-preview-limit-").unwrap();
    assert!(
        std::process::Command::new("git")
            .arg("init")
            .current_dir(fixture.path())
            .output()
            .unwrap()
            .status
            .success()
    );
    let repo = oxbow_core::Repo::open(fixture.path()).unwrap();
    let file = std::fs::File::create(fixture.path().join("preview")).unwrap();
    let source = Source::Worktree { path: "preview".into() };
    file.set_len(MAX_PREVIEW_BYTES + 1).unwrap();
    for max in [None, Some(u64::MAX)] {
        assert!(
            read_preview(&repo, &source, max)
                .unwrap_err()
                .to_string()
                .contains("big to preview")
        );
    }
    file.set_len(16).unwrap();
    assert!(read_preview(&repo, &source, Some(15)).is_err());
    assert_eq!(read_preview(&repo, &source, Some(16)).unwrap(), vec![0; 16]);
}

#[tauri::command]
pub(crate) async fn filtered_diff(
    window: RepoRequest,
    session: State<'_, Session>,
    sources: [Source; 2],
    filters: oxbow_core::text_filters::Filters,
    lane: String,
) -> CommandResult<oxbow_core::text_filters::FilteredDiff> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, Some(lane));
    read(&window, at(&repo), "Compare filtered text", move || {
        repo.filtered_diff(sources, filters, &cancel)
    })
    .await
}

#[tauri::command]
pub(crate) async fn preview_filter(
    rule: oxbow_core::text_filters::Rule,
    sample: Option<String>,
) -> CommandResult<(String, String)> {
    tauri::async_runtime::spawn_blocking(move || rule.preview(sample))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

/// Lines of one side of a file diff and how many it has, for the unchanged lines between hunks.
#[tauri::command]
pub(crate) async fn source_lines(
    window: RepoRequest,
    session: State<'_, Session>,
    source: Source,
    start: u32,
    count: u32,
) -> CommandResult<oxbow_core::SourceLines> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read unchanged lines", move || {
        repo.read_lines(&source, start, count)
    })
    .await
}

/// Counts for the old sides of a batch of diffs; an unreadable file has no count.
#[tauri::command]
pub(crate) async fn source_totals(
    window: RepoRequest,
    session: State<'_, Session>,
    sources: Vec<Source>,
) -> CommandResult<Vec<Option<u32>>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Count unchanged lines", move || {
        Ok(repo.source_totals(&sources))
    })
    .await
}

/// Open one side of a file diff in the app the system picks for it: the working-tree file as it
/// is, any other version from a copy in a temporary folder named after it.
#[tauri::command]
pub(crate) async fn open_source(
    window: RepoRequest,
    session: State<'_, Session>,
    source: Source,
    path: String,
    label: String,
) -> CommandResult<()> {
    let repo = current(&session, &window)?;
    let file = match &source {
        Source::Worktree { path } => open_in::working_file(repo.workdir(), path)?,
        Source::Blob { id } => {
            let data = read(&window, at(&repo), "Read a file", {
                let source = source.clone();
                move || repo.read_source(&source)
            })
            .await?;
            let name = Path::new(&path)
                .file_name()
                .map_or_else(|| "file".into(), |n| n.to_string_lossy().into_owned());
            let short: String = id.chars().take(7).collect();
            // `logo.png` becomes `logo (old a3f9c21).png`, so the app's window says which one it is.
            let named = match name.rsplit_once('.') {
                Some((stem, ext)) if !stem.is_empty() => format!("{stem} ({label} {short}).{ext}"),
                _ => format!("{name} ({label} {short})"),
            };
            let dir = oxbow_core::cli::private_temp_dir()
                .map_err(|err| err.to_string())?
                .join("versions");
            oxbow_core::cli::create_private_dir(&dir).map_err(|err| err.to_string())?;
            let file = dir.join(named);
            oxbow_core::cli::write_private(&file, &data).map_err(|err| err.to_string())?;
            file
        }
    };
    tauri::async_runtime::spawn_blocking(move || open_in::open_default(&file, window))
        .await
        .map_err(|err| err.to_string())?
}

/// Your latest commit messages, for ↑ in the commit message box.
#[tauri::command]
pub(crate) async fn recent_messages(window: RepoRequest, session: State<'_, Session>) -> CommandResult<Vec<String>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read recent commit messages", move || {
        repo.recent_messages(50)
    })
    .await
}

#[tauri::command]
pub(crate) async fn working_tree(window: RepoRequest, session: State<'_, Session>) -> CommandResult<WorkingTree> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read the changes", move || repo.working_tree()).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkingSnapshot {
    snapshot: u64,
    changes: Arc<WorkingTree>,
    changes_stamp: String,
}

/// Refresh the working files after a write to the index, independently of History and paging.
#[tauri::command]
pub(crate) async fn working_snapshot(
    window: RepoRequest,
    session: State<'_, Session>,
) -> CommandResult<WorkingSnapshot> {
    let snapshot = session.snapshots.fetch_add(1, Ordering::Relaxed) + 1;
    let (repo, seen, cancel) = session
        .slot(&window, |slot| {
            (
                slot.repo.clone(),
                slot.worktree_seen(),
                slot.lane("changes-snapshot".to_owned()),
            )
        })
        .ok_or("No repository is open")?;
    let repo = repo.ok_or("No repository is open")?;
    let stop = cancel.clone();
    let mut kept = read(&window, at(&repo), "Read the changes after staging", move || {
        oxbow_core::cli::stoppable(&stop, || repo.working_changes(snapshot, seen))
    })
    .await?;
    let changes = kept.changes.clone();
    let stamp = kept.stamp.clone();
    session
        .slot(&window, |slot| {
            if seen != slot.worktree_seen() {
                kept.invalidate();
            }
            !cancel.load(Ordering::Relaxed) && slot.keep_index_changes(kept)
        })
        .filter(|kept| *kept)
        .ok_or_else(|| oxbow_core::Error::Cancelled.to_string())?;
    Ok(WorkingSnapshot {
        snapshot,
        changes,
        changes_stamp: stamp,
    })
}

/// Counts in the same order as the staged and unstaged files listed by `snapshot`.
/// A stale or inactive tab receives no counts.
#[tauri::command]
pub(crate) async fn working_counts(
    window: RepoRequest,
    session: State<'_, Session>,
    snapshot: u64,
    lane: Option<String>,
) -> CommandResult<Option<WorkingCounts>> {
    let repo = current(&session, &window)?;
    let Some(address) = window.address.as_ref() else {
        return Ok(None);
    };
    let request = session.with_active_slot(address, |slot| {
        let tree = slot.count_snapshot(snapshot)?;
        let cancel = slot.lane(lane.unwrap_or_else(|| "changes-counts".into()));
        Some((tree, cancel))
    });
    let Some((tree, cancel)) = request.flatten() else {
        return Ok(None);
    };
    if tree.counted {
        return Ok(Some(WorkingCounts::from_tree(&tree)));
    }
    let stop = cancel.clone();
    let counted = read(&window, at(&repo), "Count the changed lines", move || {
        oxbow_core::cli::stoppable(&stop, || repo.working_counts(&tree))
    })
    .await?;
    // Kept for the diffs of the same reading, and for the next reload while nothing changes.
    let kept = session.with_active_slot(address, |slot| slot.keep_working_counts(snapshot, &cancel, &counted));
    Ok((kept == Some(true)).then_some(counted))
}

#[tauri::command]
pub(crate) async fn working_diff(
    window: RepoRequest,
    session: State<'_, Session>,
    path: String,
    side: Side,
    whole_file: bool,
    full: Option<bool>,
) -> CommandResult<FileDiff> {
    let repo = current_full(&session, &window, full)?;
    read(&window, at(&repo), "Read a change", move || {
        repo.working_diff(&path, side, whole_file)
    })
    .await
}

/// How the submodule at `path` moved from `old` to `new`, for its card in the sidebar's panel.
#[tauri::command]
pub(crate) async fn submodule_move(
    window: RepoRequest,
    session: State<'_, Session>,
    path: String,
    old: Option<String>,
    new: Option<String>,
    changed: Option<usize>,
) -> CommandResult<oxbow_core::SubmoduleMove> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read a submodule", move || {
        Ok(repo.submodule_move(&path, old.as_deref(), new.as_deref(), changed))
    })
    .await
}

/// The submodules alone, for Retry after History couldn't read them.
#[tauri::command]
pub(crate) async fn submodules(
    window: RepoRequest,
    session: State<'_, Session>,
) -> CommandResult<Vec<oxbow_core::Submodule>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read the submodules", move || {
        repo.read_submodules()
    })
    .await
}

/// The worktrees alone, with their counts of changed files, for Retry after History couldn't
/// read them.
#[tauri::command]
pub(crate) async fn worktrees(
    window: RepoRequest,
    session: State<'_, Session>,
) -> CommandResult<Vec<oxbow_core::Worktree>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read the worktrees", move || repo.worktrees()).await
}

/// Submodules whose recorded commit is on none of their remotes, for the warning before a push.
#[tauri::command]
pub(crate) async fn unpushed_submodules(
    window: RepoRequest,
    session: State<'_, Session>,
) -> CommandResult<Vec<oxbow_core::submodules::UnpushedSubmodule>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Check submodules for unpushed commits", move || {
        Ok(repo.unpushed_submodules())
    })
    .await
}

/// The diffs of several files on one side of the working copy, for the Summary tab.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn working_diff_page(
    window: RepoRequest,
    session: State<'_, Session>,
    paths: Vec<String>,
    side: Side,
    whole_file: bool,
    snapshot: Option<u64>,
    from: usize,
    budget: usize,
    lane: Option<String>,
) -> CommandResult<DiffPage> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, lane);
    // The files as the history just read them, when the panel shows that reading.
    let tree = snapshot.and_then(|id| session.slot(&window, |slot| slot.working_snapshot(id)).flatten());
    let page = read(&window, at(&repo), "Read a change", move || {
        let tree = match tree {
            Some(tree) => tree,
            None if snapshot.is_some() => return Err(oxbow_core::Error::Cancelled),
            None => Arc::new(repo.working_files_passive()?),
        };
        repo.working_diff_page(&tree, &paths, side, whole_file, from, budget, &cancel)
    })
    .await?;
    session.queue_undo_warmup(&window);
    Ok(page)
}

/// The changelists and what each holds of the unstaged files: of the files the history just read
/// when `snapshot` is that reading.
#[tauri::command]
pub(crate) async fn changelists(
    window: RepoRequest,
    session: State<'_, Session>,
    snapshot: Option<u64>,
) -> CommandResult<Changelists> {
    let repo = current(&session, &window)?;
    let tree = snapshot.and_then(|id| session.slot(&window, |slot| slot.working_snapshot(id)).flatten());
    read(&window, at(&repo), "Read the changelists", move || {
        // With none kept, the files needn't be read again.
        if !repo.has_changelists() {
            return Ok(Changelists::default());
        }
        let tree = match tree {
            Some(tree) => tree,
            None if snapshot.is_some() => return Err(oxbow_core::Error::Cancelled),
            None => Arc::new(repo.working_files_passive()?),
        };
        repo.changelists(&tree)
    })
    .await
}

/// Make, rename, delete or activate a changelist, or move changes between them; the lists after.
#[tauri::command]
pub(crate) async fn edit_changelists(
    window: RepoRequest,
    session: State<'_, Session>,
    edit: ChangelistEdit,
) -> CommandResult<Changelists> {
    let repo = current(&session, &window)?;
    let change = session.start_change(&window, window.label(), false)?;
    read(&window, at(&repo), "Change the changelists", move || {
        let _change = change;
        repo.edit_changelists(&edit)
    })
    .await
}

/// What deleting a local branch would lose, for the confirmation sheet.
#[tauri::command]
pub(crate) async fn deletion_check(
    window: RepoRequest,
    session: State<'_, Session>,
    branch: String,
) -> CommandResult<DeletionCheck> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Check a branch before deleting", move || {
        repo.deletion_check(&branch)
    })
    .await
}

/// Commits that deleting a remote branch (`origin/x`) on its remote would lose.
#[tauri::command]
pub(crate) async fn remote_deletion_check(
    window: RepoRequest,
    session: State<'_, Session>,
    branch: String,
) -> CommandResult<Vec<CommitBrief>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Check a branch before deleting", move || {
        repo.remote_deletion_check(&branch)
    })
    .await
}

/// What merging `branch` into the checked-out branch would bring, for the merge sheet.
#[tauri::command]
pub(crate) async fn merge_preview(
    window: RepoRequest,
    session: State<'_, Session>,
    branch: String,
) -> CommandResult<MergePreview> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Preview a merge", move || {
        repo.merge_preview(&branch)
    })
    .await
}

/// What applying the patch files at `paths` would bring, for the Apply Patches sheet.
#[tauri::command]
pub(crate) async fn patch_preview(
    window: RepoRequest,
    session: State<'_, Session>,
    paths: Vec<String>,
) -> CommandResult<PatchPreview> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Preview patches", move || {
        repo.patch_preview(&paths)
    })
    .await
}

/// The commits Save as Patches writes, for its sheet.
#[tauri::command]
pub(crate) async fn patch_range(
    window: RepoRequest,
    session: State<'_, Session>,
    to: String,
    since: Option<String>,
    count: usize,
) -> CommandResult<Vec<CommitBrief>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "List commits for patches", move || {
        repo.patch_range(&to, since.as_deref(), count)
    })
    .await
}

/// Whether `stash@{index}` applies cleanly to the checked-out commit.
#[tauri::command]
pub(crate) async fn stash_check(
    window: RepoRequest,
    session: State<'_, Session>,
    index: usize,
    id: String,
    lane: Option<String>,
) -> CommandResult<StashCheck> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, lane);
    read(&window, at(&repo), "Check a stash", move || {
        crate::history::in_lane(&cancel, || repo.stash_check(index, &id))
    })
    .await
}

/// Which files the repository keeps in Git LFS, and whether git-lfs is installed.
#[tauri::command]
pub(crate) async fn lfs_status(
    window: RepoRequest,
    session: State<'_, Session>,
) -> CommandResult<oxbow_core::LfsStatus> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read Git LFS", move || repo.lfs_status()).await
}

/// What Free Up Space would delete, e.g. `3 files would be pruned (1.4 GB)`.
#[tauri::command]
pub(crate) async fn lfs_prune_preview(
    window: RepoRequest,
    session: State<'_, Session>,
) -> CommandResult<Option<String>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Preview Git LFS cleanup", move || {
        repo.lfs_prune_preview()
    })
    .await
}

#[test]
fn working_counts_do_not_repeat_paths_and_cannot_publish_after_switching_tabs() {
    use crate::session::Opened;
    use oxbow_core::cli::{GitCommand, private_temp_folder, run_in, stoppable};
    let dir = private_temp_folder("oxbow-working-counts-").unwrap();
    let session = Session::default();
    let open = |name: &str| {
        let path = dir.path().join(name);
        std::fs::create_dir(&path).unwrap();
        run_in(&path, &GitCommand::new(["init", "-q"]), None).unwrap();
        let repo = oxbow_core::Repo::open(&path).unwrap();
        let Opened::New(address) = session.finish_open("main", None, repo.clone()).unwrap() else {
            panic!("expected new tab")
        };
        (address, repo)
    };
    let (a, repo) = open("first");
    let (b, _) = open("second");
    session.activate(&a, None).unwrap();
    std::fs::write(repo.workdir().join("a"), "one\ntwo\n").unwrap();
    std::fs::write(repo.workdir().join("b"), [0u8, 42]).unwrap();
    let snapshot = repo.working_changes(1, None).unwrap();
    let original = Arc::as_ptr(&snapshot.changes);
    let cancel = session
        .with_active_slot(&a, |slot| {
            assert!(slot.keep_index_changes(snapshot));
            slot.lane("changes-counts".into())
        })
        .unwrap();
    let count = |cancel| {
        let tree = session.with_slot(&a, |slot| slot.count_snapshot(1)).flatten().unwrap();
        stoppable(cancel, || repo.working_counts(&tree))
    };
    let counts = count(&cancel).unwrap();
    let json = serde_json::to_value(&counts).unwrap();
    assert_eq!(
        json["unstaged"][0],
        serde_json::json!({"additions":2,"deletions":0,"binary":false})
    );
    assert_eq!(
        json["unstaged"][1],
        serde_json::json!({"additions":0,"deletions":0,"binary":true,"newSize":2})
    );
    session.activate(&b, None).unwrap();
    assert!(matches!(count(&cancel), Err(oxbow_core::Error::Cancelled)));
    assert!(session.with_active_slot(&a, |_| ()).is_none());
    session.activate(&a, None).unwrap();
    session
        .with_active_slot(&a, |slot| {
            assert!(!slot.keep_working_counts(1, &cancel, &counts));
            let fresh = slot.lane("changes-counts".into());
            assert!(slot.keep_working_counts(1, &fresh, &counts));
            let tree = slot.count_snapshot(1).unwrap();
            assert_eq!(original, Arc::as_ptr(&tree));
            assert!(tree.counted && tree.unstaged[1].binary);
            assert_eq!(tree.unstaged[0].path, "a");
            assert_eq!(tree.unstaged[0].additions, 2);
        })
        .unwrap();
}
