//! Reads of the history: the graph, a commit and its diff, comparing, file history and
//! blame, search, the Operation Log and Edit Stack.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use oxbow_core::recovery::Recovery;
use oxbow_core::{CommitDetail, DiffContext, DiffPage, FileDiff, FolderState, History, HistoryOptions};
use tauri::State;

use crate::CommandResult;
use crate::session::CandidateCursor;
use crate::session::{Cached, RepoRequest, Session, at, blocking, current, current_full, read};

fn check_cancel(cancel: &AtomicBool) -> oxbow_core::Result<()> {
    if cancel.load(Ordering::Relaxed) {
        return Err(oxbow_core::Error::Cancelled);
    }
    Ok(())
}

pub(crate) fn in_lane<T>(
    cancel: &Arc<AtomicBool>,
    work: impl FnOnce() -> oxbow_core::Result<T>,
) -> oxbow_core::Result<T> {
    check_cancel(cancel)?;
    let result = oxbow_core::cli::stoppable(cancel, work);
    check_cancel(cancel)?;
    result
}

fn read_history<T>(
    repo: oxbow_core::Repo,
    refresh: bool,
    cancel: &Arc<AtomicBool>,
    work: impl FnOnce(&oxbow_core::Repo) -> oxbow_core::Result<T>,
) -> oxbow_core::Result<(oxbow_core::Repo, T)> {
    in_lane(cancel, || {
        // The first page already has a freshly opened repository. Refresh config on
        // subsequent reads, then check Stop again before starting the walk.
        let repo = if refresh { repo.reopen().unwrap_or(repo) } else { repo };
        check_cancel(cancel)?;
        let result = work(&repo)?;
        Ok((repo, result))
    })
}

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
    let mut repo = repo.ok_or("No repository is open")?;
    repo.set_diff_options(*session.diff.lock().expect("session lock"));
    let options = HistoryOptions {
        limit: limit.unwrap_or(oxbow_core::PAGE),
        until,
        focus: focus.unwrap_or(false),
        seen,
        worktree_seen,
        quiet: quiet.unwrap_or(false),
    };
    let refresh = !cache.is_empty() || known.is_some() || seen.is_some_and(|seen| seen > 0);
    let title = if cache.is_empty() {
        "Read the repository"
    } else {
        "Read the repository again"
    };
    let stop = cancel.clone();
    let (fresh, (mut history, cache)) = read(&window, at(&repo), title, move || {
        read_history(repo, refresh, &stop, |repo| {
            let history = repo.history_with(&options, &mut cache, known.as_deref())?;
            check_cancel(&stop)?;
            repo.remember_comparison_base(&history);
            Ok((history, cache))
        })
    })
    .await?;
    // The diffs the Changes panel asks for next are of these files; when nothing changed, the
    // panel keeps the reading it has.
    let folders = Arc::new((history.worktrees.clone(), history.submodules.clone()));
    session
        .slot(&window, |slot| {
            if cancel.load(Ordering::Relaxed) {
                return false;
            }
            slot.keep_repo(number, &fresh);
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

/// A deeper fetch can change the parent of a shallow commit without moving a ref.
/// Read the shallow file off the executor even on a cache hit.
async fn commit_key(repo: &oxbow_core::Repo, cancel: &Arc<AtomicBool>, request: String) -> CommandResult<String> {
    let (repo, cancel) = (repo.clone(), cancel.clone());
    blocking(move || {
        in_lane(&cancel, || {
            Ok(format!(
                "{request}\0{}\0{:?}\0{}",
                repo.workdir().display(),
                repo.diff_options(),
                repo.shallow_stamp()
            ))
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn commit_file_counts(
    window: RepoRequest,
    session: State<'_, Session>,
    ids: Vec<String>,
) -> CommandResult<Vec<Option<usize>>> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, Some("history-file-counts".into()));
    blocking(move || in_lane(&cancel, || repo.commit_file_counts(&ids, &cancel))).await
}

#[tauri::command]
pub(crate) async fn commit_detail(
    window: RepoRequest,
    session: State<'_, Session>,
    id: String,
    quick: Option<bool>,
    count_from: Option<usize>,
    lane: Option<String>,
) -> CommandResult<Arc<CommitDetail>> {
    let repo = current(&session, &window)?;
    let stash_card = lane.as_deref().is_some_and(|lane| lane.starts_with("stash-meta-"));
    let cancel = session.lane(&window, lane);
    // Files before `count_from` are counted by the diffs shown of them.
    let count = (quick != Some(true)).then_some(count_from.unwrap_or(0));
    // A commit where a shallow clone stops shows no parent until a deeper fetch.
    let key = commit_key(&repo, &cancel, format!("detail\0{id}\0{count:?}")).await?;
    if let Some(Cached::Detail(detail)) = session.slot(&window, |slot| slot.commits.get(&key)).flatten() {
        return Ok(detail);
    }
    let detail = read(&window, at(&repo), "Read a commit", move || {
        in_lane(&cancel, || repo.commit_detail_with(&id, count, &cancel))
    })
    .await?;
    let detail = Arc::new(detail);
    // What a submodule says depends on its clone here, which changes.
    if !stash_card && !detail.files.iter().any(|f| f.submodule.is_some()) {
        let cached = Cached::Detail(detail.clone());
        session.slot(&window, |slot| slot.commits.put(key, cached));
    }
    Ok(detail)
}

// Apply the tab's choice to this read only, before deriving the commit cache key.
fn diff_source(mut repo: oxbow_core::Repo, ignore_whitespace: Option<bool>) -> oxbow_core::Repo {
    let mut options = repo.diff_options();
    options.ignore_whitespace = ignore_whitespace.unwrap_or(false);
    repo.set_diff_options(options);
    repo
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
    ignore_whitespace: Option<bool>,
) -> CommandResult<Arc<Vec<FileDiff>>> {
    let repo = diff_source(current_full(&session, &window, full)?, ignore_whitespace);
    let cancel = session.lane(&window, lane);
    let context = if whole_file {
        DiffContext::WholeFile
    } else {
        DiffContext::Compact
    };
    let key = commit_key(&repo, &cancel, format!("diff\0{id}\0{path:?}\0{whole_file}")).await?;
    if let Some(Cached::Diffs(diffs)) = session.slot(&window, |slot| slot.commits.get(&key)).flatten() {
        return Ok(diffs);
    }
    let diffs = read(&window, at(&repo), "Read a commit's changes", move || {
        repo.commit_diff_with(&id, path.as_deref(), context, &cancel)
    })
    .await?;
    let diffs = Arc::new(diffs);
    if !diffs.iter().any(|d| d.submodule.is_some()) {
        let cached = Cached::Diffs(diffs.clone());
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
    ignore_whitespace: Option<bool>,
) -> CommandResult<Arc<DiffPage>> {
    let repo = diff_source(current(&session, &window)?, ignore_whitespace);
    let cancel = session.lane(&window, lane);
    let context = if whole_file {
        DiffContext::WholeFile
    } else {
        DiffContext::Compact
    };
    let key = commit_key(&repo, &cancel, format!("page\0{id}\0{from}\0{budget}\0{whole_file}")).await?;
    if let Some(Cached::Page(page)) = session.slot(&window, |slot| slot.commits.get(&key)).flatten() {
        return Ok(page);
    }
    let page = read(&window, at(&repo), "Read a commit's changes", move || {
        repo.commit_diff_page(&id, from, budget, context, &cancel)
    })
    .await?;
    let page = Arc::new(page);
    if !page.diffs.iter().any(|d| d.submodule.is_some()) {
        let cached = Cached::Page(page.clone());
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

#[tauri::command]
pub(crate) async fn compare_working_tree(
    window: RepoRequest,
    session: State<'_, Session>,
    base: String,
    scope: oxbow_core::WorkingScope,
    lane: String,
) -> CommandResult<oxbow_core::WorkingComparison> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, Some(lane.clone()));
    let reading = cancel.clone();
    let mut result = read(&window, at(&repo), "Compare with the working copy", move || {
        in_lane(&reading, || repo.compare_working_tree(&base, scope))
    })
    .await?;
    if session.slot(&window, |slot| {
        slot.keep_comparison(&lane, &cancel, &mut result.comparison)
    }) != Some(true)
    {
        return Err(oxbow_core::Error::Cancelled.to_string());
    }
    Ok(result)
}

#[tauri::command]
pub(crate) async fn compare_stash_with_working_copy(
    window: RepoRequest,
    session: State<'_, Session>,
    index: usize,
    id: String,
    path: Option<String>,
    lane: Option<String>,
) -> CommandResult<oxbow_core::Comparison> {
    let repo = current(&session, &window)?;
    let lane = lane.unwrap_or_else(|| "stash-compare".into());
    let cancel = session.lane(&window, Some(lane.clone()));
    let reading = cancel.clone();
    let mut result = read(&window, at(&repo), "Compare stash with the working copy", move || {
        in_lane(&reading, || {
            repo.compare_stash_with_working_copy(index, &id, path.as_deref())
        })
    })
    .await?;
    if session.slot(&window, |slot| slot.keep_comparison(&lane, &cancel, &mut result)) != Some(true) {
        return Err(oxbow_core::Error::Cancelled.to_string());
    }
    Ok(result)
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
    ignore_whitespace: Option<bool>,
) -> CommandResult<DiffPage> {
    let repo = diff_source(current(&session, &window)?, ignore_whitespace);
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
    ignore_whitespace: Option<bool>,
) -> CommandResult<Vec<FileDiff>> {
    let repo = diff_source(current_full(&session, &window, full)?, ignore_whitespace);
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
#[allow(clippy::too_many_arguments)]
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

#[tauri::command]
pub(crate) async fn save_stash_patch(
    window: RepoRequest,
    session: State<'_, Session>,
    repository: String,
    index: usize,
    id: String,
    paths: Option<Vec<String>>,
    to: String,
) -> CommandResult<()> {
    let repo = current(&session, &window)?;
    if repo.workdir() != std::path::Path::new(&repository) {
        return Err("The repository changed. Open the stash menu again to save a patch.".into());
    }
    read(&window, at(&repo), "Save a stash patch", move || {
        repo.save_stash_patch(index, &id, paths.as_deref(), std::path::Path::new(&to))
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
    ignore_whitespace: Option<bool>,
) -> CommandResult<Vec<FileDiff>> {
    let repo = diff_source(current_full(&session, &window, full)?, ignore_whitespace);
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

const RECOVERY_BATCH: usize = 128;

/// A channel and the command reply can arrive in either order. The reply counts the
/// batches so the receiver can wait for the last one, including an empty scan.
fn send_recovery(
    result: Recovery,
    cancel: &AtomicBool,
    mut send: impl FnMut(Recovery) -> oxbow_core::Result<()>,
) -> oxbow_core::Result<usize> {
    let mut commits = result.commits.into_iter();
    let mut stashes = result.stashes.into_iter();
    let mut files = result.files.into_iter();
    let mut sent = 0;
    while commits.len() + stashes.len() + files.len() != 0 {
        check_cancel(cancel)?;
        let commits: Vec<_> = commits.by_ref().take(RECOVERY_BATCH).collect();
        let stashes: Vec<_> = stashes.by_ref().take(RECOVERY_BATCH - commits.len()).collect();
        let files = files
            .by_ref()
            .take(RECOVERY_BATCH - commits.len() - stashes.len())
            .collect();
        send(Recovery {
            commits,
            stashes,
            files,
        })?;
        sent += 1;
    }
    Ok(sent)
}

#[tauri::command]
pub(crate) async fn recovery_scan(
    window: RepoRequest,
    session: State<'_, Session>,
    on_progress: tauri::ipc::Channel<String>,
    on_results: tauri::ipc::Channel<Recovery>,
) -> CommandResult<usize> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, Some("deepRecovery".into()));
    read(&window, at(&repo), "Find lost work", move || {
        in_lane(&cancel, || {
            let result = repo.recovery_scan(|stage| {
                let _ = on_progress.send(stage.into());
            })?;
            send_recovery(result, &cancel, |batch| {
                on_results
                    .send(batch)
                    .map_err(|err| oxbow_core::Error::Git(err.to_string()))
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
    menu: Option<bool>,
) -> CommandResult<Option<String>> {
    let repo = current(&session, &window)?;
    // The full screen and Undo popover may both have an expanded file.
    let lane = if menu == Some(true) {
        "menuLostFileText"
    } else {
        "lostFileText"
    };
    let cancel = session.lane(&window, Some(lane.into()));
    read(&window, at(&repo), "Preview lost file", move || {
        in_lane(&cancel, || repo.lost_file_text(&id))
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
        in_lane(&cancel, || repo.reflog_page(&query))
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
    let cancel = session.lane(&window, Some("operationChanges".into()));
    read(&window, at(&repo), "Show operation changes", move || {
        in_lane(&cancel, || repo.operation_changes(&id, source))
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
    let cancel = session.lane(&window, Some("compareSnapshot".into()));
    read(&window, at(&repo), "Compare with a step of Undo", move || {
        in_lane(&cancel, || repo.compare_snapshot(&id, after))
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

/// Search for either side of a comparison without cancelling the toolbar search.
#[tauri::command]
pub(crate) async fn compare_candidates(
    window: RepoRequest,
    session: State<'_, Session>,
    query: String,
) -> CommandResult<Vec<oxbow_core::CompareCandidate>> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, Some("compareCandidates".into()));
    read(&window, at(&repo), "Find a commit to compare", move || {
        in_lane(&cancel, || repo.compare_candidates(&query))
    })
    .await
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CandidatesPage {
    #[serde(flatten)]
    page: oxbow_core::CandidatePage,
    next: Option<String>,
    search_id: u64,
}

fn stale_candidates() -> String {
    "Commit search expired. Reopen the list to refresh it.".to_owned()
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn compare_candidates_page(
    window: RepoRequest,
    session: State<'_, Session>,
    query: String,
    lane: String,
    cursor: Option<String>,
    limit: usize,
    selected_id: Option<String>,
    offset: Option<usize>,
) -> CommandResult<CandidatesPage> {
    let repo = current(&session, &window)?;
    let (previous, start, cancel) = if let Some(cursor) = cursor {
        let (key, position) = cursor.split_once('-').ok_or_else(stale_candidates)?;
        let id = key.parse().map_err(|_| stale_candidates())?;
        let start = position.parse().map_err(|_| stale_candidates())?;
        let previous = session
            .slot(&window, |slot| slot.candidates(&lane, id, Some(&query)))
            .flatten()
            .ok_or_else(stale_candidates)?;
        (Some(previous.clone()), start, previous.cancel.clone())
    } else {
        (None, 0, session.lane(&window, Some(lane.clone())))
    };
    let stop = cancel.clone();
    let result = read(&window, at(&repo), "Find commits to compare", move || {
        in_lane(&stop, || {
            let (cursor, start) = if let Some(previous) = previous {
                if !previous.search.is_current(&repo)? {
                    return Err(oxbow_core::Error::Git(stale_candidates()));
                }
                // Show all can jump directly to any visible row once the total is known.
                (previous, offset.unwrap_or(start))
            } else {
                let search = repo.candidate_search(&query, stop.clone())?;
                (CandidateCursor::new(query, search, stop.clone()), 0)
            };
            let page = cursor.search.page(start, limit.clamp(1, 25), selected_id.as_deref())?;
            let end = start + page.items.len();
            let next = page
                .total
                .is_none_or(|n| n > end)
                .then(|| format!("{}-{end}", cursor.id));
            Ok((
                CandidatesPage {
                    page,
                    next,
                    search_id: cursor.id,
                },
                cursor,
            ))
        })
    })
    .await;
    match result {
        Ok((page, cursor)) => session
            .slot(&window, |slot| slot.keep_candidates(&lane, cursor))
            .filter(|kept| *kept)
            .map(|_| page)
            .ok_or_else(|| oxbow_core::Error::Cancelled.to_string()),
        Err(error) => {
            session.slot(&window, |slot| slot.discard_candidates(&lane, &cancel));
            Err(error)
        }
    }
}

#[tauri::command]
pub(crate) async fn compare_candidates_total(
    window: RepoRequest,
    session: State<'_, Session>,
    lane: String,
    search_id: u64,
) -> CommandResult<usize> {
    let repo = current(&session, &window)?;
    let cursor = session
        .slot(&window, |slot| slot.candidates(&lane, search_id, None))
        .flatten()
        .ok_or_else(stale_candidates)?;
    let cancel = cursor.cancel.clone();
    let result = read(&window, at(&repo), "Count matching commits", move || {
        in_lane(&cursor.cancel, || {
            let total = cursor.search.total()?;
            if !cursor.search.is_current(&repo)? {
                return Err(oxbow_core::Error::Git(stale_candidates()));
            }
            Ok(total)
        })
    })
    .await;
    if result.is_err() {
        session.slot(&window, |slot| slot.discard_candidates(&lane, &cancel));
    }
    result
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

#[cfg(test)]
mod tests {
    use super::*;
    use oxbow_core::cli::{GitCommand, private_temp_folder, run_in};
    use oxbow_core::{Action, Error, Repo};

    #[test]
    fn cancelled_history_does_not_start_the_walk() {
        let dir = private_temp_folder("oxbow-cancel-history-").unwrap();
        run_in(dir.path(), &GitCommand::new(["init", "-q"]), None).unwrap();
        let repo = Repo::open(dir.path()).unwrap();
        let cancel = Arc::new(AtomicBool::new(true));
        let result = read_history(repo, true, &cancel, |_| -> oxbow_core::Result<()> {
            panic!("started history")
        });
        assert!(matches!(result, Err(Error::Cancelled)));
    }

    #[test]
    fn recovery_batches_preserve_order_and_stop_sending_on_cancel() {
        let files = || Recovery {
            files: (0..RECOVERY_BATCH * 2 + 1)
                .map(|i| oxbow_core::recovery::LostFile {
                    id: i.to_string(),
                    size: i as u64,
                })
                .collect(),
            ..Recovery::default()
        };
        let cancel = AtomicBool::new(false);
        assert_eq!(
            send_recovery(Recovery::default(), &cancel, |_| panic!("empty batch")).unwrap(),
            0
        );
        let mut received = 0;
        let batches = send_recovery(files(), &cancel, |batch| {
            assert!(batch.files.len() <= RECOVERY_BATCH);
            for file in batch.files {
                assert_eq!(file.size, received);
                received += 1;
            }
            Ok(())
        })
        .unwrap();
        assert_eq!(batches, 3);
        assert_eq!(received, (RECOVERY_BATCH * 2 + 1) as u64);
        let result = send_recovery(files(), &cancel, |_| {
            assert!(!cancel.swap(true, Ordering::Relaxed));
            Ok(())
        });
        assert!(matches!(result, Err(Error::Cancelled)));
    }

    #[test]
    fn recovery_reads_a_lost_blob_and_exports_its_original_bytes() {
        let dir = private_temp_folder("oxbow-recovery-ipc-").unwrap();
        run_in(dir.path(), &GitCommand::new(["init", "-q"]), None).unwrap();
        let repo = Repo::open(dir.path()).unwrap();
        let run = |args: &[&str]| {
            repo.run(&GitCommand::new(args.iter().copied()))
                .unwrap()
                .stdout
                .trim()
                .to_owned()
        };
        run(&[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-qm",
            "initial",
            "--allow-empty",
        ]);
        let content = "lost\r\n";
        let id = repo
            .run_with_input(
                &GitCommand::new(["hash-object", "-w", "--stdin"]),
                Some(content.as_bytes()),
            )
            .unwrap()
            .stdout
            .trim()
            .to_owned();
        let cancel = Arc::default();
        let mut stages = Vec::new();
        let result = in_lane(&cancel, || repo.recovery_scan(|stage| stages.push(stage.to_owned()))).unwrap();
        assert!(!stages.is_empty());
        let mut found = false;
        let batches = send_recovery(result, &cancel, |batch| {
            found |= batch.files.iter().any(|file| file.id == id);
            Ok(())
        })
        .unwrap();
        assert!(batches > 0 && found);
        let text = in_lane(&cancel, || repo.lost_file_text(&id)).unwrap();
        assert_eq!(text.as_deref(), Some(content));
        let destination = dir.path().join("saved");
        repo.save_lost_file(&id, &destination).unwrap();
        assert_eq!(std::fs::read(destination).unwrap(), content.as_bytes());
        assert!(repo.save_lost_file(&id, &dir.path().join(".git/config")).is_err());
        let query = oxbow_core::reflog::ReflogQuery {
            all_moves: true,
            limit: 1,
            ..Default::default()
        };
        let page = in_lane(&cancel, || repo.reflog_page(&query)).unwrap();
        assert_eq!(page.entries[0].id, run(&["rev-parse", "HEAD"]));
        cancel.store(true, Ordering::Relaxed);
        assert!(matches!(
            in_lane(&cancel, || repo.lost_file_text(&id)),
            Err(Error::Cancelled)
        ));
        assert!(matches!(
            in_lane(&cancel, || repo.reflog_page(&query)),
            Err(Error::Cancelled)
        ));
    }

    #[test]
    fn stash_check_and_comparison_stop_independently() {
        let mut slot = crate::session::Slot::default();
        let first = slot.lane("stash-check".into());
        let compare = slot.lane("stash-compare".into());
        let newer = slot.lane("stash-check".into());
        assert!(matches!(in_lane(&first, || Ok(())), Err(Error::Cancelled)));
        assert!(in_lane(&compare, || Ok(())).is_ok());
        slot.stop_reads();
        for lane in [compare, newer] {
            assert!(matches!(in_lane(&lane, || Ok(())), Err(Error::Cancelled)));
        }
    }

    #[test]
    fn a_new_operation_read_cancels_only_its_own_lane() {
        let dir = private_temp_folder("oxbow-operation-ipc-").unwrap();
        run_in(dir.path(), &GitCommand::new(["init", "-q"]), None).unwrap();
        let repo = Repo::open(dir.path()).unwrap();
        std::fs::write(dir.path().join("staged"), "change\n").unwrap();
        repo.perform(&Action::Stage {
            paths: vec!["staged".to_owned()],
        })
        .unwrap();
        let tip = repo.operation_log_tip().unwrap().unwrap();
        let mut slot = crate::session::Slot::default();
        let first = slot.lane("operationChanges".into());
        let live = slot.lane("compareSnapshot".into());
        let newer = slot.lane("operationChanges".into());
        let changes = || repo.operation_changes(&tip, oxbow_core::oplog::OperationSource::Index);
        assert!(matches!(in_lane(&first, changes), Err(Error::Cancelled)));
        assert_eq!(in_lane(&newer, changes).unwrap().files[0].file.path, "staged");
        assert!(
            in_lane(&live, || repo.compare_snapshot(&tip, false))
                .unwrap()
                .staging_differs
        );
    }
}
