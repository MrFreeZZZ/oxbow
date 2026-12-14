//! Reads of the history: the graph, a commit and its diff, comparing, file history and
//! blame, search, the Operation Log and Edit Stack.

use std::sync::Arc;
use std::sync::atomic::Ordering;

use oxbow_core::{CommitDetail, DiffContext, DiffPage, FileDiff, FolderState, History, HistoryOptions};
use tauri::State;

use crate::CommandResult;
use crate::session::{Cached, RepoRequest, Session, at, blocking, current, current_full, read};

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn history(
    window: RepoRequest,
    session: State<'_, Session>,
    limit: Option<usize>,
    until: Option<String>,
    known: Option<String>,
    focus: Option<bool>,
    quiet: Option<bool>,
    known_snapshot: Option<u64>,
    lane: Option<String>,
) -> CommandResult<History> {
    let snapshot = session.snapshots.fetch_add(1, Ordering::Relaxed) + 1;
    // Taken together: a repository opened in between must not get this one's answer. What the
    // watch noticed is counted before the read begins: a change after it is told again.
    let (repo, number, seen, worktree_seen, mut cache, cancel) = session
        .slot(&window, |slot| {
            let (repo, number) = slot.start_history();
            let seen = slot.watch.as_ref().and_then(oxbow_core::Watch::seen);
            let worktree_seen = slot.worktree_seen();
            let cancel = match lane {
                Some(lane) => slot.lane(lane),
                None => slot.close_cancel.clone(),
            };
            (
                repo,
                number,
                seen,
                worktree_seen,
                slot.history_cache(known_snapshot),
                cancel,
            )
        })
        .ok_or("No repository is open")?;
    let repo = repo.ok_or("No repository is open")?;
    // Open afresh to see configuration a Git command or Settings changed.
    let old = repo.clone();
    let fresh = blocking(move || old.reopen()).await.unwrap_or(repo);
    if session.slot(&window, |slot| slot.keep_repo(number, &fresh)).is_none() {
        return Err(oxbow_core::Error::Cancelled.to_string());
    }
    let mut repo = fresh;
    repo.set_diff_options(*session.diff.lock().expect("session lock"));
    let options = HistoryOptions {
        limit: limit.unwrap_or(oxbow_core::PAGE),
        until,
        focus: focus.unwrap_or(false),
        seen,
        worktree_seen,
        quiet: quiet.unwrap_or(false),
    };
    let title = if cache.is_empty() {
        "Read the repository"
    } else {
        "Read the repository again"
    };
    let (mut history, cache) = read(&window, at(&repo), title, move || {
        // Stopped by a newer read of the history or another repository: the git it runs is too.
        let history =
            oxbow_core::cli::stoppable(&cancel, || repo.history_with(&options, &mut cache, known.as_deref()))?;
        Ok((history, cache))
    })
    .await?;
    // The diffs the Changes panel asks for next are of these files; when nothing changed, the
    // panel keeps the reading it has.
    let folders = Arc::new((history.worktrees.clone(), history.submodules.clone()));
    session
        .slot(&window, |slot| {
            slot.keep_history(number, cache, &mut history, snapshot, folders)
        })
        .filter(|kept| *kept)
        .ok_or_else(|| oxbow_core::Error::Cancelled.to_string())?;
    session.queue_undo_warmup(&window);
    if known_snapshot == Some(history.snapshot) {
        history.changes = None;
    }
    Ok(history)
}

