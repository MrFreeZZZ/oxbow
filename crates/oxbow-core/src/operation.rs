//! Merging and rebasing, and the operations git can stop in the middle of: a merge, rebase,
//! cherry-pick, revert or `git am` that hit conflicts. What is going on, what a merge would do before it
//! runs, and each conflicted file with both sides, so the user picks what goes into the result.

mod analysis;
mod conflicts_parse;
pub use analysis::{ConflictDiff, ConflictHistory, ConflictRevision};

use conflicts_parse::{RawChunk, bare, crlf, ends_open, marker_size, parse_merged};

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use gix::bstr::ByteSlice;
use gix::diff::blob::{Algorithm, Diff, InternedInput};
use serde::{Deserialize, Serialize};

use crate::cli::{GitCommand, literal};
use crate::error::{Error, Result};
use crate::remote::{CommitBrief, parse_briefs};
use crate::repo::{HeadInfo, RefInfo, RefKind, Repo, branch_label};

/// The label and source commit of a squash merge; `SQUASH_MSG` does not reliably name either.
const SQUASH_SOURCE: &str = "OXBOW_SQUASH_SOURCE";
/// Written first, so an incomplete Oxbow squash can't pass as an external one.
const SQUASH_START: &str = "OXBOW_SQUASH_START";

struct SquashSource {
    label: String,
    revision: Option<String>,
    user_message: bool,
}

/// Git lists the squashed tip first. Keep its full ID separate from the shortened
/// message shown in the editor: different commits can have the same title.
fn git_squash_tip(message: &str) -> Option<&str> {
    let mut lines = message.lines();
    if lines.next()? != "Squashed commit of the following:" {
        return None;
    }
    let tip = lines.find(|line| !line.is_empty())?.strip_prefix("commit ")?;
    crate::cli::is_oid(tip).then_some(tip)
}

/// A command outside Oxbow can finish one squash and start another without an
/// intervening refresh. Never infer that from the branch moving or disappearing.
fn external_squash(dir: &Path, tip: Option<&str>, note: Option<&str>, start: Option<&str>) -> bool {
    let Some(tip) = tip else { return false };
    let Some(saved) = note
        .or(start)
        .and_then(|s| s.lines().nth(1))
        .filter(|id| crate::cli::is_oid(id))
    else {
        return false;
    };
    // An editor can atomically replace SQUASH_MSG. Its creation time alone
    // cannot distinguish another squash of the same tip from an edited message.
    if saved == tip {
        return false;
    }
    // START precedes Git's message, SOURCE follows it. A different Git tip also
    // distinguishes operations when timestamps tie or only START was written.
    let stamp = if note.is_some() { SQUASH_SOURCE } else { SQUASH_START };
    let Ok(saved_at) = dir.join(stamp).metadata().and_then(|meta| meta.modified()) else {
        return false;
    };
    let Ok(message) = dir.join("SQUASH_MSG").metadata() else {
        return false;
    };
    let written = message.modified().ok();
    written == Some(saved_at) || message.created().ok().or(written).is_some_and(|at| at >= saved_at)
}

fn forget_squash(dir: &Path) {
    for name in [SQUASH_SOURCE, SQUASH_START] {
        let _ = std::fs::remove_file(dir.join(name));
    }
}

fn write_squash_file(dir: &Path, name: &str, text: &str) -> Result<()> {
    let error = |e| Error::Git(format!("Could not save {name}: {e}"));
    let mut temp = tempfile::NamedTempFile::new_in(dir).map_err(error)?;
    temp.write_all(text.as_bytes()).map_err(error)?;
    temp.persist(dir.join(name)).map_err(|e| error(e.error))?;
    Ok(())
}

pub(crate) fn merge_commit(message: Option<&str>, squash: bool) -> GitCommand {
    let mut args = vec!["commit".to_owned()];
    if !crate::config::run_hooks() {
        args.push("--no-verify".to_owned());
    }
    if let Some(message) = message.map(str::trim).filter(|m| !m.is_empty()) {
        if squash {
            // Even commit.cleanup=strip must keep issue numbers and other lines starting with #.
            args.push("--cleanup=verbatim".to_owned());
        }
        args.extend(["-m".to_owned(), message.to_owned()]);
    } else {
        args.push("--no-edit".to_owned());
    }
    GitCommand::new(args)
}

/// Commits listed per side in a merge preview.
const PREVIEW_COMMITS: usize = 8;

/// How a branch is brought into the checked-out one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MergeMethod {
    /// A merge commit with both branches as parents, even when a fast-forward would do.
    Merge,
    /// All changes as one new commit; the other branch is not a parent.
    Squash,
    /// The checked-out branch's own commits replayed on top of the other branch.
    Rebase,
    /// The checked-out branch moves up to the other one; only when it has nothing of its own.
    FastForward,
}

/// What git is in the middle of.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum OperationKind {
    Merge,
    /// `git merge --squash` ran; its result waits to be committed.
    Squash,
    Rebase,
    CherryPick,
    Revert,
    /// `git stash apply` or `pop` stopped on conflicts; Oxbow remembers it (git does not).
    StashApply,
    /// `git am` stopped on a patch that doesn't apply.
    Am,
}

/// One side of a conflict, as git names the index stages: `ours` is stage 2, `theirs` stage 3.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictSide {
    Ours,
    Theirs,
}

/// A merge, rebase, cherry-pick or revert that has not finished.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Operation {
    pub kind: OperationKind,
    /// The branch that changes: the checked-out one, or the one being rebased.
    pub branch: Option<String>,
    /// What comes in: the merged branch, the new base of a rebase, a short sha otherwise.
    pub incoming: Option<String>,
    /// The commit being merged, replayed, picked or reverted.
    pub commit: Option<CommitBrief>,
    /// Full recorded source of this squash, independent of the branch label.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub squash_source: Option<String>,
    /// For a merge: commits it brings in.
    pub incoming_count: usize,
    /// For a rebase or `git am`: the commit or patch it stopped on and how many there are,
    /// from 1.
    pub step: Option<(usize, usize)>,
    /// Files with unresolved conflicts.
    pub conflicted: usize,
    /// Who `ours` and `theirs` are in words, e.g. `auth/3-ui` and `main`.
    pub ours_label: String,
    pub theirs_label: String,
    /// The side that holds the user's own work: `ours` in a merge, `theirs` in a rebase.
    pub yours: ConflictSide,
    /// The message the commit that finishes it gets.
    pub message: Option<String>,
}

/// What merging a branch into the checked-out one would do, before anything runs.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePreview {
    pub branch: String,
    /// Commits the branch has that `HEAD` does not, newest first (the first few).
    pub incoming: Vec<CommitBrief>,
    pub incoming_count: usize,
    /// Commits `HEAD` has that the branch does not, newest first (the first few).
    pub ours: Vec<CommitBrief>,
    pub ours_count: usize,
    /// Where the two split.
    pub base: Option<CommitBrief>,
    /// Files that would conflict; `None` when this git can't tell (before 2.38) or the branches
    /// have no commit in common. A check that fails is an error, not `None`.
    pub conflicts: Option<Vec<String>>,
    /// Files the incoming commits change.
    pub files: usize,
    /// Of those, the ones the checked-out branch changed too.
    pub touched_here: usize,
}

/// A conflicted file: the parts both sides agree on, and the conflicts in between.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictFile {
    pub path: String,
    /// Which versions exist: one side may have deleted the file, and new files have no base.
    pub base: bool,
    pub ours: bool,
    pub theirs: bool,
    /// Binary files can only be taken whole from one side.
    pub binary: bool,
    /// A symbolic link or a submodule on some side: also taken whole from one side.
    pub link: bool,
    /// Every version is UTF-8, so the result can be written by hand: Oxbow would not know how to
    /// write typed text in any other encoding.
    pub text: bool,
    /// One side renamed the file to this path while the other changed or kept the old name.
    pub renamed: Option<Renamed>,
    /// Empty when the file can't be merged line by line.
    pub chunks: Vec<Chunk>,
    /// Default EOF for unresolved conflicts and manually written lines.
    pub open_end: bool,
    /// Missing final LF in Git stage order (base, ours, theirs).
    pub open_stages: [bool; 3],
    /// The index versions and the file on disk: decisions go stale when either changes.
    pub stages: String,
    /// Exact UTF-8 working file, including Git's marker style and line endings. Never a
    /// claim that the resolution is correct: the user reviews it before staging.
    pub worktree: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConflictSource {
    pub text: String,
    /// The source line for each row in the corresponding pane, or zero for an auto-merged line
    /// from the other side that doesn't exist in this stage.
    pub lines: Vec<u32>,
}

