//! The recent repositories: the Welcome list, the menu and the folders that went away.

use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use oxbow_core::Repo;
use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::repos::last_repo_file;
use crate::session::{RepoRequest, Session, blocking};
use crate::{CommandResult, menu};

/// Repositories opened before, newest first, kept in `recent-repositories.json`.
#[derive(Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecentRepo {
    pub(crate) path: String,
    /// When it was last opened, in seconds since 1970.
    opened: i64,
    /// Locate updates the row before the repository has been opened at its new path.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    awaiting_open: bool,
    /// Filled in when listed: the folder name, and whether the folder is gone.
    #[serde(default)]
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) missing: bool,
    /// Why a missing one is gone, when listed.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    gone: Option<oxbow_core::GoneFolder>,
}

/// How many repositories Recent Repositories keeps.
const RECENT_LIMIT: usize = 40;

// Serializes read-change-write across every window, including the shared .new file.
static LOCK: Mutex<()> = Mutex::new(());

fn recent_file(app: &AppHandle) -> CommandResult<PathBuf> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("recent-repositories.json"))
        .map_err(|err| err.to_string())
}

fn read(file: &Path, legacy: Option<&Path>) -> CommandResult<Vec<RecentRepo>> {
    match std::fs::read_to_string(file) {
        Ok(text) => {
            return serde_json::from_str(&text)
                .map_err(|err| format!("recent-repositories.json isn't a list Oxbow can read: {err}."));
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(format!("Can't read recent-repositories.json: {err}.")),
    }
    // Before the list existed, Oxbow remembered only the last repository.
    Ok(legacy
        .and_then(|file| std::fs::read_to_string(file).ok())
        .map(|path| path.trim().to_owned())
        .filter(|path| !path.is_empty())
        .map(|path| vec![entry(&path)])
        .unwrap_or_default())
}

fn try_read_recent(app: &AppHandle) -> CommandResult<Vec<RecentRepo>> {
    read(&recent_file(app)?, last_repo_file(app).as_deref())
}

/// Best-effort hints for repository discovery and migration of trusted repositories.
pub(crate) fn read_recent(app: &AppHandle) -> Vec<RecentRepo> {
    try_read_recent(app).unwrap_or_else(|err| {
        eprintln!("{err}");
        Vec::new()
    })
}

fn update(file: &Path, legacy: Option<&Path>, change: impl FnOnce(&mut Vec<RecentRepo>)) -> CommandResult<()> {
    let _lock = LOCK.lock().expect("recent lock");
    let mut list = read(file, legacy)?;
    change(&mut list);
    let text = serde_json::to_string_pretty(&list).map_err(|err| err.to_string())?;
    crate::settings::replace(file, &(text + "\n"))
        .map_err(|err| format!("Can't write recent-repositories.json: {err}."))
}

fn update_recent(app: &AppHandle, change: impl FnOnce(&mut Vec<RecentRepo>)) -> CommandResult<()> {
    update(&recent_file(app)?, last_repo_file(app).as_deref(), change)?;
    // Updating the menu reads the list again, after the write lock has been released.
    menu::recent_changed(app);
    Ok(())
}

fn entry(path: &str) -> RecentRepo {
    RecentRepo {
        path: path.to_owned(),
        opened: now(),
        awaiting_open: false,
        name: String::new(),
        missing: false,
        gone: None,
    }
}

fn remember(list: &mut Vec<RecentRepo>, path: &str) {
    list.retain(|r| r.path != path);
    list.insert(0, entry(path));
    list.truncate(RECENT_LIMIT);
}

fn relocate(list: &mut Vec<RecentRepo>, from: &str, to: &str) {
    if from == to {
        return;
    }
    list.retain(|r| r.path != to);
    if let Some(entry) = list.iter_mut().find(|r| r.path == from) {
        entry.path = to.to_owned();
        entry.awaiting_open = true;
    }
}

fn opened_path(list: &[RecentRepo], path: &str) -> bool {
    list.iter().any(|repo| repo.path == path && !repo.awaiting_open)
}

pub(crate) fn was_opened(app: &AppHandle, path: &str) -> bool {
    opened_path(&read_recent(app), path)
}

pub(crate) fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

/// Put `path` at the top of Recent Repositories.
pub(crate) fn remember_repo(app: &AppHandle, path: &str) {
    if let Err(err) = update_recent(app, |list| remember(list, path)) {
        // Saving recents is a convenience: a failure must not prevent opening the repository.
        eprintln!("{err}");
    }
}

#[tauri::command]
pub(crate) async fn recent_repos(app: AppHandle) -> CommandResult<Vec<RecentRepo>> {
    tauri::async_runtime::spawn_blocking(move || recent_with_status(app))
        .await
        .map_err(|e| e.to_string())?
}

pub(crate) fn recent_with_status(app: AppHandle) -> CommandResult<Vec<RecentRepo>> {
    let list = try_read_recent(&app)?;
    let mut gone = oxbow_core::GoneFolders::default();
    let known: Vec<PathBuf> = list.iter().map(|r| PathBuf::from(&r.path)).collect();
    Ok(list
        .into_iter()
        .map(|mut r| {
            let path = Path::new(&r.path);
            r.name = path
                .file_name()
                .map_or_else(|| r.path.clone(), |n| n.to_string_lossy().into_owned());
            r.missing = !path.is_dir();
            if r.missing {
                r.gone = gone.get(path, &known);
            }
            r
        })
        .collect())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CloneMatch {
    path: String,
    name: String,
    already_open: bool,
}

fn discoverable_url(url: &str) -> bool {
    // Signed URLs can carry credentials in parameters with arbitrary names.
    !url.is_empty()
        && !url.split_once("://").is_some_and(|(_, rest)| rest.contains(['?', '#']))
        && oxbow_core::console::mask(url) == url
}

fn clone_match(path: &Path, canonical: &Path, url: &str, cancel: &AtomicBool) -> Option<Repo> {
    if cancel.load(Ordering::Relaxed) || !path.join(".git").exists() {
        return None;
    }
    let repo = Repo::open(path).ok()?;
    // A vanished or replaced root must not resolve to a repository in its parent.
    (repo.workdir().canonicalize().ok()?.as_path() == canonical && repo.matches_fetch_url(url, cancel)).then_some(repo)
}

fn clone_matches(candidates: Vec<(PathBuf, bool)>, url: &str, cancel: &AtomicBool) -> Vec<CloneMatch> {
    let mut seen = HashSet::new();
    candidates
        .into_iter()
        .take_while(|_| !cancel.load(Ordering::Relaxed))
        .filter_map(|(path, already_open)| {
            let path = dunce::simplified(&path);
            let canonical = path.canonicalize().ok()?;
            if !seen.insert(canonical.clone()) {
                return None;
            }
            let repo = clone_match(path, &canonical, url, cancel)?;
            let name = path
                .file_name()
                .map_or_else(|| repo.name(), |name| name.to_string_lossy().into_owned());
            Some(CloneMatch {
                path: path.to_str()?.to_owned(),
                name,
                already_open,
            })
        })
        .collect()
}

fn clone_match_key(window: &RepoRequest, id: &str) -> String {
    format!("{}:clone-match:{id}", window.output_owner())
}

fn remember_clone_match_cancel(cancels: &mut VecDeque<String>, key: String) {
    const LIMIT: usize = 128;
    if cancels.len() == LIMIT {
        cancels.pop_front();
    }
    cancels.push_back(key);
}

fn take_clone_match_cancel(cancels: &mut VecDeque<String>, key: &str) -> bool {
    let Some(index) = cancels.iter().position(|cancelled| cancelled == key) else {
        return false;
    };
    cancels.remove(index);
    true
}

#[tauri::command]
pub(crate) async fn clone_matches_for_url(
    app: AppHandle,
    window: RepoRequest,
    session: State<'_, Session>,
    url: String,
    id: String,
) -> CommandResult<Vec<CloneMatch>> {
    if !discoverable_url(url.trim()) {
        return Ok(Vec::new());
    }
    let key = clone_match_key(&window, &id);
    let stop = {
        let mut cancels = session.clone_match_cancels.lock().expect("clone match lock");
        if take_clone_match_cancel(&mut cancels, &key) {
            return Ok(Vec::new());
        }
        session.new_stop_in(&window, &key)
    };
    let cancel = stop.cancel.clone();
    let mut candidates: Vec<_> = session
        .repositories
        .lock()
        .expect("session lock")
        .open_paths()
        .map(|path| (path.to_path_buf(), true))
        .collect();
    candidates.sort_unstable();
    let rows = blocking(move || {
        if cancel.load(Ordering::Relaxed) {
            return Ok(Vec::new());
        }
        candidates.extend(
            read_recent(&app)
                .into_iter()
                .map(|repo| (PathBuf::from(repo.path), false)),
        );
        Ok(clone_matches(candidates, url.trim(), &cancel))
    })
    .await?;
    if window.address.is_some() {
        window.ensure_open()?;
    }
    Ok(rows)
}

#[tauri::command]
pub(crate) fn cancel_clone_matches(window: RepoRequest, session: State<'_, Session>, id: String) {
    let key = clone_match_key(&window, &id);
    let mut cancels = session.clone_match_cancels.lock().expect("clone match lock");
    session.stops.stop(&key);
    remember_clone_match_cancel(&mut cancels, key);
}

#[tauri::command]
pub(crate) async fn revalidate_clone_match(
    app: AppHandle,
    session: State<'_, Session>,
    path: String,
    url: String,
) -> CommandResult<Option<String>> {
    if !discoverable_url(url.trim()) {
        return Ok(None);
    }
    let mut paths = session
        .repositories
        .lock()
        .expect("session lock")
        .open_paths()
        .map(Path::to_path_buf)
        .collect::<Vec<_>>();
    blocking(move || {
        paths.extend(read_recent(&app).into_iter().map(|repo| PathBuf::from(repo.path)));
        Ok(revalidate_match(Path::new(&path), url.trim(), paths))
    })
    .await
}

fn known_clone_folder(folder: &Path, known: &[PathBuf]) -> bool {
    if known.iter().any(|path| dunce::simplified(path) == folder) {
        return true;
    }
    // Windows may expand an 8.3 name when canonicalizing a repository. Resolve only known paths.
    cfg!(windows)
        && known
            .iter()
            .any(|path| path.is_absolute() && path.canonicalize().is_ok_and(|full| dunce::simplified(&full) == folder))
}

fn revalidate_match(path: &Path, url: &str, known: impl AsRef<[PathBuf]>) -> Option<String> {
    let folder = dunce::simplified(path);
    if !folder.is_absolute() || !known_clone_folder(folder, known.as_ref()) {
        return None;
    }
    let canonical = folder.canonicalize().ok()?;
    clone_match(folder, &canonical, url, &AtomicBool::new(false))?;
    Some(folder.to_str()?.to_owned())
}

/// Folders of the repositories a gone folder may be a worktree of: the window's own, whose
/// records outlive the folder, and the recent ones.
pub(crate) fn known_repos(app: &AppHandle, session: &Session, window: &RepoRequest) -> Vec<PathBuf> {
    let open = session.slot(window, |slot| slot.repo.as_ref().map(Repo::common_dir));
    open.flatten()
        .and_then(|common| {
            (common.file_name().is_some_and(|name| name == ".git"))
                .then(|| common.parent().map(Path::to_path_buf))
                .flatten()
        })
        .into_iter()
        .chain(read_recent(app).into_iter().map(|r| PathBuf::from(r.path)))
        .collect()
}

/// Where the window's Conflicts drafts are kept.
pub(crate) fn drafts_dir(app: &AppHandle) -> CommandResult<PathBuf> {
    let dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
    Ok(dir.join("conflict-drafts"))
}

/// Take a repository off Recent Repositories; with `to`, it moved there (Locate…).
#[tauri::command]
pub(crate) fn forget_repo(app: AppHandle, path: String, to: Option<String>) -> CommandResult<()> {
    update_recent(&app, |list| match to {
        Some(to) => relocate(list, &path, &to),
        None => list.retain(|r| r.path != path),
    })
}

/// Empty Recent Repositories but for the repositories in `keep` (the one open now).
#[tauri::command]
pub(crate) fn clear_recent(app: AppHandle, keep: Vec<String>) -> CommandResult<()> {
    update_recent(&app, |list| list.retain(|r| keep.contains(&r.path)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clone_matches_only_live_exact_fetch_urls_and_deduplicates_paths() {
        let dir = folder("clone-matches");
        let first = dir.join("first");
        let second = dir.join("second");
        let push_only = dir.join("push-only");
        let url = "https://example.test/owner/repo.git";
        for (path, fetch) in [
            (&first, url),
            (&second, url),
            (&push_only, "git@example.test:owner/repo.git"),
        ] {
            let git = |args: &[&str]| {
                assert!(
                    std::process::Command::new("git")
                        .current_dir(path)
                        .args(args)
                        .output()
                        .unwrap()
                        .status
                        .success()
                );
            };
            std::fs::create_dir(path).unwrap();
            git(&["init"]);
            git(&["config", "remote.origin.url", fetch]);
            git(&["config", "remote.origin.pushurl", url]);
        }
        std::fs::create_dir(first.join("nested")).unwrap();
        let cancel = AtomicBool::new(false);
        let rows = clone_matches(
            vec![
                (first.clone(), true),
                (dir.join("missing"), false),
                (first.join("."), false),
                (first.join("nested"), false),
                (push_only, false),
                (second.clone(), false),
            ],
            url,
            &cancel,
        );
        assert_eq!(
            rows.iter()
                .map(|row| (row.name.as_str(), row.already_open))
                .collect::<Vec<_>>(),
            [("first", true), ("second", false)]
        );
        assert_eq!(Path::new(&rows[0].path), first);
        assert_eq!(
            revalidate_match(Path::new(&rows[0].path), url, [first.clone()]),
            Some(rows[0].path.clone())
        );
        assert_eq!(revalidate_match(&first.join("nested"), url, [first.clone()]), None);
        assert_eq!(revalidate_match(&second, url, [first.clone()]), None);
        #[cfg(windows)]
        {
            let legacy = first.canonicalize().unwrap();
            let legacy_path = legacy.to_str().unwrap();
            if let Some(ordinary) = legacy_path.strip_prefix(r"\\?\").filter(|p| Path::new(p).is_absolute())
                && ordinary.len() < 240
            {
                let rows = clone_matches(vec![(legacy.clone(), true)], url, &cancel);
                assert_eq!(rows[0].path, ordinary);
                // Open Existing sends the displayed path. The known path may still use an 8.3 name.
                let selected = Path::new(&rows[0].path);
                assert_eq!(
                    revalidate_match(selected, url, [first.clone()]).as_deref(),
                    Some(ordinary)
                );
                let alternate = first.join("nested").join("..");
                assert_eq!(revalidate_match(selected, url, [alternate]).as_deref(), Some(ordinary));
                assert_eq!(revalidate_match(selected, url, [second.clone()]), None);
                assert_eq!(
                    revalidate_match(selected, "https://other.test/repo.git", [first.clone()]),
                    None
                );
                assert_eq!(
                    revalidate_match(Path::new(legacy_path), url, [first.clone()]).as_deref(),
                    Some(ordinary)
                );
            }
        }
        #[cfg(unix)]
        {
            let alias = dir.join("alias");
            std::os::unix::fs::symlink(&first, &alias).unwrap();
            let rows = clone_matches(vec![(alias.clone(), true), (first.clone(), false)], url, &cancel);
            assert_eq!(rows.len(), 1);
            assert_eq!(Path::new(&rows[0].path), alias);
            assert_eq!(rows[0].name, "alias");
            assert_eq!(
                revalidate_match(Path::new(&rows[0].path), url, [alias, first.clone()]),
                Some(rows[0].path.clone())
            );
        }
        assert!(
            clone_matches(
                vec![(second.clone(), false)],
                "https://other.test/owner/repo.git",
                &cancel
            )
            .is_empty()
        );
        std::fs::remove_dir_all(&second).unwrap();
        assert_eq!(revalidate_match(&second, url, [second.clone()]), None);
        cancel.store(true, Ordering::Relaxed);
        assert!(clone_matches(vec![(first, true)], url, &cancel).is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn clone_match_excludes_credentials_and_keeps_git_ssh_user() {
        assert!(discoverable_url("git@example.test:owner/repo.git"));
        assert!(discoverable_url("ssh://git@example.test/owner/repo.git"));
        assert!(!discoverable_url("https://user:token@example.test/owner/repo.git"));
        assert!(!discoverable_url("https://user@example.test/owner/repo.git"));
        assert!(!discoverable_url("https://example.test/owner/repo.git?token=hidden"));
        assert!(!discoverable_url("https://example.test/owner/repo.git#hidden"));
    }

    #[test]
    fn cancellation_received_before_clone_matching_starts_is_consumed_once() {
        let mut cancels = VecDeque::new();
        remember_clone_match_cancel(&mut cancels, "window-1:clone-match:first".into());
        assert!(!take_clone_match_cancel(&mut cancels, "window-2:clone-match:first"));
        assert!(take_clone_match_cancel(&mut cancels, "window-1:clone-match:first"));
        assert!(!take_clone_match_cancel(&mut cancels, "window-1:clone-match:first"));
    }

    #[test]
    fn cancelled_clone_search_ids_evict_only_the_oldest_over_the_limit() {
        let mut cancels = VecDeque::new();
        for id in 0..=128 {
            remember_clone_match_cancel(&mut cancels, format!("main:clone-match:{id}"));
        }
        assert_eq!(cancels.len(), 128);
        assert!(!take_clone_match_cancel(&mut cancels, "main:clone-match:0"));
        assert!(take_clone_match_cancel(&mut cancels, "main:clone-match:1"));
        assert!(take_clone_match_cancel(&mut cancels, "main:clone-match:128"));
    }

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("oxbow-recent-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_relocated_recent_path_requires_a_successful_open() {
        let dir = folder("relocate");
        let file = dir.join("recent-repositories.json");
        update(&file, None, |list| remember(list, "/original")).unwrap();
        assert!(opened_path(&read(&file, None).unwrap(), "/original"));
        update(&file, None, |list| relocate(list, "/original", "/moved")).unwrap();
        let moved = read(&file, None).unwrap();
        assert_eq!(moved[0].path, "/moved");
        assert!(!opened_path(&moved, "/moved"));
        update(&file, None, |list| remember(list, "/moved")).unwrap();
        assert!(opened_path(&read(&file, None).unwrap(), "/moved"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn only_an_absent_list_falls_back_to_the_legacy_repository() {
        let dir = folder("legacy");
        let file = dir.join("recent-repositories.json");
        let legacy = dir.join("last-repository");
        std::fs::write(&legacy, " /legacy/repo\n").unwrap();
        assert_eq!(read(&file, Some(&legacy)).unwrap()[0].path, "/legacy/repo");
        update(&file, Some(&legacy), |list| remember(list, "/new/repo")).unwrap();
        let list = read(&file, Some(&legacy)).unwrap();
        assert_eq!(
            list.iter().map(|r| r.path.as_str()).collect::<Vec<_>>(),
            ["/new/repo", "/legacy/repo"]
        );
        update(&file, Some(&legacy), Vec::clear).unwrap();
        assert!(read(&file, Some(&legacy)).unwrap().is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn broken_and_unreadable_lists_are_never_replaced_by_an_update() {
        let dir = folder("broken");
        let file = dir.join("recent-repositories.json");
        let legacy = dir.join("last-repository");
        std::fs::write(&legacy, "/legacy/repo").unwrap();
        for broken in ["", "[", "{}", "[{\"path\":\"/repo\"}]"] {
            std::fs::write(&file, broken).unwrap();
            assert!(read(&file, Some(&legacy)).is_err());
            assert!(update(&file, Some(&legacy), |_| panic!("changed an unreadable list")).is_err());
            assert_eq!(std::fs::read_to_string(&file).unwrap(), broken);
        }
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(&file).unwrap();
        assert!(read(&file, Some(&legacy)).is_err());
        assert!(update(&file, Some(&legacy), |_| panic!("changed an unreadable list")).is_err());
        assert!(file.is_dir());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn simultaneous_updates_keep_every_entry_and_readers_only_see_complete_lists() {
        let dir = folder("concurrent");
        let file = dir.join("recent-repositories.json");
        let barrier = std::sync::Barrier::new(16);
        let done = std::sync::atomic::AtomicBool::new(false);
        std::thread::scope(|scope| {
            let reader = scope.spawn(|| {
                while !done.load(std::sync::atomic::Ordering::Relaxed) {
                    read(&file, None).unwrap();
                    std::thread::yield_now();
                }
            });
            let writers: Vec<_> = (0..16)
                .map(|i| {
                    let (file, barrier) = (&file, &barrier);
                    scope.spawn(move || {
                        barrier.wait();
                        update(file, None, |list| remember(list, &format!("/repo-{i}"))).unwrap();
                    })
                })
                .collect();
            for writer in writers {
                writer.join().unwrap();
            }
            done.store(true, std::sync::atomic::Ordering::Relaxed);
            reader.join().unwrap();
        });
        let list = read(&file, None).unwrap();
        assert_eq!(list.len(), 16);
        for i in 0..16 {
            assert!(list.iter().any(|entry| entry.path == format!("/repo-{i}")));
        }
        assert!(!dir.join("recent-repositories.json.new").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_writes_preserve_the_list_and_successful_updates_keep_the_limit_and_order() {
        let dir = folder("write");
        let file = dir.join("recent-repositories.json");
        update(&file, None, |list| {
            for i in 0..50 {
                remember(list, &format!("/repo-{i}"));
            }
            remember(list, "/repo-20");
        })
        .unwrap();
        let list = read(&file, None).unwrap();
        assert_eq!(list.len(), RECENT_LIMIT);
        assert_eq!(list[0].path, "/repo-20");
        assert_eq!(list[1].path, "/repo-49");
        assert_eq!(list.iter().filter(|r| r.path == "/repo-20").count(), 1);
        let original = std::fs::read(&file).unwrap();
        let next = dir.join("recent-repositories.json.new");
        std::fs::create_dir(&next).unwrap();
        assert!(update(&file, None, Vec::clear).is_err());
        assert_eq!(std::fs::read(&file).unwrap(), original);
        std::fs::remove_dir(&next).unwrap();
        update(&file, None, Vec::clear).unwrap();
        assert!(read(&file, None).unwrap().is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
