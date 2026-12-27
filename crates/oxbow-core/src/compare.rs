//! Comparing two branches, tags or commits: what each has that the other doesn't, where they
//! split, and the files that differ.
//!
//! Since Split (`git diff A...B`) shows what B changed after it left A; Tip to Tip (`git diff
//! A..B`) compares the two latest states directly, so A's newer work shows up undone.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};

use serde::{Deserialize, Serialize};

use crate::cli::{GitCommand, literal};
use crate::commit::{FileChange, FileStatus};
use crate::error::{Error, Result};
use crate::repo::Repo;

mod base;
mod working;

pub use working::{WorkingComparison, WorkingScope};

pub(crate) fn is_commit_hex(name: &str) -> bool {
    (4..=64).contains(&name.len()) && name.bytes().all(|byte| byte.is_ascii_hexdigit())
}

// A reversed rename starts at the name recorded by git log --name-only on Base.
// For copies the original is a different file and must not supply the commit.
fn base_path(file: &FileChange) -> &str {
    if file.status == FileStatus::Renamed {
        file.old_path.as_deref().unwrap_or(&file.path)
    } else {
        &file.path
    }
}

/// At most this many commits of each side are listed.
const LIMIT: usize = 500;

/// Paths looked for in one `git log` past the newest [`LIMIT`] commits.
const TOUCHED_BATCH: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CompareMode {
    /// From the common ancestor to the compared side: `git diff A...B`.
    Split,
    /// From one tip to the other: `git diff A..B`.
    Tips,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompareCommit {
    pub id: String,
    pub summary: String,
    pub author_name: String,
    pub time: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompareFile {
    #[serde(flatten)]
    pub file: FileChange,
    /// The newest commit that touched the file on the compared side, or on Base for only_base.
    pub last: Option<String>,
    /// Tip to Tip only: the difference comes from the base side's newer commits alone.
    pub only_base: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Comparison {
    /// Set for Operation Log → Commit when there is no first parent.
    pub root_commit: bool,
    pub base_id: String,
    pub target_id: String,
    /// Where the two split; none for unrelated histories.
    pub merge_base: Option<CompareCommit>,
    /// Commits only the compared side has (`git log base..target`), newest first.
    pub ahead: Vec<CompareCommit>,
    /// Commits only the base has (`git log target..base`), newest first.
    pub behind: Vec<CompareCommit>,
    pub ahead_count: usize,
    pub behind_count: usize,
    /// The mode used: Since Split needs a common ancestor, so unrelated histories compare tips.
    pub mode: CompareMode,
    /// The commit the diff starts from: the split point, or the base's tip.
    pub from: String,
    pub files: Vec<CompareFile>,
    /// The diff as one would type it: `git diff main...feature`.
    pub command: String,
    /// Keep the scratch trees alive across separate requests for pages, counts and blobs.
    #[serde(skip)]
    pub snapshot: Option<Arc<Snapshot>>,
}

/// A private object store. Git and gix can both read the original repository
/// through info/alternates, but any new blob or tree lives only here.
pub(crate) struct ScratchObjects(tempfile::TempDir);

impl ScratchObjects {
    pub(crate) fn command(&self, command: GitCommand) -> GitCommand {
        command.env_path("GIT_OBJECT_DIRECTORY", self.0.path())
    }
}

/// The private object store of a displayed comparison.
pub struct Snapshot {
    from: String,
    to: String,
    objects: Arc<gix::odb::Store>,
    dir: ScratchObjects,
}

impl std::fmt::Debug for Snapshot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Snapshot")
            .field("from", &self.from)
            .field("to", &self.to)
            .finish_non_exhaustive()
    }
}

impl Snapshot {
    fn contains(&self, oid: gix::ObjectId) -> bool {
        gix::odb::loose::Store::at(self.dir.0.path(), oid.kind()).contains(&oid)
    }

    fn local(&self, repo: &Repo) -> gix::Repository {
        let mut local = repo.local();
        local.objects = gix::OdbHandle::new(gix::odb::Cache::from(self.objects.to_handle()), local.object_hash());
        local.object_cache_size_if_unset(crate::repo::OBJECT_CACHE_BYTES);
        local
    }
}

/// A lookup shared across reloads. Only displayed comparisons and their readers
/// own the stores, so another tab can neither evict them nor keep them alive.
#[derive(Clone, Default)]
pub(crate) struct ComparisonCache(Arc<Mutex<Vec<Weak<Snapshot>>>>);

impl Repo {
    pub(crate) fn scratch_objects(&self) -> Result<ScratchObjects> {
        let dir = crate::cli::private_temp_folder("oxbow-objects-").map_err(Error::git)?;
        let info = dir.path().join("info");
        std::fs::create_dir(&info).map_err(Error::git)?;
        let path = std::path::absolute(self.common_dir().join("objects")).map_err(Error::git)?;
        let path = gix::path::into_bstr(path).map_err(Error::git)?;
        let alternate = gix::quote::ansi_c::quote(&path);
        std::fs::write(info.join("alternates"), &alternate[..]).map_err(Error::git)?;
        Ok(ScratchObjects(dir))
    }

    pub(crate) fn comparison_repo(&self, from: &str, to: &str) -> (gix::Repository, Option<Arc<Snapshot>>) {
        let snapshot = self
            .comparisons
            .0
            .lock()
            .expect("comparisons lock")
            .iter()
            .filter_map(Weak::upgrade)
            .find(|pair| pair.from == from && pair.to == to);
        let local = snapshot
            .as_ref()
            .map_or_else(|| self.local(), |snapshot| snapshot.local(self));
        (local, snapshot)
    }

    /// Keep a batch alive between the header and content reads, even if its
    /// view is replaced while a different source in the batch is being read.
    pub(crate) fn pin_comparison_sources(&self, sources: &[crate::Source]) -> Vec<Arc<Snapshot>> {
        if !sources
            .iter()
            .any(|source| matches!(source, crate::Source::Blob { .. }))
        {
            return Vec::new();
        }
        let mut stores: Vec<_> = self
            .comparisons
            .0
            .lock()
            .expect("comparisons lock")
            .iter()
            .filter_map(Weak::upgrade)
            .collect();
        stores.retain(|snapshot| {
            sources.iter().any(|source| {
                let crate::Source::Blob { id } = source else {
                    return false;
                };
                gix::ObjectId::from_hex(id.as_bytes())
                    .is_ok_and(|oid| oid.kind() == self.object_hash() && snapshot.contains(oid))
            })
        });
        stores
    }

    pub(crate) fn comparison_blob(&self, oid: gix::ObjectId) -> Option<(gix::Repository, Arc<Snapshot>)> {
        let stores = self.comparisons.0.lock().expect("comparisons lock").clone();
        let snapshot = stores
            .iter()
            .filter_map(Weak::upgrade)
            .find(|snapshot| snapshot.contains(oid))?;
        Some((snapshot.local(self), snapshot))
    }

    pub(crate) fn snapshot_comparison(
        &self,
        from: String,
        to: String,
        command: String,
        dir: ScratchObjects,
    ) -> Result<Comparison> {
        let comparison = self.prepare_snapshot(from, to, command, dir)?;
        self.register_snapshot(&comparison);
        Ok(comparison)
    }

    fn prepare_snapshot(&self, from: String, to: String, command: String, dir: ScratchObjects) -> Result<Comparison> {
        crate::cli::check_stop()?;
        let objects = gix::odb::at(dir.0.path(), self.local().object_hash())
            .map_err(Error::git)?
            .store();
        let snapshot = Arc::new(Snapshot {
            from: from.clone(),
            to: to.clone(),
            objects,
            dir,
        });
        let mut result = self.working_copy_comparison(&snapshot.local(self), from, to, command)?;
        crate::cli::check_stop()?;
        result.snapshot = Some(snapshot);
        Ok(result)
    }

    fn register_snapshot(&self, comparison: &Comparison) {
        let mut snapshots = self.comparisons.0.lock().expect("comparisons lock");
        snapshots.retain(|pair| pair.strong_count() > 0);
        snapshots.push(Arc::downgrade(comparison.snapshot.as_ref().expect("prepared snapshot")));
    }

    /// The comparison of `base` and `target`, its files without line counts: those come with
    /// the pages of the diff and from [`Repo::tree_files_with`].
    pub fn compare(&self, base: &str, target: &str, mode: CompareMode) -> Result<Comparison> {
        let base_id = self.compare_commit_id(base)?;
        let target_id = self.compare_commit_id(target)?;
        let merge_base = match self.run(&GitCommand::new(["merge-base", &base_id, &target_id])) {
            Ok(out) => Some(out.stdout.trim().to_owned()),
            Err(Error::Command { code: Some(1), .. }) => None,
            Err(err) => return Err(err),
        };
        let mode = if merge_base.is_none() { CompareMode::Tips } else { mode };

        let counts = self.run(&GitCommand::new([
            "rev-list",
            "--left-right",
            "--count",
            &format!("{base_id}...{target_id}"),
        ]))?;
        let mut numbers = counts
            .stdout
            .split_whitespace()
            .map(|n| n.parse::<usize>().unwrap_or(0));
        let behind_count = numbers.next().unwrap_or(0);
        let ahead_count = numbers.next().unwrap_or(0);

        let ahead = self.commits_between(&base_id, &target_id)?;
        let behind = self.commits_between(&target_id, &base_id)?;
        let merge_base = match &merge_base {
            Some(id) => self.commit_info(id)?,
            None => None,
        };

        let from = match (&mode, &merge_base) {
            (CompareMode::Split, Some(m)) => m.id.clone(),
            _ => base_id.clone(),
        };
        let changes = self.tree_files_with(&from, &target_id, None, &std::sync::atomic::AtomicBool::new(false))?;
        let paths: Vec<&str> = changes.iter().map(|f| f.path.as_str()).collect();
        let touched_ahead = self.touched(&base_id, &target_id, &paths)?;
        let touched_behind = match mode {
            CompareMode::Tips => {
                let left: Vec<&str> = changes
                    .iter()
                    .filter(|file| !touched_ahead.contains_key(&file.path))
                    .map(base_path)
                    .collect();
                self.touched(&target_id, &base_id, &left)?
            }
            CompareMode::Split => HashMap::new(),
        };
        let files = changes
            .into_iter()
            .map(|file| {
                let ahead = touched_ahead.get(&file.path);
                let last = ahead.or_else(|| touched_behind.get(base_path(&file))).cloned();
                let only_base = ahead.is_none() && last.is_some();
                CompareFile { file, last, only_base }
            })
            .collect();

        let dots = if mode == CompareMode::Split { "..." } else { ".." };
        let base = if is_commit_hex(base) { &base_id } else { base };
        let target = if is_commit_hex(target) { &target_id } else { target };
        let command = GitCommand::new(["diff".to_owned(), format!("{base}{dots}{target}")]).display();
        Ok(Comparison {
            root_commit: false,
            base_id,
            target_id,
            merge_base,
            ahead,
            behind,
            ahead_count,
            behind_count,
            mode,
            from,
            files,
            command,
            snapshot: None,
        })
    }

    /// Compare with Working Copy: the file `path` as `commit` has it, beside the file on disk.
    /// The other side is the commit's tree with only that file as it is on disk, written through
    /// a scratch index, so the diff has that file alone, however big the repository.
    pub fn compare_with_working_copy(&self, commit: &str, path: &str) -> Result<Comparison> {
        let commit_id = self.commit_id(commit)?;
        let scratch = self.scratch_index()?;
        let now = (|| {
            let with_scratch = |cmd: GitCommand| cmd.env_path("GIT_INDEX_FILE", &scratch);
            self.run(&with_scratch(GitCommand::new(["read-tree", &commit_id])))?;
            // -A: a file deleted since leaves the tree.
            self.run(&with_scratch(GitCommand::new(["add", "-A", "--", &literal(path)])))?;
            Ok::<_, Error>(
                self.run(&with_scratch(GitCommand::new(["write-tree"])))?
                    .stdout
                    .trim()
                    .to_owned(),
            )
        })();
        let _ = std::fs::remove_file(&scratch);
        let now = now?;
        let command = GitCommand::new([
            "diff".to_owned(),
            commit_id[..commit_id.len().min(7)].to_owned(),
            "--".to_owned(),
            path.to_owned(),
        ])
        .display();
        self.working_copy_comparison(&self.local(), commit_id, now, command)
    }

    fn working_copy_comparison(
        &self,
        repo: &gix::Repository,
        commit_id: String,
        now: String,
        command: String,
    ) -> Result<Comparison> {
        let files = self
            .comparison_files(repo, &commit_id, &now)?
            .into_iter()
            .map(|file| CompareFile {
                file,
                last: None,
                only_base: false,
            })
            .collect();
        Ok(Comparison {
            root_commit: false,
            base_id: commit_id.clone(),
            target_id: now,
            merge_base: None,
            ahead: Vec::new(),
            behind: Vec::new(),
            ahead_count: 0,
            behind_count: 0,
            mode: CompareMode::Tips,
            from: commit_id,
            files,
            command,
            snapshot: None,
        })
    }

    /// Full ref names from the picker must still name the same ref if it has since been deleted.
    pub(crate) fn compare_commit_id(&self, name: &str) -> Result<String> {
        let unknown = || Error::UnknownCommit(name.to_owned());
        if is_commit_hex(name) {
            return self.commit_from_hex_prefix(name, true).ok_or_else(unknown);
        }
        let bytes = gix::bstr::BStr::new(name);
        if !name.starts_with("refs/") || gix::validate::reference::name(bytes).is_err() {
            return self.commit_id(name);
        }
        let repo = self.local();
        if self.uses_reftable() {
            let out = self
                .run(&GitCommand::new(["show-ref", "--verify", "--hash", name]))
                .map_err(|_| unknown())?;
            let id = gix::ObjectId::from_hex(out.stdout.trim().as_bytes()).map_err(|_| unknown())?;
            let object = repo.find_object(id).map_err(|_| unknown())?;
            return Ok(object.peel_to_commit().map_err(|_| unknown())?.id.to_string());
        }
        let mut reference = repo
            .try_find_reference(name)
            .map_err(|_| unknown())?
            .filter(|reference| reference.name().as_bstr() == bytes)
            .ok_or_else(unknown)?;
        Ok(reference.peel_to_commit().map_err(|_| unknown())?.id().to_string())
    }

    /// Search object IDs directly; revision parsing can resolve a ref with the same name.
    pub(crate) fn commit_from_hex_prefix(&self, prefix: &str, peel_tags: bool) -> Option<String> {
        let out = self
            .run(&GitCommand::new(["rev-parse", &format!("--disambiguate={prefix}")]))
            .ok()?;
        let repo = self.local();
        let mut commits = out
            .stdout
            .lines()
            .filter_map(|line| gix::ObjectId::from_hex(line.as_bytes()).ok())
            .filter_map(|id| {
                let object = repo.find_object(id).ok()?;
                if peel_tags {
                    Some(object.peel_to_commit().ok()?.id)
                } else {
                    (object.kind == gix::object::Kind::Commit).then_some(id)
                }
            });
        let commit = commits.next()?;
        (!commits.any(|other| other != commit)).then(|| commit.to_string())
    }

    /// The commit a branch, tag or SHA names.
    pub(crate) fn commit_id(&self, name: &str) -> Result<String> {
        let out = self
            .run(&GitCommand::new([
                "rev-parse",
                "--verify",
                "--quiet",
                "--end-of-options",
                &format!("{name}^{{commit}}"),
            ]))
            .map_err(|_| Error::UnknownCommit(name.to_owned()))?;
        Ok(out.stdout.trim().to_owned())
    }

    /// Commits `to` has that `from` doesn't, newest first.
    fn commits_between(&self, from: &str, to: &str) -> Result<Vec<CompareCommit>> {
        let out = self.run(&GitCommand::new([
            "log".to_owned(),
            format!("--max-count={LIMIT}"),
            "--format=%H%x00%s%x00%an%x00%at".to_owned(),
            format!("{from}..{to}"),
        ]))?;
        Ok(out.stdout.lines().filter_map(parse_commit).collect())
    }

    fn commit_info(&self, id: &str) -> Result<Option<CompareCommit>> {
        let out = self.run(&GitCommand::new(["log", "-1", "--format=%H%x00%s%x00%an%x00%at", id]))?;
        Ok(out.stdout.lines().next().and_then(parse_commit))
    }

    /// Which of `paths` the commits in `from..to` touched, each with the newest commit that did.
    /// The newest [`LIMIT`] commits are read whole; paths none of them touched are looked for
    /// further back, so a file changed only in an old commit still gets it.
    fn touched(&self, from: &str, to: &str, paths: &[&str]) -> Result<HashMap<String, String>> {
        if paths.is_empty() {
            return Ok(HashMap::new());
        }
        let (mut files, walked) = self.touched_by(from, to, Some(LIMIT), &[])?;
        if walked >= LIMIT {
            let older: Vec<&str> = paths.iter().copied().filter(|p| !files.contains_key(*p)).collect();
            // In batches, to keep each command line short.
            for batch in older.chunks(TOUCHED_BATCH) {
                for (path, id) in self.touched_by(from, to, None, batch)?.0 {
                    files.entry(path).or_insert(id);
                }
            }
        }
        Ok(files)
    }

    /// The files the commits in `from..to` touched, newest first, at most `max` commits of them,
    /// only `paths` when given; and how many commits were read.
    fn touched_by(
        &self,
        from: &str,
        to: &str,
        max: Option<usize>,
        paths: &[&str],
    ) -> Result<(HashMap<String, String>, usize)> {
        let mut args = vec!["log".to_owned()];
        if let Some(max) = max {
            args.push(format!("--max-count={max}"));
        }
        args.extend([
            // The names as they are, not quoted, as the diff has them.
            "-z".to_owned(),
            "--format=%x00%H".to_owned(),
            "--name-only".to_owned(),
            "--end-of-options".to_owned(),
            format!("{from}..{to}"),
            "--".to_owned(),
        ]);
        args.extend(paths.iter().map(|p| crate::cli::literal(p)));
        let out = self.run(&GitCommand::new(args))?;
        let hits = crate::search::parse_log(&out.stdout);
        let walked = hits.len();
        let mut files = HashMap::new();
        for hit in hits {
            for path in hit.files {
                files.entry(path).or_insert_with(|| hit.id.clone());
            }
        }
        Ok((files, walked))
    }
}

fn parse_commit(line: &str) -> Option<CompareCommit> {
    let mut parts = line.split('\0');
    let id = parts.next()?.trim().to_owned();
    if id.is_empty() {
        return None;
    }
    Some(CompareCommit {
        id,
        summary: parts.next().unwrap_or_default().to_owned(),
        author_name: parts.next().unwrap_or_default().to_owned(),
        time: parts.next().and_then(|t| t.trim().parse().ok()).unwrap_or(0),
    })
}

#[test]
fn scratch_objects_live_until_the_last_comparison_reader_finishes() {
    let dir = tempfile::tempdir().unwrap();
    crate::cli::run_in(dir.path(), &GitCommand::new(["init", "-q"]), None).unwrap();
    let repo = Repo::open(dir.path()).unwrap();
    let empty = repo.local().empty_tree().id.to_string();
    let compare = |name| {
        let objects = repo.scratch_objects().unwrap();
        let path = objects.0.path().to_owned();
        let blob = repo
            .run_with_input(
                &objects.command(GitCommand::new(["hash-object", "-w", "--stdin"])),
                Some(format!("data {name}").as_bytes()),
            )
            .unwrap();
        let blob = blob.stdout.trim();
        let input = format!("100644 blob {blob}\t{name}\n");
        let tree = repo
            .run_with_input(&objects.command(GitCommand::new(["mktree"])), Some(input.as_bytes()))
            .unwrap();
        let pair = repo
            .snapshot_comparison(empty.clone(), tree.stdout.trim().to_owned(), String::new(), objects)
            .unwrap();
        (path, pair, blob.parse().unwrap())
    };
    let (first, shown, blob) = compare(0);
    let others: Vec<_> = (1..=4).map(compare).collect();
    // The first page is requested only after four other comparisons have opened.
    let fresh = repo.reopen().unwrap();
    let (local, read) = fresh.comparison_repo(&empty, &shown.target_id);
    assert!(
        local
            .find_tree(shown.target_id.parse::<gix::ObjectId>().unwrap())
            .is_ok()
    );
    assert_eq!(
        fresh.comparison_blob(blob).unwrap().0.find_blob(blob).unwrap().data,
        b"data 0"
    );
    let (other, second_tab, _) = compare(0);
    let source = crate::Source::Blob { id: blob.to_string() };
    let reader = fresh.pin_comparison_sources(std::slice::from_ref(&source));
    drop((shown, second_tab));
    assert!(first.is_dir());
    drop((local, read));
    assert_eq!(fresh.read_source(&source).unwrap(), b"data 0");
    drop(reader);
    assert!(!other.exists());
    assert!(!first.exists());
    assert!(fresh.comparison_blob(blob).is_none());
    assert!(others.iter().all(|(path, _, _)| path.is_dir()));
}
