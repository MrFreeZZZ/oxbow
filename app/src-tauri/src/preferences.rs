//! settings.json's keys: reading them, changing one, applying them to the app, and the
//! Settings window, with the file edited by hand and its backups.

use std::path::{Path, PathBuf};

use oxbow_core::DiffOptions;
use oxbow_core::config;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State, Theme, WebviewUrl, WebviewWindowBuilder};

use crate::session::{RepoRequest, Session};
use crate::turns::{DEFAULT_FETCH_INTERVAL, MAX_FETCH_INTERVAL};
use crate::{CommandResult, open_in, settings, tab_settings};

const THEME_KEY: &str = "oxbow.theme";
const APPEARANCE_KEY: &str = "oxbow.appearance";

/// The last look shared with the windows, which can differ from an external edit on disk.
#[derive(Default)]
pub(crate) struct SettingsVersion {
    revision: u64,
    theme: Option<String>,
    appearance: Option<Theme>,
    refresh_look: bool,
    refresh_appearance: bool,
}

impl SettingsVersion {
    fn record(&mut self, key: &str, value: &Value) {
        match key {
            THEME_KEY if self.theme.as_deref() != value.as_str() => {
                self.theme = value.as_str().map(str::to_owned);
            }
            APPEARANCE_KEY => self.appearance = parse_appearance(Some(value)),
            _ => {}
        }
    }
}

pub(crate) fn initialize_look(session: &Session, settings: &settings::Settings) {
    let mut live = session.settings.lock().expect("session lock");
    live.record(THEME_KEY, settings.get(THEME_KEY).unwrap_or(&Value::Null));
    live.appearance = appearance(settings);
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
        .and_then(|file| settings::read(&file))
        .unwrap_or_default()
}

