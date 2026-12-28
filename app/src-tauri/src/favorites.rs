//! Personal bookmarks shared by a clone's worktrees, outside the repository and Operation Log.
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use oxbow_core::Repo;
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};
use uuid::Uuid;

use crate::session::{RepoRequest, Session, current};
use crate::{CommandResult, settings, turns};

mod rename;
pub(crate) use rename::Rename;
#[cfg(test)]
mod tests;

const FILE: &str = "favorites.json";
const VERSION: u32 = 1;
const MAX_FILE: usize = 16 * 1024 * 1024;
const MAX_NOTE: usize = 16 * 1024;
#[cfg(test)]
const NOTE_WARNING: usize = (MAX_NOTE * 9).div_ceil(10);
const MAX_SAFE: u64 = (1 << 53) - 1;
const CONFLICT: &str = "favorites_conflict";
const INVALID: &str = "Invalid Favorites data.";
const UNAVAILABLE: &str = "Could not verify the favorite in this repository.";

#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum Key {
    Commit { oid: String },
    Branch { r#ref: String },
    File { path: String },
}

fn valid_branch(name: &str) -> bool {
    (name.starts_with("refs/heads/") || name.starts_with("refs/remotes/")) && oxbow_core::valid_reference(name)
}

impl Key {
    fn branch(&self) -> Option<&str> {
        match self {
            Self::Branch { r#ref } => Some(r#ref),
            _ => None,
        }
    }

    fn valid(&self, len: usize) -> bool {
        match self {
            Self::Commit { oid } => {
                oid.len() == len
                    && oid.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
                    && oid.bytes().any(|c| c != b'0')
            }
            Self::Branch { r#ref } => valid_branch(r#ref),
            Self::File { path } => {
                !path.contains('\0')
                    && !path.starts_with('\\')
                    && !(path.as_bytes().get(1) == Some(&b':') && path.as_bytes()[0].is_ascii_alphabetic())
                    && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
                    && !path.split('\\').any(|part| part == "..")
            }
        }
    }
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Entry {
    id: String,
    key: Key,
    note: String,
    note_revision: u64,
    added_at: u64,
    added_order: u64,
    label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    commit_time: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_linked_ref: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Target {
    key: Key,
    label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    commit_time: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_linked_ref: Option<String>,
    // Only Add from a committed change. Never part of the stored identity.
    #[serde(skip_serializing_if = "Option::is_none")]
    source_oid: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Partner {
    id: String,
    key: Key,
}

#[derive(Clone, Copy, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Sort {
    #[default]
    Recent,
    Name,
    CommitDate,
}

#[derive(Clone, Copy, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Group {
    Commit,
    Branch,
    File,
}

#[derive(Clone, Default, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct Preferences {
    sort: Sort,
    collapsed: Vec<Group>,
}

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Change {
    Add {
        target: Target,
        note: String,
    },
    Edit {
        id: String,
        expected_note_revision: u64,
        note: String,
    },
    Remove {
        id: String,
    },
    UndoRemove {
        entry: Entry,
        previous_partner: Option<Partner>,
    },
    RestoreDraft {
        entry: Entry,
        note: String,
    },
    Relink {
        id: String,
        expected_key: Key,
        target: Target,
    },
    UndoRelink {
        id: String,
        expected_key: Key,
        original_target: Target,
    },
    RefreshLinks,
    SetPreferences {
        preferences: Preferences,
    },
    Clear,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    repository_key: String,
    expected_revision: u64,
    change: Change,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    repository_key: String,
    revision: u64,
    entries: Vec<Entry>,
    preferences: Preferences,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Saved {
    oid_length: usize,
    revision: u64,
    next_order: u64,
    entries: Vec<Entry>,
    preferences: Preferences,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Store {
    version: u32,
    #[serde(deserialize_with = "repositories")]
    repositories: BTreeMap<String, Saved>,
}

// A plain map decoder would discard all but the last copy of a repeated repository key.
fn repositories<'de, D: serde::Deserializer<'de>>(d: D) -> Result<BTreeMap<String, Saved>, D::Error> {
    struct Unique;
    impl<'de> serde::de::Visitor<'de> for Unique {
        type Value = BTreeMap<String, Saved>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("unique repositories")
        }
        fn visit_map<M: serde::de::MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
            let mut entries = BTreeMap::new();
            while let Some((key, value)) = map.next_entry()? {
                if entries.insert(key, value).is_some() {
                    return Err(serde::de::Error::custom(INVALID));
                }
            }
            Ok(entries)
        }
    }
    d.deserialize_map(Unique)
}

fn normalized(note: &str) -> &str {
    // Match JavaScript trim, including BOM and excluding NEXT LINE.
    if note
        .chars()
        .all(|c| c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace()))
    {
        ""
    } else {
        note
    }
}

impl Entry {
    fn valid(&self, len: usize) -> bool {
        self.key.valid(len)
            && Uuid::parse_str(&self.id).is_ok_and(|id| id.to_string() == self.id && self.id.as_bytes()[14] == b'4')
            && self.note.len() <= MAX_NOTE
            && normalized(&self.note) == self.note
            && self.added_at <= MAX_SAFE
            && self.note_revision <= MAX_SAFE
            && self.commit_time.is_none_or(|t| t.unsigned_abs() <= MAX_SAFE)
            && self.last_linked_ref.as_ref().is_none_or(|hint| {
                valid_branch(hint)
                    && self
                        .key
                        .branch()
                        .is_some_and(|name| name.starts_with("refs/heads/") != hint.starts_with("refs/heads/"))
            })
    }

