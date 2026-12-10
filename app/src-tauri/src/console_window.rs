//! The Console window: every process Oxbow ran, with its output, per repository. The log itself
//! is kept by [`oxbow_core::console`]; this opens the window and answers what it asks.

use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use oxbow_core::console::{self, Entry, EntryReference};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

use crate::CommandResult;
use crate::session::Session;

/// A repository whose log the Console can show.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleRepo {
    name: String,
    /// Its working tree; none for what ran outside any repository.
    path: Option<String>,
    /// Its log file: the same for all worktrees of one repository.
    log: String,
    /// Entries in its log, the done ones: what Clear History takes away.
    count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleRepos {
    /// The repository of the window used last: This Repository.
    current: Option<String>,
    repos: Vec<ConsoleRepo>,
}

#[derive(Default)]
pub(crate) struct ConsoleRequests {
    origins: Mutex<VecDeque<(String, String)>>,
    pending: Mutex<Option<RevealRequest>>,
}

const KEPT_ORIGINS: usize = 128;

struct RevealRequest {
    target: EntryReference,
    origin: String,
}

impl ConsoleRequests {
    pub(crate) fn remember(&self, target: &EntryReference, worktree: &Path) {
        let mut origins = self.origins.lock().expect("Console origins lock");
        origins.retain(|(log, _)| log != &target.log);
        if origins.len() == KEPT_ORIGINS {
            origins.pop_front();
        }
        origins.push_back((target.log.clone(), worktree.display().to_string()));
    }

    fn queue(&self, target: Option<EntryReference>) -> CommandResult<()> {
        let request = target
            .map(|target| {
                let origins = self.origins.lock().expect("Console origins lock");
                let origin = origins
                    .iter()
                    .find(|(log, _)| log == &target.log)
                    .map(|(_, path)| path.clone());
                origin
                    .map(|origin| RevealRequest { target, origin })
                    .ok_or_else(|| "The Console log is no longer available.".to_owned())
            })
            .transpose()?;
        *self.pending.lock().expect("Console request lock") = request;
        Ok(())
    }

    pub(crate) fn clear_pending(&self) {
        *self.pending.lock().expect("Console request lock") = None;
    }

    fn take(&self, label: &str) -> CommandResult<Option<RevealRequest>> {
        if label != "console" {
            return Err("This request belongs to the Console window.".into());
        }
        Ok(self.pending.lock().expect("Console request lock").take())
    }
}

#[derive(Serialize)]
pub(crate) struct ConsoleReveal {
    target: EntryReference,
    source: ConsoleRepo,
}

/// A new or changed entry, for the Console window to follow.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Followed<'a> {
    repo: Option<String>,
    /// The log it goes to, as [`ConsoleRepo::log`].
    log: Option<String>,
    entry: &'a Entry,
}

/// Send each entry the log takes to the Console window while it is open.
pub fn follow(app: &AppHandle) {
    if let Ok(dir) = app.path().app_config_dir() {
        console::set_outside_dir(dir);
    }
    let handle = app.clone();
    console::set_listener(move |repo, log, entry| {
        if handle.get_webview_window("console").is_some() {
            let _ = handle.emit_to(
                "console",
                "console-entry",
                Followed {
                    repo: repo.map(|p| p.display().to_string()),
                    log: log.map(console::log_key),
                    entry,
                },
            );
        }
    });
}

fn log_name(path: Option<&str>) -> String {
    path.map_or_else(
        || "Outside Repositories".into(),
        |path| {
            Path::new(path)
                .file_name()
                .map_or_else(|| path.into(), |name| name.to_string_lossy().into_owned())
        },
    )
}

