//! settings.json's keys: reading them, changing one, applying them to the app, and the
//! Settings window, with the file edited by hand and its backups.

use std::path::{Path, PathBuf};

use oxbow_core::DiffOptions;
use oxbow_core::config;
use oxbow_core::secrets::PatternProblem;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State, Theme, WebviewUrl, WebviewWindowBuilder};

use crate::session::{RepoRequest, Session};
use crate::turns::{DEFAULT_FETCH_INTERVAL, MAX_FETCH_INTERVAL};
use crate::updates::Channel;
use crate::{CommandResult, open_in, settings, tab_settings, themes};

#[path = "themes/preview.rs"]
pub(crate) mod preview;
#[path = "secret_settings.rs"]
mod secret_settings;
pub(crate) use secret_settings::PreparedSettings;
use secret_settings::{ExpectedPatterns, PATTERNS, SecretSettings, SecretStatus};

pub(crate) const DETECT_SYSTEM: &str = "oxbow.theme.detectSystem";
const MANUAL_THEME: &str = "oxbow.theme.manual";
const LIGHT_THEME: &str = "oxbow.theme.light";
const DARK_THEME: &str = "oxbow.theme.dark";
pub(crate) const LOOK_KEYS: [&str; 4] = [DETECT_SYSTEM, MANUAL_THEME, LIGHT_THEME, DARK_THEME];

include!(concat!(env!("OUT_DIR"), "/code_theme_ids.rs"));

/// The last look shared with the windows, which can differ from an external edit on disk.
#[derive(Default)]
pub(crate) struct SettingsVersion {
    revision: u64,
    preview: preview::Preview,
    look: [Option<Value>; LOOK_KEYS.len()],
    appearance: Option<Theme>,
    problem: Option<String>,
    secrets: SecretSettings,
}

impl SettingsVersion {
    /// True if the windows need values besides the keys covered by the current change.
    fn update_look(&mut self, values: &settings::Settings, includes: impl Fn(&str) -> bool) -> bool {
        let mut replace = false;
        for (slot, key) in self.look.iter_mut().zip(LOOK_KEYS) {
            let value = values.get(key);
            if slot.as_ref() != value {
                *slot = value.cloned();
                replace |= !includes(key);
            }
        }
        replace
    }
}

pub(crate) fn initial_settings(app: &AppHandle, session: &Session) -> settings::Settings {
    let loaded = settings_file(app).and_then(|file| settings::cached(&file));
    settings_snapshot(session, loaded).0.values
}

#[cfg(test)]
fn initialize_look(session: &Session, settings: &settings::Settings) {
    let mut live = session.settings.lock().expect("session lock");
    live.update_look(settings, |_| true);
    live.appearance = appearance(settings);
}

pub(crate) fn migrate_theme_settings(values: settings::Settings) -> settings::Settings {
    // Fill missing slots first. An explicit choice still takes precedence over a stale pair.
    let mut values = migrate_theme_pair(values);
    for key in [LIGHT_THEME, DARK_THEME, MANUAL_THEME] {
        let replacement = match values.get(key).and_then(Value::as_str) {
            Some("estuary/light") => DEFAULT_LIGHT_THEME,
            Some("estuary/dark") => DEFAULT_DARK_THEME,
            _ => continue,
        };
        if replacement == theme_default(key) {
            values.remove(key);
        } else {
            values.insert(key.into(), Value::String(replacement.into()));
        }
    }
    values
}

pub(crate) fn replacement_theme(slot: &str, look: &str) -> &'static str {
    if slot == MANUAL_THEME && look == "light" {
        DEFAULT_LIGHT_THEME
    } else {
        theme_default(slot)
    }
}

pub(crate) fn theme_default(key: &str) -> &'static str {
    if key == LIGHT_THEME {
        DEFAULT_LIGHT_THEME
    } else {
        DEFAULT_DARK_THEME
    }
}

fn migrate_theme_pair(mut values: settings::Settings) -> settings::Settings {
    let old_pair = values.remove("oxbow.theme");
    let old_mode = values.remove("oxbow.appearance");
    if old_pair.is_none() && old_mode.is_none() {
        return values;
    }
    let pair = old_pair
        .as_ref()
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_CODE_THEME_ID);
    let preferred = |look| {
        (pair != DEFAULT_CODE_THEME_ID)
            .then(|| format!("{pair}/{look}"))
            .filter(|id| CODE_THEME_IDS.binary_search(&id.as_str()).is_ok())
    };
    let light = preferred("light");
    let dark = preferred("dark");
    if let Some(look @ ("light" | "dark")) = old_mode.as_ref().and_then(Value::as_str) {
        values.entry(DETECT_SYSTEM).or_insert(Value::Bool(false));
        if look == "light" {
            values
                .entry(MANUAL_THEME)
                .or_insert_with(|| Value::String(light.clone().unwrap_or_else(|| DEFAULT_LIGHT_THEME.into())));
        } else if let Some(id) = &dark {
            values.entry(MANUAL_THEME).or_insert_with(|| Value::String(id.clone()));
        }
    }
    for (key, id) in [(LIGHT_THEME, light), (DARK_THEME, dark)] {
        if let Some(id) = id {
            values.entry(key).or_insert(Value::String(id));
        }
    }
    values
}

/// User settings live in `settings.json` in the app's config folder, as flat `oxbow.*` keys,
/// holding only values that differ from the defaults.
fn settings_file(app: &AppHandle) -> CommandResult<PathBuf> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("settings.json"))
        .map_err(|err| err.to_string())
}

/// The settings, or none when settings.json can't be read.
pub(crate) fn read_settings(app: &AppHandle) -> serde_json::Map<String, serde_json::Value> {
    settings_file(app)
        .and_then(|file| settings::cached(&file))
        .map(migrate_theme_settings)
        .unwrap_or_default()
}

#[tauri::command]
pub(crate) async fn get_setting(app: AppHandle, key: String) -> Option<Value> {
    tauri::async_runtime::spawn_blocking(move || read_settings(&app).remove(&key))
        .await
        .unwrap_or_default()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AllSettings {
    theme_generation: u64,
    #[serde(flatten)]
    secrets: SecretStatus,
    /// The number of the last change in them, as `settings-changed` sends it.
    revision: u64,
    /// Every setting that differs from its default.
    values: serde_json::Map<String, Value>,
    /// Why settings.json can't be read; the defaults are used meanwhile.
    problem: Option<String>,
}

#[tauri::command]
pub(crate) async fn all_settings(app: AppHandle, session: State<'_, Session>) -> CommandResult<AllSettings> {
    let _writes = session.settings_writes.lock().await;
    load_settings(&app, &session).await
}

async fn load_settings(app: &AppHandle, session: &Session) -> CommandResult<AllSettings> {
    let file = settings_file(app);
    let snapshot = tokio::task::spawn_blocking(move || {
        let file = file?;
        let root = file.parent().expect("settings folder");
        let _guard = themes::install::read_guard(root)?;
        let values = PreparedSettings::new(settings::cached(&file)?);
        // A different Oxbow process may have installed the selection since our last event.
        Ok((values, themes::ThemeCatalog::read(root).ok()))
    })
    .await
    .map_err(|err| err.to_string())?;
    let loaded = snapshot.map(|(values, catalog)| {
        if let Some(catalog) = catalog {
            let _ = themes::sync_catalog(app, session, catalog);
        }
        values
    });
    Ok(refresh_settings(app, session, loaded))
}

fn refresh_settings(app: &AppHandle, session: &Session, loaded: CommandResult<PreparedSettings>) -> AllSettings {
    let (snapshot, appearance_changed, replace) = prepared_snapshot(session, loaded);
    if appearance_changed {
        apply_appearance(app, appearance(&snapshot.values));
    }
    if replace {
        let _ = app.emit("settings-replaced", &snapshot);
    }
    if snapshot.problem.is_some() || preview::invalidated(session, &snapshot.values) {
        preview::finish(app, session);
    }
    snapshot
}

fn settings_snapshot(session: &Session, loaded: CommandResult<settings::Settings>) -> (AllSettings, bool, bool) {
    prepared_snapshot(session, loaded.map(PreparedSettings::new))
}

fn prepared_snapshot(session: &Session, loaded: CommandResult<PreparedSettings>) -> (AllSettings, bool, bool) {
    let (mut prepared, problem) = match loaded {
        Ok(prepared) => (prepared, None),
        Err(problem) => (PreparedSettings::unreadable(), Some(problem)),
    };
    prepared.values = migrate_theme_settings(prepared.values);
    let native = appearance(&prepared.values);
    let mut live = session.settings.lock().expect("session lock");
    let secrets_changed = live.secrets.update(&prepared, problem.is_some(), |_| false);
    let values = prepared.values;
    let replace = live.update_look(&values, |_| false) || live.problem != problem || secrets_changed;
    let appearance_changed = std::mem::replace(&mut live.appearance, native) != native;
    if replace {
        live.problem.clone_from(&problem);
        live.revision += 1;
    }
    (
        AllSettings {
            theme_generation: themes::generation(session),
            secrets: live.secrets.status,
            revision: live.revision,
            values,
            problem,
        },
        appearance_changed,
        replace,
    )
}

/// The system's Accessibility › Display switches the page can't read itself: WebKit has no media
/// query for Reduce Transparency, and Increase Contrast is read here too so both come from one place.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DisplayOptions {
    reduce_transparency: bool,
    increase_contrast: bool,
}

