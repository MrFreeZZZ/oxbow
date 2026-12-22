//! One transient selection for the entire app. Mutations share settings_writes with
//! the normal preferences commands. Never hold the synchronous lock across AppKit calls.
use super::*;
use tauri::WebviewWindow;

const EXPIRED: &str = "The theme selection has changed.";

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub(crate) struct Choice {
    id: String,
    revision: String,
}

impl Choice {
    fn validate(&self, catalog: &themes::ThemeCatalog) -> CommandResult<()> {
        let valid = match catalog.entry(&self.id) {
            Some(entry) => entry.revision() == self.revision,
            None => self.revision == "builtin" && known_theme(catalog, &self.id),
        };
        valid.then_some(()).ok_or_else(|| "Theme revision unavailable.".into())
    }

    fn appearance(&self) -> Theme {
        if self.id.ends_with("/light") {
            Theme::Light
        } else {
            Theme::Dark
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Selection {
    session_id: u64,
    owner: String,
    slot: String,
    base_revision: u64,
    sequence: u64,
    pending: bool,
    prepared: Option<Choice>,
    #[serde(skip)]
    original: Option<Value>,
}

fn current_slot(values: &settings::Settings, dark: bool) -> &'static str {
    if values.get(DETECT_SYSTEM).and_then(Value::as_bool) == Some(false) {
        MANUAL_THEME
    } else if dark {
        DARK_THEME
    } else {
        LIGHT_THEME
    }
}

impl Selection {
    fn matches(&self, values: &settings::Settings, dark: bool) -> bool {
        current_slot(values, dark) == self.slot && values.get(&self.slot) == self.original.as_ref()
    }

    fn matches_mode(&self, dark: impl FnOnce() -> CommandResult<bool>) -> bool {
        self.slot == MANUAL_THEME || dark() == Ok(self.slot == DARK_THEME)
    }

    fn frame(&self) -> Option<Theme> {
        if !cfg!(target_os = "macos") && self.slot != MANUAL_THEME {
            // Keep the native system theme as the mode source on Windows and Linux.
            return None;
        }
        self.prepared.as_ref().map(Choice::appearance)
    }
}

#[derive(Clone, Default, Serialize)]
pub(crate) struct Preview {
    version: u64,
    session: Option<Selection>,
}

impl Preview {
    fn begin(&mut self, owner: &str, slot: &str, base_revision: u64, original: Option<Value>) -> Selection {
        self.version += 1;
        let selection = Selection {
            session_id: self.version,
            owner: owner.into(),
            slot: slot.into(),
            base_revision,
            sequence: 0,
            prepared: None,
            pending: false,
            original,
        };
        self.session = Some(selection.clone());
        selection
    }

    fn owned(&self, owner: &str, id: u64) -> CommandResult<&Selection> {
        self.session
            .as_ref()
            .filter(|s| s.owner == owner && s.session_id == id)
            .ok_or_else(|| EXPIRED.into())
    }

    fn select(
        &mut self,
        owner: &str,
        id: u64,
        sequence: u64,
        choice: Option<Choice>,
        pending: bool,
    ) -> CommandResult<()> {
        let selection = self.owned(owner, id)?;
        // A reservation supersedes slow work immediately. Only one result can fill it.
        if sequence < selection.sequence
            || (pending && choice.is_some())
            || (sequence == selection.sequence && (pending || !selection.pending))
        {
            return Err(EXPIRED.into());
        }
        let selection = self.session.as_mut().expect("checked above");
        selection.sequence = sequence;
        selection.pending = pending;
        // Leave the last painted theme in place during debounce, but never accept it.
        if !pending {
            selection.prepared = choice;
        }
        self.version += 1;
        Ok(())
    }

    fn accept(&self, owner: &str, id: u64, sequence: u64) -> CommandResult<&Selection> {
        let selection = self.owned(owner, id)?;
        if selection.sequence != sequence || selection.pending || selection.prepared.is_none() {
            return Err(EXPIRED.into());
        }
        Ok(selection)
    }

    fn reject(&mut self) {
        if let Some(selection) = &mut self.session {
            selection.prepared = None;
            self.version += 1;
        }
    }

    fn end(&mut self) {
        self.version += 1;
        self.session = None;
    }
}

fn snapshot(session: &Session) -> Preview {
    session.settings.lock().expect("session lock").preview.clone()
}

#[tauri::command]
pub(crate) fn theme_preview_state(session: State<'_, Session>) -> Preview {
    snapshot(&session)
}

// On macOS app.set_theme changes both WebKit's media query and the window's
// reported theme. Read the OS preference independently while previewing.
#[cfg(target_os = "macos")]
fn system_dark(_: &WebviewWindow) -> CommandResult<bool> {
    use objc2_foundation::{NSString, NSUserDefaults};
    Ok(NSUserDefaults::standardUserDefaults()
        .stringForKey(&NSString::from_str("AppleInterfaceStyle"))
        .is_some_and(|style| style.to_string() == "Dark"))
}

#[cfg(not(target_os = "macos"))]
fn system_dark(window: &WebviewWindow) -> CommandResult<bool> {
    window
        .theme()
        .map(|theme| theme == Theme::Dark)
        .map_err(|e| e.to_string())
}

pub(super) fn frame(session: &Session) -> Option<Theme> {
    snapshot(session).session?.frame()
}

fn publish(app: &AppHandle, session: &Session) -> Preview {
    let next = snapshot(session);
    let _ = app.emit("theme-preview-changed", &next);
    next
}

pub(super) fn finish(app: &AppHandle, session: &Session) {
    app.state::<themes::openvsx::Registry>().end_session();
    *session.imports.lock().expect("session lock") = Default::default();
    restore(app, session, Preview::end);
}

fn restore(app: &AppHandle, session: &Session, reset: fn(&mut Preview)) {
    let mut live = session.settings.lock().expect("session lock");
    let Some(selection) = &live.preview.session else { return };
    let restore_frame = selection.frame().is_some();
    let appearance = live.appearance;
    reset(&mut live.preview);
    drop(live);
    if restore_frame {
        apply_appearance(app, appearance);
    }
    publish(app, session);
}

pub(super) fn invalidated(session: &Session, values: &settings::Settings) -> bool {
    snapshot(session)
        .session
        .is_some_and(|s| !s.matches(values, s.slot == DARK_THEME))
}

fn visible(window: &WebviewWindow) -> bool {
    window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(true)
}

fn active(window: &WebviewWindow, selection: &Selection) -> bool {
    // On Linux theme() reads the desktop portal synchronously on the GUI thread.
    // Follow ThemeChanged between the initial check and the final check on save.
    visible(window) && (cfg!(target_os = "linux") || selection.matches_mode(|| system_dark(window)))
}

// Hiding a window (including Hide Oxbow) need not destroy it or fire a DOM event.
// Stop checking as soon as this particular session ends.
fn watch_owner(app: AppHandle, id: u64) {
    tauri::async_runtime::spawn(async move {
        let session = app.state::<Session>();
        let mut modified = None;
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            let Some(selection) = snapshot(&session).session.filter(|s| s.session_id == id) else {
                break;
            };
            // Notice edits made outside Oxbow even when no settings command runs.
            let file = settings_file(&app);
            let stamp = tokio::task::spawn_blocking(move || file.ok()?.metadata().ok()?.modified().ok())
                .await
                .unwrap_or_default();
            if modified != Some(stamp) {
                modified = Some(stamp);
                let _writes = session.settings_writes.lock().await;
                if snapshot(&session).session.is_none_or(|s| s.session_id != id) {
                    break;
                }
                let _ = load_settings(&app, &session).await;
            }
            if !app
                .get_webview_window(&selection.owner)
                .is_some_and(|w| active(&w, &selection))
            {
                let _writes = session.settings_writes.lock().await;
                if snapshot(&session).session.is_some_and(|s| s.session_id == id) {
                    finish(&app, &session);
                }
                break;
            }
        }
    });
}

pub(crate) fn owner_event(app: &AppHandle, session: &Session, label: &str, event: &tauri::WindowEvent) {
    let selection = match event {
        tauri::WindowEvent::Destroyed => snapshot(session).session,
        tauri::WindowEvent::ThemeChanged(theme) if cfg!(target_os = "linux") => snapshot(session)
            .session
            .filter(|s| !s.matches_mode(|| Ok(*theme == Theme::Dark))),
        _ => return,
    };
    let Some(selection) = selection.filter(|s| s.owner == label) else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let session = app.state::<Session>();
        let _writes = session.settings_writes.lock().await;
        if snapshot(&session).owned(&selection.owner, selection.session_id).is_ok() {
            finish(&app, &session);
        }
    });
}

