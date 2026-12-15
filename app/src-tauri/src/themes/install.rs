//! Prepare an immutable package before publishing the two mutable files.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::Path;
use uuid::Uuid;

use super::source::{CandidatePackage, prepare_theme};
use super::store::{self, DATA_LIMIT, ThemeCatalog, ThemeEntry};
use crate::{CommandResult, settings};

pub(super) fn digest(data: &[u8]) -> String {
    hex(&Sha256::digest(data))
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut result = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        write!(result, "{b:02x}").unwrap();
    }
    result
}

pub(crate) struct Prepared {
    pub(super) package: CandidatePackage,
    pub(super) entries: Vec<ThemeEntry>,
}

impl Prepared {
    pub(crate) fn apply(
        &self,
        root: &Path,
        current: &ThemeCatalog,
        slot: &str,
        variant: &str,
        validate: impl FnOnce(settings::Settings) -> CommandResult<settings::Settings>,
    ) -> CommandResult<(ThemeCatalog, settings::Settings)> {
        let _guard = lock(root)?;
        let before = ThemeCatalog::read(root)?;
        if before.generation < current.generation || (before.generation == current.generation && before != *current) {
            return Err("Theme index changed on disk.".into());
        }
        let existing = self.duplicate(&before);
        if existing != self.duplicate(current) {
            return Err("The installed copy changed. Review it again.".into());
        }
        let file = root.join("settings.json");
        let raw = settings::read(&file)?;
        let (next, id) = if let Some(existing) = existing {
            let item = before
                .installed
                .iter()
                .find(|t| {
                    t.package_id == existing.package_id && (self.package.source == "file" || t.variant_id == variant)
                })
                .ok_or("Theme variant unavailable.")?;
            item.payload(root)?.ok_or("Theme file is missing.")?;
            (before.clone(), item.id.clone())
        } else {
            self.add(&before, variant)?
        };
        let mut values = validate(raw.clone())?;
        values.insert(slot.into(), id.into());
        if next != before {
            publish(root, self, &before, &next, &raw, &values, |_| Ok(()))?;
        } else if values != raw {
            replace_settings(&file, &raw, &values)?;
        }
        Ok((next, values))
    }

    pub(super) fn new(package: CandidatePackage) -> CommandResult<Self> {
        // Never hash the random package key, the local origin or HashMap iteration order.
        let mut entries = Vec::new();
        let mut hash = Sha256::new();
        let metadata = (
            &package.name,
            &package.display_name,
            &package.publisher,
            &package.version,
            &package.license,
        );
        let header = json(&metadata)?;
        if header.len() * package.variants.len() > DATA_LIMIT {
            return Err("Theme metadata exceeds 8 MiB.".into());
        }
        hash.update(b"oxbow-theme-v1");
        hash.update(header);
        hash.update(json(&(&package.license_text, &package.variants, &package.warnings))?);
        for variant in &package.variants {
            let payload = prepare_theme(&package, &variant.variant_id)?;
            payload.validate(variant.look)?;
            let bytes = json(payload)?;
            if bytes.len() > DATA_LIMIT {
                return Err("Theme data exceeds 8 MiB.".into());
            }
            let checksum = digest(bytes.as_bytes());
            hash.update(&checksum);
            entries.push(ThemeEntry {
                id: format!("user/{}/{}/{}", package.key, variant.variant_id, variant.look),
                package_id: package.key.clone(),
                variant_id: variant.variant_id.clone(),
                revision: String::new(),
                name: variant.name.clone(),
                look: variant.look.into(),
                high_contrast: variant.high_contrast,
                source: package.source.into(),
                package_name: Some(package.display_name.clone()),
                publisher: package.publisher.clone(),
                version: package.version.clone(),
                license: package.license.clone(),
                sample: Some(payload.sample()),
                digest: Some(checksum),
            });
        }
        let revision = hex(&hash.finalize());
        for entry in &mut entries {
            entry.revision.clone_from(&revision);
        }
        Ok(Self { package, entries })
    }

