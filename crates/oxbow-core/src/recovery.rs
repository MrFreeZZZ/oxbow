//! Manual recovery. Inspect objects without checking anything out or writing lost-found.
use gix::bstr::ByteSlice;
use serde::Serialize;
use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};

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

fn blob_header(repo: &gix::Repository, id: &str) -> Result<(gix::ObjectId, u64)> {
    check_stop()?;
    let oid = gix::ObjectId::from_hex(id.as_bytes()).map_err(Error::git)?;
    if oid.kind() != repo.object_hash() {
        return Err(Error::Git("Incompatible object format.".into()));
    }
    let header = repo.find_header(oid).map_err(Error::git)?;
    if header.kind() != gix::object::Kind::Blob {
        return Err(Error::Git("Only file contents can be previewed or saved.".into()));
    }
    Ok((oid, header.size()))
}

fn has_git_component(path: &Path) -> bool {
    path.iter()
        .any(|part| part.as_encoded_bytes().eq_ignore_ascii_case(b".git"))
}

impl Repo {
    // Match fsck and cat-file --no-replace-objects, including size and preview.
    fn recovery_objects(&self) -> gix::Repository {
        let mut repo = self.local();
        repo.objects.ignore_replacements = true;
        repo
    }

    pub fn lost_file_text(&self, id: &str) -> Result<Option<String>> {
        let repo = self.recovery_objects();
        let (oid, size) = blob_header(&repo, id)?;
        if size > crate::browse::MAX_TEXT {
            return Ok(None);
        }
        let blob = repo.find_blob(oid).map_err(Error::git)?;
        check_stop()?;
        if crate::commit::is_binary(&blob.data) {
            return Ok(None);
        }
        Ok(std::str::from_utf8(&blob.data).ok().map(str::to_owned))
    }

    fn export_path(&self, path: &Path) -> Result<PathBuf> {
        let invalid = || Error::Git("Choose a regular file outside Git’s metadata directory.".into());
        if !path.is_absolute() || has_git_component(path) {
            return Err(invalid());
        }
        let name = path.file_name().ok_or_else(invalid)?;
        let folder = path.parent().ok_or_else(invalid)?.canonicalize().map_err(Error::git)?;
        let target = folder.join(name);
        if has_git_component(&target)
            || target.starts_with(self.common_dir().canonicalize().map_err(Error::git)?)
            || target.starts_with(self.git_dir().canonicalize().map_err(Error::git)?)
        {
            return Err(invalid());
        }
        match target.symlink_metadata() {
            Ok(meta) if meta.is_file() => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Ok(_) => return Err(invalid()),
            Err(err) => return Err(Error::git(err)),
        }
        Ok(target)
    }

    pub fn save_lost_file(&self, id: &str, to: &Path) -> Result<()> {
        let (oid, size) = blob_header(&self.recovery_objects(), id)?;
        let target = self.export_path(to)?;
        let mut temp = tempfile::NamedTempFile::new_in(target.parent().unwrap()).map_err(Error::git)?;
        let mut written = 0;
        self.read_stdout(
            &GitCommand::new(["--no-replace-objects", "cat-file", "blob", &oid.to_string()]),
            None,
            |bytes| {
                temp.write_all(bytes).map_err(Error::git)?;
                written += bytes.len() as u64;
                Ok(())
            },
        )?;
        if written != size {
            return Err(Error::Git("Git returned incomplete file contents.".into()));
        }
        check_stop()?;
        temp.persist(&target).map_err(|err| Error::git(err.error))?;
        Ok(())
    }

