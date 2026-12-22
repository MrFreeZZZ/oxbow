//! Keep the metadata used for confirmation and the bytes Git reads in sync.
//! Only the metadata survives a check. Never commit from the scanner's index.

use std::collections::HashSet;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

use gix::index::entry::{Flags, Mode, Stage};

use super::{changed, scan_error, secret_rules_revision};
use crate::changelists::CheckIndex;
use crate::cli::{GitCommand, check_stop, is_oid};
use crate::error::{Error, Result};
use crate::repo::Repo;

pub(crate) enum SecretTarget<'a> {
    Index,
    Changelist(&'a CheckIndex),
    ActualList(&'a Path),
    Only(&'a [String]),
}

#[derive(Clone, PartialEq, Eq)]
enum Source {
    Index,
    List,
    Only(Vec<String>),
}

#[derive(Clone, PartialEq, Eq)]
struct Entry {
    path: Box<[u8]>,
    id: gix::ObjectId,
    mode: Mode,
    stage: Stage,
    flags: Flags,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct SecretState {
    worktree: PathBuf,
    git_dir: PathBuf,
    // Changelists use different scratch paths for the preview and the actual commit.
    live_index: Option<PathBuf>,
    reference: Option<Vec<u8>>,
    pub(crate) head: Option<String>,
    pub(crate) revision: u64,
    source: Source,
    entries: Vec<Entry>,
    // --only uses working files. Also protect every real staged entry on retry.
    real: Option<Vec<Entry>>,
}

impl SecretState {
    pub(crate) fn index_fingerprint(&self) -> String {
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut digest = DefaultHasher::new();
        for entry in self.real.as_ref().unwrap_or(&self.entries) {
            (
                &entry.path,
                entry.id,
                entry.mode.bits(),
                entry.stage,
                entry.flags.bits(),
            )
                .hash(&mut digest);
        }
        format!("{:016x}", digest.finish())
    }

    fn only_paths(&self) -> &[String] {
        match &self.source {
            Source::Only(paths) => paths,
            _ => &[],
        }
    }

    /// Only the pre-Undo snapshot may legitimately precede Fix's own staging.
    pub(crate) fn verify_staged_selection(&self) -> Result<()> {
        if let Some(real) = &self.real {
            let paths: HashSet<_> = self.only_paths().iter().map(|p| p.as_bytes()).collect();
            if !real.iter().filter(|e| paths.contains(&*e.path)).eq(&self.entries) {
                return Err(changed());
            }
        }
        Ok(())
    }

    /// The first Fix retry without Undo may stage only the selected paths.
    pub(crate) fn same_selected_files(&self, other: &Self) -> bool {
        let Source::Only(paths) = &self.source else {
            return false;
        };
        let selected: HashSet<_> = paths.iter().map(|p| p.as_bytes()).collect();
        let outside = |entry: &&Entry| !selected.contains(&*entry.path);
        self.same_head_and_target(other)
            && self.entries == other.entries
            && self
                .real
                .iter()
                .flatten()
                .filter(outside)
                .eq(other.real.iter().flatten().filter(outside))
    }
    pub(crate) fn same_head_and_target(&self, other: &Self) -> bool {
        self.worktree == other.worktree
            && self.git_dir == other.git_dir
            && self.live_index == other.live_index
            && self.reference == other.reference
            && self.head == other.head
            && self.revision == other.revision
            && self.source == other.source
    }
}

pub(crate) struct FrozenInput {
    pub(crate) state: SecretState,
    pub(crate) index: CheckIndex,
    pub(crate) base: String,
}

fn entries(index: &gix::index::File, selected: Option<&HashSet<&[u8]>>) -> Result<Vec<Entry>> {
    let mut entries = Vec::with_capacity(selected.map_or(index.entries().len(), HashSet::len));
    for e in index.entries() {
        if e.mode == Mode::DIR {
            return Err(scan_error("sparse directory entries cannot be checked"));
        }
        let path: &[u8] = e.path(index);
        if selected.is_some_and(|paths| !paths.contains(path)) {
            continue;
        }
        entries.push(Entry {
            path: path.to_vec().into_boxed_slice(),
            id: e.id,
            mode: e.mode,
            stage: e.stage(),
            flags: e.flags & (Flags::INTENT_TO_ADD | Flags::ASSUME_VALID | Flags::SKIP_WORKTREE),
        });
    }
    Ok(entries)
}

fn guarded<T>(f: impl FnOnce() -> Result<T>) -> Result<T> {
    crate::console::without_output(f).map_err(|error| match error {
        Error::Changed(_) | Error::Cancelled | Error::SecretScan { .. } => error,
        _ => scan_error("the commit snapshot could not be read"),
    })
}

impl Repo {
    pub(crate) fn freeze_secret_input(&self, target: &SecretTarget) -> Result<FrozenInput> {
        guarded(|| {
            let index = CheckIndex::new(
                self,
                match target {
                    SecretTarget::Changelist(list) => Some(list),
                    _ => None,
                },
            )?;
            let state = self.secret_snapshot(target, Some(&index), None)?;
            let base = match &state.head {
                Some(id) => id.clone(),
                None => {
                    let cmd = index.command(GitCommand::new(["mktree"]).require_eof());
                    let tree = self.run_with_input(&cmd, Some(b""))?.stdout;
                    if tree.trim() != self.local().empty_tree().id {
                        return Err(scan_error("could not create the empty base tree"));
                    }
                    tree.trim().to_owned()
                }
            };
            // Re-read the same live file while checking the private copy. Resolve the
            // path through Git again on every independent capture and before writing.
            if state != self.secret_snapshot(target, None, state.live_index.as_deref())? {
                return Err(changed());
            }
            Ok(FrozenInput { state, index, base })
        })
    }

    pub(crate) fn capture_secret_state(&self, target: &SecretTarget) -> Result<SecretState> {
        guarded(|| self.secret_snapshot(target, None, None))
    }

    // Resolve again before the write. gix's gitoxide.core.indexFile override
    // does not apply to git commit, and git_path() caches and trims the result.
    fn secret_index_path(&self) -> Result<PathBuf> {
        let command = GitCommand::new(["rev-parse", "--git-path", "index"]).require_eof();
        let output = self.spawn(&command, None)?;
        let path = output
            .stdout
            .strip_suffix(b"\n")
            .filter(|p| output.status.success() && !p.is_empty() && !p.contains(&0))
            .ok_or_else(|| scan_error("could not locate the Git index"))?;
        #[cfg(unix)]
        let path = <std::ffi::OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(path);
        #[cfg(not(unix))]
        let path = std::str::from_utf8(path).map_err(Error::git)?;
        Ok(self.workdir().join(path))
    }

    fn secret_snapshot(
        &self,
        target: &SecretTarget,
        frozen: Option<&CheckIndex>,
        captured_path: Option<&Path>,
    ) -> Result<SecretState> {
        check_stop()?;
        let revision = secret_rules_revision();
        let (reference, head) = self.secret_head()?;
        let local = self.local();
        let (source, path) = match target {
            SecretTarget::Index => (
                Source::Index,
                match captured_path {
                    Some(path) => path.to_owned(),
                    None => self.secret_index_path()?,
                },
            ),
            SecretTarget::Changelist(list) => (Source::List, list.path()),
            SecretTarget::ActualList(path) => (Source::List, path.to_path_buf()),
            SecretTarget::Only(paths) => (Source::Only(paths.to_vec()), self.secret_index_path()?),
        };
        let mut index = if source == Source::List {
            gix::index::File::at(&path, local.object_hash(), false, Default::default())
        } else {
            gix::index::File::at_or_default(&path, local.object_hash(), false, Default::default())
        }
        .map_err(Error::git)?;
        let checked = entries(&index, None)?;
        let (entries, real) = if let SecretTarget::Only(paths) = target {
            let scratch;
            let out = match frozen {
                Some(index) => index,
                None => {
                    scratch = CheckIndex::new(self, None)?;
                    &scratch
                }
            };
            let base = head.as_deref().ok_or_else(|| scan_error("no commit to amend"))?;
            (
                self.only_entries(out, &mut index, &checked, base, paths)?,
                Some(checked),
            )
        } else {
            if let Some(out) = frozen {
                Self::copy_index(&index, out)?;
                if checked != self.secret_entries(out, None)? {
                    return Err(scan_error("the private index does not match the staged files"));
                }
            }
            (checked, None)
        };
        check_stop()?;
        if revision != secret_rules_revision() || (reference.clone(), head.clone()) != self.secret_head()? {
            return Err(changed());
        }
        Ok(SecretState {
            worktree: self.workdir().to_owned(),
            git_dir: self.git_dir(),
            live_index: (source != Source::List).then_some(path),
            reference,
            head,
            revision,
            source,
            entries,
            real,
        })
    }

    fn copy_index(index: &gix::index::File, out: &CheckIndex) -> Result<()> {
        // gix resolves split indexes. Serialize the effective entries without
        // links to shared indexes, tree caches or fsmonitor state.
        let mut file = BufWriter::new(std::fs::File::create(out.path()).map_err(Error::git)?);
        index
            .write_to(
                &mut file,
                gix::index::write::Options {
                    extensions: gix::index::write::Extensions::None,
                    ..Default::default()
                },
            )
            .map_err(Error::git)?;
        file.flush().map_err(Error::git)
    }

    fn only_entries(
        &self,
        out: &CheckIndex,
        index: &mut gix::index::File,
        checked: &[Entry],
        base: &str,
        paths: &[String],
    ) -> Result<Vec<Entry>> {
        if paths.is_empty() || paths.iter().any(|p| p.is_empty() || p.contains('\0')) {
            return Err(scan_error("no files selected to amend"));
        }
        // Git commit --only updates the live index and then an index from HEAD.
        // Either can supply missing .gitattributes, depending on the stat cache.
        // Both must produce exactly the same blobs, modes and deletions.
        let selected: HashSet<_> = paths.iter().map(|p| p.as_bytes()).collect();
        for (entry, meta) in index.entries_mut().iter_mut().zip(checked) {
            if selected.contains(&*meta.path) {
                if meta.flags.intersects(Flags::ASSUME_VALID | Flags::SKIP_WORKTREE) {
                    return Err(changed());
                }
                // Force Git to reevaluate filters and modes even on a stat cache hit.
                entry.stat = Default::default();
            }
        }
        let live = CheckIndex::new(self, None)?;
        Self::copy_index(index, &live)?;
        self.run(&out.command(GitCommand::new(["read-tree", base])))?;
        let mut input = paths.join("\0");
        input.push('\0');
        let update = |scratch: &CheckIndex| -> Result<Vec<Entry>> {
            let cmd = GitCommand::new(["update-index", "--add", "--remove", "-z", "--stdin"]);
            self.run_with_input(&scratch.command(cmd), Some(input.as_bytes()))?;
            self.secret_entries(scratch, Some(&selected))
        };
        let result = update(&live)?;
        if result != update(out)? {
            return Err(Error::Changed(
                "Git would stage different versions of the selected files. Review their attributes and modes before adding them to the last commit.".into(),
            ));
        }
        Ok(result)
    }

    fn secret_entries(&self, index: &CheckIndex, selected: Option<&HashSet<&[u8]>>) -> Result<Vec<Entry>> {
        let file = gix::index::File::at(index.path(), self.local().object_hash(), false, Default::default())
            .map_err(Error::git)?;
        entries(&file, selected)
    }

    fn secret_head(&self) -> Result<(Option<Vec<u8>>, Option<String>)> {
        if !self.uses_reftable() {
            let local = self.local();
            let head = local.head().map_err(Error::git)?;
            return Ok((
                head.referent_name().map(|r| r.as_bstr().to_vec()),
                head.id().map(|id| id.to_string()),
            ));
        }
        // Reftable repositories use a placeholder HEAD on disk.
        let read = |args: &[&str]| -> Result<Option<Vec<u8>>> {
            let out = self.spawn(&GitCommand::new(args.iter().copied()).require_eof(), None)?;
            match out.status.code() {
                Some(0) if out.stdout.ends_with(b"\n") => Ok(Some(out.stdout[..out.stdout.len() - 1].to_vec())),
                Some(1) if out.stdout.is_empty() => Ok(None),
                _ => Err(scan_error("could not read HEAD")),
            }
        };
        let reference = read(&["symbolic-ref", "--quiet", "HEAD"])?;
        let head = read(&["rev-parse", "--verify", "--quiet", "HEAD"])?
            .map(String::from_utf8)
            .transpose()
            .map_err(Error::git)?;
        if head.as_deref().is_some_and(|id| !is_oid(id)) || (head.is_none() && reference.is_none()) {
            return Err(scan_error("invalid HEAD"));
        }
        Ok((reference, head))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cli::literal;
    use std::fs;

    const SAMPLE: &str = concat!("AKIA", "Q7XKZ3M4P2LJ6WVB\n");

    fn git(repo: &Repo, args: &[&str]) -> String {
        repo.run(&GitCommand::new(args.iter().copied()))
            .unwrap()
            .stdout
            .trim()
            .to_owned()
    }

    fn repository() -> (tempfile::TempDir, Repo) {
        let dir = tempfile::tempdir().unwrap();
        crate::cli::run_in(dir.path(), &GitCommand::new(["init", "-q", "-b", "main"]), None).unwrap();
        let repo = Repo::open(dir.path()).unwrap();
        git(&repo, &["config", "user.name", "Test"]);
        git(&repo, &["config", "user.email", "test@example.org"]);
        git(&repo, &["config", "commit.gpgSign", "false"]);
        (dir, repo)
    }

    fn initial() -> (tempfile::TempDir, Repo) {
        let (dir, repo) = repository();
        fs::write(dir.path().join("a"), "clean\n").unwrap();
        git(&repo, &["add", "a"]);
        git(&repo, &["commit", "-qm", "base"]);
        (dir, repo)
    }

    fn sees_original(repo: &Repo, input: &FrozenInput) {
        let report = repo.scan_frozen(input).unwrap();
        assert_eq!(report.findings.len(), 1);
        assert_eq!(report.findings[0].path, "a");
    }

    #[test]
    fn diff_reads_the_frozen_index_and_base() {
        for split in [false, true] {
            let (dir, repo) = initial();
            if split {
                git(&repo, &["update-index", "--split-index"]);
            }
            let a = dir.path().join("a");
            fs::write(&a, SAMPLE).unwrap();
            git(&repo, &["add", "a"]);
            fs::write(&a, "unstaged\n").unwrap();
            let target = SecretTarget::Index;
            let input = repo.freeze_secret_input(&target).unwrap();
            let original = repo.local().index_path();
            let saved = fs::read(&original).unwrap();
            // The freeze/scan boundary is synchronous: replace one input only
            // while diff runs, then restore it before comparing the live state.
            let tree = git(&repo, &["write-tree"]);
            let other = git(&repo, &["commit-tree", &tree, "-m", "temporary"]);
            git(&repo, &["read-tree", "HEAD"]);
            sees_original(&repo, &input);
            fs::write(&original, &saved).unwrap();
            assert!(input.state == repo.capture_secret_state(&target).unwrap());
            git(&repo, &["update-ref", "HEAD", &other]);
            sees_original(&repo, &input);
            git(&repo, &["update-ref", "HEAD", &input.base]);
            assert!(input.state == repo.capture_secret_state(&target).unwrap());
            git(&repo, &["checkout", "-qb", "same"]);
            assert!(
                !input
                    .state
                    .same_head_and_target(&repo.capture_secret_state(&target).unwrap())
            );
            git(&repo, &["checkout", "-q", "--detach"]);
            let detached = repo.freeze_secret_input(&target).unwrap();
            assert!(detached.state.reference.is_none());
            sees_original(&repo, &detached);
        }
    }

    #[test]
    fn first_commit_uses_the_empty_tree() {
        let (dir, repo) = repository();
        fs::write(dir.path().join("a"), SAMPLE).unwrap();
        git(&repo, &["add", "a"]);
        let input = repo.freeze_secret_input(&SecretTarget::Index).unwrap();
        assert!(input.state.head.is_none());
        assert_eq!(input.base, repo.local().empty_tree().id.to_string());
        git(&repo, &["read-tree", "--empty"]);
        sees_original(&repo, &input);
    }

    #[test]
    fn frozen_partial_list_keeps_private_objects_and_its_own_index() {
        let (dir, repo) = initial();
        git(&repo, &["config", "core.splitIndex", "true"]);
        fs::write(dir.path().join("a"), format!("{SAMPLE}not selected\n")).unwrap();
        let patch = format!("--- a/a\n+++ b/a\n@@ -1 +1 @@\n-clean\n+{SAMPLE}");
        let commands = [
            GitCommand::new(["read-tree", "HEAD"]).env_path("GIT_INDEX_FILE", dir.path().join("list")),
            GitCommand::new(["apply", "--cached", "-"])
                .input(patch)
                .env_path("GIT_INDEX_FILE", dir.path().join("list")),
        ];
        let list = repo.changelist_check_index(&commands).unwrap();
        let input = repo.freeze_secret_input(&SecretTarget::Changelist(&list)).unwrap();
        assert!(
            input.state
                == repo
                    .capture_secret_state(&SecretTarget::ActualList(&list.path()))
                    .unwrap()
        );
        let id = input.state.entries[0].id.to_string();
        assert!(
            !repo
                .spawn(&GitCommand::new(["cat-file", "-e", &id]), None)
                .unwrap()
                .status
                .success()
        );
        repo.run(&list.command(GitCommand::new(["read-tree", "HEAD"]))).unwrap();
        assert!(input.state != repo.capture_secret_state(&SecretTarget::Changelist(&list)).unwrap());
        drop(list);
        sees_original(&repo, &input);
        assert_eq!(git(&repo, &["show", ":a"]), "clean");
    }

    #[test]
    fn only_checks_selected_content_and_remembers_every_staged_oid() {
        let (dir, repo) = initial();
        let selected = vec!["a".to_owned()];
        let target = SecretTarget::Only(&selected);
        fs::write(dir.path().join("a"), "staged\n").unwrap();
        fs::write(dir.path().join("b"), SAMPLE).unwrap();
        git(&repo, &["add", "a", "b"]);
        fs::write(dir.path().join("a"), format!("from worktree\n{SAMPLE}")).unwrap();
        let input = repo.freeze_secret_input(&target).unwrap();
        sees_original(&repo, &input);
        assert!(input.state == repo.capture_secret_state(&target).unwrap());
        fs::write(dir.path().join("b"), "different\n").unwrap();
        git(&repo, &["add", "b"]);
        let now = repo.capture_secret_state(&target).unwrap();
        assert!(input.state.entries == now.entries);
        assert!(input.state != now);
        assert_eq!(git(&repo, &["show", ":a"]), "staged");
        assert_eq!(git(&repo, &["show", ":b"]), "different");
    }

    #[test]
    fn only_applies_filters_and_literal_paths_like_the_actual_commit() {
        let (dir, repo) = initial();
        let selected = "b[1]).clean";
        let other = "b1).clean";
        fs::write(dir.path().join(".gitattributes"), "*.clean filter=upper\n").unwrap();
        git(&repo, &["config", "filter.upper.clean", "tr a-z A-Z"]);
        git(&repo, &["config", "filter.upper.required", "true"]);
        git(&repo, &["mv", "a", selected]);
        fs::write(dir.path().join(selected), SAMPLE.to_lowercase()).unwrap();
        fs::write(dir.path().join(other), SAMPLE).unwrap();
        git(&repo, &["add", "-A"]);
        let paths = [selected.to_owned(), "a".to_owned()];
        let input = repo.freeze_secret_input(&SecretTarget::Only(&paths)).unwrap();
        let report = repo.scan_frozen(&input).unwrap();
        assert_eq!(report.findings.len(), 1);
        assert_eq!(report.findings[0].path, selected);
        assert_eq!(input.state.entries.len(), 1);
        let expected = input.state.entries[0].id.to_string();
        git(
            &repo,
            &["commit", "--only", "-qm", "selected", "--", &literal(selected), "a"],
        );
        assert_eq!(git(&repo, &["ls-tree", "--name-only", "HEAD"]), selected);
        assert_eq!(git(&repo, &["rev-parse", &format!("HEAD:{selected}")]), expected);
    }

    #[test]
    fn effective_flags_survive_the_copy_and_affect_equality() {
        let (dir, repo) = initial();
        fs::write(dir.path().join("b"), "").unwrap();
        git(&repo, &["add", "-N", "b"]);
        let target = SecretTarget::Index;
        let intent = repo.freeze_secret_input(&target).unwrap();
        git(&repo, &["add", "b"]);
        let staged = repo.freeze_secret_input(&target).unwrap();
        assert_eq!(intent.state.entries[1].id, staged.state.entries[1].id);
        assert!(intent.state != staged.state);
        git(&repo, &["update-index", "--assume-unchanged", "a"]);
        let hidden = repo.freeze_secret_input(&target).unwrap();
        assert!(hidden.state != staged.state);
        git(&repo, &["update-index", "--skip-worktree", "b"]);
        assert!(hidden.state != repo.freeze_secret_input(&target).unwrap().state);
    }
}