/// What the other worktrees and the submodules' folders the last history listed have, each sent
/// on `on_state` as soon as it is read. A folder that shows no change since it was last read is
/// answered from then, unless that was before `since` (ms since 1970): the window came back to
/// the front, and its files may have changed.
#[tauri::command]
pub(crate) async fn folder_states(
    window: RepoRequest,
    session: State<'_, Session>,
    since: Option<u64>,
    lane: Option<String>,
    on_state: tauri::ipc::Channel<FolderState>,
) -> CommandResult<()> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, lane);
    let (folders, cache) = session
        .slot(&window, |slot| (slot.folders.clone(), slot.folder_cache.clone()))
        .ok_or_else(|| oxbow_core::Error::Cancelled.to_string())?;
    let since = since.map(|ms| std::time::UNIX_EPOCH + std::time::Duration::from_millis(ms));
    let request = window.clone();
    read(&window, at(&repo), "Read the worktrees and submodules", move || {
        repo.folder_states(
            &folders.0,
            &folders.1,
            &cache,
            since,
            oxbow_core::folders::AT_ONCE,
            &cancel,
            &mut |state| {
                // The window may be closing; what it no longer shows needn't arrive.
                if !cancel.load(Ordering::Relaxed) && request.ensure_open().is_ok() {
                    let _ = on_state.send(state);
                }
            },
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn commit_detail(
    window: RepoRequest,
    session: State<'_, Session>,
    id: String,
    quick: Option<bool>,
    count_from: Option<usize>,
    lane: Option<String>,
) -> CommandResult<CommitDetail> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, lane);
    // Files before `count_from` are counted by the diffs shown of them.
    let count = (quick != Some(true)).then_some(count_from.unwrap_or(0));
    // A commit where a shallow clone stops shows no parent until a deeper fetch.
    let key = format!(
        "detail\0{}\0{id}\0{count:?}\0{:?}\0{}",
        repo.workdir().display(),
        repo.diff_options(),
        repo.shallow_stamp()
    );
    if let Some(Cached::Detail(detail)) = session.slot(&window, |slot| slot.commits.get(&key)).flatten() {
        return Ok((*detail).clone());
    }
    let detail = read(&window, at(&repo), "Read a commit", move || {
        repo.commit_detail_with(&id, count, &cancel)
    })
    .await?;
    // What a submodule says depends on its clone here, which changes.
    if !detail.files.iter().any(|f| f.submodule.is_some()) {
        let cached = Cached::Detail(Arc::new(detail.clone()));
        session.slot(&window, |slot| slot.commits.put(key, cached));
    }
    Ok(detail)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn commit_diff(
    window: RepoRequest,
    session: State<'_, Session>,
    id: String,
    path: Option<String>,
    whole_file: bool,
    full: Option<bool>,
    lane: Option<String>,
) -> CommandResult<Vec<FileDiff>> {
    let repo = current_full(&session, &window, full)?;
    let cancel = session.lane(&window, lane);
    let context = if whole_file {
        DiffContext::WholeFile
    } else {
        DiffContext::Compact
    };
    let key = format!(
        "diff\0{}\0{id}\0{path:?}\0{whole_file}\0{:?}\0{}",
        repo.workdir().display(),
        repo.diff_options(),
        repo.shallow_stamp()
    );
    if let Some(Cached::Diffs(diffs)) = session.slot(&window, |slot| slot.commits.get(&key)).flatten() {
        return Ok((*diffs).clone());
    }
    let diffs = read(&window, at(&repo), "Read a commit's changes", move || {
        repo.commit_diff_with(&id, path.as_deref(), context, &cancel)
    })
    .await?;
    if !diffs.iter().any(|d| d.submodule.is_some()) {
        let cached = Cached::Diffs(Arc::new(diffs.clone()));
        session.slot(&window, |slot| slot.commits.put(key, cached));
    }
    Ok(diffs)
}

/// The diffs of a commit's files from the `from`th on, as many as fit `budget` lines.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn commit_diff_page(
    window: RepoRequest,
    session: State<'_, Session>,
    id: String,
    from: usize,
    budget: usize,
    whole_file: bool,
    lane: Option<String>,
) -> CommandResult<DiffPage> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, lane);
    let context = if whole_file {
        DiffContext::WholeFile
    } else {
        DiffContext::Compact
    };
    let key = format!(
        "page\0{}\0{id}\0{from}\0{budget}\0{whole_file}\0{:?}\0{}",
        repo.workdir().display(),
        repo.diff_options(),
        repo.shallow_stamp()
    );
    if let Some(Cached::Page(page)) = session.slot(&window, |slot| slot.commits.get(&key)).flatten() {
        return Ok((*page).clone());
    }
    let page = read(&window, at(&repo), "Read a commit's changes", move || {
        repo.commit_diff_page(&id, from, budget, context, &cancel)
    })
    .await?;
    if !page.diffs.iter().any(|d| d.submodule.is_some()) {
        let cached = Cached::Page(Arc::new(page.clone()));
        session.slot(&window, |slot| slot.commits.put(key, cached));
    }
    Ok(page)
}

