//! Saved comparison requests for each working directory, shared across repository tabs.

use std::collections::BTreeMap;
use std::fs::File;
use std::io;
use std::path::Path;
use std::sync::RwLock;

use oxbow_core::{CompareMode, WorkingScope};
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};

use crate::CommandResult;
use crate::session::{RepoRequest, Session};

const FILE: &str = "recent-comparisons.json";
const LIMIT: usize = 5;

// Order both reads and replacements. A response overtaken by Clear must not restore old entries.
static REVISION: RwLock<u64> = RwLock::new(0);
const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_REPOS: usize = 1024;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Side {
    Reference { r#ref: String },
    Commit { id: String, summary: String },
    WorkingCopy { scope: WorkingScope },
}

impl Side {
    fn is_revision(&self) -> bool {
        match self {
            Self::Reference { r#ref } => {
                r#ref.len() <= 4096
                    && oxbow_core::valid_reference(r#ref)
                    && ["refs/heads/", "refs/remotes/", "refs/tags/"]
                        .iter()
                        .any(|prefix| r#ref.strip_prefix(prefix).is_some_and(|name| !name.is_empty()))
            }
            Self::Commit { id, summary } => {
                summary.len() <= 16384 && matches!(id.len(), 40 | 64) && id.bytes().all(|c| c.is_ascii_hexdigit())
            }
            Self::WorkingCopy { .. } => false,
        }
    }

    fn same(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Commit { id: a, .. }, Self::Commit { id: b, .. }) => a.eq_ignore_ascii_case(b),
            _ => self == other,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct Query {
    base: Side,
    target: Side,
    mode: CompareMode,
}

impl Query {
    fn valid(&self) -> bool {
        self.base.is_revision()
            && !self.base.same(&self.target)
            && match self.target {
                Side::WorkingCopy { .. } => self.mode == CompareMode::Tips,
                _ => self.target.is_revision(),
            }
    }

    fn same(&self, other: &Self) -> bool {
        self.mode == other.mode && self.base.same(&other.base) && self.target.same(&other.target)
    }
}

enum Change {
    Read,
    Remember(Query),
    Remove(Query),
    Clear,
}

#[derive(Serialize)]
pub(crate) struct History {
    revision: u64,
    items: Vec<Query>,
    #[serde(skip)]
    changed: bool,
}

fn load(file: &Path) -> CommandResult<BTreeMap<String, Vec<Query>>> {
    let text = match crate::settings::read_limited(file, MAX_BYTES) {
        Ok(data) => data,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(err) => return Err(format!("Can't read {FILE}: {err}.")),
    };
    if text.trim().is_empty() {
        return Ok(BTreeMap::new());
    }
    let saved: BTreeMap<String, serde_json::Value> =
        serde_json::from_str(&text).map_err(|err| format!("Can't read {FILE}: {err}."))?;
    if saved.len() > MAX_REPOS {
        return Err(format!("Too many repositories in {FILE}."));
    }
    // An obsolete entry must not make all other worktrees unreadable.
    Ok(saved
        .into_iter()
        .filter_map(|(key, value)| {
            let serde_json::Value::Array(entries) = value else {
                return None;
            };
            let items: Vec<_> = entries
                .into_iter()
                .filter_map(|v| serde_json::from_value(v).ok())
                .filter(Query::valid)
                .take(LIMIT)
                .collect();
            (!items.is_empty()).then_some((key, items))
        })
        .collect())
}

fn open_existing(path: &Path) -> io::Result<Option<File>> {
    match File::open(path) {
        Ok(file) => Ok(Some(file)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

// Readers never create files. For an older history without a lock, coordinate via
// the JSON file until the first writer installs the permanent sibling.
fn read_guard(file: &Path) -> io::Result<Option<File>> {
    let path = file.with_extension("lock");
    let guard = if let Some(guard) = open_existing(&path)? {
        guard
    } else {
        let Some(legacy) = open_existing(file)? else {
            return Ok(None);
        };
        legacy.lock_shared()?;
        if !path.try_exists()? {
            return Ok(Some(legacy));
        }
        drop(legacy);
        File::open(path)?
    };
    guard.lock_shared()?;
    Ok(Some(guard))
}

fn write_guard(file: &Path) -> io::Result<File> {
    std::fs::create_dir_all(file.parent().expect("config directory"))?;
    let mut options = std::fs::OpenOptions::new();
    options.create(true).truncate(false).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let guard = options.open(file.with_extension("lock"))?;
    guard.lock()?;
    // Drain readers that started before the sibling existed. Release this handle
    // before renaming the JSON on Windows. New readers wait on the sibling.
    if let Some(legacy) = open_existing(file)? {
        legacy.lock()?;
    }
    Ok(guard)
}

fn read(file: &Path, key: &str) -> CommandResult<History> {
    let revision = REVISION.read().expect("recent comparisons lock");
    let guard = read_guard(file).map_err(|e| format!("Can't lock {FILE}: {e}."))?;
    let items = if guard.is_some() {
        load(file)?.remove(key).unwrap_or_default()
    } else {
        Vec::new()
    };
    Ok(History {
        revision: *revision,
        items,
        changed: false,
    })
}

fn access(file: &Path, key: &str, change: Change) -> CommandResult<History> {
    if matches!(change, Change::Read) {
        return read(file, key);
    }
    if let Change::Remember(query) | Change::Remove(query) = &change
        && !query.valid()
    {
        return Err("Invalid comparison.".into());
    }
    if !matches!(change, Change::Remember(_)) {
        // A no-op needs neither a writable config directory nor a new lock file.
        // Re-read under the process lock below before making any actual change.
        let current = read(file, key)?;
        if current.items.is_empty()
            || matches!(&change, Change::Remove(query) if !current.items.iter().any(|entry| entry.same(query)))
        {
            return Ok(current);
        }
    }
    let mut revision = REVISION.write().expect("recent comparisons lock");
    let _guard = write_guard(file).map_err(|e| format!("Can't lock {FILE}: {e}."))?;
    let mut saved = load(file)?;
    let mut items = saved.remove(key).unwrap_or_default();
    let before = items.clone();
    match change {
        Change::Read => unreachable!(),
        Change::Clear => items.clear(),
        Change::Remember(ref query) | Change::Remove(ref query) => {
            items.retain(|entry| !entry.same(query));
            if let Change::Remember(query) = change {
                items.insert(0, query);
                items.truncate(LIMIT);
            }
        }
    }
    if items == before {
        return Ok(History {
            revision: *revision,
            items,
            changed: false,
        });
    }
    if !items.is_empty() {
        saved.insert(key.to_owned(), items.clone());
    }
    let text = serde_json::to_string_pretty(&saved).map_err(|err| err.to_string())?;
    if text.len() >= MAX_BYTES || saved.len() > MAX_REPOS {
        return Err(format!("Storage limit reached for {FILE}."));
    }
    crate::settings::stage_unique(file, &(text + "\n"))
        .and_then(|mut stage| stage.commit())
        .map_err(|err| format!("Can't write {FILE}: {err}."))?;
    *revision += 1;
    Ok(History {
        revision: *revision,
        items,
        changed: true,
    })
}

fn check_key(workdir: &Path, canonical_path: &str) -> CommandResult<()> {
    if workdir.to_string_lossy() != canonical_path {
        return Err("The repository changed.".into());
    }
    Ok(())
}

async fn history(window: RepoRequest, canonical_path: String, change: Change) -> CommandResult<History> {
    window
        .state::<Session>()
        .slot(&window, |slot| check_key(&slot.workdir, &canonical_path))
        .ok_or("No repository is open")??;
    let file = window
        .path()
        .app_config_dir()
        .map_err(|err| err.to_string())?
        .join(FILE);
    let requester = window.clone();
    let (result, key) = tauri::async_runtime::spawn_blocking(move || {
        requester.ensure_open()?;
        access(&file, &canonical_path, change).map(|result| (result, canonical_path))
    })
    .await
    .map_err(|err| err.to_string())??;
    if result.changed {
        // Only matching tabs read the new list. Commit titles stay out of global events.
        let _ = window
            .app_handle()
            .emit("recent-comparisons-changed", (key, result.revision));
    }
    window.ensure_open()?;
    Ok(result)
}

#[tauri::command]
pub(crate) async fn recent_comparisons(window: RepoRequest, canonical_path: String) -> CommandResult<History> {
    history(window, canonical_path, Change::Read).await
}

#[tauri::command]
pub(crate) async fn remember_comparison(
    window: RepoRequest,
    canonical_path: String,
    query: Query,
) -> CommandResult<History> {
    history(window, canonical_path, Change::Remember(query)).await
}

#[tauri::command]
pub(crate) async fn remove_recent_comparison(
    window: RepoRequest,
    canonical_path: String,
    query: Query,
) -> CommandResult<History> {
    history(window, canonical_path, Change::Remove(query)).await
}

#[tauri::command]
pub(crate) async fn clear_recent_comparisons(window: RepoRequest, canonical_path: String) -> CommandResult<History> {
    history(window, canonical_path, Change::Clear).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn repository_key(path: &Path) -> String {
        crate::session::workdir_key(path).display().to_string()
    }

    fn folder(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("oxbow-comparisons-{name}-{}", std::process::id()));
        fs::create_dir(&path).unwrap();
        path
    }

    fn query(n: u32) -> Query {
        serde_json::from_value(serde_json::json!({
            "base": {"kind":"reference", "ref":"refs/heads/main"},
            "target": {"kind":"commit", "id":format!("{n:040x}"), "summary":"Same title"},
            "mode":"tips"
        }))
        .unwrap()
    }

    #[test]
    fn history_contract() {
        let contract: serde_json::Value = serde_json::from_str(include_str!("../../tests/contract.json")).unwrap();
        let json = serde_json::to_value(History {
            revision: 1,
            items: vec![query(1)],
            changed: true,
        })
        .unwrap();
        let mut keys: Vec<_> = json.as_object().unwrap().keys().collect();
        keys.sort();
        assert_eq!(serde_json::json!(keys), contract["ComparisonHistory"]);
    }

    #[test]
    fn validates_both_sides_and_repository_identity() {
        let mut entry = query(10);
        let mut upper = entry.clone();
        if let Side::Commit { id, .. } = &mut upper.target {
            id.make_ascii_uppercase();
        }
        assert!(entry.same(&upper));
        entry.base = upper.target;
        assert!(!entry.valid());
        let local = Side::WorkingCopy {
            scope: WorkingScope::AllChanges,
        };
        assert!(
            !Query {
                base: local.clone(),
                ..query(1)
            }
            .valid()
        );
        assert!(
            !Query {
                target: local,
                mode: CompareMode::Split,
                ..query(1)
            }
            .valid()
        );
        for name in [
            "refs/heads/..",
            "refs/heads/",
            "refs/tags/bad name",
            "refs/remotes/a\0b",
            &format!("refs/heads/{}", "a".repeat(4096)),
        ] {
            assert!(!Side::Reference { r#ref: name.into() }.is_revision());
        }
        let mut long = query(10);
        if let Side::Commit { summary, .. } = &mut long.target {
            *summary = "x".repeat(16385);
        }
        assert!(!long.valid());
        assert!(check_key(Path::new("one"), "two").is_err());
        assert!(check_key(Path::new("one"), "one").is_ok());
    }

    #[test]
    fn reads_empty_and_mixed_lists_without_rewriting_noops() {
        let dir = folder("empty");
        let file = dir.join(FILE);
        for change in [Change::Clear, Change::Remove(query(1))] {
            assert!(!access(&file, "none", change).unwrap().changed);
            assert!(!file.exists());
        }
        for bytes in ["", "  \n\t"] {
            fs::write(&file, bytes).unwrap();
            assert!(access(&file, "here", Change::Read).unwrap().items.is_empty());
        }
        let entries = serde_json::json!({"bad": null, "here": [false, {"mode":"unknown"}, query(1),query(2),query(3),query(4),query(5),query(6)]});
        fs::write(&file, entries.to_string()).unwrap();
        let result = access(&file, "here", Change::Read).unwrap();
        assert_eq!(result.items, [query(1), query(2), query(3), query(4), query(5)]);
        for change in [Change::Clear, Change::Remove(query(1))] {
            assert!(!access(&file, "other", change).unwrap().changed);
        }
        assert!(!access(&file, "here", Change::Remove(query(7))).unwrap().changed);
        assert!(!file.with_extension("lock").exists());
        assert_eq!(fs::read_to_string(&file).unwrap(), entries.to_string());
        assert!(access(&file, "here", Change::Remember(query(7))).unwrap().changed);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for path in [file.clone(), file.with_extension("lock")] {
                assert_eq!(fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o600);
            }
        }
        fs::write(&file, " ".repeat(MAX_BYTES + 1)).unwrap();
        assert!(access(&file, "here", Change::Clear).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn readers_share_a_lock_and_exclude_writers_without_creating_a_file() {
        let dir = folder("read-lock");
        let file = dir.join(FILE);
        let lock = file.with_extension("lock");
        assert!(read_guard(&file).unwrap().is_none());
        assert!(!lock.exists());
        fs::write(&file, "{}").unwrap();
        for path in [&file, &lock] {
            let first = read_guard(&file).unwrap().unwrap();
            let second = File::open(path).unwrap();
            second.try_lock_shared().unwrap();
            second.unlock().unwrap();
            drop(second);
            let writer = File::options().write(true).open(path).unwrap();
            assert!(matches!(writer.try_lock(), Err(std::fs::TryLockError::WouldBlock)));
            first.unlock().unwrap();
            drop(first);
            writer.try_lock().unwrap();
            drop(writer);
            if path == &file {
                assert!(!lock.exists());
                access(&file, "here", Change::Remember(query(1))).unwrap();
            }
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn recent_comparisons_survive_reopen() {
        let dir = folder("reopen");
        let file = dir.join(FILE);
        let key = repository_key(&dir);
        assert!(access(&file, &key, Change::Read).unwrap().items.is_empty());
        for n in 1..=6 {
            access(&file, &key, Change::Remember(query(n))).unwrap();
        }
        let mut repeat = query(3);
        if let Side::Commit { summary, .. } = &mut repeat.target {
            *summary = "New title".to_owned();
        }
        access(&file, &key, Change::Remember(repeat.clone())).unwrap();
        let saved = access(&dir.join(FILE), &repository_key(&dir.join(".")), Change::Read).unwrap();
        assert_eq!(saved.items, [repeat, query(6), query(5), query(4), query(2)]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn direction_mode_and_working_scope_are_distinct() {
        let dir = folder("identity");
        let file = dir.join(FILE);
        let key = repository_key(&dir);
        let mut reverse = query(1);
        std::mem::swap(&mut reverse.base, &mut reverse.target);
        let split = Query {
            mode: CompareMode::Split,
            ..query(1)
        };
        let local = |scope| Query {
            target: Side::WorkingCopy { scope },
            ..query(1)
        };
        let queries = [
            query(1),
            reverse,
            split,
            local(WorkingScope::AllChanges),
            local(WorkingScope::StagedOnly),
        ];
        for q in queries.iter().rev() {
            access(&file, &key, Change::Remember(q.clone())).unwrap();
        }
        assert_eq!(access(&file, &key, Change::Read).unwrap().items, queries);
        let mut selected = query(1);
        if let Side::Commit { summary, .. } = &mut selected.target {
            *summary = "Earlier title".into();
        }
        let removed = access(&file, &key, Change::Remove(selected)).unwrap();
        assert_eq!(removed.items, queries[1..]);
        access(&file, &key, Change::Remove(local(WorkingScope::AllChanges))).unwrap();
        let kept = access(&file, &key, Change::Read).unwrap();
        assert_eq!(kept.items, [queries[1].clone(), queries[2].clone(), queries[4].clone()]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn remove_uses_identity_after_reordering_and_forgets_only_one_worktree() {
        let dir = folder("remove");
        let file = dir.join(FILE);
        for key in ["here", "there"] {
            access(&file, key, Change::Remember(query(1))).unwrap();
        }
        access(&file, "here", Change::Remember(query(2))).unwrap();
        for _ in 0..2 {
            let result = access(&file, "here", Change::Remove(query(1))).unwrap();
            assert_eq!(result.items, [query(2)]);
        }
        access(&file, "here", Change::Remove(query(2))).unwrap();
        let saved: BTreeMap<String, Vec<Query>> = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert_eq!(saved, BTreeMap::from([("there".into(), vec![query(1)])]));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn only_complete_revision_names_can_be_saved() {
        let dir = folder("names");
        let file = dir.join(FILE);
        let reference = |name: &str| Query {
            base: Side::Reference { r#ref: name.into() },
            ..query(1)
        };
        let mut short = query(1);
        if let Side::Commit { id, .. } = &mut short.target {
            id.truncate(7);
        }
        for invalid in [reference("main"), short] {
            assert!(access(&file, "repo", Change::Remember(invalid)).is_err());
        }
        assert!(!file.exists());
        let tag = reference("refs/tags/main");
        access(&file, "repo", Change::Remember(query(1))).unwrap();
        access(&file, "repo", Change::Remember(tag.clone())).unwrap();
        assert_eq!(access(&file, "repo", Change::Read).unwrap().items, [tag, query(1)]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn clear_is_scoped_to_one_repository() {
        let dir = folder("clear");
        let file = dir.join(FILE);
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .current_dir(&dir)
                .args(["-c", "user.name=Test", "-c", "user.email=test@example.com"])
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        };
        git(&["init", "-q", "-b", "main", "repo"]);
        git(&["-C", "repo", "commit", "--allow-empty", "-m", "root"]);
        git(&["clone", "-q", "repo", "other/repo"]);
        git(&["-C", "repo", "worktree", "add", "--detach", "../linked"]);
        let key = |path| repository_key(oxbow_core::Repo::open(dir.join(path)).unwrap().workdir());
        for (i, path) in ["repo", "other/repo", "linked"].into_iter().enumerate() {
            access(&file, &key(path), Change::Remember(query(i as u32))).unwrap();
        }
        let alias = repository_key(&dir.join("linked/../repo"));
        assert_eq!(access(&file, &alias, Change::Read).unwrap().items, [query(0)]);
        access(&file, &alias, Change::Clear).unwrap();
        assert!(access(&file, &key("repo"), Change::Read).unwrap().items.is_empty());
        assert_eq!(
            access(&file, &key("other/repo"), Change::Read).unwrap().items,
            [query(1)]
        );
        assert_eq!(access(&file, &key("linked"), Change::Read).unwrap().items, [query(2)]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn concurrent_updates_keep_the_latest_order() {
        let dir = folder("concurrent");
        let file = dir.join(FILE);
        let mut written = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..12)
                .map(|i| {
                    let file = &file;
                    scope.spawn(move || {
                        (
                            access(file, "repo", Change::Remember(query(i))).unwrap().revision,
                            query(i),
                        )
                    })
                })
                .collect();
            handles.into_iter().map(|h| h.join().unwrap()).collect::<Vec<_>>()
        });
        written.sort_by_key(|(revision, _)| std::cmp::Reverse(*revision));
        let expected = written.into_iter().take(5).map(|(_, item)| item).collect::<Vec<_>>();
        assert_eq!(access(&file, "repo", Change::Read).unwrap().items, expected);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn read_and_write_errors_preserve_existing_data() {
        let dir = folder("errors");
        let file = dir.join(FILE);
        assert!(access(&dir, "repo", Change::Read).is_err());
        fs::write(&file, "broken").unwrap();
        for change in [Change::Read, Change::Clear, Change::Remember(query(1))] {
            assert!(access(&file, "repo", change).is_err());
        }
        assert_eq!(fs::read_to_string(&file).unwrap(), "broken");
        fs::write(&file, "{}").unwrap();
        access(&file, "repo", Change::Remember(query(2))).unwrap();
        fs::remove_file(file.with_extension("lock")).unwrap();
        fs::create_dir(file.with_extension("lock")).unwrap();
        assert!(access(&file, "repo", Change::Clear).is_err());
        assert_eq!(access(&file, "repo", Change::Read).unwrap().items, [query(2)]);
        fs::remove_dir_all(dir).unwrap();
    }
}
