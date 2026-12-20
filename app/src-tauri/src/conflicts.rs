//! A file in conflict: its sides, the hand-made resolution kept as a draft, and the merge
//! tool.

use std::path::{Path, PathBuf};

use oxbow_core::console;
use oxbow_core::{ConflictFile, ConflictSource, MergeTool, Repo};
use serde_json::Value;
use tauri::{AppHandle, State};

use crate::recent::drafts_dir;
use crate::session::{RepoRequest, Session, at, current, logged, read};
use crate::{CommandResult, drafts};

#[tauri::command]
pub(crate) async fn staged_conflict_text(
    window: RepoRequest,
    session: State<'_, Session>,
    path: String,
) -> CommandResult<Option<String>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read staged result", move || {
        repo.staged_conflict_text(&path)
    })
    .await
}

/// Both sides of a conflicted file, for the Conflicts screen.
#[tauri::command]
pub(crate) async fn conflict_file(
    window: RepoRequest,
    session: State<'_, Session>,
    path: String,
) -> CommandResult<ConflictFile> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read a conflict", move || repo.conflict_file(&path)).await
}

#[tauri::command]
pub(crate) async fn conflict_syntax(
    window: RepoRequest,
    session: State<'_, Session>,
    path: String,
    stages: String,
    wanted: [bool; 3],
) -> CommandResult<[Option<ConflictSource>; 3]> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read conflict syntax sources", move || {
        repo.conflict_syntax(&path, &stages, wanted)
    })
    .await
}

#[tauri::command]
pub(crate) async fn conflict_revisions(
    window: RepoRequest,
    session: State<'_, Session>,
    path: String,
    stages: String,
) -> CommandResult<[Option<oxbow_core::ConflictRevision>; 3]> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Identify conflict versions", move || {
        repo.conflict_revisions(&path, &stages)
    })
    .await
}

#[tauri::command]
pub(crate) async fn conflict_comparison(
    window: RepoRequest,
    session: State<'_, Session>,
    path: String,
    stages: String,
    side: oxbow_core::ConflictSide,
) -> CommandResult<oxbow_core::ConflictDiff> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Compare with the common ancestor", move || {
        repo.conflict_comparison(&path, &stages, side)
    })
    .await
}

#[tauri::command]
pub(crate) async fn conflict_review(
    window: RepoRequest,
    session: State<'_, Session>,
    path: String,
    stages: String,
    side: Option<oxbow_core::ConflictSide>,
    picks: Vec<oxbow_core::Resolution>,
    text: Option<String>,
) -> CommandResult<oxbow_core::ConflictDiff> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Review conflict result", move || {
        repo.conflict_review(&path, &stages, side, &picks, text.as_deref())
    })
    .await
}

#[tauri::command]
pub(crate) async fn conflict_history(
    window: RepoRequest,
    session: State<'_, Session>,
    path: String,
    rev: String,
    start: u32,
    end: u32,
    lane: String,
) -> CommandResult<oxbow_core::ConflictHistory> {
    let repo = current(&session, &window)?;
    let cancel = session.lane(&window, Some(lane));
    read(&window, at(&repo), "Read conflict history", move || {
        repo.conflict_history(&path, &rev, start, end, &cancel)
    })
    .await
}

/// The merge tool git is set to open, for the Conflicts screen's button.
#[tauri::command]
pub(crate) async fn merge_tool(window: RepoRequest, session: State<'_, Session>) -> CommandResult<Option<MergeTool>> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read the merge tool", move || Ok(repo.merge_tool())).await
}

/// The draft file of the window's working folder, in the app's data folder.
fn draft_file(app: &AppHandle, repo: &Repo) -> CommandResult<PathBuf> {
    Ok(drafts::file(&drafts_dir(app)?, repo.workdir()))
}

/// The repository at `workdir`, the working folder the Conflicts screen was opened for. A save
/// can arrive after the window opened another repository, and must still go to its own.
fn draft_repo(session: &Session, window: &RepoRequest, workdir: &str) -> CommandResult<Repo> {
    if window.explicit {
        return crate::session::expected(current(session, window)?, Some(workdir));
    }
    if let Ok(repo) = current(session, window)
        && repo.workdir() == Path::new(workdir)
    {
        return Ok(repo);
    }
    let repo = Repo::open(workdir).map_err(|err| err.to_string())?;
    if repo.workdir() != Path::new(workdir) {
        return Err(format!("{workdir} isn’t a working folder any more."));
    }
    Ok(repo)
}

/// The Conflicts screen's draft saved for the working folder `workdir`, if there is one.
#[tauri::command]
pub(crate) async fn conflict_draft(
    app: AppHandle,
    window: RepoRequest,
    session: State<'_, Session>,
    workdir: String,
) -> CommandResult<Option<Value>> {
    let repo = draft_repo(&session, &window, &workdir)?;
    let file = draft_file(&app, &repo)?;
    tauri::async_runtime::spawn_blocking(move || drafts::read(&file, repo.workdir()))
        .await
        .map_err(|err| err.to_string())?
}

/// Save the Conflicts screen's draft for the working folder `workdir`, while its operation is
/// under way.
#[tauri::command]
pub(crate) async fn save_conflict_draft(
    app: AppHandle,
    window: RepoRequest,
    session: State<'_, Session>,
    workdir: String,
    draft: Value,
) -> CommandResult<()> {
    let repo = draft_repo(&session, &window, &workdir)?;
    let file = draft_file(&app, &repo)?;
    let change = session.start_worktree_write_at(&window, repo.workdir(), Some(true))?;
    tauri::async_runtime::spawn_blocking(move || {
        let _change = change;
        // A save arriving after the operation was finished or aborted would bring its draft back.
        if repo.operation().is_ok_and(|op| op.is_none()) {
            return drafts::remove(&file);
        }
        drafts::write(&file, repo.workdir(), draft)
    })
    .await
    .map_err(|err| err.to_string())?
}

/// Remove the draft of the working folder `workdir`, once its operation is over.
#[tauri::command]
pub(crate) async fn drop_conflict_draft(
    app: AppHandle,
    window: RepoRequest,
    session: State<'_, Session>,
    workdir: String,
) -> CommandResult<()> {
    let repo = draft_repo(&session, &window, &workdir)?;
    let _change = session.start_worktree_write_at(&window, repo.workdir(), Some(true))?;
    drafts::remove(&draft_file(&app, &repo)?)
}

/// Open a conflicted file in the merge tool and wait until it quits: true when git staged it.
#[tauri::command]
pub(crate) async fn open_merge_tool(
    window: RepoRequest,
    session: State<'_, Session>,
    path: String,
    stages: String,
) -> CommandResult<bool> {
    let repo = current(&session, &window)?;
    let title = format!("Open {path} in the merge tool");
    let change = crate::turns::Running::new(&window.turn_key(), repo.name(), title.clone());
    let turns = session.turns.clone();
    let stop = session.start_change(&window, window.label(), false)?;
    logged(Some(at(&repo)), console::EntryKind::Action, title, move || {
        let Some(_turn) = turns.take(&repo.common_dir(), change, &stop.cancel, |_| {}) else {
            return Err(oxbow_core::Error::Cancelled);
        };
        repo.open_merge_tool_checked(&path, &stages)
    })
    .await
}