    pub(super) fn duplicate<'a>(&self, catalog: &'a ThemeCatalog) -> Option<&'a ThemeEntry> {
        let first = &self.entries[0];
        catalog.installed.iter().find(|t| {
            t.revision == first.revision
                || (first.source == "file"
                    && t.source == "file"
                    && first.digest == t.digest
                    && first.look == t.look
                    && first.high_contrast == t.high_contrast)
        })
    }

    fn add(&self, before: &ThemeCatalog, variant: &str) -> CommandResult<(ThemeCatalog, String)> {
        let entry = self
            .entries
            .iter()
            .find(|t| t.variant_id == variant)
            .ok_or("Theme variant unavailable.")?;
        if self.duplicate(before).is_some() {
            return Err("This package is already installed. Select it from Color Theme.".into());
        }
        let mut after = before.clone();
        after.generation += 1;
        after.installed.extend_from_slice(&self.entries);
        Ok((after, entry.id.clone()))
    }

    fn write_files(&self, dir: &Path) -> CommandResult<()> {
        for item in &self.entries {
            let payload = prepare_theme(&self.package, &item.variant_id)?;
            write_new(&dir.join(format!("{}.json", item.variant_id)), &json(payload)?)?;
        }
        if let Some(text) = &self.package.license_text {
            write_new(&dir.join("LICENSE.txt"), text)?;
        }
        Ok(())
    }
}

fn json(value: &impl Serialize) -> CommandResult<String> {
    serde_json::to_string(value).map_err(|e| e.to_string())
}

fn io(error: std::io::Error) -> String {
    format!("Cannot save theme data. {error}")
}

fn directory(path: &Path) -> CommandResult<std::path::PathBuf> {
    match fs::create_dir(path) {
        Err(err) if err.kind() != std::io::ErrorKind::AlreadyExists => return Err(io(err)),
        _ => (),
    }
    if !path.symlink_metadata().map_err(io)?.is_dir() {
        return Err("Invalid theme storage path.".into());
    }
    Ok(path.to_owned())
}

fn settings_text(values: &settings::Settings) -> CommandResult<String> {
    Ok(serde_json::to_string_pretty(values).map_err(|e| e.to_string())? + "\n")
}

fn replace_settings(path: &Path, before: &settings::Settings, after: &settings::Settings) -> CommandResult<()> {
    replace_checked(path, &settings_text(after)?, || check_settings(path, before))
}

fn check_settings(path: &Path, before: &settings::Settings) -> CommandResult<()> {
    if settings::read(path)? != *before {
        return Err("Settings changed on disk. Try again.".into());
    }
    Ok(())
}

fn write_new(path: &Path, text: &str) -> CommandResult<()> {
    let mut file = File::create_new(path).map_err(io)?;
    if let Err(error) = file.write_all(text.as_bytes()).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(path);
        return Err(io(error));
    }
    Ok(())
}

fn atomic(path: &Path, text: &str) -> CommandResult<()> {
    replace_checked(path, text, || Ok(()))
}