#[tauri::command]
pub(crate) fn display_options() -> DisplayOptions {
    #[cfg(target_os = "macos")]
    {
        let workspace = objc2_app_kit::NSWorkspace::sharedWorkspace();
        DisplayOptions {
            reduce_transparency: workspace.accessibilityDisplayShouldReduceTransparency(),
            increase_contrast: workspace.accessibilityDisplayShouldIncreaseContrast(),
        }
    }
    #[cfg(not(target_os = "macos"))]
    DisplayOptions {
        reduce_transparency: false,
        increase_contrast: false,
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SettingChanged {
    theme_generation: u64,
    #[serde(flatten)]
    secrets: SecretStatus,
    key: String,
    value: Value,
    revision: u64,
}

fn read_for_write(file: &Path) -> CommandResult<(settings::Settings, Option<String>)> {
    let base = settings::read_text(file)?;
    let values = base.as_deref().map(settings::parse).transpose().map_err(|problem| {
        format!("{problem} Oxbow doesn’t write over it until it is fixed in Edit in settings.json.")
    })?;
    Ok((migrate_theme_settings(values.unwrap_or_default()), base))
}

fn stage_change(
    file: &Path,
    values: &settings::Settings,
    base: Option<&str>,
) -> CommandResult<settings::StagedReplace> {
    let staged = settings::stage_settings(file, values)?;
    check_change_base(file, base)?;
    Ok(staged)
}

fn check_change_base(file: &Path, base: Option<&str>) -> CommandResult<()> {
    // An external editor doesn't take our lock and can save while tabs prepare to close.
    if settings::read_text(file)?.as_deref() != base {
        return Err("Settings changed on disk. Try again.".into());
    }
    Ok(())
}

#[cfg(test)]
pub(crate) static POLICY_TEST: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn record_settings_changes(
    session: &Session,
    prepared: &PreparedSettings,
    includes: impl Fn(&str) -> bool,
) -> (u64, bool, bool, SecretStatus) {
    let settings = &prepared.values;
    let mut live = session.settings.lock().expect("session lock");
    let native = appearance(settings);
    let was_unreadable = live.problem.take().is_some();
    let secrets_changed = live.secrets.update(prepared, false, &includes);
    let replace = live.update_look(settings, includes) || was_unreadable || secrets_changed;
    let appearance_changed = std::mem::replace(&mut live.appearance, native) != native;
    live.revision += 1;
    (live.revision, appearance_changed, replace, live.secrets.status)
}

fn publish_snapshot(app: &AppHandle, values: settings::Settings, revision: u64, secrets: SecretStatus) {
    let _ = app.emit(
        "settings-replaced",
        &AllSettings {
            theme_generation: themes::generation(&app.state::<Session>()),
            secrets,
            revision,
            values,
            problem: None,
        },
    );
}

async fn persist_settings(
    app: &AppHandle,
    session: &Session,
    file: PathBuf,
    values: &settings::Settings,
    base: Option<String>,
) -> CommandResult<()> {
    let enabled = tab_settings::enabled(values);
    let values = values.clone();
    tab_settings::persist(app, session, enabled, move || {
        let mut staged = stage_change(&file, &values, base.as_deref())?;
        Ok(move || staged.commit().map_err(settings::write_problem))
    })
    .await
}

static PREVIEW: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Drop the previous sender so an obsolete queued draft releases its JSON immediately.
fn supersede_preview() -> tokio::sync::oneshot::Receiver<()> {
    static PENDING: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>> = std::sync::Mutex::new(None);
    let (sender, cancelled) = tokio::sync::oneshot::channel();
    *PENDING.lock().expect("preview lock") = Some(sender);
    cancelled
}

pub(crate) fn settings_closed() -> impl Future<Output = bool> {
    // Let an in-flight compile finish before clearing its cache, unless Settings reopens.
    let cancelled = supersede_preview();
    async move {
        tokio::select! {
            biased;
            _ = cancelled => false,
            _preview = PREVIEW.lock() => oxbow_core::secrets::clear_secret_preview(),
        }
    }
}

#[tauri::command]
pub(crate) async fn validate_secret_patterns(patterns: String) -> CommandResult<Option<PatternProblem>> {
    settings::check_size(&patterns)?;
    let preview = tokio::select! {
        biased;
        _ = supersede_preview() => return Err("Secret pattern validation was superseded.".into()),
        preview = PREVIEW.lock() => preview,
    };
    tokio::task::spawn_blocking(move || {
        let _preview = preview;
        secret_settings::validate_preview(&patterns)
    })
    .await
    .map_err(|_| "Couldn’t validate secret patterns.".to_string())?
}

#[derive(Serialize)]
pub(crate) struct SettingSaved {
    revision: u64,
    #[serde(flatten)]
    secrets: SecretStatus,
}

/// Save a setting (`null` restores its default). The reply and change event carry the same revisions.
#[tauri::command]
pub(crate) async fn set_setting(
    app: AppHandle,
    session: State<'_, Session>,
    key: String,
    value: Value,
    expected_patterns: Option<ExpectedPatterns>,
) -> CommandResult<SettingSaved> {
    let edit = setting_edit(key == PATTERNS, value, expected_patterns);
    let change = write_setting(&app, &session, key, edit).await?;
    Ok(SettingSaved {
        revision: change.revision,
        secrets: change.secrets,
    })
}

fn setting_edit(
    editing_patterns: bool,
    value: Value,
    expected_patterns: Option<ExpectedPatterns>,
) -> impl FnOnce(Option<&Value>) -> CommandResult<Value> {
    move |previous| {
        if editing_patterns {
            ExpectedPatterns::check(expected_patterns.as_ref(), previous)?;
        }
        Ok(value)
    }
}

fn known_theme(catalog: &themes::ThemeCatalog, id: &str) -> bool {
    CODE_THEME_IDS.binary_search(&id).is_ok() || catalog.entry(id).is_some()
}

fn validate_setting(catalog: &themes::ThemeCatalog, key: &str, value: Value) -> CommandResult<Value> {
    if !value.is_null() && LOOK_KEYS.contains(&key) {
        let (valid, is_default) = if key == DETECT_SYSTEM {
            (value.is_boolean(), value.as_bool() == Some(true))
        } else {
            let id = value.as_str();
            let default = theme_default(key);
            (id.is_some_and(|id| known_theme(catalog, id)), id == Some(default))
        };
        if !valid {
            return Err("Invalid code theme setting.".into());
        }
        if is_default {
            return Ok(Value::Null);
        }
    }
    Ok(value)
}

struct SettingEdit {
    base: Option<String>,
    prepared: PreparedSettings,
    value: Value,
    unchanged: bool,
    previous_channel: Option<Channel>,
}

fn prepare_setting_change(
    file: &Path,
    key: &str,
    edit: impl FnOnce(Option<&Value>) -> CommandResult<Value>,
) -> CommandResult<SettingEdit> {
    let (values, base) = read_for_write(file)?;
    let value = edit(values.get(key))?;
    apply_setting_change(file, key, values, value, base)
}

fn apply_setting_change(
    file: &Path,
    key: &str,
    mut values: settings::Settings,
    value: Value,
    base: Option<String>,
) -> CommandResult<SettingEdit> {
    let theme_setting = LOOK_KEYS.contains(&key);
    let previous_channel = (!theme_setting).then(|| Channel::configured(&values, Channel::built()));
    let unchanged = values.get(key) == (!value.is_null()).then_some(&value);
    if !unchanged {
        if value.is_null() {
            values.remove(key);
        } else {
            values.insert(key.into(), value.clone());
        }
    }
    let prepared = PreparedSettings::checked(values)?;
    // Theme changes never run the repository tab transition before writing settings.
    if !unchanged && theme_setting {
        stage_change(file, &prepared.values, base.as_deref())?
            .commit()
            .map_err(settings::write_problem)?;
    }
    Ok(SettingEdit {
        base,
        prepared,
        value,
        unchanged,
        previous_channel,
    })
}

fn validate_theme_change(
    catalog: &themes::ThemeCatalog,
    file: &Path,
    key: &str,
    value: Value,
    previous: Option<&Value>,
) -> CommandResult<Value> {
    let value = validate_setting(catalog, key, value)?;
    if Some(&value) != previous
        && let Some(entry) = value.as_str().and_then(|id| catalog.entry(id))
    {
        entry
            .payload(file.parent().expect("settings folder"))?
            .ok_or("Theme file is missing.")?;
    }
    Ok(value)
}

async fn write_setting(
    app: &AppHandle,
    session: &Session,
    key: String,
    edit: impl FnOnce(Option<&Value>) -> CommandResult<Value> + Send + 'static,
) -> CommandResult<SettingChanged> {
    let _writes = session.settings_writes.lock().await;
    let _guard = themes::install::write_guard(app).await?;
    let file = settings_file(app)?;
    let catalog = LOOK_KEYS
        .contains(&key.as_str())
        .then(|| session.themes.lock().expect("session lock").clone());
    let (file, key, edit) = tokio::task::spawn_blocking(move || {
        let edit = |previous: Option<&Value>| {
            let value = edit(previous)?;
            let Some(catalog) = catalog else { return Ok(value) };
            validate_theme_change(&catalog, &file, &key, value, previous)
        };
        prepare_setting_change(&file, &key, edit).map(|prepared| (file, key, prepared))
    })
    .await
    .map_err(|err| err.to_string())??;
    publish_setting(app, session, file, key, edit).await
}

/// A matching on-disk value can still require closing tabs or enabling them again.
fn pending_tab_mode(session: &Session, edit: &SettingEdit) -> Option<bool> {
    if !edit.unchanged || edit.previous_channel.is_none() {
        return None;
    }
    let enabled = tab_settings::enabled(&edit.prepared.values);
    let current = !session.repositories.lock().expect("session lock").tabs_disabled;
    (enabled != current).then_some(enabled)
}

async fn publish_setting(
    app: &AppHandle,
    session: &Session,
    file: PathBuf,
    key: String,
    edit: SettingEdit,
) -> CommandResult<SettingChanged> {
    let sync_tabs = pending_tab_mode(session, &edit);
    let SettingEdit {
        base,
        prepared,
        value,
        unchanged,
        previous_channel,
    } = edit;
    if unchanged && previous_channel.is_none() {
        let snapshot = refresh_settings(app, session, Ok(prepared));
        return Ok(SettingChanged {
            theme_generation: snapshot.theme_generation,
            secrets: snapshot.secrets,
            key,
            value,
            revision: snapshot.revision,
        });
    }
    // An external writer may already have saved the requested value. Keep the numbered
    // change event so stale windows accept it, but skip rewriting identical settings.
    if let Some(enabled) = sync_tabs {
        tab_settings::persist(app, session, enabled, move || {
            check_change_base(&file, base.as_deref())?;
            Ok(|| Ok(()))
        })
        .await?;
    } else if let Some(previous_channel) = previous_channel
        && !unchanged
    {
        persist_settings(app, session, file, &prepared.values, base).await?;
        crate::updates::channel_changed(
            app,
            previous_channel,
            Channel::configured(&prepared.values, Channel::built()),
        );
    }
    let (revision, appearance_changed, replace, secrets) =
        record_settings_changes(session, &prepared, |member| member == key);
    let settings = prepared.values;
    if previous_channel.is_some() {
        apply_settings(app, session, &settings, appearance_changed);
    } else if appearance_changed {
        apply_appearance(app, appearance(&settings));
    }
    let change = SettingChanged {
        secrets,
        key,
        value,
        revision,
        theme_generation: themes::generation(session),
    };
    let end_preview = preview::invalidated(session, &settings);
    if replace {
        publish_snapshot(app, settings, revision, secrets);
    } else {
        let _ = app.emit("settings-changed", &change);
    }
    if end_preview {
        preview::finish(app, session);
    }
    Ok(change)
}

const RESET_GROUPS: &[&[&str]] = &[
    &[
        "oxbow.background.source",
        "oxbow.background.image",
        "oxbow.background.intensity",
        "oxbow.background.sidebarTransparency",
        "oxbow.background.tagEcho",
    ],
    &[
        DETECT_SYSTEM,
        MANUAL_THEME,
        LIGHT_THEME,
        DARK_THEME,
        "oxbow.theme.textContrast",
        "oxbow.theme.variant",
    ],
    &["oxbow.repositoryTabTags.styles", "oxbow.repositoryTabTags.colors"],
];

fn reset_group_file(file: &Path, keys: &[String]) -> CommandResult<PreparedSettings> {
    if !RESET_GROUPS
        .iter()
        .any(|group| keys.len() == group.len() && group.iter().all(|member| keys.iter().any(|key| key == member)))
    {
        return Err("Unknown settings group.".into());
    }
    let (mut settings, base) = read_for_write(file)?;
    for key in keys {
        settings.remove(key);
    }
    let prepared = PreparedSettings::checked(settings)?;
    stage_change(file, &prepared.values, base.as_deref())?
        .commit()
        .map_err(settings::write_problem)?;
    Ok(prepared)
}

#[derive(Clone, Serialize)]
struct SettingsGroupReset {
    #[serde(flatten)]
    secrets: SecretStatus,
    keys: Vec<String>,
    revision: u64,
}

#[tauri::command]
pub(crate) async fn reset_settings_group(
    app: AppHandle,
    session: State<'_, Session>,
    keys: Vec<String>,
) -> CommandResult<u64> {
    let _writes = session.settings_writes.lock().await;
    let _guard = themes::install::write_guard(&app).await?;
    let file = settings_file(&app)?;
    let (keys, settings) =
        tokio::task::spawn_blocking(move || reset_group_file(&file, &keys).map(|values| (keys, values)))
            .await
            .map_err(|err| err.to_string())??;
    let (revision, appearance_changed, replace, secrets) =
        record_settings_changes(&session, &settings, |member| keys.iter().any(|key| key == member));
    let settings = settings.values;
    if appearance_changed {
        apply_appearance(&app, appearance(&settings));
    }
    let end_preview = keys.iter().any(|key| key == DETECT_SYSTEM) || preview::invalidated(&session, &settings);
    if replace {
        publish_snapshot(&app, settings, revision, secrets);
    } else {
        let _ = app.emit(
            "settings-group-reset",
            SettingsGroupReset {
                keys,
                revision,
                secrets,
            },
        );
    }
    if end_preview {
        preview::finish(&app, &session);
    }
    Ok(revision)
}

#[cfg(test)]
#[test]
fn group_reset_removes_only_its_keys_from_the_latest_file() {
    use serde_json::json;

    let dir = std::env::temp_dir().join(format!("oxbow-settings-group-{}", std::process::id()));
    let file = dir.join("settings.json");
    let keys = RESET_GROUPS[2].iter().map(|key| (*key).to_owned()).collect::<Vec<_>>();
    let mut original = json!({
        "oxbow.repositoryTabTags.styles": null,
        "oxbow.repositoryTabTags.colors": { "red": "#abcdef" },
        "oxbow.repositoryTabTags.assignments": { "/repo": "red" },
        "oxbow.secrets.patterns": [{ "kind": "text", "pattern": "prefix-.*" }],
        "oxbow.updates.channel": "preview",
        "oxbow.windows.repositoryTabs": false,
        "unknown": { "keep": true }
    })
    .as_object()
    .unwrap()
    .clone();
    settings::write(&file, &original).unwrap();
    assert!(reset_group_file(&file, &["oxbow.repositoryTabTags.assignments".into()]).is_err());
    let next = dir.join("settings.json.new");
    std::fs::create_dir(&next).unwrap();
    assert!(reset_group_file(&file, &keys).is_err());
    assert_eq!(settings::read(&file).unwrap(), original);
    std::fs::remove_dir(next).unwrap();

    original.insert("oxbow.appearance".into(), json!("light"));
    original.insert("oxbow.theme".into(), json!("oxbow"));
    original.insert("oxbow.theme.variant".into(), json!("dark"));
    original.insert("oxbow.theme.textContrast".into(), json!(100));
    settings::write(&file, &original).unwrap();
    let reset = reset_group_file(&file, &keys).unwrap().values;
    original = migrate_theme_settings(original);
    for key in &keys {
        original.remove(key);
    }
    assert_eq!(reset, original);
    assert_eq!(settings::read(&file).unwrap(), original);

    let theme_keys = RESET_GROUPS[1].iter().map(|key| (*key).to_owned()).collect::<Vec<_>>();
    let mut duplicates = theme_keys.clone();
    duplicates[0] = duplicates[1].clone();
    assert_eq!(
        reset_group_file(&file, &duplicates).err().unwrap(),
        "Unknown settings group."
    );
    let reset = reset_group_file(&file, &theme_keys).unwrap().values;
    for key in theme_keys {
        original.remove(&key);
    }
    assert_eq!(reset, original);
    assert_eq!(settings::read(&file).unwrap(), original);
    assert_eq!(appearance(&reset), None);
    assert!(!dir.join("settings.json.new").exists());

    std::fs::write(&file, "{broken").unwrap();
    assert!(reset_group_file(&file, &keys).is_err());
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "{broken");
    std::fs::remove_dir_all(dir).unwrap();
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TabTagSetting {
    Styles,
    Assignments,
}

impl TabTagSetting {
    fn key(&self) -> &'static str {
        match self {
            Self::Styles => "oxbow.repositoryTabTags.styles",
            Self::Assignments => "oxbow.repositoryTabTags.assignments",
        }
    }

    fn valid(&self, entry: &str, value: Option<&Value>) -> bool {
        let tag_id = |id: &str| matches!(id, "red" | "orange" | "yellow" | "green" | "blue" | "purple" | "gray");
        match self {
            Self::Styles => {
                tag_id(entry)
                    && value.is_none_or(|style| {
                        style.as_object().is_some_and(|style| {
                            style.len() == 2
                                && style.get("label").and_then(Value::as_str).is_some_and(|label| {
                                    !label
                                        .chars()
                                        .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
                                        && !label.trim().is_empty()
                                        && label.trim().chars().count() <= 64
                                })
                                && style.get("color").and_then(Value::as_str).is_some_and(|color| {
                                    color
                                        .strip_prefix('#')
                                        .is_some_and(|hex| hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
                                })
                        })
                    })
            }
            Self::Assignments => {
                let absolute = entry.starts_with('/')
                    || entry.starts_with("\\\\")
                    || matches!(
                        entry.as_bytes(), [drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic()
                    );
                absolute && !entry.contains('\0') && value.is_none_or(|value| value.as_str().is_some_and(tag_id))
            }
        }
    }

    fn valid_entries(&self, entries: &serde_json::Map<String, Value>) -> bool {
        entries.iter().all(|(key, value)| self.valid(key, Some(value)))
    }

    fn edit(&self, stored: Option<&Value>, entry: String, value: Option<Value>) -> CommandResult<Value> {
        if !self.valid(&entry, value.as_ref()) {
            return Err("Invalid repository tab tag.".into());
        }
        let mut entries = match stored {
            None => serde_json::Map::new(),
            Some(Value::Object(entries)) if self.valid_entries(entries) => entries.clone(),
            Some(_) => {
                return Err(format!(
                    "Fix “{}” in Edit in settings.json before changing it.",
                    self.key()
                ));
            }
        };
        if let Some(value) = value {
            entries.insert(entry, value);
        } else {
            entries.remove(&entry);
        }
        Ok(if entries.is_empty() {
            Value::Null
        } else {
            Value::Object(entries)
        })
    }
}

/// Change one path or one tag's style using the latest settings on disk while holding the write lock.
#[tauri::command]
pub(crate) async fn edit_tab_tag(
    app: AppHandle,
    session: State<'_, Session>,
    setting: TabTagSetting,
    entry: String,
    value: Option<Value>,
) -> CommandResult<SettingChanged> {
    write_setting(&app, &session, setting.key().into(), move |stored| {
        setting.edit(stored, entry, value)
    })
    .await
}

#[cfg(test)]
#[test]
fn tab_tag_edits_keep_the_other_paths_and_slots() {
    use serde_json::json;

    let assignments = TabTagSetting::Assignments;
    let edit = |stored, path: &str, id: Option<&str>| assignments.edit(stored, path.into(), id.map(Value::from));
    let main = edit(None, "/repo", Some("red")).unwrap();
    let both = edit(Some(&main), "/worktree", Some("blue")).unwrap();
    assert_eq!(both, json!({ "/repo": "red", "/worktree": "blue" }));
    let remaining = edit(Some(&both), "/repo", None).unwrap();
    assert_eq!(remaining, json!({ "/worktree": "blue" }));
    assert_eq!(edit(Some(&remaining), "/worktree", None).unwrap(), Value::Null);
    assert!(edit(Some(&both), "relative", Some("red")).is_err());
    assert!(edit(Some(&both), "/repo", Some("pink")).is_err());
    assert!(edit(Some(&json!({ "/other": null })), "/repo", Some("red")).is_err());

    let styles = TabTagSetting::Styles;
    let green = json!({ "label": "Ready", "color": "#123abc" });
    let blue = json!({ "label": "Ревью 🦊", "color": "#0042ff" });
    let before = json!({ "blue": {"label": "Blue", "color": "#abc123"}, "green": green });
    assert_eq!(
        styles.edit(Some(&before), "blue".into(), Some(blue.clone())).unwrap(),
        json!({ "blue": blue, "green": green })
    );
    for invalid in [
        json!("blue"),
        json!({"label": "", "color": "#0042ff"}),
        json!({"label": "Review", "color": "blue"}),
    ] {
        assert!(styles.edit(Some(&before), "blue".into(), Some(invalid)).is_err());
    }
    for separator in ['\u{2028}', '\u{2029}'] {
        for label in [
            format!("{separator}Review"),
            format!("Re{separator}view"),
            format!("Review{separator}"),
            separator.to_string(),
        ] {
            let invalid = json!({ "label": label, "color": "#0042ff" });
            assert!(!styles.valid_entries(json!({ "blue": invalid }).as_object().unwrap()));
        }
    }
}

/// The settings the backend itself follows: how diffs are made and the windows' appearance.
pub(crate) fn apply_settings(
    app: &AppHandle,
    session: &Session,
    settings: &serde_json::Map<String, Value>,
    appearance_changed: bool,
) {
    session
        .turns
        .set_fetch_interval(fetch_interval(settings.get("oxbow.fetch.interval")));
    let defaults = DiffOptions::default();
    *session.diff.lock().expect("session lock") = DiffOptions {
        context_lines: settings
            .get("oxbow.diff.contextLines")
            .and_then(Value::as_u64)
            .map_or(defaults.context_lines, |n| n.min(100) as u32),
        ignore_whitespace: false,
        max_lines: settings
            .get("oxbow.diff.maxLines")
            .and_then(Value::as_u64)
            .map_or(defaults.max_lines, |n| n.min(10_000_000) as u32),
    };
    config::set_git_program(
        settings
            .get("oxbow.git.path")
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
            .map(PathBuf::from),
    );
    config::set_english_output(
        settings
            .get("oxbow.git.englishOutput")
            .and_then(Value::as_bool)
            .unwrap_or(true),
    );
    config::set_run_hooks(
        settings
            .get("oxbow.git.runHooks")
            .and_then(Value::as_bool)
            .unwrap_or(true),
    );
    oxbow_core::oplog::set_keep_days(
        settings
            .get("oxbow.undo.keepDays")
            .and_then(Value::as_u64)
            .map_or(30, |days| days.min(3650) as u32),
    );
    oxbow_core::localhistory::set_keep_days(
        settings
            .get("oxbow.localHistory.keepDays")
            .and_then(Value::as_u64)
            .map_or(oxbow_core::localhistory::DEFAULT_DAYS, |days| days.min(30) as u32),
    );
    if appearance_changed {
        apply_appearance(app, appearance(settings));
    }
}

fn apply_appearance(app: &AppHandle, theme: Option<Theme>) {
    #[cfg(target_os = "macos")]
    app.set_theme(theme);
    #[cfg(not(target_os = "macos"))]
    for window in app.webview_windows().values() {
        let _ = window.set_theme(theme);
    }
}

fn fetch_interval(value: Option<&Value>) -> u64 {
    value
        .and_then(Value::as_f64)
        .filter(|n| n.fract() == 0.0 && (1.0..=MAX_FETCH_INTERVAL as f64).contains(n))
        .map_or(DEFAULT_FETCH_INTERVAL, |n| n as u64)
}

#[cfg(test)]
#[test]
fn fetch_interval_matches_the_preference_range_and_default() {
    assert_eq!(fetch_interval(None), 15);
    for value in [
        serde_json::json!("2"),
        serde_json::json!(2.5),
        serde_json::json!(0),
        serde_json::json!(1441),
    ] {
        assert_eq!(fetch_interval(Some(&value)), 15);
    }
    for minutes in [1, 2, 1440] {
        assert_eq!(fetch_interval(Some(&serde_json::json!(minutes as f64))), minutes);
    }
}

/// Leave the native window in system mode so its webview can observe the real OS scheme.
fn appearance(settings: &settings::Settings) -> Option<Theme> {
    (settings.get(DETECT_SYSTEM).and_then(Value::as_bool) == Some(false)).then(|| {
        if settings
            .get(MANUAL_THEME)
            .and_then(Value::as_str)
            .is_some_and(|id| id.ends_with("/light"))
        {
            Theme::Light
        } else {
            Theme::Dark
        }
    })
}

// AppKit's window builder changes the entire app's appearance when given an explicit theme.
// Unserialized builders inherit it so a stale read can't override a completed theme change.
#[cfg(target_os = "macos")]
pub(crate) fn new_window_appearance(_: &AppHandle) -> Option<Theme> {
    None
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn new_window_appearance(app: &AppHandle) -> Option<Theme> {
    preview::frame(&app.state::<Session>()).or_else(|| appearance(&read_settings(app)))
}

/// Open the Settings window. Async, because making a window in a synchronous command
/// deadlocks on Windows.
#[tauri::command]
pub(crate) async fn open_settings(
    app: AppHandle,
    window: RepoRequest,
    session: State<'_, Session>,
    section: Option<String>,
) -> CommandResult<()> {
    if section.as_deref() == Some("repository-identity") {
        let address = window.address.as_ref().ok_or("No repository is open.")?;
        let active = session
            .repositories
            .lock()
            .expect("session lock")
            .active(window.label());
        if active.as_ref() != Some(address) {
            return Err("Select the repository again to open its Git Settings.".into());
        }
        let mut focused = session.focused.lock().expect("session lock");
        let changed = focused.replace(address.window.clone()).as_deref() != Some(&address.window);
        drop(focused);
        if changed {
            crate::repos::changed(&app);
        }
    }
    show_settings_at(&app, section.as_deref()).await
}

/// Prepare the highlighted theme in the repository window last used before Settings.
#[tauri::command]
pub(crate) fn warm_code_theme(app: AppHandle, window: RepoRequest, session: State<'_, Session>, theme: String) {
    if let Some(target) = code_theme_warmup_target(window.label(), &theme, &session) {
        let _ = app.emit_to(target, "code-theme-warmup", theme);
    }
}

fn code_theme_warmup_target(window: &str, theme: &str, session: &Session) -> Option<String> {
    if window != "settings" || !known_theme(&session.themes.lock().expect("session lock"), theme) {
        return None;
    }
    session.focused.lock().expect("session lock").clone()
}

#[cfg(test)]
#[test]
fn code_theme_warmup_requires_settings_a_known_theme_and_a_repository_window() {
    let session = Session::default();
    let theme = CODE_THEME_IDS[0];
    assert_eq!(code_theme_warmup_target("settings", theme, &session), None);

    *session.focused.lock().unwrap() = Some("repo-2".into());
    assert_eq!(code_theme_warmup_target("main", theme, &session), None);
    assert_eq!(code_theme_warmup_target("settings", "unknown-theme", &session), None);
    assert_eq!(
        code_theme_warmup_target("settings", theme, &session).as_deref(),
        Some("repo-2")
    );
}

async fn initial_settings_appearance(file: PathBuf) -> CommandResult<Option<Theme>> {
    tokio::task::spawn_blocking(move || {
        settings::read(&file)
            .ok()
            .and_then(|values| appearance(&migrate_theme_settings(values)))
    })
    .await
    .map_err(|err| err.to_string())
}

#[cfg(test)]
#[test]
fn settings_window_reads_native_appearance_from_the_latest_file() {
    let dir = oxbow_core::cli::private_temp_folder("oxbow-settings-appearance-").unwrap();
    let file = dir.path().join("settings.json");
    let session = Session::default();
    let previous = settings::Settings::from_iter([(DETECT_SYSTEM.into(), Value::Bool(false))]);
    initialize_look(&session, &previous);
    tauri::async_runtime::block_on(async {
        std::fs::write(&file, r#"{"oxbow.appearance":"light"}"#).unwrap();
        assert_eq!(
            initial_settings_appearance(file.clone()).await.unwrap(),
            Some(Theme::Light)
        );
        assert_eq!(session.settings.lock().unwrap().appearance, Some(Theme::Dark));
        std::fs::write(&file, "{broken").unwrap();
        assert_eq!(initial_settings_appearance(file).await.unwrap(), None);
    });
}

fn settings_section(section: Option<&str>) -> Option<&str> {
    section.filter(|section| {
        matches!(
            *section,
            "commands"
                | "keys"
                | "diff"
                | "diff-limits"
                | "accounts"
                | "updates"
                | "repository-tab-tags"
                | "repository-identity"
                | "undo-history"
        )
    })
}

#[test]
fn settings_sections_are_allowlisted() {
    for name in ["diff-limits", "accounts", "repository-identity", "undo-history"] {
        assert_eq!(settings_section(Some(name)), Some(name));
    }
    for section in [None, Some(""), Some("accounts/other"), Some("diff-limits?x")] {
        assert_eq!(settings_section(section), None);
    }
}

/// Open the Settings window, or bring it to the front.
pub(crate) async fn show_settings_at(app: &AppHandle, section: Option<&str>) -> CommandResult<()> {
    const WIDTH: f64 = 940.0;
    const MIN_HEIGHT: f64 = 520.0;
    let section = settings_section(section);
    let focus = |window: tauri::WebviewWindow| {
        if let Some(section) = section {
            let _ = window.emit("settings-section", section);
        }
        window.set_focus().map_err(|err| err.to_string())
    };
    if let Some(window) = app.get_webview_window("settings") {
        return focus(window);
    }
    let session = app.state::<Session>();
    let _writes = session.settings_writes.lock().await;
    if let Some(window) = app.get_webview_window("settings") {
        return focus(window);
    }
    let theme = match settings_file(app) {
        Ok(file) => initial_settings_appearance(file).await?,
        Err(_) => None,
    };
    let theme = preview::frame(&session).or(theme);
    let url = section.map_or_else(
        || "index.html#settings".to_owned(),
        |section| format!("index.html#settings/{section}"),
    );
    let version = format!("Version {} ({})", app.package_info().version, env!("OXBOW_COMMIT"));
    let version = serde_json::to_string(&version).map_err(|err| err.to_string())?;
    let builder = WebviewWindowBuilder::new(app, "settings", WebviewUrl::App(url.into()))
        .initialization_script(format!("window.__OXBOW_SETTINGS_VERSION__ = {version};"))
        .title("Settings")
        .inner_size(WIDTH, 800.0)
        .min_inner_size(760.0, MIN_HEIGHT)
        .minimizable(false)
        .theme(theme);
    #[cfg(not(target_os = "macos"))]
    {
        builder.build().map(|_| ()).map_err(|err| err.to_string())
    }
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSWindow, NSWindowCollectionBehavior as Behavior};
        use tauri::{LogicalUnit, WindowSizeConstraints};
        use tauri_plugin_window_state::{StateFlags, WindowExt};

        let window = builder
            .visible(false)
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(22.0, 24.0))
            .build()
            .map_err(|err| err.to_string())?;
        app.run_on_main_thread(move || {
            // The window-state plugin also takes its cache lock on the main thread during creation.
            let _ = window.restore_state(StateFlags::POSITION | StateFlags::SIZE);
            // Applying the limits after restore clamps widths saved before Settings had a fixed width.
            let _ = window.set_size_constraints(WindowSizeConstraints {
                min_width: Some(LogicalUnit(WIDTH).into()),
                min_height: Some(LogicalUnit(MIN_HEIGHT).into()),
                max_width: Some(LogicalUnit(WIDTH).into()),
                max_height: None,
            });
            if let Ok(native) = window.ns_window() {
                // The window keeps the AppKit object alive on this thread.
                let native = unsafe { &*native.cast::<NSWindow>() };
                let behavior =
                    native.collectionBehavior() - Behavior::FullScreenPrimary - Behavior::FullScreenAllowsTiling;
                native.setCollectionBehavior(behavior | Behavior::FullScreenNone | Behavior::FullScreenDisallowsTiling);
            }
            let _ = window.show();
            let _ = window.set_focus();
        })
        .map_err(|err| err.to_string())
    }
}

/// The key the app menu's Settings… shows and answers to: the one Settings › Keyboard Shortcuts
/// gives Open Settings, or none. Only the Mac has the menu.
#[tauri::command]
pub(crate) async fn set_settings_key(app: AppHandle, accelerator: Option<String>) -> CommandResult<()> {
    #[cfg(target_os = "macos")]
    {
        let item = app
            .menu()
            .and_then(|menu| menu.items().ok()?.first()?.as_submenu()?.get("settings"));
        if let Some(item) = item.as_ref().and_then(|item| item.as_menuitem()) {
            item.set_accelerator(accelerator).map_err(|err| err.to_string())?;
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, accelerator);
    Ok(())
}

/// The monospaced font families installed on this computer, sorted, for Settings › Appearance › Fonts & Spacing.
#[tauri::command]
pub(crate) async fn monospace_fonts() -> Vec<String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut fonts = fontdb::Database::new();
        fonts.load_system_fonts();
        let mut families: Vec<String> = fonts
            .faces()
            .filter(|face| face.monospaced)
            .filter_map(|face| face.families.first().map(|(name, _)| name.clone()))
            // Hidden system fonts (".SF NS Mono") are not meant to be picked by name, and emoji
            // fonts call themselves monospaced.
            .filter(|name| !name.starts_with('.') && !name.contains("Emoji"))
            .collect();
        families.sort_by_key(|name| name.to_lowercase());
        families.dedup();
        families
    })
    .await
    .unwrap_or_default()
}

