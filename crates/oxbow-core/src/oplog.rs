//! The Operation Log: every action Oxbow runs is recorded with the state of the repository
//! before and after it, so supported steps can be undone, even a hard reset or a discard.
//! Snapshots taken during a Git operation keep file copies for browsing, but cannot restore
//! its conflict stages, operation metadata or rerere records.
//!
//! A snapshot is a few git objects: the staging area as a tree (`git write-tree`), the working
//! copy as a tree (tracked and untracked files, written through a scratch index), `HEAD`, the
//! stash list and the refs. Each step becomes a commit whose tree holds the trees from before
//! and after it, and whose parents are the commits the refs it moved pointed at, so nothing it
//! needs is garbage collected. Those commits live in the reflog of `refs/oxbow/oplog`, whose tip
//! is kept at `HEAD`'s commit: `git log --all` shows nothing new, and git expires the entries
//! after `gc.reflogExpireUnreachable` (30 days by default). The list itself, with titles and the
//! refs each step moved, is `oxbow/oplog.jsonl` in the git directory of the working tree.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{BufRead, BufReader, Write};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use gix::bstr::ByteSlice;
use serde::{Deserialize, Serialize};

use crate::action::Action;
use crate::cli::{GitCommand, literal};
use crate::edit::ResetMode;
use crate::error::{Error, Result};
use crate::fix::Fix;
use crate::operation::{MergeMethod, OperationKind};
use crate::repo::{Repo, branch_label};

/// The ref whose reflog keeps the entries' objects alive.
pub const OPLOG_REF: &str = "refs/oxbow/oplog";
/// Untracked files bigger than this stay out of snapshots, and an undo never deletes them.
pub const MAX_UNTRACKED: u64 = 50 * 1024 * 1024;
/// Below this many tracked edits, a cold snapshot keeps the regular whole-tree pass.
pub const MIN_COLD_EDITS: usize = 1_024;
/// Below this many tracked edits, rehashing the files costs less than validating a saved index.
const MIN_REUSE_EDITS: usize = 128;

static KEEP_DAYS: AtomicU32 = AtomicU32::new(30);

/// How many days of the log are kept, from Settings › General.
pub fn set_keep_days(days: u32) {
    KEEP_DAYS.store(days.max(1), Ordering::Relaxed);
}

fn keep_days() -> u32 {
    KEEP_DAYS.load(Ordering::Relaxed)
}

/// Where `HEAD` is: on a branch (which may have no commit yet), or detached at a commit.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadState {
    pub branch: Option<String>,
    pub commit: Option<String>,
}

/// A ref a step created, moved or deleted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefMove {
    /// The full name, e.g. `refs/heads/main`.
    pub name: String,
    pub before: Option<String>,
    pub after: Option<String>,
}

/// An entry of the stash list: its commit and the message `git stash list` shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StashRecord {
    pub id: String,
    pub message: String,
}

/// The stash list before and after a step that changed it, newest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StashMove {
    pub before: Vec<StashRecord>,
    pub after: Vec<StashRecord>,
}

/// The files at one moment: the working copy, and the staging area unless it had conflicts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Trees {
    /// Empty for a stash-list edit: Undo leaves the checkout and index alone.
    pub worktree: String,
    pub index: Option<String>,
    /// The operation's metadata is not part of a snapshot, even once its index is resolved.
    #[serde(default)]
    pub operation: bool,
}

/// One step of the log.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpEntry {
    /// Step selector. On disk this is the commit that keeps the step's objects. When read,
    /// repeated commit IDs in older logs also carry the line number.
    pub id: String,
    /// Seconds since the Unix epoch.
    pub time: i64,
    /// The icon: commit, discard, reset, checkout, …
    pub kind: String,
    pub title: String,
    pub detail: String,
    /// The action failed or stopped half way, e.g. on conflicts.
    pub failed: bool,
    pub head_before: HeadState,
    pub head_after: HeadState,
    pub refs: Vec<RefMove>,
    pub stash: Option<StashMove>,
    /// Connect a Put Back request to the exact Drop that produced the toast.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drop_id: Option<String>,
    pub before: Trees,
    pub after: Trees,
    /// Until when the step can be gone back to, in seconds since the Unix epoch: the sooner of
    /// Settings' "Keep undo history for" and git's expiry of the log's reflog entries.
    #[serde(default)]
    pub expires: i64,
    /// Local branches (full names) the step rewrote rather than moved forward, e.g. by a rebase
    /// or an amend: their old and new commits can be compared as a series. `None` in entries
    /// written before Oxbow kept it.
    #[serde(default)]
    pub rewrites: Option<Vec<String>>,
}

impl OpEntry {
    fn available(&self, local: &gix::Repository, oldest: i64) -> bool {
        self.time >= oldest && has_object(local, self.snapshot_commit())
    }

    /// Only Git needs the bare object ID. Step lookups must match the entire selector.
    fn snapshot_commit(&self) -> &str {
        self.id.split_once(':').map_or(&self.id, |(commit, _)| commit)
    }
}

/// Where Undo or Restore to Here takes the repository: the steps it undoes, newest first, and
/// `HEAD`, the files and the value of every ref those steps moved, as they were then.
#[derive(Debug, Clone)]
pub(crate) struct RestorePoint {
    pub undone: Vec<OpEntry>,
    pub head: HeadState,
    pub trees: Trees,
    /// Local refs only: branches on remotes show what the remote has, so they are not touched.
    pub refs: BTreeMap<String, Option<String>>,
}

/// The immutable pair to show for a single recorded operation.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OperationSource {
    Commit,
    Head,
    Index,
    Worktree,
}

/// The repository now beside how it was at a step of the log: what Undo or Restore to Here would
/// take back. The comparison runs from the files then to the files now.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotComparison {
    pub comparison: crate::compare::Comparison,
    /// Refs that point elsewhere now: `before` is then, `after` is now.
    pub refs: Vec<RefMove>,
    pub head_then: HeadState,
    pub head_now: HeadState,
    /// The staging area then differs from the one now; the diff shows the files on disk only.
    pub staging_differs: bool,
}

/// The repository at one moment, as far as an undo needs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    head: HeadState,
    refs: BTreeMap<String, String>,
    stash: Vec<StashRecord>,
    trees: Trees,
}

impl Snapshot {
    pub(crate) fn stash_only(&self) -> bool {
        self.trees.worktree.is_empty()
    }

    pub(crate) fn tag_is(&self, name: &str, id: &str) -> bool {
        self.refs
            .get(&format!("refs/tags/{name}"))
            .is_some_and(|known| known == id)
    }

    pub(crate) fn with_tag(&self, name: &str, id: &str) -> Self {
        let mut after = self.clone();
        after.refs.insert(format!("refs/tags/{name}"), id.to_owned());
        after
    }
}

/// A session's private working index. The Operation Log keeps trees independently of it.
#[derive(Default)]
pub(crate) enum WorktreeIndex {
    #[default]
    Cold,
    FewEdits,
    ManyEdits,
    Saved(tempfile::TempPath, String),
}

impl WorktreeIndex {
    fn needs_warmup(&self) -> bool {
        matches!(self, Self::Cold | Self::FewEdits)
    }
}

/// The paths in a private copy of the index stay fixed while Git's config and
/// attributes may change underneath us. Reuse just the input to check-attr.
struct SnapshotConfig {
    value: String,
    paths: Vec<u8>,
}

struct WorktreePrewrite {
    index: Option<tempfile::TempPath>,
}

#[cfg(unix)]
pub(crate) struct ScratchIndexes {
    dir: PathBuf,
    identity: (u64, u64),
    _lease: std::fs::File,
}

#[cfg(unix)]
impl ScratchIndexes {
    fn new(parent: &Path) -> std::io::Result<Self> {
        const PREFIX: &str = "snapshot-indexes-";
        const LEASED: &str = ".leased";
        if let Ok(entries) = std::fs::read_dir(parent) {
            for entry in entries.flatten() {
                if !entry.file_name().to_string_lossy().starts_with(PREFIX)
                    || !entry.file_type().is_ok_and(|kind| kind.is_dir())
                {
                    continue;
                }
                let path = entry.path();
                if path.join(LEASED).is_file()
                    && let Ok(owner) = std::fs::File::open(&path)
                    && owner.try_lock().is_ok()
                {
                    let _ = std::fs::remove_dir_all(&path);
                }
            }
        }
        let dir = tempfile::Builder::new().prefix(PREFIX).tempdir_in(parent)?;
        let lease = std::fs::File::open(dir.path())?;
        let metadata = lease.metadata()?;
        // Publish the marker only after taking the lock. On filesystems without locks the
        // directory is still private, but only its owner removes it.
        if lease.try_lock().is_ok() {
            let _ = std::fs::File::create(dir.path().join(LEASED));
        }
        Ok(Self {
            dir: dir.keep(),
            identity: (metadata.dev(), metadata.ino()),
            _lease: lease,
        })
    }

    fn current_path(&self) -> Option<&Path> {
        let metadata = self.dir.symlink_metadata().ok()?;
        (metadata.is_dir() && (metadata.dev(), metadata.ino()) == self.identity).then_some(&self.dir)
    }
}

#[cfg(unix)]
impl Drop for ScratchIndexes {
    fn drop(&mut self) {
        // The name might now belong to a different directory.
        if let Some(path) = self.current_path() {
            let _ = std::fs::remove_dir_all(path);
        }
    }
}

/// Steps that change only what is staged: the files, branches and stashes stay as they were.
pub(crate) fn stages_only(action: &Action) -> bool {
    matches!(
        action,
        Action::Stage { .. }
            | Action::Unstage { .. }
            | Action::StageChangelist { .. }
            | Action::StageHunk { .. }
            | Action::UnstageHunk { .. }
    )
}

impl Repo {
    /// What the repository is like now.
    pub fn snapshot(&self) -> Result<Snapshot> {
        self.take_snapshot(false)
    }

    pub(crate) fn snapshot_before(&self, action: &Action, stash_only: bool) -> Result<Snapshot> {
        let snapshot = if stash_only {
            // Keep the index conflict and operation checks. No file on disk belongs to
            // this step, even if an editor saves it during a reflog replacement.
            Snapshot {
                head: self.head_state()?,
                refs: BTreeMap::new(),
                stash: self.stash_records()?,
                trees: Trees {
                    worktree: String::new(),
                    index: self.index_tree()?,
                    operation: self.operation()?.is_some(),
                },
            }
        } else {
            self.take_snapshot(stages_only(action))?
        };
        if crate::stash::requires_idle_checkout(action) && (snapshot.trees.index.is_none() || snapshot.trees.operation)
        {
            return Err(crate::stash::busy_checkout());
        }
        Ok(snapshot)
    }

    pub(crate) fn snapshot_of_stashes(&self, before: &Snapshot) -> Result<Snapshot> {
        Ok(Snapshot {
            head: before.head.clone(),
            refs: BTreeMap::new(),
            stash: self.stash_records()?,
            trees: before.trees.clone(),
        })
    }

    // Resolve both paths in one call before the two scratch indexes race to read them.
    fn prepare_snapshot_paths(&self) -> Result<()> {
        if self
            .git_paths
            .lock()
            .is_ok_and(|paths| paths.contains_key("index") && paths.contains_key("oxbow"))
        {
            return Ok(());
        }
        let args = ["rev-parse", "--git-path", "index", "--git-path", "oxbow"];
        let out = match self.run(&GitCommand::new(args)) {
            Ok(out) => out,
            Err(Error::Cancelled) => return Err(Error::Cancelled),
            Err(_) => return Ok(()),
        };
        // A path may itself contain a newline. Leave ambiguous output to the individual calls.
        let mut lines = out.stdout.lines().map(str::trim);
        if let (Some(index), Some(oxbow), None) = (lines.next(), lines.next(), lines.next())
            && !index.is_empty()
            && !oxbow.is_empty()
            && let Ok(mut paths) = self.git_paths.lock()
        {
            paths
                .entry("index".into())
                .or_insert_with(|| self.workdir().join(index));
            paths
                .entry("oxbow".into())
                .or_insert_with(|| self.workdir().join(oxbow));
        }
        Ok(())
    }