#[tauri::command]
pub(crate) async fn begin_theme_preview(
    app: AppHandle,
    window: WebviewWindow,
    session: State<'_, Session>,
    slot: String,
) -> CommandResult<Preview> {
    let _writes = session.settings_writes.lock().await;
    let latest = load_settings(&app, &session).await?;
    if let Some(problem) = latest.problem {
        return Err(problem);
    }
    if let Some(selection) = snapshot(&session).session {
        if let Some(owner) = app
            .get_webview_window(&selection.owner)
            .filter(|w| active(w, &selection))
        {
            owner.set_focus().map_err(|e| e.to_string())?;
            return Ok(snapshot(&session));
        }
        finish(&app, &session);
    }
    let dark = slot != MANUAL_THEME && system_dark(&window)?;
    if current_slot(&latest.values, dark) != slot || !window.is_visible().unwrap_or(false) {
        return Err(EXPIRED.into());
    }
    let selection = session.settings.lock().expect("session lock").preview.begin(
        window.label(),
        &slot,
        latest.revision,
        latest.values.get(&slot).cloned(),
    );
    watch_owner(app.clone(), selection.session_id);
    Ok(publish(&app, &session))
}

#[tauri::command]
pub(crate) async fn preview_theme(
    app: AppHandle,
    window: WebviewWindow,
    session: State<'_, Session>,
    session_id: u64,
    sequence: u64,
    choice: Option<Choice>,
    pending: Option<bool>,
) -> CommandResult<Preview> {
    let _writes = session.settings_writes.lock().await;
    let previous = snapshot(&session);
    let selection = previous.owned(window.label(), session_id)?;
    if !active(&window, selection) {
        finish(&app, &session);
        return Err(EXPIRED.into());
    }
    if let Some(choice) = &choice
        && !session
            .imports
            .lock()
            .expect("session lock")
            .matches(&choice.id, &choice.revision)
    {
        choice.validate(&session.themes.lock().expect("session lock"))?;
    }
    let before = frame(&session);
    session.settings.lock().expect("session lock").preview.select(
        window.label(),
        session_id,
        sequence,
        choice,
        pending.unwrap_or(false),
    )?;
    let after = frame(&session);
    if before != after {
        let saved = session.settings.lock().expect("session lock").appearance;
        apply_appearance(&app, after.or(saved));
    }
    Ok(publish(&app, &session))
}

