//! Keep the metadata used for confirmation and the bytes Git reads in sync.
//! Only the metadata survives a check. Never commit from the scanner's index.

use std::collections::HashSet;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

use gix::index::entry::{Flags, Mode};

use sha2::{Digest, Sha256};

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
struct Staged {
    selected: [u8; 32],
    outside: [u8; 32],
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
    entries: [u8; 32],
    // --only uses working files. Also protect every real staged entry on retry.
    real: Option<Staged>,
}

impl SecretState {
    pub(crate) fn index_fingerprint(&self) -> String {
        let mut digest = Sha256::new();
        if let Some(real) = &self.real {
            digest.update(real.selected);
            digest.update(real.outside);
        } else {
            digest.update(self.entries);
        }
        use std::fmt::Write as _;
        let mut hex = String::with_capacity(64);
        for byte in digest.finalize() {
            write!(hex, "{byte:02x}").unwrap();
        }
        hex
    }

    /// Only the pre-Undo snapshot may legitimately precede Fix's own staging.
    pub(crate) fn verify_staged_selection(&self) -> Result<()> {
        if self.real.as_ref().is_some_and(|real| real.selected != self.entries) {
            return Err(changed());
        }
        Ok(())
    }

    /// The first Fix retry without Undo may stage only the selected paths.
    pub(crate) fn same_selected_files(&self, other: &Self) -> bool {
        matches!((&self.real, &other.real), (Some(a), Some(b)) if a.outside == b.outside)
            && self.same_head_and_target(other)
            && self.entries == other.entries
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

// Separate selected and other paths so a NoUndo retry can stage exactly the
// reviewed selection. Bind every field that changes what Git would commit.
fn entries(index: &gix::index::File, selected: Option<&HashSet<&[u8]>>, keep_outside: bool) -> Result<Staged> {
    let (mut included, mut outside) = (Sha256::new(), Sha256::new());
    for (i, e) in index.entries().iter().enumerate() {
        if i.is_multiple_of(4096) {
            check_stop()?;
        }
        if e.mode == Mode::DIR {
            return Err(scan_error("sparse directory entries cannot be checked"));
        }
        let path: &[u8] = e.path(index);
        let hash = if selected.is_some_and(|paths| !paths.contains(path)) {
            if !keep_outside {
                continue;
            }
            &mut outside
        } else {
            &mut included
        };
        let flags = e.flags & (Flags::INTENT_TO_ADD | Flags::ASSUME_VALID | Flags::SKIP_WORKTREE);
        hash.update((path.len() as u64).to_le_bytes());
        hash.update(path);
        hash.update([e.id.as_slice().len() as u8, e.stage() as u8]);
        hash.update(e.id.as_slice());
        hash.update(e.mode.bits().to_le_bytes());
        hash.update(flags.bits().to_le_bytes());
    }
    Ok(Staged {
        selected: included.finalize().into(),
        outside: outside.finalize().into(),
    })
}

fn git_line(bytes: &[u8]) -> Option<&[u8]> {
    bytes.strip_suffix(b"\r\n").or_else(|| bytes.strip_suffix(b"\n"))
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
            let head = self.secret_head()?;
            let index = match target {
                SecretTarget::Changelist(list) => CheckIndex::new(self, Some(list))?,
                SecretTarget::Index if head.1.is_some() => CheckIndex::read_only()?,
                _ => CheckIndex::new(self, None)?,
            };
            let state = self.secret_snapshot(target, Some(&index), head)?;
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
            // A single parsed index supplies both the digest and the private copy.
            // Verify live files independently immediately before the write.
            Ok(FrozenInput { state, index, base })
        })
    }

    pub(crate) fn capture_secret_state(&self, target: &SecretTarget) -> Result<SecretState> {
        guarded(|| self.secret_snapshot(target, None, self.secret_head()?))
    }

    // Resolve again before the write. gix's gitoxide.core.indexFile override
    // does not apply to git commit, and git_path() caches and trims the result.
    fn secret_index_path(&self) -> Result<PathBuf> {
        let command = GitCommand::new(["rev-parse", "--git-path", "index"]).require_eof();
        let output = self.spawn(&command, None)?;
        // On Unix a trailing CR can belong to the actual index filename.
        let path = if cfg!(windows) {
            git_line(&output.stdout)
        } else {
            output.stdout.strip_suffix(b"\n")
        }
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
        (reference, head): (Option<Vec<u8>>, Option<String>),
    ) -> Result<SecretState> {
        check_stop()?;
        let revision = secret_rules_revision();

        let local = self.local();
        let (source, path) = match target {
            SecretTarget::Index => (Source::Index, self.secret_index_path()?),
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
            let selected = paths.iter().map(|p| p.as_bytes()).collect();
            let checked = entries(&index, Some(&selected), true)?;
            (
                self.only_entries(out, &mut index, &selected, base, paths)?,
                Some(checked),
            )
        } else {
            let checked = entries(&index, None, false)?.selected;
            if let Some(out) = frozen {
                Self::copy_index(&index, out)?;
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
        selected: &HashSet<&[u8]>,
        base: &str,
        paths: &[String],
    ) -> Result<[u8; 32]> {
        if paths.is_empty() || paths.iter().any(|p| p.is_empty() || p.contains('\0')) {
            return Err(scan_error("no files selected to amend"));
        }
        // Git commit --only updates the live index and then an index from HEAD.
        // Either can supply missing .gitattributes, depending on the stat cache.
        // Both must produce exactly the same blobs, modes and deletions.
        let mut reset = Vec::with_capacity(paths.len());
        for (i, entry) in index.entries().iter().enumerate() {
            let path: &[u8] = entry.path(index);
            if selected.contains(path) {
                if entry.flags.intersects(Flags::ASSUME_VALID | Flags::SKIP_WORKTREE) {
                    return Err(changed());
                }
                reset.push(i);
            }
        }
        // Force Git to reevaluate filters and modes even on a stat cache hit.
        for i in reset {
            index.entries_mut()[i].stat = Default::default();
        }
        let live = CheckIndex::new(self, None)?;
        Self::copy_index(index, &live)?;
        self.run(&out.command(GitCommand::new(["read-tree", base])))?;
        let mut input = paths.join("\0");
        input.push('\0');
        let update = |scratch: &CheckIndex| -> Result<[u8; 32]> {
            let cmd = GitCommand::new(["update-index", "--add", "--remove", "-z", "--stdin"]);
            self.run_with_input(&scratch.command(cmd), Some(input.as_bytes()))?;
            self.secret_entries(scratch, Some(selected))
        };
        let result = update(&live)?;
        if result != update(out)? {
            return Err(Error::Changed(
                "Git would stage different versions of the selected files. Review their attributes and modes before adding them to the last commit.".into(),
            ));
        }
        Ok(result)
    }

    fn secret_entries(&self, index: &CheckIndex, selected: Option<&HashSet<&[u8]>>) -> Result<[u8; 32]> {
        let file = gix::index::File::at(index.path(), self.local().object_hash(), false, Default::default())
            .map_err(Error::git)?;
        Ok(entries(&file, selected, false)?.selected)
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
        let out = self.spawn(
            &GitCommand::new(["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"]).require_eof(),
            None,
        )?;
        let (reference, head) = if out.status.success() {
            // Git reference names are bytes. Only the object ID must be ASCII.
            let nl = out
                .stdout
                .iter()
                .position(|&b| b == b'\n')
                .ok_or_else(|| scan_error("invalid HEAD"))?;
            let (id, name) = out.stdout.split_at(nl + 1);
            let id = git_line(id)
                .and_then(|bytes| std::str::from_utf8(bytes).ok())
                .filter(|id| is_oid(id))
                .ok_or_else(|| scan_error("invalid HEAD"))?;
            let name = git_line(name)
                .filter(|r| !r.contains(&b'\n') && (*r == b"HEAD" || r.starts_with(b"refs/")))
                .ok_or_else(|| scan_error("invalid HEAD"))?;
            ((name != b"HEAD").then(|| name.to_vec()), Some(id.to_owned()))
        } else {
            // An unborn branch has a name but no object to resolve.
            let name = self.spawn(
                &GitCommand::new(["symbolic-ref", "--quiet", "HEAD"]).require_eof(),
                None,
            )?;
            let id = self.spawn(
                &GitCommand::new(["rev-parse", "--verify", "--quiet", "HEAD"]).require_eof(),
                None,
            )?;
            let reference = git_line(&name.stdout)
                .filter(|r| {
                    name.status.success()
                        && r.starts_with(b"refs/")
                        && id.status.code() == Some(1)
                        && id.stdout.is_empty()
                })
                .ok_or_else(|| scan_error("could not read HEAD"))?;
            (Some(reference.to_vec()), None)
        };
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

    #[test]
    fn git_output_keeps_path_spaces_but_drops_windows_line_endings() {
        assert_eq!(git_line(b"path \r\n"), Some(&b"path "[..]));
        assert_eq!(git_line(b"refs/heads/main\n"), Some(&b"refs/heads/main"[..]));
        assert_eq!(git_line(b"truncated"), None);
    }

    #[test]
    fn a_sparse_directory_is_never_silently_excluded() {
        let (dir, repo) = initial();
        fs::create_dir(dir.path().join("outside")).unwrap();
        fs::write(dir.path().join("outside/file"), SAMPLE).unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-qm", "outside"]);
        git(&repo, &["sparse-checkout", "set", "--cone", "--sparse-index", "inside"]);
        assert!(git(&repo, &["ls-files", "--sparse"]).contains("outside/"));
        assert!(matches!(repo.staged_secrets(), Err(Error::SecretScan { .. })));
    }

    #[test]
    fn checks_sha256_and_reftable_with_unborn_attached_and_detached_head() {
        for option in ["--object-format=sha256", "--ref-format=reftable"] {
            let dir = tempfile::tempdir().unwrap();
            if crate::cli::run_in(dir.path(), &GitCommand::new(["init", "-q", "-b", "main", option]), None).is_err() {
                continue; // Older Git.
            }
            let repo = Repo::open(dir.path()).unwrap();
            git(&repo, &["config", "user.name", "Test"]);
            git(&repo, &["config", "user.email", "test@example.org"]);
            git(&repo, &["config", "commit.gpgSign", "false"]);
            fs::write(dir.path().join("demo.env"), SAMPLE).unwrap();
            git(&repo, &["add", "."]);
            assert_eq!(repo.staged_secrets().unwrap().len(), 1);
            git(&repo, &["commit", "-qm", "base"]);
            fs::write(dir.path().join("next.env"), SAMPLE).unwrap();
            git(&repo, &["add", "."]);
            assert_eq!(repo.staged_secrets().unwrap().len(), 1);
            #[cfg(unix)]
            {
                use std::os::unix::ffi::OsStrExt;
                // APFS rejects invalid UTF-8 filenames. Reftable keeps raw names inside
                // the table, so the byte-preservation check still runs there on macOS.
                let name: &[u8] = if cfg!(target_os = "macos") && !repo.uses_reftable() {
                    "topic-β".as_bytes()
                } else {
                    b"topic-\xff"
                };
                let status = std::process::Command::new("git")
                    .current_dir(dir.path())
                    .args(["branch", "-m"])
                    .arg(std::ffi::OsStr::from_bytes(name))
                    .status()
                    .unwrap();
                assert!(status.success());
                assert_eq!(repo.secret_head().unwrap().0.unwrap(), [b"refs/heads/", name].concat());
                assert_eq!(repo.staged_secrets().unwrap().len(), 1);
            }
            git(&repo, &["checkout", "--detach", "-q"]);
            let frozen = repo.freeze_secret_input(&SecretTarget::Index).unwrap();
            assert!(frozen.state.reference.is_none());
            assert_eq!(repo.scan_frozen(&frozen).unwrap().findings[0].path, "next.env");
        }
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
        let id = repo
            .run(&list.command(GitCommand::new(["rev-parse", ":a"])))
            .unwrap()
            .stdout
            .trim()
            .to_owned();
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
        let expected = repo
            .run(
                &input
                    .index
                    .command(GitCommand::new(["rev-parse", &format!(":{selected}")])),
            )
            .unwrap()
            .stdout
            .trim()
            .to_owned();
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
        let oid = |input: &FrozenInput| {
            repo.run(&input.index.command(GitCommand::new(["rev-parse", ":b"])))
                .unwrap()
                .stdout
        };
        assert_eq!(oid(&intent), oid(&staged));
        assert!(intent.state != staged.state);
        git(&repo, &["update-index", "--assume-unchanged", "a"]);
        let hidden = repo.freeze_secret_input(&target).unwrap();
        assert!(hidden.state != staged.state);
        git(&repo, &["update-index", "--skip-worktree", "b"]);
        assert!(hidden.state != repo.freeze_secret_input(&target).unwrap().state);
    }
}
