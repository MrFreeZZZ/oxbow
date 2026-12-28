//! Reads of the history: the graph, a commit and its diff, comparing, file history and
//! blame, search, the Operation Log and Edit Stack.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use oxbow_core::recovery::Recovery;
use oxbow_core::{CommitDetail, DiffContext, DiffPage, FileDiff, FolderState, History, HistoryOptions};
use tauri::{Manager, State};

use crate::CommandResult;
use crate::session::{Address, CandidateCursor};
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

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum HistoryReuse {
    Watch,
    Page,
}

fn should_reopen(options: &HistoryOptions, opened_at: Option<u64>, reuse: Option<HistoryReuse>, prior: bool) -> bool {
    // Graph scope and page size say nothing about why a read was requested.
    let may_reuse = match reuse {
        Some(HistoryReuse::Watch) => options.quiet,
        Some(HistoryReuse::Page) => true,
        None => false,
    };
    let covered = options.seen.is_some() && options.seen == opened_at;
    (prior || options.seen.is_some_and(|seen| seen > 0)) && !(may_reuse && covered)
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
        let repo = if refresh { repo.reopen()? } else { repo };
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
    reuse: Option<HistoryReuse>,
    lane: Option<String>,
) -> CommandResult<History> {
    let snapshot = session.snapshots.fetch_add(1, Ordering::Relaxed) + 1;
    // Taken together: a repository opened in between must not get this one's answer. What the
    // watch noticed is counted before the read begins: a change after it is told again.
    let (repo, number, seen, opened_at, worktree_seen, mut cache, cancel) = session
        .slot(&window, |slot| {
            let (repo, number) = slot.start_history();
            let seen = slot.seen();
            let worktree_seen = slot.worktree_seen();
            let cancel = match lane {
                Some(lane) => slot.lane(lane),
                None => slot.close_cancel.clone(),
            };
            (
                repo,
                number,
                seen,
                slot.opened_at,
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
    let refresh = should_reopen(&options, opened_at, reuse, !cache.is_empty() || known.is_some());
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
            slot.keep_repo(number, &fresh, seen, refresh);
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
/// Keep the stamp for one complete watch generation, including changes to .git/shallow.
async fn commit_key(
    window: &RepoRequest,
    repo: &oxbow_core::Repo,
    cancel: &Arc<AtomicBool>,
    request: String,
) -> CommandResult<String> {
    check_cancel(cancel).map_err(|e| e.to_string())?;
    let session = window.state::<Session>();
    let (seen, cached, epoch) = session
        .slot(window, |slot| (slot.seen(), slot.shallow, slot.shallow_epoch))
        .ok_or_else(|| oxbow_core::Error::Cancelled.to_string())?;
    let stamp = if let Some((_, stamp)) = cached.filter(|(generation, _)| Some(*generation) == seen) {
        stamp
    } else {
        let copy = repo.clone();
        let stop = cancel.clone();
        let stamp = blocking(move || in_lane(&stop, || Ok(copy.shallow_stamp()))).await?;
        if let Some(generation) = seen {
            session.slot(window, |slot| {
                if slot.seen() == seen && slot.shallow_epoch == epoch {
                    slot.shallow = Some((generation, stamp));
                }
            });
        }
        stamp
    };
    Ok(format!(
        "{request}\0{}\0{:?}\0{stamp}",
        repo.workdir().display(),
        repo.diff_options()
    ))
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
    let key = commit_key(&window, &repo, &cancel, format!("detail\0{id}\0{count:?}")).await?;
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
        let cached = Cached::Detail(detail.clone()).entry(key);
        session.slot(&window, |slot| slot.commits.put(cached));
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
    let key = commit_key(&window, &repo, &cancel, format!("diff\0{id}\0{path:?}\0{whole_file}")).await?;
    if let Some(Cached::Diffs(diffs)) = session.slot(&window, |slot| slot.commits.get(&key)).flatten() {
        return Ok(diffs);
    }
    let diffs = read(&window, at(&repo), "Read a commit's changes", move || {
        repo.commit_diff_with(&id, path.as_deref(), context, &cancel)
    })
    .await?;
    let diffs = Arc::new(diffs);
    if !diffs.iter().any(|d| d.submodule.is_some()) {
        let cached = Cached::Diffs(diffs.clone()).entry(key);
        session.slot(&window, |slot| slot.commits.put(cached));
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
    let key = commit_key(
        &window,
        &repo,
        &cancel,
        format!("page\0{id}\0{from}\0{budget}\0{whole_file}"),
    )
    .await?;
    if let Some(Cached::Page(page)) = session.slot(&window, |slot| slot.commits.get(&key)).flatten() {
        return Ok(page);
    }
    let page = read(&window, at(&repo), "Read a commit's changes", move || {
        repo.commit_diff_page(&id, from, budget, context, &cancel)
    })
    .await?;
    let page = Arc::new(page);
    if !page.diffs.iter().any(|d| d.submodule.is_some()) {
        let cached = Cached::Page(page.clone()).entry(key);
        session.slot(&window, |slot| slot.commits.put(cached));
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
    lane: Option<String>,
) -> CommandResult<oxbow_core::Comparison> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, lane);
    read(&window, at(&repo), "Compare", move || {
        in_lane(&cancel, || repo.compare(&base, &target, mode))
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
    let request = window.clone();
    let address = window
        .address
        .clone()
        .ok_or_else(|| oxbow_core::Error::Cancelled.to_string())?;
    read(&window, at(&repo), "Compare with the working copy", move || {
        read_working_comparison(
            &request.state::<Session>(),
            &address,
            &repo,
            &base,
            scope,
            &lane,
            &cancel,
        )
    })
    .await
}

fn read_working_comparison(
    session: &Session,
    address: &Address,
    repo: &oxbow_core::Repo,
    base: &str,
    scope: oxbow_core::WorkingScope,
    lane: &str,
    cancel: &Arc<AtomicBool>,
) -> oxbow_core::Result<oxbow_core::WorkingComparison> {
    let mut result = in_lane(cancel, || repo.compare_working_tree(base, scope))?;
    // Transfer ownership on this worker. Even a late answer after tab close
    // must release its scratch directory before returning to the executor.
    if session.with_slot(address, |slot| {
        slot.keep_comparison(lane, cancel, &mut result.comparison)
    }) != Some(true)
    {
        return Err(oxbow_core::Error::Cancelled);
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
    let request = window.clone();
    read(&window, at(&repo), "Compare stash with the working copy", move || {
        let mut result = in_lane(&cancel, || {
            repo.compare_stash_with_working_copy(index, &id, path.as_deref())
        })?;
        // Transfer ownership on this worker. Even a late answer after tab close
        // must release its scratch directory before returning to the executor.
        if request
            .state::<Session>()
            .slot(&request, |slot| slot.keep_comparison(&lane, &cancel, &mut result))
            != Some(true)
        {
            return Err(oxbow_core::Error::Cancelled);
        }
        Ok(result)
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

async fn favorite_read<T: Send + 'static>(
    window: RepoRequest,
    lane: String,
    title: &'static str,
    work: impl FnOnce(&oxbow_core::Repo) -> oxbow_core::Result<T> + Send + 'static,
) -> CommandResult<T> {
    let session = window.state::<Session>();
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, Some(lane));
    read(&window, at(&repo), title, move || {
        oxbow_core::cli::without_lazy_fetch(|| read_history(repo, true, &cancel, work)).map(|(_, result)| result)
    })
    .await
}

#[tauri::command]
pub(crate) async fn favorite_facts(
    window: RepoRequest,
    keys: Vec<oxbow_core::FavoriteKey>,
    head: Option<String>,
    include_file_dates: bool,
    selected_oid: Option<String>,
    lane: String,
) -> CommandResult<Vec<oxbow_core::FavoriteFact>> {
    favorite_read(window, lane, "Check Favorites", move |repo| {
        repo.favorite_facts(&keys, head.as_deref(), include_file_dates, selected_oid.as_deref())
    })
    .await
}

#[tauri::command]
pub(crate) async fn favorite_branch_commits(
    window: RepoRequest,
    tip: String,
    cursor: Option<oxbow_core::FavoriteCursor>,
    limit: u32,
    lane: String,
) -> CommandResult<oxbow_core::FavoritePage> {
    let session = window.state::<Session>();
    let repo = current(&session, &window)?;
    let address = window.address.clone().ok_or_else(stale_candidates)?;
    // Move the walk out while reading. A second request cannot consume the same page.
    let (cancel, previous) = session
        .with_active_slot(&address, |slot| {
            if let Some(token) = &cursor {
                slot.take_recent(&lane, &tip, token)
                    .map(|(stop, walk)| (stop, Some(walk)))
            } else {
                Some((slot.search_lane(lane.clone()), None))
            }
        })
        .flatten()
        .ok_or("Recent commits expired. Try again.")?;
    let request = window.clone();
    read(&window, at(&repo), "Read recent branch commits", move || {
        oxbow_core::cli::without_lazy_fetch(|| {
            in_lane(&cancel, || {
                let mut walk = match previous {
                    Some(walk) => walk,
                    None => Box::new(repo.reopen()?.favorite_branch_walk(&tip)?),
                };
                let page = walk.page(&tip, cursor.as_ref(), limit)?;
                if page.next.is_some()
                    && request
                        .state::<Session>()
                        .with_active_slot(&address, |slot| slot.keep_recent(&lane, &cancel, walk))
                        != Some(true)
                {
                    return Err(oxbow_core::Error::Cancelled);
                }
                Ok(page)
            })
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn favorite_file_branch(
    window: RepoRequest,
    path: String,
    lane: String,
) -> CommandResult<Option<oxbow_core::FavoriteFileBranch>> {
    favorite_read(window, lane, "Find a branch containing a file", move |repo| {
        repo.favorite_file_branch(&path)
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
    let favorite = lane.as_deref() == Some("favorites-file");
    let cancel = session.lane(&window, lane);
    read(&window, at(&repo), "Read a file's history", move || {
        let history = || repo.file_history_with(&path, rev.as_deref(), &cancel);
        if favorite {
            oxbow_core::cli::without_lazy_fetch(|| in_lane(&cancel, history))
        } else {
            history()
        }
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

#[test]
fn candidate_page_contract() {
    let contract: serde_json::Value = serde_json::from_str(include_str!("../../tests/contract.json")).unwrap();
    let json = serde_json::to_value(CandidatesPage {
        page: oxbow_core::CandidatePage {
            items: vec![],
            total: None,
            selected: None,
            direct_id: None,
        },
        next: None,
        search_id: 1,
    })
    .unwrap();
    let mut keys: Vec<_> = json.as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(serde_json::json!(keys), contract["CompareCandidatesPage"]);
}

fn stale_candidates() -> String {
    "Commit search expired. Reopen the list to refresh it.".to_owned()
}

/// Only the lane and blocking workers own a search. A queued or aborted IPC
/// future must never become the last owner of its backing file.
struct CandidateTicket {
    cursor: std::sync::Weak<CandidateCursor>,
    cancel: Arc<AtomicBool>,
}

impl CandidateTicket {
    fn acquire(&self) -> oxbow_core::Result<Arc<CandidateCursor>> {
        check_cancel(&self.cancel)?;
        self.cursor.upgrade().ok_or(oxbow_core::Error::Cancelled)
    }
}

fn candidate_cursor(
    session: &Session,
    address: &Address,
    lane: &str,
    id: u64,
    query: Option<&str>,
) -> CommandResult<CandidateTicket> {
    session
        .with_slot(address, |slot| {
            let cursor = slot.candidates(lane, id, query)?;
            Some(CandidateTicket {
                cursor: Arc::downgrade(cursor),
                cancel: cursor.cancel.clone(),
            })
        })
        .flatten()
        .ok_or_else(stale_candidates)
}

fn resume_candidates(
    session: &Session,
    address: &Address,
    lane: &str,
    query: &str,
    token: &str,
    offset: Option<usize>,
) -> CommandResult<(CandidateTicket, usize)> {
    let (key, position) = token.split_once('-').ok_or_else(stale_candidates)?;
    let id = key.parse().map_err(|_| stale_candidates())?;
    let start = position.parse().map_err(|_| stale_candidates())?;
    let cursor = candidate_cursor(session, address, lane, id, Some(query))?;
    // Show all can jump directly to any visible row once the total is known.
    Ok((cursor, offset.unwrap_or(start)))
}

fn candidate_page(
    cursor: &CandidateCursor,
    repo: &oxbow_core::Repo,
    seen: Option<u64>,
    resume: Option<usize>,
    limit: usize,
    selected: Option<&str>,
) -> oxbow_core::Result<CandidatesPage> {
    if resume.is_some() && !cursor.is_current(repo, seen)? {
        return Err(oxbow_core::Error::Git(stale_candidates()));
    }
    let start = resume.unwrap_or(0);
    let page = cursor.search.page(start, limit.clamp(1, 25), selected)?;
    let end = start + page.items.len();
    let next = page
        .total
        .is_none_or(|n| n > end)
        .then(|| format!("{}-{end}", cursor.id));
    Ok(CandidatesPage {
        page,
        next,
        search_id: cursor.id,
    })
}

fn candidate_total(
    cursor: &CandidateCursor,
    repo: &oxbow_core::Repo,
    seen: impl FnOnce() -> Option<u64>,
) -> oxbow_core::Result<usize> {
    in_lane(&cursor.cancel, || {
        let total = cursor.search.total()?;
        if !cursor.is_current(repo, seen())? {
            return Err(oxbow_core::Error::Git(stale_candidates()));
        }
        Ok(total)
    })
}

fn publish_candidates(
    session: &Session,
    address: &Address,
    lane: &str,
    cursor: &Arc<CandidateCursor>,
) -> oxbow_core::Result<()> {
    if session.with_slot(address, |slot| slot.keep_candidates(lane, cursor)) != Some(true) {
        return Err(oxbow_core::Error::Cancelled);
    }
    Ok(())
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
    let request = window.clone();
    let address = window.address.clone().ok_or_else(stale_candidates)?;
    let (previous, start, cancel) = if let Some(cursor) = cursor {
        let (previous, start) = resume_candidates(&session, &address, &lane, &query, &cursor, offset)?;
        let cancel = previous.cancel.clone();
        (Some(previous), Some(start), cancel)
    } else {
        let cancel = session
            .with_active_slot(&address, |slot| slot.search_lane(lane.clone()))
            .ok_or_else(|| oxbow_core::Error::Cancelled.to_string())?;
        (None, None, cancel)
    };
    let stop = cancel.clone();
    let name = lane.clone();
    let result = read(&window, at(&repo), "Find commits to compare", move || {
        in_lane(&stop, || {
            let session = request.state::<Session>();
            let seen = session.slot(&request, |slot| slot.seen()).flatten();
            let cursor = if let Some(previous) = previous {
                previous.acquire()?
            } else {
                let search = repo.candidate_search(&query, stop.clone())?;
                CandidateCursor::new(query, search, stop.clone(), seen)
            };
            let page = candidate_page(&cursor, &repo, seen, start, limit, selected_id.as_deref())?;
            publish_candidates(&session, &address, &name, &cursor)?;
            Ok(page)
        })
    })
    .await;
    if result.is_err() {
        session.slot(&window, |slot| slot.discard_candidates(&lane, &cancel));
    }
    result
}

#[tauri::command]
pub(crate) async fn compare_candidates_total(
    window: RepoRequest,
    session: State<'_, Session>,
    lane: String,
    search_id: u64,
) -> CommandResult<usize> {
    let repo = current(&session, &window)?;
    let address = window.address.as_ref().ok_or_else(stale_candidates)?;
    let ticket = candidate_cursor(&session, address, &lane, search_id, None)?;
    let cancel = ticket.cancel.clone();
    let request = window.clone();
    let result = read(&window, at(&repo), "Count matching commits", move || {
        let cursor = ticket.acquire()?;
        candidate_total(&cursor, &repo, || {
            request.state::<Session>().slot(&request, |slot| slot.seen()).flatten()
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
    fn only_pages_and_watcher_reads_can_reuse_a_fully_watched_repository() {
        use HistoryReuse::{Page, Watch};
        assert!(!should_reopen(&HistoryOptions::default(), None, None, false));
        for focus in [false, true] {
            for limit in [oxbow_core::PAGE, 2 * oxbow_core::PAGE] {
                let mut options = HistoryOptions {
                    focus,
                    limit,
                    seen: Some(7),
                    ..Default::default()
                };
                assert!(should_reopen(&options, Some(7), None, true)); // Reload or action
                assert!(!should_reopen(&options, Some(7), Some(Page), true));
                assert!(should_reopen(&options, Some(7), Some(Watch), true));
                options.quiet = true;
                assert!(should_reopen(&options, Some(7), None, true)); // Window focus
                assert!(!should_reopen(&options, Some(7), Some(Watch), true));
                for reason in [Watch, Page] {
                    assert!(should_reopen(&options, Some(6), Some(reason), true));
                    let uncovered = HistoryOptions {
                        seen: None,
                        ..options.clone()
                    };
                    assert!(should_reopen(&uncovered, None, Some(reason), true));
                }
            }
        }
    }

    fn comparison_session(test: impl FnOnce(&Session, &Address, &Repo)) {
        let dir = private_temp_folder("oxbow-comparison-ipc-").unwrap();
        run_in(dir.path(), &GitCommand::new(["init", "-q", "-b", "main"]), None).unwrap();
        let repo = Repo::open(dir.path()).unwrap();
        let mut input = String::new();
        for n in 1..=28 {
            let message = format!("commit {n}");
            input.push_str(&format!(
                "commit refs/heads/main\ncommitter Test <test@example.com> {} +0000\ndata {}\n{message}\n\n",
                1700000000 + n,
                message.len()
            ));
        }
        repo.run_with_input(&GitCommand::new(["fast-import", "--quiet"]), Some(input.as_bytes()))
            .unwrap();
        let session = Session::default();
        let crate::session::Opened::New(address) = session.finish_open("main", None, repo.clone()).unwrap() else {
            panic!("new repository");
        };
        session.activate(&address, None).unwrap();
        test(&session, &address, &repo);
    }

    #[test]
    fn reopening_invalidates_in_flight_and_cached_shallow_stamps() {
        comparison_session(|session, address, repo| {
            session
                .with_slot(address, |slot| {
                    slot.shallow = Some((1, 23));
                    let epoch = slot.shallow_epoch;
                    let (_, page) = slot.start_history();
                    slot.keep_repo(page, repo, Some(1), false);
                    assert_eq!(slot.shallow, Some((1, 23)));
                    let (_, reload) = slot.start_history();
                    slot.keep_repo(reload, repo, Some(1), true);
                    assert_eq!(slot.shallow, None);
                    assert_ne!(slot.shallow_epoch, epoch);
                })
                .unwrap();
        });
    }

    #[test]
    fn working_comparison_pins_the_snapshot_only_for_the_current_lane() {
        comparison_session(|session, address, repo| {
            let path = repo.workdir().join("tracked.txt");
            std::fs::write(&path, "staged").unwrap();
            repo.run(&GitCommand::new(["add", "--", "tracked.txt"])).unwrap();
            std::fs::write(&path, "changed").unwrap();
            let start = || session.with_slot(address, |slot| slot.lane("view".into())).unwrap();
            let compare = |stop| {
                read_working_comparison(
                    session,
                    address,
                    repo,
                    "refs/heads/main",
                    oxbow_core::WorkingScope::AllChanges,
                    "view",
                    stop,
                )
            };
            let old = start();
            let current = start();
            assert!(matches!(compare(&old), Err(Error::Cancelled)));
            let shown = compare(&current).unwrap().comparison;
            assert!(shown.snapshot.is_none());
            assert_eq!(repo.tree_files(&shown.from, &shown.target_id).unwrap().len(), 1);
            // A result from another lane must not replace the displayed snapshot.
            let foreign = Arc::default();
            assert!(matches!(compare(&foreign), Err(Error::Cancelled)));
            assert_eq!(repo.tree_files(&shown.from, &shown.target_id).unwrap().len(), 1);
            session.with_slot(address, |slot| slot.stop_reads()).unwrap();
        });
    }

    #[test]
    fn closing_a_tab_during_a_page_rejects_publication_without_pinning_the_search() {
        comparison_session(|session, address, repo| {
            let stop = session
                .with_active_slot(address, |slot| slot.search_lane("search".into()))
                .unwrap();
            let search = repo.candidate_search("", stop.clone()).unwrap();
            let cursor = CandidateCursor::new(String::new(), search, stop, Some(1));
            let first = candidate_page(&cursor, repo, Some(1), None, 1, None).unwrap();
            publish_candidates(session, address, "search", &cursor).unwrap();
            let (page, start) = resume_candidates(session, address, "search", "", &first.next.unwrap(), None).unwrap();
            let count = candidate_cursor(session, address, "search", cursor.id, None).unwrap();
            assert_eq!(
                Arc::strong_count(&cursor),
                2,
                "only the lane and the worker own the search"
            );
            drop(cursor);

            let worker = page.acquire().unwrap();
            candidate_page(&worker, repo, Some(1), Some(start), 1, None).unwrap();
            session.close_one(address, false, false).unwrap();
            assert!(matches!(
                publish_candidates(session, address, "search", &worker),
                Err(Error::Cancelled)
            ));
            assert!(matches!(count.acquire(), Err(Error::Cancelled)));
            assert!(matches!(page.acquire(), Err(Error::Cancelled)));
        });
    }

    #[test]
    fn candidate_commands_validate_cursors_offsets_limits_and_total() {
        comparison_session(|session, address, repo| {
            let stop = session
                .with_active_slot(address, |slot| slot.search_lane("search".into()))
                .unwrap();
            let search = repo.candidate_search("", stop.clone()).unwrap();
            let cursor = CandidateCursor::new(String::new(), search, stop.clone(), Some(1));
            let id = cursor.id;
            let page = |start, limit, seen| candidate_page(&cursor, repo, Some(seen), start, limit, None);
            let first = page(None, 0, 1).unwrap();
            assert_eq!(first.page.items.len(), 1);
            let token = first.next.unwrap();
            assert_eq!(token, format!("{id}-1"));
            publish_candidates(session, address, "search", &cursor).unwrap();
            let resume = |key: &str, offset| resume_candidates(session, address, "search", "", key, offset);
            let lookup = |id| candidate_cursor(session, address, "search", id, None);
            assert!(lookup(id + 1).is_err());
            assert!(resume("broken", None).is_err());
            assert!(resume(&format!("{id}-broken"), None).is_err());
            assert!(resume(&format!("{}-1", id + 1), None).is_err());
            assert!(resume_candidates(session, address, "search", "other", &token, None).is_err());
            let found = lookup(id).unwrap().acquire().unwrap();
            assert_eq!(candidate_total(&found, repo, || Some(1)).unwrap(), 28);
            let (_, start) = resume(&token, None).unwrap();
            assert_eq!(start, 1);
            let next = page(Some(start), usize::MAX, 1).unwrap();
            assert_eq!(next.page.items.len(), 25);
            assert_eq!(next.next, Some(format!("{id}-26")));
            let (_, jump) = resume(&token, Some(3)).unwrap();
            assert_eq!(jump, 3);
            let end = page(Some(jump), 25, 1).unwrap();
            assert_eq!(end.page.total, Some(28));
            assert_eq!(end.page.items.len(), 25);
            assert_eq!(end.page.items[0].id, next.page.items[2].id);
            assert_eq!(end.next, None);
            let past = page(Some(28), 25, 1).unwrap();
            assert!(past.page.items.is_empty() && past.next.is_none());
            repo.run(&GitCommand::new(["branch", "moved", "HEAD~1"])).unwrap();
            assert!(matches!(page(Some(1), 1, 2), Err(Error::Git(message)) if message == stale_candidates()));
            assert!(
                matches!(candidate_total(&found, repo, || Some(2)), Err(Error::Git(message)) if message == stale_candidates())
            );
            session
                .with_slot(address, |slot| slot.discard_candidates("search", &stop))
                .unwrap();
            assert!(lookup(id).is_err() && resume(&token, None).is_err());
            assert!(matches!(
                candidate_total(&found, repo, || Some(2)),
                Err(Error::Cancelled)
            ));
        });
    }

    #[test]
    fn failed_history_refresh_never_reuses_the_old_handle_and_recovers_after_repair() {
        let dir = private_temp_folder("oxbow-refresh-history-").unwrap();
        run_in(dir.path(), &GitCommand::new(["init", "-q", "-b", "main"]), None).unwrap();
        let repo = Repo::open(dir.path()).unwrap();
        repo.run(&GitCommand::new([
            "-c",
            "user.name=Tester",
            "-c",
            "user.email=t@example.org",
            "commit",
            "--allow-empty",
            "-qm",
            "Root",
        ]))
        .unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let options = HistoryOptions::default();
        let mut cache = oxbow_core::HistoryCache::default();
        let (repo, first) = read_history(repo, false, &cancel, |r| r.history_with(&options, &mut cache, None)).unwrap();
        assert!(first.head.commit.is_some());

        let path = dir.path().join(".git/config");
        let original = std::fs::read(&path).unwrap();
        let mut invalid = original.clone();
        invalid.extend_from_slice(b"\n[core]\n repositoryFormatVersion = 1\n[extensions]\n unknownOxbowTest = true\n");
        std::fs::write(&path, invalid).unwrap();
        let result = read_history(repo.clone(), true, &cancel, |_| -> oxbow_core::Result<()> {
            panic!("used the previous repository after a failed reopen")
        });
        assert!(matches!(result, Err(Error::Command { code: Some(128), .. })));
        read_history(repo.clone(), false, &cancel, |_| Ok(())).unwrap();
        std::fs::write(path, original).unwrap();
        let (_, restored) = read_history(repo, true, &cancel, |r| {
            r.history_with(&options, &mut cache, Some(&first.key))
        })
        .unwrap();
        assert_eq!(restored.head, first.head);
        assert!(restored.problems.is_empty());
    }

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