/// settings.json as it is on disk, for editing it as text.
#[tauri::command]
pub(crate) async fn settings_text(app: AppHandle) -> CommandResult<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || settings::read_text(&settings_file(&app)?))
        .await
        .map_err(|e| e.to_string())?
}

/// Save settings.json edited as text. It must be a JSON object; every window takes the new
/// values at once. Return the exact text that was saved as the editor's next base.
#[tauri::command]
pub(crate) async fn save_settings_text(
    app: AppHandle,
    session: State<'_, Session>,
    base: Option<String>,
    mut text: String,
) -> CommandResult<String> {
    settings::check_size(&text)?;
    if let Some(base) = &base {
        settings::check_size(base)?;
    }
    let _writes = session.settings_writes.lock().await;
    let _guard = themes::install::write_guard(&app).await?;
    let file = settings_file(&app)?;
    let catalog = session.themes.lock().expect("session lock").clone();
    let (file, base, before, prepared, text) = tokio::task::spawn_blocking(move || {
        if !text.ends_with('\n') {
            text.push('\n');
        }
        let prepared = validated_settings_text(&text)?;
        let styles = TabTagSetting::Styles;
        if let Some(value) = prepared.values.get(styles.key())
            && !value.as_object().is_some_and(|entries| styles.valid_entries(entries))
        {
            return Err("Invalid repository tab tag.".into());
        }
        settings::check_text_base(&file, base.as_deref())?;
        let before = base.as_deref().map_or_else(
            || Some(settings::Settings::new()),
            |text| serde_json::from_str(text).ok(),
        );
        for key in [LIGHT_THEME, DARK_THEME, MANUAL_THEME] {
            let previous = before.as_ref().and_then(|values| values.get(key));
            if let Some(value) = prepared.values.get(key)
                && Some(value) != previous
            {
                validate_theme_change(&catalog, &file, key, value.clone(), None)?;
            }
        }
        Ok::<_, String>((file, base, before, prepared, text))
    })
    .await
    .map_err(|err| err.to_string())??;
    let saved = text.clone();
    tab_settings::persist(&app, &session, tab_settings::enabled(&prepared.values), move || {
        // A tab mode change may have waited for the windows while an external editor saved.
        let mut staged = settings::stage_edited_text(&file, base.as_deref(), &saved)?;
        Ok(move || staged.commit().map_err(settings::write_problem))
    })
    .await?;
    settings_replaced(&app, &session, before.as_ref(), prepared);
    Ok(text)
}