const MAX_CONFLICT_CODE_BYTES: usize = 8 * 1024 * 1024;
const MAX_CONFLICT_CODE_LINES: usize = 100_000;

type ConflictEntries = [Option<(gix::index::entry::Mode, gix::ObjectId)>; 3];
type ConflictBlobs = [Option<Vec<u8>>; 3];
type CachedChunks = (String, String, Arc<[Chunk]>);

#[derive(Clone, Default)]
pub(crate) struct ConflictChunksCache(Arc<Mutex<Option<CachedChunks>>>);

fn conflict_source(bytes: &[u8], chunks: &[Chunk], stage: usize) -> Option<ConflictSource> {
    if bytes.len() > MAX_CONFLICT_CODE_BYTES {
        return None;
    }
    let raw = std::str::from_utf8(bytes).ok()?;
    if raw.split_terminator('\n').take(MAX_CONFLICT_CODE_LINES + 1).count() > MAX_CONFLICT_CODE_LINES {
        return None;
    }
    // Compare the surviving side byte for byte with the working copy before
    // offering Keep File. Even its final newline may have been edited.
    if chunks.is_empty() {
        return Some(ConflictSource {
            text: raw.to_owned(),
            lines: Vec::new(),
        });
    }
    let mut text = String::with_capacity(bytes.len() + 1);
    if bytes.contains(&b'\r') {
        for line in raw.split_terminator('\n') {
            text.push_str(line.trim_end_matches('\r'));
            text.push('\n');
        }
    } else {
        text.push_str(raw);
        if !raw.is_empty() && !raw.ends_with('\n') {
            text.push('\n');
        }
    }
    let mut display = String::with_capacity(text.len());
    let mut count = 0;
    for chunk in chunks {
        let part = match chunk {
            Chunk::Same { lines } => lines,
            Chunk::Conflict { base, ours, theirs } => [base, ours, theirs][stage],
        };
        for line in part {
            count += 1;
            if count > MAX_CONFLICT_CODE_LINES || display.len() + line.len() >= MAX_CONFLICT_CODE_BYTES {
                return None;
            }
            display.push_str(line);
            display.push('\n');
        }
    }
    let input = InternedInput::new(text.as_str(), display.as_str());
    let diff = Diff::compute(Algorithm::Histogram, &input);
    let mut lines = vec![0; input.after.len()];
    let before = (0..input.before.len() as u32).filter(|&i| !diff.is_removed(i));
    let after = (0..input.after.len() as u32).filter(|&i| !diff.is_added(i));
    for (before, after) in before.zip(after) {
        lines[after as usize] = before + 1;
    }
    Some(ConflictSource { text, lines })
}

fn display_chunks(raw: Vec<RawChunk>) -> Vec<Chunk> {
    raw.into_iter()
        .map(|chunk| match chunk {
            RawChunk::Same(lines) => Chunk::Same { lines: bare(lines) },
            RawChunk::Conflict { ours, base, theirs } => Chunk::Conflict {
                ours: bare(ours),
                base: bare(base),
                theirs: bare(theirs),
            },
        })
        .collect()
}

/// Where a conflicted file came from when one side renamed it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Renamed {
    pub from: String,
    /// The side that renamed it.
    pub side: ConflictSide,
}

/// A run of lines of a conflicted file, without line endings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Chunk {
    /// Lines that are the same on both sides, or that git merged on its own.
    Same { lines: Vec<String> },
    /// Lines both sides changed, with what they were at the base.
    Conflict {
        ours: Vec<String>,
        base: Vec<String>,
        theirs: Vec<String>,
    },
}

/// What goes into the result in place of one conflict.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Pick {
    Base,
    Ours,
    Theirs,
    OursThenTheirs,
    TheirsThenOurs,
}

/// What goes into the result in place of one conflict: a side, or lines the user wrote. A pick
/// is written as its bare name, so older records still read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Resolution {
    Pick(Pick),
    /// Lines without line endings; the file's own endings are added. None: the conflict goes.
    Lines {
        lines: Vec<String>,
    },
}

impl From<Pick> for Resolution {
    fn from(pick: Pick) -> Self {
        Resolution::Pick(pick)
    }
}

/// The merge tool `git mergetool` would open, from the git config.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeTool {
    /// Git's name for it: `opendiff`, `vscode`, `meld`, or the name of a custom one.
    pub name: String,
    /// The name to show: FileMerge for `opendiff`.
    pub label: String,
    /// It runs in a terminal (vimdiff), where Oxbow has none to give it.
    pub terminal: bool,
    /// Taken from `merge.guitool`, so it opens with `--gui`.
    pub gui: bool,
}

fn unterminated(blob: &[u8]) -> bool {
    !blob.is_empty() && !blob.ends_with(b"\n")
}

impl Repo {
    pub(crate) fn git_dir(&self) -> PathBuf {
        self.local().git_dir().to_path_buf()
    }

    /// The merge, rebase, cherry-pick or revert in progress, if any.
    pub fn operation(&self) -> Result<Option<Operation>> {
        self.operation_with(&self.head()?, None, None)
    }

