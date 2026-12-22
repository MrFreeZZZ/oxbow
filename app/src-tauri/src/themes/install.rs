//! Prepare an immutable package before publishing the two mutable files.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;

use super::source::{CandidatePackage, prepare_theme};
use super::store::{self, DATA_LIMIT, ThemeCatalog, ThemeEntry};
use crate::{CommandResult, preferences, settings};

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
    pub(super) bytes: usize,
}

impl Prepared {
    pub(crate) fn apply(
        &self,
        root: &Path,
        current: &ThemeCatalog,
        slot: &str,
        variant: &str,
        validate: impl FnOnce(settings::Settings) -> CommandResult<settings::Settings>,
    ) -> CommandResult<(ThemeCatalog, preferences::PreparedSettings)> {
        let _guard = lock(root)?;
        let before = latest(root, current)?;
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
        let prepared = preferences::PreparedSettings::for_theme(values, &raw)?;
        let values = &prepared.values;
        if next != before {
            publish(root, Some(self), &before, &next, &raw, values, |_| Ok(()))?;
        } else if values != &raw {
            replace_settings(&file, &raw, values)?;
        }
        Ok((next, prepared))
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
        hash.update(&header);
        let details = json(&(&package.license_text, &package.variants, &package.warnings))?;
        let mut size = details.len() + header.len();
        hash.update(details);
        for variant in &package.variants {
            let payload = prepare_theme(&package, &variant.variant_id)?;
            payload.validate(variant.look)?;
            let bytes = json(payload)?;
            if bytes.len() > DATA_LIMIT {
                return Err("Theme data exceeds 8 MiB.".into());
            }
            size += bytes.len() + variant.path.len();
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
                extension_id: (package.source != "file").then(|| package.name.clone()),
                license_digest: package.license_text.as_ref().map(|text| digest(text.as_bytes())),
                sample: Some(payload.sample()),
                digest: Some(checksum),
            });
        }
        let revision = hex(&hash.finalize());
        for entry in &mut entries {
            entry.revision.clone_from(&revision);
        }
        size += json(&entries)?.len();
        Ok(Self {
            package,
            entries,
            bytes: size,
        })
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
        if self.duplicate(before).is_some()
            || (entry.source == "openvsx"
                && before.installed.iter().any(|old| {
                    old.source == entry.source
                        && old.publisher == entry.publisher
                        && old.extension_id == entry.extension_id
                }))
        {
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

#[derive(Clone, Debug, Serialize, PartialEq)]
pub(crate) struct Replacement {
    slot: &'static str,
    id: String,
    replacement: &'static str,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Plan {
    pub(crate) plan_id: String,
    previous: Vec<ThemeEntry>,
    entries: Vec<ThemeEntry>,
    removed: Vec<ThemeEntry>,
    added: Vec<ThemeEntry>,
    replacements: Vec<Replacement>,
    #[serde(skip)]
    generation: u64,
    #[serde(skip)]
    slots: settings::Settings,
}

pub(crate) enum Change {
    Conflict(Plan),
    Applied(ThemeCatalog, preferences::PreparedSettings, Option<String>),
}

fn latest(root: &Path, current: &ThemeCatalog) -> CommandResult<ThemeCatalog> {
    let before = ThemeCatalog::read(root)?;
    if before.generation < current.generation || (before.generation == current.generation && before != *current) {
        return Err("Theme index changed on disk.".into());
    }
    Ok(before)
}

impl Plan {
    pub(crate) fn is_removal(&self) -> bool {
        self.entries.is_empty()
    }

    pub(crate) fn read(
        root: &Path,
        current: &ThemeCatalog,
        package_id: &str,
        revision: &str,
        candidate: Option<&Prepared>,
    ) -> CommandResult<Self> {
        let _guard = read_guard(root)?;
        let catalog = latest(root, current)?;
        let values = settings::read(&root.join("settings.json"))?;
        let plan = Self::new(&catalog, &values, package_id, candidate)?;
        if plan.previous[0].revision != revision {
            return Err("The installed copy changed. Open Theme Details again.".into());
        }
        Ok(plan)
    }

    fn new(
        catalog: &ThemeCatalog,
        values: &settings::Settings,
        package_id: &str,
        candidate: Option<&Prepared>,
    ) -> CommandResult<Self> {
        // Built-ins have no storage key and can never be the target of an edit.
        let previous: Vec<_> = catalog
            .installed
            .iter()
            .filter(|e| e.package_id == package_id)
            .cloned()
            .collect();
        let old = previous.first().ok_or("Theme package is not installed.")?;
        if Uuid::parse_str(package_id).is_err() || old.revision == "builtin" {
            return Err("Invalid installed package.".into());
        }
        let mut entries = Vec::new();
        if let Some(package) = candidate {
            let new = &package.entries[0];
            if old.source != new.source
                || old.publisher != new.publisher
                || (old.source != "file"
                    && match &old.extension_id {
                        Some(id) => Some(id) != new.extension_id.as_ref(),
                        // Older local installations did not store the manifest ID.
                        None => old.package_name != new.package_name || old.source == "openvsx",
                    })
            {
                return Err("Choose a new copy of the same theme package.".into());
            }
            if old.revision == new.revision {
                return Err("This version is already installed.".into());
            }
            if old.source == "openvsx"
                && !super::openvsx::newer_stable(
                    old.version.as_deref().unwrap_or(""),
                    new.version.as_deref().unwrap_or(""),
                )?
            {
                return Err("Choose a newer stable release.".into());
            }
            if package.duplicate(catalog).is_some_and(|e| e.package_id != package_id) {
                return Err("That copy is already installed as another package.".into());
            }
            entries = package.entries.clone();
            for entry in &mut entries {
                entry.package_id = package_id.into();
                entry.id = format!("user/{package_id}/{}/{}", entry.variant_id, entry.look);
            }
        }
        let removed: Vec<_> = previous
            .iter()
            .filter(|e| !entries.iter().any(|n| n.id == e.id))
            .cloned()
            .collect();
        let added = entries
            .iter()
            .filter(|e| !previous.iter().any(|n| n.id == e.id))
            .cloned()
            .collect();
        let mut slots = settings::Settings::new();
        let mut replacements = Vec::new();
        let values = preferences::migrate_theme_settings(values.clone());
        for slot in preferences::LOOK_KEYS {
            let Some(value) = values.get(slot) else { continue };
            slots.insert(slot.into(), value.clone());
            if slot != preferences::DETECT_SYSTEM
                && let Some(entry) = removed.iter().find(|e| value == &e.id)
            {
                replacements.push(Replacement {
                    slot,
                    id: entry.id.clone(),
                    replacement: preferences::replacement_theme(slot, &entry.look),
                });
            }
        }
        Ok(Self {
            plan_id: Uuid::new_v4().to_string(),
            previous,
            entries,
            removed,
            added,
            replacements,
            generation: catalog.generation,
            slots,
        })
    }

    pub(crate) fn apply(
        self,
        root: &Path,
        current: &ThemeCatalog,
        mut candidate: Option<Prepared>,
        active: impl FnOnce() -> CommandResult<()>,
        trash: impl FnOnce(&Path) -> CommandResult<()>,
    ) -> CommandResult<Change> {
        let _guard = lock(root)?;
        let before = latest(root, current)?;
        let raw = settings::read(&root.join("settings.json"))?;
        let package_id = &self.previous[0].package_id;
        let fresh = Self::new(&before, &raw, package_id, candidate.as_ref())?;
        if self.entries != fresh.entries {
            return Err("The theme source changed. Review it again.".into());
        }
        active()?;
        if self.generation != fresh.generation || self.slots != fresh.slots || self.previous != fresh.previous {
            return Ok(Change::Conflict(fresh));
        }
        let mut next = before.clone();
        next.generation += 1;
        next.installed.retain(|e| e.package_id != *package_id);
        if let Some(package) = &mut candidate {
            package.package.key.clone_from(package_id);
            package.entries = self.entries;
            next.installed.extend_from_slice(&package.entries);
        }
        let mut values = raw.clone();
        if !self.replacements.is_empty() {
            values = preferences::migrate_theme_settings(values);
            for item in self.replacements {
                if item.replacement == preferences::theme_default(item.slot) {
                    values.remove(item.slot);
                } else {
                    values.insert(item.slot.into(), item.replacement.into());
                }
            }
        }
        let prepared = preferences::PreparedSettings::for_theme(values, &raw)?;
        publish(root, candidate.as_ref(), &before, &next, &raw, &prepared.values, |_| {
            Ok(())
        })?;
        let warning = retire(root, self.previous, trash).err();
        Ok(Change::Applied(next, prepared, warning))
    }
}

// Both reuse and retirement require an exact inventory of the immutable data.
// A prior Trash failure may have left a recovery index beside the payloads.
fn verify_revision(root: &Path, entries: &[ThemeEntry]) -> CommandResult<(PathBuf, Option<String>)> {
    let first = &entries[0];
    let dir = root
        .join("themes/packages")
        .join(&first.package_id)
        .join(&first.revision);
    let changed = "The stored copy changed on disk. It was left in place.";
    let mut expected = std::collections::HashSet::new();
    for entry in entries {
        if entry.digest.is_none() || entry.payload(root)?.is_none() {
            return Err(changed.into());
        }
        expected.insert(std::ffi::OsString::from(format!("{}.json", entry.variant_id)));
    }
    if let Some(checksum) = &first.license_digest {
        let data = store::read(
            root,
            &["themes", "packages", &first.package_id, &first.revision, "LICENSE.txt"],
        )?
        .ok_or(changed)?;
        if digest(&data) != *checksum {
            return Err(changed.into());
        }
        expected.insert("LICENSE.txt".into());
    }
    let index = ThemeCatalog {
        generation: 1,
        installed: entries.to_vec(),
    }
    .encode()?;
    let missing_index = match store::read(
        root,
        &["themes", "packages", &first.package_id, &first.revision, "index.json"],
    )? {
        Some(data) if data == index.as_bytes() => {
            expected.insert("index.json".into());
            None
        }
        Some(_) => return Err(changed.into()),
        None => Some(index),
    };
    for file in fs::read_dir(&dir).map_err(io)? {
        let file = file.map_err(io)?;
        if !file.file_type().map_err(io)?.is_file() || !expected.remove(&file.file_name()) {
            return Err(changed.into());
        }
    }
    if !expected.is_empty() {
        return Err(changed.into());
    }
    Ok((dir, missing_index))
}

// Hold the publication lock through retirement, after the commit point.
fn retire(root: &Path, entries: Vec<ThemeEntry>, trash: impl FnOnce(&Path) -> CommandResult<()>) -> CommandResult<()> {
    let (dir, missing_index) = verify_revision(root, &entries)?;
    if let Some(index) = missing_index {
        write_new(&dir.join("index.json"), &index)?;
    }
    trash(&dir)?;
    let _ = fs::remove_dir(dir.parent().expect("package folder"));
    Ok(())
}

#[cfg(target_os = "macos")]
pub(crate) fn trash(path: &Path) -> CommandResult<()> {
    use objc2_foundation::{NSFileManager, NSURL};
    let url = NSURL::from_directory_path(path).ok_or("Invalid theme folder.")?;
    NSFileManager::defaultManager()
        .trashItemAtURL_resultingItemURL_error(&url, None)
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "linux")]
pub(crate) fn trash(path: &Path) -> CommandResult<()> {
    use gio::prelude::FileExt;
    gio::File::for_path(path)
        .trash(None::<&gio::Cancellable>)
        .map_err(|e| e.to_string())
}

