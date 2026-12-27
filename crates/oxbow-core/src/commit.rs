use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use gix::ObjectId;
use gix::bstr::{BStr, BString, ByteSlice};
use gix::diff::blob::{Algorithm, Diff, InternedInput};
use gix::object::tree::diff::ChangeDetached;
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::repo::Repo;

/// Lines of unchanged context around each change in a compact diff.
pub const CONTEXT_LINES: u32 = 3;
/// Blobs larger than this are not diffed line by line.
const MAX_BLOB_BYTES: usize = 16 * 1024 * 1024;
const BINARY_SAMPLE_BYTES: usize = 8000;
/// Diff lines built for one file at most, even with no line limit in Settings (Show Diff Anyway):
/// 16 MiB of newlines would otherwise be 16 million lines, over a gigabyte.
const MAX_SHOWN_LINES: usize = 1_000_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetail {
    pub id: String,
    pub summary: String,
    /// Message without the summary line, trimmed.
    pub body: String,
    pub author: Person,
    pub committer: Person,
    pub parents: Vec<String>,
    /// Files changed compared to the first parent.
    pub files: Vec<FileChange>,
    /// A shallow clone stops here: the first parent isn't in it yet, so `files` is empty until a
    /// fetch brings it.
    pub shallow_end: bool,
    /// `files` have their line counts, sizes and what is unusual about them. Without, they are
    /// only the list of paths and how each changed, which needs no file read.
    pub counted: bool,
    /// The files before this one are not counted, though `counted` is set: the caller has
    /// their counts from their diffs.
    pub counted_from: usize,
    /// Number of trailing files from a stash’s third parent.
    pub untracked_count: usize,
}

/// Diffs of a commit's files, a few at a time: as many files from `from` on as fit a budget
/// of lines.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffPage {
    pub diffs: Vec<FileDiff>,
    /// Where the next page starts; `None` after the last file.
    pub next: Option<usize>,
    /// Changed files in all.
    pub files: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Person {
    pub name: String,
    pub email: String,
    /// Seconds since the Unix epoch.
    pub time: i64,
    /// Offset from UTC in seconds, as recorded in the commit.
    pub offset: i32,
}

#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FileStatus {
    Added,
    Deleted,
    #[default]
    Modified,
    Renamed,
    Copied,
    /// A new file git does not track yet (working copy only).
    Untracked,
    /// A file with unresolved merge conflicts (working copy only).
    Conflicted,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    /// Previous path for renames and copies.
    pub old_path: Option<String>,
    pub status: FileStatus,
    pub additions: u32,
    pub deletions: u32,
    pub binary: bool,
    /// Sizes in bytes of the file before and after, where known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_size: Option<u64>,
    /// The file mode changed, for example it became executable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<ModeChange>,
    /// For renames and copies: how much of the old file is left, in percent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub similarity: Option<u32>,
    /// Only the line endings changed; the text is the same.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eol: Option<EolChange>,
    /// The file is kept in Git LFS, with the pointers before and after where they are known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lfs: Option<crate::lfs::LfsChange>,
    /// A submodule rather than a file: what changed is the commit recorded for it, or files in
    /// its folder.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub submodule: Option<SubmoduleChange>,
    /// A new file whose lines were not counted this time (working copy only): many big new
    /// files are counted over a few reads, not all at once.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub uncounted: bool,
}

/// What changed about a submodule.
#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleChange {
    /// Another commit is recorded, or checked out in its folder.
    pub moved: bool,
    /// Its folder has uncommitted changes of its own (working copy only).
    pub changed: bool,
}

/// Old and new file mode, in git's octal form (`100644`, `100755`, `120000`).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModeChange {
    pub old: String,
    pub new: String,
}

/// A file whose lines changed only in how they end.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EolChange {
    /// `CRLF`, `LF` or `mixed`.
    pub from: String,
    pub to: String,
    /// Lines whose ending changed.
    pub lines: u32,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
pub enum LineEnding {
    #[serde(rename = "LF")]
    Lf,
    #[serde(rename = "CRLF")]
    Crlf,
    Mixed,
    Empty,
    #[serde(rename = "CR")]
    Cr,
    #[serde(rename = "No EOL")]
    None,
}

pub(crate) fn line_ending(data: &[u8]) -> Option<LineEnding> {
    if data.is_empty() {
        return Some(LineEnding::Empty);
    }
    if is_binary(data) {
        return None;
    }
    let mut ending = LineEnding::None;
    let mut bytes = data.iter().copied().peekable();
    while let Some(byte) = bytes.next() {
        let next = match byte {
            b'\r' if bytes.next_if_eq(&b'\n').is_some() => LineEnding::Crlf,
            b'\r' => LineEnding::Cr,
            b'\n' => LineEnding::Lf,
            _ => continue,
        };
        if ending != LineEnding::None && ending != next {
            return Some(LineEnding::Mixed);
        }
        ending = next;
    }
    Some(ending)
}

/// Where the bytes of one side of a file diff can be read, to show an image or open a binary
/// file in another app.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Source {
    /// A blob in the object database.
    Blob { id: String },
    /// The file in the working tree.
    Worktree { path: String },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub file: FileChange,
    pub hunks: Vec<Hunk>,
    /// The file is too large to show line by line.
    pub too_large: bool,
    /// The diff has more changed lines than the limit in Settings, so it is left out until asked
    /// for; the counts in `file` are still right.
    pub limited: bool,
    /// The file before and after the change, where it exists.
    pub old: Option<Source>,
    pub new: Option<Source>,
    /// Line endings from the complete old and new file contents.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_endings: Option<[Option<LineEnding>; 2]>,
    /// For a submodule: how its recorded commit moved, in place of line changes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub submodule: Option<crate::submodules::SubmoduleMove>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hunk {
    /// The `@@ -a,b +c,d @@` line, which also names the hunk when it is staged on its own.
    pub header: String,
    pub old_start: u32,
    pub old_lines: u32,
    pub new_start: u32,
    pub new_lines: u32,
    pub lines: Vec<DiffLine>,
    /// For uncommitted changes: a fingerprint of the hunk's exact bytes, line endings and "no
    /// newline at end of file" included. A hunk action sends it back, so a hunk that changed
    /// since it was shown is refused.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub check: String,
    /// For unstaged changes: the key of each run of changed lines in the hunk, in order, which
    /// names it in a changelist ([`crate::changelists`]).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub runs: Vec<String>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum LineKind {
    Context,
    Added,
    Removed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub kind: LineKind,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    /// The line without its line ending.
    pub text: String,
    /// The old text of a context line whose whitespace changes were hidden.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_text: Option<String>,
    /// The line ends with a carriage return (CRLF), which `text` leaves out.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub cr: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub no_eol: bool,
    /// For a removed line paired with an added line: the parts of the text, marking the changed words.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub words: Option<Vec<WordPart>>,
    /// An added line of the working copy that looks like it holds a secret: what it looks
    /// like, e.g. "GitHub token".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
}