/// Open the Console window, or bring it to the front. Async, because making a window in a
/// synchronous command deadlocks on Windows.
#[tauri::command]
pub async fn open_console(
    app: AppHandle,
    requests: State<'_, ConsoleRequests>,
    target: Option<EntryReference>,
) -> CommandResult<()> {
    requests.queue(target.clone())?;
    let result = show_console(&app).await;
    if let Some(target) = target {
        if result.is_ok() {
            // A new window takes the same pending request after subscribing, once it is ready.
            let _ = app.emit_to("console", "console-reveal", ());
        } else {
            let mut pending = requests.pending.lock().expect("Console request lock");
            if pending.as_ref().is_some_and(|request| request.target == target) {
                *pending = None;
            }
        }
    }
    result
}

async fn show_console(app: &AppHandle) -> CommandResult<()> {
    #[cfg(not(target_os = "macos"))]
    let theme = if app.get_webview_window("console").is_none() {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || crate::preferences::new_window_appearance(&app))
            .await
            .map_err(|err| err.to_string())?
    } else {
        None
    };
    if let Some(window) = app.get_webview_window("console") {
        let _ = window.unminimize();
        return window.set_focus().map_err(|err| err.to_string());
    }
    let builder = WebviewWindowBuilder::new(app, "console", WebviewUrl::App("index.html#console".into()))
        .title("Console")
        .inner_size(1000.0, 760.0)
        .min_inner_size(640.0, 400.0);
    #[cfg(not(target_os = "macos"))]
    let builder = builder.theme(theme);
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(22.0, 30.0));
    builder.build().map(|_| ()).map_err(|err| err.to_string())
}

/// A pending reveal is consumed only by the Console after its event listener is installed.
#[tauri::command]
pub(crate) async fn console_take_reveal(
    app: AppHandle,
    requests: State<'_, ConsoleRequests>,
    window: tauri::WebviewWindow,
) -> CommandResult<Option<ConsoleReveal>> {
    let Some(request) = requests.take(window.label())? else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || {
        Some(reveal_source(request, || {
            let session = app.state::<Session>();
            let mut paths: Vec<_> = session
                .repositories
                .lock()
                .expect("session lock")
                .open_paths()
                .map(|path| path.display().to_string())
                .collect();
            paths.extend(crate::recent::read_recent(&app).into_iter().map(|repo| repo.path));
            paths
        }))
    })
    .await
    .map_err(|err| err.to_string())
}

fn reveal_source(
    RevealRequest { target, origin }: RevealRequest,
    other_paths: impl FnOnce() -> Vec<String>,
) -> ConsoleReveal {
    let matches = |file: &PathBuf| console::log_key(file) == target.log;
    let matching = |path: &str| console::log_file(Path::new(path)).filter(matches);
    let (path, file) = if let Some(file) = console::outside_file().filter(matches) {
        (None, Some(file))
    } else if let Some(file) = matching(&origin) {
        (Some(origin), Some(file))
    } else {
        // A removed worktree can still have another worktree pointing to the same log.
        other_paths()
            .into_iter()
            .find_map(|path| matching(&path).map(|file| (Some(path), Some(file))))
            .unwrap_or((Some(origin), None))
    };
    let source = ConsoleRepo {
        name: log_name(path.as_deref()),
        path,
        log: target.log.clone(),
        count: file.as_deref().map_or(0, console::entry_count),
    };
    ConsoleReveal { target, source }
}

