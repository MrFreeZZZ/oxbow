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
    reftable: bool,
    storage_stamp: Option<u64>,
    object_hash: gix::hash::Kind,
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
    /// Full upstream from a complete tracking snapshot, including gone and shared destinations.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream_ref: Option<String>,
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

/// Additional state from the very same reftable iteration as History's refs.
#[derive(Default)]
pub(crate) struct Roots {
    pub head: Option<HeadInfo>,
    pub stash: bool,
    pub remote: bool,
    operations: std::collections::HashMap<String, RefTarget>,
    verify_individually: bool,
}

impl Roots {
    pub fn operation(&self, name: &str) -> Result<Option<String>> {
        match self.operations.get(name) {
            None => Ok(None),
            Some(RefTarget::Direct(id)) => Ok(Some(id.clone())),
            Some(RefTarget::Symbolic(_)) => Err(Error::Git(format!("Invalid symbolic {name}"))),
        }
    }

    fn observe(&mut self, name: &str, id: gix::ObjectId, symref: &str) {
        match name {
            "HEAD" => {
                self.head = Some(HeadInfo {
                    branch: (!symref.is_empty()).then(|| branch_label(symref).to_owned()),
                    commit: Some(id.to_string()),
                })
            }
            "refs/stash" => self.stash = true,
            "CHERRY_PICK_HEAD" | "REVERT_HEAD" | "REBASE_HEAD" => {
                let target = if symref.is_empty() {
                    RefTarget::Direct(id.to_string())
                } else {
                    RefTarget::Symbolic(symref.to_owned())
                };
                self.operations.insert(name.to_owned(), target);
            }
            _ if name.starts_with("refs/remotes/") => self.remote = true,
            _ => {}
        }
    }
}