/// Lines of one side of a file diff, read by [`Repo::read_lines`].
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceLines {
    pub lines: Vec<SourceLine>,
    /// How many lines the side has in all.
    pub total: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceLine {
    /// The line without its line ending.
    pub text: String,
    /// The line ends with a carriage return (CRLF), which `text` leaves out.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub cr: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub no_eol: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WordPart {
    pub text: String,
    pub changed: bool,
}

/// Which part of the full diff to compute.
#[derive(Debug, Clone, Copy)]
pub enum DiffContext {
    /// Changes with a few lines of context, split into hunks; as many as the repository's
    /// [`DiffOptions`](crate::DiffOptions) say where they apply.
    Compact,
    /// Changes with this many lines of context.
    Lines(u32),
    /// The whole file in one hunk.
    WholeFile,
}

#[derive(Clone)]
struct Change {
    untracked: bool,
    file: FileChange,
    old: Option<ObjectId>,
    new: Option<ObjectId>,
    symlink: bool,
}

/// The changed files of the commit asked for last: its file list, its counts and each page of
/// its diffs all start from them, and a commit's changes never change.
#[derive(Clone, Default)]
pub(crate) struct ChangesCache(Arc<Mutex<Option<ChangesOf>>>);

/// The changed files between the two trees compared last: Compare's file list, its counts and
/// each page of its diffs all start from them.
#[derive(Clone, Default)]
pub(crate) struct PairChangesCache(Arc<Mutex<Option<PairChanges>>>);

/// The trees of a comparison, old and new, and the files changed between them.
type PairChanges = ((ObjectId, ObjectId), Arc<Vec<Change>>);

/// A commit and its changed files, once read.
type ChangesOf = (ObjectId, Arc<ChangesSlot>);
type ChangesSlot = Mutex<Option<Arc<Vec<Change>>>>;

/// What reading both sides of a change found.
struct Inspected {
    line_endings: Option<[Option<LineEnding>; 2]>,
    /// `None` for binary content.
    hunks: Option<Vec<Hunk>>,
    too_large: bool,
    /// More changed lines than the limit: counted, but no lines were built.
    limited: bool,
}

impl Repo {
    /// History needs only the list length, in request order. Keep the open commit's cache intact.
    pub fn commit_file_counts(&self, ids: &[String], cancel: &AtomicBool) -> Result<Vec<Option<usize>>> {
        let repo = self.local();
        let mut counts = Vec::with_capacity(ids.len());
        for id in ids {
            if cancel.load(Ordering::Relaxed) {
                return Err(Error::Cancelled);
            }
            let count = find_commit(&repo, id)
                .ok()
                .filter(|commit| !parent_missing(&repo, commit))
                .and_then(|commit| self.read_commit_changes(&repo, &commit, false).ok())
                .map(|changes| changes.len());
            counts.push(count);
        }
        Ok(counts)
    }

    /// Message, people, parents and changed files of a commit, with their line counts.
    pub fn commit_detail(&self, id: &str) -> Result<CommitDetail> {
        self.commit_detail_with(id, Some(0), &AtomicBool::new(false))
    }

    /// [`Repo::commit_detail`], with the changed files counted from the `count`th on, or not at
    /// all: the list alone comes at once even for a commit of thousands of files, as it reads
    /// none of them, and the files whose diffs are shown already have their counts. Setting
    /// `cancel` stops the counting: a newer question took its place.
    pub fn commit_detail_with(&self, id: &str, count: Option<usize>, cancel: &AtomicBool) -> Result<CommitDetail> {
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        let repo = self.local();
        let commit = find_commit(&repo, id)?;
        let message = commit.message_raw_sloppy().to_str_lossy();
        let (summary, body) = match message.split_once('\n') {
            Some((summary, body)) => (summary.trim().to_owned(), body.trim().to_owned()),
            None => (message.trim().to_owned(), String::new()),
        };
        let person = |sig: gix::actor::SignatureRef<'_>| {
            let time = sig.time().unwrap_or_default();
            Person {
                name: sig.name.to_str_lossy().trim().to_owned(),
                email: sig.email.to_str_lossy().trim().to_owned(),
                time: time.seconds,
                offset: time.offset,
            }
        };
        let author = person(commit.author().map_err(Error::git)?);
        let committer = person(commit.committer().map_err(Error::git)?);
        let parents = commit.parent_ids().map(|p| p.to_string()).collect();
        let shallow_end = parent_missing(&repo, &commit);
        let options = self.diff_options();
        // A diff that ignores whitespace counts fewer lines than the list does.
        let counted_from = match count {
            Some(from) if !options.ignore_whitespace => from,
            _ => 0,
        };
        let changes = if shallow_end {
            Arc::default()
        } else {
            self.commit_changes(&repo, &commit)?
        };
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        let untracked_count = changes.iter().rev().take_while(|c| c.untracked).count();
        let files = if count.is_some() {
            counted(&repo, &changes, counted_from, options.max_lines, cancel)?
        } else {
            changes.iter().map(|c| c.file.clone()).collect()
        };
        Ok(CommitDetail {
            id: commit.id.to_string(),
            summary,
            body,
            author,
            committer,
            parents,
            files,
            shallow_end,
            counted: count.is_some(),
            counted_from,
            untracked_count,
        })
    }

    /// Line diffs of a commit against its first parent, for all files or only `path`.
    pub fn commit_diff(&self, id: &str, path: Option<&str>, context: DiffContext) -> Result<Vec<FileDiff>> {
        self.commit_diff_with(id, path, context, &AtomicBool::new(false))
    }

    /// [`Repo::commit_diff`]; setting `cancel` stops it: a newer question took its place.
    pub fn commit_diff_with(
        &self,
        id: &str,
        path: Option<&str>,
        context: DiffContext,
        cancel: &AtomicBool,
    ) -> Result<Vec<FileDiff>> {
        let repo = self.local();
        let commit = find_commit(&repo, id)?;
        if parent_missing(&repo, &commit) {
            return Ok(Vec::new());
        }
        let changes = self.commit_changes(&repo, &commit)?;
        self.diffs(&repo, &changes, path, context, cancel)
    }

    /// The line diffs of a commit's files from the `from`th on, as many as fit `budget` lines
    /// (one file at least), for its Summary: a commit of thousands of files shows its first
    /// ones without diffing the others. Setting `cancel` stops it, between files.
    pub fn commit_diff_page(
        &self,
        id: &str,
        from: usize,
        budget: usize,
        context: DiffContext,
        cancel: &AtomicBool,
    ) -> Result<DiffPage> {
        let repo = self.local();
        let commit = find_commit(&repo, id)?;
        if parent_missing(&repo, &commit) {
            return Ok(DiffPage {
                diffs: Vec::new(),
                next: None,
                files: 0,
            });
        }
        let changes = self.commit_changes(&repo, &commit)?;
        self.page_of(&repo, &changes, from, budget, context, cancel)
    }

    /// The diffs of `changes` from the `from`th on, until they have `budget` lines.
    fn page_of(
        &self,
        repo: &gix::Repository,
        changes: &[Change],
        from: usize,
        budget: usize,
        context: DiffContext,
        cancel: &AtomicBool,
    ) -> Result<DiffPage> {
        let files = changes.len();
        let mut diffs = Vec::new();
        let mut lines = 0;
        let mut next = None;
        for (at, change) in changes.iter().enumerate().skip(from) {
            if !diffs.is_empty() && lines >= budget {
                next = Some(at);
                break;
            }
            if cancel.load(Ordering::Relaxed) {
                return Err(Error::Cancelled);
            }
            let diff = self.diff_one(repo, change.clone(), context, cancel)?;
            // A card (binary, too large, a picture) takes about as much room as a few lines.
            lines += diff.hunks.iter().map(|h| h.lines.len()).sum::<usize>().max(8);
            diffs.push(diff);
        }
        Ok(DiffPage { diffs, next, files })
    }

    /// Changed files of a commit against its first parent. A stash keeps its untracked files in a
    /// third commit; they are part of what it changes, so they come after its tracked files.
    fn commit_changes(&self, repo: &gix::Repository, commit: &gix::Commit<'_>) -> Result<Arc<Vec<Change>>> {
        self.cached_changes(repo, commit, false)
    }

    /// The caller has already checked the stash against the current reflog.
    pub(crate) fn saved_changes(&self, repo: &gix::Repository, commit: &gix::Commit<'_>) -> Result<Vec<FileChange>> {
        Ok(self
            .cached_changes(repo, commit, true)?
            .iter()
            .map(|change| change.file.clone())
            .collect())
    }

    fn cached_changes(
        &self,
        repo: &gix::Repository,
        commit: &gix::Commit<'_>,
        known_stash: bool,
    ) -> Result<Arc<Vec<Change>>> {
        let slot = {
            let mut cache = self.changes.0.lock().expect("changes lock");
            match &*cache {
                Some((id, slot)) if *id == commit.id => slot.clone(),
                _ => {
                    let slot = Arc::new(Mutex::new(None));
                    *cache = Some((commit.id, slot.clone()));
                    slot
                }
            }
        };
        // Questions about the same commit at once wait for the one reading its changes.
        let mut found = slot.lock().expect("changes lock");
        if let Some(changes) = &*found {
            return Ok(changes.clone());
        }
        let changes = Arc::new(self.read_commit_changes(repo, commit, known_stash)?);
        *found = Some(changes.clone());
        Ok(changes)
    }

    fn read_commit_changes(
        &self,
        repo: &gix::Repository,
        commit: &gix::Commit<'_>,
        known_stash: bool,
    ) -> Result<Vec<Change>> {
        let mut out = changes(self, repo, commit)?;
        // A deleted stash in Deep Recovery is no longer in refs/stash.
        if let Some(untracked) = commit.parent_ids().nth(2)
            && (known_stash
                || crate::recovery::stash_shape(repo, &commit.parent_ids().map(|p| p.to_string()).collect::<Vec<_>>())
                || {
                    let id = commit.id.to_string();
                    self.stashes()?.iter().any(|s| s.id == id)
                })
        {
            let untracked = untracked.to_string();
            let untracked = tree_changes(self, repo, None, &from_tree(repo, &untracked)?)?;
            // A staged deletion can leave an untracked file at the same path.
            // Use the untracked version for the list, counts and every diff read.
            let paths: HashSet<_> = untracked.iter().map(|change| change.file.path.as_str()).collect();
            out.retain(|change| !paths.contains(change.file.path.as_str()));
            out.extend(untracked.into_iter().map(|change| Change {
                untracked: true,
                ..change
            }));
        }
        Ok(out)
    }

    /// Changed files between two commits' trees (or two trees), with line counts.
    pub fn tree_files(&self, from: &str, to: &str) -> Result<Vec<FileChange>> {
        self.tree_files_with(from, to, Some(0), &AtomicBool::new(false))
    }

    /// [`Repo::tree_files`], counting lines from the `count`th file on (the ones before are
    /// counted by the diffs shown of them), or not at all without `count`. Setting `cancel`
    /// stops it.
    pub fn tree_files_with(
        &self,
        from: &str,
        to: &str,
        count: Option<usize>,
        cancel: &AtomicBool,
    ) -> Result<Vec<FileChange>> {
        let (repo, _objects) = self.comparison_repo(from, to);
        match count {
            Some(at) => counted(
                &repo,
                &self.pair_changes(&repo, from, to)?,
                at,
                self.diff_options().max_lines,
                cancel,
            ),
            None => self.comparison_files(&repo, from, to),
        }
    }

    /// A page of [`Repo::tree_diff`] of every file: the diffs from the `from`th file on, until
    /// they have `budget` lines. Setting `cancel` stops it.
    pub fn tree_diff_page(
        &self,
        from_tree_id: &str,
        to: &str,
        from: usize,
        budget: usize,
        context: DiffContext,
        cancel: &AtomicBool,
    ) -> Result<DiffPage> {
        let (repo, _objects) = self.comparison_repo(from_tree_id, to);
        let changes = self.pair_changes(&repo, from_tree_id, to)?;
        self.page_of(&repo, &changes, from, budget, context, cancel)
    }

    /// Line diffs between two commits' trees (or two trees), for all files or only `path`.
    pub fn tree_diff(&self, from: &str, to: &str, path: Option<&str>, context: DiffContext) -> Result<Vec<FileDiff>> {
        self.tree_diff_with(from, to, path, context, &AtomicBool::new(false))
    }

    /// [`Repo::tree_diff`] that setting `cancel` stops.
    pub fn tree_diff_with(
        &self,
        from: &str,
        to: &str,
        path: Option<&str>,
        context: DiffContext,
        cancel: &AtomicBool,
    ) -> Result<Vec<FileDiff>> {
        let (repo, _objects) = self.comparison_repo(from, to);
        let changes = self.pair_changes(&repo, from, to)?;
        self.diffs(&repo, &changes, path, context, cancel)
    }

    /// Compare the file at each exact historical path, in the order selected in File History.
    pub fn file_version_diff(
        &self,
        left: (&str, &str),
        right: (&str, &str),
        context: DiffContext,
        cancel: &AtomicBool,
    ) -> Result<FileDiff> {
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        let repo = self.local();
        let entry = |(commit, path): (&str, &str)| -> Result<_> {
            let mut tree = find_commit(&repo, commit)?.tree().map_err(Error::git)?;
            let entry = tree
                .peel_to_entry(path.split('/').map(BString::from))
                .map_err(Error::git)?
                .filter(|entry| entry.mode().is_blob() || entry.mode().is_link());
            if let Some(entry) = &entry {
                // A missing blob is an error even if the other side is over the diff size limit.
                repo.find_header(entry.object_id()).map_err(Error::git)?;
            }
            Ok(entry)
        };
        let (old, new) = (entry(left)?, entry(right)?);
        let id = |entry: &gix::object::tree::Entry<'_>| entry.object_id();
        let mode = old.as_ref().zip(new.as_ref()).and_then(|(old, new)| {
            (old.mode() != new.mode()).then(|| ModeChange {
                old: mode_text(old.mode()),
                new: mode_text(new.mode()),
            })
        });
        let change = Change {
            untracked: false,
            file: FileChange {
                path: right.1.to_owned(),
                old_path: (left.1 != right.1).then(|| left.1.to_owned()),
                status: match (&old, &new) {
                    (None, Some(_)) => FileStatus::Added,
                    (Some(_), None) => FileStatus::Deleted,
                    _ => FileStatus::Modified,
                },
                mode,
                ..FileChange::default()
            },
            old: old.as_ref().map(id),
            new: new.as_ref().map(id),
            symlink: [&old, &new].into_iter().flatten().any(|entry| entry.mode().is_link()),
        };
        let result = self.diff_one(&repo, change, context, cancel);
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        result
    }

    pub(crate) fn comparison_files(&self, repo: &gix::Repository, from: &str, to: &str) -> Result<Vec<FileChange>> {
        Ok(self
            .pair_changes(repo, from, to)?
            .iter()
            .map(|change| change.file.clone())
            .collect())
    }

    /// The changes between the trees of `from` and `to`, kept for the pair compared last.
    fn pair_changes(&self, repo: &gix::Repository, from: &str, to: &str) -> Result<Arc<Vec<Change>>> {
        let (old, new) = (from_tree(repo, from)?, from_tree(repo, to)?);
        let key = (old.id, new.id);
        if let Some((pair, changes)) = &*self.pair_changes.0.lock().expect("pair changes lock")
            && *pair == key
        {
            return Ok(changes.clone());
        }
        let changes = Arc::new(tree_changes(self, repo, Some(&old), &new)?);
        *self.pair_changes.0.lock().expect("pair changes lock") = Some((key, changes.clone()));
        Ok(changes)
    }

    fn diffs(
        &self,
        repo: &gix::Repository,
        changes: &[Change],
        path: Option<&str>,
        context: DiffContext,
        cancel: &AtomicBool,
    ) -> Result<Vec<FileDiff>> {
        changes
            .iter()
            .filter(|change| path.is_none_or(|p| p == change.file.path))
            .map(|change| self.diff_one(repo, change.clone(), context, cancel))
            .collect()
    }

    /// The line diff of one changed file. Setting `cancel` stops it.
    fn diff_one(
        &self,
        repo: &gix::Repository,
        change: Change,
        context: DiffContext,
        cancel: &AtomicBool,
    ) -> Result<FileDiff> {
        let options = self.diff_options();
        let context = match context {
            DiffContext::Compact => DiffContext::Lines(options.context_lines),
            other => other,
        };
        let mut file = change.file;
        if file.submodule.is_some() {
            let id = |id: Option<ObjectId>| id.map(|id| id.to_string());
            let moved = self.submodule_move(
                &file.path,
                id(change.old).as_deref(),
                id(change.new).as_deref(),
                Some(0),
            );
            return Ok(FileDiff {
                file,
                hunks: Vec::new(),
                too_large: false,
                limited: false,
                old: None,
                new: None,
                submodule: Some(moved),
                line_endings: None,
            });
        }
        let found = inspect(
            repo,
            &mut file,
            change.old,
            change.new,
            context,
            true,
            options.ignore_whitespace,
            options.max_lines,
            cancel,
        )?;
        let (hunks, too_large, limited) = (found.hunks.unwrap_or_default(), found.too_large, found.limited);
        let blob = |id: Option<ObjectId>| id.map(|id| Source::Blob { id: id.to_string() });
        Ok(FileDiff {
            file,
            hunks,
            too_large,
            limited,
            old: blob(change.old),
            new: blob(change.new),
            submodule: None,
            line_endings: if change.symlink { None } else { found.line_endings },
        })
    }
}