    fn edit(&mut self, note: &str, expected: u64) -> CommandResult<bool> {
        let note = normalized(note);
        if self.note == note {
            return Ok(false);
        }
        if self.note_revision != expected {
            return Err(CONFLICT.into());
        }
        self.note = note.into();
        self.note_revision += 1;
        Ok(true)
    }
}

impl Saved {
    fn validate(&self) -> CommandResult<()> {
        let mut ids = HashSet::new();
        let mut keys = HashSet::new();
        let mut order = 0;
        let mut collapsed = HashSet::new();
        if !matches!(self.oid_length, 40 | 64)
            || self.revision > MAX_SAFE
            || !(1..=MAX_SAFE).contains(&self.next_order)
            || self.preferences.collapsed.iter().any(|g| !collapsed.insert(g))
        {
            return Err(INVALID.into());
        }
        for e in &self.entries {
            if e.note.len() > MAX_NOTE {
                return Err("A personal note can contain at most 16 KiB of UTF-8 text.".into());
            }
            if !e.valid(self.oid_length)
                || !ids.insert(&e.id)
                || !keys.insert(&e.key)
                || e.added_order <= order
                || e.added_order >= self.next_order
            {
                return Err(INVALID.into());
            }
            order = e.added_order;
        }
        Ok(())
    }

    fn snapshot(self, repository_key: String) -> Snapshot {
        Snapshot {
            repository_key,
            revision: self.revision,
            entries: self.entries,
            preferences: self.preferences,
        }
    }
}

fn load(file: &Path) -> CommandResult<Store> {
    let text = match settings::read_limited(file, MAX_FILE) {
        Ok(data) => data,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Store {
                version: VERSION,
                repositories: BTreeMap::new(),
            });
        }
        Err(_) => return Err("Can't read favorites.json.".into()),
    };
    let store: Store = serde_json::from_str(&text).map_err(|_| INVALID)?;
    if store.version != VERSION {
        return Err("Unsupported favorites.json version.".into());
    }
    for (key, saved) in &store.repositories {
        if key.is_empty() {
            return Err(INVALID.into());
        }
        saved.validate()?;
    }
    Ok(store)
}

fn repository_key(repo: &Repo) -> CommandResult<String> {
    turns::canonical(&repo.common_dir())
        .into_os_string()
        .into_string()
        .map_err(|_| UNAVAILABLE.into())
}