fn validated_settings_text(text: &str) -> CommandResult<PreparedSettings> {
    settings::check_size(text)?;
    PreparedSettings::checked(settings::parse(text)?)
}

fn record_replacement(session: &Session, mut prepared: PreparedSettings, was_unreadable: bool) -> (AllSettings, bool) {
    prepared.values = migrate_theme_settings(prepared.values);
    let (revision, appearance_changed, _, secrets) = record_settings_changes(session, &prepared, |_| true);
    let values = prepared.values;
    (
        AllSettings {
            theme_generation: themes::generation(session),
            secrets,
            revision,
            values,
            problem: None,
        },
        was_unreadable || appearance_changed,
    )
}

#[cfg(test)]
#[test]
fn settings_replacement_reconciles_appearance_and_publishes_defaults_after_a_read_error() {
    use serde_json::json;
    let _lock = POLICY_TEST.lock().unwrap();

    let dir = oxbow_core::cli::private_temp_folder("oxbow-look-snapshot-").unwrap();
    let file = dir.path().join("settings.json");
    let session = Session::default();
    let manual_light = settings::Settings::from_iter([
        (DETECT_SYSTEM.into(), json!(false)),
        (MANUAL_THEME.into(), json!(DEFAULT_LIGHT_THEME)),
    ]);
    initialize_look(&session, &manual_light);
    let external = settings::Settings::from_iter([
        (DETECT_SYSTEM.into(), json!(true)),
        (MANUAL_THEME.into(), json!("github/dark")),
    ]);
    let next = [(&external, None), (&manual_light, Some(Theme::Light))];
    let mut revision = 0;
    for (values, native) in next {
        settings::write(&file, values).unwrap();
        let (snapshot, native_changed, publish) = settings_snapshot(&session, settings::read(&file));
        assert!(publish && native_changed);
        assert_eq!(snapshot.values, *values);
        assert_eq!(snapshot.revision, revision + 1);
        revision = snapshot.revision;
        let live = session.settings.lock().unwrap();
        assert_eq!(live.appearance, native);
        for (slot, key) in live.look.iter().zip(LOOK_KEYS) {
            assert_eq!(slot.as_ref(), values.get(key));
        }
    }

    std::fs::write(&file, "{broken").unwrap();
    let (broken, native, publish) = settings_snapshot(&session, settings::read(&file));
    assert!(publish && native);
    assert!(broken.values.is_empty() && broken.problem.is_some());
    assert_eq!(broken.revision, revision + 1);
    assert_eq!(session.settings.lock().unwrap().appearance, None);
    let (still_broken, native, publish) = settings_snapshot(&session, settings::read(&file));
    assert!(!publish && !native);
    assert_eq!(still_broken.revision, broken.revision);
    settings::write(&file, &manual_light).unwrap();
    let (repaired, native, publish) = settings_snapshot(&session, settings::read(&file));
    assert!(publish && native);
    assert_eq!(repaired.revision, broken.revision + 1);
    assert_eq!(repaired.values, manual_light);
    assert!(repaired.problem.is_none());

    let (reset, native) = record_replacement(&session, PreparedSettings::new(settings::Settings::new()), true);
    assert!(native);
    assert!(reset.revision > repaired.revision);
    assert!(reset.values.is_empty() && reset.problem.is_none());
    let live = session.settings.lock().unwrap();
    assert_eq!(live.appearance, None);
    assert!(live.look.iter().all(Option::is_none));
    assert!(live.problem.is_none());
    drop(live);

    // Repairing to default settings also clears the banner when the look stays the same.
    std::fs::write(&file, "{broken").unwrap();
    let (broken, native, publish) = settings_snapshot(&session, settings::read(&file));
    assert!(!native && publish);
    std::fs::write(&file, "{}").unwrap();
    let (repaired, native, publish) = settings_snapshot(&session, settings::read(&file));
    assert!(!native && publish);
    assert!(repaired.problem.is_none());
    assert_eq!(repaired.revision, broken.revision + 1);
}