/// More changed lines than `max` (0: no limit).
pub(crate) fn over_limit(file: &FileChange, max: u32) -> bool {
    max > 0 && file.additions + file.deletions > max
}

impl Repo {
    /// [`Repo::read_source`] of a side no bigger than `max` bytes, as a preview takes: a bigger
    /// one is not read, and the error says how big it is.
    pub fn read_source_within(&self, source: &Source, max: u64) -> Result<Vec<u8>> {
        let _snapshots = self.pin_comparison_sources(std::slice::from_ref(source));
        self.read_pinned_source(source, max)
    }

    /// The caller keeps comparison snapshots alive across this batch of reads.
    pub(crate) fn read_pinned_source(&self, source: &Source, max: u64) -> Result<Vec<u8>> {
        if let Some(size) = self.source_size(source).filter(|&size| size > max) {
            return Err(Error::Git(format!(
                "it is {} MB, too big to preview here; Open shows it in its own app",
                size.div_ceil(1024 * 1024)
            )));
        }
        // A file that grew since it was measured is read no further than shows that.
        let data = self.read_source_upto(source, max.saturating_add(1))?;
        if data.len() as u64 > max {
            return Err(Error::Git(
                "it is too big to preview here; Open shows it in its own app".into(),
            ));
        }
        Ok(data)
    }

    /// The bytes of one side of a file diff.
    pub fn read_source(&self, source: &Source) -> Result<Vec<u8>> {
        self.read_source_upto(source, u64::MAX)
    }

    /// Line counts for a batch of sources, in request order. An unreadable source leaves only
    /// its own count unknown, so other files can still unfold their unchanged lines.
    pub fn source_totals(&self, sources: &[Source]) -> Vec<Option<u32>> {
        let _snapshots = self.pin_comparison_sources(sources);
        sources
            .iter()
            .map(|source| {
                self.line_index(source, MAX_LINES_BYTES)
                    .ok()
                    .map(|index| index.total as u32)
            })
            .collect()
    }