    fn take_snapshot(&self, staging: bool) -> Result<Snapshot> {
        self.prepare_snapshot_paths()?;
        // The files take the longest; their untracked ones are found beside them, and then the
        // index, HEAD, the refs and the stash are read.
        let helpers = crate::console::Helpers::here();
        let stop = crate::cli::current_stop();
        let (send, untracked) = std::sync::mpsc::channel();
        let (worktree, rest) = std::thread::scope(|scope| {
            let (helpers, stop) = (&helpers, &stop);
            let worktree = scope.spawn(move || {
                let tree = || {
                    self.snapshot_worktree(staging, helpers, || {
                        untracked
                            .recv()
                            .unwrap_or_else(|_| Err(Error::Git("the untracked files weren't listed".into())))
                    })
                };
                helpers.help(|| match stop {
                    Some(stop) => crate::cli::stoppable(stop, tree),
                    None => tree(),
                })
            });
            // Not taken only when the files' thread already failed, which its join reports.
            let _ = send.send(self.untracked_files());
            let index = self.index_tree();
            let rest = (|| Ok((index?, self.head_state()?, self.all_refs()?, self.stash_records()?)))();
            (worktree.join(), rest)
        });
        helpers.join();
        let worktree = worktree.map_err(|_| Error::Git("the snapshot of the files failed".into()))??;
        let (index, head, refs, stash) = rest?;
        // A named HEAD is restored by its ref move. Never record a snapshot
        // without that branch or with a different value from the one we read.
        if let Some(branch) = &head.branch
            && refs.get(&crate::repo::local_branch_ref(branch)) != head.commit.as_ref()
        {
            return Err(Error::Git(
                "HEAD and its branch disagree. Refresh and try again.".into(),
            ));
        }
        Ok(Snapshot {
            head,
            refs,
            stash,
            trees: Trees {
                worktree,
                index,
                operation: self.operation()?.is_some(),
            },
        })
    }

    /// What the repository is like after a step that changed only the index (staging): `before`
    /// with the index as it is now. Files, branches and stashes are as they were, so the files
    /// aren't read again: that is most of a snapshot's cost.
    pub(crate) fn snapshot_of_index(&self, before: &Snapshot) -> Result<Snapshot> {
        Ok(Snapshot {
            trees: Trees {
                worktree: before.trees.worktree.clone(),
                index: self.index_tree()?,
                operation: before.trees.operation,
            },
            ..before.clone()
        })
    }

    // A long-lived gix object store can still see an unlinked, memory-mapped pack
    // after Git runs gc. Check availability against the packs on disk now.
    fn snapshot_objects(&self) -> Result<gix::Repository> {
        Ok(self.reopen()?.local())
    }

    /// The newest available step, for rechecking a confirmation after waiting for a turn.
    pub fn operation_log_tip(&self) -> Result<Option<String>> {
        let oldest = oldest_step_time();
        let log = read_log(&self.oplog_file(), oldest)?;
        if log.entries.is_empty() {
            return Ok(None);
        }
        let local = self.snapshot_objects()?;
        Ok(log
            .entries
            .iter()
            .rev()
            .find(|step| step.available(&local, oldest))
            .map(|step| step.id.clone()))
    }

    /// Steps of the log, newest first, without the ones older than Settings allows.
    pub fn operation_log(&self) -> Result<Vec<OpEntry>> {
        let file = self.oplog_file();
        let oldest = oldest_step_time();
        let log = read_log(&file, oldest)?;
        if log.entries.is_empty() {
            return Ok(Vec::new());
        }
        let local = self.snapshot_objects()?;
        let mut entries = Vec::with_capacity(log.entries.len());
        for step in log.entries.iter().rev() {
            crate::cli::check_stop()?;
            if step.available(&local, oldest) {
                entries.push(step.clone());
            }
        }
        let days = self.snapshot_days();
        for entry in &mut entries {
            entry.expires = entry.time + i64::from(days) * 86_400;
            if entry.rewrites.is_none() {
                // Older entries: only the kinds of step that rewrite are worth asking git about.
                let may = matches!(entry.kind.as_str(), "rebase" | "edit" | "push")
                    || entry.title.starts_with("Amend ")
                    || entry.title.starts_with("Add ");
                entry.rewrites = Some(if may { self.rewrites(&entry.refs) } else { Vec::new() });
            }
        }
        Ok(entries)
    }

    /// Record `action` as a step, given the state before and after it. Nothing is recorded when
    /// it changed nothing that can be undone.
    pub fn record(
        &self,
        action: &Action,
        before: &Snapshot,
        after: &Snapshot,
        failed: bool,
    ) -> Result<Option<OpEntry>> {
        // Callers recording their own snapshots have no prepared plan. Only read
        // the selected slice of the log, never rebuild a restore plan here.
        let target = match action {
            Action::Restore { id, after: point } if before.stash != after.stash => {
                self.log_position(id).ok().and_then(|(log, at)| {
                    let oldest = oldest_step_time();
                    log.entries[at + usize::from(*point)..]
                        .iter()
                        .filter(|step| step.time >= oldest)
                        .find_map(|step| step.stash.as_ref())
                        .map(|stash| stash.before.clone())
                })
            }
            _ => None,
        };
        self.record_planned(action, before, after, failed, target.as_deref())
    }