#[tauri::command]
pub(crate) async fn compare(
    window: RepoRequest,
    session: State<'_, Session>,
    base: String,
    target: String,
    mode: oxbow_core::CompareMode,
) -> CommandResult<oxbow_core::Comparison> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Compare", move || {
        repo.compare(&base, &target, mode)
    })
    .await
}

/// Compare with Working Copy: a file of a commit beside the file on disk.
#[tauri::command]
pub(crate) async fn compare_with_working_copy(
    window: RepoRequest,
    session: State<'_, Session>,
    commit: String,
    path: String,
) -> CommandResult<oxbow_core::Comparison> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Compare with the working copy", move || {
        repo.compare_with_working_copy(&commit, &path)
    })
    .await
}

/// The changed files of a comparison with their line counts, from the `count_from`th on: the
/// ones before are counted by the first page of diffs.
#[tauri::command]
pub(crate) async fn compare_counts(
    window: RepoRequest,
    session: State<'_, Session>,
    from: String,
    to: String,
    count_from: usize,
    lane: Option<String>,
) -> CommandResult<Vec<oxbow_core::FileChange>> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, lane);
    read(&window, at(&repo), "Compare", move || {
        repo.tree_files_with(&from, &to, Some(count_from), &cancel)
    })
    .await
}

/// A page of a comparison's diffs: from the `start`th file on, until they have `budget` lines.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn compare_diff_page(
    window: RepoRequest,
    session: State<'_, Session>,
    from: String,
    to: String,
    start: usize,
    budget: usize,
    whole_file: bool,
    lane: Option<String>,
) -> CommandResult<DiffPage> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, lane);
    let context = if whole_file {
        DiffContext::WholeFile
    } else {
        DiffContext::Compact
    };
    read(&window, at(&repo), "Compare", move || {
        repo.tree_diff_page(&from, &to, start, budget, context, &cancel)
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn compare_diff(
    window: RepoRequest,
    session: State<'_, Session>,
    from: String,
    to: String,
    path: Option<String>,
    whole_file: bool,
    full: Option<bool>,
    lane: Option<String>,
) -> CommandResult<Vec<FileDiff>> {
    let repo = current_full(&session, &window, full)?;
    let cancel = session.lane(&window, lane);
    let context = if whole_file {
        DiffContext::WholeFile
    } else {
        DiffContext::Compact
    };
    read(&window, at(&repo), "Compare", move || {
        repo.tree_diff_with(&from, &to, path.as_deref(), context, &cancel)
    })
    .await
}

#[tauri::command]
pub(crate) async fn file_history(
    window: RepoRequest,
    session: State<'_, Session>,
    path: String,
    rev: Option<String>,
    lane: Option<String>,
) -> CommandResult<oxbow_core::FileHistory> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, lane);
    read(&window, at(&repo), "Read a file's history", move || {
        repo.file_history_with(&path, rev.as_deref(), &cancel)
    })
    .await
}

#[derive(serde::Deserialize)]
pub(crate) struct FileVersion {
    commit: String,
    path: String,
}