fn replace_checked(path: &Path, text: &str, check: impl FnOnce() -> CommandResult<()>) -> CommandResult<()> {
    let tmp = path.with_extension(format!("{}.new", Uuid::new_v4()));
    write_new(&tmp, text)?;
    let result = check().and_then(|_| fs::rename(&tmp, path).map_err(io));
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

fn open_lock(root: &Path) -> std::io::Result<File> {
    fs::create_dir_all(root)?;
    File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(root.join(".settings.lock"))
}

// Held until the caller has finished its settings read/modify/write. Process death releases it.
pub(crate) fn lock(root: &Path) -> CommandResult<File> {
    let file = open_lock(root).map_err(io)?;
    file.lock().map_err(io)?;
    recover(root)?;
    Ok(file)
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
enum Stage {
    Prepared,
    Indexed,
    Saved,
    Committed,
}

#[derive(Deserialize, Serialize)]
struct Journal {
    previous: ThemeCatalog,
    generation: u64,
    checksum: String,
    // Only the changed settings, never the rest of the user's file.
    before: settings::Settings,
    after: settings::Settings,
    stage: Stage,
    #[serde(default)]
    pending: Option<PendingRevision>,
    #[serde(default)]
    settings_tmp: Option<(String, String)>,
}

// Only files in an exclusively created package, with their prepared hashes.
#[derive(Deserialize, Serialize)]
struct PendingRevision {
    package: String,
    revision: String,
    variants: Vec<(String, String)>,
    license: Option<String>,
}

impl PendingRevision {
    fn new(prepared: &Prepared) -> Self {
        Self {
            package: prepared.package.key.clone(),
            revision: prepared.entries[0].revision.clone(),
            variants: prepared
                .entries
                .iter()
                .map(|entry| {
                    (
                        entry.variant_id.clone(),
                        entry.digest.clone().expect("prepared checksum"),
                    )
                })
                .collect(),
            license: prepared
                .package
                .license_text
                .as_ref()
                .map(|text| digest(text.as_bytes())),
        }
    }

    fn discard(&self, root: &Path) {
        let hash = |s: &str| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit());
        if Uuid::parse_str(&self.package).is_err() || !hash(&self.revision) {
            return;
        }
        let parent = root.join("themes/packages").join(&self.package);
        let dir = parent.join(&self.revision);
        if ![
            root.join("themes"),
            root.join("themes/packages"),
            parent.clone(),
            dir.clone(),
        ]
        .iter()
        .all(|p| p.symlink_metadata().is_ok_and(|m| m.is_dir()))
        {
            return;
        }
        for (variant, checksum) in &self.variants {
            if hash(variant) {
                discard_file(&dir, &format!("{variant}.json"), checksum);
            }
        }
        if let Some(checksum) = &self.license {
            discard_file(&dir, "LICENSE.txt", checksum);
        }
        let _ = fs::remove_dir(dir);
        let _ = fs::remove_dir(parent);
    }
}

fn discard_file(dir: &Path, name: &str, checksum: &str) {
    if let Ok(Some(bytes)) = store::read(dir, &[name])
        && digest(&bytes) == checksum
    {
        let _ = fs::remove_file(dir.join(name));
    }
}

fn recover(root: &Path) -> CommandResult<()> {
    let Some(bytes) = store::read(root, &["themes", "journal.json"])? else {
        return Ok(());
    };
    let journal: Journal = serde_json::from_slice(&bytes).map_err(|_| "Invalid theme journal.")?;
    let dir = root.join("themes");
    let tmp = journal
        .settings_tmp
        .as_ref()
        .filter(|(id, _)| Uuid::parse_str(id).is_ok())
        .map(|(id, checksum)| (format!("settings.{id}.new"), checksum));
    if journal.stage != Stage::Committed
        && let Some(index) = store::read(root, &["themes", "index.json"])?
        && digest(&index) == journal.checksum
        && journal.previous.generation.checked_add(1) == Some(journal.generation)
    {
        // Indexed is durable only after staging the settings. The atomic rename
        // consumes this unique file even if we die before recording Saved.
        let replaced = match (journal.stage, &tmp) {
            (Stage::Saved, _) => true,
            (Stage::Indexed, Some((name, _))) => !root.join(name).try_exists().map_err(io)?,
            _ => false,
        };
        if replaced {
            let file = root.join("settings.json");
            let before = settings::read(&file)?;
            let mut values = before.clone();
            for key in journal.before.keys().chain(journal.after.keys()) {
                if values.get(key) == journal.after.get(key) && values.get(key) != journal.before.get(key) {
                    if !matches!(
                        key.as_str(),
                        "oxbow.theme"
                            | "oxbow.theme.dark"
                            | "oxbow.theme.light"
                            | "oxbow.theme.detectSystem"
                            | "oxbow.theme.manual"
                            | "oxbow.appearance"
                    ) {
                        return Err("Invalid theme journal.".into());
                    }
                    if let Some(value) = journal.before.get(key) {
                        values.insert(key.clone(), value.clone());
                    } else {
                        values.remove(key);
                    }
                }
            }
            if before != values {
                replace_settings(&file, &before, &values)?;
            }
        }
        let index = dir.join("index.json");
        if journal.previous.generation == 0 {
            fs::remove_file(index).map_err(io)?;
        } else {
            atomic(&index, &journal.previous.encode()?)?;
        }
    }
    if journal.stage != Stage::Committed
        && let Some(pending) = &journal.pending
        && !journal
            .previous
            .installed
            .iter()
            .any(|e| e.package_id == pending.package)
        && ThemeCatalog::read(root)? == journal.previous
    {
        pending.discard(root);
    }
    if let Some((name, checksum)) = tmp {
        discard_file(root, &name, checksum);
    }
    fs::remove_file(dir.join("journal.json")).map_err(io)
}

fn publish(
    root: &Path,
    package: &Prepared,
    previous: &ThemeCatalog,
    next: &ThemeCatalog,
    before: &settings::Settings,
    after: &settings::Settings,
    mut checkpoint: impl FnMut(Stage) -> CommandResult<()>,
) -> CommandResult<()> {
    let dir = root.join("themes");
    let file = root.join("settings.json");
    let log = dir.join("journal.json");
    let index = next.encode()?;
    let delta = |a: &settings::Settings, b: &settings::Settings| {
        a.iter()
            .filter(|(k, v)| b.get(*k) != Some(*v))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    };
    let pending = PendingRevision::new(package);
    let text = settings_text(after)?;
    let id = Uuid::new_v4().to_string();
    let tmp = file.with_extension(format!("{id}.new"));
    let packages = directory(&dir)?.join("packages");
    let parent = directory(&packages)?.join(&pending.package);
    let revision = parent.join(&pending.revision);
    let mut journal = Journal {
        pending: Some(pending),
        settings_tmp: (before != after).then(|| (id, digest(text.as_bytes()))),
        previous: previous.clone(),
        generation: next.generation,
        checksum: digest(index.as_bytes()),
        before: delta(before, after),
        after: delta(after, before),
        stage: Stage::Prepared,
    };
    let mut stage = |stage| {
        journal.stage = stage;
        let data = json(&journal)?;
        if data.len() > DATA_LIMIT {
            return Err("Theme journal exceeds 8 MiB.".into());
        }
        atomic(&log, &data)?;
        checkpoint(stage)
    };
    fs::create_dir(&parent).map_err(io)?;
    let result = (|| {
        fs::create_dir(&revision).map_err(io)?;
        stage(Stage::Prepared)?;
        package.write_files(&revision)?;
        atomic(&dir.join("index.json"), &index)?;
        if before != after {
            write_new(&tmp, &text)?;
        }
        stage(Stage::Indexed)?;
        if before != after {
            check_settings(&file, before)?;
            fs::rename(&tmp, &file).map_err(io)?;
        }
        stage(Stage::Saved)?;
        stage(Stage::Committed)
    })();
    if result.is_err() {
        recover(root)?;
        // A failure before writing the first journal has only created empty directories.
        let _ = fs::remove_dir(revision);
        let _ = fs::remove_dir(parent);
    } else {
        let _ = fs::remove_file(log);
    }
    result
}

// A read-only profile with no writer must remain usable without creating files.
pub(crate) fn read_guard(root: &Path) -> CommandResult<Option<File>> {
    let path = root.join(".settings.lock");
    let guard = match open_lock(root) {
        Ok(file) => Some(file),
        Err(e) if matches!(e.kind(), ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem) => {
            match File::open(path) {
                Ok(file) => Some(file),
                Err(e) if e.kind() == ErrorKind::NotFound => None,
                Err(e) => return Err(io(e)),
            }
        }
        Err(e) => return Err(io(e)),
    };
    if let Some(file) = &guard {
        file.lock_shared().map_err(io)?;
    }
    if !root.join("themes/journal.json").exists() {
        return Ok(guard);
    }
    drop(guard);
    lock(root).map(Some)
}

pub(crate) fn startup(app: &tauri::AppHandle) {
    if let Ok(root) = super::root(app)
        && root.join("themes/journal.json").exists()
        && let Err(problem) = lock(&root)
    {
        eprintln!("Cannot recover theme installation. {problem}");
    }
}

pub(crate) async fn write_guard(app: &tauri::AppHandle) -> CommandResult<File> {
    let dir = super::root(app)?;
    tokio::task::spawn_blocking(move || lock(&dir))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::themes::source::{ThemeSource, inspect_theme_source};

    fn duo() -> Prepared {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/themes/duo");
        Prepared::new(inspect_theme_source(ThemeSource::Directory(&path)).unwrap()).unwrap()
    }

    fn install(root: &Path, package: &Prepared, stop: Option<Stage>) -> CommandResult<ThemeCatalog> {
        let _guard = lock(root)?;
        let before = ThemeCatalog::read(root)?;
        let (after, id) = package.add(&before, &package.entries[1].variant_id)?;
        let previous = settings::read(&root.join("settings.json"))?;
        let mut next = previous.clone();
        next.insert("oxbow.theme.dark".into(), id.into());
        publish(root, package, &before, &after, &previous, &next, |stage| {
            assert_ne!(stop, Some(stage), "simulated crash");
            Ok(())
        })?;
        Ok(after)
    }

    #[test]
    fn install_selects_second_variant() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let package = duo();
        let (catalog, _) = package
            .apply(
                dir.path(),
                &ThemeCatalog::default(),
                "oxbow.theme.dark",
                &package.entries[1].variant_id,
                Ok,
            )
            .unwrap();
        let sample = catalog.installed[1].sample.as_ref().unwrap();
        assert_eq!(sample[0].as_deref(), Some("#222233"));
        assert_eq!(catalog.installed[1].publisher.as_deref(), Some("sample"));
        let data = fs::read_to_string(dir.path().join("themes/index.json")).unwrap();
        assert!(!data.contains("syntax") && !data.contains("editor.background"));
        assert_eq!(catalog.installed.len(), 2);
        let selected = &catalog.installed[1];
        assert_eq!(selected.name, "Midnight Soft");
        assert_eq!(
            settings::read(&dir.path().join("settings.json")).unwrap()["oxbow.theme.dark"],
            selected.id
        );
    }

    #[test]
    fn restart_without_source() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let source = oxbow_core::cli::private_temp_folder("theme-source-").unwrap();
        let file = source.path().join("Snow.jsonc");
        fs::write(&file, include_str!("../../../tests/fixtures/themes/minimal.jsonc")).unwrap();
        let package = Prepared::new(
            inspect_theme_source(ThemeSource::File {
                path: &file,
                folder: None,
            })
            .unwrap(),
        )
        .unwrap();
        package
            .apply(
                dir.path(),
                &ThemeCatalog::default(),
                "oxbow.theme.dark",
                &package.entries[0].variant_id,
                Ok,
            )
            .unwrap();
        drop(source);
        drop(package);
        assert!(!file.exists());
        let catalog = ThemeCatalog::read(dir.path()).unwrap();
        assert_eq!(catalog.installed.len(), 1);
        for entry in catalog.installed {
            assert!(entry.payload(dir.path()).unwrap().is_some());
        }
    }

    #[test]
    fn only_theme_data_and_license_are_copied() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let source = oxbow_core::cli::private_temp_folder("theme-package-").unwrap();
        let root = source.path();
        fs::write(
            root.join("package.json"),
            r#"{"name":"demo","main":"never.js","contributes":{"themes":[{"path":"theme.json","uiTheme":"vs"}]}}"#,
        )
        .unwrap();
        fs::write(
            root.join("theme.json"),
            include_str!("../../../tests/fixtures/themes/minimal.jsonc"),
        )
        .unwrap();
        fs::write(root.join("LICENSE.md"), "Demo terms").unwrap();
        fs::write(root.join("never.js"), "not theme data").unwrap();
        let package = Prepared::new(inspect_theme_source(ThemeSource::Directory(root)).unwrap()).unwrap();
        let variant = &package.entries[0];
        let (catalog, _) = package
            .apply(
                dir.path(),
                &ThemeCatalog::default(),
                "oxbow.theme.manual",
                &variant.variant_id,
                Ok,
            )
            .unwrap();
        let revision = dir
            .path()
            .join("themes/packages")
            .join(&variant.package_id)
            .join(&variant.revision);
        assert_eq!(fs::read_to_string(revision.join("LICENSE.txt")).unwrap(), "Demo terms");
        assert_eq!(fs::read_dir(&revision).unwrap().count(), 2);
        let file = revision.join(format!("{}.json", variant.variant_id));
        fs::write(file, r#"{"colors":{},"syntax":{"brackets":[],"settings":[]}}"#).unwrap();
        assert!(catalog.installed[0].payload(dir.path()).is_err());
    }

    #[test]
    fn duplicate_import() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let first = install(dir.path(), &duo(), None).unwrap();
        let second = duo();
        assert!(second.duplicate(&first).is_some());
        let (next, settings) = second
            .apply(
                dir.path(),
                &first,
                "oxbow.theme.dark",
                &second.entries[0].variant_id,
                Ok,
            )
            .unwrap();
        assert_eq!(settings["oxbow.theme.dark"], first.installed[0].id);
        assert_eq!(next, first);
        assert_eq!(ThemeCatalog::read(dir.path()).unwrap(), first);
    }

    #[test]
    fn other_process_and_invalid_settings_do_not_lose_the_previous_package() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let root = dir.path();
        let current = install(root, &duo(), None).unwrap();
        let mut other = duo().package;
        other.version = Some("2.0".into());
        let second = Prepared::new(other).unwrap();
        let apply = || {
            second.apply(
                root,
                &ThemeCatalog::default(),
                "oxbow.theme.light",
                &second.entries[1].variant_id,
                Ok,
            )
        };
        let file = root.join("settings.json");
        let text = fs::read(&file).unwrap();
        fs::write(&file, "{broken").unwrap();
        assert!(apply().is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "{broken");
        assert_eq!(ThemeCatalog::read(root).unwrap(), current);
        fs::write(file, text).unwrap();
        let (next, values) = apply().unwrap();
        assert_eq!(next.generation, 2);
        assert_eq!(next.installed.len(), 4);
        assert_eq!(values["oxbow.theme.dark"], current.installed[1].id);
        assert_eq!(values["oxbow.theme.light"], second.entries[1].id);
    }

    #[test]
    fn failed_settings_write() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let root = dir.path();
        let before = ThemeCatalog::default();
        let package = duo();
        let (after, id) = package.add(&before, &package.entries[1].variant_id).unwrap();
        let mut next = settings::Settings::new();
        next.insert("oxbow.theme.dark".into(), id.into());
        assert!(
            publish(
                root,
                &package,
                &before,
                &after,
                &settings::Settings::new(),
                &next,
                |stage| {
                    if stage == Stage::Indexed {
                        Err("write failed".into())
                    } else {
                        Ok(())
                    }
                }
            )
            .is_err()
        );
        assert_eq!(ThemeCatalog::read(root).unwrap(), before);
        assert!(settings::read(&root.join("settings.json")).unwrap().is_empty());
        assert!(!root.join("themes/packages").join(&package.package.key).exists());
        install(root, &package, None).unwrap();
    }

    #[test]
    fn first_reader_excludes_a_writer_in_a_new_profile() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let root = dir.path().join("fresh");
        let reader = read_guard(&root).unwrap();
        let writer = open_lock(&root).unwrap();
        assert!(matches!(writer.try_lock(), Err(std::fs::TryLockError::WouldBlock)));
        assert_eq!(ThemeCatalog::read(&root).unwrap(), ThemeCatalog::default());
        drop(reader);
        writer.try_lock().unwrap();
    }

    #[test]
    fn indexed_recovery_only_undoes_migration_after_the_settings_rename() {
        for renamed in [false, true] {
            let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
            let root = dir.path();
            let file = root.join("settings.json");
            let previous = settings::Settings::from_iter([("oxbow.appearance".into(), "light".into())]);
            settings::write(&file, &previous).unwrap();
            let package = duo();
            let before = ThemeCatalog::default();
            let (after, id) = package.add(&before, &package.entries[1].variant_id).unwrap();
            let next = settings::Settings::from_iter([
                ("oxbow.theme.manual".into(), id.into()),
                ("oxbow.theme.detectSystem".into(), false.into()),
            ]);
            assert!(
                std::panic::catch_unwind(|| {
                    publish(root, &package, &before, &after, &previous, &next, |stage| {
                        assert_ne!(stage, Stage::Indexed, "simulated crash");
                        Ok(())
                    })
                })
                .is_err()
            );
            let journal: Journal =
                serde_json::from_slice(&fs::read(root.join("themes/journal.json")).unwrap()).unwrap();
            let tmp = file.with_extension(format!("{}.new", journal.settings_tmp.unwrap().0));
            let expected = if renamed {
                fs::rename(&tmp, &file).unwrap();
                assert_eq!(settings::read(&file).unwrap(), next);
                previous
            } else {
                let external = settings::Settings::from_iter([
                    ("oxbow.theme.manual".into(), "github/dark".into()),
                    ("oxbow.theme.detectSystem".into(), false.into()),
                ]);
                settings::write(&file, &external).unwrap();
                external
            };
            for _ in 0..2 {
                let _guard = read_guard(root).unwrap();
                assert_eq!(settings::read(&file).unwrap(), expected);
                assert_eq!(ThemeCatalog::read(root).unwrap(), before);
                assert!(!tmp.exists());
            }
        }
    }

    #[test]
    fn invalid_slot_creates_no_revision_and_recovery_only_discards_unchanged_files() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let root = dir.path();
        let mut source = duo().package;
        source.license_text = Some("sample terms".into());
        let package = Prepared::new(source).unwrap();
        let entry = &package.entries[0];
        let revision = root
            .join("themes/packages")
            .join(&entry.package_id)
            .join(&entry.revision);
        assert!(
            package
                .apply(
                    root,
                    &ThemeCatalog::default(),
                    "oxbow.theme.dark",
                    &entry.variant_id,
                    |_| Err("expired".into())
                )
                .is_err()
        );
        assert!(!revision.exists());
        assert!(std::panic::catch_unwind(|| install(root, &package, Some(Stage::Indexed))).is_err());
        let edited = revision.join(format!("{}.json", entry.variant_id));
        let extra = revision.join("keep.txt");
        fs::write(&edited, "external change").unwrap();
        fs::write(&extra, "external file").unwrap();
        for _ in 0..2 {
            let _guard = lock(root).unwrap();
            assert_eq!(fs::read_to_string(&edited).unwrap(), "external change");
            assert_eq!(fs::read_to_string(&extra).unwrap(), "external file");
            assert_eq!(fs::read_dir(&revision).unwrap().count(), 2);
        }
    }

    #[test]
    fn rollback_respects_a_newer_selection_and_restores_the_old_index() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let root = dir.path();
        let first = install(root, &duo(), None).unwrap();
        let mut source = duo().package;
        source.version = Some("2.0".into());
        let next = Prepared::new(source).unwrap();
        assert!(std::panic::catch_unwind(|| install(root, &next, Some(Stage::Saved))).is_err());
        let file = root.join("settings.json");
        let mut external = settings::read(&file).unwrap();
        external.insert("oxbow.theme.dark".into(), "github/dark".into());
        settings::write(&file, &external).unwrap();
        for _ in 0..2 {
            let _guard = read_guard(root).unwrap();
            assert_eq!(ThemeCatalog::read(root).unwrap(), first);
            assert!(first.installed[0].payload(root).unwrap().is_some());
            assert!(!root.join("themes/packages").join(&next.package.key).exists());
            assert_eq!(settings::read(&file).unwrap(), external);
        }
    }

    #[test]
    fn restart_twice_at_every_stage_preserves_other_edits() {
        for stage in [Stage::Prepared, Stage::Indexed, Stage::Saved, Stage::Committed] {
            let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
            let root = dir.path();
            let file = root.join("settings.json");
            let package = duo();
            assert!(std::panic::catch_unwind(|| install(root, &package, Some(stage))).is_err());
            let mut external = settings::read(&file).unwrap();
            external.insert("other".into(), true.into());
            settings::write(&file, &external).unwrap();
            for _ in 0..2 {
                let _guard = lock(root).unwrap();
                let catalog = ThemeCatalog::read(root).unwrap();
                let values = settings::read(&file).unwrap();
                assert_eq!(catalog.generation, u64::from(stage == Stage::Committed));
                assert_eq!(
                    root.join("themes/packages").join(&package.package.key).exists(),
                    stage == Stage::Committed
                );
                assert_eq!(values.contains_key("oxbow.theme.dark"), stage == Stage::Committed);
                assert_eq!(values["other"], true);
            }
        }
    }
}