    pub(crate) fn record_planned(
        &self,
        action: &Action,
        before: &Snapshot,
        after: &Snapshot,
        failed: bool,
        restore_stashes: Option<&[StashRecord]>,
    ) -> Result<Option<OpEntry>> {
        // A stash edit owns one record. Never include a concurrent push or
        // the extra copies left by an interrupted replacement in its Undo.
        if let Action::StashRename { index, id, .. } | Action::StashRemoveFiles { index, id, .. } = action
            && (failed
                || before.stash.get(*index).is_none_or(|record| record.id != *id)
                || before.stash.len() != after.stash.len()
                || before.stash.iter().zip(&after.stash).enumerate().any(|(i, (a, b))| {
                    if i != *index {
                        a != b
                    } else if matches!(action, Action::StashRename { .. }) {
                        a.id != b.id
                    } else {
                        a.message != b.message
                    }
                }))
        {
            return Ok(None);
        }
        let names: BTreeSet<&String> = before.refs.keys().chain(after.refs.keys()).collect();
        let refs: Vec<RefMove> = names
            .into_iter()
            .filter(|name| before.refs.get(*name) != after.refs.get(*name))
            .map(|name| RefMove {
                name: name.clone(),
                before: before.refs.get(name).cloned(),
                after: after.refs.get(name).cloned(),
            })
            .collect();
        // A restore can stop before reflog cleanup or after it, while restoring
        // the index. Only the exact planned list belongs to this step's Undo.
        let owned_stash = before.stash != after.stash
            && (!matches!(action, Action::Restore { .. }) || restore_stashes == Some(after.stash.as_slice()));
        let stash = owned_stash.then(|| StashMove {
            before: before.stash.clone(),
            after: after.stash.clone(),
        });
        // A fetch or push only moves branches on remotes, which an undo can't take back: they
        // show what the remote has.
        let local = refs.iter().any(|m| !m.name.starts_with("refs/remotes/"));
        // Staging one of several conflicts may leave both tree snapshots identical: neither
        // unmerged index can be represented as a tree. Still retain the file snapshots and
        // the resolution event, without presenting it as undoable.
        let resolved = !failed
            && matches!(
                action,
                Action::Resolve { .. } | Action::ResolveWorking { .. } | Action::TakeFile { .. }
            );
        if !resolved && !local && stash.is_none() && before.head == after.head && before.trees == after.trees {
            return Ok(None);
        }
        let (kind, title) = self.describe(action, &before.head);
        let detail = self.detail(action, before, after, &refs);

        // The entry commit: the trees in its tree, every commit it may need as a parent.
        let mut tree = Vec::new();
        if !before.stash_only() {
            tree.push(format!("040000 tree {}\tbefore-worktree", before.trees.worktree));
            tree.push(format!("040000 tree {}\tafter-worktree", after.trees.worktree));
        }
        if let Some(index) = &before.trees.index {
            tree.push(format!("040000 tree {index}\tbefore-index"));
        }
        if let Some(index) = &after.trees.index {
            tree.push(format!("040000 tree {index}\tafter-index"));
        }
        let mut wanted: Vec<String> = refs
            .iter()
            .flat_map(|m| m.before.iter().chain(&m.after))
            .cloned()
            .collect();
        wanted.extend(before.head.commit.iter().chain(&after.head.commit).cloned());
        if let Some(stash) = &stash {
            wanted.extend(stash.before.iter().chain(&stash.after).map(|s| s.id.clone()));
        }
        let mut parents = BTreeSet::new();
        for (id, kind) in self.object_kinds(&wanted)? {
            match kind.as_str() {
                "commit" => {
                    parents.insert(id);
                }
                // A tag object can't be a parent: its text goes into the tree, so it can be
                // written again with the same id.
                "tag" => {
                    let text = self.run(&GitCommand::new(["cat-file", "tag", &id]))?.stdout;
                    let blob = self
                        .run_with_input(
                            &GitCommand::new(["hash-object", "-w", "--stdin"]),
                            Some(text.as_bytes()),
                        )?
                        .stdout;
                    tree.push(format!("100644 blob {}\ttag-{id}", blob.trim()));
                    if let Ok(out) = self.run(&GitCommand::new([
                        "rev-parse",
                        "--verify",
                        "-q",
                        &format!("{id}^{{commit}}"),
                    ])) {
                        parents.insert(out.stdout.trim().to_owned());
                    }
                }
                _ => {}
            }
        }
        tree.sort_by(|a, b| a.split('\t').nth(1).cmp(&b.split('\t').nth(1)));
        // A stash rename during a conflict has no trees. mktree expects zero bytes
        // for an empty tree, not a blank line.
        tree.push(String::new());
        let tree_id = self
            .run_with_input(&GitCommand::new(["mktree"]), Some(tree.join("\n").as_bytes()))?
            .stdout
            .trim()
            .to_owned();
        let mut args = vec!["commit-tree".to_owned(), tree_id];
        for parent in parents {
            args.extend(["-p".to_owned(), parent]);
        }
        // Git timestamps have second precision. Repeating Stage/Unstage in the same second
        // can give commit-tree identical input, even with other steps in between.
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let sequence = NEXT.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let message = format!("Oxbow: {title}\n\nStep: {nanos}-{}-{sequence}", std::process::id());
        args.extend(["-m".to_owned(), message]);
        let id = self.run(&identity(GitCommand::new(args)))?.stdout.trim().to_owned();
        // The tip goes back to HEAD's commit, so `git log --all` shows no extra commit. Both in
        // one git where it can (2.30+): one transaction after the other.
        match &after.head.commit {
            Some(head) if crate::config::git_at_least(2, 30) => {
                let input =
                    format!("start\nupdate {OPLOG_REF} {id}\ncommit\nstart\nupdate {OPLOG_REF} {head}\ncommit\n");
                self.run_with_input(
                    &GitCommand::new([
                        "update-ref",
                        "--create-reflog",
                        "-m",
                        &format!("oxbow: {title}"),
                        "--stdin",
                    ]),
                    Some(input.as_bytes()),
                )?;
            }
            head => {
                self.run(&GitCommand::new([
                    "update-ref",
                    "--create-reflog",
                    "-m",
                    &format!("oxbow: {title}"),
                    OPLOG_REF,
                    &id,
                ]))?;
                if let Some(head) = head {
                    self.run(&GitCommand::new(["update-ref", "-m", "oxbow: tip", OPLOG_REF, head]))?;
                }
            }
        }
        self.keep_long_enough();

        let rewrites = Some(self.rewrites(&refs));
        let entry = OpEntry {
            id,
            time: now(),
            kind: kind.to_owned(),
            title,
            detail,
            failed,
            head_before: before.head.clone(),
            head_after: after.head.clone(),
            refs,
            stash,
            drop_id: match action {
                Action::StashDrop { drop_id, .. }
                | Action::StashStore {
                    drop_id,
                    recovery: false,
                    ..
                } => drop_id.clone(),
                _ => None,
            },
            before: before.trees.clone(),
            after: after.trees.clone(),
            expires: 0,
            rewrites,
        };
        let file = self.oplog_file();
        if let Some(dir) = file.parent() {
            make_folder(dir)?;
        }
        // Said with the file, for the message that the step isn't in the log. Not forced to the
        // disk: a power cut may take the last step's line, half written lines are left out
        // when read, and the snapshots themselves are commits git writes.
        let cant_write = |err: std::io::Error| Error::Git(format!("can't write .git/oxbow/oplog.jsonl: {err}"));
        let writer = log_writer(&file).map_err(cant_write)?;
        // A failed cleanup must never prevent recording a new step.
        if writer.is_some() {
            let _ = compact_log(&file);
        }
        let mut out = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&file)
            .map_err(cant_write)?;
        writeln!(
            out,
            "{}",
            serde_json::to_string(&entry).map_err(|err| Error::Git(err.to_string()))?
        )
        .map_err(cant_write)?;
        Ok(Some(OpEntry {
            expires: entry.time + i64::from(self.snapshot_days()) * 86_400,
            ..entry
        }))
    }

    // The title and stash ownership checks need only the selected lines. Availability
    // and the full restore plan are checked before any commands run.
    fn log_position(&self, id: &str) -> Result<(Arc<Log>, usize)> {
        let oldest = oldest_step_time();
        let log = read_log(&self.oplog_file(), oldest)?;
        let &at = log.by_id.get(id).ok_or_else(missing_step)?;
        if log.entries[at].time < oldest {
            return Err(missing_step());
        }
        Ok((log, at))
    }

    pub(crate) fn restores_only_stashes(&self, id: &str) -> bool {
        self.log_position(id)
            .is_ok_and(|(log, at)| log.entries[at].before.worktree.is_empty())
    }

    /// The commands that put the repository back to how it was before step `id`, or right
    /// after it with `after`. Every newer step is undone too; branches on remotes are not
    /// touched, since they show what the remote has.
    pub fn plan_restore(&self, id: &str, after: bool) -> Result<Vec<GitCommand>> {
        let point = self.restore_point(id, after)?;
        let (head, trees, undone) = (&point.head, &point.trees, &point.undone);
        if trees.worktree.is_empty() && (trees.index.is_none() || trees.operation) {
            return Err(Error::Git(
                "Can’t restore this stash list because a Git operation or index conflict was in progress.".into(),
            ));
        }
        let index = trees.index.as_deref().ok_or_else(|| {
            Error::Git(
                "this snapshot has no conflict stages; Undo cannot reopen the conflict or restore rerere records. Use Compare with Now to recover individual files".into(),
            )
        })?;
        if trees.operation {
            return Err(Error::Git("this snapshot was taken during a Git operation; its metadata and rerere records are not restored. Use Compare with Now → Browse Saved Files → Save As to recover file copies".into()));
        }
        if let Some(op) = self.operation()? {
            let what = match op.kind {
                OperationKind::Merge | OperationKind::Squash => "A merge",
                OperationKind::Rebase => "A rebase",
                OperationKind::CherryPick => "A cherry-pick",
                OperationKind::Revert => "A revert",
                OperationKind::Am => "Applying patches",
                OperationKind::StashApply => "Applying a stash",
            };
            return Err(Error::Git(format!("{what} is in progress: finish or abort it first")));
        }
        if self.bisect()?.is_some() {
            return Err(Error::Git("A bisect is in progress: stop or finish it first".into()));
        }
        if trees.worktree.is_empty() {
            return self.restore_stashes(undone);
        }
        let worktrees = self.worktree_list()?;
        let check_branch = |branch: &str| -> Result<()> {
            if let Some(other) = worktrees
                .iter()
                .find(|tree| !tree.current && tree.branch.as_deref() == Some(branch))
            {
                return Err(Error::Git(format!(
                    "{branch} is checked out in {}. Switch that worktree to another branch before restoring this step.",
                    other.path
                )));
            }
            Ok(())
        };
        // symbolic-ref bypasses switch's check, even when the undo moves no branch ref.
        if let Some(branch) = &head.branch {
            check_branch(branch)?;
        }

        let now = self.all_refs()?;
        let mut commands = Vec::new();
        let mut edits = Vec::new();
        for (name, target) in &point.refs {
            let (name, target) = (name.as_str(), target.as_ref());
            if now.get(name) == target {
                continue;
            }
            // update-ref also bypasses Git's worktree protection, for moves and deletions.
            if let Some(branch) = name.strip_prefix("refs/heads/") {
                check_branch(branch)?;
            }
            let before = now.get(name).cloned();
            edits.push(crate::ref_transaction::Edit {
                name: name.into(),
                before,
                after: target.cloned(),
            });
        }
        if !edits.is_empty() {
            self.check_ref_edits(&edits)?;
            commands.push(
                self.edit_refs(edits, "oxbow: restore")?
                    .comment("restore the reviewed references together"),
            );
        }

        let current = self.head_state()?;
        if current.branch != head.branch || (head.branch.is_none() && current.commit != head.commit) {
            commands.push(match (&head.branch, &head.commit) {
                (Some(branch), _) => GitCommand::new(["symbolic-ref", "HEAD", &format!("refs/heads/{branch}")])
                    .comment(format!("HEAD is on {branch} again; the files follow below")),
                (None, Some(commit)) => {
                    GitCommand::new(["update-ref", "--no-deref", "-m", "oxbow: restore", "HEAD", commit])
                        .comment(format!("HEAD at {}, no branch", short_id(commit)))
                }
                (None, None) => return Err(Error::Git("HEAD had no commit then".into())),
            });
        }

        commands.extend(self.restore_stashes(undone)?);
        commands.push(GitCommand::new(["read-tree", index]).comment("the staging area as it was"));
        let gone = self.files_not_in(&trees.worktree, index)?;
        if !gone.is_empty() {
            let note = format!(
                "{} that did not exist then; the log keeps them",
                if gone.len() == 1 {
                    "a file".to_owned()
                } else {
                    format!("{} files", gone.len())
                }
            );
            commands.push(
                GitCommand::new(
                    ["clean".to_owned(), "-f".to_owned(), "--".to_owned()]
                        .into_iter()
                        .chain(gone.iter().map(|p| literal(p))),
                )
                .comment(note),
            );
        }
        let local = self.local();
        let mut skipped_present = Vec::new();
        let mut skipped = String::new();
        let mut assumed = String::new();
        if local.index_path().exists() {
            if !self.is_full_oid(&trees.worktree) || !self.is_full_oid(index) {
                return Err(Error::Git("Incompatible snapshot object format.".into()));
            }
            let target_files = local
                .find_tree(gix::ObjectId::from_hex(trees.worktree.as_bytes()).map_err(Error::git)?)
                .map_err(Error::git)?;
            let target_index = local
                .find_tree(gix::ObjectId::from_hex(index.as_bytes()).map_err(Error::git)?)
                .map_err(Error::git)?;
            for (path, flags) in self.hidden_index_files(&local.index_path())? {
                use gix::index::entry::Flags;
                let tracked = target_index.lookup_entry_by_path(&path).map_err(Error::git)?.is_some();
                if tracked && flags.contains(Flags::ASSUME_VALID) {
                    assumed.push_str(&path);
                    assumed.push('\0');
                }
                if !flags.contains(Flags::SKIP_WORKTREE) {
                    continue;
                }
                if tracked {
                    skipped.push_str(&path);
                    skipped.push('\0');
                }
                if self.workdir().join(&path).symlink_metadata().is_ok()
                    && (tracked || target_files.lookup_entry_by_path(&path).map_err(Error::git)?.is_some())
                {
                    skipped_present.push(path.to_owned());
                }
            }
        }
        // read-tree recreates entries without their flags. Put the current flags back only
        // on paths the restored index still tracks, before restoring the working files.
        let mut flags_at = commands
            .iter()
            .position(|c| c.args.first().is_some_and(|a| a == "read-tree"))
            .expect("restore reads the index")
            + 1;
        for (flag, paths) in [("--skip-worktree", skipped), ("--assume-unchanged", assumed)] {
            if !paths.is_empty() {
                commands.insert(
                    flags_at,
                    GitCommand::new(["update-index", flag, "-z", "--stdin"])
                        .input(paths)
                        .comment("keep the current index flags"),
                );
                flags_at += 1;
            }
        }
        // After read-tree, :/ must match a path in the saved index or the
        // saved files. An empty source alone still removes tracked files.
        let empty = self.empty_tree_id();
        if trees.worktree != empty || index != empty {
            commands.push(
                GitCommand::new([
                    "restore",
                    &format!("--source={}", trees.worktree),
                    "--worktree",
                    "--",
                    ":/",
                ])
                .comment("your files as they were"),
            );
        }
        if !skipped_present.is_empty() {
            commands.push(
                GitCommand::new(
                    [
                        "restore".to_owned(),
                        format!("--source={}", trees.worktree),
                        "--worktree".to_owned(),
                        "--ignore-skip-worktree-bits".to_owned(),
                        "--".to_owned(),
                    ]
                    .into_iter()
                    .chain(skipped_present.iter().map(|p| literal(p))),
                )
                .comment("restore files present outside sparse checkout too"),
            );
        }
        Ok(commands)
    }

    fn restore_stashes(&self, undone: &[OpEntry]) -> Result<Vec<GitCommand>> {
        let mut commands = Vec::new();
        if let Some(stash) = undone.iter().rev().find_map(|step| step.stash.as_ref()) {
            let current = self.stash_records()?;
            if current != stash.before {
                // Stashes are shared by worktrees, whose logs are separate. Only replace a
                // list fully accounted for by these steps, including the gaps between them.
                let mut expected = &current;
                for changed in undone.iter().filter_map(|step| step.stash.as_ref()) {
                    if expected != &changed.after {
                        return Err(Error::Changed(
                            "The stash list changed outside these steps. Undo/Restore cannot replace it safely; your stashes have been kept.".into(),
                        ));
                    }
                    expected = &changed.before;
                }
                if current.len() == stash.before.len()
                    && (undone.iter().all(|step| step.before.worktree.is_empty())
                        || current.iter().map(|s| &s.id).eq(stash.before.iter().map(|s| &s.id))
                        || current.iter().zip(&stash.before).all(|(a, b)| a.message == b.message))
                {
                    // Undo a title or content edit without ever clearing the stash list.
                    let changed = current.iter().zip(&stash.before).rposition(|(a, b)| a != b).unwrap();
                    commands.extend(self.replace_stash_entries(&current, &stash.before[..=changed])?);
                } else {
                    commands.push(
                        GitCommand::new(["update-ref", "-d", "refs/stash"]).comment("the stash list is written again"),
                    );
                    for record in stash.before.iter().rev() {
                        commands.push(GitCommand::new(["stash", "store", "-m", &record.message, &record.id]));
                    }
                }
            }
        }

        Ok(commands)
    }

    /// The steps Undo (`after` false) or Restore to Here (`after` true) on step `id` takes back,
    /// and the state it goes to.
    pub(crate) fn restore_point(&self, id: &str, after: bool) -> Result<RestorePoint> {
        self.restore_point_with(&self.snapshot_objects()?, id, after)
    }

    fn restore_point_with(&self, local: &gix::Repository, id: &str, after: bool) -> Result<RestorePoint> {
        let oldest = oldest_step_time();
        let log = read_log(&self.oplog_file(), oldest)?;
        let at = log.position(local, id, oldest)?;
        let entry = &log.entries[at];
        let (head, trees) = if after {
            (entry.head_after.clone(), entry.after.clone())
        } else {
            (entry.head_before.clone(), entry.before.clone())
        };
        let mut undone = Vec::new();
        for step in log.entries[at + usize::from(after)..].iter().rev() {
            crate::cli::check_stop()?;
            if step.available(local, oldest) {
                if trees.worktree.is_empty() && !step.before.worktree.is_empty() {
                    return Err(Error::Git(
                        "Can’t restore here. This step saved only the stash list, and a later step saved files.".into(),
                    ));
                }
                undone.push(step.clone());
            }
        }
        // The value each ref had then: before the oldest undone step that moved it.
        let mut refs = BTreeMap::new();
        for step in undone.iter().rev() {
            for moved in &step.refs {
                if !moved.name.starts_with("refs/remotes/") {
                    refs.entry(moved.name.clone()).or_insert_with(|| moved.before.clone());
                }
            }
        }
        Ok(RestorePoint {
            undone,
            head,
            trees,
            refs,
        })
    }

    /// What this step changed. Never include later operations or edits on disk.
    pub fn operation_changes(&self, id: &str, source: OperationSource) -> Result<crate::Comparison> {
        crate::cli::check_stop()?;
        let oldest = oldest_step_time();
        let log = read_log(&self.oplog_file(), oldest)?;
        let local = self.snapshot_objects()?;
        let step = &log.entries[log.position(&local, id, oldest)?];
        let mut root_commit = false;
        let (from, to) = match source {
            OperationSource::Commit => {
                // Like History, compare the resulting commit with its first parent, even for Amend.
                let id = step
                    .head_after
                    .commit
                    .clone()
                    .ok_or_else(|| Error::Git("This step has no resulting commit.".into()))?;
                let commit = crate::commit::find_commit(&local, &id)?;
                let parent = commit.parent_ids().next();
                root_commit = parent.is_none();
                let parent = parent.map_or_else(|| self.empty_tree_id(), |p| p.to_string());
                (parent, id)
            }
            OperationSource::Head => (
                step.head_before.commit.clone().unwrap_or_else(|| self.empty_tree_id()),
                step.head_after.commit.clone().unwrap_or_else(|| self.empty_tree_id()),
            ),
            OperationSource::Index => step
                .before
                .index
                .clone()
                .zip(step.after.index.clone())
                .ok_or_else(|| Error::Git("The staging area was not saved on both sides of this step.".into()))?,
            OperationSource::Worktree if step.before.worktree.is_empty() => {
                return Err(Error::Git("This step saved only the stash list.".into()));
            }
            OperationSource::Worktree => (step.before.worktree.clone(), step.after.worktree.clone()),
        };
        let mut comparison = self.snapshot_files(from, to)?;
        comparison.root_commit = root_commit;
        Ok(comparison)
    }

    /// The repository now beside how it was before step `id`, or right after it with `after`:
    /// the files that differ, and the branches and tags that point elsewhere.
    pub fn compare_snapshot(&self, id: &str, after: bool) -> Result<SnapshotComparison> {
        let point = self.restore_point(id, after)?;
        if point.trees.worktree.is_empty() {
            return Err(Error::Git("This step saved only the stash list.".into()));
        }
        let now_refs = self.all_refs()?;
        let refs = point
            .refs
            .iter()
            .filter(|(name, then)| now_refs.get(*name) != then.as_ref())
            .map(|(name, then)| RefMove {
                name: name.clone(),
                before: then.clone(),
                after: now_refs.get(name).cloned(),
            })
            .collect();
        let then = point.trees.worktree.clone();
        let now = self.worktree_tree()?;
        let staging_now = self
            .run(&GitCommand::new(["write-tree"]))
            .ok()
            .map(|o| o.stdout.trim().to_owned());
        Ok(SnapshotComparison {
            comparison: self.snapshot_files(then, now)?,
            refs,
            head_then: point.head,
            head_now: self.head_state()?,
            staging_differs: point.trees.index != staging_now,
        })
    }

    fn snapshot_files(&self, then: String, now: String) -> Result<crate::Comparison> {
        crate::cli::check_stop()?;
        let stop = crate::cli::current_stop();
        let files = self
            // Counted by the Compare view, after the first page of diffs.
            .tree_files_with(
                &then,
                &now,
                None,
                stop.as_deref().unwrap_or(&std::sync::atomic::AtomicBool::new(false)),
            )?
            .into_iter()
            .map(|file| crate::compare::CompareFile {
                file,
                last: None,
                only_base: false,
            })
            .collect();
        crate::cli::check_stop()?;
        Ok(crate::Comparison {
            root_commit: false,
            base_id: then.clone(),
            target_id: now.clone(),
            merge_base: None,
            ahead: Vec::new(),
            behind: Vec::new(),
            ahead_count: 0,
            behind_count: 0,
            mode: crate::compare::CompareMode::Tips,
            from: then.clone(),
            files,
            command: format!("git diff {} {}", short_id(&then), short_id(&now)),
            snapshot: None,
        })
    }

    /// How many days a step can be gone back to: the setting, unless git expires the entries
    /// that keep its objects sooner.
    fn snapshot_days(&self) -> u32 {
        // Read in Oxbow, as the repository was opened: each read of the history opens it again.
        let repo = self.local();
        let config = repo.config_snapshot();
        let value = |key: &str| config.string(key).map(|v| v.to_string());
        let git = value(&format!("gc.{OPLOG_REF}.reflogExpireUnreachable"))
            .or_else(|| value("gc.reflogExpireUnreachable"))
            .map_or(Some(30), |value| expiry_days(&value));
        git.map_or(keep_days(), |git| git.min(keep_days()))
    }

    /// Bring back the objects a restore needs that git may have dropped: tag objects are
    /// written again from the text the step kept.
    pub(crate) fn prepare_restore(&self, id: &str, after: bool, stash_only: bool) -> Result<Option<Vec<StashRecord>>> {
        let local = self.snapshot_objects()?;
        let point = self.restore_point_with(&local, id, after)?;
        if point.trees.worktree.is_empty() != stash_only {
            return Err(missing_step());
        }
        // The oldest undone move of each tag saved the version being restored. A step
        // earlier than its deletion may have no tag objects in its own tree at all.
        for step in point.undone.iter().rev() {
            for moved in &step.refs {
                let Some(tag) = &moved.before else { continue };
                if !moved.name.starts_with("refs/tags/")
                    || point.refs.get(&moved.name) != Some(&moved.before)
                    || has_object(&local, tag)
                {
                    continue;
                }
                let tree = crate::commit::find_commit(&local, step.snapshot_commit())
                    .and_then(|commit| commit.tree().map_err(Error::git))
                    .map_err(|_| missing_step())?;
                let entry = tree
                    .lookup_entry_by_path(format!("tag-{tag}"))
                    .map_err(Error::git)?
                    .ok_or_else(missing_step)?;
                let blob = local.find_blob(entry.object_id()).map_err(Error::git)?;
                let restored = self.run_with_input(&GitCommand::new(["mktag"]), Some(&blob.data))?;
                if restored.stdout.trim() != tag {
                    return Err(missing_step());
                }
            }
        }
        Ok(point
            .undone
            .into_iter()
            .rev()
            .find_map(|step| step.stash)
            .map(|target| target.before))
    }

    /// Forget every step. Their objects go with git's next clean-up.
    pub(crate) fn clear_operation_log(&self) -> Result<()> {
        let file = self.oplog_file();
        if file.exists() {
            let _writer = log_writer(&file).map_err(io)?;
            std::fs::remove_file(&file).map_err(io)?;
        }
        Ok(())
    }

    /// Files there now (tracked, or untracked and not ignored) that are not in `worktree` and
    /// not tracked by `index`: the ones `git restore` leaves behind. Big untracked files are
    /// never in snapshots, so they are never deleted.
    fn files_not_in(&self, worktree: &str, index: &str) -> Result<Vec<String>> {
        let list = |args: &[&str]| -> Result<BTreeSet<String>> {
            Ok(self
                .run(&GitCommand::new(args.iter().copied()))?
                .stdout
                .split('\0')
                .filter(|p| !p.is_empty() && !p.ends_with('/'))
                .map(str::to_owned)
                .collect())
        };
        let mut keep = list(&["ls-tree", "-r", "-z", "--name-only", worktree])?;
        keep.extend(list(&["ls-tree", "-r", "-z", "--name-only", index])?);
        let tracked = list(&["ls-files", "-z"])?;
        let untracked = list(&["ls-files", "-z", "-o", "--exclude-standard"])?;
        Ok(tracked
            .into_iter()
            .chain(untracked.into_iter().filter(|p| self.small_file(p)))
            .filter(|p| !keep.contains(p) && self.workdir().join(p).symlink_metadata().is_ok())
            .collect())
    }

    pub(crate) fn small_file(&self, path: &str) -> bool {
        self.workdir()
            .join(path)
            .symlink_metadata()
            .is_ok_and(|m| (m.is_file() || m.is_symlink()) && m.len() <= MAX_UNTRACKED)
    }

    /// A copy of the index of its own to work on, so the real one is untouched. Each call has
    /// its own: a compare running next to a step must not delete the step's.
    pub(crate) fn scratch_index(&self) -> Result<std::path::PathBuf> {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let oxbow = self.git_path("oxbow")?;
        make_folder(&oxbow)?;
        #[cfg(unix)]
        let dir = self.scratch_index_dir(&oxbow)?;
        #[cfg(not(unix))]
        let dir = oxbow.as_path();
        let scratch = dir.join(format!("snapshot-{}-{n}.index", std::process::id()));
        let real = self.git_path("index")?;
        if real.exists() {
            copy_index(&real, &scratch).map_err(io)?;
        } else {
            // A scratch left from before; if it can't go, git reads the index as missing anyway.
            let _ = std::fs::remove_file(&scratch);
        }
        Ok(scratch)
    }

    #[cfg(unix)]
    fn scratch_index_dir(&self, parent: &Path) -> Result<PathBuf> {
        let lock = || self.scratch_indexes.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(path) = lock().as_ref().and_then(ScratchIndexes::current_path) {
            return Ok(path.to_owned());
        }
        // Keep cleanup and directory creation outside the lock, so Stage can overtake warmup.
        let fresh = ScratchIndexes::new(parent).map_err(io)?;
        let mut indexes = lock();
        if let Some(path) = indexes.as_ref().and_then(ScratchIndexes::current_path) {
            return Ok(path.to_owned());
        }
        let path = fresh.dir.clone();
        let previous = indexes.replace(fresh);
        drop(indexes);
        drop(previous);
        Ok(path)
    }

    /// Hidden files, expanding sparse-directory entries through Git when necessary. The
    /// common full-index case is read in-process and adds no Git process to a snapshot.
    fn hidden_index_files(&self, path: &std::path::Path) -> Result<Vec<(String, gix::index::entry::Flags)>> {
        use gix::index::entry::{Flags, Mode};
        let index =
            gix::index::File::at(path, self.local().object_hash(), true, Default::default()).map_err(Error::git)?;
        if index.entries().iter().any(|e| e.mode == Mode::DIR) {
            let sparse: Vec<&str> = index
                .entries()
                .iter()
                .filter(|e| e.mode == Mode::DIR)
                .map(|e| e.path(&index).to_str().map_err(Error::git))
                .collect::<Result<_>>()?;
            let out = self.run(
                &GitCommand::new(["ls-files", "-v", "-z"]).env("GIT_INDEX_FILE", path.to_string_lossy().into_owned()),
            )?;
            return Ok(out
                .stdout
                .split('\0')
                .filter_map(|entry| {
                    let tag = *entry.as_bytes().first()?;
                    let name = entry.get(2..)?;
                    let mut flags = Flags::empty();
                    if tag.is_ascii_lowercase() {
                        flags |= Flags::ASSUME_VALID;
                    }
                    if tag.eq_ignore_ascii_case(&b'S') || sparse.iter().any(|prefix| name.starts_with(prefix)) {
                        flags |= Flags::SKIP_WORKTREE;
                    }
                    (!flags.is_empty()).then(|| (name.to_owned(), flags))
                })
                .collect());
        }
        index
            .entries()
            .iter()
            .filter(|e| e.flags.intersects(Flags::SKIP_WORKTREE | Flags::ASSUME_VALID))
            .map(|e| Ok((e.path(&index).to_str().map_err(Error::git)?.to_owned(), e.flags)))
            .collect()
    }

    /// What the index stages, as a tree; `None` while it has conflicts, as in a merge or rebase
    /// that stopped. Written from a copy: `write-tree` on the real index may take `index.lock`
    /// and fail while anything else holds it, which is no reason for a snapshot without it.
    fn index_tree(&self) -> Result<Option<String>> {
        let scratch = self.scratch_index()?;
        let with_scratch = |cmd: GitCommand| cmd.env("GIT_INDEX_FILE", scratch.to_string_lossy().into_owned());
        // write-tree refuses an index with conflicts: only then are they looked for.
        let result = self
            .run(&with_scratch(GitCommand::new(["write-tree"])))
            .map(|out| Some(out.stdout.trim().to_owned()))
            .or_else(|err| {
                let conflicts = self.run(&with_scratch(GitCommand::new(["ls-files", "-u", "-z"])))?;
                if conflicts.stdout.is_empty() {
                    Err(err)
                } else {
                    Ok(None)
                }
            });
        // A scratch index left behind only takes space; the next one has another name.
        let _ = std::fs::remove_file(&scratch);
        result
    }

    /// The working copy as a tree: tracked files as they are on disk, and untracked ones that
    /// are not ignored or too big, written through a scratch index so the real one is untouched.
    fn worktree_tree(&self) -> Result<String> {
        let scratch = tempfile::TempPath::try_from_path(self.scratch_index()?).map_err(io)?;
        self.update_tracked_worktree(&scratch)?;
        self.write_worktree_tree(&scratch, &self.untracked_files()?)
    }

    /// Prepare a session's optional worktree index. A later Undo snapshot still reads the
    /// actual index, stats every tracked file and discovers new files before staging.
    pub fn warm_undo_index(&self, cancel: &Arc<std::sync::atomic::AtomicBool>) -> Result<()> {
        let lock = || self.undo_worktree_index.lock().unwrap_or_else(|e| e.into_inner());
        if !cfg!(unix) || !lock().needs_warmup() {
            return Ok(());
        }
        let helpers = crate::console::Helpers::here();
        let prepared = crate::cli::stoppable(cancel, || {
            let scratch = tempfile::TempPath::try_from_path(self.scratch_index()?).map_err(io)?;
            let Some(index) = self.read_regular_worktree_index(&scratch) else {
                return Ok(None);
            };
            let Some(config) = self.snapshot_index_config(&index, true) else {
                return Ok(None);
            };
            let Some(prewrite) = self.prewrite_worktree_objects(&scratch, index, &config, &helpers)? else {
                return Ok(None);
            };
            let (_, saved) = self.finish_prepared_worktree(scratch, prewrite.index, &config, Vec::new())?;
            Ok(Some(saved))
        });
        helpers.join();
        if let Some(saved @ WorktreeIndex::Saved(..)) = prepared? {
            let mut cached = lock();
            if cached.needs_warmup() && !cancel.load(Ordering::Relaxed) {
                *cached = saved;
            }
        }
        Ok(())
    }

    fn snapshot_worktree(
        &self,
        staging: bool,
        helpers: &crate::console::Helpers,
        untracked: impl FnOnce() -> Result<Vec<String>>,
    ) -> Result<String> {
        let fresh = tempfile::TempPath::try_from_path(self.scratch_index()?).map_err(io)?;
        // The reused stat records rely on Git comparing Unix change times as well as mtimes.
        if !cfg!(unix) {
            self.update_tracked_worktree(&fresh)?;
            return self.write_worktree_tree(&fresh, &untracked()?);
        }
        let lock = || self.undo_worktree_index.lock().unwrap_or_else(|e| e.into_inner());
        let cached = std::mem::take(&mut *lock());
        // This hint only skips preparing a reusable index. Git still checks every file
        // against a fresh copy. Growth or an inconclusive comparison restores cold probes.
        let index = self.read_regular_worktree_index(&fresh);
        if staging
            && matches!(cached, WorktreeIndex::FewEdits)
            && index.as_ref().is_some_and(|index| self.small_edit_sample(index))
        {
            drop(index);
            let (tree, next) = self.worktree_tree_with(fresh, None, untracked)?;
            let mut state = lock();
            if matches!(*state, WorktreeIndex::Cold) {
                *state = next;
            }
            return Ok(tree);
        }
        let cold = cached.needs_warmup();
        if let Some(index) = index
            && let Some(config) = self.snapshot_index_config(&index, cold)
        {
            let preferred = match cached {
                WorktreeIndex::Saved(path, previous) if previous == config.value && path.parent() == fresh.parent() => {
                    self.worktree_edits(&index, &path)
                        .is_some_and(|count| count >= MIN_REUSE_EDITS)
                        .then_some(path)
                }
                _ if cold => self
                    .prewrite_worktree_objects(&fresh, index, &config, helpers)?
                    .and_then(|prewrite| prewrite.index),
                _ => None,
            };
            let (tree, saved) = if preferred.is_some() {
                self.finish_prepared_worktree(fresh, preferred, &config, untracked()?)?
            } else {
                self.finish_fresh_worktree(fresh, &config, untracked)?
            };
            let mut state = lock();
            if matches!(*state, WorktreeIndex::Cold) || matches!(saved, WorktreeIndex::Saved(..)) {
                *state = saved;
            }
            return Ok(tree);
        }
        self.update_tracked_worktree(&fresh)?;
        let many = cold && self.tracked_edits(&fresh).is_some_and(|count| count >= MIN_REUSE_EDITS);
        let tree = self.write_worktree_tree(&fresh, &untracked()?)?;
        if many {
            *lock() = WorktreeIndex::ManyEdits;
        }
        Ok(tree)
    }

    fn finish_prepared_worktree(
        &self,
        fresh: tempfile::TempPath,
        preferred: Option<tempfile::TempPath>,
        config: &SnapshotConfig,
        untracked: Vec<String>,
    ) -> Result<(String, WorktreeIndex)> {
        if let Some(preferred) = preferred {
            match self.worktree_tree_with(preferred, Some(&config.value), || Ok(untracked.clone())) {
                Ok(result) if self.compatible(config) => return Ok(result),
                Err(Error::Cancelled) => return Err(Error::Cancelled),
                // The original copy still has the old stat data and can apply new attributes.
                _ => {}
            }
        }
        self.finish_fresh_worktree(fresh, config, || Ok(untracked))
    }

    fn finish_fresh_worktree(
        &self,
        fresh: tempfile::TempPath,
        config: &SnapshotConfig,
        untracked: impl FnOnce() -> Result<Vec<String>>,
    ) -> Result<(String, WorktreeIndex)> {
        let (tree, saved) = self.worktree_tree_with(fresh, Some(&config.value), untracked)?;
        if matches!(saved, WorktreeIndex::Saved(..)) && !self.compatible(config) {
            return Ok((tree, WorktreeIndex::Cold));
        }
        Ok((tree, saved))
    }

    /// Keep only tracked entries for the next snapshot. Git adds this snapshot's newly
    /// discovered files to a disposable copy, or to the original if copying failed.
    fn worktree_tree_with(
        &self,
        tracked: tempfile::TempPath,
        config: Option<&str>,
        untracked: impl FnOnce() -> Result<Vec<String>>,
    ) -> Result<(String, WorktreeIndex)> {
        self.update_tracked_worktree(&tracked)?;
        let paths = untracked()?;
        let edits = self.tracked_edits(&tracked);
        if edits.is_some_and(|count| count < MIN_REUSE_EDITS) {
            return Ok((self.write_worktree_tree(&tracked, &paths)?, WorktreeIndex::FewEdits));
        }
        let Some(config) = config.filter(|_| edits.is_some()) else {
            return Ok((self.write_worktree_tree(&tracked, &paths)?, WorktreeIndex::Cold));
        };
        let tree = if paths.is_empty() {
            self.write_worktree_tree(&tracked, &paths)?
        } else {
            let copy = tracked.parent().and_then(|parent| {
                let path = tempfile::NamedTempFile::new_in(parent).ok()?.into_temp_path();
                copy_index(&tracked, &path).ok()?;
                Some(path)
            });
            let Some(copy) = copy else {
                return Ok((self.write_worktree_tree(&tracked, &paths)?, WorktreeIndex::Cold));
            };
            self.write_worktree_tree(&copy, &paths)?
        };
        Ok((tree, WorktreeIndex::Saved(tracked, config.to_owned())))
    }

    fn snapshot_index_config(&self, index: &gix::index::File, cold: bool) -> Option<SnapshotConfig> {
        if cold && index.entries().len() < MIN_COLD_EDITS {
            return None;
        }
        let mut paths = Vec::new();
        for entry in index.entries() {
            paths.extend_from_slice(entry.path(index).as_ref());
            paths.push(0);
        }
        let value = self.worktree_index_config(&paths)?;
        Some(SnapshotConfig { value, paths })
    }

    fn compatible(&self, config: &SnapshotConfig) -> bool {
        self.worktree_index_config(&config.paths).as_ref() == Some(&config.value)
    }

    /// Write changed blobs ahead of the full snapshot. Git still builds the tree and keeps
    /// the stat data in the full index, rechecking files that changed during this pass.
    fn prewrite_worktree_objects(
        &self,
        scratch: &Path,
        _original: gix::index::File,
        _config: &SnapshotConfig,
        helpers: &crate::console::Helpers,
    ) -> Result<Option<WorktreePrewrite>> {
        const WORKERS: usize = 4;
        // shortcut: use disjoint directory prefixes up to two components and bound the
        // pathspec list; flat or heavily fragmented trees keep the whole-tree Git pass.
        const MAX_PREFIXES: usize = 128;
        let changed = self.spawn(
            &GitCommand::new([
                "diff-files",
                "--name-only",
                "-z",
                "--no-renames",
                "--diff-filter=AM",
                "--",
            ])
            .env("GIT_INDEX_FILE", scratch.to_string_lossy().into_owned()),
            None,
        );
        let changed = match changed {
            Ok(out) if out.status.success() => out.stdout,
            Err(Error::Cancelled) => return Err(Error::Cancelled),
            _ => return Ok(None),
        };
        #[cfg(unix)]
        if let Some(input) = crate::snapshot_pack::prepare(self.workdir(), scratch, &changed, MIN_COLD_EDITS)? {
            let mut pack = GitCommand::new([
                "-c",
                "fastimport.unpackLimit=0",
                "fast-import",
                "--quiet",
                "--done",
                "--depth=0",
            ]);
            let marks = if input.hints.is_empty() {
                None
            } else {
                scratch
                    .parent()
                    .and_then(|parent| tempfile::NamedTempFile::new_in(parent).ok())
            };
            if let Some(marks) = &marks {
                pack.args.push(format!("--export-marks={}", marks.path().display()));
            }
            match self.run_with_input(&pack, Some(&input.bytes)) {
                Ok(_) => {
                    let index = if let Some(marks) = marks
                        // Unlike a warm hit, fast-import may take substantial time between
                        // the initial check and using stat hints. Revalidate before reuse.
                        && self.compatible(_config)
                    {
                        crate::snapshot_pack::marked_index(scratch, _original, marks.path(), &input.hints)?
                    } else {
                        None
                    };
                    return Ok(Some(WorktreePrewrite { index }));
                }
                Err(Error::Cancelled) => return Err(Error::Cancelled),
                Err(_) => {} // A failed seed leaves the normal snapshot path available.
            }
        }
        let mut edits = 0;
        let mut prefixes = BTreeSet::new();
        let changed = String::from_utf8_lossy(&changed);
        for path in changed.split_terminator('\0') {
            if let Some((end, _)) = path.match_indices('/').nth(1) {
                edits += 1;
                prefixes.insert(&path[..end]);
            }
        }
        if edits < MIN_COLD_EDITS || !(WORKERS..=MAX_PREFIXES).contains(&prefixes.len()) {
            return Ok(None);
        }
        let Some(dir) = scratch.parent().and_then(|parent| {
            tempfile::Builder::new()
                .prefix("snapshot-objects-")
                .tempdir_in(parent)
                .ok()
        }) else {
            return Ok(None);
        };
        let mut groups: [Vec<String>; WORKERS] = Default::default();
        for (i, prefix) in prefixes.into_iter().enumerate() {
            groups[i % WORKERS].push(literal(prefix));
        }
        let stop = crate::cli::current_stop();
        std::thread::scope(|scope| {
            for (i, paths) in groups.into_iter().enumerate() {
                let index = dir.path().join(i.to_string());
                let stop = &stop;
                scope.spawn(move || {
                    helpers.help(|| {
                        let run = || {
                            // Failed prewrites leave the normal snapshot to read these files.
                            if copy_index(scratch, &index).is_ok() {
                                let args = ["add".into(), "-u".into(), "--".into()].into_iter().chain(paths);
                                let _ = self.run(
                                    &GitCommand::new(args).env("GIT_INDEX_FILE", index.to_string_lossy().into_owned()),
                                );
                            }
                        };
                        match stop {
                            Some(stop) => crate::cli::stoppable(stop, run),
                            None => run(),
                        }
                    });
                });
            }
        });
        crate::cli::check_stop()?;
        Ok(Some(WorktreePrewrite { index: None }))
    }

    fn tracked_edits(&self, scratch: &Path) -> Option<usize> {
        let real = self.read_regular_worktree_index(&self.git_path("index").ok()?)?;
        self.worktree_edits(&real, scratch)
    }

    /// Catch a sudden bulk edit before add -u writes thousands of loose objects. The
    /// sample only selects a strategy; Git checks the entire working tree either way.
    fn small_edit_sample(&self, index: &gix::index::File) -> bool {
        few_sampled_edits(index.entries(), |entry| {
            let path = entry.path(index).to_str().ok()?;
            let meta = self.workdir().join(path).symlink_metadata().ok()?;
            #[cfg(unix)]
            let stamp_changed = meta.ctime() != i64::from(entry.stat.ctime.secs)
                || meta.ctime_nsec() != i64::from(entry.stat.ctime.nsecs);
            #[cfg(not(unix))]
            let stamp_changed = false;
            Some(stamp_changed || meta.len() != u64::from(entry.stat.size))
        })
    }

    fn read_regular_worktree_index(&self, path: &Path) -> Option<gix::index::File> {
        use gix::index::entry::{Flags, Mode};

        let index = gix::index::File::at(path, self.local().object_hash(), true, Default::default()).ok()?;
        (index.link().is_none()
            && index.fs_monitor().is_none()
            && index.entries().iter().all(|entry| {
                let path: &[u8] = entry.path(&index).as_ref();
                matches!(entry.mode, Mode::FILE | Mode::FILE_EXECUTABLE)
                    && (entry.flags - Flags::PATH_LEN).is_empty()
                    && path != b".gitattributes"
                    && !path.ends_with(b"/.gitattributes")
            }))
        .then_some(index)
    }

    fn worktree_edits(&self, real: &gix::index::File, cached: &Path) -> Option<usize> {
        let cached = self.read_regular_worktree_index(cached)?;
        if real.entries().len() != cached.entries().len() {
            return None;
        }
        let mut edits = 0;
        for (original, working) in real.entries().iter().zip(cached.entries()) {
            // A file deleted on disk may have vanished from the saved index. Starting from that
            // index would miss the file if an editor put it back while Git still tracks it.
            if original.mode != working.mode || original.path(real) != working.path(&cached) {
                return None;
            }
            edits += usize::from(original.id != working.id);
        }
        Some(edits)
    }

    fn worktree_index_config(&self, paths: &[u8]) -> Option<String> {
        let config = match self.run(&GitCommand::new([
                "config",
                "--includes",
                "--null",
                "--get-regexp",
                r"^(core\.(autocrlf|checkstat|filemode|fsmonitor|ignorecase|ignorestat|precomposeunicode|safecrlf|sparsecheckout|splitindex|symlinks|trustctime)|index\.sparse)$",
            ])) {
            Ok(out) => out.stdout,
            Err(Error::Command { code: Some(1), .. }) => String::new(),
            Err(_) => return None,
        };
        for entry in config.split_terminator('\0') {
            let (key, value) = entry.split_once('\n').unwrap_or((entry, "true"));
            let value = value.to_ascii_lowercase();
            let supported = match key {
                "core.trustctime" => matches!(value.as_str(), "true" | "yes" | "on" | "1"),
                "core.checkstat" => value == "default",
                "core.autocrlf"
                | "core.fsmonitor"
                | "core.ignorestat"
                | "core.sparsecheckout"
                | "core.splitindex"
                | "index.sparse" => matches!(value.as_str(), "false" | "no" | "off" | "0" | ""),
                _ => true,
            };
            if !supported {
                return None;
            }
        }
        // Attributes from the checkout, the Git directory or global configuration can change
        // what Git stores even when the file hasn't changed. Use the real index in those cases.
        self.run_with_input(&GitCommand::new(["check-attr", "--all", "-z", "--stdin"]), Some(paths))
            .ok()?
            .stdout
            .is_empty()
            .then_some(config)
    }

    /// The untracked files a snapshot keeps: not ignored, and not too big.
    fn untracked_files(&self) -> Result<Vec<String>> {
        Ok(self
            .run(&GitCommand::new(["ls-files", "-z", "-o", "--exclude-standard"]))?
            .stdout
            .split('\0')
            .filter(|p| !p.is_empty() && !p.ends_with('/') && self.small_file(p))
            .map(str::to_owned)
            .collect())
    }

    fn update_tracked_worktree(&self, scratch: &Path) -> Result<()> {
        let file = scratch.to_string_lossy().into_owned();
        let with_scratch = |cmd: GitCommand| cmd.env("GIT_INDEX_FILE", file.clone());
        // No pathspec: the whole tree, and no error when nothing is tracked yet (newer git
        // refuses `:/` then, as a pathspec that matches no file).
        // Hidden tracked edits still belong to Undo. Clear the flags only in this
        // scratch index; absent sparse-checkout files keep their recorded contents.
        let mut reveal = Vec::new();
        if scratch.exists() {
            for (path, flags) in self.hidden_index_files(scratch)? {
                if flags.contains(gix::index::entry::Flags::SKIP_WORKTREE) {
                    match self.workdir().join(&path).symlink_metadata() {
                        Ok(_) => {}
                        Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                        Err(err) => return Err(io(err)),
                    }
                }
                reveal.extend_from_slice(path.as_bytes());
                reveal.push(0);
            }
        }
        if !reveal.is_empty() {
            // update-index treats these switches as separate modes, so run each one.
            for flag in ["--no-assume-unchanged", "--no-skip-worktree"] {
                self.run_with_input(
                    &with_scratch(GitCommand::new(["update-index", flag, "-z", "--stdin"])),
                    Some(&reveal),
                )?;
            }
        }
        // Since Git 2.34, add also checks the cone even when Git has already
        // cleared skip-worktree on a file that reappeared outside it.
        let sparse = !reveal.is_empty() || self.git_dir().join("info/sparse-checkout").try_exists().map_err(io)?;
        let add = if sparse && crate::config::version_at_least(&crate::config::git_version()?, 2, 34) {
            GitCommand::new(["add", "--sparse", "-u"])
        } else {
            GitCommand::new(["add", "-u"])
        };
        self.run(&with_scratch(add))?;
        Ok(())
    }

    fn write_worktree_tree(&self, scratch: &Path, untracked: &[String]) -> Result<String> {
        let file = scratch.to_string_lossy().into_owned();
        let with_scratch = |cmd: GitCommand| cmd.env("GIT_INDEX_FILE", file.clone());
        if !untracked.is_empty() {
            let list = untracked.iter().map(|p| literal(p)).collect::<Vec<_>>().join("\0");
            self.run_with_input(
                &with_scratch(GitCommand::new([
                    "add",
                    "--pathspec-from-file=-",
                    "--pathspec-file-nul",
                ])),
                Some(list.as_bytes()),
            )?;
        }
        let out = self.run(&with_scratch(GitCommand::new(["write-tree"])))?;
        let tree = out.stdout.trim();
        // With nothing at all to write, the scratch index has no entries: the empty tree.
        Ok(if tree.is_empty() {
            self.empty_tree_id()
        } else {
            tree.to_owned()
        })
    }

    /// Read in Oxbow, as `git symbolic-ref HEAD` and `git rev-parse HEAD` would say it.
    pub(crate) fn head_state(&self) -> Result<HeadState> {
        let head = self.head()?;
        Ok(HeadState {
            branch: head.branch,
            commit: head.commit,
        })
    }

    /// Every ref and the object it points at, except the stash (see [`Self::stash_records`])
    /// and the log's own ref: what `git for-each-ref` lists. A symbolic ref such
    /// as `origin/HEAD` points at what its target does; a broken one is left out, as git does.
    pub(crate) fn all_refs(&self) -> Result<BTreeMap<String, String>> {
        let mut out = BTreeMap::new();
        // A restore must not move Git's bisect refs, the stash or its own log.
        let include =
            |name: &str| name != "refs/stash" && !name.starts_with("refs/oxbow/") && !name.starts_with("refs/bisect/");
        if self.uses_reftable() {
            self.table_refs(|name, id, _| {
                if include(name) {
                    out.insert(name.to_owned(), id.to_string());
                }
            })?;
            return Ok(out);
        }
        let repo = self.local();
        let platform = repo.references().map_err(Error::git)?;
        for reference in platform.all().map_err(Error::git)? {
            let Ok(reference) = reference else { continue };
            let name = reference.name().as_bstr().to_string();
            if !include(&name) {
                continue;
            }
            let mut at = reference;
            let mut hops = 0;
            let id = loop {
                match at.target() {
                    gix::refs::TargetRef::Object(id) => break Some(id.to_owned()),
                    gix::refs::TargetRef::Symbolic(_) if hops < 5 => match at.follow() {
                        Some(Ok(next)) => {
                            at = next;
                            hops += 1;
                        }
                        _ => break None,
                    },
                    gix::refs::TargetRef::Symbolic(_) => break None,
                }
            };
            if let Some(id) = id {
                out.insert(name, id.to_string());
            }
        }
        Ok(out)
    }

    pub(crate) fn verify_drop(
        &self,
        drop_id: Option<&str>,
        id: &str,
        message: &str,
        current: &[StashRecord],
    ) -> Result<()> {
        let changed = || Error::Changed("Couldn’t verify the dropped stash. Check Stashes before trying again.".into());
        let token = drop_id.filter(|s| !s.is_empty()).ok_or_else(changed)?;
        let oldest = oldest_step_time();
        let log = read_log(&self.oplog_file(), oldest)?;
        let mut matches = log
            .entries
            .iter()
            .filter(|entry| entry.drop_id.as_deref() == Some(token));
        let drop = matches.next().ok_or_else(changed)?;
        if matches.next().is_some()
            || drop.failed
            || drop.kind != "drop"
            || !drop.available(&self.snapshot_objects()?, oldest)
        {
            return Err(changed());
        }
        let state = drop.stash.as_ref().ok_or_else(changed)?;
        let removed = state.before.iter().enumerate().any(|(i, entry)| {
            entry.id == id
                && entry.message == message
                && state.before[..i]
                    .iter()
                    .chain(&state.before[i + 1..])
                    .eq(state.after.iter())
        });
        if !removed || !current.ends_with(&state.after) {
            return Err(changed());
        }
        if current[..current.len() - state.after.len()]
            .iter()
            .any(|entry| entry.id == id)
        {
            return Err(Error::Changed("This stash is already back in Stashes.".into()));
        }
        Ok(())
    }

    /// The stash list, newest first, as `git log -g refs/stash` gives it: read in Oxbow.
    pub(crate) fn stash_records(&self) -> Result<Vec<StashRecord>> {
        Ok(self
            .stashes()?
            .into_iter()
            .map(|stash| StashRecord {
                id: stash.id,
                message: stash.message,
            })
            .collect())
    }

    /// The local branches among `refs` that moved to a commit that doesn't have the old one.
    fn rewrites(&self, refs: &[RefMove]) -> Vec<String> {
        refs.iter()
            .filter(|m| m.name.starts_with("refs/heads/"))
            .filter_map(|m| match (&m.before, &m.after) {
                (Some(before), Some(after)) if !self.is_ancestor(before, after) => Some(m.name.clone()),
                _ => None,
            })
            .collect()
    }

    /// The kind of each object that exists: `commit`, `tag`, `tree` or `blob`.
    fn object_kinds(&self, ids: &[String]) -> Result<Vec<(String, String)>> {
        let unique: BTreeSet<&String> = ids.iter().collect();
        let repo = self.local();
        Ok(unique
            .into_iter()
            .filter_map(|id| {
                let oid = gix::ObjectId::from_hex(id.as_bytes()).ok()?;
                if oid.kind() != repo.object_hash() {
                    return None;
                }
                let header = repo.find_header(oid).ok()?;
                Some((id.clone(), header.kind().to_string()))
            })
            .collect())
    }

    pub(crate) fn object_exists(&self, id: &str) -> bool {
        self.snapshot_objects().is_ok_and(|repo| has_object(&repo, id))
    }

    pub(crate) fn git_path(&self, name: &str) -> Result<PathBuf> {
        if let Some(path) = self.git_paths.lock().ok().and_then(|paths| paths.get(name).cloned()) {
            return Ok(path);
        }
        let out = self.run(&GitCommand::new(["rev-parse", "--git-path", name]))?;
        let path = self.workdir().join(out.stdout.trim());
        if let Ok(mut paths) = self.git_paths.lock() {
            paths.insert(name.to_owned(), path.clone());
        }
        Ok(path)
    }

    fn oplog_file(&self) -> PathBuf {
        self.git_dir().join("oxbow/oplog.jsonl")
    }

    /// git expires reflog entries like the log's after 30 days; a longer setting needs a
    /// longer expiry for this one ref.
    fn keep_long_enough(&self) {
        let days = keep_days();
        if days <= 30 {
            return;
        }
        let key = format!("gc.{OPLOG_REF}.reflogExpireUnreachable");
        let value = format!("{days} days");
        if self.config_value(&key).as_deref() != Some(value.as_str()) {
            // Tried again with the next step, and the Console shows why it failed. Until then git
            // may let steps older than 30 days go, and Undo says it can't bring those back.
            let _ = self.run(&GitCommand::new(["config", &key, &value]));
        }
    }

    /// What `action` does, in a few words, as the Undo history names it: "Commit to main".
    pub fn action_title(&self, action: &Action) -> String {
        let head = self.head().map_or(
            HeadState {
                branch: None,
                commit: None,
            },
            |h| HeadState {
                branch: h.branch,
                commit: h.commit,
            },
        );
        self.describe(action, &head).1
    }

    /// The icon and title of the step `action` makes.
    fn describe(&self, action: &Action, head: &HeadState) -> (&'static str, String) {
        let here = head.branch.clone().unwrap_or_else(|| "HEAD".to_owned());
        let files = |paths: &[String]| match paths {
            [one] => one.clone(),
            many => format!("{} files", many.len()),
        };
        let hunk = |lines: &Option<Vec<usize>>, path: &str| match lines {
            Some(lines) if lines.len() == 1 => format!("1 line of {path}"),
            Some(lines) => format!("{} lines of {path}", lines.len()),
            None => format!("a hunk of {path}"),
        };
        match action {
            Action::Stage { paths } => ("stage", format!("Stage {}", files(paths))),
            Action::Unstage { paths } => ("unstage", format!("Unstage {}", files(paths))),
            Action::Discard { paths } => ("discard", format!("Discard changes in {}", files(paths))),
            Action::StageHunk { path, lines, .. } => ("stage", format!("Stage {}", hunk(lines, path))),
            Action::UnstageHunk { path, lines, .. } => ("unstage", format!("Unstage {}", hunk(lines, path))),
            Action::DiscardHunk { path, lines, .. } => ("discard", format!("Discard {}", hunk(lines, path))),
            Action::Ignore { pattern, .. } => ("ignore", format!("Ignore {pattern}")),
            Action::Untrack { paths } => ("ignore", format!("Stop tracking {}", files(paths))),
            Action::Commit { amend: true, .. } => ("commit", format!("Amend the last commit on {here}")),
            Action::Commit { empty: true, .. } => ("commit", format!("Commit without changes to {here}")),
            Action::Commit {
                changelist: Some(id), ..
            } => match self.changelist_name(id) {
                Ok(name) => ("commit", format!("Commit “{name}” to {here}")),
                Err(_) => ("commit", format!("Commit a changelist to {here}")),
            },
            Action::Commit { .. } => ("commit", format!("Commit to {here}")),
            Action::StageChangelist { paths, .. } => ("stage", format!("Stage {}", files(paths))),
            Action::DiscardChangelist { paths, .. } => ("discard", format!("Discard changes in {}", files(paths))),
            Action::Fetch { remote } => ("fetch", format!("Fetch {}", remote.as_deref().unwrap_or("all remotes"))),
            Action::Pull { remote, branch, .. } => ("pull", format!("Pull {remote}/{branch}")),
            Action::Push {
                remote,
                branch,
                merge_request: Some(_),
                ..
            } => ("push", format!("Push {branch} to {remote} with a merge request")),
            Action::Push {
                remote, branch, force, ..
            } => (
                "push",
                format!("{} {branch} to {remote}", if *force { "Force push" } else { "Push" }),
            ),
            Action::PullAndPush { branch, .. } => ("push", format!("Pull and push {branch}")),
            Action::ReplayAndPush { branch, remote, .. } => {
                ("push", format!("Copy new commits and force push {branch} to {remote}"))
            }
            Action::AbortRebase => ("undo", "Undo the pull".to_owned()),
            Action::Switch { branch, .. } => ("checkout", format!("Check out {branch}")),
            Action::Detach { commit, .. } => ("checkout", format!("Check out {}", short_id(commit))),
            Action::Track { remote, branch, .. } => ("checkout", format!("Check out {branch} from {remote}")),
            Action::CreateBranch { name, .. } => ("branch", format!("Create branch {name}")),
            Action::RenameBranch { from, to, .. } => ("branch", format!("Rename {from} to {to}")),
            Action::DeleteBranch { name, .. } => ("drop", format!("Delete branch {name}")),
            Action::DeleteRemoteBranch { remote, branch, .. } => ("drop", format!("Delete {branch} on {remote}")),
            Action::Merge { branch, method, .. } => {
                let branch = branch_label(branch);
                match method {
                    MergeMethod::Merge => ("merge", format!("Merge {branch} into {here}")),
                    MergeMethod::Squash => ("merge", format!("Squash {branch} into {here}")),
                    MergeMethod::Rebase => ("rebase", format!("Rebase {here} onto {branch}")),
                    MergeMethod::FastForward => ("merge", format!("Fast-forward {here} to {branch}")),
                }
            }
            Action::Continue { .. } => ("merge", "Continue after conflicts".to_owned()),
            Action::Abort => ("undo", "Abort the operation".to_owned()),
            Action::Skip => ("rebase", "Skip a commit".to_owned()),
            Action::Resolve { path, .. } | Action::ResolveWorking { path, .. } | Action::TakeFile { path, .. } => {
                ("merge", format!("Resolve {path}"))
            }
            Action::CherryPick { commit } => ("cherry", format!("Cherry-pick {} onto {here}", short_id(commit))),
            Action::SavePatches { .. } => ("commit", "Save commits as patches".to_owned()),
            Action::ApplyPatches { paths } => (
                "commit",
                match paths.as_slice() {
                    [one] => format!(
                        "Apply {} to {here}",
                        std::path::Path::new(one)
                            .file_name()
                            .map_or_else(|| one.clone(), |n| n.to_string_lossy().into_owned())
                    ),
                    _ => format!("Apply {} patch files to {here}", paths.len()),
                },
            ),
            Action::Revert { commit } => ("revert", format!("Revert {}", short_id(commit))),
            Action::RevertFile { commit, path, .. } => ("revert", format!("Revert {path} of {}", short_id(commit))),
            Action::CherryPickFile { commit, path, .. } => {
                ("cherry", format!("Cherry-pick {path} from {}", short_id(commit)))
            }
            Action::TakeVersion { commit, path } => ("checkout", format!("Take {path} from {}", short_id(commit))),
            Action::RestoreLocalVersion { path, .. } => ("checkout", format!("Restore {path} from Local History")),
            Action::ApplySuggestion { path, .. } => ("edit", format!("Apply a suggestion to {path}")),
            Action::Reset { commit, mode } => (
                "reset",
                format!(
                    "{} reset {here} to {}",
                    match mode {
                        ResetMode::Soft => "Soft",
                        ResetMode::Mixed => "Mixed",
                        ResetMode::Hard => "Hard",
                    },
                    if matches!(commit.len(), 40 | 64) {
                        short_id(commit)
                    } else {
                        commit.clone()
                    }
                ),
            ),
            Action::Reword { .. } => ("edit", format!("Edit the last message on {here}")),
            Action::StashPush { staged: true, .. } => ("stash", "Stash staged changes".to_owned()),
            Action::StashPush { .. } => ("stash", "Stash changes".to_owned()),
            Action::StashHunk {
                lines: Some(_), path, ..
            } => ("stash", format!("Stash lines of {path}")),
            Action::StashHunk { path, .. } => ("stash", format!("Stash a hunk of {path}")),
            Action::StashApply { pop: true, .. } => ("pop", "Pop a stash".to_owned()),
            Action::StashApply { .. } => ("pop", "Apply a stash".to_owned()),
            Action::StashApplyFiles { paths, .. } => (
                "pop",
                match paths.as_slice() {
                    [path] => format!("Apply {path} from a stash"),
                    _ => format!("Apply {} files from a stash", paths.len()),
                },
            ),
            Action::StashRemoveFiles { paths, .. } => (
                "stash",
                match paths.as_slice() {
                    [path] => format!("Remove {path} from a stash"),
                    _ => format!("Remove {} files from a stash", paths.len()),
                },
            ),
            Action::StashTakeVersion { path, .. } => ("checkout", format!("Take {path} from a stash")),
            Action::StashRename { message, .. } => ("stash", format!("Rename a stash to {message}")),
            Action::StashDrop { .. } => ("drop", "Drop a stash".to_owned()),
            Action::StashStore { .. } => ("stash", "Put a stash back".to_owned()),
            Action::StashBranch { name, .. } => ("branch", format!("Create branch {name} from a stash")),
            Action::AddRemote { name, .. } => ("remote", format!("Add remote {name}")),
            Action::SetRemoteUrl { name, .. } => ("remote", format!("Change the address of {name}")),
            Action::AddSshKey { .. } => ("remote", "Add an SSH key to the agent".to_owned()),
            Action::RemoveRemote { name } => ("remote", format!("Remove remote {name}")),
            Action::Optimize => ("box", "Optimize the repository".to_owned()),
            Action::CreateTag { name, .. } => ("tag", format!("Create tag {name}")),
            Action::PushTags { remote, .. } => ("tag", format!("Push tags to {remote}")),
            Action::DeleteTag { name, .. } => ("tag", format!("Delete tag {name}")),
            Action::FetchTags { remote } => ("fetch", format!("Fetch tags from {remote}")),
            Action::UseRemoteTag { name, remote, .. } => ("tag", format!("Use {remote} tag {name}")),
            Action::Unshallow { remote } => ("fetch", format!("Fetch the full history from {remote}")),
            Action::Restore { id, after } => {
                let title = self.log_position(id).map_or_else(
                    |_| "a step".to_owned(),
                    |(log, at)| format!("“{}”", log.entries[at].title),
                );
                (
                    "undo",
                    if *after {
                        format!("Restore to after {title}")
                    } else {
                        format!("Undo {title}")
                    },
                )
            }
            Action::ClearOperationLog => ("drop", "Clear the Operation Log".to_owned()),
            Action::EditStack { plan } if !plan.splits.is_empty() => {
                let split: Vec<String> = plan.splits.iter().map(|s| short_id(&s.id)).collect();
                ("rebase", format!("Edit stack {}: split {}", plan.top, split.join(", ")))
            }
            Action::EditStack { plan } => ("rebase", format!("Edit stack {}", plan.top)),
            Action::PullRequestMerged { branch, base, .. } => (
                "merge",
                format!("Bring in the merged pull request of {branch} into {base}"),
            ),
            Action::DeleteMergedBranch { branch, .. } => ("drop", format!("Delete the merged branch {branch}")),
            Action::LfsTrack { pattern, .. } => ("lfs", format!("Track {pattern} with Git LFS")),
            Action::LfsUntrack { pattern } => ("lfs", format!("Stop tracking {pattern} with Git LFS")),
            Action::LfsPull { paths, .. } if paths.len() == 1 => ("fetch", format!("Download {}", paths[0])),
            Action::LfsPull { paths, .. } if !paths.is_empty() => {
                ("fetch", format!("Download {} LFS files", paths.len()))
            }
            Action::LfsPull {
                include: Some(pattern), ..
            } => ("fetch", format!("Download LFS files of {pattern}")),
            Action::LfsPull { include: None, .. } => ("fetch", "Download LFS files".to_owned()),
            Action::LfsPrune => ("lfs", "Free up LFS space".to_owned()),
            Action::LfsInstall { .. } => ("lfs", "Install Git LFS".to_owned()),
            Action::BisectStart { .. } => ("bisect", "Start a bisect".to_owned()),
            Action::BisectMark { mark, commit } => (
                "bisect",
                format!(
                    "Mark {} as {}",
                    commit.as_deref().map_or_else(|| "the commit".to_owned(), short_id),
                    match mark {
                        crate::bisect::BisectMark::Good => "good",
                        crate::bisect::BisectMark::Bad => "bad",
                        crate::bisect::BisectMark::Skip => "skipped",
                    }
                ),
            ),
            Action::BisectReset => ("bisect", "Finish the bisect".to_owned()),
            // Worktree steps stay out of the log; these only name them.
            Action::WorktreeAdd { path, .. } => ("worktree", format!("Add the worktree {path}")),
            Action::WorktreeRemove { path, .. } => ("worktree", format!("Remove the worktree {path}")),
            Action::WorktreeLock { path, .. } => ("worktree", format!("Lock the worktree {path}")),
            Action::WorktreeUnlock { path } => ("worktree", format!("Unlock the worktree {path}")),
            Action::WorktreePrune => ("worktree", "Prune worktrees".to_owned()),
            Action::WorktreeRepair { path } => ("worktree", format!("Repair the worktree {path}")),
            Action::SubmoduleUpdate { paths, latest } => (
                "box",
                match (paths.as_slice(), latest) {
                    ([], false) => "Update submodules".to_owned(),
                    ([], true) => "Pull the latest of every submodule".to_owned(),
                    ([path], false) => format!("Update the submodule {path}"),
                    ([path], true) => format!("Pull the latest of the submodule {path}"),
                    (_, false) => format!("Update {} submodules", paths.len()),
                    (_, true) => format!("Pull the latest of {} submodules", paths.len()),
                },
            ),
            Action::SubmoduleSync { paths } => (
                "box",
                match paths.as_slice() {
                    [path] => format!("Sync the URL of the submodule {path}"),
                    _ => "Sync submodule URLs".to_owned(),
                },
            ),
            Action::SubmoduleAdd { path, .. } => ("box", format!("Add the submodule {path}")),
            Action::SubmoduleRemove { path } => ("box", format!("Remove the submodule {path}")),
            Action::PushBranches { remote, branches } => {
                ("push", format!("Push {} branches to {remote}", branches.len()))
            }
            Action::AddToCommit { commit, .. } => ("commit", format!("Add staged changes to {}", short_id(commit))),
            Action::Fix { fix, .. } => match fix {
                Fix::MoveCommits { count: 1, to, .. } => ("branch", format!("Move 1 commit from {here} to {to}")),
                Fix::MoveCommits { count, to, .. } => ("branch", format!("Move {count} commits from {here} to {to}")),
                Fix::AddToLast { paths, .. } if paths.is_empty() => {
                    ("commit", format!("Add staged changes to the last commit on {here}"))
                }
                Fix::AddToLast { paths, .. } => {
                    ("commit", format!("Add {} to the last commit on {here}", files(paths)))
                }
                Fix::UndoLast { .. } => ("undo", format!("Undo the last commit on {here}")),
                Fix::RevertPushed { commit, push: true } => {
                    ("revert", format!("Revert {} and push {here}", short_id(commit)))
                }
                Fix::RevertPushed { commit, .. } => ("revert", format!("Revert {}", short_id(commit))),
                Fix::SaveDetached { name, .. } => ("branch", format!("Keep work on the new branch {name}")),
            },
        }
    }

    /// One line on what the step did: the new commit's message, or what moved and changed.
    fn detail(&self, action: &Action, before: &Snapshot, after: &Snapshot, refs: &[RefMove]) -> String {
        let made_commit = matches!(
            action,
            Action::Commit { .. }
                | Action::Reword { .. }
                | Action::CherryPick { .. }
                | Action::Revert { .. }
                | Action::Continue { .. }
        );
        if made_commit
            && after.head.commit != before.head.commit
            && let Some(commit) = &after.head.commit
            && let Ok(out) = self.run(&GitCommand::new(["log", "-1", "--format=%s", commit]))
        {
            return out.stdout.trim().to_owned();
        }
        let mut parts = Vec::new();
        let local: Vec<&RefMove> = refs.iter().filter(|m| !m.name.starts_with("refs/remotes/")).collect();
        if let [one] = local.as_slice() {
            let name = short_ref(&one.name);
            parts.push(match (&one.before, &one.after) {
                (Some(a), Some(b)) => format!("{name} {} → {}", short_id(a), short_id(b)),
                (None, Some(b)) => format!("{name} at {}", short_id(b)),
                (Some(a), None) => format!("{name} was at {}", short_id(a)),
                (None, None) => name,
            });
        } else if !local.is_empty() {
            parts.push(format!("{} refs moved", local.len()));
        }
        let remote = refs.len() - local.len();
        if remote > 0 && local.is_empty() {
            parts.push(format!(
                "{remote} remote {}",
                if remote == 1 {
                    "branch updated"
                } else {
                    "branches updated"
                }
            ));
        }
        // Files whose path, id or mode differ, as `git diff-tree -r` lists them.
        let repo = self.local();
        let changed = |a: &str, b: &str| {
            let tree = |id: &str| {
                gix::ObjectId::from_hex(id.as_bytes())
                    .ok()
                    .filter(|id| id.kind() == repo.object_hash())
                    .and_then(|id| repo.find_tree(id).ok())
            };
            let (Some(a), Some(b)) = (tree(a), tree(b)) else {
                return 0;
            };
            repo.diff_tree_to_tree(Some(&a), Some(&b), Some(gix::diff::Options::default()))
                .map(|changes| changes.iter().filter(|c| !c.entry_mode().is_tree()).count())
                .unwrap_or(0)
        };
        if before.trees.worktree != after.trees.worktree {
            let n = changed(&before.trees.worktree, &after.trees.worktree);
            if n > 0 {
                parts.push(format!("{n} {} changed", if n == 1 { "file" } else { "files" }));
            }
        } else if before.trees.index != after.trees.index
            && let (Some(a), Some(b)) = (&before.trees.index, &after.trees.index)
        {
            let n = changed(a, b);
            if n > 0 {
                parts.push(format!(
                    "{n} {} in the staging area",
                    if n == 1 { "file" } else { "files" }
                ));
            }
        }
        if before.stash != after.stash {
            parts.push(format!("{} in the stash list", after.stash.len()));
        }
        parts.join(" · ")
    }
}

