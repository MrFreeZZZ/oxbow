//! Native path grants live only for the lifetime of the owning picker.
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use uuid::Uuid;

use super::install::Prepared;
use super::openvsx::{Download, Downloads, Registry};
use super::source::{
    CandidatePackage, NEED_FOLDER, ThemeSource, inspect_directory_manifest, inspect_theme_source, set_inferred_look,
};
use super::store::{ThemeEntry, ThemePayload};
use crate::{CommandResult, preferences::preview, session::Session};

#[derive(Clone)]
enum Grant {
    File(PathBuf, Option<PathBuf>),
    Vsix(PathBuf),
    Extension(PathBuf),
    Registry(Download),
}

impl Grant {
    fn inspect(&self) -> CommandResult<CandidatePackage> {
        inspect_theme_source(match self {
            Self::File(path, root) => ThemeSource::File {
                path,
                folder: root.as_deref(),
            },
            Self::Vsix(path) => ThemeSource::Vsix(path),
            Self::Extension(root) => ThemeSource::Directory(root),
            Self::Registry(download) => return Ok(download.prepared.package.clone()),
        })
    }

    fn prepare(&self, key: String, look: Option<&str>) -> CommandResult<Prepared> {
        let mut package = self.inspect()?;
        package.key = key;
        // The user can set a base only while the file still omits its type.
        if let Some(look) = look
            && package.variants[0].inferred
        {
            set_inferred_look(&mut package, look)?;
        }
        Prepared::new(package)
    }
}

#[derive(Default)]
pub(crate) struct Imports {
    grants: HashMap<String, Grant>,
    pub(super) current: Option<Arc<Prepared>>,
    pub(super) downloads: Downloads,
    pub(crate) plan: Option<(u64, super::install::Plan)>,
}

impl Imports {
    pub(crate) fn invalidate(&mut self) {
        self.current = None;
        self.downloads = Downloads::default();
        self.plan = None;
    }

    pub(crate) fn matches(&self, id: &str, revision: &str) -> bool {
        self.entry(id, revision).is_some()
    }

    fn entry(&self, id: &str, revision: &str) -> Option<&ThemeEntry> {
        self.current
            .as_ref()?
            .entries
            .iter()
            .find(|t| t.id == id && revision.strip_prefix("trial-") == Some(&t.revision))
    }

    pub(crate) fn review_current(&self, id: &str, revision: &str) -> CommandResult<Review> {
        let entry = self.entry(id, revision).ok_or("Select the theme again.")?;
        self.review_entry(entry, true)
    }

    pub(crate) fn review_package(&self, key: &str, id: &str, revision: &str) -> CommandResult<Review> {
        let entry = self
            .entry(id, revision)
            .filter(|e| e.package_id == key)
            .ok_or("Select the theme again.")?;
        self.review_entry(entry, true)
    }

    pub(crate) fn review(&self, key: &str, variant: &str, id: &str, revision: &str) -> CommandResult<Review> {
        let entry = self
            .entry(id, revision)
            .filter(|e| e.package_id == key && e.variant_id == variant)
            .ok_or("Select the theme again.")?;
        self.review_entry(entry, false)
    }

    fn review_entry(&self, entry: &ThemeEntry, replacing: bool) -> CommandResult<Review> {
        let key = &entry.package_id;
        let source = if entry.source == "openvsx" {
            // Both the plan and its approval need an explicit update check.
            let download = self
                .downloads
                .get(key)
                .filter(|download| download.update == replacing)
                .ok_or("Select the source again.")?;
            Grant::Registry(download)
        } else {
            self.grants.get(key).ok_or("Select the source again.")?.clone()
        };
        let package = &self.current.as_ref().unwrap().package;
        let look = package.variants[0].inferred.then(|| entry.look.clone());
        Ok(Review {
            source,
            key: key.clone(),
            look,
            revision: entry.revision.clone(),
        })
    }
}

pub(crate) struct Review {
    source: Grant,
    key: String,
    look: Option<String>,
    revision: String,
}

