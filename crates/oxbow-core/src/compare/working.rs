//! Compare a selected commit with the checkout's index or tracked working files.

use std::io::{BufWriter, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use gix::bstr::ByteSlice;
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
            let mut snapshot = WorkingIndex::new(self, &store, scratch.path(), scope)?;
            let (to, unmerged_paths) = snapshot.tree(&from)?;
            let command = match scope {
                WorkingScope::AllChanges => format!("git diff {from} --"),
                WorkingScope::StagedOnly if unmerged_paths.is_empty() => format!("git diff --cached {from} --"),
                WorkingScope::StagedOnly => String::new(),
            };
            let comparison = self.prepare_snapshot(from.clone(), to, command, store)?;
            if snapshot.unchanged()? && self.working_base_id(base)? == from {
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

#[derive(PartialEq, Eq)]
struct IndexStamp {
    mtime: SystemTime,
    len: u64,
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
    #[cfg(not(unix))]
    identity: IndexIdentity,
}

#[cfg(not(unix))]
#[derive(PartialEq, Eq)]
enum IndexIdentity {
    #[cfg(windows)]
    Windows(u64, [u8; 16], i64),
    Contents(u64),
}

#[cfg(not(unix))]
fn index_identity(mut file: std::fs::File) -> Result<IndexIdentity> {
    use std::hash::Hasher;
    use std::io::Read;

    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_BASIC_INFO, FILE_ID_INFO, FileBasicInfo, FileIdInfo, GetFileInformationByHandleEx,
        };

        let mut id = FILE_ID_INFO::default();
        let mut times = FILE_BASIC_INFO::default();
        // Both metadata queries use the same open handle. Each output buffer
        // matches the requested class and remains valid throughout the call.
        let available = unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileIdInfo,
                (&raw mut id).cast(),
                size_of::<FILE_ID_INFO>() as u32,
            ) != 0
                && GetFileInformationByHandleEx(
                    file.as_raw_handle(),
                    FileBasicInfo,
                    (&raw mut times).cast(),
                    size_of::<FILE_BASIC_INFO>() as u32,
                ) != 0
        };
        if available && id.FileId.Identifier != [0; 16] && times.ChangeTime != 0 {
            return Ok(IndexIdentity::Windows(
                id.VolumeSerialNumber,
                id.FileId.Identifier,
                times.ChangeTime,
            ));
        }
    }

    // Some volumes don't provide a stable file ID or a change timestamp.
    let mut buffer = [0; 64 * 1024];
    let mut hasher = std::hash::DefaultHasher::new();
    loop {
        check_stop()?;
        let n = file.read(&mut buffer).map_err(Error::git)?;
        if n == 0 {
            break;
        }
        hasher.write(&buffer[..n]);
    }
    Ok(IndexIdentity::Contents(hasher.finish()))
}

fn index_stamp(path: &Path) -> Result<Option<IndexStamp>> {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    #[cfg(unix)]
    let opened = path.metadata();
    #[cfg(not(unix))]
    let opened = std::fs::File::open(path);
    let opened = match opened {
        Ok(value) => value,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(Error::git(e)),
    };
    #[cfg(unix)]
    let meta = opened;
    #[cfg(not(unix))]
    let meta = opened.metadata().map_err(Error::git)?;
    Ok(Some(IndexStamp {
        mtime: meta.modified().map_err(Error::git)?,
        len: meta.len(),
        #[cfg(unix)]
        identity: (meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec()),
        #[cfg(not(unix))]
        identity: index_identity(opened)?,
    }))
}

fn metadata(path: &Path) -> Result<Option<std::fs::Metadata>> {
    match path.symlink_metadata() {
        Ok(meta) => Ok(Some(meta)),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(None),
        Err(e) => Err(Error::git(e)),
    }
}