#[tauri::command]
pub(crate) async fn file_history_compare(
    window: RepoRequest,
    session: State<'_, Session>,
    left: FileVersion,
    right: FileVersion,
    whole_file: bool,
    full: Option<bool>,
    lane: Option<String>,
) -> CommandResult<FileDiff> {
    let repo = current_full(&session, &window, full)?;
    let cancel = session.lane(&window, lane);
    let context = if whole_file {
        DiffContext::WholeFile
    } else {
        DiffContext::Compact
    };
    read(&window, at(&repo), "Compare two file versions", move || {
        repo.file_version_diff(
            (&left.commit, &left.path),
            (&right.commit, &right.path),
            context,
            &cancel,
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn blame(
    window: RepoRequest,
    session: State<'_, Session>,
    path: String,
    rev: String,
    options: Option<oxbow_core::BlameOptions>,
    lane: Option<String>,
) -> CommandResult<oxbow_core::Blame> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, lane);
    let options = options.unwrap_or_default();
    read(&window, at(&repo), "Blame", move || {
        repo.blame_with(&path, &rev, &options, &cancel)
    })
    .await
}

#[tauri::command]
pub(crate) async fn line_history(
    window: RepoRequest,
    session: State<'_, Session>,
    path: String,
    line: u32,
    rev: String,
    lane: Option<String>,
) -> CommandResult<Vec<String>> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, lane);
    read(&window, at(&repo), "Read a line's history", move || {
        repo.line_history_with(&path, line, &rev, &cancel)
    })
    .await
}

#[tauri::command]
pub(crate) async fn files(window: RepoRequest, session: State<'_, Session>) -> CommandResult<Vec<String>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "List the files", move || repo.files()).await
}

#[tauri::command]
pub(crate) async fn tree_at(
    window: RepoRequest,
    session: State<'_, Session>,
    rev: String,
    dir: String,
) -> CommandResult<Vec<oxbow_core::browse::TreeItem>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read a folder of a commit", move || {
        repo.tree_at(&rev, &dir)
    })
    .await
}

#[tauri::command]
pub(crate) async fn files_at(
    window: RepoRequest,
    session: State<'_, Session>,
    rev: String,
) -> CommandResult<Vec<String>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "List the files of a commit", move || {
        repo.files_at(&rev)
    })
    .await
}

#[tauri::command]
pub(crate) async fn search_text_at(
    window: RepoRequest,
    session: State<'_, Session>,
    rev: String,
    query: String,
    match_case: bool,
    after: Option<oxbow_core::browse::BrowseSearchCursor>,
) -> CommandResult<oxbow_core::browse::BrowseSearchPage> {
    let (repo, cancel) = session
        .slot(&window, |slot| {
            let repo = slot.repo.clone()?;
            Some((repo, slot.lane("browseContent".into())))
        })
        .flatten()
        .ok_or_else(|| oxbow_core::Error::Cancelled.to_string())?;
    read(&window, at(&repo), "Search a commit's files", move || {
        repo.search_text_at(&rev, &query, match_case, after.as_ref(), &cancel)
    })
    .await
}

#[tauri::command]
pub(crate) async fn file_at(
    window: RepoRequest,
    session: State<'_, Session>,
    rev: String,
    path: String,
) -> CommandResult<oxbow_core::browse::FileAt> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read a file of a commit", move || {
        repo.file_at(&rev, &path)
    })
    .await
}

#[tauri::command]
pub(crate) async fn file_is_binary_at(
    window: RepoRequest,
    session: State<'_, Session>,
    rev: String,
    path: String,
) -> CommandResult<bool> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Check a file of a commit", move || {
        repo.file_is_binary(&rev, &path)
    })
    .await
}

/// Save As: a file as a commit has it, written where the user chose.
#[tauri::command]
pub(crate) async fn save_file_at(
    window: RepoRequest,
    session: State<'_, Session>,
    rev: String,
    path: String,
    to: String,
) -> CommandResult<()> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Save a file of a commit", move || {
        repo.save_file_at(&rev, &path, std::path::Path::new(&to))
    })
    .await
}