    pub fn clear_line_cache(&self) {
        if let Ok(mut kept) = self.lines.0.lock() {
            kept.clear();
        }
    }

    pub(crate) fn source_ending(&self, source: &Source, max: u64) -> Option<LineEnding> {
        let _snapshots = self.pin_comparison_sources(std::slice::from_ref(source));
        line_ending(&self.line_index(source, max.min(MAX_LINES_BYTES)).ok()?.data)
    }

    fn line_index(&self, source: &Source, max: u64) -> Result<Arc<LineIndex>> {
        let stamp = match source {
            Source::Blob { .. } => None,
            Source::Worktree { path } => {
                let full = self.workdir().join(path);
                file_stamp(&full).map(|(key, time)| (full, key, time))
            }
        };
        let key = match source {
            Source::Blob { id } => Some(id),
            Source::Worktree { .. } => stamp.as_ref().map(|(_, key, _)| key),
        };
        if let Some(index) = key.and_then(|key| self.lines.cached_lines(key))
            && index.data.len() as u64 <= max
        {
            return Ok(index);
        }
        let index = Arc::new(LineIndex::new(self.read_pinned_source(source, max)?));
        // Blobs are immutable. Keep a working file only once settled and unchanged over the read.
        if let Some(key) = key
            && stamp.as_ref().is_none_or(|(full, key, time)| {
                time.elapsed().is_ok_and(|age| age > SETTLED)
                    && file_stamp(full).is_some_and(|(again, _)| again == *key)
            })
        {
            self.lines.keep_lines(key, &index);
        }
        Ok(index)
    }

    /// Lines `start` to `start + count - 1` (from 1) of one side of a file diff, and how many it
    /// has: the unchanged lines between hunks, shown as they are asked for. Past its end it has
    /// none, so a count of 0 only says how long it is.
    /// A side bigger than [`MAX_LINES_BYTES`] is not read.
    pub fn read_lines(&self, source: &Source, start: u32, count: u32) -> Result<SourceLines> {
        let _snapshots = self.pin_comparison_sources(std::slice::from_ref(source));
        let text = self.line_index(source, MAX_LINES_BYTES)?;
        let first = start.saturating_sub(1) as usize;
        let last = first.saturating_add(count as usize).min(text.total);
        let lines = (first.min(last)..last)
            .map(|i| {
                let line = text.line(i);
                let no_eol = !line.ends_with(b"\n");
                let line = line.strip_suffix(b"\n").unwrap_or(line);
                let (line, cr) = match line.strip_suffix(b"\r") {
                    Some(line) => (line, true),
                    None => (line, false),
                };
                SourceLine {
                    text: String::from_utf8_lossy(line).into_owned(),
                    cr,
                    no_eol,
                }
            })
            .collect();
        Ok(SourceLines {
            lines,
            total: text.total as u32,
        })
    }

    /// [`Repo::read_source`], reading at most `limit` bytes of a file in the working tree. An
    /// object never changes, so its size, checked beforehand, holds.
    fn read_source_upto(&self, source: &Source, limit: u64) -> Result<Vec<u8>> {
        match source {
            Source::Blob { id } => {
                let oid =
                    ObjectId::from_hex(id.as_bytes()).map_err(|_| Error::Git(format!("{id} is not an object id")))?;
                let repo = self.local();
                if oid.kind() != repo.object_hash() {
                    return Err(Error::Git("Blob ID has a different object format.".into()));
                }
                let snapshot;
                let object = match repo.find_object(oid) {
                    Ok(object) => object,
                    Err(error) => {
                        snapshot = self.comparison_blob(oid).ok_or_else(|| Error::git(error))?;
                        snapshot.0.find_object(oid).map_err(Error::git)?
                    }
                };
                if object.kind != gix::object::Kind::Blob {
                    return Err(Error::Git(format!("{id} is not a file")));
                }
                Ok(object.detach().data)
            }
            Source::Worktree { path } => {
                let relative = std::path::Path::new(path);
                // Only a path inside the working tree.
                if !relative
                    .components()
                    .all(|c| matches!(c, std::path::Component::Normal(_)))
                {
                    return Err(Error::Git(format!("{path} is not a path in the repository")));
                }
                let full = self.workdir().join(relative);
                // A symlink's side is where it points, as git stores it, never what is there.
                if std::fs::symlink_metadata(&full).is_ok_and(|m| m.file_type().is_symlink()) {
                    return std::fs::read_link(&full)
                        .map(|target| target.to_string_lossy().into_owned().into_bytes())
                        .map_err(|err| Error::Git(format!("could not read {path}: {err}")));
                }
                crate::lfs::read_regular(&full, limit)
                    .ok_or_else(|| Error::Git(format!("could not read {path}: not a plain file")))
            }
        }
    }
}

/// A file's bytes and where each of its lines starts.
struct LineIndex {
    data: Vec<u8>,
    total: usize,
    starts: OnceLock<Vec<u32>>,
}

impl LineIndex {
    fn new(data: Vec<u8>) -> Self {
        let total =
            data.iter().filter(|&&b| b == b'\n').count() + usize::from(!data.is_empty() && !data.ends_with(b"\n"));
        LineIndex {
            data,
            total,
            starts: OnceLock::new(),
        }
    }

    /// Build offsets only when the user expands a fold. A badge or count needs no offsets.
    fn line(&self, i: usize) -> &[u8] {
        let starts = self.starts.get_or_init(|| {
            let mut offsets = Vec::with_capacity(self.total);
            if self.total > 0 {
                offsets.push(0);
                offsets.extend(
                    self.data
                        .iter()
                        .enumerate()
                        .filter(|&(i, &b)| b == b'\n' && i + 1 < self.data.len())
                        .map(|(i, _)| (i + 1) as u32),
                );
            }
            offsets
        });
        let end = starts.get(i + 1).map_or(self.data.len(), |&at| at as usize);
        &self.data[starts[i] as usize..end]
    }

    fn cost(&self) -> usize {
        self.data.capacity() + self.total * std::mem::size_of::<u32>()
    }
}

/// The blobs and files whose lines were asked for last, newest at the end, at most
/// [`MAX_LINES_KEPT`] bytes of them: the lines between hunks come a page at a time, and a big
/// file would be read and split again for every page. A blob is kept by its id, a file by
/// [`file_stamp`].
type KeptLines = Vec<(String, Arc<LineIndex>)>;
#[derive(Clone, Default)]
pub(crate) struct LineCache(Arc<Mutex<KeptLines>>);
const MAX_LINES_KEPT: usize = 64 * 1024 * 1024;
/// A side bigger than this has no lines read from it, as a preview reads no bigger file.
pub const MAX_LINES_BYTES: u64 = 32 * 1024 * 1024;

/// How long after its last change a file's lines may be kept.
const SETTLED: std::time::Duration = std::time::Duration::from_secs(2);

/// What a plain file in the working tree is kept by: its path, size, time of change and inode;
/// and that time. `None` for anything else, such as a symlink, whose side is short to read anyway.
fn file_stamp(full: &std::path::Path) -> Option<(String, std::time::SystemTime)> {
    let meta = std::fs::symlink_metadata(full).ok()?;
    if !meta.is_file() {
        return None;
    }
    let time = meta.modified().ok()?;
    let nanos = time.duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos();
    #[cfg(unix)]
    let inode = std::os::unix::fs::MetadataExt::ino(&meta);
    #[cfg(not(unix))]
    let inode = 0u64;
    Some((format!("{}\0{}\0{nanos}\0{inode}", full.display(), meta.len()), time))
}

impl LineCache {
    /// Forget the lines kept of the file at `full`, which changed.
    pub(crate) fn forget_file_lines(&self, full: &std::path::Path) {
        let prefix = format!("{}\0", full.display());
        if let Ok(mut kept) = self.0.lock() {
            kept.retain(|(key, _)| !key.starts_with(&prefix));
        }
    }

    fn cached_lines(&self, id: &str) -> Option<Arc<LineIndex>> {
        let mut kept = self.0.lock().ok()?;
        let at = kept.iter().position(|(kept, _)| kept == id)?;
        let entry = kept.remove(at);
        let text = entry.1.clone();
        kept.push(entry);
        Some(text)
    }

    fn keep_lines(&self, id: &str, text: &Arc<LineIndex>) {
        if text.cost() > MAX_LINES_KEPT / 2 {
            return;
        }
        let Ok(mut kept) = self.0.lock() else { return };
        kept.retain(|(kept, _)| kept != id);
        kept.push((id.to_owned(), text.clone()));
        let mut total: usize = kept.iter().map(|(_, t)| t.cost()).sum();
        while total > MAX_LINES_KEPT || kept.len() > 512 {
            total -= kept.remove(0).1.cost();
        }
    }
}

