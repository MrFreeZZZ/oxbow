//! A comparison reads the actual index blobs. History also needs a commit whose
//! tree contains exactly that blob, including the path before a rename.
use super::{
    ConflictSide, MAX_CONFLICT_CODE_BYTES, MAX_CONFLICT_CODE_LINES, Pick, Resolution, conflict_entries, conflict_ids,
    conflict_link,
};
use crate::cli::GitCommand;
use crate::commit::{DiffContext, Hunk, diff_text_within};
use crate::error::{Error, Result};
use crate::remote::{CommitBrief, parse_briefs};
use crate::repo::Repo;
use std::sync::atomic::AtomicBool;

#[derive(Debug, serde::Serialize)]
pub struct ConflictRevision {
    pub rev: String,
    pub path: String,
}

#[derive(Debug, serde::Serialize)]
pub struct ConflictHistory {
    pub entries: Vec<(CommitBrief, Vec<Hunk>)>,
    pub more: bool,
}

/// An empty file and a deletion have the same lines but different index entries.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictDiff {
    pub before_exists: bool,
    pub after_exists: bool,
    pub hunks: Vec<Hunk>,
}

enum CompareWith<'a> {
    Side(ConflictSide),
    Draft(&'a [Resolution], Option<&'a str>),
}

impl Repo {
    pub fn conflict_revisions(&self, path: &str, expected: &str) -> Result<[Option<ConflictRevision>; 3]> {
        let repo = self.local();
        let entries = conflict_entries(&repo, path)?;
        self.check_conflict_index(path, &conflict_ids(&entries), Some(expected))?;
        let dir = self.git_dir();
        let here = self.commit_id("HEAD").ok();
        let incoming = self
            .theirs_rev()
            .or_else(|| {
                // A patch may have been mailed from another repository.
                let state = dir.join("rebase-apply");
                if !state.join("applying").exists() {
                    return None;
                }
                let n = std::fs::read_to_string(state.join("next"))
                    .ok()?
                    .trim()
                    .parse::<usize>()
                    .ok()?;
                crate::patches::mail_id(&std::fs::read(state.join(format!("{n:04}"))).ok()?)
            })
            .and_then(|rev| self.commit_id(&rev).ok());
        let base = incoming.as_deref().and_then(|rev| {
            if dir.join("REVERT_HEAD").exists() {
                self.commit_id("REVERT_HEAD").ok()
            } else if ["CHERRY_PICK_HEAD", "REBASE_HEAD", "rebase-apply/applying"]
                .iter()
                .any(|name| dir.join(name).exists())
                || self.pending_apply().is_some()
            {
                self.commit_id(&format!("{rev}^")).ok()
            } else {
                let out = self
                    .run(&GitCommand::new(["merge-base", "--all", here.as_deref()?, rev]))
                    .ok()?;
                let mut ids = out.stdout.lines();
                let id = ids.next()?;
                ids.next().is_none().then(|| id.to_owned())
            }
        });
        let rename = self.renamed_into(path);
        let revisions = [base, here, incoming];
        let result = std::array::from_fn(|i| {
            let rev = revisions[i].as_ref()?;
            let (_, id) = entries[i]?;
            let old = rename.as_ref().filter(|r| {
                i == 0 || (i == 1 && r.side == ConflictSide::Theirs) || (i == 2 && r.side == ConflictSide::Ours)
            });
            let name = old.map_or(path, |r| r.from.as_str());
            let (blob, _) = crate::browse::blob_of(&repo, rev, name).ok()?;
            (blob == id).then(|| ConflictRevision {
                rev: rev.clone(),
                path: name.to_owned(),
            })
        });
        self.verify_conflict(path, Some(expected))?;
        Ok(result)
    }

    pub fn conflict_comparison(&self, path: &str, expected: &str, side: ConflictSide) -> Result<ConflictDiff> {
        self.compare_conflict(path, expected, None, CompareWith::Side(side))
    }

    /// Compare a stage (None means Base) with the same bytes Save and Stage would write.
    pub fn conflict_review(
        &self,
        path: &str,
        expected: &str,
        side: Option<ConflictSide>,
        picks: &[Resolution],
        text: Option<&str>,
    ) -> Result<ConflictDiff> {
        self.compare_conflict(path, expected, side, CompareWith::Draft(picks, text))
    }