/// Author and committer for the log's own commits, which must work without a configured name.
fn identity(cmd: GitCommand) -> GitCommand {
    cmd.env("GIT_AUTHOR_NAME", "Oxbow")
        .env("GIT_AUTHOR_EMAIL", "oxbow@localhost")
        .env("GIT_COMMITTER_NAME", "Oxbow")
        .env("GIT_COMMITTER_EMAIL", "oxbow@localhost")
}

/// Days in a git expiry such as `30 days`, `2.weeks` or `never`; `None` for never. What can't be
/// read counts as git's default, 30 days.
pub(crate) fn expiry_days(value: &str) -> Option<u32> {
    let value = value.trim().to_ascii_lowercase();
    if matches!(value.as_str(), "never" | "false") {
        return None;
    }
    if value == "now" || value == "all" {
        return Some(0);
    }
    let digits: String = value.chars().take_while(char::is_ascii_digit).collect();
    let unit = value[digits.len()..].trim_start_matches(['.', ' ']);
    let Ok(n) = digits.parse::<u32>() else {
        return Some(30);
    };
    Some(if unit.starts_with("week") {
        n.saturating_mul(7)
    } else if unit.starts_with("month") {
        n.saturating_mul(30)
    } else if unit.starts_with("year") {
        n.saturating_mul(365)
    } else if unit.starts_with("day") {
        n
    } else if unit.starts_with("hour") || unit.starts_with("minute") || unit.starts_with("second") {
        0
    } else {
        30
    })
}