/// Publish the full file because windows may have seen different settings before a repair.
fn settings_replaced(app: &AppHandle, session: &Session, before: Option<&settings::Settings>, after: PreparedSettings) {
    let built = crate::updates::Channel::built();
    crate::updates::channel_changed(
        app,
        before.map_or(built, |values| crate::updates::Channel::configured(values, built)),
        crate::updates::Channel::configured(&after.values, built),
    );
    let (snapshot, appearance_changed) = record_replacement(session, after, before.is_none());
    apply_settings(app, session, &snapshot.values, appearance_changed);
    let _ = app.emit("settings-replaced", &snapshot);
    if preview::invalidated(session, &snapshot.values) {
        preview::finish(app, session);
    }
}

/// Where the old settings go when they are put back to the defaults.
fn settings_backup(file: &Path) -> PathBuf {
    file.with_file_name("settings.backup.json")
}

/// Rename `from` over `to` without removing the destination before the write succeeds.
fn move_file(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::rename(from, to)?;
    settings::invalidate(from);
    settings::invalidate(to);
    Ok(())
}

#[derive(Serialize)]
pub(crate) struct SettingsLocation {
    /// settings.json and its backup as typed in a shell, with `~` for the home folder.
    file: String,
    backup: String,
    folder: String,
}

#[tauri::command]
pub(crate) fn settings_location(app: AppHandle) -> CommandResult<SettingsLocation> {
    let file = settings_file(&app)?;
    let home = app.path().home_dir().ok();
    let shown = |path: &Path| match home.as_deref().and_then(|home| path.strip_prefix(home).ok()) {
        Some(rest) if rest.as_os_str().is_empty() => "~".into(),
        Some(rest) => format!("~/{}", rest.display()),
        None => path.display().to_string(),
    };
    Ok(SettingsLocation {
        file: shown(&file),
        backup: shown(&settings_backup(&file)),
        folder: shown(file.parent().expect("settings folder")),
    })
}

