mod archive;
pub(crate) mod discovery;
pub(crate) mod install;
pub(crate) mod openvsx;
mod parse;
pub(crate) mod source;
mod store;

use std::path::PathBuf;

use tauri::{AppHandle, Emitter, Manager, State};

use crate::{CommandResult, session::Session};
pub(crate) use store::ThemeCatalog;
use store::ThemePayload;

fn root(app: &AppHandle) -> CommandResult<PathBuf> {
    app.path().app_config_dir().map_err(|err| err.to_string())
}

pub(crate) fn generation(session: &Session) -> u64 {
    session.themes.lock().expect("session lock").generation
}

#[tauri::command]
pub(crate) async fn theme_catalog(app: AppHandle, session: State<'_, Session>) -> CommandResult<ThemeCatalog> {
    let dir = root(&app)?;
    let _writes = session.settings_writes.lock().await;
    let next = tokio::task::spawn_blocking(move || {
        let _guard = install::read_guard(&dir)?;
        ThemeCatalog::read(&dir)
    })
    .await
    .map_err(|err| err.to_string())??;
    sync_catalog(&app, &session, next)
}

pub(crate) fn sync_catalog(app: &AppHandle, session: &Session, next: ThemeCatalog) -> CommandResult<ThemeCatalog> {
    let mut live = session.themes.lock().expect("session lock");
    let changed = live.update(next)?;
    let snapshot = live.clone();
    drop(live);
    if changed {
        let _ = app.emit("themes-changed", snapshot.generation);
    }
    Ok(snapshot)
}

#[tauri::command]
pub(crate) async fn theme_payload(
    app: AppHandle,
    session: State<'_, Session>,
    id: String,
    revision: String,
) -> CommandResult<Option<ThemePayload>> {
    let dir = root(&app)?;
    let lookup = || {
        session
            .themes
            .lock()
            .expect("session lock")
            .entry(&id)
            .filter(|entry| entry.revision() == revision)
            .cloned()
            .ok_or("Theme revision unavailable.")
    };
    let entry = lookup()?;
    let payload = tokio::task::spawn_blocking(move || {
        let _guard = install::read_guard(&dir)?;
        entry.payload(&dir)
    })
    .await
    .map_err(|err| err.to_string())??;
    lookup()?;
    Ok(payload)
}