struct WorkingIndex<'a> {
    repo: &'a Repo,
    real: PathBuf,
    stamp: Option<IndexStamp>,
    missing: Vec<PathBuf>,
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
        let mut command = store.command(command);
        if scope == WorkingScope::StagedOnly {
            command = command.env_path("GIT_WORK_TREE", dir);
        }
        let real = repo.local().index_path();
        Ok(Self {
            repo,
            stamp: index_stamp(&real)?,
            missing: Vec::new(),
            real,
            scope,
            path,
            command,
            filters,
        })
    }

    fn git(&self, args: &[&str], input: Option<&[u8]>) -> Result<Vec<u8>> {
        self.git_at(&self.path, args, input)
    }

    fn git_at(&self, index: &Path, args: &[&str], input: Option<&[u8]>) -> Result<Vec<u8>> {
        check_stop()?;
        let mut command = self.command.clone().env_path("GIT_INDEX_FILE", index);
        command.args.extend(args.iter().map(|arg| arg.to_string()));
        let output = self.repo.spawn(&command, input)?;
        if output.status.success() {
            Ok(output.stdout)
        } else {
            Err(Error::Command {
                command: command.display(),
                code: output.status.code(),
                output: String::from_utf8_lossy(&output.stderr).into_owned(),
            })
        }
    }

    fn unchanged(&self) -> Result<bool> {
        if self.scope == WorkingScope::AllChanges {
            // add -u removed deleted paths from the private index. Neither they
            // nor absent sparse entries participate in the final diff-files.
            for path in &self.missing {
                check_stop()?;
                if metadata(path)?.is_some_and(|meta| !meta.is_dir()) {
                    return Ok(false);
                }
            }
            match self.git(
                &[
                    "diff-files",
                    "--quiet",
                    "--ignore-submodules=dirty",
                    "--no-ext-diff",
                    "--no-textconv",
                ],
                None,
            ) {
                Ok(_) => {}
                Err(Error::Command { code: Some(1), .. }) => return Ok(false),
                Err(err) => return Err(err),
            }
        }
        Ok(self.stamp == index_stamp(&self.real)?)
    }

    fn tree(&mut self, base: &str) -> Result<(String, Vec<String>)> {
        use gix::index::entry::{Flags, Stage, Stat};
        use gix::index::write::{Extensions, Options};

        check_stop()?;
        let mtime = self
            .stamp
            .as_ref()
            .and_then(|stamp| stamp.mtime.duration_since(UNIX_EPOCH).ok());
        // gitoxide expands split indexes in memory. Git never opens or freshens
        // a real sharedindex, and the copy has no stale fsmonitor or tree cache.
        let mut index =
            gix::index::File::at_or_default(&self.real, self.repo.local().object_hash(), false, Default::default())
                .map_err(Error::git)?;
        let mut unmerged = Vec::new();
        if self.scope == WorkingScope::StagedOnly {
            for entry in index.entries().iter().filter(|e| e.stage() != Stage::Unconflicted) {
                unmerged.push(entry.path(&index).to_vec());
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
                    let name = gix::path::from_bstr(entry.path(&index)).map_err(Error::git)?;
                    let path = self.repo.workdir().join(name);
                    if metadata(&path)?.is_none() {
                        self.missing.push(path);
                        continue;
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
        let mut bytes = BufWriter::new(std::fs::File::create(&self.path).map_err(Error::git)?);
        index
            .write_to(
                &mut bytes,
                Options {
                    extensions: Extensions::None,
                    ..Default::default()
                },
            )
            .map_err(Error::git)?;
        bytes.flush().map_err(Error::git)?;
        drop(bytes);
        if self.scope == WorkingScope::AllChanges {
            // Git replaces its index atomically. Keep the original private copy
            // to check what add actually changed, including edits racing the read.
            let before = self.path.with_file_name("before");
            if std::fs::hard_link(&self.path, &before).is_err() {
                std::fs::copy(&self.path, &before).map_err(Error::git)?;
            }
            self.git(&["add", "-u"], None)?;
        } else if !unmerged.is_empty() {
            let repo = self.repo.local();
            let tree = crate::commit::find_commit(&repo, base)?.tree().map_err(Error::git)?;
            let mut entries = Vec::new();
            for path in &unmerged {
                check_stop()?;
                write!(entries, "0 {base}\t").unwrap();
                entries.extend(path);
                entries.push(0);
                // Restoring a base file must never evict a staged file at an
                // ancestor or descendant path in a directory/file conflict.
                let mut prefix = path.clone();
                prefix.push(b'/');
                let staged = |entry: &gix::index::Entry| entry.stage() == Stage::Unconflicted;
                if index
                    .prefixed_entries(prefix.as_bstr())
                    .is_some_and(|children| children.iter().any(staged))
                    || path
                        .find_iter(b"/")
                        .any(|i| index.entry_by_path(path[..i].as_bstr()).is_some_and(staged))
                {
                    continue;
                }
                if let Some(entry) = tree.lookup_entry(path.split(|b| *b == b'/')).map_err(Error::git)?
                    && !entry.mode().is_tree()
                {
                    write!(entries, "{:06o} {}\t", entry.mode().value(), entry.object_id()).unwrap();
                    entries.extend(path);
                    entries.push(0);
                }
            }
            self.git(&["update-index", "-z", "--index-info"], Some(&entries))?;
        }
        let id = self.git(&["write-tree"], None)?;
        let tree = id.to_str().map_err(Error::git)?.trim().to_owned();
        if self.scope == WorkingScope::AllChanges {
            self.check_changes(&tree)?;
        }
        Ok((
            tree,
            unmerged.into_iter().map(|p| p.to_str_lossy().into_owned()).collect(),
        ))
    }

    fn check_changes(&mut self, tree: &str) -> Result<()> {
        // Compare the new tree to the saved index, never to the worktree.
        // A zero source mode means the path is absent in the new tree, even
        // if the old index has several unmerged stages for it.
        let changes = self.git_at(
            &self.path.with_file_name("before"),
            &[
                "diff-index",
                "--cached",
                "--raw",
                "--ita-invisible-in-index",
                "-z",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                tree,
                "--",
            ],
            None,
        )?;
        let mut fields = changes.split(|b| *b == 0);
        let mut paths = Vec::new();
        while let (Some(status), Some(path)) = (fields.next(), fields.next()) {
            if status.starts_with(b":000000 ") {
                self.missing.push(
                    self.repo
                        .workdir()
                        .join(gix::path::from_bstr(path.as_bstr()).map_err(Error::git)?),
                );
            } else if !self.filters.is_empty() {
                paths.extend_from_slice(path);
                paths.push(0);
            }
        }
        self.check_filter_paths(&paths)
    }

    fn check_filter_paths(&self, paths: &[u8]) -> Result<()> {
        if !paths.is_empty() {
            let attrs = self.git(&["check-attr", "-z", "--stdin", "filter"], Some(paths))?;
            let mut fields = attrs.split(|b| *b == 0);
            while let (Some(path), Some(_), Some(driver)) = (fields.next(), fields.next(), fields.next()) {
                if self.filters.iter().any(|name| name.as_bytes() == driver) {
                    return Err(Error::Git(format!(
                        "Cannot compare {} without running an external Git filter.",
                        path.to_str_lossy()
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
    let mut all = WorkingIndex::new(&repo, &store, all_dir.path(), WorkingScope::AllChanges).unwrap();
    let mut staged = WorkingIndex::new(&repo, &store, staged_dir.path(), WorkingScope::StagedOnly).unwrap();
    let tree = all.tree("").unwrap().0;
    assert_eq!(tree, staged.tree("").unwrap().0);
    std::fs::write(&path, "new contents").unwrap();
    assert!(!all.unchanged().unwrap());
    assert!(staged.unchanged().unwrap());
    std::fs::write(dir.path().join("added"), "staged too").unwrap();
    repo.run(&GitCommand::new(["add", "-A"])).unwrap();
    assert!(!staged.unchanged().unwrap());
}

#[test]
fn raw_filter_paths_are_not_decoded_before_check_attr() {
    let dir = tempfile::tempdir().unwrap();
    crate::cli::run_in(dir.path(), &GitCommand::new(["init", "-q"]), None).unwrap();
    let repo = Repo::open(dir.path()).unwrap();
    std::fs::write(dir.path().join(".gitattributes"), "\"bad\\377.txt\" filter=example\n").unwrap();
    repo.run(&GitCommand::new(["config", "filter.example.clean", "cat"]))
        .unwrap();
    let store = repo.scratch_objects().unwrap();
    let scratch = tempfile::tempdir().unwrap();
    let all = WorkingIndex::new(&repo, &store, scratch.path(), WorkingScope::AllChanges).unwrap();
    let error = all.check_filter_paths(b"bad\xff.txt\0").unwrap_err();
    assert!(error.to_string().contains("external Git filter"), "{error}");
}

#[test]
fn replacing_an_index_with_the_same_size_and_mtime_changes_its_stamp() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("index");
    std::fs::write(&path, "original").unwrap();
    let stamp = index_stamp(&path).unwrap().unwrap();
    std::fs::rename(&path, dir.path().join("old")).unwrap();
    let mut replacement = std::fs::File::create(&path).unwrap();
    replacement.write_all(b"replaced").unwrap();
    replacement.set_modified(stamp.mtime).unwrap();
    drop(replacement);
    let next = index_stamp(&path).unwrap().unwrap();
    assert_eq!((next.len, next.mtime), (stamp.len, stamp.mtime));
    assert!(stamp != next);
}