    pub(crate) fn check_recovered_stash(&self, id: &str) -> Result<()> {
        if self.stashes()?.iter().any(|s| s.id.eq_ignore_ascii_case(id)) {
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
        let logged = self.logged_ids()?;
        let mut hidden = HashSet::new();
        let repo = self.recovery_objects();
        let mut hide = |oid: gix::ObjectId| {
            if let Ok(commit) = repo.find_commit(oid) {
                hidden.extend(commit.parent_ids().skip(1).map(|p| p.to_string()));
            }
            hidden.insert(oid.to_string());
        };
        // A damaged stash ref or log must not hide unrelated recoverable objects.
        if self.uses_reftable() {
            let stashes = match self.stashes() {
                Err(Error::Cancelled) => return Err(Error::Cancelled),
                result => result.unwrap_or_default(),
            };
            for stash in stashes {
                check_stop()?;
                hide(gix::ObjectId::from_hex(stash.id.as_bytes()).map_err(Error::git)?);
            }
        } else if let Ok(Some(reference)) = repo.try_find_reference("refs/stash")
            && let Ok(Some(lines)) = reference.log_iter().all()
        {
            for line in lines.flatten() {
                check_stop()?;
                hide(line.new_oid());
            }
        }
        progress("Checking the Git object database…");
        let mut files = HashSet::new();
        let mut commits = Vec::new();
        let mut output = false;
        let scan = self.read_records(
            &GitCommand::new(["fsck", "--no-reflogs", "--unreachable", "--no-progress"])
                .env("LC_ALL", "C")
                .waits_for_user(),
            None,
            |line| {
                output |= !line.is_empty();
                if let Some(id) = line.strip_prefix("unreachable blob ").filter(|s| crate::cli::is_oid(s)) {
                    files.insert(id.to_owned());
                } else if let Some(id) = line
                    .strip_prefix("unreachable commit ")
                    .filter(|s| crate::cli::is_oid(s))
                {
                    commits.push(id.to_owned());
                }
            },
        );
        // fsck can report unrelated corruption alongside perfectly readable objects.
        if let Err(err) = scan
            && !(output && matches!(err, Error::Command { .. }))
        {
            return Err(err);
        }
        let mut result = Recovery::default();
        // Keep versions with a safer route back out of the list of anonymous blobs.
        if !files.is_empty() {
            progress("Checking file contents…");
            let kept = self.read_records(
                &GitCommand::new([
                    "rev-list",
                    "--objects",
                    "--no-object-names",
                    "--reflog",
                    "--not",
                    "--all",
                    "--",
                ]),
                None,
                |id| {
                    files.remove(id);
                },
            );
            // A broken ref can also interrupt the exclusion walk. Extra candidates
            // are preferable to discarding the readable objects found by fsck.
            if let Err(err) = kept
                && !matches!(err, Error::Command { .. })
            {
                return Err(err);
            }
            for id in files {
                check_stop()?;
                if let Ok((_, size)) = blob_header(&repo, &id) {
                    result.files.push(LostFile { id, size });
                }
            }
            result
                .files
                .sort_by(|a, b| b.size.cmp(&a.size).then_with(|| a.id.cmp(&b.id)));
        }
        progress("Checking commits and stash snapshots…");
        for id in &commits {
            check_stop()?;
            if hidden.contains(id) {
                continue;
            }
            let Ok(commit) = find_commit(&repo, id) else { continue };
            // Visiting a stash in detached HEAD records it in the reflog. That
            // entry cannot put it back in the stash list, so keep the candidate.
            let parents: Vec<_> = commit.parent_ids().map(|p| p.to_string()).collect();
            let stash = stash_shape(&repo, &parents);
            if !stash && (logged.contains(&commit.id) || crate::stack::is_dry_commit(&commit)) {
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
                let Ok(tree) = commit.tree() else { continue };
                if tree.find_entry("before-worktree").is_some() && tree.find_entry("after-worktree").is_some() {
                    continue;
                }
            }
            if stash {
                hidden.extend(parents.iter().skip(1).cloned());
            }
            let (Ok(author), Ok(time)) = (commit.author(), commit.time()) else {
                continue;
            };
            let entry = ReflogEntry {
                id: id.to_owned(),
                source: "Object database".into(),
                remote: false,
                selector: id[..7].to_owned(),
                time: time.seconds,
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
        check_stop()?;
        Ok(result)
    }
}