impl Repo {
    /// The size of one side of a file diff, without reading it: the object's header, or the
    /// file's size on disk (where a symlink points, for a symlink). `None` when it is not there.
    pub fn source_size(&self, source: &Source) -> Option<u64> {
        match source {
            Source::Blob { id } => {
                let oid = ObjectId::from_hex(id.as_bytes())
                    .ok()
                    .filter(|id| id.kind() == self.object_hash())?;
                let header = self
                    .local()
                    .find_header(oid)
                    .ok()
                    .or_else(|| self.comparison_blob(oid)?.0.find_header(oid).ok())?;
                (header.kind() == gix::object::Kind::Blob).then(|| header.size())
            }
            Source::Worktree { path } => {
                let relative = std::path::Path::new(path);
                if !relative
                    .components()
                    .all(|c| matches!(c, std::path::Component::Normal(_)))
                {
                    return None;
                }
                let full = self.workdir().join(relative);
                let meta = std::fs::symlink_metadata(&full).ok()?;
                if meta.file_type().is_symlink() {
                    return std::fs::read_link(&full).ok().map(|t| t.as_os_str().len() as u64);
                }
                meta.is_file().then_some(meta.len())
            }
        }
    }
}

pub(crate) fn find_commit<'r>(repo: &'r gix::Repository, id: &str) -> Result<gix::Commit<'r>> {
    let oid = ObjectId::from_hex(id.as_bytes())
        .ok()
        .filter(|oid| oid.kind() == repo.object_hash())
        .ok_or_else(|| Error::UnknownCommit(id.to_owned()))?;
    repo.find_commit(oid).map_err(|_| Error::UnknownCommit(id.to_owned()))
}

fn count_lines(file: &mut FileChange, hunks: &[Hunk]) {
    file.additions = 0;
    file.deletions = 0;
    for line in hunks.iter().flat_map(|h| &h.lines) {
        match line.kind {
            LineKind::Added => file.additions += 1,
            LineKind::Removed => file.deletions += 1,
            LineKind::Context => {}
        }
    }
}

/// Files with their added and removed line counts, from the `from`th on: the ones before are
/// listed uncounted. Setting `cancel` stops it.
fn counted(
    repo: &gix::Repository,
    changes: &[Change],
    from: usize,
    max_lines: u32,
    cancel: &AtomicBool,
) -> Result<Vec<FileChange>> {
    changes
        .iter()
        .enumerate()
        .map(|(at, change)| {
            let mut file = change.file.clone();
            if at < from || file.submodule.is_some() {
                // A submodule records a commit of another repository: there are no lines to count.
                return Ok(file);
            }
            // Counts are a nicety; a blob that can't be read still lists the file.
            match inspect(
                repo,
                &mut file,
                change.old,
                change.new,
                DiffContext::Compact,
                false,
                false,
                max_lines,
                cancel,
            ) {
                Err(Error::Cancelled) => Err(Error::Cancelled),
                _ => Ok(file),
            }
        })
        .collect()
}

/// The tree of commit `id`, or `id` itself when it is a tree, as an Operation Log snapshot is.
fn from_tree<'r>(repo: &'r gix::Repository, id: &str) -> Result<gix::Tree<'r>> {
    let oid = ObjectId::from_hex(id.as_bytes())
        .ok()
        .filter(|oid| oid.kind() == repo.object_hash())
        .ok_or_else(|| Error::UnknownCommit(id.to_owned()))?;
    repo.find_object(oid)
        .map_err(|_| Error::UnknownCommit(id.to_owned()))?
        .peel_to_tree()
        .map_err(Error::git)
}

/// Whether the commit's first parent is missing, as where a shallow clone stops.
fn parent_missing(repo: &gix::Repository, commit: &gix::Commit<'_>) -> bool {
    commit
        .parent_ids()
        .next()
        .is_some_and(|parent| !repo.has_object(parent))
}

/// Changed files of `commit` compared to its first parent (or to nothing for a root commit).
fn changes(owner: &Repo, repo: &gix::Repository, commit: &gix::Commit<'_>) -> Result<Vec<Change>> {
    let new_tree = commit.tree().map_err(Error::git)?;
    let old_tree = match commit.parent_ids().next() {
        Some(parent) => Some(
            parent
                .object()
                .map_err(Error::git)?
                .into_commit()
                .tree()
                .map_err(Error::git)?,
        ),
        None => None,
    };
    tree_changes(owner, repo, old_tree.as_ref(), &new_tree)
}

/// Changed files between two trees; everything is added when there is no old one.
fn tree_changes(
    owner: &Repo,
    repo: &gix::Repository,
    old_tree: Option<&gix::Tree<'_>>,
    new_tree: &gix::Tree<'_>,
) -> Result<Vec<Change>> {
    crate::cli::check_stop()?;
    // With no index gix loads attributes from HEAD, which it cannot resolve from reftable.
    // Build the same mapping from Git's HEAD without materializing an index on disk.
    let raw = if owner.uses_reftable() && repo.try_index().map_err(Error::git)?.is_none() {
        let head = owner.head_tree(repo)?.unwrap_or_else(|| repo.empty_tree());
        let has_attributes = crate::repo::visit_tree(repo, head.id, |_, entry| {
            Ok(entry.filename().eq_ignore_ascii_case(b".gitattributes"))
        })?;
        let index = if has_attributes {
            repo.index_from_tree(&head.id).map_err(Error::git)?
        } else {
            gix::index::File::from_state(gix::index::State::new(owner.object_hash()), repo.index_path())
        };
        let attrs = repo
            .attributes_only(&index, gix::worktree::stack::state::attributes::Source::IdMapping)
            .map_err(Error::git)?;
        let mut cache = gix::diff::resource_cache(
            repo,
            gix::diff::blob::pipeline::Mode::ToGit,
            attrs.detach(),
            Default::default(),
        )
        .map_err(Error::git)?;
        let empty = repo.empty_tree();
        let mut raw = Vec::new();
        old_tree
            .unwrap_or(&empty)
            .changes()
            .map_err(Error::git)?
            .for_each_to_obtain_tree_with_cache(new_tree, &mut cache, |change| {
                raw.push(change.detach());
                Ok(std::ops::ControlFlow::Continue(()))
            })
            .map_err(Error::git)?;
        raw
    } else {
        repo.diff_tree_to_tree(old_tree, new_tree, None).map_err(Error::git)?
    };
    crate::cli::check_stop()?;
    let path = |p: &BStr| p.to_str_lossy().into_owned();
    let mut out = Vec::new();
    for change in raw {
        if change.entry_mode().is_tree() {
            continue;
        }
        let gitlink = change.entry_mode().is_commit();
        let file = |p: &BStr, old_path: Option<String>, status| FileChange {
            path: path(p),
            old_path,
            status,
            submodule: gitlink.then_some(SubmoduleChange {
                moved: true,
                changed: false,
            }),
            ..FileChange::default()
        };
        let mode = |old: gix::object::tree::EntryMode, new: gix::object::tree::EntryMode| {
            (old != new).then(|| ModeChange {
                old: mode_text(old),
                new: mode_text(new),
            })
        };
        let symlink = change.entry_mode().is_link()
            || match &change {
                ChangeDetached::Modification {
                    previous_entry_mode, ..
                } => previous_entry_mode.is_link(),
                ChangeDetached::Rewrite { source_entry_mode, .. } => source_entry_mode.is_link(),
                _ => false,
            };
        out.push(match change {
            ChangeDetached::Addition { location, id, .. } => Change {
                untracked: false,
                file: file(location.as_ref(), None, FileStatus::Added),
                old: None,
                new: Some(id),
                symlink,
            },
            ChangeDetached::Deletion { location, id, .. } => Change {
                untracked: false,
                file: file(location.as_ref(), None, FileStatus::Deleted),
                old: Some(id),
                new: None,
                symlink,
            },
            ChangeDetached::Modification {
                location,
                previous_id,
                previous_entry_mode,
                id,
                entry_mode,
                ..
            } => Change {
                untracked: false,
                file: FileChange {
                    mode: mode(previous_entry_mode, entry_mode),
                    ..file(location.as_ref(), None, FileStatus::Modified)
                },
                old: Some(previous_id),
                new: Some(id),
                symlink,
            },
            ChangeDetached::Rewrite {
                source_location,
                source_id,
                source_entry_mode,
                location,
                id,
                entry_mode,
                copy,
                ..
            } => Change {
                untracked: false,
                file: FileChange {
                    mode: mode(source_entry_mode, entry_mode),
                    ..file(
                        location.as_ref(),
                        Some(path(source_location.as_ref())),
                        if copy { FileStatus::Copied } else { FileStatus::Renamed },
                    )
                },
                old: Some(source_id),
                new: Some(id),
                symlink,
            },
        });
    }
    out.sort_by(|a, b| a.file.path.cmp(&b.file.path));
    Ok(out)
}