    pub(crate) fn operation_with(
        &self,
        head: &HeadInfo,
        refs: Option<&[RefInfo]>,
        roots: Option<&crate::repo::Roots>,
    ) -> Result<Option<Operation>> {
        let sequencer = || -> Result<Option<(String, bool)>> {
            if let Some(id) = self.snapshot_operation_ref(roots, "CHERRY_PICK_HEAD")? {
                return Ok(Some((id, true)));
            }
            Ok(self.snapshot_operation_ref(roots, "REVERT_HEAD")?.map(|id| (id, false)))
        };
        let dir = self.git_dir();
        let read = |name: &str| {
            std::fs::read_to_string(dir.join(name))
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        };
        let exists = |name: &str| dir.join(name).exists();
        // A branch or tag at the commit says more than its sha.
        let name_of = |sha: &str| {
            let loaded;
            let refs = match refs {
                Some(refs) => refs,
                None => {
                    loaded = self.refs().unwrap_or_default();
                    &loaded
                }
            };
            [RefKind::Local, RefKind::Remote, RefKind::Tag]
                .iter()
                .find_map(|kind| refs.iter().find(|r| r.kind == *kind && r.target == sha))
                .map_or_else(|| short(sha), |r| r.name.clone())
        };
        let brief = |sha: &str| self.brief(sha).ok();
        let here = head.branch.clone();
        let here_label = here.clone().unwrap_or_else(|| "HEAD".to_owned());

        // `git am` keeps its state in rebase-apply too, marked by `applying`.
        let applying = exists("rebase-apply/applying");
        let rebase_dir = if exists("rebase-merge") {
            Some("rebase-merge")
        } else if exists("rebase-apply") && !applying {
            Some("rebase-apply")
        } else {
            None
        };
        let mut op = if applying {
            let file = |name: &str| read(&format!("rebase-apply/{name}"));
            let next: Option<usize> = file("next").and_then(|n| n.parse().ok());
            let step = next.zip(file("last").and_then(|n| n.parse().ok()));
            // The patch it stopped on: its sha from the mail, its author and subject from what
            // git read out of it.
            let info = file("info").unwrap_or_default();
            let field = |name: &str| info.lines().find_map(|l| l.strip_prefix(name)).map(str::trim);
            let id = next
                .and_then(|n| std::fs::read(dir.join(format!("rebase-apply/{n:04}"))).ok())
                .and_then(|mail| crate::patches::mail_id(&mail))
                .unwrap_or_default();
            // Its side of a conflict goes by the sha it was made from, as a picked commit's does.
            let label = if id.is_empty() { "patch".to_owned() } else { short(&id) };
            let commit = field("Subject:").map(|summary| CommitBrief {
                id,
                summary: summary.to_owned(),
                author_name: field("Author:").unwrap_or_default().to_owned(),
                time: field("Date:")
                    .and_then(|d| gix::date::parse(d, None).ok())
                    .map_or(0, |t| t.seconds),
            });
            Operation {
                squash_source: None,
                kind: OperationKind::Am,
                branch: here.clone(),
                incoming: None,
                commit,
                incoming_count: 0,
                step,
                conflicted: 0,
                ours_label: here_label,
                theirs_label: label,
                yours: ConflictSide::Ours,
                message: None,
            }
        } else if let Some(state) = rebase_dir {
            let file = |name: &str| read(&format!("{state}/{name}"));
            let branch = file("head-name").map(|n| n.strip_prefix("refs/heads/").unwrap_or(&n).to_owned());
            let onto = file("onto").map(|sha| name_of(&sha));
            let (current, total) = if state == "rebase-merge" {
                (file("msgnum"), file("end"))
            } else {
                (file("next"), file("last"))
            };
            let step = current
                .and_then(|n| n.parse().ok())
                .zip(total.and_then(|n| n.parse().ok()));
            // The rebase directory already proves a rebase is in progress.
            // A damaged optional label must not hide it. Continue validates every ID.
            let commit = self
                .snapshot_operation_ref(roots, "REBASE_HEAD")
                .ok()
                .flatten()
                .or_else(|| file("stopped-sha"))
                .and_then(|sha| brief(&sha));
            Operation {
                squash_source: None,
                kind: OperationKind::Rebase,
                ours_label: onto.clone().unwrap_or_else(|| "the new base".to_owned()),
                theirs_label: branch.clone().unwrap_or_else(|| "your commit".to_owned()),
                yours: ConflictSide::Theirs,
                branch,
                incoming: onto,
                commit,
                incoming_count: 0,
                step,
                conflicted: 0,
                message: None,
            }
        } else if let Some(merge_head) = read("MERGE_HEAD") {
            let sha = merge_head.lines().next().unwrap_or_default().to_owned();
            let incoming = name_of(&sha);
            let count = self
                .run(&GitCommand::new(["rev-list", "--count", &format!("HEAD..{sha}")]))?
                .stdout
                .trim()
                .parse()
                .unwrap_or(0);
            Operation {
                squash_source: None,
                kind: OperationKind::Merge,
                branch: here.clone(),
                theirs_label: incoming.clone(),
                incoming: Some(incoming),
                commit: brief(&sha),
                incoming_count: count,
                step: None,
                conflicted: 0,
                ours_label: here_label,
                yours: ConflictSide::Ours,
                message: read("MERGE_MSG").map(|m| strip_comments(&m)),
            }
        } else if let Some((sha, picking)) = sequencer()? {
            Operation {
                squash_source: None,
                kind: if picking {
                    OperationKind::CherryPick
                } else {
                    OperationKind::Revert
                },
                branch: here.clone(),
                incoming: Some(short(&sha)),
                theirs_label: if picking {
                    short(&sha)
                } else {
                    format!("revert of {}", short(&sha))
                },
                commit: brief(&sha),
                incoming_count: 1,
                step: None,
                conflicted: 0,
                ours_label: here_label,
                yours: ConflictSide::Ours,
                message: read("MERGE_MSG").map(|m| strip_comments(&m)),
            }
        } else if exists("SQUASH_MSG") {
            let text = read("SQUASH_MSG");
            let note = text.as_deref().and_then(|text| self.squash_source(text));
            let message = text.map(|text| {
                if note.as_ref().is_some_and(|note| note.user_message) {
                    text
                } else {
                    squash_message(&text)
                }
            });
            let source = note.as_ref().map(|note| note.label.clone());
            Operation {
                squash_source: note.and_then(|note| note.revision),
                kind: OperationKind::Squash,
                branch: here.clone(),
                incoming: source.clone(),
                commit: None,
                incoming_count: 0,
                step: None,
                conflicted: 0,
                ours_label: here_label,
                theirs_label: source.unwrap_or_else(|| "the squashed branch".to_owned()),
                yours: ConflictSide::Ours,
                message,
            }
        } else if let Some(pending) = self.pending_apply() {
            // Once nothing is conflicted or staged any more the apply was finished some other way.
            let conflicted = self.conflicted_paths()?.len();
            let staged = !self
                .spawn(&GitCommand::new(["diff", "--cached", "--quiet"]), None)?
                .status
                .success();
            if conflicted == 0 && !staged {
                self.forget_apply();
                return Ok(None);
            }
            let stash = self.stashes()?.into_iter().find(|s| s.id == pending.id);
            let name = stash
                .as_ref()
                .map_or_else(|| short(&pending.id), |s| format!("stash@{{{}}}", s.index));
            Operation {
                squash_source: None,
                kind: OperationKind::StashApply,
                branch: here.clone(),
                incoming: Some(name.clone()),
                commit: None,
                incoming_count: 0,
                step: None,
                conflicted: 0,
                ours_label: here_label,
                theirs_label: name,
                yours: ConflictSide::Ours,
                message: stash.map(|s| s.title),
            }
        } else {
            return Ok(None);
        };
        op.conflicted = self.conflicted_paths()?.len();
        Ok(Some(op))
    }

    /// Paths with unresolved conflicts, from the index.
    pub(crate) fn conflicted_paths(&self) -> Result<Vec<String>> {
        let repo = self.local();
        let index = repo.index_or_empty().map_err(Error::git)?;
        let mut paths: Vec<String> = index
            .entries()
            .iter()
            .filter(|e| e.stage_raw() != 0)
            .map(|e| e.path(&index).to_str_lossy().into_owned())
            .collect();
        paths.dedup();
        Ok(paths)
    }

    /// One commit as a [`CommitBrief`].
    fn brief(&self, rev: &str) -> Result<CommitBrief> {
        let out = self.run(&GitCommand::new([
            "log",
            "-1",
            "--format=%H%x00%s%x00%an%x00%ct",
            rev,
            "--",
        ]))?;
        parse_briefs(&out.stdout)
            .into_iter()
            .next()
            .ok_or_else(|| Error::UnknownCommit(rev.to_owned()))
    }

    /// Commits in `range` (`a..b`), newest first: the first few and how many there are.
    fn commits_in(&self, range: &str) -> Result<(Vec<CommitBrief>, usize)> {
        let count = self
            .run(&GitCommand::new(["rev-list", "--count", range]))?
            .stdout
            .trim()
            .parse()
            .unwrap_or(0);
        let out = self.run(&GitCommand::new([
            "log".to_owned(),
            format!("--max-count={PREVIEW_COMMITS}"),
            "--format=%H%x00%s%x00%an%x00%ct".to_owned(),
            range.to_owned(),
            "--".to_owned(),
        ]))?;
        Ok((parse_briefs(&out.stdout), count))
    }

    /// What merging `branch` into `HEAD` would bring and whether it would conflict.
    pub fn merge_preview(&self, branch: &str) -> Result<MergePreview> {
        let label = branch_label(branch);
        let reference = self.branch_revision(branch);
        let branch = reference.as_str();
        let (incoming, incoming_count) = self.commits_in(&format!("HEAD..{branch}"))?;
        let (ours, ours_count) = self.commits_in(&format!("{branch}..HEAD"))?;
        // No commit in common: exit 1 with nothing said. Any other failure is said.
        let merge_base = GitCommand::new(["merge-base", "HEAD", branch]);
        let out = self.spawn(&merge_base, None)?;
        let base = match out.status.code() {
            Some(0) => Some(String::from_utf8_lossy(&out.stdout).trim().to_owned()).filter(|sha| !sha.is_empty()),
            Some(1) if out.stdout.is_empty() && out.stderr.is_empty() => None,
            code => return Err(failed(&merge_base, code, &out)),
        };
        let changed = |from: &str, to: &str| -> Result<Vec<String>> {
            self.run(&GitCommand::new([
                "diff",
                "--name-only",
                "-z",
                "--no-renames",
                from,
                to,
            ]))
            .map(|out| {
                out.stdout
                    .split('\0')
                    .filter(|p| !p.is_empty())
                    .map(str::to_owned)
                    .collect()
            })
        };
        let (files, touched_here) = match &base {
            Some(base) => {
                let theirs = changed(base, branch)?;
                let here = changed(base, "HEAD")?;
                let touched = theirs.iter().filter(|p| here.contains(p)).count();
                (theirs.len(), touched)
            }
            None => (0, 0),
        };
        // `merge-tree --write-tree` merges in memory: exit 0 is clean, 1 lists the conflicts.
        let conflicts = if incoming_count == 0 {
            Some(Vec::new())
        } else if base.is_none() || !crate::config::git_at_least(2, 38) {
            // merge-tree refuses histories with nothing in common.
            None
        } else {
            let merge_tree = GitCommand::new([
                "merge-tree",
                "--write-tree",
                "--name-only",
                "--no-messages",
                "-z",
                "HEAD",
                branch,
            ]);
            let out = self.spawn(&merge_tree, None)?;
            match out.status.code() {
                Some(0) => Some(Vec::new()),
                Some(1) => {
                    let text = String::from_utf8_lossy(&out.stdout);
                    let mut names: Vec<String> = text
                        .split('\0')
                        .skip(1)
                        .filter(|p| !p.is_empty())
                        .map(str::to_owned)
                        .collect();
                    names.dedup();
                    Some(names)
                }
                code => return Err(failed(&merge_tree, code, &out)),
            }
        };
        Ok(MergePreview {
            branch: label.to_owned(),
            incoming,
            incoming_count,
            ours,
            ours_count,
            base: base.map(|sha| self.brief(&sha)).transpose()?,
            conflicts,
            files,
            touched_here,
        })
    }

