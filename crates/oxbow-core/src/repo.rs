use std::path::{Path, PathBuf};

use gix::bstr::ByteSlice;
use gix::refs::Category;
use serde::Serialize;

use crate::error::{Error, Result};
use crate::remote::Tracking;

/// An open repository. Cheap to share between threads; every call works on its own
/// thread-local handle.
#[derive(Clone)]
pub struct Repo {
    shared: gix::ThreadSafeRepository,
    workdir: PathBuf,
    diff: DiffOptions,
    /// The changed files of the commit read last, shared by every clone.
    pub(crate) changes: crate::commit::ChangesCache,
    /// Lines counted in new files, shared by every clone, so a refresh reads only the new
    /// files that changed.
    pub(crate) untracked: crate::worktree::UntrackedCounts,
    pub(crate) lines: crate::commit::LineCache,
    pub(crate) comparisons: crate::compare::ComparisonCache,
    pub(crate) pair_changes: crate::commit::PairChangesCache,
    pub(crate) unpushed: crate::history::UnpushedAnswers,
    pub(crate) reflog_cache: crate::reflog::ReflogCache,
    pub(crate) remote_tags: crate::tags::RemoteTagsCache,
    pub(crate) conflict_chunks: crate::operation::ConflictChunksCache,
    /// Where git keeps its files (`git rev-parse --git-path`), asked once each: that never
    /// changes for a repository, and an Undo snapshot needs several.
    pub(crate) git_paths: std::sync::Arc<std::sync::Mutex<std::collections::HashMap<String, PathBuf>>>,
    pub(crate) undo_worktree_index: std::sync::Arc<std::sync::Mutex<crate::oplog::WorktreeIndex>>,
    #[cfg(unix)]
    pub(crate) scratch_indexes: std::sync::Arc<std::sync::Mutex<Option<crate::oplog::ScratchIndexes>>>,
}

/// How diffs are shown, from the user's settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DiffOptions {
    /// Unchanged lines around each change in a compact diff.
    pub context_lines: u32,
    /// Lines that differ only in whitespace count as unchanged. Commit diffs only: the working
    /// copy's diffs stay exact, so staging a hunk stages what is shown.
    pub ignore_whitespace: bool,
    /// Files with more changed lines than this are not diffed until asked for (0: no limit).
    pub max_lines: u32,
}

impl Default for DiffOptions {
    fn default() -> Self {
        DiffOptions {
            context_lines: crate::commit::CONTEXT_LINES,
            ignore_whitespace: false,
            max_lines: 5_000,
        }
    }
}

/// What `HEAD` points at.
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HeadInfo {
    /// Checked-out branch, `None` when `HEAD` is detached.
    pub branch: Option<String>,
    /// Commit `HEAD` points at, `None` in a repository without commits.
    pub commit: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum RefKind {
    Local,
    Remote,
    Tag,
    /// An entry of `refs/stash` (only used for labels, `refs()` never returns it).
    Stash,
    /// `HEAD` pointing at a commit rather than a branch (only used for labels).
    Head,
}

/// A branch or tag and the commit it points at.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RefInfo {
    /// Short name: `main`, `origin/main`, `v1.0.0`.
    pub name: String,
    pub kind: RefKind,
    /// Commit the ref points at (tags are peeled).
    pub target: String,
    /// Committer time of the peeled tip when supplied with History.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tip_time: Option<i64>,
    /// For remote branches, the remote's name.
    pub remote: Option<String>,
    /// For local branches, the upstream and how far apart the two are.
    pub tracking: Option<Tracking>,
}

const LOCAL_BRANCH_PREFIX: &str = "refs/heads/";

/// A local branch as a revision, even when another ref shares its name.
pub(crate) fn local_branch_ref(name: &str) -> String {
    format!("{LOCAL_BRANCH_PREFIX}{name}")
}

/// Unlike Git's refname:short, this always returns the same name for a branch.
pub(crate) fn local_branch_name(reference: &str) -> Option<&str> {
    reference.strip_prefix(LOCAL_BRANCH_PREFIX)
}

/// A branch label without its ref namespace, for display.
pub(crate) fn branch_label(reference: &str) -> &str {
    local_branch_name(reference)
        .or_else(|| reference.strip_prefix("refs/remotes/"))
        .unwrap_or(reference)
}