/// Save one file's change from the repository where its menu was opened.
#[tauri::command]
pub(crate) async fn save_file_patch(
    window: RepoRequest,
    session: State<'_, Session>,
    repository: String,
    commit: String,
    path: String,
    old_path: Option<String>,
    to: String,
) -> CommandResult<()> {
    let repo = current(&session, &window)?;
    if repo.workdir() != std::path::Path::new(&repository) {
        return Err("The repository changed. Open the file menu again to save a patch.".into());
    }
    read(&window, at(&repo), "Save a file patch", move || {
        repo.save_file_patch(&commit, &path, old_path.as_deref(), std::path::Path::new(&to))
    })
    .await
}

/// Local History of one file: the versions saved since it was last committed, newest first.
#[tauri::command]
pub(crate) async fn local_history(
    window: RepoRequest,
    session: State<'_, Session>,
    path: String,
) -> CommandResult<Vec<oxbow_core::LocalVersion>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read a file's Local History", move || {
        repo.local_history(&path)
    })
    .await
}

/// Local History of every file, newest first.
#[tauri::command]
pub(crate) async fn local_history_all(
    window: RepoRequest,
    session: State<'_, Session>,
) -> CommandResult<Vec<oxbow_core::LocalVersion>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read Local History", move || {
        repo.local_history_all()
    })
    .await
}

/// What Local History couldn't write lately, while some of it waits to be tried again.
#[tauri::command]
pub(crate) async fn local_history_problem(
    window: RepoRequest,
    session: State<'_, Session>,
) -> CommandResult<Option<oxbow_core::LocalHistoryProblem>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read Local History", move || {
        Ok(repo.local_history_problem())
    })
    .await
}

/// What a version of Local History changed since `base`, or with `against_disk`, how the file
/// on disk now differs from it.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn local_version_diff(
    window: RepoRequest,
    session: State<'_, Session>,
    path: String,
    id: String,
    base: Option<String>,
    against_disk: bool,
    whole_file: bool,
    full: Option<bool>,
    lane: Option<String>,
) -> CommandResult<Vec<FileDiff>> {
    let repo = current_full(&session, &window, full)?;
    let cancel = session.lane(&window, lane);
    let context = if whole_file {
        DiffContext::WholeFile
    } else {
        DiffContext::Compact
    };
    read(&window, at(&repo), "Read a version of Local History", move || {
        repo.local_version_diff_with(&path, &id, base.as_deref(), against_disk, context, &cancel)
    })
    .await
}

/// Save As: a version of Local History, written where the user chose.
#[tauri::command]
pub(crate) async fn save_local_version(
    window: RepoRequest,
    session: State<'_, Session>,
    id: String,
    to: String,
) -> CommandResult<()> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Save a version of Local History", move || {
        repo.save_local_version(&id, std::path::Path::new(&to))
    })
    .await
}

#[tauri::command]
pub(crate) async fn file_pickaxe(
    window: RepoRequest,
    session: State<'_, Session>,
    path: String,
    text: String,
    match_case: bool,
    rev: String,
    lane: Option<String>,
) -> CommandResult<Vec<String>> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, lane);
    read(&window, at(&repo), "Search a file's history", move || {
        repo.file_pickaxe_with(&path, &text, match_case, &rev, &cancel)
    })
    .await
}

/// A series of commits before and after a rewrite, paired by `git range-diff`.
#[tauri::command]
pub(crate) async fn series(
    window: RepoRequest,
    session: State<'_, Session>,
    old: String,
    new: String,
    rewritten: Vec<String>,
) -> CommandResult<oxbow_core::Series> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Compare the series", move || {
        repo.series(&old, &new, &rewritten)
    })
    .await
}

/// The latest rewrite of a branch as its remote branch knows it.
#[tauri::command]
pub(crate) async fn last_rewrite(
    window: RepoRequest,
    session: State<'_, Session>,
    branch: String,
) -> CommandResult<Option<oxbow_core::Rewrite>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Find the latest rewrite", move || {
        repo.last_rewrite(&branch)
    })
    .await
}