    /// Read the stage-zero blob even if the working file has changed since resolution.
    pub fn staged_conflict_text(&self, path: &str) -> Result<Option<String>> {
        let repo = self.local();
        let index = repo.open_index().map_err(Error::git)?;
        let Some(range) = index.entry_range(path.as_bytes().as_bstr()) else {
            return Ok(None);
        };
        let entry = &index.entries()[range.start];
        if entry.stage_raw() != 0 {
            return Err(Error::Git(format!("{path} is still conflicted")));
        }
        let header = repo.find_header(entry.id).map_err(Error::git)?;
        if header.kind() != gix::object::Kind::Blob || header.size() > MAX_CONFLICT_CODE_BYTES as u64 {
            return Err(Error::Git("No text preview available".into()));
        }
        let data = repo.find_object(entry.id).map_err(Error::git)?.detach().data;
        String::from_utf8(data)
            .ok()
            .filter(|s| !s.contains('\0'))
            .map(Some)
            .ok_or_else(|| Error::Git("No text preview available".into()))
    }

    /// Both sides of a conflicted file and the conflicts between them.
    pub fn conflict_file(&self, path: &str) -> Result<ConflictFile> {
        let repo = self.local();
        let entries = conflict_entries(&repo, path)?;
        if entries.iter().all(Option::is_none) {
            return Err(Error::Git(format!("{path} has no conflicts")));
        }
        let version = format!(
            "{}\nworktree:{}",
            conflict_ids(&entries),
            self.conflict_worktree_version(path)?
        );
        let link = conflict_link(&entries);
        // A gitlink's commit may only exist in the submodule. No stage data is shown for links.
        let [base, ours, theirs] = if link {
            [None, None, None]
        } else {
            conflict_blobs(&repo, &entries, [true; 3])?
        };
        let binary = [&base, &ours, &theirs]
            .iter()
            .any(|blob| blob.as_ref().is_some_and(|b| b.iter().take(8000).any(|&c| c == 0)));
        let text = [&base, &ours, &theirs]
            .iter()
            .all(|blob| blob.as_ref().is_none_or(|b| std::str::from_utf8(b).is_ok()));
        let raw = match (&ours, &theirs) {
            (Some(o), Some(t)) if !binary && !link => self.merge_blobs(o, base.as_deref().unwrap_or_default(), t)?,
            _ => Vec::new(),
        };
        let open_end = match (&ours, &theirs) {
            (Some(o), Some(t)) => ends_open(&raw, o, t),
            _ => false,
        };
        let chunks = display_chunks(raw);
        let working_path = self.workdir().join(path);
        let worktree = if text && !binary && !link && working_path.symlink_metadata().is_ok_and(|meta| meta.is_file()) {
            let bytes = std::fs::read(&working_path).map_err(Error::git)?;
            String::from_utf8(bytes).ok().filter(|text| !text.contains('\0'))
        } else {
            None
        };
        if self.conflict_version(path)? != version {
            return Err(Error::Git(format!("{path} changed while it was read; open it again")));
        }
        if text && !binary && !link && !chunks.is_empty() && small_conflict_chunks(&chunks) {
            *self.conflict_chunks.0.lock().expect("conflict chunks lock") =
                Some((path.to_owned(), version.clone(), Arc::from(chunks.clone())));
        }
        Ok(ConflictFile {
            path: path.to_owned(),
            base: entries[0].is_some(),
            ours: entries[1].is_some(),
            theirs: entries[2].is_some(),
            binary,
            link,
            text: text && !binary && !link,
            renamed: self.renamed_into(path),
            chunks,
            open_end,
            open_stages: [base.as_deref(), ours.as_deref(), theirs.as_deref()].map(|b| b.is_some_and(unterminated)),
            stages: version,
            worktree,
        })
    }

    /// Fetch lexical context only for the stages being displayed, after the conflict is open.
    pub fn conflict_syntax(
        &self,
        path: &str,
        expected: &str,
        wanted: [bool; 3],
    ) -> Result<[Option<ConflictSource>; 3]> {
        let repo = self.local();
        let entries = conflict_entries(&repo, path)?;
        let ids = conflict_ids(&entries);
        self.check_conflict_index(path, &ids, Some(expected))?;
        let sources = (|| {
            let deletion = entries[1].is_none() || entries[2].is_none();
            if conflict_link(&entries) || !wanted.contains(&true) || (deletion && entries[0].is_none()) {
                return Ok([None, None, None]);
            }
            let cached = self
                .conflict_chunks
                .0
                .lock()
                .expect("conflict chunks lock")
                .as_ref()
                .filter(|(at, version, _)| at == path && version == expected)
                .map(|(_, _, chunks)| chunks.clone());
            // All three sides are needed to reconstruct the merge when its chunks aren't cached.
            let load = if deletion || cached.is_some() {
                wanted
            } else {
                [true; 3]
            };
            for (_, id) in entries.iter().flatten() {
                let header = repo.find_header(*id).map_err(Error::git)?;
                if header.kind() != gix::object::Kind::Blob || header.size() > MAX_CONFLICT_CODE_BYTES as u64 {
                    return Ok([None, None, None]);
                }
            }
            let blobs = conflict_blobs(&repo, &entries, load)?;
            if blobs
                .iter()
                .flatten()
                .any(|b| b.iter().take(8000).any(|&c| c == 0) || std::str::from_utf8(b).is_err())
            {
                return Ok([None, None, None]);
            }
            let chunks = match cached {
                Some(chunks) => chunks,
                None if deletion => Arc::from([]),
                None => Arc::from(display_chunks(self.merge_blobs(
                    blobs[1].as_deref().expect("ours was loaded"),
                    blobs[0].as_deref().unwrap_or_default(),
                    blobs[2].as_deref().expect("theirs was loaded"),
                )?)),
            };
            Ok(std::array::from_fn(|stage| {
                blobs[stage]
                    .as_deref()
                    .filter(|_| wanted[stage])
                    .and_then(|data| conflict_source(data, &chunks, stage))
            }))
        })()?;
        self.verify_conflict(path, Some(expected))?;
        Ok(sources)
    }

    /// Whether one side renamed a file to `path`: only one side's commit has the path, and git
    /// pairs it with another name on the other side. Git keeps no note of it in the index.
    fn renamed_into(&self, path: &str) -> Option<Renamed> {
        let theirs = self.theirs_rev()?;
        let has = |rev: &str| {
            self.spawn(&GitCommand::new(["cat-file", "-e", &format!("{rev}:{path}")]), None)
                .is_ok_and(|out| out.status.success())
        };
        let (in_ours, in_theirs) = (has("HEAD"), has(&theirs));
        if in_ours == in_theirs {
            return None;
        }
        let out = self
            .run(&GitCommand::new([
                "diff",
                "--name-status",
                "-z",
                "-M",
                "--diff-filter=R",
                "HEAD",
                &theirs,
            ]))
            .ok()?;
        // R<score> NUL old NUL new NUL, for each rename.
        let fields: Vec<&str> = out.stdout.split('\0').collect();
        fields.chunks(3).find_map(|entry| match entry {
            [status, old, new] if status.starts_with('R') => {
                if in_theirs && *new == path {
                    Some(Renamed {
                        from: (*old).to_owned(),
                        side: ConflictSide::Theirs,
                    })
                } else if in_ours && *old == path {
                    Some(Renamed {
                        from: (*new).to_owned(),
                        side: ConflictSide::Ours,
                    })
                } else {
                    None
                }
            }
            _ => None,
        })
    }

    /// The commit whose version is `theirs` in the index during the operation in progress.
    fn theirs_rev(&self) -> Option<String> {
        let dir = self.git_dir();
        let read = |name: &str| {
            std::fs::read_to_string(dir.join(name))
                .ok()
                .and_then(|text| text.lines().next().map(|l| l.trim().to_owned()))
                .filter(|l| !l.is_empty())
        };
        self.operation_ref("REBASE_HEAD")
            .ok()?
            .or_else(|| read("MERGE_HEAD"))
            .or_else(|| self.operation_ref("CHERRY_PICK_HEAD").ok()?)
            // A revert brings in the commit's parent, with the commit itself as the base.
            .or_else(|| self.operation_ref("REVERT_HEAD").ok()?.map(|sha| format!("{sha}^")))
            // Legacy squashes passed the short name to Git, which could select a tag.
            .or_else(|| {
                let text = std::fs::read_to_string(dir.join("SQUASH_MSG")).ok()?;
                self.squash_source(&text)
                    .map(|note| note.revision.unwrap_or(note.label))
            })
            .or_else(|| self.pending_apply().map(|apply| apply.id))
    }