/// Shorten full object IDs for display; keep ref names and revision expressions intact.
pub(crate) fn short_id(id: &str) -> String {
    let full = matches!(id.len(), 40 | 64) && id.bytes().all(|b| b.is_ascii_hexdigit());
    if full { id[..7].to_owned() } else { id.to_owned() }
}

/// `main` for `refs/heads/main`, `tag v1.0` for `refs/tags/v1.0`.
pub(crate) fn short_ref(name: &str) -> String {
    if let Some(branch) = name.strip_prefix("refs/heads/") {
        branch.to_owned()
    } else if let Some(tag) = name.strip_prefix("refs/tags/") {
        format!("tag {tag}")
    } else if let Some(remote) = name.strip_prefix("refs/remotes/") {
        remote.to_owned()
    } else {
        name.to_owned()
    }
}

fn few_sampled_edits<T>(entries: &[T], mut edited: impl FnMut(&T) -> Option<bool>) -> bool {
    use std::hash::{BuildHasher, BuildHasherDefault, DefaultHasher};

    const SAMPLES: usize = 128;
    let stride = entries.len().div_ceil(SAMPLES).max(1);
    // Allow for undercounting, but a single hit can represent hundreds of files.
    let limit = (MIN_COLD_EDITS / 2).div_ceil(stride).max(2);
    let mut changed = 0;
    // Vary the offset so a fixed stride cannot consistently miss e.g. every other file.
    let offsets = BuildHasherDefault::<DefaultHasher>::default();
    for (i, group) in entries.chunks(stride).enumerate() {
        let entry = &group[offsets.hash_one(i) as usize % group.len()];
        let Some(hit) = edited(entry) else { return false };
        changed += usize::from(hit);
        if changed >= limit {
            return false;
        }
    }
    true
}