/// The Operation Log, newest step first.
#[tauri::command]
pub(crate) async fn operation_log(
    window: RepoRequest,
    session: State<'_, Session>,
) -> CommandResult<Vec<oxbow_core::OpEntry>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read the Undo history", move || {
        repo.operation_log()
    })
    .await
}

#[tauri::command]
pub(crate) async fn recovery_scan(
    window: RepoRequest,
    session: State<'_, Session>,
    on_progress: tauri::ipc::Channel<String>,
) -> CommandResult<oxbow_core::recovery::Recovery> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, Some("deepRecovery".into()));
    read(&window, at(&repo), "Find lost work", move || {
        oxbow_core::cli::stoppable(&cancel, || {
            repo.recovery_scan(|stage| {
                let _ = on_progress.send(stage.into());
            })
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn lost_file_text(
    window: RepoRequest,
    session: State<'_, Session>,
    id: String,
) -> CommandResult<Option<String>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Preview lost file", move || {
        repo.lost_file_text(&id)
    })
    .await
}

#[tauri::command]
pub(crate) async fn save_lost_file(
    window: RepoRequest,
    session: State<'_, Session>,
    id: String,
    to: String,
) -> CommandResult<()> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Save lost file", move || {
        repo.save_lost_file(&id, std::path::Path::new(&to))
    })
    .await
}

/// Filter the complete local reflogs before paging.
#[tauri::command]
pub(crate) async fn reflog_entries(
    window: RepoRequest,
    session: State<'_, Session>,
    query: oxbow_core::reflog::ReflogQuery,
) -> CommandResult<oxbow_core::reflog::ReflogPage> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, Some("reflog".into()));
    read(&window, at(&repo), "Read the reflog", move || {
        oxbow_core::cli::stoppable(&cancel, || repo.reflog_page(&query))
    })
    .await
}

/// What Fix a Mistake plans from: the state to check again before a fix runs, the changed files
/// and commits only the reflog keeps.
#[tauri::command]
pub(crate) async fn fix_state(window: RepoRequest, session: State<'_, Session>) -> CommandResult<oxbow_core::FixState> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Look for mistakes to fix", move || repo.fix_state()).await
}

/// The recorded sides of one operation, independent of the current working copy.
#[tauri::command]
pub(crate) async fn operation_changes(
    window: RepoRequest,
    session: State<'_, Session>,
    id: String,
    source: oxbow_core::oplog::OperationSource,
) -> CommandResult<oxbow_core::Comparison> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Show operation changes", move || {
        repo.operation_changes(&id, source)
    })
    .await
}

/// The repository now beside how it was before step `id`, or right after it with `after`.
#[tauri::command]
pub(crate) async fn compare_snapshot(
    window: RepoRequest,
    session: State<'_, Session>,
    id: String,
    after: bool,
) -> CommandResult<oxbow_core::SnapshotComparison> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Compare with a step of Undo", move || {
        repo.compare_snapshot(&id, after)
    })
    .await
}

/// The stack `branch` belongs to (the checked-out branch without one), for Edit Stack.
#[tauri::command]
pub(crate) async fn stack(
    window: RepoRequest,
    session: State<'_, Session>,
    branch: Option<String>,
) -> CommandResult<oxbow_core::Stack> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read the stack", move || {
        repo.stack(branch.as_deref())
    })
    .await
}

/// The restack under way after a pull request of a stack merged, and how far it got.
#[tauri::command]
pub(crate) async fn restack(
    window: RepoRequest,
    session: State<'_, Session>,
) -> CommandResult<Option<oxbow_core::RestackState>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read the restack", move || Ok(repo.restack())).await
}