#[tauri::command]
pub(crate) async fn cancel_theme_preview(
    app: AppHandle,
    window: WebviewWindow,
    session: State<'_, Session>,
    session_id: u64,
    sequence: u64,
) -> CommandResult<Preview> {
    let _writes = session.settings_writes.lock().await;
    if snapshot(&session).owned(window.label(), session_id)?.sequence > sequence {
        return Err(EXPIRED.into());
    }
    load_settings(&app, &session).await?;
    finish(&app, &session);
    Ok(snapshot(&session))
}

#[tauri::command]
pub(crate) async fn accept_theme(
    app: AppHandle,
    window: WebviewWindow,
    session: State<'_, Session>,
    session_id: u64,
    sequence: u64,
) -> CommandResult<()> {
    let _writes = session.settings_writes.lock().await;
    let selection = snapshot(&session).accept(window.label(), session_id, sequence)?.clone();
    let file = settings_file(&app)?;
    let catalog = session.themes.lock().expect("session lock").clone();
    let result = tokio::task::spawn_blocking(move || {
        let _guard = themes::install::lock(file.parent().expect("settings folder"))?;
        let edit = save_selection(&file, &catalog, &selection, || {
            visible(&window) && selection.matches_mode(|| system_dark(&window))
        })?;
        Ok((file, selection.slot, edit))
    })
    .await
    .map_err(|e| e.to_string())?;
    match result {
        Ok((file, key, edit)) => {
            publish_setting(&app, &session, file, key, edit).await?;
            finish(&app, &session);
            Ok(())
        }
        Err(error) => {
            load_settings(&app, &session).await?;
            if error == EXPIRED {
                finish(&app, &session);
            } else {
                // Keep the owner and sequence for retry, but withdraw the unsaved preview.
                restore(&app, &session, Preview::reject);
            }
            Err(error)
        }
    }
}