#[tauri::command]
pub(crate) fn get_setting(app: AppHandle, key: String) -> Option<Value> {
    read_settings(&app).remove(&key)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AllSettings {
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
    let loaded = tokio::task::spawn_blocking(move || settings_file(&app).and_then(|file| settings::read(&file)))
        .await
        .map_err(|err| err.to_string())?;
    Ok(settings_snapshot(&session, loaded))
}

fn settings_snapshot(session: &Session, loaded: CommandResult<settings::Settings>) -> AllSettings {
    let (values, problem) = match loaded {
        Ok(values) => (values, None),
        Err(problem) => (serde_json::Map::new(), Some(problem)),
    };
    let mut live = session.settings.lock().expect("session lock");
    // A window can adopt a disk snapshot without any settings event being published.
    if problem.is_some() {
        live.refresh_look = true;
    } else {
        let appearance_changed = live.appearance != appearance(&values);
        live.refresh_appearance |= appearance_changed;
        live.refresh_look |=
            appearance_changed || live.theme.as_deref() != values.get(THEME_KEY).and_then(Value::as_str);
    }
    AllSettings {
        revision: live.revision,
        values,
        problem,
    }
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
pub(crate) struct SettingChanged {
    key: String,
    value: Value,
    revision: u64,
}

fn read_for_write(file: &Path) -> CommandResult<settings::Settings> {
    settings::read(file)
        .map_err(|problem| format!("{problem} Oxbow doesn’t write over it until it is fixed in Edit in settings.json."))
}

fn record_settings_changes<'a>(
    session: &Session,
    changes: impl IntoIterator<Item = (&'a str, &'a Value)>,
) -> (u64, bool) {
    let mut live = session.settings.lock().expect("session lock");
    let previous_appearance = live.appearance;
    let mut refresh_appearance = false;
    for (key, value) in changes {
        live.record(key, value);
        if key == APPEARANCE_KEY {
            refresh_appearance |= std::mem::take(&mut live.refresh_appearance);
        }
    }
    live.revision += 1;
    (
        live.revision,
        refresh_appearance || previous_appearance != live.appearance,
    )
}

async fn persist_settings(
    app: &AppHandle,
    session: &Session,
    file: PathBuf,
    values: &settings::Settings,
) -> CommandResult<()> {
    let enabled = tab_settings::enabled(values);
    let values = values.clone();
    tab_settings::persist(app, session, enabled, move || {
        let mut staged = settings::stage_settings(&file, &values)?;
        Ok(move || staged.commit().map_err(settings::write_problem))
    })
    .await
}

/// Save a setting (`null` puts it back to its default) and tell every window. Returns the
/// number of the change. Nothing is written when settings.json can't be read, so the other
/// settings in it stay.
#[tauri::command]
pub(crate) async fn set_setting(
    app: AppHandle,
    session: State<'_, Session>,
    key: String,
    value: Value,
) -> CommandResult<u64> {
    let change = write_setting(&app, &session, key, |_| Ok(value)).await?;
    Ok(change.revision)
}

async fn write_setting(
    app: &AppHandle,
    session: &Session,
    key: String,
    edit: impl FnOnce(Option<&Value>) -> CommandResult<Value>,
) -> CommandResult<SettingChanged> {
    let _writes = session.settings_writes.lock().await;
    let file = settings_file(app)?;
    let (file, mut settings) = tokio::task::spawn_blocking(move || read_for_write(&file).map(|values| (file, values)))
        .await
        .map_err(|err| err.to_string())??;
    let value = edit(settings.get(&key))?;
    let previous_channel = crate::updates::Channel::configured(&settings, crate::updates::Channel::built());
    if value.is_null() {
        settings.remove(&key);
    } else {
        settings.insert(key.clone(), value.clone());
    }
    persist_settings(app, session, file, &settings).await?;
    crate::updates::channel_changed(
        app,
        previous_channel,
        crate::updates::Channel::configured(&settings, crate::updates::Channel::built()),
    );
    let (revision, appearance_changed) = record_settings_changes(session, [(key.as_str(), &value)]);
    apply_settings(app, session, &settings, appearance_changed);
    let change = SettingChanged { key, value, revision };
    // A window that misses this keeps showing the old value until it reloads; not an error.
    let _ = app.emit("settings-changed", &change);
    Ok(change)
}

#[derive(Clone, Serialize)]
pub(crate) struct SettingsBatchChanged {
    revision: u64,
    changes: CodeThemeChanges,
}

#[derive(Clone, Serialize)]
struct CodeThemeChanges {
    #[serde(rename = "oxbow.theme")]
    theme: Value,
    #[serde(rename = "oxbow.appearance")]
    appearance: Value,
}

include!(concat!(env!("OUT_DIR"), "/code_theme_ids.rs"));

#[tauri::command]
pub(crate) async fn set_code_theme(
    app: AppHandle,
    session: State<'_, Session>,
    theme_id: String,
    appearance: String,
) -> CommandResult<SettingsBatchChanged> {
    write_code_theme(
        &settings_file(&app)?,
        &session,
        theme_id,
        appearance,
        |change, native_appearance| {
            if let Some(theme) = native_appearance {
                apply_appearance(&app, Some(theme));
            }
            let _ = app.emit("settings-batch-changed", change);
        },
    )
    .await
}

async fn write_code_theme(
    file: &Path,
    session: &Session,
    theme_id: String,
    look: String,
    publish: impl FnOnce(&SettingsBatchChanged, Option<Theme>),
) -> CommandResult<SettingsBatchChanged> {
    if CODE_THEME_IDS.binary_search(&theme_id.as_str()).is_err() {
        return Err("Unknown code theme.".into());
    }
    let theme = match look.as_str() {
        "light" => Theme::Light,
        "dark" => Theme::Dark,
        _ => return Err("Choose Light or Dark for the code theme.".into()),
    };

    let _writes = session.settings_writes.lock().await;
    let file = file.to_owned();
    let (changes, written) = tokio::task::spawn_blocking(move || {
        let mut settings = read_for_write(&file)?;
        let previous_appearance = appearance(&settings);
        let old_id = settings.get(THEME_KEY);
        let default_theme = theme_id == DEFAULT_CODE_THEME_ID;
        let same_theme = if default_theme {
            old_id.is_none()
        } else {
            old_id.and_then(Value::as_str) == Some(theme_id.as_str())
        };
        let written = !same_theme || previous_appearance != Some(theme);
        if written {
            if default_theme {
                settings.remove(THEME_KEY);
            } else {
                settings.insert(THEME_KEY.into(), Value::String(theme_id));
            }
            settings.insert(APPEARANCE_KEY.into(), Value::String(look));
            settings::write(&file, &settings)?;
        }
        let changes = CodeThemeChanges {
            theme: settings.remove(THEME_KEY).unwrap_or(Value::Null),
            appearance: settings.remove(APPEARANCE_KEY).expect("explicit Appearance"),
        };
        Ok::<_, String>((changes, written))
    })
    .await
    .map_err(|err| err.to_string())??;

    let (revision, notify, native) = {
        let mut live = session.settings.lock().expect("session lock");
        let native = (live.appearance != Some(theme) || live.refresh_appearance).then_some(theme);
        let notify =
            written || native.is_some() || live.theme.as_deref() != changes.theme.as_str() || live.refresh_look;
        if notify {
            live.revision += 1;
            live.record(THEME_KEY, &changes.theme);
            live.appearance = Some(theme);
            live.refresh_look = false;
            live.refresh_appearance = false;
        }
        (live.revision, notify, native)
    };
    let change = SettingsBatchChanged { revision, changes };
    if notify {
        publish(&change, native);
    }
    Ok(change)
}

const RESET_GROUPS: &[&[&str]] = &[
    &[
        "oxbow.background.source",
        "oxbow.background.image",
        "oxbow.background.intensity",
    ],
    &["oxbow.theme", "oxbow.theme.textContrast", "oxbow.theme.variant"],
    &["oxbow.repositoryTabTags.styles", "oxbow.repositoryTabTags.colors"],
];

fn read_reset_group(file: &Path, keys: &[String]) -> CommandResult<settings::Settings> {
    if !RESET_GROUPS
        .iter()
        .any(|group| keys.len() == group.len() && group.iter().all(|member| keys.iter().any(|key| key == member)))
    {
        return Err("Unknown settings group.".into());
    }
    let mut settings = read_for_write(file)?;
    for key in keys {
        settings.remove(key);
    }
    Ok(settings)
}

#[derive(Clone, Serialize)]
struct SettingsGroupReset {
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
    let file = settings_file(&app)?;
    let (file, keys, settings) =
        tokio::task::spawn_blocking(move || read_reset_group(&file, &keys).map(|values| (file, keys, values)))
            .await
            .map_err(|err| err.to_string())??;
    persist_settings(&app, &session, file, &settings).await?;
    let (revision, appearance_changed) =
        record_settings_changes(&session, keys.iter().map(|key| (key.as_str(), &Value::Null)));
    apply_settings(&app, &session, &settings, appearance_changed);
    let _ = app.emit("settings-group-reset", SettingsGroupReset { keys, revision });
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
        "unknown": { "keep": true }
    })
    .as_object()
    .unwrap()
    .clone();
    settings::write(&file, &original).unwrap();
    assert!(read_reset_group(&file, &["oxbow.repositoryTabTags.assignments".into()]).is_err());
    let next = dir.join("settings.json.new");
    std::fs::create_dir(&next).unwrap();
    assert!(settings::write(&file, &read_reset_group(&file, &keys).unwrap()).is_err());
    assert_eq!(settings::read(&file).unwrap(), original);
    std::fs::remove_dir(next).unwrap();

    original.insert("oxbow.appearance".into(), json!("light"));
    original.insert("oxbow.theme".into(), json!("oxbow"));
    original.insert("oxbow.theme.variant".into(), json!("dark"));
    original.insert("oxbow.theme.textContrast".into(), json!(100));
    settings::write(&file, &original).unwrap();
    let reset = read_reset_group(&file, &keys).unwrap();
    for key in &keys {
        original.remove(key);
    }
    settings::write(&file, &reset).unwrap();
    assert_eq!(settings::read(&file).unwrap(), original);
    assert_eq!(read_reset_group(&file, &keys).unwrap(), original);

    let duplicate_keys = ["oxbow.theme", "oxbow.theme.textContrast", "oxbow.theme"].map(str::to_owned);
    assert_eq!(
        read_reset_group(&file, &duplicate_keys).unwrap_err(),
        "Unknown settings group."
    );
    let theme_keys = ["oxbow.theme.variant", "oxbow.theme", "oxbow.theme.textContrast"].map(str::to_owned);
    let reset = read_reset_group(&file, &theme_keys).unwrap();
    for key in theme_keys {
        original.remove(&key);
    }
    assert_eq!(reset, original);
    assert_eq!(reset.get("oxbow.appearance"), Some(&json!("light")));

    std::fs::write(&file, "{broken").unwrap();
    assert!(read_reset_group(&file, &keys).is_err());
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "{broken");
    std::fs::remove_dir_all(dir).unwrap();
}