pub(crate) const OBJECT_CACHE_BYTES: usize = 8 * 1024 * 1024;

impl Repo {
    pub(crate) fn has_ref(&self, name: &str) -> bool {
        self.run(&crate::cli::GitCommand::new(["show-ref", "--verify", "--quiet", name]))
            .is_ok()
    }

    /// Older callers pass branch names as start points. Prefer exact branch refs to DWIM,
    /// while keeping explicit refs and commit IDs as supplied.
    pub(crate) fn branch_revision(&self, name: &str) -> String {
        if name.starts_with("refs/")
            || name == "HEAD"
            || (matches!(name.len(), 40 | 64) && name.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return name.to_owned();
        }
        let local = local_branch_ref(name);
        if self.has_ref(&local) {
            return local;
        }
        let remote = format!("refs/remotes/{name}");
        if self.has_ref(&remote) {
            return remote;
        }
        name.to_owned()
    }

    /// Open the repository that contains `path`.
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref();
        let shared = gix::ThreadSafeRepository::discover(path).map_err(|_| {
            let path = path.display().to_string();
            // gix reads SHA-1 repositories only. Git can say what a repository it opens uses.
            let format = crate::cli::run_in(
                Path::new(&path),
                &crate::cli::GitCommand::new(["rev-parse", "--show-object-format"]),
                None,
            );
            match format {
                Ok(out) if out.stdout.trim() == "sha256" => Error::Sha256 { path },
                _ => Error::NotARepository { path },
            }
        })?;
        let workdir = shared.work_dir().ok_or(Error::Bare)?.to_path_buf();
        Ok(Repo {
            shared,
            workdir,
            diff: DiffOptions::default(),
            changes: Default::default(),
            untracked: Default::default(),
            lines: Default::default(),
            comparisons: Default::default(),
            pair_changes: Default::default(),
            unpushed: Default::default(),
            reflog_cache: Default::default(),
            remote_tags: Default::default(),
            conflict_chunks: Default::default(),
            git_paths: Default::default(),
            undo_worktree_index: Default::default(),
            #[cfg(unix)]
            scratch_indexes: Default::default(),
        })
    }

    /// The same repository opened afresh, so that settings changed since (a remote Publish just
    /// added) are seen, keeping what was learned about its working tree: the line counts of new
    /// files, the change lists last read, and which commits are unpushed; and, while its Git
    /// folder is still the same one, where git keeps its files.
    pub fn reopen(&self) -> Result<Self> {
        let mut fresh = Repo::open(&self.workdir)?;
        if fresh.workdir == self.workdir {
            fresh.untracked = self.untracked.clone();
            fresh.changes = self.changes.clone();
            fresh.pair_changes = self.pair_changes.clone();
            fresh.unpushed = self.unpushed.clone();
            fresh.diff = self.diff;
            if fresh.shared.git_dir() == self.shared.git_dir() {
                fresh.lines = self.lines.clone();
                fresh.comparisons = self.comparisons.clone();
                fresh.reflog_cache = self.reflog_cache.clone();
                fresh.remote_tags = self.remote_tags.clone();
                fresh.conflict_chunks = self.conflict_chunks.clone();
                fresh.git_paths = self.git_paths.clone();
                fresh.undo_worktree_index = self.undo_worktree_index.clone();
                #[cfg(unix)]
                {
                    fresh.scratch_indexes = self.scratch_indexes.clone();
                }
            }
        }
        Ok(fresh)
    }

    /// Show diffs with these options from now on.
    pub fn set_diff_options(&mut self, options: DiffOptions) {
        self.diff = options;
    }

    pub fn diff_options(&self) -> DiffOptions {
        self.diff
    }

    /// Root of the working tree.
    pub fn workdir(&self) -> &Path {
        &self.workdir
    }

    /// Folder name of the working tree, used as the repository's display name.
    pub fn name(&self) -> String {
        self.workdir.file_name().map_or_else(
            || self.workdir.display().to_string(),
            |n| n.to_string_lossy().into_owned(),
        )
    }

    pub(crate) fn local(&self) -> gix::Repository {
        let mut repo = self.shared.to_thread_local();
        repo.object_cache_size_if_unset(OBJECT_CACHE_BYTES);
        repo
    }

    pub(crate) fn uses_reftable(&self) -> bool {
        self.shared
            .refs
            .common_dir()
            .unwrap_or_else(|| self.shared.git_dir())
            .join("reftable/tables.list")
            .is_file()
    }

    pub fn head(&self) -> Result<HeadInfo> {
        let repo = self.local();
        let name = repo.head_name();
        if name.is_err() && self.uses_reftable() {
            // The on-disk HEAD is a placeholder for the files backend.
            let read = |args: &[&str]| -> Result<Option<String>> {
                let out = self.spawn(&crate::cli::GitCommand::new(args.iter().copied()), None)?;
                match out.status.code() {
                    Some(0) => Ok(Some(String::from_utf8_lossy(&out.stdout).trim().to_owned())),
                    Some(1) => Ok(None), // Detached HEAD or an unborn branch.
                    _ => Err(Error::Git(String::from_utf8_lossy(&out.stderr).trim().to_owned())),
                }
            };
            return Ok(HeadInfo {
                branch: read(&["symbolic-ref", "--quiet", "HEAD"])?.map(|name| branch_label(&name).to_owned()),
                commit: read(&["rev-parse", "--verify", "--quiet", "HEAD"])?,
            });
        }
        let branch = name
            .map_err(Error::git)?
            .map(|name| name.shorten().to_str_lossy().into_owned());
        let commit = repo.head_id().ok().map(|id| id.to_string());
        Ok(HeadInfo { branch, commit })
    }

    /// All local branches, remote branches and tags. Symbolic refs like `origin/HEAD` are skipped.
    pub fn refs(&self) -> Result<Vec<RefInfo>> {
        let repo = self.local();
        self.read_refs(&repo, |_, _| {})
    }

    /// Read direct object IDs, including unpeeled tags. The files backend in gix
    /// sees an empty iterator on reftable, even for a populated repository.
    pub(crate) fn table_refs(&self, mut visit: impl FnMut(&str, gix::ObjectId, bool)) -> Result<()> {
        self.read_raw_records(
            &crate::cli::GitCommand::new(["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)"]),
            None,
            |line| {
                let line = std::str::from_utf8(line)
                    .map_err(Error::git)?
                    .trim_end_matches(['\r', '\n']);
                let invalid = || Error::Git("Could not read all repository references.".into());
                let (name, rest) = line.split_once('\0').ok_or_else(invalid)?;
                let (id, symbolic) = rest.split_once('\0').ok_or_else(invalid)?;
                visit(
                    name,
                    gix::ObjectId::from_hex(id.as_bytes()).map_err(Error::git)?,
                    !symbolic.is_empty(),
                );
                Ok(())
            },
        )
    }

    pub(crate) fn read_refs(
        &self,
        repo: &gix::Repository,
        mut tag_object: impl FnMut(&str, gix::ObjectId),
    ) -> Result<Vec<RefInfo>> {
        let label = |name: &gix::refs::FullNameRef| {
            let (category, short) = name.category_and_short_name()?;
            let kind = match category {
                Category::LocalBranch => RefKind::Local,
                Category::RemoteBranch => RefKind::Remote,
                Category::Tag => RefKind::Tag,
                _ => return None,
            };
            Some((kind, short.to_str_lossy().into_owned()))
        };
        let mut out = Vec::new();
        let mut add = |(kind, name): (RefKind, String), object: gix::ObjectId, id: gix::ObjectId| {
            if kind == RefKind::Tag {
                tag_object(&name, object);
            }
            let remote = (kind == RefKind::Remote).then(|| name.split('/').next().unwrap_or_default().to_owned());
            out.push(RefInfo {
                name,
                kind,
                target: id.to_string(),
                tip_time: None,
                remote,
                tracking: None,
            });
        };
        if self.uses_reftable() {
            self.table_refs(|name, object, symbolic| {
                if symbolic {
                    return;
                }
                let Some(label) = <&gix::refs::FullNameRef>::try_from(name).ok().and_then(label) else {
                    return;
                };
                match repo.find_header(object).map(|h| h.kind()) {
                    Ok(gix::object::Kind::Commit) => add(label, object, object),
                    Ok(gix::object::Kind::Tag) => {
                        if let Ok(tag) = repo.find_object(object)
                            && let Ok(commit) = tag.peel_to_commit()
                        {
                            add(label, object, commit.id);
                        }
                    }
                    _ => {}
                }
            })?;
        } else {
            let platform = repo.references().map_err(Error::git)?;
            for reference in platform.all().map_err(Error::git)? {
                let Ok(mut reference) = reference else { continue };
                let gix::refs::TargetRef::Object(object) = reference.target() else {
                    continue;
                };
                let Some(label) = label(reference.name()) else { continue };
                let object = object.to_owned();
                let Ok(id) = reference.peel_to_id() else { continue };
                // Tags may point at trees or blobs; only commits belong in the history.
                if repo
                    .find_header(id)
                    .is_ok_and(|header| header.kind() == gix::object::Kind::Commit)
                {
                    add(label, object, id.detach());
                }
            }
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    }

    /// Names of the configured remotes.
    pub fn remotes(&self) -> Vec<String> {
        let repo = self.local();
        repo.remote_names().iter().map(|name| name.to_string()).collect()
    }

    /// Stash entries, newest (`stash@{0}`) first.
    pub fn stashes(&self) -> Result<Vec<StashInfo>> {
        let repo = self.local();
        let mut out = Vec::new();
        let mut append = |oid: gix::ObjectId, message: String| -> Result<()> {
            let (branch, title) = split_stash_message(&message);
            let commit = repo.find_commit(oid).map_err(Error::git)?;
            let parents: Vec<String> = commit.parent_ids().map(|p| p.to_string()).collect();
            out.push(StashInfo {
                index: out.len(),
                id: oid.to_string(),
                branch,
                title,
                base: parents.first().cloned().unwrap_or_default(),
                untracked: parents.get(2).cloned(),
                time: commit.time().map(|t| t.seconds).unwrap_or_default(),
                message,
            });
            Ok(())
        };
        if self.uses_reftable() {
            let listing = self.run(&crate::cli::GitCommand::new([
                "stash",
                "list",
                "--no-color",
                "--no-show-signature",
                "--format=%H%x00%gs",
            ]))?;
            for line in listing.stdout.lines() {
                let (id, message) = line
                    .split_once('\0')
                    .ok_or_else(|| Error::Git("Could not read the Git stash list.".into()))?;
                append(
                    gix::ObjectId::from_hex(id.as_bytes()).map_err(Error::git)?,
                    message.to_owned(),
                )?;
            }
        } else if let Some(reference) = repo.try_find_reference("refs/stash").map_err(Error::git)?
            && let Some(lines) = reference.log_iter().rev().map_err(Error::git)?
        {
            for line in lines {
                let line = line.map_err(Error::git)?;
                append(line.new_oid, line.message.to_str_lossy().into_owned())?;
            }
        }
        Ok(out)
    }
}