/// Put every Oxbow setting back to its default. settings.json moves aside to
/// settings.backup.json, so the old values can come back; Git's own settings are not touched.
#[tauri::command]
pub(crate) async fn restore_default_settings(app: AppHandle, session: State<'_, Session>) -> CommandResult<()> {
    let _writes = session.settings_writes.lock().await;
    let _guard = themes::install::write_guard(&app).await?;
    let file = settings_file(&app)?;
    let before = {
        let file = file.clone();
        tokio::task::spawn_blocking(move || settings::read(&file).ok())
            .await
            .map_err(|err| err.to_string())?
    };
    tab_settings::persist(&app, &session, true, move || {
        Ok(move || match move_file(&file, &settings_backup(&file)) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            result => result.map_err(|err| err.to_string()),
        })
    })
    .await?;
    settings_replaced(
        &app,
        &session,
        before.as_ref(),
        PreparedSettings::new(settings::Settings::new()),
    );
    preview::finish(&app, &session);
    Ok(())
}

fn read_settings_backup(backup: &Path) -> CommandResult<(String, PreparedSettings)> {
    let text = settings::read_limited(backup, settings::MAX_SETTINGS)
        .map_err(|_| "There is no copy of the old settings.".to_owned())?;
    let after = validated_settings_text(&text)?;
    Ok((text, after))
}