/// Walk only tree objects. Keep paths as bytes and allocate only for subtrees.
/// A caller can stop once it knows the answer.
pub(crate) fn visit_tree(
    repo: &gix::Repository,
    root: gix::ObjectId,
    mut visit: impl FnMut(&[u8], &gix::object::tree::EntryRef<'_, '_>) -> Result<bool>,
) -> Result<bool> {
    let mut pending = vec![(root, Vec::new())];
    while let Some((id, prefix)) = pending.pop() {
        let tree = repo.find_tree(id).map_err(Error::git)?;
        for entry in tree.iter() {
            crate::cli::check_stop()?;
            let entry = entry.map_err(Error::git)?;
            if entry.mode().is_tree() {
                let mut path = prefix.clone();
                path.extend_from_slice(entry.filename());
                path.push(b'/');
                pending.push((entry.object_id(), path));
            } else if visit(&prefix, &entry)? {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

pub(crate) const OBJECT_CACHE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RefTarget {
    Direct(String),
    Symbolic(String),
}

impl Repo {
    pub(crate) fn object_hash(&self) -> gix::hash::Kind {
        self.object_hash
    }

    pub(crate) fn empty_tree_id(&self) -> String {
        gix::ObjectId::empty_tree(self.object_hash()).to_string()
    }

    pub fn oid_hex_len(&self) -> usize {
        self.object_hash().len_in_hex()
    }

    pub fn is_full_oid(&self, value: &str) -> bool {
        value.len() == self.oid_hex_len()
            && value.bytes().all(|c| c.is_ascii_hexdigit())
            && value.bytes().any(|c| c != b'0')
    }

    /// The reference itself, including dangling symrefs and unpeeled annotated tags.
    pub fn read_ref_target(&self, name: &str) -> Result<Option<RefTarget>> {
        use crate::cli::GitCommand;
        if !(name.starts_with("refs/") || matches!(name, "HEAD" | "CHERRY_PICK_HEAD" | "REVERT_HEAD" | "REBASE_HEAD")) {
            return Err(Error::Git(format!("Expected a full reference name: {name}")));
        }
        if crate::config::git_at_least(2, 46) {
            let exists = self.spawn(&GitCommand::new(["show-ref", "--exists", name]), None)?;
            match exists.status.code() {
                Some(2) => return Ok(None),
                Some(0) => {}
                _ => return Err(Error::Git(format!("Couldn’t read {name}"))),
            }
        }
        let immediate = crate::config::git_at_least(2, 39);
        let mut args = vec!["symbolic-ref", "--quiet"];
        if immediate {
            args.push("--no-recurse");
        }
        args.push(name);
        let symbolic = self.spawn(&GitCommand::new(args), None)?;
        match symbolic.status.code() {
            Some(0) => {
                if !immediate {
                    // Older Git follows the whole chain. Read the first link from
                    // the files backend, never return the final branch in its place.
                    let local = self.local();
                    let reference = local.find_reference(name).map_err(Error::git)?;
                    if reference.name().as_bstr() == name
                        && let gix::refs::TargetRef::Symbolic(link) = reference.target()
                        && link.as_bstr().starts_with(b"refs/")
                    {
                        return Ok(Some(RefTarget::Symbolic(
                            link.as_bstr().to_str().map_err(Error::git)?.into(),
                        )));
                    }
                    return Err(Error::Git(format!("Invalid symbolic reference {name}")));
                }
                let target = String::from_utf8(symbolic.stdout)
                    .map_err(Error::git)?
                    .trim_end()
                    .to_owned();
                if target.starts_with("refs/") {
                    return Ok(Some(RefTarget::Symbolic(target)));
                }
                return Err(Error::Git(format!("Invalid symbolic reference {name}")));
            }
            Some(1) => {}
            _ => return Err(Error::Git(format!("Couldn’t read {name}"))),
        }
        let out = self.spawn(
            &GitCommand::new(["rev-parse", "--verify", "--quiet", "--end-of-options", name]),
            None,
        )?;
        if out.status.code() == Some(1) && !crate::config::git_at_least(2, 46) && out.stderr.is_empty() {
            return Ok(None);
        }
        let id = String::from_utf8(out.stdout).map_err(Error::git)?.trim_end().to_owned();
        if out.status.success() && self.is_full_oid(&id) {
            Ok(Some(RefTarget::Direct(id)))
        } else {
            Err(Error::Git(format!("Couldn’t resolve {name}")))
        }
    }

    pub(crate) fn direct_ref(&self, name: &str) -> Result<Option<String>> {
        match self.read_ref_target(name)? {
            Some(RefTarget::Direct(id)) => Ok(Some(id)),
            None => Ok(None),
            Some(RefTarget::Symbolic(target)) => Err(Error::Changed(format!(
                "{name} now points to {target}. Both references were left unchanged."
            ))),
        }
    }

    /// for-each-ref omits dangling symrefs. Require one exact negative
    /// answer per name, without even a warning about a broken link.
    pub(crate) fn confirm_missing<'a>(&self, names: impl Iterator<Item = &'a str>) -> Result<bool> {
        let mut input = String::new();
        let mut expected = String::new();
        for name in names {
            input.push_str(name);
            input.push('\n');
            expected.push_str(name);
            expected.push_str(" missing\n");
        }
        if input.is_empty() {
            return Ok(true);
        }
        let check = crate::cli::GitCommand::new(["--no-replace-objects", "cat-file", "--batch-check=%(objectname)"])
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("LC_ALL", "C")
            .require_eof();
        let out = self.run_with_input(&check, Some(input.as_bytes()))?;
        Ok(out.stderr.is_empty() && out.stdout == expected)
    }

    pub(crate) fn snapshot_operation_ref(&self, roots: Option<&Roots>, name: &str) -> Result<Option<String>> {
        match roots {
            Some(roots) if !roots.verify_individually => roots.operation(name),
            _ => self.operation_ref(name),
        }
    }

    pub(crate) fn operation_ref(&self, name: &str) -> Result<Option<String>> {
        if self.uses_reftable() {
            return self.direct_ref(name);
        }
        match std::fs::read_to_string(self.git_dir().join(name)) {
            Ok(raw) if self.is_full_oid(raw.trim()) => Ok(Some(raw.trim().to_owned())),
            Ok(_) => self.direct_ref(name),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(Error::git(err)),
        }
    }

    pub(crate) fn head_tree<'a>(&self, local: &'a gix::Repository) -> Result<Option<gix::Tree<'a>>> {
        if !self.uses_reftable() {
            return self.tree_at_head(local, &self.head()?);
        }
        // Only the commit is needed. Ask for the worktree's root ref directly, without
        // resolving branch names or interpreting the placeholder HEAD in the gitdir.
        let out = self.run(&crate::cli::GitCommand::new([
            "for-each-ref",
            "--include-root-refs",
            "--format=%(objectname)",
            "HEAD",
        ]))?;
        if !out.stderr.is_empty() {
            return Err(Error::Git(out.stderr));
        }
        let id = out.stdout.trim_end();
        if id.is_empty() {
            return Ok(None);
        }
        self.commit_tree_by_id(local, id).map(Some)
    }

    pub(crate) fn tree_at_head<'a>(
        &self,
        local: &'a gix::Repository,
        head: &HeadInfo,
    ) -> Result<Option<gix::Tree<'a>>> {
        let Some(id) = &head.commit else { return Ok(None) };
        self.commit_tree_by_id(local, id).map(Some)
    }

    fn commit_tree_by_id<'a>(&self, local: &'a gix::Repository, id: &str) -> Result<gix::Tree<'a>> {
        if !self.is_full_oid(id) {
            return Err(Error::UnknownCommit(id.to_owned()));
        }
        let id = gix::ObjectId::from_hex(id.as_bytes()).map_err(Error::git)?;
        local.find_commit(id).map_err(Error::git)?.tree().map_err(Error::git)
    }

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
        let selected = crate::config::program();
        let storage = match crate::storage::Storage::read(path) {
            Err(Error::Command { code: Some(128), .. }) if !crate::storage::has_marker(path)? => {
                return Err(Error::NotARepository {
                    path: path.display().to_string(),
                });
            }
            other => other?,
        };
        let shared = gix::ThreadSafeRepository::discover(path).map_err(Error::git)?;
        storage.verify(&shared)?;
        let stamp = crate::storage::stamp(&shared);
        if selected != crate::config::program() {
            return Err(Error::Changed("Git changed while opening the repository.".into()));
        }
        Self::from_shared(shared, storage.reftable, stamp)
    }

    fn from_shared(shared: gix::ThreadSafeRepository, reftable: bool, storage_stamp: Option<u64>) -> Result<Self> {
        let workdir = shared.work_dir().ok_or(Error::Bare)?.to_path_buf();
        let local = shared.to_thread_local();
        crate::storage::verify_layout(&local, reftable)?;
        Ok(Repo {
            object_hash: local.object_hash(),
            shared,
            reftable,
            storage_stamp,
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
        let mut fresh = if self.storage_stamp.is_some()
            && let Ok(shared) = gix::ThreadSafeRepository::discover(&self.workdir)
            && crate::storage::stamp(&shared) == self.storage_stamp
        {
            Self::from_shared(shared, self.reftable, self.storage_stamp)?
        } else {
            let mut repo = Repo::open(&self.workdir)?;
            if repo.storage_stamp != self.storage_stamp
                || repo.reftable != self.reftable
                || repo.object_hash != self.object_hash
                || repo.shared.objects_dir() != self.shared.objects_dir()
                || repo.shared.git_dir() != self.shared.git_dir()
            {
                repo.diff = self.diff;
                return Ok(repo);
            }
            repo
        };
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
        self.reftable
    }

    pub fn head(&self) -> Result<HeadInfo> {
        if self.uses_reftable() {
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
        let repo = self.local();
        let branch = repo
            .head_name()
            .map_err(Error::git)?
            .map(|name| name.shorten().to_str_lossy().into_owned());
        let commit = repo.head_id().ok().map(|id| id.to_string());
        Ok(HeadInfo { branch, commit })
    }

    /// All local branches, remote branches and tags. Symbolic refs like `origin/HEAD` are skipped.
    pub fn refs(&self) -> Result<Vec<RefInfo>> {
        let repo = self.local();
        self.read_refs(&repo, None, |_, _| {})
    }

    /// Read direct object IDs, including unpeeled tags. The files backend in gix
    /// sees an empty iterator on reftable, even for a populated repository.
    pub(crate) fn table_refs(&self, mut visit: impl FnMut(&str, gix::ObjectId, bool)) -> Result<()> {
        self.visit_refs(None, &[], &mut visit)
    }

    /// Read both parts of HEAD before status without two separate commands.
    pub(crate) fn overview_head(&self) -> Result<HeadInfo> {
        if self.uses_reftable() {
            let mut roots = Roots::default();
            self.visit_refs(Some(&mut roots), &["HEAD"], |_, _, _| {})?;
            if let Some(head) = roots.head {
                return Ok(head);
            }
        }
        self.head()
    }

    fn visit_refs(
        &self,
        mut roots: Option<&mut Roots>,
        patterns: &[&str],
        mut visit: impl FnMut(&str, gix::ObjectId, bool),
    ) -> Result<()> {
        let mut args = vec!["for-each-ref"];
        if roots.is_some() {
            args.push("--include-root-refs");
        }
        args.push("--format=%(refname)%00%(objectname)%00%(symref)");
        args.extend_from_slice(patterns);
        self.read_raw_records(&crate::cli::GitCommand::new(args).require_eof(), None, |line| {
            let invalid = || Error::Git("Could not read all repository references.".into());
            let line = std::str::from_utf8(line.strip_suffix(b"\n").ok_or_else(invalid)?)
                .map_err(Error::git)?
                .trim_end_matches('\r');
            let (name, rest) = line.split_once('\0').ok_or_else(invalid)?;
            let (id, symbolic) = rest.split_once('\0').ok_or_else(invalid)?;
            if !self.is_full_oid(id) || name.is_empty() || symbolic.contains('\0') {
                return Err(invalid());
            }
            let object = gix::ObjectId::from_hex(id.as_bytes()).map_err(Error::git)?;
            if let Some(state) = roots.as_deref_mut() {
                state.observe(name, object, symbolic);
            }
            visit(name, object, !symbolic.is_empty());
            Ok(())
        })
    }

    pub(crate) fn read_refs(
        &self,
        repo: &gix::Repository,
        roots: Option<&mut Roots>,
        tag_object: impl FnMut(&str, gix::ObjectId),
    ) -> Result<Vec<RefInfo>> {
        self.checked_refs(repo, roots, tag_object).map(|(refs, _)| refs)
    }

    pub(crate) fn checked_refs(
        &self,
        repo: &gix::Repository,
        roots: Option<&mut Roots>,
        mut tag_object: impl FnMut(&str, gix::ObjectId),
    ) -> Result<(Vec<RefInfo>, bool)> {
        let mut complete = true;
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
                upstream_ref: None,
            });
        };
        if self.uses_reftable() {
            let mut roots = roots;
            self.visit_refs(roots.as_deref_mut(), &[], |name, object, symbolic| {
                if symbolic {
                    return;
                }
                let Some(label) = <&gix::refs::FullNameRef>::try_from(name).ok().and_then(label) else {
                    return;
                };
                match repo.find_header(object).map(|h| h.kind()) {
                    Ok(gix::object::Kind::Commit) => add(label, object, object),
                    Ok(gix::object::Kind::Tag) => {
                        if label.0 != RefKind::Tag {
                            complete = false;
                        }
                        if let Ok(tag) = repo.find_object(object)
                            && let Ok(commit) = tag.peel_to_commit()
                        {
                            add(label, object, commit.id);
                        }
                    }
                    _ => complete &= label.0 == RefKind::Tag,
                }
            })?;
            if let Some(state) = roots {
                let absent = ["CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "refs/stash"]
                    .into_iter()
                    .filter(|&name| match name {
                        "refs/stash" => !state.stash,
                        "REVERT_HEAD" if state.operations.contains_key("CHERRY_PICK_HEAD") => false,
                        _ => !state.operations.contains_key(name),
                    });
                // A short name might name a tag, or a root could be dangling.
                // Fall back to the exact readers only in that case.
                if !self.confirm_missing(absent)? {
                    state.verify_individually = true;
                    if !state.stash {
                        state.stash = self.direct_ref("refs/stash")?.is_some();
                    }
                }
            }
        } else {
            let platform = repo.references().map_err(Error::git)?;
            for reference in platform.all().map_err(Error::git)? {
                let Ok(mut reference) = reference else {
                    complete = false;
                    continue;
                };
                let gix::refs::TargetRef::Object(object) = reference.target() else {
                    continue;
                };
                let Some(label) = label(reference.name()) else { continue };
                let object = object.to_owned();
                let Ok(id) = reference.peel_to_id() else {
                    complete &= label.0 == RefKind::Tag;
                    continue;
                };
                // Tags may point at trees or blobs; only commits belong in the history.
                if repo
                    .find_header(id)
                    .is_ok_and(|header| header.kind() == gix::object::Kind::Commit)
                {
                    complete &= label.0 == RefKind::Tag || object == id.detach();
                    add(label, object, id.detach());
                } else {
                    complete &= label.0 == RefKind::Tag;
                }
            }
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok((out, complete))
    }

    /// Names of the configured remotes.
    pub fn remotes(&self) -> Vec<String> {
        let Ok(repo) = self.display_repo(None) else {
            return Vec::new();
        };
        if crate::config::needs_git(&repo, "remote.") {
            return self.checked_remotes().unwrap_or_default();
        }
        repo.remote_names().iter().map(|name| name.to_string()).collect()
    }

    pub(crate) fn checked_remotes(&self) -> Result<Vec<String>> {
        Ok(self
            .run(&crate::cli::GitCommand::new(["remote"]))?
            .stdout
            .lines()
            .map(str::to_owned)
            .collect())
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
        Some((id, summary)) if wip && (7..=64).contains(&id.len()) && id.chars().all(|c| c.is_ascii_hexdigit()) => {
            summary
        }
        _ => text,
    };
    (branch, text.to_owned())
}