/// The repositories with a log: the open ones and Recent Repositories, and what ran outside any.
#[tauri::command]
pub async fn console_repos(app: AppHandle, session: State<'_, Session>) -> CommandResult<ConsoleRepos> {
    let focused = session.focused.lock().expect("session lock").clone();
    let (current, open) = {
        let repositories = session.repositories.lock().expect("session lock");
        let current = repositories
            .active(focused.as_deref().unwrap_or("main"))
            .or_else(|| repositories.active("main"))
            .and_then(|address| repositories.repo(&address))
            .map(|repo| repo.workdir().display().to_string());
        let open: Vec<String> = repositories
            .open_paths()
            .map(|path| path.display().to_string())
            .collect();
        (current, open)
    };
    tauri::async_runtime::spawn_blocking(move || {
        let recent = crate::recent::read_recent(&app);
        let mut seen = HashSet::new();
        let mut repos = Vec::new();
        for path in current.iter().chain(&open).chain(recent.iter().map(|r| &r.path)) {
            // Worktrees of one repository share its log.
            let Some(file) = console::log_file(Path::new(path)) else {
                continue;
            };
            if !seen.insert(file.clone()) {
                continue;
            }
            let count = console::entry_count(&file);
            // A log whose first entry still runs is listed too, so All Repositories shows it.
            if count == 0 && Some(path) != current.as_ref() && !console::has_running(&file) {
                continue;
            }
            repos.push(ConsoleRepo {
                name: log_name(Some(path)),
                path: Some(path.clone()),
                log: console::log_key(&file),
                count,
            });
        }
        if let Some(file) = console::outside_file() {
            let count = console::entry_count(&file);
            if count > 0 || console::has_running(&file) {
                repos.push(ConsoleRepo {
                    name: log_name(None),
                    path: None,
                    log: console::log_key(&file),
                    count,
                });
            }
        }
        ConsoleRepos { current, repos }
    })
    .await
    .map_err(|err| err.to_string())
}

/// The log of the repository at `path` (none: what ran outside any), oldest first, with what
/// runs in it now.
#[tauri::command]
pub async fn console_entries(path: Option<String>, log: Option<String>) -> CommandResult<Vec<Entry>> {
    tauri::async_runtime::spawn_blocking(move || load_entries(path.as_deref().map(Path::new), log.as_deref()))
        .await
        .map_err(|err| err.to_string())
}

fn load_entries(dir: Option<&Path>, log: Option<&str>) -> Vec<Entry> {
    let Some(file) = checked_log(dir, log) else {
        return Vec::new();
    };
    let mut list = console::entries_in(&file);
    list.extend(console::running(&file));
    list
}

fn checked_log(dir: Option<&Path>, log: Option<&str>) -> Option<PathBuf> {
    let file = match dir {
        Some(dir) => console::log_file(dir),
        None => console::outside_file(),
    };
    file.filter(|path| log.is_none_or(|key| console::log_key(path) == key))
}

#[derive(Deserialize)]
pub(crate) struct ConsoleClearTarget {
    path: Option<String>,
    log: String,
}

/// Clear the exact lists of entries shown in the confirmation.
#[tauri::command]
pub(crate) async fn console_clear(targets: Vec<ConsoleClearTarget>) -> CommandResult<()> {
    tauri::async_runtime::spawn_blocking(move || clear_entries(&targets))
        .await
        .map_err(|err| err.to_string())?
}