    /// The tool `git mergetool` opens: `merge.guitool`, else `merge.tool`, else FileMerge on a
    /// Mac with the developer tools. None when nothing is set, where git would guess, and might
    /// guess a terminal one.
    pub fn merge_tool(&self) -> Option<MergeTool> {
        let set = |key: &str| self.config_value(key).filter(|v| !v.is_empty());
        let (name, gui) = match (set("merge.guitool"), set("merge.tool")) {
            (Some(name), _) => (name, true),
            (None, Some(name)) => (name, false),
            (None, None) if cfg!(target_os = "macos") && has_filemerge() => ("opendiff".to_owned(), false),
            (None, None) => return None,
        };
        Some(MergeTool {
            label: tool_label(&name),
            terminal: matches!(
                name.trim_end_matches(char::is_numeric),
                "vimdiff" | "nvimdiff" | "emerge"
            ),
            gui,
            name,
        })
    }

    /// Open the working file in the merge tool, with index stages supplied separately. Git
    /// stages it on success; on failure it restores the prelaunch working file.
    pub fn merge_tool_command(&self, path: &str) -> Result<GitCommand> {
        if crate::trust::merge_tool_off(self.workdir()) {
            return Err(Error::Git(
                "the merge tool comes from this repository's own settings, which are off while it is restricted".into(),
            ));
        }
        let tool = self
            .merge_tool()
            .ok_or_else(|| Error::Git("no merge tool is set: git config --global merge.tool <name>".into()))?;
        let mut args = Vec::new();
        // The tool's .orig copy would show up as a new file in Changes.
        if self.config_value("mergetool.keepBackup").is_none() {
            args.extend(["-c".to_owned(), "mergetool.keepBackup=false".to_owned()]);
        }
        args.extend(["mergetool".to_owned(), "--no-prompt".to_owned()]);
        if tool.gui {
            args.push("--gui".to_owned());
        } else {
            args.push(format!("--tool={}", tool.name));
        }
        args.extend(["--".to_owned(), literal(path)]);
        Ok(GitCommand::new(args)
            .comment(format!(
                "opens {}; git stages the file when the tool reports success",
                tool.label
            ))
            .waits_for_user())
    }

    /// Open the exact conflict shown by the UI; stale requests never start an external tool.
    pub fn open_merge_tool_checked(&self, path: &str, expected: &str) -> Result<bool> {
        self.verify_conflict(path, Some(expected))?;
        self.open_merge_tool(path)
    }

    /// Open `path` in the merge tool and wait until it quits. True when git staged the file.
    pub fn open_merge_tool(&self, path: &str) -> Result<bool> {
        if self.merge_tool().is_some_and(|tool| tool.terminal) {
            return Err(Error::Git(
                "this merge tool runs in a terminal; set merge.guitool to a window app".into(),
            ));
        }
        let command = self.merge_tool_command(path)?;
        let out = self.spawn(&command, None)?;
        let conflicted = self.conflicted_paths()?.iter().any(|p| p == path);
        if !conflicted {
            return Ok(true);
        }
        let said = String::from_utf8_lossy(&out.stderr);
        // Exit 1 with nothing else to say is git's "merge of <path> failed": the tool quit
        // without a merge. Anything else is worth telling.
        if !out.status.success() && said.contains("Unknown merge tool") {
            return Err(Error::Git(said.trim().to_owned()));
        }
        Ok(false)
    }

    /// The file with `picks` in place of its conflicts, in order; or, with `text`, the whole
    /// file exactly as the user wrote it, in the file's own line endings.
    pub(crate) fn resolved_text(&self, path: &str, picks: &[Resolution], text: Option<&str>) -> Result<Vec<u8>> {
        let repo = self.local();
        let entries = conflict_entries(&repo, path)?;
        if conflict_link(&entries) {
            return Err(Error::Git(format!("{path} can only be taken whole from one side")));
        }
        let [base, ours, theirs] = conflict_blobs(&repo, &entries, [true; 3])?;
        let use_base = picks.contains(&Resolution::Pick(Pick::Base));
        if use_base && base.is_none() {
            return Err(Error::Git(format!("{path} has no common ancestor")));
        }
        let (Some(ours), Some(theirs)) = (ours, theirs) else {
            if use_base && picks.len() == 1 && text.is_none() {
                return base.ok_or_else(|| Error::Git(format!("{path} has no common ancestor")));
            }
            return Err(Error::Git(format!("{path} can only be taken whole from one side")));
        };
        let typed = text.is_some() || picks.iter().any(|p| matches!(p, Resolution::Lines { .. }));
        if typed
            && [base.as_deref(), Some(&ours[..]), Some(&theirs[..])]
                .into_iter()
                .flatten()
                .any(|b| std::str::from_utf8(b).is_err())
        {
            return Err(Error::Git(format!(
                "{path} is not UTF-8 text, so it can't be edited by hand"
            )));
        }
        let chunks = self.merge_blobs(&ours, base.as_deref().unwrap_or_default(), &theirs)?;
        // An editor/rerere may already have changed the working file's line endings. Whole
        // text edits follow its uniform endings; side choices still follow the index blobs.
        let working = text.and_then(|_| std::fs::read(self.workdir().join(path)).ok());
        let working_crlf = working.as_ref().and_then(|bytes| {
            let mut endings = bytes.iter().enumerate().filter(|(_, byte)| **byte == b'\n');
            let (first, _) = endings.next()?;
            let crlf = first > 0 && bytes[first - 1] == b'\r';
            endings
                .all(|(i, _)| (i > 0 && bytes[i - 1] == b'\r') == crlf)
                .then_some(crlf)
        });
        let eol: &[u8] = if working_crlf.unwrap_or_else(|| crlf(&chunks)) {
            b"\r\n"
        } else {
            b"\n"
        };
        // Whether the file ends without a line break, which typed lines keep.
        let open_end = ends_open(&chunks, &ours, &theirs);
        let typed_lines = |lines: &mut dyn Iterator<Item = &str>, out: &mut Vec<u8>| {
            for line in lines {
                out.extend(line.as_bytes());
                out.extend(eol);
            }
        };
        let mut out = Vec::new();
        if let Some(text) = text {
            if !picks.is_empty() {
                return Err(Error::Git("a file is resolved by picks or by text, not both".into()));
            }
            // The text is the whole file, its last line break too: written as it is, only with
            // the file's own line endings.
            let text = text.replace("\r\n", "\n");
            let mut lines = text.split('\n').peekable();
            while let Some(line) = lines.next() {
                out.extend(line.as_bytes());
                if lines.peek().is_some() {
                    out.extend(eol);
                }
            }
            return Ok(out);
        }
        let conflicts = chunks.iter().filter(|c| matches!(c, RawChunk::Conflict { .. })).count();
        if conflicts != picks.len() {
            return Err(Error::Git(format!("{path} changed since it was shown; open it again")));
        }
        let mut picks = picks.iter();
        let open_ours = unterminated(&ours);
        let open_theirs = unterminated(&theirs);
        let open_base = base.as_deref().is_some_and(unterminated);
        let mut trim = 0;
        for chunk in chunks {
            trim = 0;
            match chunk {
                RawChunk::Same(lines) => out.extend(lines.concat()),
                RawChunk::Conflict { ours, theirs, base } => {
                    let mut append = |lines: &[Vec<u8>], open: bool| {
                        let Some(last) = lines.last() else { return };
                        out.extend(lines.concat());
                        // merge-file terminates each version before its marker. Keep
                        // the separator inside Both, but honour the final stage's EOF.
                        trim = if open && last.ends_with(b"\n") {
                            if last.ends_with(b"\r\n") { 2 } else { 1 }
                        } else {
                            0
                        };
                    };
                    match picks.next().expect("one pick per conflict") {
                        Resolution::Pick(Pick::Base) => append(&base, open_base),
                        Resolution::Pick(Pick::Ours) => append(&ours, open_ours),
                        Resolution::Pick(Pick::Theirs) => append(&theirs, open_theirs),
                        Resolution::Pick(Pick::OursThenTheirs) => {
                            append(&ours, open_ours);
                            append(&theirs, open_theirs);
                        }
                        Resolution::Pick(Pick::TheirsThenOurs) => {
                            append(&theirs, open_theirs);
                            append(&ours, open_ours);
                        }
                        Resolution::Lines { lines } => {
                            typed_lines(&mut lines.iter().map(String::as_str), &mut out);
                            if open_end && out.ends_with(eol) {
                                trim = eol.len();
                            }
                        }
                    }
                }
            }
        }
        out.truncate(out.len() - trim);
        Ok(out)
    }