#[cfg(windows)]
pub(crate) fn trash(path: &Path) -> CommandResult<()> {
    use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize};
    use windows::Win32::UI::Shell::{
        BHID_Transfer, FOLDERID_RecycleBinFolder, IShellItem, ITransferSource, KF_FLAG_DEFAULT,
        SHCreateItemFromParsingName, SHGetKnownFolderItem, TSF_NORMAL,
    };
    use windows::core::HSTRING;
    let name = HSTRING::from(path.as_os_str());
    // SAFETY: all shell objects stay on this thread, dropped before the matching CoUninitialize.
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED)
            .ok()
            .map_err(|e| e.to_string())?;
        let result = (|| -> windows::core::Result<()> {
            let item: IShellItem = SHCreateItemFromParsingName(&name, None)?;
            let source: ITransferSource = item.GetParent()?.BindToHandler(None, &BHID_Transfer)?;
            let bin: IShellItem = SHGetKnownFolderItem(&FOLDERID_RecycleBinFolder, KF_FLAG_DEFAULT, None)?;
            // Request only a transfer to the Recycle Bin. Never fall back to DeleteItem.
            source.RecycleItem(&item, &bin, TSF_NORMAL.0 as u32)?;
            Ok(())
        })();
        CoUninitialize();
        result.map_err(|e| e.to_string())?;
    }
    if path.try_exists().map_err(io)? {
        return Err("The old copy could not be moved to the Recycle Bin.".into());
    }
    Ok(())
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