fn clear_entries(targets: &[ConsoleClearTarget]) -> CommandResult<()> {
    let files = targets
        .iter()
        .map(|target| {
            checked_log(target.path.as_deref().map(Path::new), Some(&target.log))
                .ok_or_else(|| "A Console log is no longer available.".to_owned())
        })
        .collect::<CommandResult<Vec<_>>>()?;
    for file in files {
        console::clear_in(&file).map_err(|err| err.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(log: String) -> EntryReference {
        EntryReference { log, id: 1, time: 2 }
    }

    #[test]
    fn pending_reveal_belongs_to_console_and_clears_on_plain_open_or_close() {
        let requests = ConsoleRequests::default();
        let target = target("a".into());
        assert!(requests.queue(Some(target.clone())).is_err());
        requests.remember(&target, Path::new("first"));
        requests.queue(Some(target.clone())).unwrap();
        assert!(requests.take("main").is_err());
        assert_eq!(requests.take("console").unwrap().unwrap().target, target);
        assert!(requests.take("console").unwrap().is_none());

        requests.queue(Some(target.clone())).unwrap();
        requests.queue(None).unwrap();
        assert!(requests.take("console").unwrap().is_none());
        requests.queue(Some(target)).unwrap();
        requests.clear_pending();
        assert!(requests.take("console").unwrap().is_none());
    }

    #[test]
    fn remembering_recent_origins_keeps_the_pending_reveal_after_eviction() {
        let requests = ConsoleRequests::default();
        let first = target("first".into());
        requests.remember(&first, Path::new("old-worktree"));
        requests.remember(&first, Path::new("active-worktree"));
        requests.queue(Some(first.clone())).unwrap();
        for i in 0..KEPT_ORIGINS {
            requests.remember(&target(i.to_string()), Path::new("other"));
        }
        assert!(requests.queue(Some(first)).is_err());
        assert_eq!(requests.take("console").unwrap().unwrap().origin, "active-worktree");
    }

    #[test]
    fn reveal_reads_only_the_target_log_and_keeps_its_source_after_clear() {
        let fixture = oxbow_core::cli::private_temp_folder("oxbow-console-reveal-").unwrap();
        let dir = fixture.path();
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        let (_, target) =
            console::scope_with_reference::<(), _>(Some(dir), console::EntryKind::Action, "Fetch", || {
                console::read_note("Failed");
                Err(())
            });
        let target = target.unwrap();
        let origin = dir.display().to_string();
        let reveal = || {
            reveal_source(
                RevealRequest {
                    target: target.clone(),
                    origin: origin.clone(),
                },
                || panic!("the origin matches"),
            )
        };
        assert_eq!(reveal().source.count, 1);
        assert_eq!(load_entries(Some(dir), Some(&target.log)).len(), 1);
        assert!(load_entries(Some(dir), Some("another-key")).is_empty());
        let alternate = reveal_source(
            RevealRequest {
                target: target.clone(),
                origin: "removed".into(),
            },
            || vec![origin.clone()],
        );
        assert_eq!(alternate.source.path.as_deref(), Some(origin.as_str()));
        console::clear(Some(dir)).unwrap();
        let cleared = reveal();
        assert_eq!(cleared.target, target);
        assert_eq!(cleared.source.path.as_deref(), Some(origin.as_str()));
        assert_eq!(cleared.source.count, 0);
    }

    #[test]
    fn clearing_a_linked_worktree_clears_only_its_shared_log() {
        let root = oxbow_core::cli::private_temp_folder("oxbow-console-clear-").unwrap();
        let main = root.path().join("main");
        let linked = root.path().join("linked");
        let other = root.path().join("other");
        let linked_git = main.join(".git/worktrees/linked");
        std::fs::create_dir_all(&linked_git).unwrap();
        std::fs::create_dir_all(other.join(".git")).unwrap();
        std::fs::create_dir(&linked).unwrap();
        std::fs::write(linked.join(".git"), "gitdir: ../main/.git/worktrees/linked\n").unwrap();
        std::fs::write(linked_git.join("commondir"), "../..\n").unwrap();
        let save_failure = |repo: &Path| {
            console::scope_with_reference::<(), _>(Some(repo), console::EntryKind::Action, "Fetch", || {
                console::read_note("Failed");
                Err(())
            })
            .1
            .unwrap()
        };
        let target = save_failure(&linked);
        let unrelated = save_failure(&other);
        let reveal = reveal_source(
            RevealRequest {
                target: target.clone(),
                origin: linked.display().to_string(),
            },
            || panic!("the origin matches"),
        );
        assert_eq!(reveal.source.count, 1);
        assert_eq!(load_entries(Some(&main), Some(&target.log)).len(), 1);
        let matching = || ConsoleClearTarget {
            path: reveal.source.path.clone(),
            log: target.log.clone(),
        };
        let stale = ConsoleClearTarget {
            path: Some(other.display().to_string()),
            log: target.log.clone(),
        };
        assert!(clear_entries(&[matching(), stale]).is_err());
        assert_eq!(load_entries(Some(&main), Some(&target.log)).len(), 1);

        clear_entries(&[matching()]).unwrap();
        assert!(load_entries(Some(&main), Some(&target.log)).is_empty());
        assert!(load_entries(Some(&linked), Some(&target.log)).is_empty());
        assert_eq!(load_entries(Some(&other), Some(&unrelated.log)).len(), 1);
    }
}
