//! The Console window: every process Oxbow ran, with its output, per repository. The log itself
//! is kept by [`oxbow_core::console`]; this opens the window and answers what it asks.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use oxbow_core::console::{self, Entry, EntryReference};
use serde::Serialize;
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
    log: Option<String>,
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
    origins: Mutex<HashMap<String, Option<String>>>,
    pending: Mutex<Option<EntryReference>>,
}

impl ConsoleRequests {
    pub(crate) fn remember(&self, target: &EntryReference, worktree: &Path) {
        let path = console::log_file(worktree)
            .filter(|file| console::log_key(file) == target.log)
            .map(|_| worktree.display().to_string());
        self.origins
            .lock()
            .expect("Console origins lock")
            .insert(target.log.clone(), path);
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
    console::set_listener(move |repo, entry| {
        if handle.get_webview_window("console").is_some() {
            let _ = handle.emit_to(
                "console",
                "console-entry",
                Followed {
                    repo: repo.map(|p| p.display().to_string()),
                    log: console::log_of(repo).as_deref().map(console::log_key),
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
    if let Some(target) = &target {
        let known = requests
            .origins
            .lock()
            .expect("Console origins lock")
            .contains_key(&target.log);
        if !known {
            return Err("The Console log is no longer available.".into());
        }
        *requests.pending.lock().expect("Console request lock") = Some(target.clone());
    }
    let result = show_console(&app);
    if let Some(target) = target {
        if result.is_ok() {
            // A new window takes the same pending request after subscribing, once it is ready.
            let _ = app.emit_to("console", "console-reveal", ());
        } else {
            let mut pending = requests.pending.lock().expect("Console request lock");
            if pending.as_ref() == Some(&target) {
                *pending = None;
            }
        }
    }
    result
}

pub fn show_console(app: &AppHandle) -> CommandResult<()> {
    if let Some(window) = app.get_webview_window("console") {
        let _ = window.unminimize();
        return window.set_focus().map_err(|err| err.to_string());
    }
    let builder = WebviewWindowBuilder::new(app, "console", WebviewUrl::App("index.html#console".into()))
        .title("Console")
        .inner_size(1000.0, 760.0)
        .min_inner_size(640.0, 400.0)
        .theme(crate::preferences::appearance(&crate::preferences::read_settings(app)));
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
    session: State<'_, Session>,
    requests: State<'_, ConsoleRequests>,
    window: tauri::WebviewWindow,
) -> CommandResult<Option<ConsoleReveal>> {
    if window.label() != "console" {
        return Err("This request belongs to the Console window.".into());
    }
    let Some(target) = requests.pending.lock().expect("Console request lock").take() else {
        return Ok(None);
    };
    let origin = requests
        .origins
        .lock()
        .expect("Console origins lock")
        .get(&target.log)
        .cloned()
        .flatten();
    // Worktrees of a repository share the same journal. Use the existing source metadata
    // where it is still known, and keep the original source available after Clear History.
    let source = console_repos(app, session)
        .await?
        .repos
        .into_iter()
        .find(|repo| repo.log.as_ref() == Some(&target.log))
        .unwrap_or_else(|| ConsoleRepo {
            name: log_name(origin.as_deref()),
            path: origin,
            log: Some(target.log.clone()),
            count: 0,
        });
    Ok(Some(ConsoleReveal { target, source }))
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
    let recent: Vec<String> = crate::recent::read_recent(&app).into_iter().map(|r| r.path).collect();
    tauri::async_runtime::spawn_blocking(move || {
        let mut seen = HashSet::new();
        let mut repos = Vec::new();
        for path in current.iter().chain(&open).chain(&recent) {
            // Worktrees of one repository share its log.
            let Some(file) = console::log_file(Path::new(path)) else {
                continue;
            };
            if !seen.insert(file.clone()) {
                continue;
            }
            let count = console::entries(Some(Path::new(path))).len();
            // A log whose first entry still runs is listed too, so All Repositories shows it.
            let running = !console::running(Some(Path::new(path))).is_empty();
            if count == 0 && !running && Some(path) != current.as_ref() {
                continue;
            }
            repos.push(ConsoleRepo {
                name: log_name(Some(path)),
                path: Some(path.clone()),
                log: Some(console::log_key(&file)),
                count,
            });
        }
        let outside = console::entries(None).len();
        if outside > 0 || !console::running(None).is_empty() {
            repos.push(ConsoleRepo {
                name: "Outside Repositories".into(),
                path: None,
                log: console::log_of(None).as_deref().map(console::log_key),
                count: outside,
            });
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
    tauri::async_runtime::spawn_blocking(move || {
        let dir = path.as_deref().map(Path::new);
        if let Some(log) = log
            && !console::log_of(dir).is_some_and(|file| console::log_key(&file) == log)
        {
            return Vec::new();
        }
        let mut list = console::entries(dir);
        list.extend(console::running(dir));
        list
    })
    .await
    .map_err(|err| err.to_string())
}

/// Clear the logs of these repositories (none: of what ran outside any).
#[tauri::command]
pub async fn console_clear(paths: Vec<Option<String>>) -> CommandResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        for path in paths {
            console::clear(path.as_deref().map(PathBuf::from).as_deref()).map_err(|err| err.to_string())?;
        }
        Ok(())
    })
    .await
    .map_err(|err| err.to_string())?
}