// Recovery restores only theme keys. Preserve unrelated edits even if their rules are invalid.
fn replace_settings(path: &Path, before: &settings::Settings, after: &settings::Settings) -> CommandResult<()> {
    let mut staged = settings::stage_unique(path, &settings::settings_text(after)?).map_err(io)?;
    check_settings(path, before)?;
    staged.commit().map_err(io)
}

fn check_settings(path: &Path, before: &settings::Settings) -> CommandResult<()> {
    if settings::read(path)? != *before {
        return Err("Settings changed on disk. Try again.".into());
    }
    Ok(())
}

fn write_new(path: &Path, text: &str) -> CommandResult<()> {
    write_created(path, File::create_new(path).map_err(io)?, text)
}

fn write_created(path: &Path, mut file: File, text: &str) -> CommandResult<()> {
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

// A full index must still fit alongside the settings delta and hashes for up to 128 variants.
const JOURNAL_LIMIT: usize = DATA_LIMIT + 64 * 1024;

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
    let Some(bytes) = store::read_bounded(root, &["themes", "journal.json"], JOURNAL_LIMIT)? else {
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
            .any(|e| e.package_id == pending.package && e.revision == pending.revision)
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
    package: Option<&Prepared>,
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
    let text = (before != after).then(|| settings::settings_text(after)).transpose()?;
    let id = Uuid::new_v4().to_string();
    let tmp = file.with_extension(format!("{id}.new"));
    let packages = directory(&dir)?.join("packages");
    let revision = if let Some(package) = package {
        let item = &package.entries[0];
        let parent = directory(&packages)?.join(&item.package_id);
        let replacing = previous.installed.iter().any(|e| e.package_id == item.package_id);
        if replacing {
            directory(&parent)?;
        } else {
            fs::create_dir(&parent).map_err(io)?;
        }
        let dir = parent.join(&item.revision);
        match fs::create_dir(&dir) {
            Ok(()) => Some(dir),
            Err(err) if replacing && err.kind() == ErrorKind::AlreadyExists => {
                verify_revision(root, &package.entries)?;
                None
            }
            Err(err) => return Err(io(err)),
        }
    } else {
        None
    };
    let mut journal = Journal {
        // A pre-existing revision is never ours to discard on rollback.
        pending: package.filter(|_| revision.is_some()).map(PendingRevision::new),
        settings_tmp: text.as_ref().map(|text| (id, digest(text.as_bytes()))),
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
        if data.len() > JOURNAL_LIMIT {
            return Err("Theme journal is too large.".into());
        }
        atomic(&log, &data)?;
        checkpoint(stage)
    };
    let result = (|| {
        stage(Stage::Prepared)?;
        if let (Some(package), Some(dir)) = (package, &revision) {
            package.write_files(dir)?;
        }
        replace_checked(&dir.join("index.json"), &index, || {
            if ThemeCatalog::read(root)? != *previous {
                return Err("Theme index changed on disk.".into());
            }
            Ok(())
        })?;
        if let Some(text) = &text {
            write_created(&tmp, settings::create_private(&tmp).map_err(io)?, text)?;
        }
        stage(Stage::Indexed)?;
        check_settings(&file, before)?;
        if text.is_some() {
            fs::rename(&tmp, &file).map_err(io)?;
            settings::invalidate(&file);
        }
        stage(Stage::Saved)?;
        stage(Stage::Committed)
    })();
    if result.is_err() {
        recover(root)?;
        // A failure before writing the first journal has only created empty directories.
        if let Some(dir) = revision {
            let _ = fs::remove_dir(&dir);
            let _ = fs::remove_dir(dir.parent().expect("package folder"));
        }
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
        publish(root, Some(package), &before, &after, &previous, &next, |stage| {
            assert_ne!(stop, Some(stage), "simulated crash");
            Ok(())
        })?;
        Ok(after)
    }

    #[cfg(unix)]
    fn assert_private(root: &Path) {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(root.join("settings.json")).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    #[test]
    fn recovery_restores_only_theme_keys_even_with_external_invalid_rules() {
        for stage in [Stage::Indexed, Stage::Saved] {
            let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
            let root = dir.path();
            let file = root.join("settings.json");
            let log = root.join("themes/journal.json");
            assert!(std::panic::catch_unwind(|| install(root, &duo(), Some(stage))).is_err());
            if stage == Stage::Indexed {
                let journal: Journal = serde_json::from_slice(&fs::read(&log).unwrap()).unwrap();
                let tmp = file.with_extension(format!("{}.new", journal.settings_tmp.unwrap().0));
                fs::rename(tmp, &file).unwrap();
            }
            let mut values = settings::cached(&file).unwrap();
            values.insert(
                "oxbow.secrets.patterns".into(),
                serde_json::json!([{"kind":"text","pattern":"["}]),
            );
            fs::write(&file, json(&values).unwrap()).unwrap();
            values.remove("oxbow.theme.dark").unwrap();
            drop(read_guard(root).unwrap());
            assert!(!log.exists());
            assert_eq!(settings::cached(&file).unwrap(), values);
            #[cfg(unix)]
            assert_private(root);
            drop(lock(root).unwrap());
        }
    }

    #[test]
    fn an_index_only_update_does_not_rewrite_or_validate_invalid_settings() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let root = dir.path();
        let old = install(root, &duo(), None).unwrap();
        let file = root.join("settings.json");
        let mut values = settings::read(&file).unwrap();
        values.insert("oxbow.secrets.patterns".into(), true.into());
        let original = json(&values).unwrap();
        fs::write(&file, &original).unwrap();
        let candidate = revised();
        let plan = change(root, &old, Some(&candidate));
        plan.apply(
            root,
            &old,
            Some(candidate),
            || Ok(()),
            |_| Err("Trash unavailable".into()),
        )
        .unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), original);
        let current = ThemeCatalog::read(root).unwrap();
        let removal = change(root, &current, None);
        assert!(removal.apply(root, &current, None, || Ok(()), |_| panic!()).is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), original);
    }

    #[test]
    fn oversized_theme_settings_never_reach_the_journal() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let root = dir.path();
        let file = root.join("settings.json");
        let original = format!(r#"{{"other":"{}"}}"#, "x".repeat(settings::MAX_SETTINGS - 15));
        fs::write(&file, &original).unwrap();
        assert!(install(root, &duo(), None).unwrap_err().contains("8 MiB"));
        assert!(!root.join("themes/journal.json").exists());
        assert_eq!(fs::read_to_string(file).unwrap(), original);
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
        #[cfg(unix)]
        assert_private(dir.path());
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
        assert_eq!(settings.values["oxbow.theme.dark"], first.installed[0].id);
        assert_eq!(next, first);
        assert_eq!(ThemeCatalog::read(dir.path()).unwrap(), first);
        #[cfg(unix)]
        assert_private(dir.path());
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
        let invalid = r#"{"oxbow.secrets.patterns":[{"kind":"text","pattern":"["}]}"#;
        fs::write(&file, invalid).unwrap();
        assert_eq!(apply().err().unwrap(), "Secret pattern 1 is invalid.");
        assert_eq!(fs::read_to_string(&file).unwrap(), invalid);
        assert_eq!(ThemeCatalog::read(root).unwrap(), current);
        fs::write(file, text).unwrap();
        let (next, prepared) = apply().unwrap();
        let values = prepared.values;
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
                Some(&package),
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
                    publish(root, Some(&package), &before, &after, &previous, &next, |stage| {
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

    fn change(root: &Path, current: &ThemeCatalog, candidate: Option<&Prepared>) -> Plan {
        let old = &current.installed[0];
        Plan::read(root, current, &old.package_id, &old.revision, candidate).unwrap()
    }

    #[test]
    fn full_index_can_recover_an_interrupted_removal_and_uninstall() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let root = dir.path();
        let mut source = duo().package;
        source.license = Some(String::new());
        let sample = Prepared::new(source.clone()).unwrap();
        let (index, _) = sample
            .add(&ThemeCatalog::default(), &sample.entries[0].variant_id)
            .unwrap();
        let room = DATA_LIMIT - index.encode().unwrap().len();
        source.license = Some("x".repeat(room / source.variants.len()));
        let old = install(root, &Prepared::new(source).unwrap(), None).unwrap();
        assert!(DATA_LIMIT - old.encode().unwrap().len() < 2);

        let next = ThemeCatalog {
            generation: old.generation + 1,
            installed: vec![],
        };
        let values = settings::read(&root.join("settings.json")).unwrap();
        let interrupted = std::panic::catch_unwind(|| {
            publish(root, None, &old, &next, &values, &Default::default(), |stage| {
                assert_ne!(stage, Stage::Saved, "simulated crash");
                Ok(())
            })
        });
        assert!(interrupted.is_err());
        assert!(fs::metadata(root.join("themes/journal.json")).unwrap().len() > DATA_LIMIT as u64);
        drop(read_guard(root).unwrap());
        assert_eq!(ThemeCatalog::read(root).unwrap(), old);
        assert_eq!(settings::read(&root.join("settings.json")).unwrap(), values);
        let result = change(root, &old, None)
            .apply(
                root,
                &old,
                None,
                || Ok(()),
                |p| fs::rename(p, root.join("Trash")).map_err(io),
            )
            .unwrap();
        assert!(matches!(result, Change::Applied(_, _, None)));
        assert_eq!(ThemeCatalog::read(root).unwrap(), next);
    }

    fn revised() -> Prepared {
        let mut next = duo().package;
        next.version = Some("2.0".into());
        next.payloads
            .get_mut(&next.variants[1].variant_id)
            .unwrap()
            .colors
            .insert("editor.background".into(), "#ABCDEF".into());
        Prepared::new(next).unwrap()
    }

    #[test]
    fn registry_update_rechecks_versions_and_preserves_a_missing_selection_on_write_failure() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let root = dir.path();
        let registry_package = |version: &str| {
            let mut source = duo().package;
            source.source = "openvsx";
            source.version = Some(version.into());
            if version != "1.9.0" {
                source.variants.pop();
            }
            Prepared::new(source).unwrap()
        };
        let old = install(root, &registry_package("1.9.0"), None).unwrap();
        let soft = &old.installed[1];
        for version in ["1.8.9", "1.9.0+build", "2.0.0-rc.1", "invalid"] {
            let next = registry_package(version);
            assert!(Plan::read(root, &old, &soft.package_id, &soft.revision, Some(&next)).is_err());
        }
        let next = registry_package("1.10.0");
        let plan = change(root, &old, Some(&next));
        assert_eq!(plan.removed, old.installed[1..]);
        assert_eq!(plan.replacements.len(), 1);
        assert_eq!(plan.replacements[0].slot, "oxbow.theme.dark");
        let blocked = root
            .join("themes/packages")
            .join(&soft.package_id)
            .join(&next.entries[0].revision);
        fs::write(blocked, "occupied").unwrap();
        assert!(plan.apply(root, &old, Some(next), || Ok(()), |_| panic!()).is_err());
        assert_eq!(ThemeCatalog::read(root).unwrap(), old);
        assert!(soft.payload(root).unwrap().is_some());
        assert_eq!(
            settings::read(&root.join("settings.json")).unwrap()["oxbow.theme.dark"],
            soft.id
        );
    }

    #[test]
    fn same_id_new_colors() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let root = dir.path();
        let old = install(root, &duo(), None).unwrap();
        let file = root.join("settings.json");
        let text = fs::read(&file).unwrap();
        let candidate = revised();
        let plan = change(root, &old, Some(&candidate));
        assert!(plan.removed.is_empty() && plan.added.is_empty() && plan.replacements.is_empty());
        plan.apply(
            root,
            &old,
            Some(candidate),
            || Ok(()),
            |p| fs::rename(p, root.join("Trash")).map_err(io),
        )
        .unwrap();
        let next = ThemeCatalog::read(root).unwrap();
        let entry = next.entry(&old.installed[1].id).unwrap();
        assert_ne!(entry.revision, old.installed[1].revision);
        assert_eq!(
            entry.payload(root).unwrap().unwrap().colors["editor.background"],
            "#ABCDEF"
        );
        assert_eq!(fs::read(file).unwrap(), text);
        assert!(root.join("Trash/index.json").exists());
    }

    #[test]
    fn remove_used_by_three_slots() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let root = dir.path();
        let mut source = duo().package;
        source.variants[1].look = "light";
        let old = install(root, &Prepared::new(source).unwrap(), None).unwrap();
        let file = root.join("settings.json");
        let mut raw = settings::read(&file).unwrap();
        raw.insert("oxbow.theme.manual".into(), old.installed[1].id.clone().into());
        raw.insert("oxbow.theme.light".into(), old.installed[1].id.clone().into());
        raw.insert("other".into(), true.into());
        settings::write(&file, &raw).unwrap();
        let plan = change(root, &old, None);
        assert_eq!(plan.replacements.len(), 3);
        plan.apply(root, &old, None, || Ok(()), |_| Err("Trash unavailable".into()))
            .unwrap();
        #[cfg(unix)]
        assert_private(root);
        assert!(ThemeCatalog::read(root).unwrap().installed.is_empty());
        let next = settings::read(&file).unwrap();
        assert_eq!(next.len(), 2);
        assert_eq!(next["other"], true);
        assert_eq!(next["oxbow.theme.manual"], "vscode-2026/light");
        assert!(old.installed[1].payload(root).unwrap().is_some());
    }

    #[test]
    fn variant_disappears() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let root = dir.path();
        let old = install(root, &duo(), None).unwrap();
        let mut source = duo().package;
        source.variants.pop();
        source.variants[0].name.clone_from(&old.installed[1].name);
        let candidate = Prepared::new(source).unwrap();
        let plan = change(root, &old, Some(&candidate));
        assert_eq!(plan.removed, old.installed[1..]);
        assert_eq!(plan.replacements.len(), 1);
        plan.apply(root, &old, Some(candidate), || Ok(()), |_| Err("unavailable".into()))
            .unwrap();
        assert!(settings::read(&root.join("settings.json")).unwrap().is_empty());
        #[cfg(unix)]
        assert_private(root);
    }

    #[test]
    fn cancel_keeps_old_version() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let root = dir.path();
        let old = install(root, &duo(), None).unwrap();
        let candidate = revised();
        let plan = change(root, &old, Some(&candidate));
        assert!(
            plan.apply(root, &old, Some(candidate), || Err("expired".into()), |_| panic!())
                .is_err()
        );
        assert_eq!(ThemeCatalog::read(root).unwrap(), old);
        assert!(old.installed[1].payload(root).unwrap().is_some());
    }

    #[test]
    fn stale_plans_and_broken_index_never_overwrite_another_operation() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let root = dir.path();
        let old = install(root, &duo(), None).unwrap();
        assert!(Plan::read(root, &old, "vscode-2026", "builtin", None).is_err());
        let first = change(root, &old, None);
        let second = change(root, &old, None);
        let file = root.join("settings.json");
        let mut values = settings::read(&file).unwrap();
        values.insert("oxbow.theme.light".into(), old.installed[0].id.clone().into());
        settings::write(&file, &values).unwrap();
        assert!(matches!(
            first.apply(root, &old, None, || Ok(()), |_| panic!()).unwrap(),
            Change::Conflict(_)
        ));
        let index = root.join("themes/index.json");
        fs::write(&index, "{broken").unwrap();
        assert!(second.apply(root, &old, None, || Ok(()), |_| panic!()).is_err());
        assert_eq!(fs::read_to_string(index).unwrap(), "{broken");
        assert_eq!(settings::read(&file).unwrap(), values);
    }

    #[test]
    fn replan_after_a_concurrent_update_preserves_the_other_package_and_latest_settings() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let root = dir.path();
        let first = install(root, &duo(), None).unwrap();
        let plan = change(root, &first, None);
        let mut source = duo().package;
        source.publisher = Some("other".into());
        let next = install(root, &Prepared::new(source).unwrap(), None).unwrap();
        let Change::Conflict(fresh) = plan.apply(root, &first, None, || Ok(()), |_| panic!()).unwrap() else {
            panic!("must review a fresh plan")
        };
        assert!(fresh.replacements.is_empty());
        fresh
            .apply(
                root,
                &first,
                None,
                || Ok(()),
                |p| fs::rename(p, root.join("Trash")).map_err(io),
            )
            .unwrap();
        assert_eq!(ThemeCatalog::read(root).unwrap().installed, next.installed[2..]);
        assert_eq!(
            settings::read(&root.join("settings.json")).unwrap()["oxbow.theme.dark"],
            next.installed[3].id
        );
    }

    #[test]
    fn a_different_package_or_a_mixed_revision_is_not_an_update() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let root = dir.path();
        let mut old = install(root, &duo(), None).unwrap();
        let mut source = revised().package;
        source.name = "other".into();
        let candidate = Prepared::new(source).unwrap();
        let first = &old.installed[0];
        assert!(Plan::read(root, &old, &first.package_id, &first.revision, Some(&candidate)).is_err());
        old.installed[1].revision = "different".into();
        assert!(old.encode().is_err());
    }

    #[test]
    fn never_trash_foreign_or_modified_files() {
        for name in ["notes.txt", "LICENSE.txt", "variant"] {
            let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
            let root = dir.path();
            let mut source = duo().package;
            source.license_text = Some("terms".into());
            let old = install(root, &Prepared::new(source).unwrap(), None).unwrap();
            let entry = &old.installed[0];
            let revision = root
                .join("themes/packages")
                .join(&entry.package_id)
                .join(&entry.revision);
            let path = if name == "variant" {
                revision.join(format!("{}.json", entry.variant_id))
            } else {
                revision.join(name)
            };
            fs::write(&path, "edited").unwrap();
            assert!(matches!(
                change(root, &old, None)
                    .apply(root, &old, None, || Ok(()), |_| panic!())
                    .unwrap(),
                Change::Applied(_, _, Some(_))
            ));
            assert_eq!(fs::read_to_string(path).unwrap(), "edited");
            assert!(!revision.join("index.json").exists());
        }
    }

    #[cfg(unix)]
    #[test]
    fn substituted_storage_directory_is_not_moved_or_written() {
        let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let root = dir.path();
        let old = install(root, &duo(), None).unwrap();
        let path = root.join("themes/packages");
        let elsewhere = root.join("elsewhere");
        fs::rename(&path, &elsewhere).unwrap();
        std::os::unix::fs::symlink(&elsewhere, &path).unwrap();
        let candidate = revised();
        assert!(
            change(root, &old, Some(&candidate))
                .apply(root, &old, Some(candidate), || Ok(()), |_| panic!())
                .is_err()
        );
        assert_eq!(ThemeCatalog::read(root).unwrap(), old);
        assert!(retire(root, old.installed, |_| panic!()).is_err());
    }

    #[test]
    fn interrupted_replacement_and_removal_restore_the_previous_revision() {
        for replacing in [true, false] {
            for stage in [Stage::Prepared, Stage::Indexed, Stage::Saved, Stage::Committed] {
                let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
                let root = dir.path();
                let previous = install(root, &duo(), None).unwrap();
                let mut candidate = replacing.then(revised);
                let plan = change(root, &previous, candidate.as_ref());
                if let Some(package) = &mut candidate {
                    package.package.key.clone_from(&previous.installed[0].package_id);
                    package.entries.clone_from(&plan.entries);
                }
                let next = ThemeCatalog {
                    generation: 2,
                    installed: plan.entries,
                };
                let file = root.join("settings.json");
                let before = settings::read(&file).unwrap();
                let after = if replacing {
                    before.clone()
                } else {
                    settings::Settings::new()
                };
                assert!(
                    std::panic::catch_unwind(|| {
                        publish(root, candidate.as_ref(), &previous, &next, &before, &after, |at| {
                            assert_ne!(at, stage, "simulated crash");
                            Ok(())
                        })
                    })
                    .is_err()
                );
                for _ in 0..2 {
                    let _guard = read_guard(root).unwrap();
                    let committed = stage == Stage::Committed;
                    let catalog = ThemeCatalog::read(root).unwrap();
                    assert_eq!(&catalog, if committed { &next } else { &previous });
                    assert_eq!(
                        &settings::read(&file).unwrap(),
                        if committed { &after } else { &before }
                    );
                    for entry in catalog.installed {
                        assert!(entry.payload(root).unwrap().is_some());
                    }
                    if replacing && !committed {
                        assert!(next.installed[0].payload(root).unwrap().is_none());
                    }
                }
            }
        }
    }

    fn return_to_previous(root: &Path, after_crash: bool) -> (ThemeCatalog, ThemeCatalog, Prepared) {
        let mut source = duo().package;
        source.license_text = Some("original terms".into());
        let mut original = Prepared::new(source).unwrap();
        let first = install(root, &original, None).unwrap();
        let mut second = revised();
        let plan = change(root, &first, Some(&second));
        if after_crash {
            second.package.key.clone_from(&original.package.key);
            second.entries = plan.entries;
            let next = ThemeCatalog {
                generation: 2,
                installed: second.entries.clone(),
            };
            let values = settings::read(&root.join("settings.json")).unwrap();
            assert!(
                std::panic::catch_unwind(|| {
                    publish(root, Some(&second), &first, &next, &values, &values, |stage| {
                        assert_ne!(stage, Stage::Committed, "crash before retiring the old copy");
                        Ok(())
                    })
                })
                .is_err()
            );
            let _guard = read_guard(root).unwrap();
            assert_eq!(ThemeCatalog::read(root).unwrap(), next);
        } else {
            assert!(matches!(
                plan.apply(root, &first, Some(second), || Ok(()), |_| Err("No Trash".into()))
                    .unwrap(),
                Change::Applied(_, _, Some(_))
            ));
        }
        let current = ThemeCatalog::read(root).unwrap();
        original.package.key = Uuid::new_v4().to_string();
        (first, current, Prepared::new(original.package).unwrap())
    }

    #[test]
    fn reimport_reuses_a_verified_revision_after_trash_failure_or_crash() {
        for after_crash in [true, false] {
            let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
            let root = dir.path();
            let (old, current, original) = return_to_previous(root, after_crash);
            let plan = change(root, &current, Some(&original));
            let folder = root
                .join("themes/packages")
                .join(&old.installed[0].package_id)
                .join(&old.installed[0].revision);
            assert_eq!(folder.join("index.json").exists(), !after_crash);
            let result = plan
                .apply(
                    root,
                    &current,
                    Some(original),
                    || Ok(()),
                    |p| fs::rename(p, root.join("Trash")).map_err(io),
                )
                .unwrap();
            assert!(matches!(result, Change::Applied(_, _, None)));
            let restored = ThemeCatalog::read(root).unwrap();
            assert_eq!(restored.installed, old.installed);
            assert_eq!(restored.generation, current.generation + 1);
            assert!(restored.installed[1].payload(root).unwrap().is_some());
            // A successful retry must leave a revision that can itself be retired later.
            retire(root, restored.installed, |p| {
                fs::rename(p, root.join("Trash2")).map_err(io)
            })
            .unwrap();
            assert_eq!(
                fs::read_to_string(root.join("Trash2/LICENSE.txt")).unwrap(),
                "original terms"
            );
        }
    }

    #[test]
    fn rollback_never_discards_a_reused_revision() {
        for after_crash in [true, false] {
            let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
            let root = dir.path();
            let (old, current, mut original) = return_to_previous(root, after_crash);
            let values = settings::read(&root.join("settings.json")).unwrap();
            original.package.key.clone_from(&old.installed[0].package_id);
            original.entries.clone_from(&old.installed);
            let next = ThemeCatalog {
                generation: 3,
                installed: original.entries.clone(),
            };
            let failed = publish(root, Some(&original), &current, &next, &values, &values, |stage| {
                if stage == Stage::Indexed {
                    Err("simulated failure".into())
                } else {
                    Ok(())
                }
            });
            assert_eq!(failed, Err("simulated failure".into()));
            assert_eq!(ThemeCatalog::read(root).unwrap(), current);
            for item in &old.installed {
                assert!(item.payload(root).unwrap().is_some());
            }
        }
    }

    #[test]
    fn reimport_rejects_an_existing_revision_with_foreign_or_tampered_files() {
        for name in ["notes.txt", "LICENSE.txt", "index.json", "variant"] {
            let dir = oxbow_core::cli::private_temp_folder("theme-").unwrap();
            let root = dir.path();
            let (old, current, original) = return_to_previous(root, false);
            let entry = &old.installed[0];
            let folder = root
                .join("themes/packages")
                .join(&entry.package_id)
                .join(&entry.revision);
            let path = if name == "variant" {
                folder.join(format!("{}.json", entry.variant_id))
            } else {
                folder.join(name)
            };
            fs::write(&path, "foreign data").unwrap();
            let plan = change(root, &current, Some(&original));
            assert!(
                plan.apply(root, &current, Some(original), || Ok(()), |_| panic!())
                    .is_err()
            );
            assert_eq!(fs::read_to_string(path).unwrap(), "foreign data");
            assert_eq!(ThemeCatalog::read(root).unwrap(), current);
            assert!(old.installed[1].payload(root).unwrap().is_some());
        }
    }
}