impl Review {
    pub(crate) async fn confirmed(self, registry: &Registry) -> CommandResult<Prepared> {
        if let Grant::Registry(download) = &self.source {
            registry.verify(download).await?;
        }
        tokio::task::spawn_blocking(move || self.recheck())
            .await
            .map_err(|e| e.to_string())?
    }

    pub(crate) fn recheck(self) -> CommandResult<Prepared> {
        // A registry search key survives uninstall, even when Trash left the old directory in place.
        let key = match &self.source {
            Grant::Registry(download) if !download.update => Uuid::new_v4().to_string(),
            _ => self.key,
        };
        let prepared = self.source.prepare(key, self.look.as_deref())?;
        if prepared.entries[0].revision != self.revision {
            return Err("The theme source changed. Review it again before installing.".into());
        }
        Ok(prepared)
    }
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    File,
    Vsix,
    Vscode,
    Folder,
}

fn pick(window: &WebviewWindow, kind: Kind, title: &str) -> CommandResult<Option<PathBuf>> {
    // Only the isolated MCP binary can substitute a native dialog answer. No IPC path argument.
    #[cfg(feature = "tauri-mcp-test")]
    if let Some(root) = std::env::var_os("OXBOW_MCP_SMOKE_PROFILE") {
        let answer = PathBuf::from(root).join("theme-dialog.txt");
        if answer.is_file() {
            let text = std::fs::read_to_string(answer).map_err(|e| e.to_string())?;
            let index = usize::from(title == NEED_FOLDER);
            return Ok(text.lines().nth(index).filter(|s| !s.is_empty()).map(PathBuf::from));
        }
    }
    let dialog = window.dialog().file().set_parent(window).set_title(title);
    let response = match kind {
        Kind::File => dialog
            .add_filter("Color theme", &["json", "jsonc"])
            .blocking_pick_file(),
        Kind::Vsix => dialog.add_filter("VSIX", &["vsix"]).blocking_pick_file(),
        _ => dialog.blocking_pick_folder(),
    };
    response
        .map(|p| p.into_path().map_err(|_| "Select a local file.".into()))
        .transpose()
}

#[derive(Serialize, Default)]
pub(crate) struct Listing {
    title: String,
    packages: Vec<CandidatePackage>,
    #[serde(skip)]
    bytes: usize,
    #[serde(skip)]
    grants: HashMap<String, Grant>,
}

impl Listing {
    fn push(&mut self, mut package: CandidatePackage, grant: Grant) -> CommandResult<()> {
        if self.packages.len() >= 4096 {
            return Err("Too many theme packages.".into());
        }
        package.payloads.clear();
        package.license_text = None;
        self.bytes += serde_json::to_vec(&package).map_err(|e| e.to_string())?.len();
        if self.bytes > super::store::DATA_LIMIT {
            return Err("Extension listing exceeds 8 MiB.".into());
        }
        self.grants.insert(package.key.clone(), grant);
        self.packages.push(package);
        Ok(())
    }
}

fn extensions(root: &Path, default: bool) -> CommandResult<Listing> {
    let mut list = Listing {
        title: if default {
            "VS Code Extensions"
        } else {
            "Selected Extensions Folder"
        }
        .into(),
        ..Listing::default()
    };
    if default && !root.try_exists().map_err(|e| e.to_string())? {
        return Ok(list);
    }
    #[cfg(windows)]
    if !matches!(root.components().next(),Some(std::path::Component::Prefix(p)) if matches!(p.kind(),std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)))
    {
        return Err("Select a local extensions folder.".into());
    }
    if !root.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return Err("Select a local extensions folder.".into());
    }
    if !default && root.join("package.json").symlink_metadata().is_ok_and(|m| m.is_file()) {
        let package = inspect_directory_manifest(root)?;
        list.push(package, Grant::Extension(root.into()))?;
        return Ok(list);
    }
    for item in std::fs::read_dir(root)
        .map_err(|_| "Cannot read the extensions folder.")?
        .flatten()
    {
        if item.file_type().is_ok_and(|t| t.is_dir())
            && let Ok(package) = inspect_directory_manifest(&item.path())
        {
            list.push(package, Grant::Extension(item.path()))?;
        }
    }
    list.packages
        .sort_by(|a, b| (&a.display_name, &a.publisher, &a.version).cmp(&(&b.display_name, &b.publisher, &b.version)));
    Ok(list)
}