    /// Write the file with the picks, before `git add` marks it resolved.
    pub(crate) fn write_resolution(
        &self,
        path: &str,
        picks: &[Resolution],
        text: Option<&str>,
        expected: Option<&str>,
    ) -> Result<()> {
        let text_input = text;
        let text = self.resolved_text(path, picks, text)?;
        let file = self.workdir().join(path);
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent).map_err(|err| Error::Git(err.to_string()))?;
        }
        // Writing through a link would change the file it points to, not the link.
        if file.symlink_metadata().is_ok_and(|m| !m.is_file()) {
            return Err(Error::Git(format!(
                "{path} is not a plain file; take it whole from one side"
            )));
        }
        if let Some(expected) = expected
            && self.conflict_version(path)? != expected
        {
            return Err(Error::Git(format!("{path} changed since it was shown; open it again")));
        }
        // An imported working result is staged without rewriting it. In particular, mixed
        // line endings and a rerere/editor's exact bytes must not be normalized on review.
        if picks.is_empty()
            && let Some(typed) = text_input
            && std::fs::read(&file).is_ok_and(|bytes| bytes == typed.as_bytes())
        {
            return Ok(());
        }
        std::fs::write(&file, text).map_err(|err| Error::Git(format!("could not write {path}: {err}")))
    }

    fn squash_source(&self, message: &str) -> Option<SquashSource> {
        let dir = self.git_dir();
        let note = std::fs::read_to_string(dir.join(SQUASH_SOURCE)).ok()?;
        if external_squash(&dir, git_squash_tip(message), Some(&note), None) {
            return None;
        }
        let mut lines = note.trim().lines();
        let label = lines.next()?.to_owned();
        // A one-line note from an older version only recorded the branch's name.
        let revision = lines.next();
        if revision.is_some_and(|id| !self.is_full_oid(id)) {
            return None;
        }
        Some(SquashSource {
            label,
            revision: revision.map(str::to_owned),
            user_message: lines.next() == Some("user"),
        })
    }

    pub(crate) fn begin_squash(&self, branch: &str, revision: &str) -> Result<()> {
        let reference = self.branch_revision(branch);
        let dir = self.git_dir();
        if dir.join("SQUASH_MSG").exists() {
            return Err(crate::secrets::changed());
        }
        forget_squash(&dir);
        write_squash_file(&dir, SQUASH_START, &format!("{reference}\n{revision}\n"))
    }

    pub(crate) fn cancel_squash_start(&self) {
        let dir = self.git_dir();
        if !dir.join("SQUASH_MSG").exists() {
            forget_squash(&dir);
        }
    }

    /// After `git merge --squash` stopped on conflicts, or merged before a commit that may fail:
    /// keep what the user chose for the commit that finishes it. Git drops the `-m` message there, and `SQUASH_MSG` alone does not say
    /// which branch was squashed, so Oxbow writes both down beside it.
    pub(crate) fn remember_squash(&self, branch: &str, revision: &str, message: Option<&str>) -> Result<()> {
        let dir = self.git_dir();
        let reference = self.branch_revision(branch);
        let start = dir.join(SQUASH_START);
        if std::fs::read_to_string(&start).as_deref().ok() != Some(&format!("{reference}\n{revision}\n")) {
            write_squash_file(&dir, SQUASH_START, &format!("{reference}\n{revision}\n"))?;
        }
        let origin = if let Some(message) = message.map(str::trim).filter(|m| !m.is_empty()) {
            write_squash_file(&dir, "SQUASH_MSG", &format!("{message}\n"))?;
            "user"
        } else {
            "git"
        };
        let label = branch_label(branch);
        write_squash_file(&dir, SQUASH_SOURCE, &format!("{label}\n{revision}\n{origin}\n"))
    }

    /// Return the checked Oxbow source and the external Git tip, respectively.
    /// A partial write must stop Continue but leave Abort available.
    pub(crate) fn checked_squash_source(&self) -> Result<(Option<String>, Option<String>)> {
        let dir = self.git_dir();
        let read = |name| match std::fs::read_to_string(dir.join(name)) {
            Ok(text) => Ok(Some(text)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(Error::Git(format!("Could not read {name}: {e}"))),
        };
        let start = read(SQUASH_START)?;
        let note = read(SQUASH_SOURCE)?;
        let message = read("SQUASH_MSG")?;
        let tip = message.as_deref().and_then(git_squash_tip);
        if (start.is_none() && note.is_none()) || external_squash(&dir, tip, note.as_deref(), start.as_deref()) {
            return Ok((None, tip.map(str::to_owned)));
        }
        let incomplete = || {
            Error::Git(
                "The squash source is incomplete. Review the staged changes and commit manually or abort.".into(),
            )
        };
        let note = note.ok_or_else(incomplete)?;
        let fields = note.lines().collect::<Vec<_>>();
        let (reference, revision) = match (start, fields.as_slice()) {
            // Older versions saved a label and an OID without the original ref namespace.
            (None, [label, oid]) => (self.branch_revision(label), *oid),
            (Some(start), [label, oid, "git" | "user"]) => {
                let (reference, saved) = start.trim_end().split_once('\n').ok_or_else(incomplete)?;
                if saved != *oid || branch_label(reference) != *label {
                    return Err(incomplete());
                }
                (reference.to_owned(), *oid)
            }
            _ => return Err(incomplete()),
        };
        if reference.is_empty() || !self.is_full_oid(revision) {
            return Err(incomplete());
        }
        if message.is_none_or(|m| m.trim().is_empty()) {
            return Err(Error::Git("The saved squash message is missing or empty.".into()));
        }
        if self.rev(&reference).as_deref() != Some(revision) {
            return Err(Error::Changed(
                "The squash source changed. Review the staged changes and commit manually or abort.".into(),
            ));
        }
        Ok((Some(revision.to_owned()), None))
    }

    pub(crate) fn plan_merge(
        &self,
        branch: &str,
        method: MergeMethod,
        message: Option<&str>,
    ) -> Result<Vec<GitCommand>> {
        let here = self.head()?.branch.unwrap_or_else(|| "HEAD".to_owned());
        let reference = self.branch_revision(branch);
        let branch = branch_label(branch);
        let with_message = |args: &[&str]| {
            let mut args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
            match message.map(str::trim).filter(|m| !m.is_empty()) {
                Some(message) => args.extend(["-m".to_owned(), message.to_owned()]),
                None => args.push("--no-edit".to_owned()),
            }
            args
        };
        Ok(match method {
            MergeMethod::Merge => {
                let mut args = with_message(&["merge", "--no-ff"]);
                if !crate::config::run_hooks() {
                    args.push("--no-verify".to_owned());
                }
                args.push(reference);
                vec![GitCommand::new(args).comment("--no-ff: a merge commit even when git could just move the branch")]
            }
            MergeMethod::FastForward => vec![
                GitCommand::new(["merge", "--ff-only", &reference])
                    .comment(format!("--ff-only: {here} moves up to {branch}, no new commit")),
            ],
            MergeMethod::Squash => {
                let source = self
                    .rev(&reference)
                    .ok_or_else(|| Error::Git(format!("Cannot find {branch}")))?;
                vec![
                    GitCommand::new(["merge", "--squash", &source])
                        .comment(format!("--squash: stage all of {branch}’s changes, without a commit")),
                    merge_commit(message, true).comment(format!("one new commit on {here}; {branch} stays as it is")),
                ]
            }
            MergeMethod::Rebase => {
                // Branches stacked on this one move along, unless rebase.updateRefs is off.
                let mut comment = format!("replays {here}’s own commits on top of {branch}, as new commits");
                // --update-refs needs git 2.38.
                let args = if crate::config::git_at_least(2, 38) && self.backup_in_range(Some(&reference))? {
                    comment.push_str(". Only the current branch moves to protect existing backups.");
                    vec!["rebase", "--no-update-refs", &reference]
                } else if self.config_value("rebase.updateRefs").is_none() && crate::config::git_at_least(2, 38) {
                    comment.push_str("; --update-refs: branches stacked on it move along");
                    vec!["rebase", "--update-refs", &reference]
                } else {
                    vec!["rebase", &reference]
                };
                vec![GitCommand::new(args).comment(comment)]
            }
        })
    }

    fn current_operation(&self) -> Result<Operation> {
        self.operation()?
            .ok_or_else(|| Error::Git("no merge, rebase, cherry-pick, revert or git am is in progress".into()))
    }

    pub(crate) fn plan_continue(&self, message: Option<&str>) -> Result<Vec<GitCommand>> {
        let op = self.current_operation()?;
        // git's own message would keep its `# Conflicts:` lines with `--no-edit`.
        let message = message.filter(|m| !m.trim().is_empty()).or(op.message.as_deref());
        let mut commands = vec![match op.kind {
            OperationKind::Merge => {
                merge_commit(message, false).comment("records the merge, with both branches as its parents")
            }
            OperationKind::Squash => {
                merge_commit(message, true).comment("one new commit with all the squashed changes")
            }
            OperationKind::Rebase => {
                GitCommand::new(["rebase", "--continue"]).comment("commits the resolved files and replays the rest")
            }
            OperationKind::CherryPick => GitCommand::new(["cherry-pick", "--continue"])
                .comment("commits the picked change with the resolved files"),
            OperationKind::Revert => {
                GitCommand::new(["revert", "--continue"]).comment("commits the revert with the resolved files")
            }
            OperationKind::StashApply => return self.plan_finish_apply(&self.pending()?),
            OperationKind::Am => GitCommand::new(["am", "--continue"])
                .comment("commits the patch with the resolved files and applies the rest"),
        }];
        if op.kind == OperationKind::Rebase {
            commands.extend(self.return_after(false));
        }
        // A fix that stopped on this pick or revert goes on with its steps left.
        commands.extend(self.fix_rest_after_continue(op.kind));
        Ok(commands)
    }

    fn pending(&self) -> Result<crate::stash::PendingApply> {
        self.pending_apply()
            .ok_or_else(|| Error::Git("no stash is being applied".into()))
    }

    pub(crate) fn plan_abort(&self) -> Result<Vec<GitCommand>> {
        let op = self.current_operation()?;
        let branch = op.branch.unwrap_or_else(|| "the branch".to_owned());
        let mut commands = vec![match op.kind {
            OperationKind::Merge => GitCommand::new(["merge", "--abort"])
                .comment(format!("{branch} and its files go back to before the merge")),
            OperationKind::Squash => GitCommand::new(["reset", "--merge"])
                .comment("--merge: the files go back to before the squash, other edits stay"),
            OperationKind::Rebase => {
                GitCommand::new(["rebase", "--abort"]).comment(format!("{branch} goes back to before the rebase"))
            }
            OperationKind::CherryPick => GitCommand::new(["cherry-pick", "--abort"])
                .comment(format!("{branch} goes back to before the cherry-pick")),
            OperationKind::Revert => {
                GitCommand::new(["revert", "--abort"]).comment(format!("{branch} goes back to before the revert"))
            }
            OperationKind::StashApply => return self.plan_undo_apply(&self.pending()?),
            OperationKind::Am => GitCommand::new(["am", "--abort"]).comment(format!(
                "{branch} goes back to before the patches, without their commits"
            )),
        }];
        if op.kind == OperationKind::Rebase {
            commands.extend(self.return_after(true));
        }
        commands.extend(self.fix_rest_after_abort(op.kind));
        Ok(commands)
    }

    pub(crate) fn plan_skip(&self) -> Result<Vec<GitCommand>> {
        let op = self.current_operation()?;
        let commit = op.commit.map_or_else(|| "this commit".to_owned(), |c| short(&c.id));
        let mut commands = vec![match op.kind {
            OperationKind::Rebase => GitCommand::new(["rebase", "--skip"])
                .comment(format!("leaves {commit} out and goes on with the next one")),
            OperationKind::CherryPick => {
                GitCommand::new(["cherry-pick", "--skip"]).comment(format!("leaves {commit} out"))
            }
            OperationKind::Am => {
                GitCommand::new(["am", "--skip"]).comment("leaves this patch out and goes on with the next one")
            }
            _ => {
                return Err(Error::Git(
                    "only a rebase, cherry-pick or git am can skip a commit".into(),
                ));
            }
        }];
        if op.kind == OperationKind::Rebase {
            commands.extend(self.return_after(false));
        }
        commands.extend(self.fix_rest_after_skip(op.kind));
        Ok(commands)
    }

    pub(crate) fn plan_take_file(&self, path: &str, side: ConflictSide, expected: &str) -> Result<Vec<GitCommand>> {
        if self.conflict_version(path)? != expected {
            return Err(Error::Git(format!("{path} changed since it was shown; open it again")));
        }
        let op = self.current_operation()?;
        let [_, ours, theirs] = conflict_entries(&self.local(), path)?;
        let (exists, flag, label) = match side {
            ConflictSide::Ours => (ours.is_some(), "--ours", op.ours_label),
            ConflictSide::Theirs => (theirs.is_some(), "--theirs", op.theirs_label),
        };
        Ok(if exists {
            vec![
                GitCommand::new(["checkout", flag, "--", &literal(path)])
                    .comment(format!("{flag}: the whole file as it is on {label}")),
                GitCommand::new(["add", "--", &literal(path)]).comment("marks it resolved"),
            ]
        } else {
            vec![
                GitCommand::new(["rm", "--quiet", "--", &literal(path)])
                    .comment(format!("{label} deleted the file, so it goes")),
            ]
        })
    }

    fn check_conflict_index(&self, path: &str, ids: &str, expected: Option<&str>) -> Result<()> {
        if ids.is_empty() {
            return Err(Error::Git(format!("{path} has no conflicts")));
        }
        if expected.is_some_and(|expected| expected.split_once("\nworktree:").is_none_or(|(index, _)| index != ids)) {
            return Err(Error::Git(format!("{path} changed since it was shown; open it again")));
        }
        Ok(())
    }

    fn conflict_snapshot<T>(
        &self,
        path: &str,
        read_worktree: impl FnOnce() -> Result<T>,
    ) -> Result<(T, ConflictEntries)> {
        // An external Git command can replace the index while the worktree is being hashed.
        let disk = read_worktree()?;
        let entries = conflict_entries(&self.local(), path)?;
        Ok((disk, entries))
    }

    pub(crate) fn verify_conflict(&self, path: &str, expected: Option<&str>) -> Result<bool> {
        let saved_disk = expected.and_then(|expected| expected.split_once("\nworktree:").map(|(_, disk)| disk));
        let (disk, entries) = self.conflict_snapshot(path, || {
            saved_disk.map(|_| self.conflict_worktree_version(path)).transpose()
        })?;
        let ids = conflict_ids(&entries);
        self.check_conflict_index(path, &ids, expected)?;
        if disk.as_deref() != saved_disk {
            return Err(Error::Git(format!("{path} changed since it was shown; open it again")));
        }
        Ok(conflict_link(&entries))
    }

    /// An opaque version kept with decisions and drafts. Metadata alone misses same-size edits.
    pub(crate) fn conflict_version(&self, path: &str) -> Result<String> {
        let (disk, entries) = self.conflict_snapshot(path, || self.conflict_worktree_version(path))?;
        let ids = conflict_ids(&entries);
        Ok(format!("{ids}\nworktree:{disk}"))
    }

    fn conflict_worktree_version(&self, path: &str) -> Result<String> {
        let file = self.workdir().join(path);
        let disk = match std::fs::symlink_metadata(&file) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => "missing".to_owned(),
            Err(err) => return Err(Error::Git(format!("could not read {path}: {err}"))),
            Ok(meta) if meta.is_file() => {
                use std::io::Read;
                let mut opened = std::fs::File::open(&file).map_err(Error::git)?;
                let before = opened.metadata().map_err(Error::git)?;
                if !before.is_file() {
                    return Err(Error::Git(format!("{path} changed while it was read")));
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    if (meta.dev(), meta.ino()) != (before.dev(), before.ino()) {
                        return Err(Error::Git(format!("{path} changed while it was read")));
                    }
                }
                let mut hash = gix::hash::hasher(self.local().object_hash());
                let mut buffer = [0; 64 * 1024];
                loop {
                    let n = opened.read(&mut buffer).map_err(Error::git)?;
                    if n == 0 {
                        break;
                    }
                    hash.update(&buffer[..n]);
                }
                let after = opened.metadata().map_err(Error::git)?;
                if (before.len(), before.modified().ok()) != (after.len(), after.modified().ok()) {
                    return Err(Error::Git(format!("{path} changed while it was read")));
                }
                hash.try_finalize().map_err(Error::git)?.to_hex().to_string()
            }
            Ok(meta) if meta.is_symlink() => format!("link:{:?}", std::fs::read_link(&file).map_err(Error::git)?),
            Ok(_) => "not-file".to_owned(),
        };
        Ok(disk)
    }

    /// Merge three versions with `git merge-file`, the way git marks conflicts in the file.
    fn merge_blobs(&self, ours: &[u8], base: &[u8], theirs: &[u8]) -> Result<Vec<RawChunk>> {
        // A new folder of its own with a random name, deleted after: never one made beforehand.
        let dir = crate::cli::private_temp_folder("oxbow-merge-").map_err(|err| Error::Git(err.to_string()))?;
        let size = marker_size(&[ours, base, theirs]);
        let mut files = Vec::new();
        for (name, data) in [("ours", ours), ("base", base), ("theirs", theirs)] {
            let file = dir.path().join(name);
            crate::cli::write_private(&file, data).map_err(|err| Error::Git(err.to_string()))?;
            files.push(file.display().to_string());
        }
        let out = self.spawn(
            &GitCommand::new([
                "merge-file".to_owned(),
                "-p".to_owned(),
                "--diff3".to_owned(),
                format!("--marker-size={size}"),
                files[0].clone(),
                files[1].clone(),
                files[2].clone(),
            ]),
            None,
        )?;
        // The exit code is the number of conflicts; only a negative one is an error.
        if out.status.code().is_none_or(|code| !(0..=127).contains(&code)) {
            return Err(Error::Git(String::from_utf8_lossy(&out.stderr).trim().to_owned()));
        }
        parse_merged(&out.stdout, size)
            .ok_or_else(|| Error::Git("could not tell the conflicts in the merged file apart".into()))
    }
}