/// One entry of the stash.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StashInfo {
    /// `n` in `stash@{n}`.
    pub index: usize,
    /// The stash commit. Its first parent is the commit the stash was made on.
    pub id: String,
    /// As git wrote it, e.g. `On main: Try a smaller pool`.
    pub message: String,
    /// The branch it was made on, from the message; `None` on a detached `HEAD`.
    pub branch: Option<String>,
    /// The message without git's `On main: ` prefix.
    pub title: String,
    /// The commit it was made on.
    pub base: String,
    /// The commit holding its untracked files, when it has any.
    pub untracked: Option<String>,
    /// When it was made, seconds since the Unix epoch.
    pub time: i64,
}

/// `On main: text` and `WIP on main: 1a2b3c4 Summary` into the branch and the text. A stash made
/// on a detached `HEAD` says `(no branch)`.
pub(crate) fn split_stash_message(message: &str) -> (Option<String>, String) {
    let wip = message.starts_with("WIP on ");
    let rest = message.strip_prefix("WIP on ").or_else(|| message.strip_prefix("On "));
    let Some((branch, text)) = rest.and_then(|r| r.split_once(": ")) else {
        return (None, message.to_owned());
    };
    let branch = (branch != "(no branch)").then(|| branch.to_owned());
    // A stash saved without a message reads "WIP on main: 1a2b3c4 Its summary": the id is the
    // commit it was made on, which is shown next to the stash anyway.
    let text = match text.split_once(' ') {
        Some((id, summary)) if wip && (7..=40).contains(&id.len()) && id.chars().all(|c| c.is_ascii_hexdigit()) => {
            summary
        }
        _ => text,
    };
    (branch, text.to_owned())
}