fn blob(repo: &gix::Repository, id: Option<ObjectId>) -> Result<Vec<u8>> {
    match id {
        // Submodule entries point at commits of another repository; show them as empty.
        Some(id) => match repo.find_object(id) {
            Ok(object) if object.kind == gix::object::Kind::Blob => Ok(object.detach().data),
            Ok(_) => Ok(Vec::new()),
            Err(err) => Err(Error::git(err)),
        },
        None => Ok(Vec::new()),
    }
}

/// The size of a blob from its header, 0 when there is none (or it is a submodule's commit).
fn blob_size(repo: &gix::Repository, id: Option<ObjectId>) -> u64 {
    id.and_then(|id| repo.find_header(id).ok())
        .filter(|h| h.kind() == gix::object::Kind::Blob)
        .map_or(0, |h| h.size())
}

/// Whether a blob looks binary from its first bytes, the way git decides, without reading the
/// rest: `git cat-file` streams it and is stopped once they are in.
pub(crate) fn starts_binary(repo: &gix::Repository, id: ObjectId, size: u64) -> Result<bool> {
    use std::io::Read;
    use std::process::Stdio;
    let mut head = [0; BINARY_SAMPLE_BYTES];
    let sample = &mut head[..size.min(BINARY_SAMPLE_BYTES as u64) as usize];
    if sample.is_empty() {
        return Ok(false);
    }
    let command = crate::GitCommand::new(["cat-file", "blob", &id.to_string()]);
    let dir = repo.workdir().unwrap_or(repo.git_dir());
    let log = crate::console::started(dir, &command.display());
    let mut child = match crate::config::git()
        .arg("--git-dir")
        .arg(repo.git_dir())
        // A stash comparison can have its own object store with the checkout
        // as an alternate. Sample the blob from the same store as its header.
        .env("GIT_OBJECT_DIRECTORY", repo.objects.store_ref().path())
        .args(["cat-file", "blob", &id.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(err) => {
            log.not_started(&err.to_string());
            return Err(Error::GitNotFound(err.to_string()));
        }
    };
    let read = child.stdout.take().expect("piped stdout").read_exact(sample);
    let _ = child.kill();
    let code = child.wait().ok().and_then(|status| status.code());
    let mut output = log.output();
    if let Err(err) = read {
        let message = format!("could not read the first {} bytes: {err}", sample.len());
        output.push(&message, true);
        log.done_lines(code.filter(|&code| code != 0).or(Some(1)), output);
        return Err(command.failure(code, &[], message.as_bytes()));
    }
    // Only its first bytes are read, and they are file content, not something to show.
    let binary = is_binary(sample);
    let note = format!(
        "read the first {} bytes: {}",
        sample.len(),
        if binary { "binary" } else { "text" }
    );
    output.push(&note, false);
    log.done_lines(Some(0), output);
    Ok(binary)
}

pub(crate) fn is_binary(data: &[u8]) -> bool {
    data[..data.len().min(BINARY_SAMPLE_BYTES)].contains(&0)
}

/// Read both sides of a change and diff them line by line, filling in what `file` can tell
/// about them: sizes, line counts, binary content, rename similarity and line-ending changes.
/// With more than `max_lines` changed lines (0: no limit) only the counts are worked out.
/// Setting `cancel` stops it before each costly step: reading the blobs, diffing them.
#[allow(clippy::too_many_arguments)]
fn inspect(
    repo: &gix::Repository,
    file: &mut FileChange,
    old: Option<ObjectId>,
    new: Option<ObjectId>,
    context: DiffContext,
    show_diff: bool,
    ignore_whitespace: bool,
    max_lines: u32,
    cancel: &AtomicBool,
) -> Result<Inspected> {
    let stop = || {
        if cancel.load(Ordering::Relaxed) {
            Err(Error::Cancelled)
        } else {
            Ok(())
        }
    };
    stop()?;
    // A blob too big to diff is not read at all, binary or not: its header gives the size.
    let sizes = (blob_size(repo, old), blob_size(repo, new));
    if sizes.0.max(sizes.1) > MAX_BLOB_BYTES as u64 {
        file.old_size = old.map(|_| sizes.0);
        file.new_size = new.map(|_| sizes.1);
        if matches!(file.status, FileStatus::Renamed | FileStatus::Copied) {
            file.similarity = Some(if old == new { 100 } else { 0 });
        }
        // Its first bytes still tell a picture or other binary file from big text.
        if [(old, sizes.0), (new, sizes.1)]
            .into_iter()
            .any(|(id, size)| id.is_some_and(|id| starts_binary(repo, id, size).unwrap_or(false)))
        {
            file.binary = true;
            return Ok(Inspected {
                line_endings: None,
                hunks: None,
                too_large: false,
                limited: false,
            });
        }
        return Ok(Inspected {
            line_endings: None,
            hunks: Some(Vec::new()),
            too_large: true,
            limited: false,
        });
    }
    let before = blob(repo, old)?;
    let after = blob(repo, new)?;
    file.old_size = old.map(|_| before.len() as u64);
    file.new_size = new.map(|_| after.len() as u64);
    let pointers = (crate::lfs::parse_pointer(&before), crate::lfs::parse_pointer(&after));
    if pointers.0.is_some() || pointers.1.is_some() {
        // The sizes of the files LFS keeps, not of their pointers.
        file.old_size = pointers.0.as_ref().map(|p| p.size).or(file.old_size);
        file.new_size = pointers.1.as_ref().map(|p| p.size).or(file.new_size);
        file.lfs = Some(crate::lfs::LfsChange {
            old: pointers.0,
            new: pointers.1,
        });
    }
    if is_binary(&before) || is_binary(&after) {
        file.binary = true;
        if matches!(file.status, FileStatus::Renamed | FileStatus::Copied) {
            file.similarity = Some(if before == after { 100 } else { 0 });
        }
        return Ok(Inspected {
            line_endings: None,
            hunks: None,
            too_large: false,
            limited: false,
        });
    }
    if before.len() > MAX_BLOB_BYTES || after.len() > MAX_BLOB_BYTES {
        return Ok(Inspected {
            line_endings: None,
            hunks: Some(Vec::new()),
            too_large: true,
            limited: false,
        });
    }
    stop()?;
    let line_endings = (show_diff && file.lfs.is_none()).then(|| {
        [
            old.and_then(|_| line_ending(&before)),
            new.and_then(|_| line_ending(&after)),
        ]
    });
    let before = String::from_utf8_lossy(&before);
    let after = String::from_utf8_lossy(&after);
    let budget = if max_lines == 0 {
        MAX_SHOWN_LINES
    } else {
        MAX_SHOWN_LINES.min(max_lines as usize)
    };
    let (hunks, too_large, limited) = match compute_diff(
        &before,
        &after,
        context,
        show_diff,
        ignore_whitespace,
        budget,
        (!show_diff).then_some(file),
    ) {
        Ok(hunks) => {
            if show_diff {
                count_lines(file, &hunks);
                file.eol = eol_change(&hunks);
            }
            (hunks, false, false)
        }
        Err(Over { additions, deletions }) => {
            file.additions = additions;
            file.deletions = deletions;
            (Vec::new(), !over_limit(file, max_lines), over_limit(file, max_lines))
        }
    };
    if matches!(file.status, FileStatus::Renamed | FileStatus::Copied) {
        file.similarity = Some(similarity(&before, &after, file.deletions));
    }
    Ok(Inspected {
        line_endings,
        hunks: Some(hunks),
        too_large,
        limited,
    })
}

/// Share of the old file's lines that are still there, in percent, measured against the longer side.
fn similarity(before: &str, after: &str, deletions: u32) -> u32 {
    let old = before.split_inclusive('\n').count() as u64;
    let new = after.split_inclusive('\n').count() as u64;
    let longest = old.max(new);
    if longest == 0 {
        return 100;
    }
    ((old.saturating_sub(u64::from(deletions)) * 100) / longest) as u32
}

/// When every change in `hunks` only swaps line endings, which way and on how many lines.
pub(crate) fn eol_change(hunks: &[Hunk]) -> Option<EolChange> {
    let mut endings = Endings::default();
    for hunk in hunks {
        let mut i = 0;
        let l = &hunk.lines;
        while i < l.len() {
            if l[i].kind == LineKind::Context {
                i += 1;
                continue;
            }
            let removed = l[i..].iter().take_while(|x| x.kind == LineKind::Removed).count();
            let added = l[i + removed..]
                .iter()
                .take_while(|x| x.kind == LineKind::Added)
                .count();
            if removed == 0 || removed != added {
                return None;
            }
            for k in 0..removed {
                let (r, a) = (&l[i + k], &l[i + removed + k]);
                if r.text != a.text {
                    return None;
                }
                endings.record(r.cr, a.cr)?;
            }
            i += removed + added;
        }
    }
    endings.finish()
}

#[derive(Default)]
struct Endings {
    from_cr: u32,
    to_cr: u32,
}

impl Endings {
    fn record(&mut self, old: bool, new: bool) -> Option<()> {
        if old == new {
            return None;
        }
        self.from_cr += u32::from(old);
        self.to_cr += u32::from(new);
        Some(())
    }

    fn finish(self) -> Option<EolChange> {
        let lines = self.from_cr + self.to_cr;
        let name = |cr: u32| match cr {
            0 => "LF",
            n if n == lines => "CRLF",
            _ => "mixed",
        };
        (lines > 0).then(|| EolChange {
            from: name(self.from_cr).to_owned(),
            to: name(self.to_cr).to_owned(),
            lines,
        })
    }
}

/// A tree entry mode as git prints it.
fn mode_text(mode: gix::object::tree::EntryMode) -> String {
    format!("{:06o}", mode.value())
}

/// Diff two texts into hunks.
pub fn diff_text(before: &str, after: &str, context: DiffContext, with_words: bool) -> Vec<Hunk> {
    diff_text_with(before, after, context, with_words, false)
}

/// Normalize spaces and tabs on each line while keeping its original ending.
fn squeeze_whitespace(text: &str) -> String {
    let mut squeezed = String::with_capacity(text.len());
    for line in text.split_inclusive('\n') {
        let (body, ending) = if let Some(body) = line.strip_suffix("\r\n") {
            (body, "\r\n")
        } else if let Some(body) = line.strip_suffix('\n') {
            (body, "\n")
        } else {
            (line, "")
        };
        let mut words = body.split([' ', '\t']).filter(|word| !word.is_empty());
        if let Some(first) = words.next() {
            squeezed.push_str(first);
            for word in words {
                squeezed.push(' ');
                squeezed.push_str(word);
            }
        } else if ending.is_empty() {
            // Keep a token for a blank last line without a terminator.
            squeezed.push(' ');
        }
        squeezed.push_str(ending);
    }
    squeezed
}

/// Diff two texts into hunks, optionally treating lines that differ only in whitespace as equal.
pub fn diff_text_with(
    before: &str,
    after: &str,
    context: DiffContext,
    with_words: bool,
    ignore_whitespace: bool,
) -> Vec<Hunk> {
    diff_text_within(before, after, context, with_words, ignore_whitespace, usize::MAX).unwrap_or_default()
}

/// The changed lines of a diff that was not built: more than its budget.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Over {
    pub additions: u32,
    pub deletions: u32,
}

