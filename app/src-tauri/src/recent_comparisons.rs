//! Saved comparison requests for each working directory, shared across repository tabs.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

use oxbow_core::{CompareMode, WorkingScope};
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};

use crate::CommandResult;
use crate::session::{RepoRequest, Session, current, workdir_key};

const FILE: &str = "recent-comparisons.json";
const LIMIT: usize = 5;

// Order both reads and replacements. A response overtaken by Clear must not restore old entries.
static REVISION: Mutex<u64> = Mutex::new(0);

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
            Self::Reference { r#ref } => ["refs/heads/", "refs/remotes/", "refs/tags/"]
                .iter()
                .any(|prefix| r#ref.strip_prefix(prefix).is_some_and(|name| !name.is_empty())),
            Self::Commit { id, .. } => matches!(id.len(), 40 | 64) && id.bytes().all(|c| c.is_ascii_hexdigit()),
            Self::WorkingCopy { .. } => false,
        }
    }

    fn same(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Commit { id: a, .. }, Self::Commit { id: b, .. }) => a == b,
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
}

fn repository_key(path: &Path) -> String {
    workdir_key(path).display().to_string()
}

fn access(file: &Path, key: &str, change: Change) -> CommandResult<History> {
    let mut revision = REVISION.lock().expect("recent comparisons lock");
    let mut saved: BTreeMap<String, Vec<Query>> = match std::fs::read(file) {
        Ok(data) => serde_json::from_slice(&data).map_err(|err| format!("Can't read {FILE}: {err}."))?,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
        Err(err) => return Err(format!("Can't read {FILE}: {err}.")),
    };
    let mut items = saved.remove(key).unwrap_or_default();
    if !items.iter().all(Query::valid) {
        return Err(format!("Invalid comparison in {FILE}."));
    }
    items.truncate(LIMIT);
    match change {
        Change::Read => {
            return Ok(History {
                revision: *revision,
                items,
            });
        }
        Change::Clear => items.clear(),
        Change::Remember(ref query) | Change::Remove(ref query) => {
            if !query.valid() {
                return Err("Invalid comparison.".into());
            }
            items.retain(|entry| !entry.same(query));
            if let Change::Remember(query) = change {
                items.insert(0, query);
                items.truncate(LIMIT);
            }
        }
    }
    if !items.is_empty() {
        saved.insert(key.to_owned(), items.clone());
    }
    let text = serde_json::to_string_pretty(&saved).map_err(|err| err.to_string())?;
    crate::settings::replace(file, &(text + "\n")).map_err(|err| format!("Can't write {FILE}: {err}."))?;
    *revision += 1;
    Ok(History {
        revision: *revision,
        items,
    })
}

async fn history(window: RepoRequest, canonical_path: String, change: Change) -> CommandResult<History> {
    let repo = current(&window.state::<Session>(), &window)?;
    let file = window
        .path()
        .app_config_dir()
        .map_err(|err| err.to_string())?
        .join(FILE);
    tauri::async_runtime::spawn_blocking(move || {
        let key = repository_key(repo.workdir());
        if key != canonical_path {
            return Err("The repository changed.".into());
        }
        let notify = !matches!(change, Change::Read);
        let result = access(&file, &key, change)?;
        if notify {
            // Only matching tabs read the new list. Commit titles stay out of global events.
            let _ = window.app_handle().emit("recent-comparisons-changed", key);
        }
        Ok(result)
    })
    .await
    .map_err(|err| err.to_string())?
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
        fs::create_dir(dir.join(format!("{FILE}.new"))).unwrap();
        assert!(access(&file, "repo", Change::Clear).is_err());
        assert_eq!(access(&file, "repo", Change::Read).unwrap().items, [query(2)]);
        fs::remove_dir_all(dir).unwrap();
    }
}