fn conflict_entries(repo: &gix::Repository, path: &str) -> Result<ConflictEntries> {
    let index = repo.open_index().map_err(Error::git)?;
    let mut entries = [None; 3];
    if let Some(range) = index.entry_range(path.as_bytes().as_bstr()) {
        for entry in &index.entries()[range] {
            if let Some(stage) = (entry.stage_raw() as usize).checked_sub(1) {
                entries[stage] = Some((entry.mode, entry.id));
            }
        }
    }
    Ok(entries)
}

fn conflict_ids(entries: &ConflictEntries) -> String {
    entries
        .iter()
        .enumerate()
        .filter_map(|(stage, entry)| entry.map(|(mode, id)| format!("{}:{:o}:{id}", stage + 1, mode.bits())))
        .collect::<Vec<_>>()
        .join(" ")
}

fn conflict_link(entries: &ConflictEntries) -> bool {
    use gix::index::entry::Mode;
    entries
        .iter()
        .flatten()
        .any(|(mode, _)| !matches!(*mode, Mode::FILE | Mode::FILE_EXECUTABLE))
}

fn conflict_blobs(repo: &gix::Repository, entries: &ConflictEntries, load: [bool; 3]) -> Result<ConflictBlobs> {
    let mut blobs = [None, None, None];
    for (stage, entry) in entries.iter().enumerate() {
        if let Some((_, id)) = entry.filter(|_| load[stage]) {
            blobs[stage] = Some(repo.find_object(id).map_err(Error::git)?.detach().data);
        }
    }
    Ok(blobs)
}