fn discover(window: &WebviewWindow, kind: Kind) -> CommandResult<Option<Listing>> {
    if matches!(kind, Kind::Vscode) {
        let home = window.path().home_dir().map_err(|e| e.to_string())?;
        let root = home.join(".vscode");
        if root.is_symlink() {
            return Err("Select the extensions folder explicitly.".into());
        }
        return extensions(&root.join("extensions"), true).map(Some);
    }
    let title = match kind {
        Kind::File => "Import Theme File",
        Kind::Vsix => "Install from VSIX",
        _ => "Choose Extensions Folder",
    };
    let Some(path) = pick(window, kind, title)? else {
        return Ok(None);
    };
    let title = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
    let mut grant = match kind {
        Kind::File => Grant::File(path, None),
        Kind::Vsix => Grant::Vsix(path),
        _ => return extensions(&path, false).map(Some),
    };
    let inspected = match &grant {
        Grant::Vsix(path) => super::source::inspect_vsix_manifest(path),
        _ => grant.inspect(),
    };
    let package = match inspected {
        Err(err) if err == NEED_FOLDER => {
            let Some(folder) = pick(window, Kind::Folder, NEED_FOLDER)? else {
                return Ok(None);
            };
            if let Grant::File(_, root) = &mut grant {
                *root = Some(folder);
            }
            grant.inspect()?
        }
        result => result?,
    };
    let mut list = Listing {
        title,
        ..Listing::default()
    };
    list.push(package, grant)?;
    Ok(Some(list))
}

#[tauri::command]
pub(crate) async fn discover_themes(
    window: WebviewWindow,
    session: State<'_, Session>,
    session_id: u64,
    kind: Kind,
) -> CommandResult<Option<Listing>> {
    let owner = window.label().to_owned();
    preview::check_owner(&session, &owner, session_id, None)?;
    let result = tokio::task::spawn_blocking(move || discover(&window, kind))
        .await
        .map_err(|e| e.to_string())??;
    let _writes = session.settings_writes.lock().await;
    preview::check_owner(&session, &owner, session_id, None)?;
    if let Some(mut list) = result {
        let mut imports = session.imports.lock().expect("session lock");
        imports.grants.extend(std::mem::take(&mut list.grants));
        Ok(Some(list))
    } else {
        Ok(None)
    }
}

#[derive(Serialize)]
pub(crate) struct Summary {
    name: String,
    inferred: bool,
    entries: Vec<ThemeEntry>,
    warnings: Vec<String>,
    duplicate: Option<ThemeEntry>,
}

impl Summary {
    pub(super) fn new(package: &Prepared, session: &Session) -> Self {
        let duplicate = package
            .duplicate(&session.themes.lock().expect("session lock"))
            .cloned();
        Self {
            name: package.package.name.clone(),
            inferred: package.package.variants[0].inferred,
            entries: package.entries.clone(),
            warnings: package.package.warnings.clone(),
            duplicate,
        }
    }
}

#[tauri::command]
pub(crate) async fn prepare_theme_import(
    window: WebviewWindow,
    session: State<'_, Session>,
    session_id: u64,
    sequence: u64,
    candidate: String,
    look: Option<String>,
) -> CommandResult<Summary> {
    let owner = window.label();
    preview::check_owner(&session, owner, session_id, Some(sequence))?;
    let grant = {
        let imports = session.imports.lock().expect("session lock");
        if let Some(package) = &imports.current
            && package.package.key == candidate
            && look.as_ref().is_none_or(|look| look == &package.entries[0].look)
        {
            return Ok(Summary::new(package, &session));
        }
        imports
            .grants
            .get(&candidate)
            .cloned()
            .ok_or("Select the source again.")?
    };
    let package = tokio::task::spawn_blocking(move || grant.prepare(candidate, look.as_deref()))
        .await
        .map_err(|e| e.to_string())??;
    let _writes = session.settings_writes.lock().await;
    preview::check_owner(&session, owner, session_id, Some(sequence))?;
    let summary = Summary::new(&package, &session);
    session.imports.lock().expect("session lock").current = Some(Arc::new(package));
    Ok(summary)
}