/// Bring back the settings that Restore Defaults moved aside.
#[tauri::command]
pub(crate) async fn restore_settings_backup(app: AppHandle, session: State<'_, Session>) -> CommandResult<()> {
    let _writes = session.settings_writes.lock().await;
    let _guard = themes::install::write_guard(&app).await?;
    let file = settings_file(&app)?;
    let backup = settings_backup(&file);
    let (file, backup, before, text, after) = tokio::task::spawn_blocking(move || {
        let (text, after) = read_settings_backup(&backup)?;
        let before = settings::read(&file).ok();
        Ok::<_, String>((file, backup, before, text, after))
    })
    .await
    .map_err(|err| err.to_string())??;
    tab_settings::persist(&app, &session, tab_settings::enabled(&after.values), move || {
        if settings::read_limited(&backup, settings::MAX_SETTINGS).as_deref().ok() != Some(text.as_str()) {
            return Err("The settings backup changed on disk. Try again.".into());
        }
        Ok(move || move_file(&backup, &file).map_err(|err| err.to_string()))
    })
    .await?;
    settings_replaced(&app, &session, before.as_ref(), after);
    preview::finish(&app, &session);
    Ok(())
}

/// Open the settings folder, including before any settings have been saved.
#[tauri::command]
pub(crate) fn reveal_settings(app: AppHandle) -> CommandResult<()> {
    let file = settings_file(&app)?;
    let folder = file.parent().expect("settings folder");
    std::fs::create_dir_all(folder).map_err(|err| err.to_string())?;
    open_in::open_folder(folder)
}

#[cfg(test)]
#[test]
fn legacy_theme_pair_is_read_as_three_independent_selections() {
    use serde_json::json;

    let old = settings::Settings::from_iter([
        ("oxbow.theme".into(), json!("ayu")),
        ("oxbow.appearance".into(), json!("light")),
    ]);
    let (snapshot, _, _) = settings_snapshot(&Session::default(), Ok(old));
    assert_eq!(snapshot.values["oxbow.theme.detectSystem"], false);
    assert_eq!(snapshot.values["oxbow.theme.manual"], "ayu/light");
    assert_eq!(snapshot.values["oxbow.theme.light"], "ayu/light");
    assert_eq!(snapshot.values["oxbow.theme.dark"], "ayu/dark");
}

#[cfg(test)]
#[test]
fn removed_legacy_variant_falls_back_to_light_and_keeps_the_other_slot() {
    use serde_json::json;

    let old = settings::Settings::from_iter([
        ("oxbow.theme".into(), json!("gruvbox")),
        ("oxbow.appearance".into(), json!("light")),
    ]);
    let values = migrate_theme_settings(old);
    assert_eq!(values[DETECT_SYSTEM], false);
    assert_eq!(values[MANUAL_THEME], DEFAULT_LIGHT_THEME);
    assert!(!values.contains_key(LIGHT_THEME));
    assert_eq!(values[DARK_THEME], "gruvbox/dark");
    assert_eq!(appearance(&values), Some(Theme::Light));
}

#[cfg(test)]
#[test]
fn retired_themes_migrate_by_variant_without_rewriting_settings() {
    use serde_json::json;

    let dir = oxbow_core::cli::private_temp_folder("oxbow-retired-theme-").unwrap();
    let file = dir.path().join("settings.json");
    for (mode, expected) in [("light", Theme::Light), ("dark", Theme::Dark)] {
        let original = json!({"oxbow.theme":"estuary", "oxbow.appearance":mode}).to_string();
        std::fs::write(&file, &original).unwrap();
        let (snapshot, _, _) = settings_snapshot(&Session::default(), settings::read(&file));
        let values = snapshot.values;
        assert_eq!(appearance(&values), Some(expected));
        assert_eq!(
            values.get(MANUAL_THEME),
            (mode == "light").then_some(&json!(DEFAULT_LIGHT_THEME))
        );
        assert!(!values.contains_key(LIGHT_THEME) && !values.contains_key(DARK_THEME));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), original);
    }

    let original = r#"{"oxbow.theme.detectSystem":false,"oxbow.theme.manual":"estuary/light",
        "oxbow.theme.light":"estuary/dark","oxbow.theme.dark":"estuary/light"}"#;
    std::fs::write(&file, original).unwrap();
    let (snapshot, _, _) = settings_snapshot(&Session::default(), settings::read(&file));
    assert_eq!(snapshot.values[MANUAL_THEME], DEFAULT_LIGHT_THEME);
    assert_eq!(snapshot.values[LIGHT_THEME], DEFAULT_DARK_THEME);
    assert_eq!(snapshot.values[DARK_THEME], DEFAULT_LIGHT_THEME);
    assert_eq!(appearance(&snapshot.values), Some(Theme::Light));
    assert_eq!(std::fs::read_to_string(&file).unwrap(), original);

    let mixed = json!({
        "oxbow.theme": "ayu", "oxbow.appearance": "light",
        "oxbow.theme.manual": "estuary/dark", "oxbow.theme.light": "estuary/light",
        "oxbow.theme.dark": "user/missing/estuary/light", "other": "estuary/dark"
    });
    let values = migrate_theme_settings(mixed.as_object().unwrap().clone());
    assert_eq!(appearance(&values), Some(Theme::Dark));
    assert!(!values.contains_key(MANUAL_THEME) && !values.contains_key(LIGHT_THEME));
    assert_eq!(values[DARK_THEME], mixed[DARK_THEME]);
    assert_eq!(values["other"], mixed["other"]);
}

#[cfg(test)]
#[test]
fn theme_settings_accept_null_and_omit_their_own_default_ids() {
    use serde_json::json;

    let catalog = themes::ThemeCatalog::default();
    for key in LOOK_KEYS {
        assert_eq!(validate_setting(&catalog, key, Value::Null).unwrap(), Value::Null);
        assert!(validate_setting(&catalog, key, json!("absent/dark")).is_err());
    }
    assert!(validate_setting(&catalog, DETECT_SYSTEM, json!(0)).is_err());
    assert_eq!(validate_setting(&catalog, DETECT_SYSTEM, json!(false)).unwrap(), false);
    assert_eq!(
        validate_setting(&catalog, DETECT_SYSTEM, json!(true)).unwrap(),
        Value::Null
    );
    assert_eq!(CODE_THEME_IDS.len(), 20);
    assert!(CODE_THEME_IDS.windows(2).all(|pair| pair[0] < pair[1]));
    for (key, default) in [
        (MANUAL_THEME, DEFAULT_DARK_THEME),
        (LIGHT_THEME, DEFAULT_LIGHT_THEME),
        (DARK_THEME, DEFAULT_DARK_THEME),
    ] {
        for removed in ["estuary/light", "estuary/dark"] {
            assert!(validate_setting(&catalog, key, json!(removed)).is_err());
        }
        for &id in CODE_THEME_IDS {
            let expected = if id == default { Value::Null } else { json!(id) };
            assert_eq!(
                validate_setting(&catalog, key, json!(id)).unwrap(),
                expected,
                "{key} = {id}"
            );
        }
        assert!(validate_setting(&catalog, key, json!(true)).is_err());
    }
}

#[cfg(test)]
#[test]
fn unchanged_external_tab_settings_still_require_a_mode_transition() {
    let dir = oxbow_core::cli::private_temp_folder("oxbow-tabs-sync-").unwrap();
    let file = dir.path().join("settings.json");
    let session = Session::default();
    for enabled in [false, true] {
        let external = format!(r#"{{ "oxbow.windows.repositoryTabs": {enabled}, "other": 1 }}"#);
        std::fs::write(&file, &external).unwrap();
        let edit = prepare_setting_change(&file, tab_settings::KEY, |_| Ok(enabled.into())).unwrap();
        let requested = pending_tab_mode(&session, &edit).unwrap();
        assert_eq!(requested, enabled);
        check_change_base(&file, edit.base.as_deref()).unwrap();
        session
            .commit_tab_mode(requested, &Default::default(), &[], || Ok(()))
            .unwrap();
        assert_eq!(pending_tab_mode(&session, &edit), None);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), external);
        std::fs::write(&file, "{}").unwrap();
        assert!(check_change_base(&file, edit.base.as_deref()).is_err());
    }
}