fn oldest_step_time() -> i64 {
    now() - i64::from(keep_days()) * 86_400
}

fn has_object(repo: &gix::Repository, id: &str) -> bool {
    gix::ObjectId::from_hex(id.as_bytes()).is_ok_and(|oid| oid.kind() == repo.object_hash() && repo.has_object(oid))
}

fn missing_step() -> Error {
    Error::Git("this step is no longer in the Operation Log".into())
}

#[derive(Default)]
struct Log {
    entries: Vec<OpEntry>,
    by_id: HashMap<String, usize>,
    oldest: i64,
}

impl Log {
    fn position(&self, local: &gix::Repository, id: &str, oldest: i64) -> Result<usize> {
        self.by_id
            .get(id)
            .copied()
            .filter(|&at| self.entries[at].available(local, oldest))
            .ok_or_else(missing_step)
    }
}

/// Only keep steps inside the retention window. Recheck the cutoff on every lookup:
/// expanding the window needs a reread, and shrinking it must hide old steps immediately.
fn read_log(file: &Path, oldest: i64) -> Result<Arc<Log>> {
    type Read = (PathBuf, std::time::SystemTime, u64, Arc<Log>);
    static LAST: Mutex<Vec<Read>> = Mutex::new(Vec::new());
    let unreadable = |err: std::io::Error| Error::Git(format!("oplog.jsonl: {err}"));
    let meta = match std::fs::metadata(file) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Arc::default()),
        Err(err) => return Err(unreadable(err)),
    };
    let stamp = (meta.modified().map_err(unreadable)?, meta.len());
    if let Ok(last) = LAST.lock()
        && let Some((_, _, _, log)) = last.iter().find(|(path, modified, len, log)| {
            path == file && (*modified, *len) == stamp && (0..3600).contains(&(oldest - log.oldest))
        })
    {
        return Ok(log.clone());
    }
    let input = BufReader::new(std::fs::File::open(file).map_err(unreadable)?);
    let mut entries: Vec<OpEntry> = Vec::new();
    let mut seen = HashMap::new();
    for (line, text) in input.lines().enumerate() {
        crate::cli::check_stop()?;
        let Ok(mut entry) = serde_json::from_str::<OpEntry>(&text.map_err(unreadable)?) else {
            continue;
        };
        if !crate::cli::is_oid(&entry.id) {
            continue;
        }
        // Even an expired occurrence makes a bare ID ambiguous in an old log.
        let index = (entry.time >= oldest).then_some(entries.len());
        if let Some((previous, number)) = seen.insert(entry.id.clone(), (index, line)) {
            if let Some(previous) = previous {
                entries[previous].id = format!("{}:{number}", entry.id);
            }
            entry.id = format!("{}:{line}", entry.id);
        }
        if index.is_some() {
            // Resolve entries from older logs also lack the operation metadata, even when
            // the last file had already been staged. Their titles are written by Oxbow.
            if entry.title.starts_with("Resolve ") {
                entry.before.operation = true;
                entry.after.operation = true;
            }
            if matches!(
                entry.title.as_str(),
                "Continue after conflicts" | "Abort the operation" | "Skip a commit"
            ) {
                entry.before.operation = true;
            }
            entries.push(entry);
        }
    }
    drop(seen);
    let by_id = entries
        .iter()
        .enumerate()
        .map(|(i, entry)| (entry.id.clone(), i))
        .collect();
    let log = Arc::new(Log { entries, by_id, oldest });
    if let Ok(mut last) = LAST.lock() {
        last.retain(|(path, ..)| path != file);
        if last.len() >= 8 {
            last.remove(0);
        }
        last.push((file.to_path_buf(), stamp.0, stamp.1, log.clone()));
    }
    Ok(log)
}

