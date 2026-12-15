//! Remove a change from each saved snapshot independently. Reading the current
//! checkout, or rebuilding from a patch, would lose the saved staging boundary.
use std::collections::BTreeSet;
use std::fmt::Write;

use crate::cli::GitCommand;
use crate::commit::{FileStatus, find_commit};
use crate::error::{Error, Result};
use crate::repo::Repo;
use gix::bstr::{BStr, ByteSlice};

impl Repo {
    pub(crate) fn plan_remove_stash_files(
        &self,
        index: usize,
        id: &str,
        paths: &[String],
        preview: bool,
    ) -> Result<Vec<GitCommand>> {
        let records = self.stash_records()?;
        if records.get(index).is_none_or(|entry| entry.id != id) {
            return Err(Error::Changed("The stash list changed. Reload and try again.".into()));
        }
        let selection = self.checked_stash_selection(id, Some(paths))?;
        if selection.has_submodule {
            return Err(Error::Git("Cannot remove a submodule from a stash.".into()));
        }
        let requested: BTreeSet<_> = paths.iter().collect();
        if requested.len() != paths.len() || requested.len() >= selection.files.len() {
            return Err(Error::Git(
                "Select a subset of files, or use Drop Stash to remove the entire stash.".into(),
            ));
        }
        // An untracked replacement at a rename's old path has a separate
        // checkbox. Restoring the original there would collide with it.
        for file in &selection.files {
            if !requested.contains(&file.path)
                && (selection.paths.contains(&file.path)
                    || (file.status == FileStatus::Renamed
                        && file.old_path.as_ref().is_some_and(|p| selection.paths.contains(p))))
            {
                return Err(Error::Git(
                    "Select both the rename and the replacement at its old path.".into(),
                ));
            }
        }
        let [base, staged, extra @ ..] = selection.parents.as_slice() else {
            return Err(Error::Git("This stash has no saved index.".into()));
        };
        let repo = self.local();
        let repo = if preview { repo.with_object_memory() } else { repo };
        if extra.len() > 1
            || !find_commit(&repo, staged)?
                .parent_ids()
                .map(|p| p.to_string())
                .eq([base.clone()])
            || (extra.len() == 1 && find_commit(&repo, &extra[0])?.parent_ids().next().is_some())
        {
            return Err(Error::Git("Unexpected stash parents.".into()));
        }
        let base_tree = find_commit(&repo, base)?.tree().map_err(Error::git)?;
        let edit = |source: &str, restore: bool| {
            edit_stash_tree(&repo, source, &selection.paths, restore.then_some(&base_tree))
        };
        let mut parents = vec![base.clone()];
        let staged_tree = edit(staged, true)?;
        parents.push(self.rewrite_stash_commit(
            staged,
            &staged_tree.id.to_string(),
            std::slice::from_ref(base),
            preview,
        )?);
        if let Some(third) = extra.first() {
            let untracked = edit(third, false)?;
            if !untracked.data.is_empty() {
                // A restored base file must coexist with the remaining untracked
                // tree. Git checks file/directory collisions only within one index.
                for path in &selection.paths {
                    if !base_tree
                        .lookup_entry_by_path(path)
                        .map_err(Error::git)?
                        .is_some_and(|e| !e.mode().is_tree())
                    {
                        continue;
                    }
                    let file = std::path::Path::new(path);
                    for part in file.ancestors().take_while(|p| !p.as_os_str().is_empty()) {
                        if let Some(entry) = untracked.lookup_entry_by_path(part).map_err(Error::git)?
                            && (part == file || !entry.mode().is_tree())
                        {
                            return Err(Error::Git("Removing these files would conflict with untracked files in the stash. Select both sides of the file/directory change.".into()));
                        }
                    }
                }
                parents.push(self.rewrite_stash_commit(third, &untracked.id.to_string(), &[], preview)?);
            }
        }
        let tree = edit(id, true)?;
        let mut copies = records[..=index].to_vec();
        copies[index].id = self.rewrite_stash_commit(id, &tree.id.to_string(), &parents, preview)?;
        if copies[index].id == id {
            return Err(Error::Git("No changes to remove from this stash.".into()));
        }
        self.replace_stash_entries(&records, &copies)
    }

    // Preserve the original author, timestamps and message byte for byte. The
    // confirmation plan and execution must produce exactly the same object IDs.
    fn rewrite_stash_commit(&self, source: &str, tree: &str, parents: &[String], preview: bool) -> Result<String> {
        let repo = self.local();
        let commit = find_commit(&repo, source)?;
        let mut data = format!("tree {tree}\n");
        for parent in parents {
            writeln!(data, "parent {parent}").unwrap();
        }
        let mut tail = commit.data.as_slice();
        while tail.starts_with(b"tree ") || tail.starts_with(b"parent ") {
            let Some(end) = tail.iter().position(|&b| b == b'\n') else {
                return Err(Error::Git("Invalid stash commit.".into()));
            };
            tail = &tail[end + 1..];
        }
        if !tail.starts_with(b"author ")
            || tail
                .split(|&b| b == b'\n')
                .take_while(|line| !line.is_empty())
                .any(|line| line.starts_with(b"gpgsig"))
        {
            return Err(Error::Git(
                "Cannot rewrite a signed or nonstandard stash commit.".into(),
            ));
        }
        let mut bytes = data.into_bytes();
        bytes.extend_from_slice(tail);
        if preview {
            return Ok(
                gix::objs::compute_hash(repo.object_hash(), gix::object::Kind::Commit, &bytes)
                    .map_err(Error::git)?
                    .to_string(),
            );
        }
        let hash = GitCommand::new(["hash-object", "-t", "commit", "--stdin", "-w"]);
        Ok(self.run_with_input(&hash, Some(&bytes))?.stdout.trim().to_owned())
    }
}

/// Only load subtrees on selected paths. The preview's in-memory object store
/// makes the same validation possible without writing anything to the repository.
fn edit_stash_tree<'a>(
    repo: &'a gix::Repository,
    source: &str,
    allowed: &BTreeSet<String>,
    base: Option<&gix::Tree<'_>>,
) -> Result<gix::Tree<'a>> {
    let old = find_commit(repo, source)?.tree().map_err(Error::git)?;
    let root = old.decode().map_err(Error::git)?.to_owned();
    let mut editor = gix::objs::tree::Editor::new(root, &repo.objects, repo.object_hash());
    for path in allowed {
        editor
            .remove_if_leaf(path.split('/').map(BStr::new))
            .map_err(Error::git)?;
    }
    if let Some(base) = base {
        for path in allowed {
            if let Some(entry) = base.lookup_entry_by_path(path).map_err(Error::git)?
                && !entry.mode().is_tree()
            {
                editor
                    .upsert(path.split('/').map(BStr::new), entry.mode().kind(), entry.object_id())
                    .map_err(Error::git)?;
            }
        }
    }
    let id = editor
        .write(|tree| repo.write_object(tree).map(|id| id.detach()))
        .map_err(Error::git)?;
    let new = repo.find_tree(id).map_err(Error::git)?;
    // Replacing a directory with a file may otherwise silently lose unchecked children.
    let mut options = gix::diff::Options::default();
    options.track_path().track_rewrites(None);
    let diff = repo.diff_tree_to_tree(&old, &new, options).map_err(Error::git)?;
    if diff.iter().any(|change| {
        !change.entry_mode().is_tree() && !change.location().to_str().is_ok_and(|path| allowed.contains(path))
    }) {
        return Err(Error::Git(
            "Removing these files could change other paths. The original stash was kept.".into(),
        ));
    }
    Ok(new)
}
