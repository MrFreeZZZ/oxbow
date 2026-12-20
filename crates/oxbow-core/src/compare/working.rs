//! Compare a selected commit with the checkout's index or tracked working files.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::{Comparison, is_commit_hex};
use crate::cli::{GitCommand, check_stop};
use crate::error::{Error, Result};
use crate::repo::Repo;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkingScope {
    AllChanges,
    StagedOnly,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingComparison {
    pub comparison: Comparison,
    pub scope: WorkingScope,
    pub unmerged_paths: Vec<String>,
}

impl Repo {
    fn working_base_id(&self, base: &str) -> Result<String> {
        if is_commit_hex(base)
            || (["refs/heads/", "refs/tags/", "refs/remotes/"]
                .iter()
                .any(|prefix| base.starts_with(prefix))
                && gix::validate::reference::name(gix::bstr::BStr::new(base)).is_ok())
        {
            self.compare_commit_id(base)
        } else {
            Err(Error::UnknownCommit(base.to_owned()))
        }
    }

    pub fn compare_working_tree(&self, base: &str, scope: WorkingScope) -> Result<WorkingComparison> {
        for _ in 0..3 {
            check_stop()?;
            let from = self.working_base_id(base)?;
            let store = self.scratch_objects()?;
            let scratch = crate::cli::private_temp_folder("oxbow-compare-").map_err(Error::git)?;
            let snapshot = WorkingIndex::new(self, &store, scratch.path(), scope)?;
            let (to, unmerged_paths) = snapshot.tree(&from)?;
            let command = match scope {
                WorkingScope::AllChanges => format!("git diff {from} --"),
                WorkingScope::StagedOnly if unmerged_paths.is_empty() => format!("git diff --cached {from} --"),
                WorkingScope::StagedOnly => String::new(),
            };
            let comparison = self.prepare_snapshot(from.clone(), to, command, store)?;
            if snapshot.unchanged(&from, &comparison.target_id)? && self.working_base_id(base)? == from {
                check_stop()?;
                self.register_snapshot(&comparison);
                return Ok(WorkingComparison {
                    comparison,
                    scope,
                    unmerged_paths,
                });
            }
        }
        Err(Error::Git(
            "The comparison changed while it was being read. Try again.".into(),
        ))
    }
}

fn index_stamp(path: &Path) -> Result<Option<(SystemTime, u64)>> {
    match path.metadata() {
        Ok(meta) => Ok(Some((meta.modified().map_err(Error::git)?, meta.len()))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(Error::git(e)),
    }
}

struct WorkingIndex<'a> {
    repo: &'a Repo,
    real: PathBuf,
    stamp: Option<(SystemTime, u64)>,
    scope: WorkingScope,
    path: PathBuf,
    command: GitCommand,
    filters: Vec<String>,
}

impl<'a> WorkingIndex<'a> {
    fn new(repo: &'a Repo, store: &super::ScratchObjects, dir: &Path, scope: WorkingScope) -> Result<Self> {
        let path = dir.join("index");
        let (mut command, disabled) = crate::trust::passive_git(repo.workdir())?;
        // Only clean and process filters can affect the contents written by git add.
        let filters = disabled
            .iter()
            .filter_map(|key| {
                let (name, action) = key.strip_prefix("filter.")?.rsplit_once('.')?;
                matches!(action, "clean" | "process").then(|| name.to_owned())
            })
            .collect();
        command
            .args
            .extend(["-c", "core.splitIndex=false", "-c", "core.untrackedCache=false"].map(str::to_owned));
        let mut command = store.command(command).env("GIT_INDEX_FILE", path.to_string_lossy());
        if scope == WorkingScope::StagedOnly {
            command = command.env("GIT_WORK_TREE", dir.to_string_lossy());
        }
        let real = repo.local().index_path();
        Ok(Self {
            repo,
            stamp: index_stamp(&real)?,
            real,
            scope,
            path,
            command,
            filters,
        })
    }

    fn git(&self, args: &[&str], input: Option<&[u8]>) -> Result<String> {
        check_stop()?;
        let mut command = self.command.clone();
        command.args.extend(args.iter().map(|arg| arg.to_string()));
        Ok(self.repo.run_with_input(&command, input)?.stdout)
    }

    fn unchanged(&self, base: &str, tree: &str) -> Result<bool> {
        // Rebuild from the original index. Checking only the saved index would
        // miss a tracked file deleted during the first pass and then recreated.
        if self.scope == WorkingScope::AllChanges && self.tree(base)?.0 != tree {
            return Ok(false);
        }
        Ok(self.stamp == index_stamp(&self.real)?)
    }

    fn tree(&self, base: &str) -> Result<(String, Vec<String>)> {
        use gix::bstr::ByteSlice;
        use gix::index::entry::{Flags, Stage, Stat};
        use gix::index::write::{Extensions, Options};

        check_stop()?;
        let mtime = self.stamp.and_then(|(time, _)| time.duration_since(UNIX_EPOCH).ok());
        // gitoxide expands split indexes in memory. Git never opens or freshens
        // a real sharedindex, and the copy has no stale fsmonitor or tree cache.
        let mut index =
            gix::index::File::at_or_default(&self.real, self.repo.local().object_hash(), false, Default::default())
                .map_err(Error::git)?;
        let mut unmerged = Vec::new();
        if self.scope == WorkingScope::StagedOnly {
            for entry in index.entries().iter().filter(|e| e.stage() != Stage::Unconflicted) {
                unmerged.push(entry.path(&index).to_str().map_err(Error::git)?.to_owned());
            }
            unmerged.dedup();
        } else {
            // Include hidden edits like Undo does, without staging absent sparse files.
            for pos in 0..index.entries().len() {
                let entry = &index.entries()[pos];
                if entry.flags.contains(Flags::SKIP_WORKTREE) {
                    if entry.mode == gix::index::entry::Mode::DIR {
                        continue;
                    }
                    let name = entry.path(&index).to_str().map_err(Error::git)?;
                    match self.repo.workdir().join(name).symlink_metadata() {
                        Ok(_) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                        Err(e) => return Err(Error::git(e)),
                    }
                }
                let entry = &mut index.entries_mut()[pos];
                entry.flags.remove(Flags::ASSUME_VALID | Flags::SKIP_WORKTREE);
                // Keep Git's racy-entry protection when copying to a newer file.
                if mtime.is_none_or(|t| u64::from(entry.stat.mtime.secs) >= t.as_secs()) {
                    entry.stat = Stat::default();
                }
            }
        }
        let mut bytes = Vec::new();
        index
            .write_to(
                &mut bytes,
                Options {
                    extensions: Extensions::None,
                    ..Default::default()
                },
            )
            .map_err(Error::git)?;
        std::fs::write(&self.path, bytes).map_err(Error::git)?;
        if self.scope == WorkingScope::AllChanges {
            self.check_filters()?;
            self.git(&["add", "-u"], None)?;
        } else if !unmerged.is_empty() {
            use std::fmt::Write;

            let repo = self.repo.local();
            let tree = crate::commit::find_commit(&repo, base)?.tree().map_err(Error::git)?;
            let mut entries = String::new();
            for path in &unmerged {
                check_stop()?;
                write!(entries, "0 {base}\t{path}\0").unwrap();
                if let Some(entry) = tree.lookup_entry_by_path(path).map_err(Error::git)?
                    && !entry.mode().is_tree()
                {
                    write!(entries, "{:06o} {}\t{path}\0", entry.mode().value(), entry.object_id()).unwrap();
                }
            }
            self.git(&["update-index", "-z", "--index-info"], Some(entries.as_bytes()))?;
        }
        Ok((self.git(&["write-tree"], None)?.trim().to_owned(), unmerged))
    }

    fn check_filters(&self) -> Result<()> {
        if self.filters.is_empty() {
            return Ok(());
        }
        let paths = self.git(
            &[
                "diff-files",
                "--diff-filter=d",
                "--name-only",
                "-z",
                "--no-ext-diff",
                "--no-textconv",
            ],
            None,
        )?;
        if !paths.is_empty() {
            let attrs = self.git(&["check-attr", "-z", "--stdin", "filter"], Some(paths.as_bytes()))?;
            for attr in attrs.split_terminator('\0').collect::<Vec<_>>().as_chunks::<3>().0 {
                if self.filters.iter().any(|name| name == attr[2]) {
                    return Err(Error::Git(format!(
                        "Cannot compare {} without running an external Git filter.",
                        attr[0]
                    )));
                }
            }
        }
        Ok(())
    }
}

#[test]
fn validation_rejects_mixed_versions_and_ignores_disk_edits_for_staged_only() {
    let dir = tempfile::tempdir().unwrap();
    crate::cli::run_in(dir.path(), &GitCommand::new(["init", "-q"]), None).unwrap();
    let repo = Repo::open(dir.path()).unwrap();
    let path = dir.path().join("file");
    std::fs::write(&path, "original").unwrap();
    repo.run(&GitCommand::new(["add", "-A"])).unwrap();
    let store = repo.scratch_objects().unwrap();
    let all_dir = tempfile::tempdir().unwrap();
    let staged_dir = tempfile::tempdir().unwrap();
    let all = WorkingIndex::new(&repo, &store, all_dir.path(), WorkingScope::AllChanges).unwrap();
    let staged = WorkingIndex::new(&repo, &store, staged_dir.path(), WorkingScope::StagedOnly).unwrap();
    let tree = all.tree("").unwrap().0;
    assert_eq!(tree, staged.tree("").unwrap().0);
    std::fs::write(&path, "new contents").unwrap();
    assert!(!all.unchanged("", &tree).unwrap());
    assert!(staged.unchanged("", &tree).unwrap());
    std::fs::write(dir.path().join("added"), "staged too").unwrap();
    repo.run(&GitCommand::new(["add", "-A"])).unwrap();
    assert!(!staged.unchanged("", &tree).unwrap());
}