#[cfg(test)]
#[test]
fn theme_edit_skips_noop_writes_and_notifies_windows_of_external_look() {
    use serde_json::json;

    let dir = oxbow_core::cli::private_temp_folder("oxbow-theme-edit-").unwrap();
    let file = dir.path().join("settings.json");
    let next = dir.path().join("settings.json.new");
    let session = Session::default();
    let external = r#"{ "oxbow.theme.detectSystem": false, "oxbow.theme.manual": "github/light",
                        "oxbow.theme.dark": "ayu/dark", "external": {"keep": null} }"#;
    std::fs::write(&file, external).unwrap();
    std::fs::create_dir(&next).unwrap();

    let change = prepare_setting_change(&file, DARK_THEME, |_| Ok(json!("ayu/dark"))).unwrap();
    assert!(change.unchanged && change.previous_channel.is_none());
    let (snapshot, native, publish) = settings_snapshot(&session, Ok(change.prepared.values));
    assert!(publish && native);
    assert_eq!(snapshot.revision, 1);
    assert_eq!(snapshot.values[MANUAL_THEME], "github/light");
    assert_eq!(appearance(&snapshot.values), Some(Theme::Light));
    let repeated = prepare_setting_change(&file, DARK_THEME, |_| Ok(json!("ayu/dark"))).unwrap();
    let (same, native, publish) = settings_snapshot(&session, Ok(repeated.prepared.values));
    assert!(!publish && !native);
    assert_eq!(same.revision, snapshot.revision);
    assert!(prepare_setting_change(&file, MANUAL_THEME, |_| Ok(json!("ayu/dark"))).is_err());
    assert_eq!(session.settings.lock().unwrap().revision, snapshot.revision);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), external);
    std::fs::remove_dir(&next).unwrap();

    let mut latest = settings::read(&file).unwrap();
    latest.insert(LIGHT_THEME.into(), json!("ayu/light"));
    settings::write(&file, &latest).unwrap();
    let editor_base = settings::read_text(&file).unwrap();
    let change = prepare_setting_change(&file, MANUAL_THEME, |_| {
        validate_setting(
            &themes::ThemeCatalog::default(),
            MANUAL_THEME,
            json!(DEFAULT_DARK_THEME),
        )
    })
    .unwrap();
    assert!(!change.unchanged && change.value.is_null());
    latest.remove(MANUAL_THEME);
    assert_eq!(settings::read(&file).unwrap(), latest);
    assert_eq!(change.prepared.values, latest);
    assert!(!next.exists());
    assert!(settings::check_text_base(&file, editor_base.as_deref()).is_err());
    let (revision, native, replace, _) = record_settings_changes(&session, &change.prepared, |key| key == MANUAL_THEME);
    assert_eq!(revision, snapshot.revision + 1);
    assert!(native && replace);
    assert_eq!(appearance(&change.prepared.values), Some(Theme::Dark));

    // Publishing a non-theme setting does not replace the rest of the window's settings.
    let edit = prepare_setting_change(&file, "external", |_| Ok(json!(false))).unwrap();
    assert!(edit.previous_channel.is_some());
    let (next_revision, native, replace, _) =
        record_settings_changes(&session, &edit.prepared, |key| key == "external");
    assert_eq!(next_revision, revision + 1);
    assert!(!native && !replace);

    std::fs::write(&file, "{broken").unwrap();
    assert!(prepare_setting_change(&file, MANUAL_THEME, |_| Ok(json!("ayu/light"))).is_err());
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "{broken");
}

#[cfg(test)]
#[test]
fn legacy_default_only_is_removed_on_the_next_effective_save() {
    use serde_json::json;

    let dir = oxbow_core::cli::private_temp_folder("oxbow-legacy-default-").unwrap();
    let file = dir.path().join("settings.json");
    let original = r#"{ "oxbow.theme": "oxbow" }"#;
    std::fs::write(&file, original).unwrap();
    let session = Session::default();
    let (snapshot, _, publish) = settings_snapshot(&session, settings::read(&file));
    assert!(!publish && snapshot.values.is_empty());
    let unchanged = prepare_setting_change(&file, MANUAL_THEME, |_| Ok(Value::Null)).unwrap();
    assert!(unchanged.unchanged);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), original);

    prepare_setting_change(&file, DETECT_SYSTEM, |_| Ok(json!(false))).unwrap();
    assert_eq!(
        settings::read(&file).unwrap(),
        settings::Settings::from_iter([(DETECT_SYSTEM.into(), json!(false))])
    );
    std::fs::write(&file, original).unwrap();
    let keys = RESET_GROUPS[1].iter().map(|key| (*key).to_owned()).collect::<Vec<_>>();
    assert!(reset_group_file(&file, &keys).unwrap().values.is_empty());
    assert!(settings::read(&file).unwrap().is_empty());
}

#[cfg(test)]
mod installed_themes {
    use super::*;
    use serde_json::json;

    const ID: &str = "user/p1/soft/light";

    fn fixture(root: &Path) -> themes::ThemeCatalog {
        let path = root.join("themes/packages/p1/r1");
        std::fs::create_dir_all(&path).unwrap();
        let entry = json!({"id":ID,"packageId":"p1","variantId":"soft","look":"light","revision":"r1",
            "source":"file","name":"Soft","highContrast":false});
        std::fs::write(
            root.join("themes/index.json"),
            json!({"version":1,"generation":2,"installed":[entry]}).to_string(),
        )
        .unwrap();
        std::fs::write(
            path.join("soft.json"),
            json!({"colors":{"editor.background":"#FEDCAA"},
            "syntax":{"settings":[],"brackets":[]}})
            .to_string(),
        )
        .unwrap();
        themes::ThemeCatalog::read(root).unwrap()
    }

    #[test]
    fn installed_id_can_be_saved_and_warmed() {
        let dir = oxbow_core::cli::private_temp_folder("oxbow-theme-").unwrap();
        let file = dir.path().join("settings.json");
        let catalog = fixture(dir.path());
        let session = Session::default();
        *session.focused.lock().unwrap() = Some("repo-2".into());
        *session.themes.lock().unwrap() = catalog.clone();
        let change = prepare_setting_change(&file, DARK_THEME, |prev| {
            validate_theme_change(&catalog, &file, DARK_THEME, json!(ID), prev)
        })
        .unwrap();
        assert_eq!(change.prepared.values[DARK_THEME], ID);
        assert_eq!(settings::read(&file).unwrap()[DARK_THEME], ID);
        assert_eq!(
            code_theme_warmup_target("settings", ID, &session).as_deref(),
            Some("repo-2")
        );
        let manual =
            settings::Settings::from_iter([(MANUAL_THEME.into(), json!(ID)), (DETECT_SYSTEM.into(), json!(false))]);
        let (snapshot, _, _) = settings_snapshot(&session, Ok(manual));
        assert_eq!(snapshot.theme_generation, 2);
        assert_eq!(appearance(&snapshot.values), Some(Theme::Light));
    }

    #[test]
    fn unknown_id_rejected_on_write() {
        let dir = oxbow_core::cli::private_temp_folder("oxbow-theme-").unwrap();
        let catalog = fixture(dir.path());
        assert!(validate_setting(&catalog, MANUAL_THEME, json!("user/p1/other/light")).is_err());
        let path = dir.path().join("themes/packages/p1/r1/soft.json");
        let file = dir.path().join("settings.json");
        for count in [509, 510] {
            let rules: Vec<_> = (0..count)
                .map(|i| json!({"scope":"keyword","settings":{"foreground":format!("#{i:06X}")}}))
                .collect();
            let payload =
                json!({"colors":{},"syntax":{"fg":"#123456","bg":"#654321","brackets":["#CDEFAB"],"settings":rules}});
            std::fs::write(&path, payload.to_string()).unwrap();
            let result = validate_theme_change(&catalog, &file, MANUAL_THEME, json!(ID), None);
            assert_eq!(result.is_ok(), count == 509);
            // An omitted foreground and a fully transparent background resolve to Light 2026.
            // Repeating either color in a scope must not count twice.
            let mut rules = rules;
            for color in DEFAULT_LIGHT_INKS {
                rules.push(json!({"scope":"keyword","settings":{"foreground":color}}));
            }
            let partial = json!({"colors":{},"syntax":{"bg":"#01020300","brackets":[],"settings":rules}});
            std::fs::write(&path, partial.to_string()).unwrap();
            let result = validate_theme_change(&catalog, &file, MANUAL_THEME, json!(ID), None);
            assert_eq!(result.is_ok(), count == 509);
        }
        std::fs::write(
            &path,
            r#"{"colors":{"foreground":"url(bad)"},"syntax":{"settings":[],"brackets":[]}}"#,
        )
        .unwrap();
        assert!(validate_theme_change(&catalog, &file, MANUAL_THEME, json!(ID), None).is_err());
        assert!(!file.exists());
    }

    #[test]
    fn missing_file_keeps_saved_id() {
        let dir = oxbow_core::cli::private_temp_folder("oxbow-theme-").unwrap();
        let catalog = fixture(dir.path());
        let file = dir.path().join("settings.json");
        std::fs::write(&file, json!({MANUAL_THEME:ID}).to_string()).unwrap();
        std::fs::remove_file(dir.path().join("themes/packages/p1/r1/soft.json")).unwrap();
        assert!(catalog.entry(ID).unwrap().payload(dir.path()).unwrap().is_none());
        let change = prepare_setting_change(&file, DETECT_SYSTEM, |_| Ok(json!(false))).unwrap();
        assert_eq!(appearance(&change.prepared.values), Some(Theme::Light));
        assert_eq!(settings::read(&file).unwrap()[MANUAL_THEME], ID);
    }

    #[test]
    fn later_snapshot_wins() {
        let dir = oxbow_core::cli::private_temp_folder("oxbow-theme-").unwrap();
        let mut current = fixture(dir.path());
        let mut next = themes::ThemeCatalog::default();
        next.generation = 3;
        assert!(current.update(next).unwrap());
        assert!(!current.update(fixture(dir.path())).unwrap());
        assert!(current.entry(ID).is_none());
    }
}