    fn compare_conflict(
        &self,
        path: &str,
        expected: &str,
        source: Option<ConflictSide>,
        destination: CompareWith<'_>,
    ) -> Result<ConflictDiff> {
        let repo = self.local();
        let entries = conflict_entries(&repo, path)?;
        self.check_conflict_index(path, &conflict_ids(&entries), Some(expected))?;
        if (source.is_none() && entries[0].is_none()) || conflict_link(&entries) {
            return Err(Error::Git("No common ancestor text for this file".into()));
        }
        let large = || Error::Git("This file is too large to compare here".into());
        let validate = |text: String| -> Result<String> {
            if text.contains('\0') {
                return Err(Error::Git("Cannot compare binary files here".into()));
            }
            if text.len() > MAX_CONFLICT_CODE_BYTES
                || text.lines().take(MAX_CONFLICT_CODE_LINES + 1).count() > MAX_CONFLICT_CODE_LINES
            {
                return Err(large());
            }
            Ok(text)
        };
        let load = |side: Option<ConflictSide>| -> Result<Option<String>> {
            let i = match side {
                None => 0,
                Some(ConflictSide::Ours) => 1,
                Some(ConflictSide::Theirs) => 2,
            };
            let Some((_, id)) = entries[i] else {
                return Ok(None);
            };
            if repo.find_header(id).map_err(Error::git)?.size() > MAX_CONFLICT_CODE_BYTES as u64 {
                return Err(large());
            }
            let bytes = repo.find_object(id).map_err(Error::git)?.detach().data;
            validate(String::from_utf8(bytes).map_err(Error::git)?).map(Some)
        };
        let before = load(source)?;
        let after = match destination {
            CompareWith::Side(side) => load(Some(side))?,
            CompareWith::Draft(picks, text) => {
                self.verify_conflict(path, Some(expected))?;
                if text.is_some_and(|value| value.len() > MAX_CONFLICT_CODE_BYTES) {
                    return Err(large());
                }
                if entries[1].is_none() || entries[2].is_none() {
                    // A modify/delete choice takes the entire stage, including its absence.
                    match (picks, text) {
                        ([Resolution::Pick(Pick::Ours)], None) => load(Some(ConflictSide::Ours))?,
                        ([Resolution::Pick(Pick::Theirs)], None) => load(Some(ConflictSide::Theirs))?,
                        ([Resolution::Pick(Pick::Base)], None) => load(None)?,
                        ([], Some(value)) => Some(validate(value.to_owned())?),
                        _ => return Err(Error::Git("Choose a version to review".into())),
                    }
                } else if let Some(value) = text
                    && picks.is_empty()
                    && std::fs::read(self.workdir().join(path)).is_ok_and(|bytes| bytes == value.as_bytes())
                {
                    // An untouched external result is staged verbatim, even with mixed endings.
                    Some(validate(value.to_owned())?)
                } else {
                    let bytes = self.resolved_text(path, picks, text)?;
                    Some(validate(String::from_utf8(bytes).map_err(Error::git)?)?)
                }
            }
        };
        let hunks = diff_text_within(
            before.as_deref().unwrap_or_default(),
            after.as_deref().unwrap_or_default(),
            DiffContext::WholeFile,
            true,
            false,
            MAX_CONFLICT_CODE_LINES * 2,
        )
        .map_err(|_| large())?;
        self.verify_conflict(path, Some(expected))?;
        Ok(ConflictDiff {
            before_exists: before.is_some(),
            after_exists: after.is_some(),
            hunks,
        })
    }

    /// Keep the patch from -L with the commit. This follows the range across
    /// moves and renames without diffing unrelated changes in the same commit.
    pub fn conflict_history(
        &self,
        path: &str,
        rev: &str,
        start: u32,
        end: u32,
        cancel: &AtomicBool,
    ) -> Result<ConflictHistory> {
        let rev = self.commit_id(rev)?;
        if start == 0 || end < start {
            return Err(Error::Git("Invalid line range".into()));
        }
        let command = GitCommand::new([
            "log",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--max-count=101",
            "--format=%x00%n%H%x00%s%x00%an%x00%ct",
            &format!("-L{start},{end}:{path}"),
            &rev,
        ])
        .env("GIT_LITERAL_PATHSPECS", "1");
        let out = self.spawn_cancellable_within(&command, MAX_CONFLICT_CODE_BYTES, cancel)?;
        if !out.success && !out.cut {
            return Err(Error::Command {
                command: command.display(),
                code: out.code,
                output: String::from_utf8_lossy(&out.stderr).into_owned(),
            });
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let mut records = text.split("\0\n").skip(1).peekable();
        let mut entries = Vec::new();
        let mut more = out.cut;
        let mut remaining = MAX_CONFLICT_CODE_LINES;
        while let Some(record) = records.next() {
            if entries.len() == 100 || (out.cut && records.peek().is_none()) {
                more = true;
                break;
            }
            let Some((head, patch)) = record.split_once('\n') else {
                continue;
            };
            let Some(commit) = parse_briefs(head).pop() else {
                continue;
            };
            let Some(hunks) = crate::worktree::history_hunks(patch, remaining) else {
                more = true;
                break;
            };
            remaining -= hunks.iter().map(|h| h.lines.len()).sum::<usize>();
            entries.push((commit, hunks));
        }
        Ok(ConflictHistory { entries, more })
    }
}