#[cfg(test)]
#[test]
fn code_theme_publishes_an_external_pair_without_rewriting_it() {
    let dir = oxbow_core::cli::private_temp_folder("oxbow-external-theme-").unwrap();
    let file = dir.path().join("settings.json");
    let session = Session::default();
    tauri::async_runtime::block_on(async {
        write_code_theme(&file, &session, "github".into(), "dark".into(), |_, _| {})
            .await
            .unwrap();
        let external = r#"{ "oxbow.theme": "nightowl", "oxbow.appearance": "light", "other": true }"#;
        std::fs::write(&file, external).unwrap();
        std::fs::create_dir(dir.path().join("settings.json.new")).unwrap();
        let mut published = false;
        let refreshed = write_code_theme(&file, &session, "nightowl".into(), "light".into(), |change, native| {
            published = true;
            assert_eq!(native, Some(Theme::Light));
            assert_eq!(change.revision, 2);
        })
        .await
        .unwrap();
        assert!(published);
        assert_eq!(refreshed.revision, 2);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), external);

        std::fs::write(&file, "{broken").unwrap();
        let broken = settings_snapshot(&session, settings::read(&file));
        assert!(broken.problem.is_some());
        std::fs::write(&file, external).unwrap();
        assert!(settings_snapshot(&session, settings::read(&file)).problem.is_none());
        let mut published = false;
        write_code_theme(&file, &session, "nightowl".into(), "light".into(), |change, native| {
            published = true;
            assert_eq!(native, None);
            assert_eq!(change.revision, 3);
        })
        .await
        .unwrap();
        assert!(published);
        let repeated = write_code_theme(
            &file,
            &session,
            "nightowl".into(),
            "light".into(),
            |_, _| unreachable!(),
        )
        .await
        .unwrap();
        assert_eq!(repeated.revision, 3);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), external);

        // A window can load an external look even while the last broadcast is unchanged.
        std::fs::write(&file, r#"{ "oxbow.theme": "github", "oxbow.appearance": "dark" }"#).unwrap();
        let divergent = settings_snapshot(&session, settings::read(&file));
        assert_eq!(divergent.revision, 3);
        assert_eq!(divergent.values[THEME_KEY], "github");
        std::fs::write(&file, external).unwrap();
        let mut published = false;
        let reverted = write_code_theme(&file, &session, "nightowl".into(), "light".into(), |_, native| {
            published = true;
            assert_eq!(native, Some(Theme::Light));
        })
        .await
        .unwrap();
        assert!(published);
        assert_eq!(reverted.revision, 4);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), external);
    });
}

