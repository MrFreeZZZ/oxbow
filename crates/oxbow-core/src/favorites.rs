//! Per-worktree reads and write checks for Favorites. Never use comparison search hits as proof of reachability.
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};

use gix::ObjectId;

use crate::cli::{GitCommand, check_stop, without_lazy_fetch};
use crate::{Error, RefKind, Repo, Result};

#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum FavoriteKey {
    Commit { oid: String },
    Branch { r#ref: String },
    File { path: String },
}

pub fn valid_branch(name: &str) -> bool {
    (name.starts_with("refs/heads/") || name.starts_with("refs/remotes/")) && crate::valid_reference(name)
}

fn valid_oid(oid: &str, len: usize) -> bool {
    matches!(len, 40 | 64)
        && oid.len() == len
        && oid.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        && oid.bytes().any(|c| c != b'0')
}

impl FavoriteKey {
    pub fn branch(&self) -> Option<&str> {
        match self {
            Self::Branch { r#ref } => Some(r#ref),
            _ => None,
        }
    }

    pub fn valid(&self, len: usize) -> bool {
        match self {
            Self::Commit { oid } => valid_oid(oid, len),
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

impl Repo {
    /// Any branch, peeled tag or the current worktree's HEAD, including detached HEAD.
    pub fn favorite_commit(&self, oid: &str) -> Result<bool> {
        check_stop()?;
        if !valid_oid(oid, self.oid_hex_len()) {
            return Ok(false);
        }
        let local = self.local();
        let wanted = ObjectId::from_hex(oid.as_bytes()).map_err(Error::git)?;
        let mut tips = self
            .refs()?
            .into_iter()
            .map(|r| r.target)
            .chain(self.head()?.commit)
            .map(|id| ObjectId::from_hex(id.as_bytes()).map_err(Error::git))
            .collect::<Result<Vec<_>>>()?;
        tips.sort_unstable();
        tips.dedup();
        for entry in local.rev_walk(tips).all().map_err(Error::git)? {
            check_stop()?;
            if entry.map_err(Error::git)?.id == wanted {
                local.find_commit(wanted).map_err(Error::git)?;
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Verify a file in HEAD or an authorized source commit (including deletions).
    /// The caller checks reachability or membership in the current clone's saved commits.
    pub fn favorite_path(&self, path: &str, source: Option<&str>) -> Result<bool> {
        let oid = match source {
            Some(id) if valid_oid(id, self.oid_hex_len()) => id.to_owned(),
            Some(_) => return Ok(false),
            None => match self.head()?.commit {
                Some(id) => id,
                None => return Ok(false),
            },
        };
        let local = self.local();
        let commit = crate::commit::find_commit(&local, &oid)?;
        let contains = |commit: &gix::Commit<'_>| -> Result<bool> {
            Ok(commit
                .tree()
                .map_err(Error::git)?
                .lookup_entry(path.as_bytes().split(|b| *b == b'/'))
                .map_err(Error::git)?
                .is_some_and(|entry| !entry.mode().is_tree()))
        };
        if contains(&commit)? {
            return Ok(true);
        }
        if source.is_some() {
            for id in commit.parent_ids() {
                if contains(&local.find_commit(id).map_err(Error::git)?)? {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    /// Full branch refs and their current one-to-one partners. A partial read cannot
    /// authorize a second star or erase a recovery hint.
    pub fn favorite_branches(&self, requested: &[&str]) -> Result<HashMap<String, Option<String>>> {
        let (refs, complete) = self.checked_refs(&self.local(), None, |_, _| {})?;
        let incomplete = || Error::Git("Could not verify branch references and tracking.".into());
        if !complete {
            return Err(incomplete());
        }
        let mut branches = self.branch_snapshot(&refs)?.branches.ok_or_else(incomplete)?;
        if !self.confirm_missing(requested.iter().copied().filter(|name| !branches.contains_key(*name)))? {
            return Err(incomplete());
        }
        // Keep all fetch destinations for display in History. Only unique live pairs authorize writes.
        let mut locals = HashMap::new();
        for (name, upstream) in &mut branches {
            if let Some(remote) = upstream.take().filter(|r| r.starts_with("refs/remotes/")) {
                locals
                    .entry(remote)
                    .and_modify(|one| *one = None)
                    .or_insert_with(|| Some(name.clone()));
            }
        }
        for (remote, local) in locals {
            if let Some(local) = local
                && branches.contains_key(&remote)
            {
                branches.insert(local.clone(), Some(remote.clone()));
                branches.insert(remote, Some(local));
            }
        }
        Ok(branches)
    }

    /// Share History's tracking read. Only Git knows the local destination of custom fetch refspecs.
    pub(crate) fn branch_snapshot(&self, refs: &[crate::RefInfo]) -> Result<BranchSnapshot> {
        let mut tips = HashMap::new();
        for r in refs {
            let name = match r.kind {
                RefKind::Local => format!("refs/heads/{}", r.name),
                RefKind::Remote => format!("refs/remotes/{}", r.name),
                _ => continue,
            };
            tips.insert(name, r.target.as_str());
        }
        let all = self.run(
            &GitCommand::new([
                "for-each-ref",
                concat!(
                    "--format=%(refname)%00%(objectname)%00%(symref)%00%(upstream)%00",
                    "%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream:track,nobracket)"
                ),
                "refs/heads",
                "refs/remotes",
            ])
            .env("GIT_NO_LAZY_FETCH", "1")
            .require_eof(),
        )?;
        let mut complete = all.stderr.is_empty() && !all.stdout.contains('�');
        let mut tracking = HashMap::new();
        let mut branches = HashMap::new();
        for line in all.stdout.lines() {
            let mut fields = line.splitn(5, '\0');
            let [Some(name), Some(id), Some(sym), Some(upstream), Some(rest)] = std::array::from_fn(|_| fields.next())
            else {
                complete = false;
                continue;
            };
            if !sym.is_empty() {
                if name.starts_with("refs/heads/") {
                    complete = false;
                }
                continue;
            }
            complete &= tips.remove(name) == Some(id);
            let local = name.strip_prefix("refs/heads/");
            if let Some(local) = local
                && let Some(t) = crate::remote::parse_tracking(rest)
            {
                tracking.insert(local.to_owned(), t);
            }
            branches.insert(
                name.to_owned(),
                (local.is_some() && !upstream.is_empty()).then(|| upstream.to_owned()),
            );
        }
        Ok(BranchSnapshot {
            tracking,
            branches: (complete && tips.is_empty()).then_some(branches),
        })
    }
}

#[derive(Debug, Default)]
pub(crate) struct BranchSnapshot {
    pub tracking: HashMap<String, crate::Tracking>,
    pub branches: Option<HashMap<String, Option<String>>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FavoriteStatus {
    Available,
    OutsideHistory,
    Missing,
    Unknown,
}

use FavoriteStatus::*;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FavoriteFact {
    pub key: FavoriteKey,
    pub status: FavoriteStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_time: Option<i64>,
    /// Omitted for other keys; null when the selected commit's ancestry is unknown.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_head: Option<Option<bool>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct FavoriteCursor {
    tip: String,
    offset: u32,
    id: String,
}

/// A single reader owns both the priority queue and the seen set across page boundaries.
pub struct FavoriteWalk {
    repo: Repo,
    walk: crate::history::Walk,
    cursor: FavoriteCursor,
}

impl FavoriteWalk {
    pub fn matches(&self, tip: &str, cursor: &FavoriteCursor) -> bool {
        self.cursor.tip == tip && self.cursor == *cursor && self.walk.has_more()
    }

    pub fn page(&mut self, tip: &str, cursor: Option<&FavoriteCursor>, limit: u32) -> Result<FavoritePage> {
        check_stop()?;
        if !(1..=100).contains(&limit)
            || self.cursor.tip != tip
            || cursor.map_or(self.cursor.offset != 0, |c| !self.matches(tip, c))
        {
            return Err(invalid());
        }
        let local = self.repo.local();
        let mut items = Vec::new();
        for _ in 0..limit {
            check_stop()?;
            let Some(id) = self.walk.next_id(&local)? else { break };
            items.push(crate::CompareCandidate::from_commit(
                &local.find_commit(id).map_err(Error::git)?,
            )?);
        }
        self.cursor.offset = self.cursor.offset.checked_add(items.len() as u32).ok_or_else(invalid)?;
        Ok(FavoritePage {
            items,
            next: self.walk.has_more().then(|| self.cursor.clone()),
        })
    }
}

#[derive(Debug, Serialize)]
pub struct FavoritePage {
    pub items: Vec<crate::CompareCandidate>,
    pub next: Option<FavoriteCursor>,
}

#[derive(Debug, Serialize)]
pub struct FavoriteFileBranch {
    pub r#ref: String,
    pub tip: String,
}

fn invalid() -> Error {
    Error::Git("Invalid Favorites request or repository snapshot changed.".into())
}

fn object_id(oid: &str) -> Result<ObjectId> {
    ObjectId::from_hex(oid.as_bytes()).map_err(Error::git)
}

type PathEntry = (ObjectId, gix::objs::tree::EntryMode);

fn path_entry(tree: &gix::Tree<'_>, path: &str) -> Result<Option<PathEntry>> {
    Ok(tree
        .lookup_entry(path.as_bytes().split(|b| *b == b'/'))
        .map_err(Error::git)?
        .filter(|e| !e.mode().is_tree())
        .map(|e| (e.id().detach(), e.mode())))
}

impl Repo {
    fn check_favorite_head(&self, head: Option<&str>) -> Result<()> {
        let current = self.head()?;
        if current.commit.as_deref() != head {
            return Err(invalid());
        }
        if head.is_none() {
            let name = format!("refs/heads/{}", current.branch.ok_or_else(invalid)?);
            if !self.confirm_missing(std::iter::once(name.as_str()))? {
                return Err(invalid());
            }
        }
        Ok(())
    }

    pub fn favorite_facts(
        &self,
        keys: &[FavoriteKey],
        head: Option<&str>,
        include_file_dates: bool,
        selected_oid: Option<&str>,
    ) -> Result<Vec<FavoriteFact>> {
        check_stop()?;
        if keys.len() > 256
            || keys.iter().any(|key| !key.valid(self.oid_hex_len()))
            || head.is_some_and(|id| !valid_oid(id, self.oid_hex_len()))
            || selected_oid.is_some_and(|id| {
                !keys
                    .iter()
                    .any(|key| matches!(key, FavoriteKey::Commit { oid } if oid == id))
            })
        {
            return Err(invalid());
        }
        without_lazy_fetch(|| self.read_favorite_facts(keys, head, include_file_dates, selected_oid))
    }

    fn read_favorite_facts(
        &self,
        keys: &[FavoriteKey],
        head: Option<&str>,
        include_file_dates: bool,
        selected_oid: Option<&str>,
    ) -> Result<Vec<FavoriteFact>> {
        self.check_favorite_head(head)?;
        let local = self.local();
        let refs = if keys.iter().any(|k| !matches!(k, FavoriteKey::File { .. })) {
            self.refs().ok()
        } else {
            None
        };
        let branches: HashMap<_, _> = refs
            .iter()
            .flatten()
            .filter_map(|r| {
                let prefix = match r.kind {
                    RefKind::Local => "refs/heads/",
                    RefKind::Remote => "refs/remotes/",
                    _ => return None,
                };
                Some((format!("{prefix}{}", r.name), r.target.as_str()))
            })
            .collect();
        let missing: Vec<_> = keys
            .iter()
            .filter_map(FavoriteKey::branch)
            .filter(|name| !branches.contains_key(*name))
            .collect();
        let confirmed = !missing.is_empty()
            && refs.is_some()
            && self
                .favorite_branches(&missing)
                .is_ok_and(|verified| missing.iter().all(|name| !verified.contains_key(*name)));
        check_stop()?;
        let tree = head
            .filter(|_| keys.iter().any(|key| matches!(key, FavoriteKey::File { .. })))
            .and_then(|id| crate::commit::find_commit(&local, id).ok()?.tree().ok());
        let mut wanted: HashMap<ObjectId, Vec<usize>> = HashMap::new();
        let mut paths = Vec::new();
        let mut absent = Vec::new();
        let mut facts = Vec::with_capacity(keys.len());
        for (i, key) in keys.iter().enumerate() {
            check_stop()?;
            let mut fact = FavoriteFact {
                key: key.clone(),
                status: Unknown,
                oid: None,
                label: None,
                author: None,
                commit_time: None,
                in_head: None,
            };
            let oid = match key {
                FavoriteKey::Commit { oid } => {
                    if selected_oid == Some(oid.as_str()) {
                        fact.in_head = Some(None)
                    }
                    Some(oid.as_str())
                }
                FavoriteKey::Branch { r#ref } => {
                    let tip = branches.get(r#ref).copied();
                    if tip.is_none() && confirmed {
                        fact.status = Missing
                    }
                    tip
                }
                FavoriteKey::File { path } => {
                    if head.is_none() {
                        fact.status = Missing
                    }
                    if let Some(tree) = &tree
                        && let Ok(entry) = path_entry(tree, path)
                    {
                        if let Some(entry) = entry {
                            fact.status = Available;
                            fact.oid = head.map(str::to_owned);
                            if include_file_dates {
                                paths.push((i, entry))
                            }
                        } else {
                            fact.status = Missing
                        }
                    }
                    None
                }
            };
            if let Some(oid) = oid {
                let id = object_id(oid)?;
                match local.try_find_object(id) {
                    Ok(None) if key.branch().is_none() => absent.push((i, oid)),
                    Ok(Some(object)) => {
                        if let Ok(commit) = object.try_into_commit()
                            && let Ok(row) = crate::CompareCandidate::from_commit(&commit)
                        {
                            fact.oid = Some(row.id);
                            fact.author = Some(row.author_name);
                            fact.commit_time = commit.time().ok().map(|t| t.seconds);
                            if key.branch().is_some() {
                                fact.status = Available
                            } else {
                                fact.label = Some(row.summary);
                                wanted.entry(id).or_default().push(i);
                            }
                        }
                    }
                    _ => {}
                }
            }
            facts.push(fact);
        }
        if self
            .confirm_missing(absent.iter().map(|(_, oid)| *oid))
            .unwrap_or(false)
        {
            for (i, _) in absent {
                facts[i].status = Missing
            }
        }
        if !wanted.is_empty()
            && let Some(refs) = refs
        {
            let walk = self.favorite_reachability(&local, &refs, head, &mut wanted, &mut facts);
            if matches!(walk, Err(Error::Cancelled)) {
                return Err(Error::Cancelled);
            }
        }
        if let Some(head) = head {
            if !paths.is_empty() {
                file_dates(&local, object_id(head)?, paths, &mut facts)?;
            }
            if let Some(oid) = selected_oid
                && facts.iter().any(|f| f.in_head.is_some() && f.oid.is_some())
            {
                check_stop()?;
                let answer = match self.ancestry(oid, head) {
                    Err(Error::Cancelled) => return Err(Error::Cancelled),
                    result => result.ok(),
                };
                for fact in &mut facts {
                    if fact.in_head.is_some() {
                        fact.in_head = Some(answer)
                    }
                }
            }
        }
        check_stop()?;
        self.check_favorite_head(head)?;
        Ok(facts)
    }

    fn favorite_reachability(
        &self,
        local: &gix::Repository,
        refs: &[crate::RefInfo],
        head: Option<&str>,
        wanted: &mut HashMap<ObjectId, Vec<usize>>,
        facts: &mut [FavoriteFact],
    ) -> Result<()> {
        let mut tips = refs
            .iter()
            .map(|r| r.target.as_str())
            .chain(head)
            .map(object_id)
            .collect::<Result<Vec<_>>>()?;
        tips.sort_unstable();
        tips.dedup();
        if !tips.is_empty() {
            for entry in local.rev_walk(tips.iter().copied()).all().map_err(Error::git)? {
                check_stop()?;
                if let Some(indices) = wanted.remove(&entry.map_err(Error::git)?.id) {
                    for i in indices {
                        facts[i].status = Available
                    }
                    if wanted.is_empty() {
                        return Ok(());
                    }
                }
            }
        }
        // refs() skips unreadable objects. Confirm the negative result against raw roots,
        // peeling annotated tags and ignoring legitimate tags of trees and blobs.
        let raw = self.run(
            &GitCommand::new([
                "for-each-ref",
                "--format=%(objectname)%00%(symref)",
                "refs/heads",
                "refs/remotes",
                "refs/tags",
            ])
            .env("GIT_NO_LAZY_FETCH", "1")
            .require_eof(),
        )?;
        if !raw.stderr.is_empty() {
            return Err(invalid());
        }
        for line in raw.stdout.lines() {
            check_stop()?;
            let (id, sym) = line.split_once('\0').ok_or_else(invalid)?;
            if !sym.is_empty() {
                continue;
            }
            let id = object_id(id)?;
            if tips.binary_search(&id).is_ok() {
                continue;
            }
            let obj = local
                .find_object(id)
                .map_err(Error::git)?
                .peel_tags_to_end()
                .map_err(Error::git)?;
            if obj.kind == gix::object::Kind::Commit && tips.binary_search(&obj.id).is_err() {
                return Err(invalid());
            }
        }
        for &i in wanted.values().flatten() {
            facts[i].status = OutsideHistory
        }
        Ok(())
    }

    pub fn favorite_branch_walk(&self, tip: &str) -> Result<FavoriteWalk> {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(1);
        check_stop()?;
        if !valid_oid(tip, self.oid_hex_len()) {
            return Err(invalid());
        }
        Ok(FavoriteWalk {
            repo: self.clone(),
            walk: crate::history::Walk::from_tip(&self.local(), object_id(tip)?)?,
            cursor: FavoriteCursor {
                tip: tip.into(),
                offset: 0,
                id: NEXT.fetch_add(1, Ordering::Relaxed).to_string(),
            },
        })
    }

    pub fn favorite_file_branch(&self, path: &str) -> Result<Option<FavoriteFileBranch>> {
        without_lazy_fetch(|| self.find_file_branch(path))
    }

    fn find_file_branch(&self, path: &str) -> Result<Option<FavoriteFileBranch>> {
        check_stop()?;
        if !(FavoriteKey::File { path: path.into() }).valid(self.oid_hex_len()) {
            return Err(invalid());
        }
        let local = self.local();
        let head = self.head()?;
        let mut tips = Vec::new();
        let mut seen = HashSet::new();
        for r in self.refs()? {
            check_stop()?;
            if r.kind != RefKind::Local || Some(&r.target) == head.commit.as_ref() || !seen.insert(r.target.clone()) {
                continue;
            }
            let commit = local.find_commit(object_id(&r.target)?).map_err(Error::git)?;
            tips.push((
                std::cmp::Reverse(commit.time().map_err(Error::git)?.seconds),
                r.name,
                r.target,
            ));
        }
        tips.sort_unstable();
        for (_, name, tip) in tips.into_iter().take(256) {
            check_stop()?;
            let tree = local
                .find_commit(object_id(&tip)?)
                .map_err(Error::git)?
                .tree()
                .map_err(Error::git)?;
            if path_entry(&tree, path)?.is_some() {
                return Ok(Some(FavoriteFileBranch {
                    r#ref: format!("refs/heads/{name}"),
                    tip,
                }));
            }
        }
        Ok(None)
    }
}

// Follow each path through its first unchanged parent (Git's default merge
// simplification). Paths sharing a parent also share the commit and tree read.
fn file_dates(
    local: &gix::Repository,
    head: ObjectId,
    paths: Vec<(usize, PathEntry)>,
    facts: &mut [FavoriteFact],
) -> Result<()> {
    let shallow = local.shallow_commits().map_err(Error::git)?;
    let mut queue = VecDeque::from([(head, paths)]);
    while let Some((id, mut pending)) = queue.pop_front() {
        check_stop()?;
        let Ok(commit) = local.find_commit(id) else { continue };
        if shallow.as_ref().is_some_and(|ids| ids.contains(&id)) {
            continue;
        }
        for parent in commit.parent_ids() {
            if pending.is_empty() {
                break;
            }
            check_stop()?;
            let Some(tree) = local.find_commit(parent).ok().and_then(|c| c.tree().ok()) else {
                pending.clear();
                break;
            };
            let mut unchanged = Vec::new();
            pending.retain(|&(i, entry)| {
                let FavoriteKey::File { path } = &facts[i].key else {
                    return false;
                };
                match path_entry(&tree, path) {
                    Ok(Some(old)) if old == entry => {
                        unchanged.push((i, entry));
                        false
                    }
                    Ok(_) => true,
                    Err(_) => false,
                }
            });
            if !unchanged.is_empty() {
                queue.push_back((parent.detach(), unchanged))
            }
        }
        for (i, _) in pending {
            facts[i].commit_time = commit.time().ok().map(|t| t.seconds)
        }
    }
    Ok(())
}