/// [`diff_text_with`], giving up before a single line is built when more than `budget` lines
/// would be: changed lines count against it, and so does their context.
pub(crate) fn diff_text_within(
    before: &str,
    after: &str,
    context: DiffContext,
    with_words: bool,
    ignore_whitespace: bool,
    budget: usize,
) -> std::result::Result<Vec<Hunk>, Over> {
    compute_diff(before, after, context, with_words, ignore_whitespace, budget, None)
}

fn compute_diff(
    before: &str,
    after: &str,
    context: DiffContext,
    with_words: bool,
    ignore_whitespace: bool,
    budget: usize,
    counts_only: Option<&mut FileChange>,
) -> std::result::Result<Vec<Hunk>, Over> {
    // The squeezed texts have exactly one line per original line, so the diff's line numbers
    // point into the original lines as they are.
    let squeezed = ignore_whitespace.then(|| (squeeze_whitespace(before), squeeze_whitespace(after)));
    let input = match &squeezed {
        Some((b, a)) => InternedInput::new(b.as_str(), a.as_str()),
        None => InternedInput::new(before, after),
    };
    let mut diff = Diff::compute(Algorithm::Histogram, &input);
    diff.postprocess_lines(&input);
    let changes: Vec<gix::diff::blob::Hunk> = diff.hunks().collect();
    if changes.is_empty() {
        return Ok(Vec::new());
    }

    let ctx = match context {
        DiffContext::Compact => CONTEXT_LINES,
        DiffContext::Lines(lines) => lines,
        DiffContext::WholeFile => u32::MAX / 4,
    };
    let deletions: usize = changes.iter().map(|c| c.before.len()).sum();
    let additions: usize = changes.iter().map(|c| c.after.len()).sum();
    // Context: at most `ctx` lines on each side of a change, and never more than the file has.
    let context_lines = (ctx as usize)
        .saturating_mul(2)
        .saturating_mul(changes.len())
        .min(input.before.len());
    if additions + deletions > budget || additions + deletions + context_lines > MAX_SHOWN_LINES {
        return Err(Over {
            additions: additions as u32,
            deletions: deletions as u32,
        });
    }
    if let Some(file) = counts_only {
        file.additions = additions as u32;
        file.deletions = deletions as u32;
        // A list still needs its line-ending badge, but no owned line text or context.
        file.eol = (|| {
            let mut endings = Endings::default();
            for change in changes {
                if change.before.len() != change.after.len() {
                    return None;
                }
                for (o, n) in change.before.zip(change.after) {
                    let old = input.interner[input.before[o as usize]].trim_end_matches('\n');
                    let new = input.interner[input.after[n as usize]].trim_end_matches('\n');
                    if old.trim_end_matches('\r') != new.trim_end_matches('\r') {
                        return None;
                    }
                    endings.record(old.ends_with('\r'), new.ends_with('\r'))?;
                }
            }
            endings.finish()
        })();
        return Ok(Vec::new());
    }
    drop(input);
    drop(squeezed);
    let old: Vec<&str> = before.split_inclusive('\n').collect();
    let new: Vec<&str> = after.split_inclusive('\n').collect();
    // Group changes whose context would touch or overlap.
    let mut groups: Vec<(usize, usize)> = Vec::new();
    for (i, change) in changes.iter().enumerate() {
        match groups.last_mut() {
            Some((_, last)) if change.before.start - changes[*last].before.end <= ctx.saturating_mul(2) => *last = i,
            _ => groups.push((i, i)),
        }
    }

    let text = |line: &str| line.trim_end_matches('\n').trim_end_matches('\r').to_owned();
    let cr = |line: &str| line.trim_end_matches('\n').ends_with('\r');
    let mut hunks = Vec::with_capacity(groups.len());
    for (first, last) in groups {
        let start = &changes[first];
        let lead = ctx.min(start.before.start);
        let end = &changes[last];
        let tail = ctx.min(old.len() as u32 - end.before.end);
        let (mut o, mut n) = (start.before.start - lead, start.after.start - lead);
        let (old_start, new_start) = (o, n);
        let mut lines = Vec::new();
        let push_context = |lines: &mut Vec<DiffLine>, o: &mut u32, n: &mut u32, count: u32| {
            for _ in 0..count {
                let before = old[*o as usize];
                let after = new[*n as usize];
                lines.push(DiffLine {
                    kind: LineKind::Context,
                    old_line: Some(*o + 1),
                    new_line: Some(*n + 1),
                    text: text(after),
                    old_text: (before != after).then(|| text(before)),
                    cr: cr(after),
                    no_eol: !after.ends_with('\n'),
                    words: None,
                    secret: None,
                });
                *o += 1;
                *n += 1;
            }
        };
        for change in &changes[first..=last] {
            let gap = change.before.start - o;
            push_context(&mut lines, &mut o, &mut n, gap);
            let mut removed: Vec<DiffLine> = change
                .before
                .clone()
                .map(|i| DiffLine {
                    kind: LineKind::Removed,
                    old_line: Some(i + 1),
                    new_line: None,
                    text: text(old[i as usize]),
                    old_text: None,
                    cr: cr(old[i as usize]),
                    no_eol: !old[i as usize].ends_with('\n'),
                    words: None,
                    secret: None,
                })
                .collect();
            let mut added: Vec<DiffLine> = change
                .after
                .clone()
                .map(|i| DiffLine {
                    kind: LineKind::Added,
                    old_line: None,
                    new_line: Some(i + 1),
                    text: text(new[i as usize]),
                    old_text: None,
                    cr: cr(new[i as usize]),
                    no_eol: !new[i as usize].ends_with('\n'),
                    words: None,
                    secret: None,
                })
                .collect();
            if with_words {
                mark_word_pairs(&mut removed, &mut added);
            }
            lines.append(&mut removed);
            lines.append(&mut added);
            o = change.before.end;
            n = change.after.end;
        }
        push_context(&mut lines, &mut o, &mut n, tail);
        hunks.push(Hunk {
            header: hunk_header(old_start + 1, o - old_start, new_start + 1, n - new_start),
            old_start: old_start + 1,
            old_lines: o - old_start,
            new_start: new_start + 1,
            new_lines: n - new_start,
            lines,
            check: String::new(),
            runs: Vec::new(),
        });
    }
    Ok(hunks)
}

/// The header git writes for a hunk: a count of 1 is left out, and an empty side starts one line earlier.
fn hunk_header(old_start: u32, old_lines: u32, new_start: u32, new_lines: u32) -> String {
    let range = |start: u32, lines: u32| match lines {
        0 => format!("{},0", start - 1),
        1 => start.to_string(),
        _ => format!("{start},{lines}"),
    };
    format!(
        "@@ -{} +{} @@",
        range(old_start, old_lines),
        range(new_start, new_lines)
    )
}

