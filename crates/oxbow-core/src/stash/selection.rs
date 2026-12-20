//! A stash has two snapshots of the saved files. Build trees of exactly the paths
//! shown in the selection, overlaying the third parent on the tracked files.
//! This also handles a staged deletion followed by an untracked replacement.

use std::{collections::BTreeSet, fmt::Write, path::Path};

use crate::cli::{GitCommand, current_stop, literal, private_temp_folder};
use crate::commit::{FileChange, FileStatus, find_commit};
use crate::compare::{Comparison, ScratchObjects};
use crate::edit::{MAX_FILE_PATCH, patch_args};
use crate::error::{Error, Result};
use crate::repo::Repo;

pub(super) struct Selection {
    pub(super) paths: BTreeSet<String>,
    pub(super) parents: Vec<String>,
    pub(super) files: Vec<FileChange>,
    pub(super) has_submodule: bool,
    base: String,
    from_untracked: bool,
    saved: String,
}

impl Repo {
    pub(super) fn stash_selection(&self, index: usize, id: &str, paths: Option<&[String]>) -> Result<Selection> {
        self.stash_ref(index, id)?;
        self.checked_stash_selection(id, paths)
    }

    /// The caller has verified the index and id against the current stash list.
    pub(super) fn checked_stash_selection(&self, id: &str, paths: Option<&[String]>) -> Result<Selection> {
        crate::cli::check_stop()?;
        let repo = self.local();
        let commit = find_commit(&repo, id)?;
        let parents: Vec<_> = commit.parent_ids().map(|p| p.to_string()).collect();
        let files = self.saved_changes(&repo, &commit)?;
        let mut requested = paths.map(|p| p.iter().map(String::as_str).collect::<BTreeSet<_>>());
        let mut selected = BTreeSet::new();
        let mut destinations = BTreeSet::new();
        let mut has_submodule = false;
        for file in &files {
            crate::cli::check_stop()?;
            if requested.as_mut().is_some_and(|set| !set.remove(file.path.as_str())) {
                continue;
            }
            has_submodule |= file.submodule.is_some();
            if file.status == FileStatus::Renamed
                && let Some(old) = &file.old_path
            {
                selected.insert(old.clone());
            }
            destinations.insert(file.path.as_str());
            selected.insert(file.path.clone());
        }
        if selected.is_empty() || requested.is_some_and(|set| !set.is_empty()) {
            return Err(Error::Git("Choose files changed by this stash.".into()));
        }
        let tree = |id: &str| find_commit(&repo, id)?.tree().map_err(Error::git);
        let base = tree(
            parents
                .first()
                .ok_or_else(|| Error::Git("The stash has no base.".into()))?,
        )?;
        let tracked = commit.tree().map_err(Error::git)?;
        let untracked = parents.get(2).map(|id| tree(id)).transpose()?;
        // NUL-delimited --index-info records avoid pathspec expansion, including
        // descendants when the same path was a directory in the other tree.
        let mut before = String::new();
        let mut after = String::new();
        let mut from_untracked = false;
        for path in &selected {
            crate::cli::check_stop()?;
            let mut append = |tree: &gix::Tree<'_>, out: &mut String| -> Result<bool> {
                if let Some(entry) = tree.lookup_entry_by_path(path).map_err(Error::git)?
                    && !entry.mode().is_tree()
                {
                    has_submodule |= entry.mode().is_commit();
                    write!(out, "{:06o} {}\t{path}\0", entry.mode().value(), entry.object_id()).unwrap();
                    return Ok(true);
                }
                Ok(false)
            };
            let had = append(&base, &mut before)?;
            // The source of a rename is needed on the base side only.
            // A replacement there in the third parent is its own checkbox.
            if !destinations.contains(path.as_str()) {
                continue;
            }
            let added = match &untracked {
                Some(tree) => append(tree, &mut after)?,
                None => false,
            };
            from_untracked |= added;
            if !added && !append(&tracked, &mut after)? && !had {
                return Err(Error::Git(format!("Couldn’t identify the Git path {path}.")));
            }
        }
        Ok(Selection {
            paths: selected,
            files,
            parents,
            has_submodule,
            from_untracked,
            base: before,
            saved: after,
        })
    }

    /// Start empty to avoid reading the user's index or including unrelated files.
    fn selected_tree(&self, store: &ScratchObjects, args: &[&str], input: &str) -> Result<String> {
        let dir = private_temp_folder("oxbow-stash-").map_err(Error::git)?;
        let index = dir.path().join("index");
        let scratch = |args: &[&str]| {
            store
                .command(GitCommand::new(args.iter().copied()))
                .env("GIT_INDEX_FILE", index.to_string_lossy())
        };
        self.run_with_input(&scratch(args), Some(input.as_bytes()))?;
        Ok(self.run(&scratch(&["write-tree"]))?.stdout.trim().to_owned())
    }

    fn saved_tree(&self, store: &ScratchObjects, entries: &str) -> Result<String> {
        self.selected_tree(store, &["update-index", "-z", "--index-info"], entries)
    }

    fn stash_diff(&self, store: &ScratchObjects, selection: &Selection) -> Result<GitCommand> {
        let mut args = patch_args(true);
        args.extend([
            self.saved_tree(store, &selection.base)?,
            self.saved_tree(store, &selection.saved)?,
            "--".into(),
        ]);
        Ok(store.command(GitCommand::new(args)))
    }

    fn stash_patch(&self, selection: &Selection) -> Result<String> {
        let store = self.scratch_objects()?;
        let command = self.stash_diff(&store, selection)?;
        let out = self.spawn_cancellable_within(&command, MAX_FILE_PATCH, &current_stop().unwrap_or_default())?;
        if out.cut {
            return Err(Error::Git(
                "The patch is too large to apply here. Save it as a patch first.".into(),
            ));
        }
        if !out.success {
            return Err(Error::Git(String::from_utf8_lossy(&out.stderr).trim().to_owned()));
        }
        if out.stdout.is_empty() {
            return Err(Error::Git("The selected files have no changes to apply.".into()));
        }
        String::from_utf8(out.stdout)
            .map_err(|_| Error::Git("This patch contains non-UTF-8 text. Save it as a patch first.".into()))
    }

    pub fn save_stash_patch(&self, index: usize, id: &str, paths: Option<&[String]>, to: &Path) -> Result<()> {
        if !to.is_absolute() {
            return Err(Error::Git(format!("{} is not a full path", to.display())));
        }
        let selection = self.stash_selection(index, id, paths)?;
        if paths.is_some() && selection.has_submodule {
            return Err(Error::Git("Cannot export a submodule as a selected file.".into()));
        }
        let store = self.scratch_objects()?;
        let command = self.stash_diff(&store, &selection)?;
        crate::patches::write_patch(to, |write| self.read_stdout(&command, None, write))
    }

    pub fn compare_stash_with_working_copy(&self, index: usize, id: &str, path: Option<&str>) -> Result<Comparison> {
        let paths = path.map(str::to_owned);
        let selection = self.stash_selection(index, id, paths.as_ref().map(std::slice::from_ref))?;
        let mut input = String::new();
        for path in &selection.paths {
            crate::cli::check_stop()?;
            self.stash_destination_exists(path)?;
            input.push_str(path);
            input.push('\0');
        }
        let store = self.scratch_objects()?;
        let saved = self.saved_tree(&store, &selection.saved)?;
        let now = self.selected_tree(&store, &["update-index", "--add", "--remove", "-z", "--stdin"], &input)?;
        let command = GitCommand::new(["diff", &saved, &now]).display();
        self.snapshot_comparison(saved, now, command, store)
    }

    /// Never replace a folder (possibly full of other files) or traverse a
    /// symlink or an unrelated file on the way to the selected destination.
    fn stash_destination_exists(&self, path: &str) -> Result<bool> {
        let mut full = self.workdir().to_owned();
        let mut parts = path.split('/').peekable();
        while let Some(part) = parts.next() {
            full.push(part);
            let meta = match full.symlink_metadata() {
                Ok(meta) => meta,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
                Err(err) => return Err(Error::git(err)),
            };
            if parts.peek().is_some() && !meta.is_dir()
                || parts.peek().is_none() && !meta.is_file() && !meta.is_symlink()
            {
                return Err(Error::Git(format!("Another file or folder is in the way of {path}.")));
            }
        }
        Ok(true)
    }

    pub(crate) fn plan_take_stash_version(&self, index: usize, id: &str, path: &str) -> Result<Vec<GitCommand>> {
        let selection = self.stash_selection(index, id, Some(&[path.into()]))?;
        if selection.saved.is_empty() {
            return Err(Error::Git(format!("The stash deleted {path}.")));
        }
        if self.stash_destination_exists(path)?
            && !self
                .run(&GitCommand::new([
                    "ls-files",
                    "-o",
                    "-i",
                    "--exclude-standard",
                    "-z",
                    "--",
                    &literal(path),
                ]))?
                .stdout
                .is_empty()
        {
            return Err(Error::Git(format!(
                "Move the ignored file {path} aside first. Undo cannot restore it."
            )));
        }
        // restore already takes a literal path, so use the existing snapshot directly.
        let source = if selection.from_untracked {
            &selection.parents[2]
        } else {
            id
        };
        self.plan_take_version(source, path)
    }

    pub(crate) fn plan_apply_stash_files(&self, index: usize, id: &str, paths: &[String]) -> Result<Vec<GitCommand>> {
        let selection = self.stash_selection(index, id, Some(paths))?;
        if selection.has_submodule {
            return Err(Error::Git("Cannot apply a submodule as a selected file.".into()));
        }
        // Neither status nor ls-files accepts pathspecs on stdin. Leave room
        // for quoting and Git's own arguments on Windows (32K command line).
        let mut batch = Vec::new();
        let mut size = 0;
        for path in &selection.paths {
            let cost = path.len() + 16;
            if !batch.is_empty() && size + cost > 24 * 1024 {
                self.check_stash_paths(&batch)?;
                batch.clear();
                size = 0;
            }
            batch.push(path.as_str());
            size += cost;
        }
        self.check_stash_paths(&batch)?;
        let patch = self.stash_patch(&selection)?;
        // A single git apply checks the whole set before writing. Without --index
        // or --3way it never stages changes or leaves an unresolved merge.
        let mut command = GitCommand::new(["apply", "--whitespace=nowarn", "--check", "-"]).input(patch);
        self.run(&command)?;
        command.args.remove(2);
        Ok(vec![
            command.comment("apply the selected changes on disk only, keeping the stash"),
        ])
    }

    fn check_stash_paths(&self, paths: &[&str]) -> Result<()> {
        // Even a patch that fits may change a locally edited file (especially
        // a pure rename). Check both staged and unstaged changes first.
        // git apply can delete a now-untracked file whose content happens
        // to match the old version. Also leave sparse and assume-unchanged
        // entries alone: status cannot vouch for the file on disk.
        let run = |args: &[&str]| {
            let mut command = GitCommand::new(args.iter().copied());
            command.args.push("--".into());
            command.args.extend(paths.iter().map(|path| literal(path)));
            self.run(&command)
        };
        // Even a literal directory pathspec can match an entire subtree.
        // Reject folders before sending the paths to Git.
        let mut existing = BTreeSet::new();
        for &path in paths {
            if self.stash_destination_exists(path)? {
                existing.insert(path);
            }
        }
        let listed = run(&["ls-files", "-v", "-z"])?;
        for entry in listed.stdout.split_terminator('\0') {
            if let Some(path) = entry.strip_prefix("H ") {
                existing.remove(path);
            } else if let Some(path) = entry.get(2..)
                && paths.binary_search(&path).is_ok()
            {
                return Err(Error::Git(format!(
                    "Cannot safely apply changes to {path} in its current index state."
                )));
            }
        }
        if let Some(path) = existing.first() {
            return Err(Error::Git(format!("Move the untracked file {path} aside first.")));
        }
        let status = run(&[
            "--no-optional-locks",
            "status",
            "--porcelain",
            "--no-renames",
            "-uno",
            "-z",
        ])?;
        for entry in status.stdout.split_terminator('\0') {
            if let Some(path) = entry.get(3..)
                && paths.binary_search(&path).is_ok()
            {
                return Err(Error::Git(format!("Commit or stash your changes to {path} first.")));
            }
        }
        Ok(())
    }
}