/// Lock a sibling across append, atomic replacement and Clear. A lock on the log
/// itself would let a waiting writer append to the old file after replacement.
fn log_writer(file: &Path) -> std::io::Result<Option<std::fs::File>> {
    let lock = std::fs::File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(file.with_extension("lock"))?;
    match lock.lock() {
        Ok(()) => Ok(Some(lock)),
        // On volumes without file locking, keep the old append-only behavior.
        Err(err) if err.kind() == std::io::ErrorKind::Unsupported => Ok(None),
        Err(err) => Err(err),
    }
}

/// Amortize cleanup over a day's writes. Preserve unknown lines verbatim and wait
/// for all legacy duplicate selectors to expire before renumbering any rows.
fn compact_log(file: &Path) -> std::io::Result<()> {
    let oldest = oldest_step_time();
    let parse = |line: &str| {
        serde_json::from_str::<OpEntry>(line)
            .ok()
            .filter(|e| crate::cli::is_oid(&e.id))
    };
    let mut input = BufReader::new(std::fs::File::open(file)?);
    let mut text = String::new();
    loop {
        text.clear();
        if input.read_line(&mut text)? == 0 {
            return Ok(());
        }
        if let Some(first) = parse(&text) {
            if first.time >= oldest - 86_400 {
                return Ok(());
            }
            break;
        }
    }
    std::io::Seek::rewind(&mut input)?;
    let mut output = tempfile::NamedTempFile::new_in(file.parent().unwrap())?;
    let mut seen = HashMap::new();
    for line in input.lines() {
        let line = line?;
        if let Some(entry) = parse(&line) {
            let live = entry.time >= oldest;
            if seen.insert(entry.id, live).is_some_and(|previous| previous || live) {
                return Ok(());
            }
            if !live {
                continue;
            }
        }
        writeln!(output, "{line}")?;
    }
    output.persist(file)?;
    Ok(())
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

/// Keep the index's time so Git will recheck files changed in the same tick.
fn copy_index(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::copy(from, to)?;
    let modified = std::fs::metadata(from)?.modified()?;
    std::fs::File::options().write(true).open(to)?.set_modified(modified)
}

fn io(err: std::io::Error) -> Error {
    Error::Git(err.to_string())
}

/// Makes `.git/oxbow`, where the snapshots and the log go, saying in plain words why it can't:
/// the words show when Undo isn't ready for a step.
fn make_folder(dir: &std::path::Path) -> Result<()> {
    use std::io::ErrorKind;
    std::fs::create_dir_all(dir).map_err(|err| {
        Error::Git(match err.kind() {
            ErrorKind::AlreadyExists | ErrorKind::NotADirectory => {
                "a file named .git/oxbow is where Oxbow keeps a folder of its own. Move the file away, and Undo works again".into()
            }
            ErrorKind::PermissionDenied => {
                "Oxbow isn’t allowed to write in the repository’s .git folder. Check who owns it".into()
            }
            ErrorKind::ReadOnlyFilesystem => "the disk the repository is on can’t be written to".into(),
            ErrorKind::StorageFull => "the disk is full".into(),
            _ => format!("can’t make the folder .git/oxbow: {err}"),
        })
    })
}

#[cfg(test)]
mod tests {
    use super::{expiry_days, short_id};

    #[test]
    fn small_edit_sample_needs_two_hits_in_a_large_checkout() {
        let files = (0..65_536).collect::<Vec<_>>();
        let mut sample = Vec::new();
        assert!(super::few_sampled_edits(&files, |&i| {
            sample.push(i);
            Some(false)
        }));
        assert_eq!(sample.len(), 128);
        assert!(super::few_sampled_edits(&files, |&i| Some(i == sample[0])));
        assert!(!super::few_sampled_edits(&files, |i| Some(sample[..2].contains(i))));
        assert!(!super::few_sampled_edits(&files, |_| None));
    }

    #[test]
    fn only_full_object_ids_are_shortened() {
        assert_eq!(short_id("abcdef0123456789abcdef0123456789abcdef01"), "abcdef0");
        for name in [
            "",
            "abcdef01",
            "release-2026.11",
            "123456ä",
            "123456😀",
            "ветка-длинная",
            "HEAD~12",
        ] {
            assert_eq!(short_id(name), name);
        }
        let non_hex = "z".repeat(40);
        assert_eq!(short_id(&non_hex), non_hex);
    }

    #[test]
    fn git_expiries_read_as_days() {
        assert_eq!(expiry_days("30 days"), Some(30));
        assert_eq!(expiry_days("90.days.ago"), Some(90));
        assert_eq!(expiry_days("2.weeks"), Some(14));
        assert_eq!(expiry_days("3 months"), Some(90));
        assert_eq!(expiry_days("never"), None);
        assert_eq!(expiry_days("now"), Some(0));
        assert_eq!(expiry_days("someday"), Some(30));
        assert_eq!(expiry_days("12.hours"), Some(0));
    }
}