fn small_conflict_chunks(chunks: &[Chunk]) -> bool {
    const LIMIT: usize = 2 * 1024 * 1024;
    let mut bytes = std::mem::size_of_val(chunks);
    if bytes > LIMIT {
        return false;
    }
    for chunk in chunks {
        let lines = match chunk {
            Chunk::Same { lines } => [lines.as_slice(), &[], &[]],
            Chunk::Conflict { ours, base, theirs } => [ours.as_slice(), base.as_slice(), theirs.as_slice()],
        };
        for line in lines.into_iter().flatten() {
            bytes += std::mem::size_of::<String>() + line.len();
            if bytes > LIMIT {
                return false;
            }
        }
    }
    true
}

/// FileMerge comes with Xcode and its command line tools; `/usr/bin/opendiff` is there either
/// way, as a stub that offers to install them.
fn has_filemerge() -> bool {
    std::process::Command::new("xcrun")
        .args(["--find", "opendiff"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

/// How a merge tool calls itself, for the button.
fn tool_label(name: &str) -> String {
    match name {
        "opendiff" => "FileMerge",
        "vscode" => "VS Code",
        "smerge" => "Sublime Merge",
        "bc" | "bc3" | "bc4" => "Beyond Compare",
        "kdiff3" => "KDiff3",
        "meld" => "Meld",
        "p4merge" => "P4Merge",
        "araxis" => "Araxis Merge",
        "tortoisemerge" => "TortoiseMerge",
        "winmerge" => "WinMerge",
        "codecompare" => "Code Compare",
        "deltawalker" => "DeltaWalker",
        "diffmerge" => "DiffMerge",
        "ecmerge" => "ECMerge",
        "examdiff" => "ExamDiff",
        "guiffy" => "Guiffy",
        "gvimdiff" => "gVim",
        "tkdiff" => "TkDiff",
        "xxdiff" => "xxdiff",
        other => other,
    }
    .to_owned()
}

fn short(sha: &str) -> String {
    sha.chars().take(7).collect()
}

/// `command` ended with `code`, which says neither yes nor no: what git said, as an error.
fn failed(command: &GitCommand, code: Option<i32>, out: &std::process::Output) -> Error {
    command.failure(code, &out.stdout, &out.stderr)
}

/// A commit message without git's `#` comment lines.
fn strip_comments(message: &str) -> String {
    message
        .lines()
        .filter(|l| !l.starts_with('#'))
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_owned()
}

/// The message for finishing a squash merge. Git's own `SQUASH_MSG` lists every commit with its
/// author and date; one commit keeps its message, several get a summary line each.
fn squash_message(text: &str) -> String {
    if !text.starts_with("Squashed commit of the following:") {
        return strip_comments(text);
    }
    let mut messages: Vec<Vec<&str>> = Vec::new();
    for line in text.lines() {
        if line.starts_with("commit ") {
            messages.push(Vec::new());
        } else if let (Some(message), Some(body)) = (messages.last_mut(), line.strip_prefix("    ")) {
            message.push(body);
        }
    }
    match messages.as_slice() {
        [one] => one.join("\n").trim().to_owned(),
        many => {
            let summaries: Vec<String> = many
                .iter()
                .rev()
                .filter_map(|m| m.first())
                .map(|s| format!("- {s}"))
                .collect();
            format!("Squash {} commits\n\n{}", many.len(), summaries.join("\n"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conflict_snapshot_rejects_an_index_change_during_the_worktree_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = "conflict.txt";
        crate::cli::run_in(dir.path(), &GitCommand::new(["init", "-q"]), None).unwrap();
        std::fs::write(dir.path().join(path), "working result\n").unwrap();
        let repo = Repo::open(dir.path()).unwrap();
        let blob = repo.run(&GitCommand::new(["hash-object", "-w", path])).unwrap();
        let stages = format!("100644 {} 2\t{path}\n", blob.stdout.trim());
        repo.run_with_input(
            &GitCommand::new(["update-index", "--index-info"]),
            Some(stages.as_bytes()),
        )
        .unwrap();
        let shown = repo.conflict_version(path).unwrap();

        let (disk, entries) = repo
            .conflict_snapshot(path, || {
                let disk = repo.conflict_worktree_version(path)?;
                repo.run(&GitCommand::new(["add", "--", path]))?;
                Ok(disk)
            })
            .unwrap();
        std::fs::write(dir.path().join(path), "later change").unwrap();
        assert_eq!(
            repo.staged_conflict_text(path).unwrap().as_deref(),
            Some("working result\n")
        );
        assert_eq!(disk, shown.split_once("\nworktree:").unwrap().1);
        assert!(
            repo.check_conflict_index(path, &conflict_ids(&entries), Some(&shown))
                .is_err()
        );
    }

    #[test]
    fn conflict_source_maps_merged_lines_to_their_own_stage() {
        let chunks = [
            Chunk::Same {
                lines: vec!["/*".into(), "from the other branch".into()],
            },
            Chunk::Conflict {
                ours: vec!["still a comment".into()],
                base: vec![],
                theirs: vec!["const x = 1;".into()],
            },
            Chunk::Same {
                lines: vec!["*/".into()],
            },
        ];
        let stage = conflict_source(b"/*\r\r\nstill a comment\n*/\r", &chunks, 1).unwrap();
        assert_eq!(stage.text, "/*\nstill a comment\n*/\n");
        assert_eq!(stage.lines, [1, 0, 2, 3]);
    }

    #[test]
    fn squash_messages_become_one_message() {
        let one = "Squashed commit of the following:\n\ncommit abc\nAuthor: A <a@b>\nDate:   now\n\n    Add login\n    \n    With a body\n";
        assert_eq!(squash_message(one), "Add login\n\nWith a body");
        let two = "Squashed commit of the following:\n\ncommit b\nAuthor: A\n\n    Second\n\ncommit a\nAuthor: A\n\n    First\n";
        assert_eq!(squash_message(two), "Squash 2 commits\n\n- First\n- Second");
        assert_eq!(squash_message("Ship it\n# Conflicts:\n#\tf\n"), "Ship it");
    }
}