pub(crate) fn check_owner(session: &Session, owner: &str, id: u64, sequence: Option<u64>) -> CommandResult<()> {
    let state = snapshot(session);
    let selection = state.owned(owner, id)?;
    if sequence.is_some_and(|seq| seq != selection.sequence || !selection.pending) {
        return Err(EXPIRED.into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn install_theme(
    app: AppHandle,
    window: WebviewWindow,
    session: State<'_, Session>,
    session_id: u64,
    sequence: u64,
    candidate: String,
    variant: String,
) -> CommandResult<()> {
    let state = snapshot(&session);
    let selection = state.accept(window.label(), session_id, sequence)?;
    let choice = selection.prepared.as_ref().ok_or(EXPIRED)?;
    let review =
        session
            .imports
            .lock()
            .expect("session lock")
            .review(&candidate, &variant, &choice.id, &choice.revision)?;
    // Confirm registry integrity or reread a local source before taking the writer lock.
    let package = review.confirmed(&app.state::<themes::openvsx::Registry>()).await;
    let _writes = session.settings_writes.lock().await;
    let selection = snapshot(&session).accept(window.label(), session_id, sequence)?.clone();
    let root = settings_file(&app)?.parent().expect("settings folder").to_owned();
    let current = session.themes.lock().expect("session lock").clone();
    let result = tokio::task::spawn_blocking(move || {
        package?.apply(&root, &current, &selection.slot, &variant, |raw| {
            let values = migrate_theme_settings(raw);
            if !selection.matches(&values, selection.slot == DARK_THEME)
                || !visible(&window)
                || !selection.matches_mode(|| system_dark(&window))
            {
                return Err(EXPIRED.into());
            }
            Ok(values)
        })
    })
    .await
    .map_err(|e| e.to_string())?;
    match result {
        Ok((catalog, values)) => {
            themes::sync_catalog(&app, &session, catalog)?;
            refresh_settings(&app, &session, Ok(values));
            finish(&app, &session);
            Ok(())
        }
        Err(error) => {
            session.imports.lock().expect("session lock").invalidate();
            load_settings(&app, &session).await?;
            if error == EXPIRED {
                finish(&app, &session);
            } else {
                restore(&app, &session, Preview::reject);
            }
            Err(error)
        }
    }
}

#[tauri::command]
pub(crate) async fn plan_theme_change(
    app: AppHandle,
    window: WebviewWindow,
    session: State<'_, Session>,
    package_id: String,
    revision: String,
    candidate: Option<String>,
) -> CommandResult<themes::install::Plan> {
    let selection = snapshot(&session)
        .session
        .filter(|s| s.owner == window.label())
        .ok_or(EXPIRED)?;
    let review = if let Some(key) = candidate {
        let choice = selection
            .prepared
            .as_ref()
            .filter(|_| !selection.pending)
            .ok_or(EXPIRED)?;
        Some(
            session
                .imports
                .lock()
                .expect("session lock")
                .review_package(&key, &choice.id, &choice.revision)?,
        )
    } else {
        None
    };
    let current = session.themes.lock().expect("session lock").clone();
    let root = settings_file(&app)?.parent().expect("settings folder").to_owned();
    let plan = tokio::task::spawn_blocking(move || {
        let package = review.map(|r| r.recheck()).transpose()?;
        themes::install::Plan::read(&root, &current, &package_id, &revision, package.as_ref())
    })
    .await
    .map_err(|e| e.to_string())?;
    let _writes = session.settings_writes.lock().await;
    if snapshot(&session).owned(window.label(), selection.session_id)?.sequence != selection.sequence {
        return Err(EXPIRED.into());
    }
    let plan = match plan {
        Ok(plan) => plan,
        Err(error) => {
            session.imports.lock().expect("session lock").invalidate();
            load_settings(&app, &session).await?;
            return Err(error);
        }
    };
    session.imports.lock().expect("session lock").plan = Some((selection.sequence, plan.clone()));
    Ok(plan)
}

#[derive(Serialize)]
pub(crate) struct ChangeReply {
    conflict: Option<themes::install::Plan>,
    warning: Option<String>,
}

#[tauri::command]
pub(crate) async fn apply_theme_change(
    app: AppHandle,
    window: WebviewWindow,
    session: State<'_, Session>,
    plan_id: String,
) -> CommandResult<ChangeReply> {
    use themes::install::Change;
    let selection = snapshot(&session)
        .session
        .filter(|s| s.owner == window.label())
        .ok_or(EXPIRED)?;
    let review = {
        let imports = session.imports.lock().expect("session lock");
        let (_, plan) = imports
            .plan
            .as_ref()
            .filter(|(seq, plan)| *seq == selection.sequence && plan.plan_id == plan_id)
            .ok_or(EXPIRED)?;
        if plan.is_removal() {
            None
        } else {
            let choice = selection
                .prepared
                .as_ref()
                .filter(|_| !selection.pending)
                .ok_or(EXPIRED)?;
            Some(imports.review_current(&choice.id, &choice.revision)?)
        }
    };
    // Read the source before locking the profile. No picker or download may block other writers.
    let candidate = match review {
        Some(review) => review
            .confirmed(&app.state::<themes::openvsx::Registry>())
            .await
            .map(Some),
        None => Ok(None),
    };
    let _writes = session.settings_writes.lock().await;
    if snapshot(&session).owned(window.label(), selection.session_id)?.sequence != selection.sequence {
        return Err(EXPIRED.into());
    }
    let plan = session
        .imports
        .lock()
        .expect("session lock")
        .plan
        .take_if(|(_, p)| p.plan_id == plan_id)
        .ok_or(EXPIRED)?
        .1;
    let root = settings_file(&app)?.parent().expect("settings folder").to_owned();
    let current = session.themes.lock().expect("session lock").clone();
    let sequence = selection.sequence;
    let result = tokio::task::spawn_blocking(move || {
        plan.apply(
            &root,
            &current,
            candidate?,
            || {
                (visible(&window) && selection.matches_mode(|| system_dark(&window)))
                    .then_some(())
                    .ok_or_else(|| EXPIRED.into())
            },
            themes::install::trash,
        )
    })
    .await
    .map_err(|e| e.to_string())?;
    match result {
        Ok(Change::Applied(catalog, values, warning)) => {
            themes::sync_catalog(&app, &session, catalog)?;
            refresh_settings(&app, &session, Ok(values));
            finish(&app, &session);
            Ok(ChangeReply {
                conflict: None,
                warning,
            })
        }
        Ok(Change::Conflict(plan)) => {
            session.imports.lock().expect("session lock").plan = Some((sequence, plan.clone()));
            Ok(ChangeReply {
                conflict: Some(plan),
                warning: None,
            })
        }
        Err(error) => {
            session.imports.lock().expect("session lock").invalidate();
            load_settings(&app, &session).await?;
            if error == EXPIRED {
                finish(&app, &session);
            } else {
                restore(&app, &session, Preview::reject);
            }
            Err(error)
        }
    }
}

fn save_selection(
    file: &Path,
    catalog: &themes::ThemeCatalog,
    selection: &Selection,
    active: impl FnOnce() -> bool,
) -> CommandResult<SettingEdit> {
    let choice = selection.prepared.as_ref().ok_or(EXPIRED)?;
    choice.validate(catalog)?;
    let value = validate_theme_change(catalog, file, &selection.slot, Value::String(choice.id.clone()), None)?;
    // Recheck the OS and latest file after preparing the payload. Once the write starts
    // it belongs to the app, even if the owner closes before the reply.
    if !active() {
        return Err(EXPIRED.into());
    }
    let (values, base) = read_for_write(file)?;
    if !selection.matches(&values, selection.slot == DARK_THEME) {
        return Err(EXPIRED.into());
    }
    apply_setting_change(file, &selection.slot, values, value, base)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::preferences::{DARK_THEME, DETECT_SYSTEM, LIGHT_THEME, MANUAL_THEME};
    use serde_json::json;

    #[test]
    fn only_the_owner_can_publish_or_accept_the_latest_selection() {
        let mut state = Preview::default();
        let initial = state.begin("settings", DARK_THEME, 8, None);
        let id = initial.session_id;
        let choice = Choice {
            id: "github/light".into(),
            revision: "builtin".into(),
        };
        assert!(state.select("main", id, 1, Some(choice.clone()), false).is_err());
        state.select("settings", id, 2, None, true).unwrap();
        assert!(state.select("settings", id, 1, Some(choice.clone()), false).is_err());
        assert!(state.accept("settings", id, 2).is_err());
        state.select("settings", id, 2, Some(choice.clone()), false).unwrap();
        assert!(state.accept("main", id, 2).is_err());
        assert!(state.accept("settings", id, 1).is_err());
        assert_eq!(state.accept("settings", id, 2).unwrap().prepared, Some(choice));
        state.select("settings", id, 3, None, true).unwrap();
        assert!(state.session.as_ref().unwrap().prepared.is_some());
        assert!(state.accept("settings", id, 3).is_err());
        state.end();
        assert!(state.accept("settings", id, 2).is_err());
        assert_ne!(state.begin("settings", DARK_THEME, 8, None).session_id, id);
        assert!(state.select("settings", id, 3, None, true).is_err());
    }

    #[test]
    fn only_a_confirmed_current_selection_writes_the_latest_file() {
        let dir = oxbow_core::cli::private_temp_folder("oxbow-preview-").unwrap();
        let file = dir.path().join("settings.json");
        let catalog = themes::ThemeCatalog::default();
        let mut state = Preview::default();
        let id = state.begin("settings", DARK_THEME, 4, None).session_id;
        let choice = Choice {
            id: "github/light".into(),
            revision: "builtin".into(),
        };
        state.select("settings", id, 1, Some(choice), false).unwrap();
        let selection = state.accept("settings", id, 1).unwrap();
        assert!(!file.exists());
        assert!(save_selection(&file, &catalog, selection, || false).is_err());
        assert!(!file.exists());

        for text in [
            r#"{"oxbow.theme.dark":"ayu/dark"}"#,
            r#"{"oxbow.theme.detectSystem":false}"#,
            "{",
        ] {
            std::fs::write(&file, text).unwrap();
            assert!(save_selection(&file, &catalog, selection, || true).is_err());
            assert_eq!(std::fs::read_to_string(&file).unwrap(), text);
        }
        let external = r#"{"external":42, "oxbow.theme.light":"ayu/dark"}"#;
        std::fs::write(&file, external).unwrap();
        let saved = save_selection(&file, &catalog, selection, || true).unwrap();
        assert!(!saved.unchanged);
        assert_eq!(saved.prepared.values[DARK_THEME], "github/light");
        assert_eq!(saved.prepared.values[LIGHT_THEME], "ayu/dark");
        assert_eq!(saved.prepared.values["external"], 42);
        assert_eq!(settings::read(&file).unwrap(), saved.prepared.values);
        assert!(save_selection(&file, &catalog, selection, || true).is_err());
        state.end();
        assert_eq!(settings::read(&file).unwrap(), saved.prepared.values);
    }

    #[test]
    fn a_failed_write_withdraws_the_preview_and_frame_until_the_owner_retries() {
        let dir = oxbow_core::cli::private_temp_folder("oxbow-preview-").unwrap();
        let file = dir.path().join("settings.json");
        let original = r#"{"oxbow.theme.detectSystem":false,"oxbow.theme.manual":"github/dark"}"#;
        std::fs::write(&file, original).unwrap();
        let blocked = file.with_extension("json.new");
        std::fs::create_dir(&blocked).unwrap();
        let catalog = themes::ThemeCatalog::default();
        let mut state = Preview::default();
        let id = state
            .begin("settings", MANUAL_THEME, 4, Some(json!("github/dark")))
            .session_id;
        let choice = Choice {
            id: "github/light".into(),
            revision: "builtin".into(),
        };
        state.select("settings", id, 1, Some(choice.clone()), false).unwrap();
        let selection = state.accept("settings", id, 1).unwrap();
        assert_eq!(selection.frame(), Some(Theme::Light));
        assert!(save_selection(&file, &catalog, selection, || true).is_err());
        let version = state.version;
        state.reject();
        assert_eq!(state.version, version + 1);
        let restored = state.owned("settings", id).unwrap();
        assert!(restored.prepared.is_none());
        assert_eq!(restored.frame(), None);
        assert!(state.accept("settings", id, 1).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), original);

        std::fs::remove_dir(blocked).unwrap();
        state.select("settings", id, 2, None, true).unwrap();
        state.select("settings", id, 2, Some(choice), false).unwrap();
        let retry = state.accept("settings", id, 2).unwrap();
        let saved = save_selection(&file, &catalog, retry, || true).unwrap();
        assert_eq!(saved.prepared.values[MANUAL_THEME], "github/light");
        assert_eq!(settings::read(&file).unwrap(), saved.prepared.values);
    }

    #[test]
    fn os_changes_and_external_edits_only_invalidate_the_target_profile() {
        let mut state = Preview::default();
        let session = state.begin("main", DARK_THEME, 5, None);
        assert!(session.matches_mode(|| Ok(true)));
        assert!(!session.matches_mode(|| Ok(false)));
        let mut values = crate::settings::Settings::new();
        values.insert(LIGHT_THEME.into(), json!("github/dark"));
        assert!(session.matches(&values, true));
        assert!(!session.matches(&values, false));
        values.insert(DARK_THEME.into(), json!("ayu/light"));
        assert!(!session.matches(&values, true));
        values.remove(DARK_THEME);
        values.insert(DETECT_SYSTEM.into(), json!(false));
        assert!(!session.matches(&values, true));
        state.end();
        let manual = state.begin("main", MANUAL_THEME, 6, None);
        assert!(manual.matches_mode(|| panic!("manual mode must not query the system theme")));
        assert!(manual.matches(&values, true));
        assert!(manual.matches(&values, false));
    }
}