fn read_saved(file: &Path, key: &str, len: usize) -> CommandResult<Saved> {
    let _guard = settings::read_guard(file).map_err(|_| "Can't lock favorites.json.")?;
    let saved = load(file)?.repositories.remove(key).unwrap_or_else(|| Saved {
        oid_length: len,
        next_order: 1,
        ..Saved::default()
    });
    if saved.oid_length != len {
        return Err(INVALID.into());
    }
    Ok(saved)
}

type Branches = HashMap<String, Option<String>>;

fn available(repo: &Repo, key: &Key, source: Option<&str>, branches: &Branches) -> CommandResult<bool> {
    if !key.valid(repo.oid_hex_len()) || (source.is_some() && !matches!(key, Key::File { .. })) {
        return Err(INVALID.into());
    }
    match key {
        Key::Commit { oid } => repo.favorite_commit(oid),
        Key::File { path } => repo.favorite_path(path, source),
        Key::Branch { r#ref } => return Ok(branches.contains_key(r#ref)),
    }
    .map_err(|_| UNAVAILABLE.into())
}

impl Change {
    fn check(&self, repo: &Repo, saved: &Saved) -> CommandResult<Branches> {
        let target = match self {
            Self::Add { target, .. } | Self::Relink { target, .. } => Some(&target.key),
            Self::UndoRelink { original_target, .. } => Some(&original_target.key),
            Self::RestoreDraft { entry, .. } | Self::UndoRemove { entry, .. } => Some(&entry.key),
            Self::RefreshLinks => None,
            _ => return Ok(Branches::new()),
        };
        let fresh = repo.reopen().map_err(|_| UNAVAILABLE)?;
        if repository_key(&fresh)? != repository_key(repo)? || fresh.oid_hex_len() != saved.oid_length {
            return Err(CONFLICT.into());
        }
        let repo = fresh;
        let branches = if matches!(self, Self::RefreshLinks) || target.and_then(Key::branch).is_some() {
            // Confirm missing former partners too. A dangling upstream looks gone in
            // tracking output even though its ref still exists.
            let mut names: Vec<_> = saved
                .entries
                .iter()
                .flat_map(|e| [e.key.branch(), e.last_linked_ref.as_deref()])
                .flatten()
                .collect();
            if let Some(name) = target.and_then(Key::branch) {
                if !valid_branch(name) {
                    return Err(INVALID.into());
                }
                names.push(name);
            }
            names.sort_unstable();
            names.dedup();
            repo.favorite_branches(&names).map_err(|_| UNAVAILABLE)?
        } else {
            Branches::new()
        };
        match self {
            Self::Add { target, .. } => {
                if let Some(source) = target.source_oid.as_deref() {
                    let key = Key::Commit { oid: source.into() };
                    if !matches!(target.key, Key::File { .. }) || !key.valid(saved.oid_length) {
                        return Err(INVALID.into());
                    }
                    // A saved commit keeps All Changes even after leaving public history.
                    if !saved.entries.iter().any(|entry| entry.key == key)
                        && !repo.favorite_commit(source).map_err(|_| UNAVAILABLE)?
                    {
                        return Err(UNAVAILABLE.into());
                    }
                }
                if !available(&repo, &target.key, target.source_oid.as_deref(), &branches)? {
                    return Err(UNAVAILABLE.into());
                }
            }
            Self::Relink {
                id,
                expected_key,
                target,
            } => {
                if !saved.entries.iter().any(|e| e.id == *id && e.key == *expected_key) {
                    return Err(CONFLICT.into());
                }
                if target.source_oid.is_some()
                    || !available(&repo, &target.key, None, &branches)?
                    || available(&repo, expected_key, None, &branches)?
                {
                    return Err(UNAVAILABLE.into());
                }
            }
            _ => {}
        }
        Ok(branches)
    }
}

impl Entry {
    fn refresh(&mut self, branches: &Branches) -> bool {
        if let Some(name) = self.key.branch()
            && let Some(link) = branches.get(name)
            && self.last_linked_ref != *link
        {
            self.last_linked_ref = link.clone();
            return true;
        }
        false
    }
}

impl Saved {
    fn vacant(&self, key: &Key, branches: &Branches, allowed_alias: Option<(&str, &Key)>) -> CommandResult<()> {
        let alias = key.branch().and_then(|name| branches.get(name)?.as_deref());
        for existing in &self.entries {
            if existing.key == *key
                || (alias.is_some()
                    && existing.key.branch() == alias
                    && allowed_alias != Some((&existing.id, &existing.key)))
            {
                return Err(CONFLICT.into());
            }
        }
        Ok(())
    }

    fn restore(&mut self, mut entry: Entry, branches: &Branches, partner: Option<&Partner>) -> CommandResult<()> {
        self.vacant(&entry.key, branches, partner.map(|p| (p.id.as_str(), &p.key)))?;
        if self
            .entries
            .iter()
            .any(|e| e.id == entry.id || e.added_order == entry.added_order)
        {
            return Err(CONFLICT.into());
        }
        entry.refresh(branches);
        let at = self.entries.partition_point(|e| e.added_order < entry.added_order);
        self.entries.insert(at, entry);
        Ok(())
    }

    fn apply(&mut self, change: Change, branches: &Branches) -> CommandResult<bool> {
        match change {
            Change::Add { target, note } => {
                self.vacant(&target.key, branches, None)?;
                let mut entry = Entry {
                    id: Uuid::new_v4().to_string(),
                    key: target.key,
                    added_order: self.next_order,
                    added_at: SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map_err(|_| INVALID)?
                        .as_secs(),
                    note: normalized(&note).into(),
                    note_revision: 0,
                    label: target.label,
                    author: target.author,
                    commit_time: target.commit_time,
                    last_linked_ref: None,
                };
                entry.refresh(branches);
                self.entries.push(entry);
                self.next_order += 1;
            }
            Change::Edit {
                id,
                expected_note_revision,
                note,
            } => {
                let entry = self.entries.iter_mut().find(|e| e.id == id).ok_or(CONFLICT)?;
                return entry.edit(&note, expected_note_revision);
            }
            Change::Remove { id } => {
                let index = self.entries.iter().position(|e| e.id == id).ok_or(CONFLICT)?;
                self.entries.remove(index);
            }
            Change::UndoRemove {
                entry,
                previous_partner,
            } => self.restore(entry, branches, previous_partner.as_ref())?,
            Change::RestoreDraft { mut entry, note } => {
                if !entry.valid(self.oid_length) {
                    return Err(INVALID.into());
                }
                entry.edit(&note, entry.note_revision)?;
                self.restore(entry, branches, None)?;
            }
            Change::Relink {
                id,
                expected_key,
                target,
            }
            | Change::UndoRelink {
                id,
                expected_key,
                original_target: target,
            } => {
                if std::mem::discriminant(&expected_key) != std::mem::discriminant(&target.key) {
                    return Err(INVALID.into());
                }
                // A returning branch can now be paired with this very entry.
                self.vacant(&target.key, branches, Some((&id, &expected_key)))?;
                let entry = self
                    .entries
                    .iter_mut()
                    .find(|e| e.id == id && e.key == expected_key)
                    .ok_or(CONFLICT)?;
                entry.key = target.key;
                entry.label = target.label;
                entry.author = target.author;
                entry.commit_time = target.commit_time;
                entry.last_linked_ref = target.last_linked_ref;
                entry.refresh(branches);
            }
            Change::RefreshLinks => {
                let mut changed = false;
                for e in &mut self.entries {
                    changed |= e.refresh(branches);
                }
                return Ok(changed);
            }
            Change::SetPreferences { preferences } => {
                if self.preferences == preferences {
                    return Ok(false);
                }
                self.preferences = preferences;
            }
            Change::Clear => {
                if self.entries.is_empty() {
                    return Ok(false);
                }
                self.entries.clear();
            }
        }
        Ok(true)
    }
}

// Git runs between the optimistic read and the revision check under the cross-process lock.
fn update(
    file: &Path,
    key: String,
    len: usize,
    revision: u64,
    mut ensure: impl FnMut() -> CommandResult<()>,
    apply: impl FnOnce(&mut Saved) -> CommandResult<bool>,
) -> CommandResult<(Snapshot, bool)> {
    let _guard = settings::write_guard(file).map_err(|_| "Can't lock favorites.json.")?;
    let mut store = load(file)?;
    let saved = store.repositories.entry(key.clone()).or_insert_with(|| Saved {
        oid_length: len,
        next_order: 1,
        ..Saved::default()
    });
    if saved.revision != revision || saved.oid_length != len {
        return Err(CONFLICT.into());
    }
    let changed = apply(saved)?;
    if changed {
        saved.revision += 1;
        saved.validate()?;
        let mut text = serde_json::to_string(&store).map_err(|_| INVALID)?;
        text.push('\n');
        if text.len() > MAX_FILE {
            return Err("Favorites storage limit reached (16 MiB).".into());
        }
        let mut stage = settings::stage_unique(file, &text).map_err(|_| "Can't write favorites.json.")?;
        ensure()?;
        stage.commit().map_err(|_| "Can't write favorites.json.")?;
    }
    Ok((
        store
            .repositories
            .remove(&key)
            .expect("current repository")
            .snapshot(key),
        changed,
    ))
}

fn access(
    file: &Path,
    repo: &Repo,
    request: Option<Request>,
    mut ensure: impl FnMut() -> CommandResult<()>,
) -> CommandResult<(Snapshot, bool)> {
    ensure()?;
    let key = repository_key(repo)?;
    let len = repo.oid_hex_len();
    let saved = read_saved(file, &key, len)?;
    let Some(request) = request else {
        return Ok((saved.snapshot(key), false));
    };
    if request.repository_key != key || request.expected_revision != saved.revision {
        return Err(CONFLICT.into());
    }
    if matches!(request.change, Change::RefreshLinks) && !saved.entries.iter().any(|e| e.key.branch().is_some()) {
        return Ok((saved.snapshot(key), false));
    }
    let branches = request.change.check(repo, &saved)?;
    drop(saved);
    update(file, key, len, request.expected_revision, ensure, |saved| {
        saved.apply(request.change, &branches)
    })
}

pub(crate) fn location(window: &RepoRequest) -> CommandResult<PathBuf> {
    window
        .path()
        .app_config_dir()
        .map(|dir| dir.join(FILE))
        .map_err(|_| "Can't locate favorites.json.".into())
}

pub(crate) fn publish(window: &RepoRequest, snapshot: &Snapshot, changed: bool) -> CommandResult<()> {
    window.ensure_open()?;
    if changed {
        let _ = window
            .app_handle()
            .emit("favorites-changed", (&snapshot.repository_key, snapshot.revision));
    }
    Ok(())
}

async fn run(window: RepoRequest, request: Option<Request>) -> CommandResult<Snapshot> {
    let repo = current(&window.state::<Session>(), &window)?;
    let file = location(&window)?;
    let requester = window.clone();
    let (snapshot, changed) =
        tauri::async_runtime::spawn_blocking(move || access(&file, &repo, request, || requester.ensure_open()))
            .await
            .map_err(|_| "Could not open Favorites.")??;
    publish(&window, &snapshot, changed)?;
    Ok(snapshot)
}

#[tauri::command]
pub(crate) async fn favorites(window: RepoRequest) -> CommandResult<Snapshot> {
    run(window, None).await
}

#[tauri::command]
pub(crate) async fn change_favorite(window: RepoRequest, request: serde_json::Value) -> CommandResult<Snapshot> {
    run(window, Some(serde_json::from_value(request).map_err(|_| INVALID)?)).await
}