#[cfg(test)]
#[test]
fn code_theme_writes_the_latest_file_and_publishes_only_committed_pairs() {
    use std::future::Future;
    use std::task::{Context, Waker};

    use serde_json::json;

    let dir = oxbow_core::cli::private_temp_folder("oxbow-code-theme-").unwrap();
    let file = dir.path().join("settings.json");
    let session = Session::default();
    let mut original = settings::Settings::from_iter([
        ("oxbow.theme".into(), json!("github")),
        ("oxbow.appearance".into(), json!("light")),
        ("oxbow.theme.variant".into(), json!("auto")),
    ]);
    settings::write(&file, &original).unwrap();
    tauri::async_runtime::block_on(async {
        let writes = session.settings_writes.lock().await;
        let mut published = Vec::new();
        let change = {
            let mut save = std::pin::pin!(write_code_theme(
                &file,
                &session,
                "nightowl".into(),
                "dark".into(),
                |change, native| {
                    assert_eq!(session.settings.try_lock().unwrap().revision, 1);
                    assert_eq!(native, Some(Theme::Dark));
                    assert_eq!(settings::read(&file).unwrap()["oxbow.appearance"], "dark");
                    published.push(serde_json::to_value(change).unwrap());
                }
            ));
            assert!(save.as_mut().poll(&mut Context::from_waker(Waker::noop())).is_pending());
            original.insert("unknown".into(), json!({ "keep": true }));
            settings::write(&file, &original).unwrap();
            drop(writes);
            save.await.unwrap()
        };
        assert_eq!(
            published,
            [json!({
                "revision": 1,
                "changes": { "oxbow.theme": "nightowl", "oxbow.appearance": "dark" }
            })]
        );
        assert_eq!(serde_json::to_value(change).unwrap(), published[0]);
        original.insert("oxbow.theme".into(), json!("nightowl"));
        original.insert("oxbow.appearance".into(), json!("dark"));
        let saved = std::fs::read(&file).unwrap();
        assert_eq!(settings::read(&file).unwrap(), original);

        for (id, look) in [
            ("missing", "light"),
            ("dracula", "dark"),
            ("catppuccin", "dark"),
            ("oxbow", "light"),
            ("github", "system"),
        ] {
            assert!(
                write_code_theme(&file, &session, id.into(), look.into(), |_, _| unreachable!())
                    .await
                    .is_err()
            );
        }
        let next = dir.path().join("settings.json.new");
        std::fs::create_dir(&next).unwrap();
        let repeated = write_code_theme(&file, &session, "nightowl".into(), "dark".into(), |_, _| unreachable!())
            .await
            .unwrap();
        assert_eq!(serde_json::to_value(repeated).unwrap(), published[0]);
        assert!(
            write_code_theme(&file, &session, "github".into(), "light".into(), |_, _| unreachable!())
                .await
                .is_err()
        );
        assert_eq!(std::fs::read(&file).unwrap(), saved);
        assert_eq!(session.settings.lock().unwrap().revision, 1);
        std::fs::remove_dir(next).unwrap();

        let change = write_code_theme(&file, &session, "github".into(), "dark".into(), |_, native| {
            assert_eq!(native, None);
        })
        .await
        .unwrap();
        assert_eq!(change.revision, 2);

        let change = write_code_theme(&file, &session, "vscode-2026".into(), "light".into(), |_, native| {
            assert_eq!(native, Some(Theme::Light));
        })
        .await
        .unwrap();
        assert_eq!(
            serde_json::to_value(change).unwrap(),
            json!({
                "revision": 3,
                "changes": { "oxbow.theme": null, "oxbow.appearance": "light" }
            })
        );
        original.remove("oxbow.theme");
        original.insert("oxbow.appearance".into(), json!("light"));
        assert_eq!(settings::read(&file).unwrap(), original);

        assert_eq!(
            write_code_theme(
                &file,
                &session,
                "vscode-2026".into(),
                "light".into(),
                |_, _| unreachable!()
            )
            .await
            .unwrap()
            .revision,
            3
        );
        original.insert("oxbow.theme".into(), json!("oxbow"));
        settings::write(&file, &original).unwrap();
        let change = write_code_theme(&file, &session, "vscode-2026".into(), "light".into(), |_, native| {
            assert_eq!(native, None);
        })
        .await
        .unwrap();
        assert_eq!(change.revision, 4);
        assert!(!settings::read(&file).unwrap().contains_key("oxbow.theme"));

        original.remove("oxbow.theme");
        original.remove("oxbow.appearance");
        settings::write(&file, &original).unwrap();
        let change = write_code_theme(&file, &session, "vscode-2026".into(), "light".into(), |_, native| {
            assert_eq!(native, None);
        })
        .await
        .unwrap();
        assert_eq!(change.revision, 5);
        assert_eq!(settings::read(&file).unwrap()["oxbow.appearance"], "light");

        std::fs::write(&file, "{broken").unwrap();
        assert!(
            write_code_theme(&file, &session, "github".into(), "light".into(), |_, _| unreachable!())
                .await
                .is_err()
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{broken");
        assert_eq!(session.settings.lock().unwrap().revision, 5);
    });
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
    write_setting(&app, &session, setting.key().into(), |stored| {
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
        ignore_whitespace: settings
            .get("oxbow.diff.ignoreWhitespace")
            .and_then(Value::as_bool)
            .unwrap_or(defaults.ignore_whitespace),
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
    oxbow_core::set_secrets_check(
        settings
            .get("oxbow.commit.checkSecrets")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        &settings
            .get("oxbow.secrets.patterns")
            .and_then(|list| serde_json::from_value::<Vec<oxbow_core::SecretPattern>>(list.clone()).ok())
            .unwrap_or_default(),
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

/// `oxbow.appearance`: light, dark, or `None` to follow the system.
pub(crate) fn appearance(settings: &serde_json::Map<String, Value>) -> Option<Theme> {
    parse_appearance(settings.get(APPEARANCE_KEY))
}

fn parse_appearance(value: Option<&Value>) -> Option<Theme> {
    match value.and_then(Value::as_str) {
        Some("light") => Some(Theme::Light),
        Some("dark") => Some(Theme::Dark),
        _ => None,
    }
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

async fn initial_settings_appearance(file: PathBuf) -> CommandResult<Option<Theme>> {
    tokio::task::spawn_blocking(move || settings::read(&file).ok().and_then(|values| appearance(&values)))
        .await
        .map_err(|err| err.to_string())
}

#[cfg(test)]
#[test]
fn settings_window_reads_native_appearance_from_the_latest_file() {
    let dir = oxbow_core::cli::private_temp_folder("oxbow-settings-appearance-").unwrap();
    let file = dir.path().join("settings.json");
    let session = Session::default();
    let previous = settings::Settings::from_iter([(APPEARANCE_KEY.into(), Value::from("dark"))]);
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

/// Open the Settings window, or bring it to the front.
pub(crate) async fn show_settings_at(app: &AppHandle, section: Option<&str>) -> CommandResult<()> {
    const WIDTH: f64 = 940.0;
    const MIN_HEIGHT: f64 = 520.0;
    let section = section.filter(|section| {
        matches!(
            *section,
            "commands" | "updates" | "repository-tab-tags" | "repository-identity"
        )
    });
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
    let url = section.map_or_else(
        || "index.html#settings".to_owned(),
        |section| format!("index.html#settings/{section}"),
    );
    let version = format!("Version {} ({})", app.package_info().version, env!("OXBOW_COMMIT"));
    let version = serde_json::to_string(&version).map_err(|err| err.to_string())?;
    let builder = WebviewWindowBuilder::new(app, "settings", WebviewUrl::App(url.into()))
        .initialization_script(format!("window.__OXBOW_SETTINGS_VERSION__ = {version};"))
        .title("Settings")
        .inner_size(WIDTH, 720.0)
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

/// The monospaced font families installed on this computer, sorted, for Settings › Diff & Text.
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
pub(crate) fn settings_text(app: AppHandle) -> CommandResult<Option<String>> {
    settings::read_text(&settings_file(&app)?)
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
    let settings: serde_json::Map<String, Value> = serde_json::from_str(&text).map_err(|err| err.to_string())?;
    let styles = TabTagSetting::Styles;
    if let Some(value) = settings.get(styles.key())
        && !value.as_object().is_some_and(|entries| styles.valid_entries(entries))
    {
        return Err("Invalid repository tab tag.".into());
    }
    let _writes = session.settings_writes.lock().await;
    let file = settings_file(&app)?;
    let (file, base) = tokio::task::spawn_blocking(move || {
        settings::check_text_base(&file, base.as_deref())?;
        Ok::<_, String>((file, base))
    })
    .await
    .map_err(|err| err.to_string())??;
    let before = base.as_deref().map_or_else(
        || Some(settings::Settings::new()),
        |text| serde_json::from_str(text).ok(),
    );
    if !text.ends_with('\n') {
        text.push('\n');
    }
    let saved = text.clone();
    tab_settings::persist(&app, &session, tab_settings::enabled(&settings), move || {
        // A tab mode change may have waited for the windows while an external editor saved.
        let mut staged = settings::stage_edited_text(&file, base.as_deref(), &saved)?;
        Ok(move || staged.commit().map_err(settings::write_problem))
    })
    .await?;
    settings_replaced(&app, &session, before.as_ref(), settings);
    Ok(text)
}

fn record_replacement(session: &Session, values: settings::Settings, was_unreadable: bool) -> (AllSettings, bool) {
    let mut live = session.settings.lock().expect("session lock");
    let native = appearance(&values);
    let refresh = std::mem::take(&mut live.refresh_appearance);
    let appearance_changed = was_unreadable || refresh || live.appearance != native;
    live.appearance = native;
    live.record(THEME_KEY, values.get(THEME_KEY).unwrap_or(&Value::Null));
    live.refresh_look = false;
    live.revision += 1;
    (
        AllSettings {
            revision: live.revision,
            values,
            problem: None,
        },
        appearance_changed,
    )
}

#[cfg(test)]
#[test]
fn settings_replacement_reconciles_appearance_and_publishes_defaults_after_a_read_error() {
    let session = Session::default();
    let light = serde_json::json!("light");
    assert!(record_settings_changes(&session, [(APPEARANCE_KEY, &light)]).1);
    let external = settings::Settings::from_iter([
        (APPEARANCE_KEY.into(), serde_json::json!("dark")),
        (THEME_KEY.into(), serde_json::json!("github")),
    ]);
    settings_snapshot(&session, Ok(external.clone()));
    assert!(record_settings_changes(&session, [(APPEARANCE_KEY, &light)]).1);
    assert!(!record_settings_changes(&session, [(APPEARANCE_KEY, &light)]).1);

    let (snapshot, native) = record_replacement(&session, external.clone(), false);
    assert!(native);
    assert_eq!(snapshot.values, external);
    assert!(
        settings_snapshot(&session, Err("invalid JSON".into()))
            .problem
            .is_some()
    );
    let (reset, native) = record_replacement(&session, settings::Settings::new(), true);
    assert!(native);
    assert!(reset.revision > snapshot.revision);
    assert!(reset.values.is_empty() && reset.problem.is_none());
    let live = session.settings.lock().unwrap();
    assert_eq!(live.appearance, None);
    assert_eq!(live.theme, None);
    assert!(!live.refresh_appearance && !live.refresh_look);
}

/// Publish the full file because windows may have seen different settings before a repair.
fn settings_replaced(
    app: &AppHandle,
    session: &Session,
    before: Option<&settings::Settings>,
    after: settings::Settings,
) {
    let built = crate::updates::Channel::built();
    crate::updates::channel_changed(
        app,
        before.map_or(built, |values| crate::updates::Channel::configured(values, built)),
        crate::updates::Channel::configured(&after, built),
    );
    let (snapshot, appearance_changed) = record_replacement(session, after, before.is_none());
    apply_settings(app, session, &snapshot.values, appearance_changed);
    let _ = app.emit("settings-replaced", &snapshot);
}

/// Where the old settings go when they are put back to the defaults.
fn settings_backup(file: &Path) -> PathBuf {
    file.with_file_name("settings.backup.json")
}

/// Rename `from` over `to` without removing the destination before the write succeeds.
fn move_file(from: &Path, to: &Path) -> CommandResult<()> {
    std::fs::rename(from, to).map_err(|err| err.to_string())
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
    let file = settings_file(&app)?;
    let before = {
        let file = file.clone();
        tokio::task::spawn_blocking(move || settings::read(&file).ok())
            .await
            .map_err(|err| err.to_string())?
    };
    tab_settings::persist(&app, &session, true, move || {
        Ok(move || match std::fs::rename(&file, settings_backup(&file)) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            result => result.map_err(|err| err.to_string()),
        })
    })
    .await?;
    settings_replaced(&app, &session, before.as_ref(), settings::Settings::new());
    Ok(())
}

/// Bring back the settings that Restore Defaults moved aside.
#[tauri::command]
pub(crate) async fn restore_settings_backup(app: AppHandle, session: State<'_, Session>) -> CommandResult<()> {
    let _writes = session.settings_writes.lock().await;
    let file = settings_file(&app)?;
    let backup = settings_backup(&file);
    let (file, backup, before, text, after) = tokio::task::spawn_blocking(move || {
        let text = std::fs::read_to_string(&backup).map_err(|_| "There is no copy of the old settings.".to_owned())?;
        let after = serde_json::from_str(&text).map_err(|err| err.to_string())?;
        let before = settings::read(&file).ok();
        Ok::<_, String>((file, backup, before, text, after))
    })
    .await
    .map_err(|err| err.to_string())??;
    tab_settings::persist(&app, &session, tab_settings::enabled(&after), move || {
        if std::fs::read_to_string(&backup).as_deref().ok() != Some(text.as_str()) {
            return Err("The settings backup changed on disk. Try again.".into());
        }
        Ok(move || move_file(&backup, &file))
    })
    .await?;
    settings_replaced(&app, &session, before.as_ref(), after);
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
