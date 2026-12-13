//! Manual recovery. Inspect objects without checking anything out or writing lost-found.
use gix::bstr::ByteSlice;
use serde::Serialize;
use std::collections::HashSet;

use crate::cli::{GitCommand, check_stop};
use crate::commit::find_commit;
use crate::{Error, ReflogEntry, Repo, Result};

#[derive(Default, Serialize)]
pub struct Recovery {
    pub commits: Vec<ReflogEntry>,
    pub stashes: Vec<ReflogEntry>,
    pub files: Vec<LostFile>,
}

#[derive(Serialize)]
pub struct LostFile {
    pub id: String,
    pub size: u64,
}

/// A stash's second parent is an index snapshot based on its first. Ordinary merges can
/// have the same topology, so also check the index message and any untracked root.
pub(crate) fn stash_shape(repo: &gix::Repository, parents: &[String]) -> bool {
    if !(2..=3).contains(&parents.len()) {
        return false;
    }
    let Ok(index) = find_commit(repo, &parents[1]) else {
        return false;
    };
    if !index.parent_ids().map(|p| p.to_string()).eq([parents[0].clone()])
        || !index.message_raw_sloppy().starts_with(b"index on ")
    {
        return false;
    }
    parents.get(2).is_none_or(|id| {
        find_commit(repo, id).is_ok_and(|untracked| {
            untracked.parent_ids().next().is_none()
                && untracked.message_raw_sloppy().starts_with(b"untracked files on ")
        })
    })
}

impl Repo {
    pub fn lost_file_text(&self, id: &str) -> Result<Option<String>> {
        let repo = self.local();
        let oid = gix::ObjectId::from_hex(id.as_bytes()).map_err(Error::git)?;
        if repo.find_header(oid).map_err(Error::git)?.size() > crate::browse::MAX_TEXT {
            return Ok(None);
        }
        let blob = repo.find_blob(oid).map_err(Error::git)?;
        if crate::commit::is_binary(&blob.data) {
            return Ok(None);
        }
        Ok(std::str::from_utf8(&blob.data).ok().map(str::to_owned))
    }

    pub fn save_lost_file(&self, id: &str, to: &std::path::Path) -> Result<()> {
        let oid = gix::ObjectId::from_hex(id.as_bytes()).map_err(Error::git)?;
        let repo = self.local();
        let blob = repo.find_blob(oid).map_err(Error::git)?;
        std::fs::write(to, &blob.data).map_err(Error::git)
    }

    pub(crate) fn check_recovered_stash(&self, id: &str) -> Result<()> {
        if self.stashes()?.iter().any(|s| s.id == id) {
            return Err(Error::Git("This stash is already in Stashes.".into()));
        }
        let repo = self.local();
        let commit = find_commit(&repo, id)?;
        let parents = commit.parent_ids().map(|p| p.to_string()).collect::<Vec<_>>();
        if !stash_shape(&repo, &parents) {
            return Err(Error::Git("This object does not look like a stash.".into()));
        }
        Ok(())
    }

    pub fn recovery_scan(&self, mut progress: impl FnMut(&str)) -> Result<Recovery> {
        check_stop()?;
        progress("Reading local logs…");
        let logged: HashSet<_> = self.reflog_entries()?.into_iter().map(|e| e.id).collect();
        let mut hidden = HashSet::new();
        let repo = self.local();
        for stash in self.stashes()? {
            hidden.extend(
                find_commit(&repo, &stash.id)?
                    .parent_ids()
                    .skip(1)
                    .map(|p| p.to_string()),
            );
            hidden.insert(stash.id);
        }
        progress("Checking the Git object database…");
        let out = self.run(
            &GitCommand::new(["fsck", "--no-reflogs", "--unreachable", "--no-progress"])
                .env("LC_ALL", "C")
                .waits_for_user(),
        )?;
        let mut result = Recovery::default();
        // The operation log and reflogs retain many versions that already have a
        // safer route back. Keep those out of the list of anonymous blobs.
        let mut files: HashSet<_> = out
            .stdout
            .lines()
            .filter_map(|line| line.strip_prefix("unreachable blob "))
            .collect();
        if !files.is_empty() {
            progress("Checking file contents…");
            let kept = self.run(&GitCommand::new([
                "rev-list",
                "--objects",
                "--no-object-names",
                "--reflog",
                "--not",
                "--all",
                "--",
            ]))?;
            for id in kept.stdout.lines() {
                files.remove(id);
            }
            for id in files {
                check_stop()?;
                let oid = gix::ObjectId::from_hex(id.as_bytes()).map_err(Error::git)?;
                result.files.push(LostFile {
                    id: id.into(),
                    size: repo.find_header(oid).map_err(Error::git)?.size(),
                });
            }
            result
                .files
                .sort_by(|a, b| b.size.cmp(&a.size).then_with(|| a.id.cmp(&b.id)));
        }
        progress("Checking commits and stash snapshots…");
        for line in out.stdout.lines() {
            check_stop()?;
            let Some(id) = line.strip_prefix("unreachable commit ") else {
                continue;
            };
            if hidden.contains(id) {
                continue;
            }
            let commit = find_commit(&repo, id)?;
            // Visiting a stash in detached HEAD records it in the reflog. That
            // entry cannot put it back in the stash list, so keep the candidate.
            let parents: Vec<_> = commit.parent_ids().map(|p| p.to_string()).collect();
            let stash = stash_shape(&repo, &parents);
            if !stash && (logged.contains(id) || crate::stack::is_dry_commit(&commit)) {
                continue;
            }
            let summary = commit
                .message_raw_sloppy()
                .to_str_lossy()
                .lines()
                .next()
                .unwrap_or_default()
                .trim()
                .to_owned();
            // The log ref can expire before an old step's tree is pruned.
            if summary.starts_with("Oxbow: ") {
                let tree = commit.tree().map_err(Error::git)?;
                if tree.find_entry("before-worktree").is_some() && tree.find_entry("after-worktree").is_some() {
                    continue;
                }
            }
            if stash {
                hidden.extend(parents.iter().skip(1).cloned());
            }
            let author = commit.author().map_err(Error::git)?;
            let entry = ReflogEntry {
                id: id.to_owned(),
                source: "Object database".into(),
                remote: false,
                selector: id[..7].to_owned(),
                time: commit.time().map_err(Error::git)?.seconds,
                kind: if stash { "stash" } else { "commit" }.into(),
                message: if stash { "Possible stash" } else { "Unreachable commit" }.into(),
                summary,
                author_name: author.name.to_str_lossy().into_owned(),
                author_email: author.email.to_str_lossy().into_owned(),
                parents,
                lost: true,
                lost_count: 1,
                within: None,
                expires: None,
            };
            if stash {
                result.stashes.push(entry);
            } else {
                result.commits.push(entry);
            }
        }
        result.commits.retain(|e| !hidden.contains(&e.id));
        for group in [&mut result.commits, &mut result.stashes] {
            group.sort_by_key(|e| std::cmp::Reverse(e.time));
        }
        Ok(result)
    }
}