/// Keep a restack for its next step, or forget it once it is done.
#[tauri::command]
pub(crate) async fn save_restack(
    window: RepoRequest,
    session: State<'_, Session>,
    restack: Option<oxbow_core::Restack>,
) -> CommandResult<()> {
    let repo = current(&session, &window)?;
    let change = session.start_change(&window, window.label(), false)?;
    blocking(move || {
        let _change = change;
        repo.save_restack(restack.as_ref())
    })
    .await
}

/// Which of `candidates` has the merged pull request's commit `merged`, for a restack to move
/// onto; none until a fetch brought it.
#[tauri::command]
pub(crate) async fn landed_on(
    window: RepoRequest,
    session: State<'_, Session>,
    merged: String,
    candidates: Vec<String>,
) -> CommandResult<Option<oxbow_core::Landing>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read the stack", move || {
        Ok(repo.landed_on(&merged, &candidates))
    })
    .await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StackPreviewScope {
    workdir: String,
    lane: String,
    on_start: tauri::ipc::JavaScriptChannelId,
}

/// A dry run of an Edit Stack plan: what it changes, where it would stop, what to push.
#[tauri::command]
pub(crate) async fn stack_preview(
    window: RepoRequest,
    session: State<'_, Session>,
    plan: oxbow_core::StackPlan,
    scope: Option<StackPreviewScope>,
) -> CommandResult<oxbow_core::StackPreview> {
    let Some(scope) = scope else {
        let repo = current(&session, &window)?;
        return read(&window, at(&repo), "Preview the stack", move || {
            repo.stack_preview(&plan)
        })
        .await;
    };
    let on_start = scope.on_start.channel_on::<_, ()>(window.as_ref().clone());
    // Take the repository and its Stop together so a switch can never miss this read.
    let (mut repo, cancel) = session
        .slot(&window, |slot| {
            let repo = slot.repo.clone()?;
            (repo.workdir().to_string_lossy() == scope.workdir).then(|| (repo, slot.lane(scope.lane)))
        })
        .flatten()
        .ok_or_else(|| oxbow_core::Error::Cancelled.to_string())?;
    repo.set_diff_options(*session.diff.lock().expect("session lock"));
    on_start.send(()).map_err(|err| err.to_string())?;
    drop(on_start);
    read(&window, at(&repo), "Preview the stack", move || {
        let result = oxbow_core::cli::stoppable(&cancel, || repo.stack_preview(&plan));
        if cancel.load(Ordering::Relaxed) {
            return Err(oxbow_core::Error::Cancelled);
        }
        result
    })
    .await
}

/// The changes of `commit` file by file, as Split Commit picks from them.
#[tauri::command]
pub(crate) async fn split_files(
    window: RepoRequest,
    session: State<'_, Session>,
    commit: String,
) -> CommandResult<Vec<oxbow_core::FileDiff>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read the commit to split", move || {
        repo.split_files(&commit)
    })
    .await
}

/// Search the history: messages, code changes, authors or file paths.
#[tauri::command]
pub(crate) async fn search(
    window: RepoRequest,
    session: State<'_, Session>,
    query: oxbow_core::SearchQuery,
    lane: Option<String>,
) -> CommandResult<oxbow_core::SearchResult> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, lane);
    read(&window, at(&repo), "Search", move || repo.search_with(&query, &cancel)).await
}

/// Tell which of `ids`, loaded commits the history could not, are unpushed, for the next load
/// to mark: whether it found out anything.
#[tauri::command]
pub(crate) async fn settle_unpushed(
    window: RepoRequest,
    session: State<'_, Session>,
    ids: Vec<String>,
    lane: Option<String>,
) -> CommandResult<bool> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, lane);
    read(&window, at(&repo), "Check unpushed commits", move || {
        repo.settle_unpushed(&ids, &cancel)
    })
    .await
}

#[tauri::command]
pub(crate) async fn resolve_commit(
    window: RepoRequest,
    session: State<'_, Session>,
    prefix: String,
) -> CommandResult<Option<String>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Find a commit", move || {
        Ok(repo.resolve_commit(&prefix))
    })
    .await
}