/// Keep line-level changes for generated files and very large replacement blocks.
pub(crate) fn mark_word_pairs(removed: &mut [DiffLine], added: &mut [DiffLine]) {
    const MAX_PAIRS: usize = 512;
    const MAX_LINE_BYTES: usize = 4096;
    if removed.len() != added.len() || removed.len() > MAX_PAIRS {
        return;
    }
    for (r, a) in removed.iter_mut().zip(added) {
        if r.text.len().max(a.text.len()) <= MAX_LINE_BYTES {
            let (rw, aw) = word_diff(&r.text, &a.text);
            r.words = Some(rw);
            a.words = Some(aw);
        }
    }
}

/// Split a removed/added line pair into unchanged and changed word runs.
fn word_diff(before: &str, after: &str) -> (Vec<WordPart>, Vec<WordPart>) {
    let input = InternedInput::new(
        gix::diff::blob::sources::words(before),
        gix::diff::blob::sources::words(after),
    );
    let diff = Diff::compute(Algorithm::Histogram, &input);
    let side = |tokens: &[gix::diff::blob::Token], removed: bool| {
        let mut parts: Vec<WordPart> = Vec::new();
        for (i, token) in tokens.iter().enumerate() {
            let changed = if removed {
                diff.is_removed(i as u32)
            } else {
                diff.is_added(i as u32)
            };
            let word = input.interner[*token];
            match parts.last_mut() {
                Some(last) if last.changed == changed => last.text.push_str(word),
                _ => parts.push(WordPart {
                    text: word.to_owned(),
                    changed,
                }),
            }
        }
        parts
    };
    (side(&input.before, true), side(&input.after, false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_are_found_as_split_finds_them() {
        for text in ["", "a", "a\n", "a\nb", "\n\n", "one\r\ntwo\n\nfour"] {
            let index = LineIndex::new(text.as_bytes().to_vec());
            assert!(index.starts.get().is_none());
            let split: Vec<&[u8]> = text.as_bytes().split_inclusive(|&b| b == b'\n').collect();
            let found: Vec<&[u8]> = (0..index.total).map(|i| index.line(i)).collect();
            assert_eq!(found, split, "{text:?}");
        }
    }

    #[test]
    fn hunk_headers_are_written_like_git_writes_them() {
        assert_eq!(hunk_header(3, 7, 3, 9), "@@ -3,7 +3,9 @@");
        assert_eq!(hunk_header(5, 1, 5, 1), "@@ -5 +5 @@");
        assert_eq!(hunk_header(1, 0, 1, 4), "@@ -0,0 +1,4 @@");
    }

    fn kinds(hunk: &Hunk) -> String {
        hunk.lines
            .iter()
            .map(|l| match l.kind {
                LineKind::Context => ' ',
                LineKind::Added => '+',
                LineKind::Removed => '-',
            })
            .collect()
    }

    #[test]
    fn compact_diff_keeps_three_lines_of_context() {
        let before: String = (1..=20).map(|i| format!("line {i}\n")).collect();
        let after = before.replace("line 10\n", "line ten\n");
        let hunks = diff_text(&before, &after, DiffContext::Compact, false);
        assert_eq!(hunks.len(), 1);
        let h = &hunks[0];
        assert_eq!((h.old_start, h.old_lines, h.new_start, h.new_lines), (7, 7, 7, 7));
        assert_eq!(kinds(h), "   -+   ");
        assert_eq!(h.lines[3].text, "line 10");
        assert_eq!(h.lines[4].new_line, Some(10));
    }

    #[test]
    fn far_apart_changes_make_separate_hunks() {
        let before: String = (1..=30).map(|i| format!("line {i}\n")).collect();
        let after = before
            .replace("line 2\n", "line two\n")
            .replace("line 28\n", "line 28!\n");
        let hunks = diff_text(&before, &after, DiffContext::Compact, false);
        assert_eq!(hunks.len(), 2);
        assert_eq!(hunks[0].old_start, 1);
        assert_eq!(kinds(&hunks[0]), " -+   ");
        assert_eq!(kinds(&hunks[1]), "   -+  ");
    }

    #[test]
    fn whole_file_is_one_hunk() {
        let before: String = (1..=30).map(|i| format!("line {i}\n")).collect();
        let after = before
            .replace("line 2\n", "line two\n")
            .replace("line 28\n", "line 28!\n");
        let hunks = diff_text(&before, &after, DiffContext::WholeFile, false);
        assert_eq!(hunks.len(), 1);
        assert_eq!(hunks[0].lines.len(), 32);
    }

    #[test]
    fn changed_words_are_marked() {
        let hunks = diff_text("let timeout = 10;\n", "let timeout = 30;\n", DiffContext::Compact, true);
        let added = &hunks[0].lines[1];
        let parts = added.words.as_ref().unwrap();
        let changed: Vec<_> = parts.iter().filter(|p| p.changed).map(|p| p.text.as_str()).collect();
        assert_eq!(changed, ["30"]);
        let joined: String = parts.iter().map(|p| p.text.as_str()).collect();
        assert_eq!(joined, "let timeout = 30;");
    }

    #[test]
    fn large_word_diffs_keep_whole_lines_without_serializing_empty_words() {
        for (old, new) in [
            ("x".repeat(4097), "y".to_string()),
            ("before\n".repeat(513), "after\n".repeat(513)),
        ] {
            let hunks = diff_text(&old, &new, DiffContext::Compact, true);
            assert!(hunks[0].lines.iter().all(|l| l.words.is_none()));
            assert!(serde_json::to_value(&hunks[0].lines[0]).unwrap().get("words").is_none());
        }
    }

    #[test]
    fn context_lines_can_be_chosen() {
        let before: String = (1..=20).map(|i| format!("line {i}\n")).collect();
        let after = before.replace("line 10\n", "line ten\n");
        let hunks = diff_text(&before, &after, DiffContext::Lines(1), false);
        assert_eq!(kinds(&hunks[0]), " -+ ");
        assert_eq!(hunks[0].old_start, 9);
    }

    #[test]
    fn whitespace_changes_can_be_ignored() {
        let before = "fn main() {\n    run();\n    stop();\n}\n";
        let after = "fn main() {\n\trun();  \n    halt();\n}\n";
        let all = diff_text_with(before, after, DiffContext::Compact, false, false);
        assert_eq!(kinds(&all[0]), " --++ ");
        let changed = diff_text_with(before, after, DiffContext::Compact, false, true);
        assert_eq!(kinds(&changed[0]), "  -+ ");
        let context = &changed[0].lines[1];
        assert_eq!(context.text, "\trun();  ");
        assert_eq!(context.old_text.as_deref(), Some("    run();"));
    }

    #[test]
    fn whitespace_filter_keeps_line_endings_and_unterminated_blank_lines() {
        let hunks = diff_text_with("a \r\n  ", "a\n", DiffContext::Compact, false, true);
        assert_eq!(kinds(&hunks[0]), "--+");
        assert_eq!(hunks[0].lines[1].text, "  ");
        assert!(diff_text_with("a\n ", "a\n\t", DiffContext::Compact, false, true).is_empty());
        assert!(!diff_text_with("a ", "a\n", DiffContext::Compact, false, true).is_empty());
    }

    #[test]
    fn hidden_indentation_shows_the_new_python_block_without_a_change_marker() {
        let before = "if balance is not None:\n    append(balance)\n";
        let after =
            "if balance is not None:\n    if limit:\n        append(limit)\n    else:\n        append(balance)\n";
        for mode in [DiffContext::Compact, DiffContext::WholeFile] {
            let hunks = diff_text_with(before, after, mode, false, true);
            assert_eq!(kinds(&hunks[0]), " +++ ");
            let line = hunks[0].lines.last().unwrap();
            assert_eq!((line.old_line, line.new_line), (Some(2), Some(5)));
            assert_eq!(line.text, "        append(balance)");
            assert_eq!(line.old_text.as_deref(), Some("    append(balance)"));
        }
    }

    #[test]
    fn new_file_is_all_additions() {
        let hunks = diff_text("", "a\nb\n", DiffContext::Compact, false);
        assert_eq!((hunks[0].old_start, hunks[0].old_lines, hunks[0].new_lines), (1, 0, 2));
        assert_eq!(kinds(&hunks[0]), "++");
    }

    #[test]
    fn a_diff_over_its_budget_is_only_counted() {
        let after = "\n".repeat(50);
        let over = diff_text_within("x\n", &after, DiffContext::Compact, false, false, 10);
        assert_eq!(
            over.err(),
            Some(Over {
                additions: 50,
                deletions: 1
            })
        );
        let within = diff_text_within("x\n", &after, DiffContext::Compact, false, false, 51).unwrap();
        assert_eq!(within[0].lines.len(), 51);
    }
}