#[tauri::command]
pub(crate) async fn theme_import_payload(
    session: State<'_, Session>,
    id: String,
    revision: String,
) -> CommandResult<(ThemeEntry, ThemePayload)> {
    let imports = session.imports.lock().expect("session lock");
    let entry = imports.entry(&id, &revision).ok_or("Theme preview expired.")?;
    let payload = super::source::prepare_theme(&imports.current.as_ref().unwrap().package, &entry.variant_id)?;
    Ok((entry.clone(), payload.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn manifest_only_discovery_lists_missing_payloads_and_both_versions() {
        let root = oxbow_core::cli::private_temp_folder("theme-discovery-").unwrap();
        for version in ["1.0", "2.0"] {
            let folder = root.path().join(version);
            fs::create_dir(&folder).unwrap();
            let manifest = serde_json::json!({"name":"example","version":version,"contributes":{"themes":[{"path":"missing.json","uiTheme":"vs-dark"}]}});
            fs::write(folder.join("package.json"), manifest.to_string()).unwrap();
        }
        let listing = extensions(root.path(), false).unwrap();
        assert_eq!(listing.packages.len(), 2);
        assert_eq!(listing.packages[1].version.as_deref(), Some("2.0"));
        let key = &listing.packages[0].key;
        assert!(listing.grants[key].inspect().is_err());
        assert!(!serde_json::to_string(&listing).unwrap().contains("missing.json"));
    }

    #[test]
    fn confirmation_binds_the_exact_package_variant_and_prepared_data() {
        let root = oxbow_core::cli::private_temp_folder("theme-review-").unwrap();
        let path = root.path().join("Snow.jsonc");
        fs::write(&path, include_str!("../../../tests/fixtures/themes/minimal.jsonc")).unwrap();
        let source = Grant::File(path.clone(), None);
        let prepared = source.prepare("demo".into(), Some("dark")).unwrap();
        let entry = prepared.entries[0].clone();
        let revision = format!("trial-{}", entry.revision);
        let mut registry = Imports::default();
        registry.grants.insert("demo".into(), source);
        registry.current = Some(Arc::new(prepared));
        assert!(registry.review("demo", "wrong", &entry.id, &revision).is_err());
        assert!(
            registry
                .review("wrong", &entry.variant_id, &entry.id, &revision)
                .is_err()
        );
        let review = || {
            registry
                .review("demo", &entry.variant_id, &entry.id, &revision)
                .unwrap()
        };
        assert_eq!(review().recheck().unwrap().entries[0], entry);
        fs::write(&path, r##"{"colors":{"editor.background":"#121212"}}"##).unwrap();
        assert!(review().recheck().is_err());
        fs::write(&path, r##"{"type":"light","colors":{"editor.background":"#eeeeee"}}"##).unwrap();
        assert!(review().recheck().err().unwrap().contains("source changed"));
        let updated = registry.grants["demo"].prepare("demo".into(), Some("dark")).unwrap();
        assert!(!updated.package.variants[0].inferred);
        assert_eq!(updated.entries[0].look, "light");
        assert_eq!(updated.entries[0].variant_id, entry.variant_id);
        let next = updated.entries[0].clone();
        registry.current = Some(Arc::new(updated));
        let review = registry
            .review("demo", &next.variant_id, &next.id, &format!("trial-{}", next.revision))
            .unwrap();
        assert_eq!(review.recheck().unwrap().entries[0], next);
    }
}
