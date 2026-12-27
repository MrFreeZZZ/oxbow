//! `git worktree`: more working folders for one repository, each with its own branch checked
//! out, so a hotfix or a review doesn't need stashing and switching. Commits, branches and
//! stashes are shared; `HEAD`, the staging area and the files are each folder's own.
//!
//! The list is git's own (`git worktree list --porcelain`), so worktrees made in a terminal show
//! too. Adding, removing, locking, pruning and repairing are [`crate::worktree::Action`]s like
//! every other change.

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::cli::GitCommand;
use crate::error::Result;
use crate::repo::{HeadInfo, Repo, branch_label};

mod copy;
pub use copy::{WORKTREE_FILES_CONFIG, WorktreeCopy, validate_worktree_files};

/// One working folder of the repository.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    /// Where it is, as git has it.
    pub path: String,
    /// The folder's name, how Oxbow calls it.
    pub name: String,
    /// The checked-out branch; `None` when `HEAD` is detached there.
    pub branch: Option<String>,
    /// The commit checked out there; `None` before the first commit.
    pub head: Option<String>,
    /// The main working folder, the one that holds the repository (`.git`); it can't be removed.
    pub main: bool,
    /// The folder open here.
    pub current: bool,
    /// Locked, so git doesn't prune or remove it: the reason given, empty when none was.
    pub locked: Option<String>,
    /// The folder is gone: moved, deleted, or on a drive that isn't connected.
    pub missing: bool,
    /// Files with uncommitted changes there, untracked ones included. Not counted for the folder
    /// open here (History has its own row for those) or a missing one: 0. `None` when `git
    /// status` failed there, which is not the same as no changes: `status_error` says why.
    pub changed: Option<usize>,
    /// Why `changed` isn't known.
    pub status_error: Option<String>,
    /// `changed` isn't read yet: [`Repo::folder_states`] reads it after the history.
    pub pending: bool,
}

impl Repo {
    /// Every working folder of the repository, the main one first, as `git worktree list` has
    /// them, with their counts of changed files. A bare main repository is left out: it has no
    /// folder to work in.
    pub fn worktrees(&self) -> Result<Vec<Worktree>> {
        let mut list = self.worktree_list()?;
        self.fill_folders(&mut list, &mut [])?;
        Ok(list)
    }

    /// [`Repo::worktrees`] without counting their changed files, which takes a `git status` in
    /// each: the other folders that are there are [`Worktree::pending`].
    pub fn worktree_list(&self) -> Result<Vec<Worktree>> {
        Ok(self.place_worktrees(self.listed_worktrees()?))
    }

    /// git's own list of the worktrees, before their folders are looked at.
    pub(crate) fn listed_worktrees(&self) -> Result<Vec<Worktree>> {
        if !crate::config::git_at_least(2, 36) {
            return Ok(self.worktree_records()?.0);
        }
        let out = self.run(&GitCommand::new(["worktree", "list", "--porcelain", "-z"]))?;
        Ok(parse_list(&out.stdout))
    }

    /// A partial list is unsafe for moving branches. Count the bare main
    /// repository too when comparing Git's records with worktrees on disk.
    pub(crate) fn checked_worktrees(&self) -> Result<(Vec<Worktree>, usize)> {
        let (trees, count) = self.worktree_records()?;
        Ok((self.place_worktrees(trees), count))
    }

    fn worktree_records(&self) -> Result<(Vec<Worktree>, usize)> {
        let nul = crate::config::git_at_least(2, 36);
        let mut args = vec!["worktree", "list", "--porcelain"];
        if nul {
            args.push("-z");
        }
        let out = self.run(&GitCommand::new(args))?;
        let invalid = || crate::Error::Git("Incomplete Git worktree list.".into());
        if !out.stderr.is_empty() || out.stdout.contains('\u{fffd}') {
            return Err(invalid());
        }
        // Before -z, paths could contain unescaped line breaks. Require a
        // complete, unambiguous record layout before using any parsed path.
        let records = if nul {
            out.stdout
        } else if out.stdout.contains(['\0', '\r']) {
            return Err(invalid());
        } else {
            out.stdout.replace('\n', "\0")
        };
        let mut count = 0;
        for record in records.strip_suffix("\0\0").ok_or_else(invalid)?.split("\0\0") {
            let mut fields = record.split('\0');
            if fields
                .next()
                .and_then(|s| s.strip_prefix("worktree "))
                .is_none_or(str::is_empty)
            {
                return Err(invalid());
            }
            let state = fields.next().ok_or_else(invalid)?;
            if state == "bare" && count == 0 && fields.next().is_none() {
                count += 1;
                continue;
            }
            if !state.strip_prefix("HEAD ").is_some_and(|id| {
                id.len() == self.object_hash().len_in_hex() && id.bytes().all(|b| b.is_ascii_hexdigit())
            }) {
                return Err(invalid());
            }
            let branch = fields.next().ok_or_else(invalid)?;
            if branch != "detached" && branch.strip_prefix("branch refs/heads/").is_none_or(str::is_empty) {
                return Err(invalid());
            }
            if fields.any(|field| !matches!(field.split(' ').next(), Some("locked" | "prunable"))) {
                return Err(invalid());
            }
            count += 1;
        }
        Ok((parse_list(&records), count))
    }

    /// Look at the folders of git's list: gone, the one open here, or to be read.
    pub(crate) fn place_worktrees(&self, mut list: Vec<Worktree>) -> Vec<Worktree> {
        let here = canonical(self.workdir());
        for tree in list.iter_mut() {
            let path = Path::new(&tree.path);
            tree.missing = tree.missing || !path.is_dir();
            tree.current = !tree.missing && canonical(path) == here;
            if !tree.current && !tree.missing {
                tree.changed = None;
                tree.pending = true;
            }
        }
        list
    }

    /// Stands for what git's list of worktrees is made of besides the refs: the main folder's
    /// `HEAD`, each other one's record in `.git/worktrees` (where it is, its `HEAD`, a lock) and
    /// whether its folder is there.
    pub(crate) fn worktrees_print(&self, head: &HeadInfo) -> (u64, Option<Worktree>) {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        let common = self.common_dir();
        std::fs::read(common.join("HEAD")).ok().hash(&mut hasher);
        let entries = match std::fs::read_dir(common.join("worktrees")) {
            Ok(dir) => dir
                .map(|entry| entry.map(|e| e.path()))
                .collect::<std::io::Result<Vec<_>>>(),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(err) => Err(err),
        };
        // Keep Git's full listing for linked, nonstandard or unreadable layouts.
        let single = entries.as_ref().is_ok_and(Vec::is_empty)
            && common == self.workdir().join(".git")
            && common == self.git_dir();
        single.hash(&mut hasher);
        let mut records = entries.unwrap_or_default();
        records.sort();
        for record in records {
            record.hash(&mut hasher);
            for name in ["gitdir", "HEAD", "locked"] {
                std::fs::read(record.join(name)).ok().hash(&mut hasher);
            }
            // Relative to the record when git keeps worktrees by relative paths.
            let gitdir = std::fs::read_to_string(record.join("gitdir")).unwrap_or_default();
            record.join(gitdir.trim()).exists().hash(&mut hasher);
        }
        let main = single.then(|| {
            let path = canonical(self.workdir()).display().to_string();
            #[cfg(windows)]
            let path = windows_worktree_path(&path);
            Worktree {
                name: folder_name(&path),
                path,
                branch: head.branch.clone(),
                head: head.commit.clone(),
                main: true,
                current: true,
                locked: None,
                missing: false,
                changed: Some(0),
                status_error: None,
                pending: false,
            }
        });
        (hasher.finish(), main)
    }

    /// `path` as a command line here would take it: `../name` next to this folder, relative
    /// inside it, else in full.
    pub(crate) fn shown_path(&self, path: &str) -> String {
        let target = Path::new(path);
        let here = self.workdir();
        if let (Some(parent), Some(name)) = (target.parent(), target.file_name())
            && here.parent().is_some_and(|p| same(p, parent))
        {
            return format!("../{}", name.to_string_lossy());
        }
        if let Ok(inside) = target.strip_prefix(here)
            && !inside.as_os_str().is_empty()
        {
            return inside.display().to_string();
        }
        path.to_owned()
    }

    /// The commands of a new worktree at `path` with `branch` checked out; with `create`, a new
    /// branch of that name made at `start` (`HEAD` when missing).
    pub(crate) fn plan_worktree_add(
        &self,
        path: &str,
        branch: &str,
        create: bool,
        start: Option<&str>,
    ) -> Vec<GitCommand> {
        let shown = self.shown_path(path);
        let name = folder_name(path);
        if create {
            let mut args = vec![
                "worktree".to_owned(),
                "add".to_owned(),
                "-b".to_owned(),
                branch.to_owned(),
                shown,
            ];
            args.extend(start.map(|start| self.branch_revision(start)));
            let at = start.map_or("the current commit", branch_label);
            vec![GitCommand::new(args).comment(format!(
                "-b: create {branch} at {at} and check it out in the new folder {name}"
            ))]
        } else {
            vec![
                GitCommand::new(["worktree", "add", &shown, branch])
                    .comment(format!("a second working folder with {branch} checked out")),
            ]
        }
    }

    /// The commands that delete the worktree at `path`. `force` throws its uncommitted changes
    /// away; `stash` puts them in the stash first instead. A locked one is unlocked first.
    pub(crate) fn plan_worktree_remove(&self, path: &str, force: bool, stash: bool) -> Result<Vec<GitCommand>> {
        let shown = self.shown_path(path);
        let name = folder_name(path);
        let locked = self
            .worktree_list()?
            .iter()
            .any(|t| same_path(&t.path, path) && t.locked.is_some());
        let mut commands = Vec::new();
        if locked {
            commands
                .push(GitCommand::new(["worktree", "unlock", &shown]).comment("git doesn't remove a locked worktree"));
        }
        if stash {
            commands.push(
                GitCommand::new([
                    "-C",
                    &shown,
                    "stash",
                    "push",
                    "--include-untracked",
                    "-m",
                    &format!("{name} before removing it"),
                ])
                .comment("-C: run in that folder; its changes go to the stash, which every worktree shares"),
            );
        }
        commands.push(if force && !stash {
            GitCommand::new(["worktree", "remove", "--force", &shown])
                .comment("--force: also throws away the uncommitted changes in it")
        } else {
            GitCommand::new(["worktree", "remove", &shown])
                .comment("deletes the folder; the branch and its commits stay")
        });
        Ok(commands)
    }

    pub(crate) fn plan_worktree_lock(&self, path: &str, reason: Option<&str>) -> Vec<GitCommand> {
        let shown = self.shown_path(path);
        let mut args = vec!["worktree".to_owned(), "lock".to_owned()];
        if let Some(reason) = reason.map(str::trim).filter(|r| !r.is_empty()) {
            args.extend(["--reason".to_owned(), reason.to_owned()]);
        }
        args.push(shown);
        vec![GitCommand::new(args).comment("git won't prune or remove it, even while its folder can't be found")]
    }

    pub(crate) fn plan_worktree_unlock(&self, path: &str) -> Vec<GitCommand> {
        vec![
            GitCommand::new(["worktree", "unlock", &self.shown_path(path)])
                .comment("prune and remove work on it again"),
        ]
    }

    pub(crate) fn plan_worktree_prune(&self) -> Vec<GitCommand> {
        vec![
            GitCommand::new(["worktree", "prune", "--verbose"])
                .comment("forgets every worktree whose folder is gone, unless it is locked; branches stay"),
        ]
    }

    /// A worktree folder moved by hand, now at `path`: point git at it again.
    pub(crate) fn plan_worktree_repair(&self, path: &str) -> Vec<GitCommand> {
        vec![
            GitCommand::new(["worktree", "repair", &self.shown_path(path)])
                .comment("reconnects the moved folder and the repository, both ways"),
        ]
    }
}

/// Why a repository's folder can't be opened when it isn't where it was.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum GoneWhy {
    /// It is on a disk or network drive that isn't connected: [`GoneFolder::disk`] names it.
    Disk,
    /// It is in the Trash, at [`GoneFolder::found`].
    Trash,
    /// It was moved: Oxbow found it at [`GoneFolder::found`].
    Moved,
    /// Deleted, or moved somewhere Oxbow didn't look.
    Missing,
    /// It is there, but the system doesn't let Oxbow read it.
    NoAccess,
}

/// A repository folder that isn't there any more, and what is still known about it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GoneFolder {
    pub path: String,
    pub name: String,
    pub why: GoneWhy,
    /// The disk it is on, when that isn't connected.
    pub disk: Option<String>,
    /// Where it is now, when Oxbow found it: moved next to where it was, or in the Trash.
    pub found: Option<String>,
    /// When it is a worktree of another folder: what the repository still has about it.
    pub worktree: Option<GoneWorktree>,
}

/// What a repository keeps about one of its worktrees, which stays when the folder goes.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GoneWorktree {
    /// The repository's main folder; `None` when it isn't there either.
    pub main: Option<String>,
    /// The branch checked out in the main folder, which Open Main Folder shows instead.
    pub main_branch: Option<String>,
    /// The branch checked out there; `None` when `HEAD` was detached.
    pub branch: Option<String>,
    /// The commit checked out there when `HEAD` was detached.
    pub head: Option<String>,
    /// Locked, so Prune keeps it: the reason given, empty when none was.
    pub locked: Option<String>,
}

/// Why the folder at `path` can't be opened, or `None` when it is there. `known` are folders of
/// repositories it may be a worktree of (the one open before, the recent ones): git keeps a
/// worktree's records in the main repository, which tell its branch and recognize the folder
/// where it was moved.
pub fn gone_folder(path: &Path, known: &[PathBuf]) -> Option<GoneFolder> {
    GoneFolders::default().get(path, known)
}

/// Shared only during a single refresh of the recent folders list.
#[derive(Default)]
pub struct GoneFolders {
    main_branches: std::collections::HashMap<PathBuf, Option<String>>,
}

impl GoneFolders {
    pub fn get(&mut self, path: &Path, known: &[PathBuf]) -> Option<GoneFolder> {
        let mut why = match std::fs::metadata(path) {
            // macOS lets the folder be seen but not read when Oxbow isn't allowed into it.
            Ok(_) => match std::fs::read_dir(path) {
                Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => GoneWhy::NoAccess,
                _ => return None,
            },
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => GoneWhy::NoAccess,
            Err(_) => GoneWhy::Missing,
        };
        let disk = (why == GoneWhy::Missing).then(|| unplugged_disk(path)).flatten();
        if disk.is_some() {
            why = GoneWhy::Disk;
        }
        let record = known.iter().find_map(|dir| WorktreeRecord::of(dir, path));
        let mut found = None;
        if why == GoneWhy::Missing
            && let Some((at, trash)) = record.as_ref().and_then(|r| r.find(path))
        {
            why = if trash { GoneWhy::Trash } else { GoneWhy::Moved };
            found = Some(at.display().to_string());
        }
        Some(GoneFolder {
            path: path.display().to_string(),
            name: folder_name(&path.display().to_string()),
            why,
            disk,
            found,
            worktree: record.map(|r| r.about(self)),
        })
    }
}

/// The folder that was at `old` is at `new` now: check that it is the same folder and point git
/// at its new place with `git worktree repair`. For a worktree that is the one whose records
/// it holds; a main folder only needs to be a repository, and its worktrees are pointed back at
/// it. Answers the folder to open.
pub fn reconnect_folder(old: &Path, new: &Path, known: &[PathBuf]) -> Result<PathBuf> {
    let name = folder_name(&old.display().to_string());
    let new = canonical(new);
    if let Some(record) = known.iter().find_map(|dir| WorktreeRecord::of(dir, old)) {
        if crate::folders::git_dir(&new).map(|dir| canonical(&dir)) != Some(canonical(&record.dir)) {
            return Err(crate::error::Error::Git(format!(
                "{} isn't the worktree {name}: choose the folder {name} was moved to",
                new.display()
            )));
        }
        crate::cli::run_in(&new, &GitCommand::new(["worktree", "repair"]), None)?;
        return Ok(new);
    }
    let repo = Repo::open(&new)?;
    let common = repo.common_dir();
    let linked = std::fs::read_dir(common.join("worktrees")).is_ok_and(|mut entries| entries.next().is_some());
    if linked {
        // Worktrees whose folders are gone too can't be pointed back: git says so, and the
        // others are fixed all the same.
        let _ = crate::cli::run_in(repo.workdir(), &GitCommand::new(["worktree", "repair"]), None);
    }
    Ok(repo.workdir().to_path_buf())
}

/// The disk `path` is on, when the folder disks are connected at (`/Volumes`, `/media`) doesn't
/// have it, or the drive letter is not there.
fn unplugged_disk(path: &Path) -> Option<String> {
    let missing: Vec<&Path> = path
        .ancestors()
        .take_while(|dir| !dir.as_os_str().is_empty() && std::fs::metadata(dir).is_err())
        .collect();
    let outermost = missing.last()?;
    if outermost.parent().is_none() {
        return Some(outermost.display().to_string());
    }
    let under = |dir: &Path, depth: usize, mounts: &[&str]| {
        dir.ancestors()
            .nth(depth)
            .is_some_and(|up| mounts.iter().any(|m| up == Path::new(m)))
    };
    // Linux mounts a disk at /media/<user>/<disk>, macOS at /Volumes/<disk>.
    let disk = missing
        .iter()
        .find(|dir| under(dir, 2, &["/media", "/run/media"]))
        .or_else(|| {
            missing
                .iter()
                .find(|dir| under(dir, 1, &["/Volumes", "/media", "/mnt"]))
        })?;
    disk.file_name().map(|n| n.to_string_lossy().into_owned())
}

/// A worktree's folder in its main repository (`.git/worktrees/<id>`), which keeps its `HEAD`
/// and where its folder was.
struct WorktreeRecord {
    dir: PathBuf,
    /// The repository's own git folder, which keeps the main folder's `HEAD`.
    common: PathBuf,
    /// The repository's main folder, when it has one.
    main: Option<PathBuf>,
}

impl WorktreeRecord {
    /// The record of the worktree that was at `path`, in the repository of the folder `known`.
    fn of(known: &Path, path: &Path) -> Option<Self> {
        let git = crate::folders::git_dir(known)?;
        let common = match std::fs::read_to_string(git.join("commondir")) {
            Ok(text) => git.join(text.trim()),
            Err(_) => git,
        };
        let common = canonical(&common);
        let dir = std::fs::read_dir(common.join("worktrees"))
            .ok()?
            .flatten()
            .find_map(|entry| {
                let text = std::fs::read_to_string(entry.path().join("gitdir")).ok()?;
                // It names the folder's `.git` file.
                let was = Path::new(text.trim()).parent()?;
                same_place(was, path).then(|| entry.path())
            })?;
        let main = (common.file_name().is_some_and(|n| n == ".git"))
            .then(|| common.parent().map(Path::to_path_buf))
            .flatten();
        Some(WorktreeRecord { dir, common, main })
    }

    fn about(&self, cache: &mut GoneFolders) -> GoneWorktree {
        let read = |dir: &Path| {
            let value = std::fs::read_to_string(dir.join("HEAD")).unwrap_or_default();
            if value.trim() != "ref: refs/heads/.invalid" {
                return value;
            }
            // The folder may no longer exist. Git can still open its registered metadata.
            let query = |args: &[&str]| {
                let command = GitCommand::new(["--git-dir=."].into_iter().chain(args.iter().copied()));
                crate::cli::run_in(dir, &command, None)
                    .ok()
                    .map(|out| out.stdout.trim().to_owned())
            };
            query(&["symbolic-ref", "-q", "HEAD"])
                .map(|name| format!("ref: {name}"))
                .or_else(|| query(&["rev-parse", "--verify", "HEAD"]))
                .unwrap_or_default()
        };
        let head = read(&self.dir);
        let head = head.trim();
        let branch = branch_of(head);
        GoneWorktree {
            main_branch: cache
                .main_branches
                .entry(self.common.clone())
                .or_insert_with(|| branch_of(read(&self.common).trim()))
                .clone(),
            main: self
                .main
                .as_ref()
                .filter(|main| main.is_dir())
                .map(|main| main.display().to_string()),
            head: (branch.is_none() && !head.is_empty()).then(|| head.to_owned()),
            branch,
            locked: std::fs::read_to_string(self.dir.join("locked"))
                .ok()
                .map(|why| why.trim().to_owned()),
        }
    }

    /// Where the folder went: one of the folders next to where it was or next to the main
    /// folder whose `.git` points at this record, else one in the Trash. True when in the Trash.
    fn find(&self, was: &Path) -> Option<(PathBuf, bool)> {
        let home = std::env::var_os("HOME").map(PathBuf::from);
        let places = [
            was.parent().map(Path::to_path_buf),
            self.main.as_ref().and_then(|m| m.parent().map(Path::to_path_buf)),
        ]
        .into_iter()
        .flatten()
        .map(|dir| (dir, false))
        .chain(
            home.iter()
                .flat_map(|home| [home.join(".Trash"), home.join(".local/share/Trash/files")])
                .map(|dir| (dir, true)),
        );
        let record = canonical(&self.dir);
        for (place, trash) in places {
            let Ok(entries) = std::fs::read_dir(&place) else {
                continue;
            };
            // A folder of thousands is not looked through to the end.
            for entry in entries.flatten().take(2000) {
                let candidate = entry.path();
                if std::fs::symlink_metadata(candidate.join(".git")).is_ok_and(|m| m.is_file())
                    && crate::folders::git_dir(&candidate).is_some_and(|dir| canonical(&dir) == record)
                {
                    return Some((candidate, trash));
                }
            }
        }
        None
    }
}

/// The branch a `HEAD` file names; `None` when it holds a commit.
fn branch_of(head: &str) -> Option<String> {
    head.strip_prefix("ref: ")
        .map(|r| r.strip_prefix("refs/heads/").unwrap_or(r).to_owned())
}

/// `a` and `b` are one place, also when neither is there any more: their parents are compared
/// as the system resolves them (`/tmp` and `/private/tmp` on macOS), their names as they are.
fn same_place(a: &Path, b: &Path) -> bool {
    a == b
        || (a.file_name() == b.file_name()
            && a.file_name().is_some()
            && match (a.parent(), b.parent()) {
                (Some(x), Some(y)) => same(x, y),
                _ => false,
            })
}

/// The records of `git worktree list --porcelain -z`: attribute lines ending in NUL, an empty
/// one after each worktree. The first is always the main one.
fn parse_list(text: &str) -> Vec<Worktree> {
    let mut list = Vec::new();
    let mut tree: Option<Worktree> = None;
    let mut bare = false;
    let mut first = true;
    for line in text.split('\0') {
        if line.is_empty() {
            if let Some(done) = tree.take()
                && !bare
            {
                list.push(done);
            }
            bare = false;
            continue;
        }
        let (key, value) = line.split_once(' ').unwrap_or((line, ""));
        match key {
            "worktree" => {
                tree = Some(Worktree {
                    path: value.to_owned(),
                    name: folder_name(value),
                    branch: None,
                    head: None,
                    main: std::mem::take(&mut first),
                    current: false,
                    locked: None,
                    missing: false,
                    changed: Some(0),
                    status_error: None,
                    pending: false,
                })
            }
            _ => {
                let Some(tree) = tree.as_mut() else { continue };
                match key {
                    "HEAD" => tree.head = Some(value.to_owned()).filter(|id| id.bytes().any(|b| b != b'0')),
                    "branch" => tree.branch = Some(value.strip_prefix("refs/heads/").unwrap_or(value).to_owned()),
                    "locked" => tree.locked = Some(value.to_owned()),
                    "prunable" => tree.missing = true,
                    "bare" => bare = true,
                    _ => {}
                }
            }
        }
    }
    if let Some(done) = tree
        && !bare
    {
        list.push(done);
    }
    list
}

/// Files with uncommitted changes in the folder at `path`. An error when git can't tell, which
/// callers must not show as 0.
pub(crate) fn changed_files(path: &Path) -> Result<usize> {
    // --no-optional-locks: git doesn't write that folder's index while it looks, so a commit
    // made there meanwhile doesn't find it locked, and the index stays as its owner left it.
    let restricted = crate::trust::is_restricted(path);
    let command = if restricted {
        crate::trust::passive_status(path)?.0
    } else {
        GitCommand::new([
            "--no-optional-locks",
            "status",
            "--porcelain",
            "-z",
            "--untracked-files=all",
        ])
    };
    let out = crate::cli::run_in(path, &command, None)?;
    let mut count = 0;
    let mut entries = out.stdout.split('\0').filter(|e| !e.is_empty());
    while let Some(entry) = entries.next() {
        if restricted && entry.starts_with("# ") {
            continue;
        }
        count += 1;
        // A rename or copy is followed by its old path.
        if entry.starts_with(['R', 'C']) || entry.get(1..2).is_some_and(|y| y == "R" || y == "C") {
            entries.next();
        }
    }
    Ok(count)
}

/// The last part of a path, as the worktree's name.
fn folder_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .map_or_else(|| path.to_owned(), |n| n.to_string_lossy().into_owned())
}

/// Match Git's slash-separated spelling for drive and network paths.
/// Other device namespaces have no ordinary path equivalent.
#[cfg(any(windows, test))]
fn windows_worktree_path(path: &str) -> String {
    if let Some(share) = path.strip_prefix(r"\\?\UNC\") {
        return format!("//{}", share.replace('\\', "/"));
    }
    if let Some(disk) = path.strip_prefix(r"\\?\") {
        if !matches!(disk.as_bytes(), [b'a'..=b'z' | b'A'..=b'Z', b':', b'\\', ..]) {
            return path.to_owned();
        }
        return disk.replace('\\', "/");
    }
    path.replace('\\', "/")
}

fn canonical(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

fn same(a: &Path, b: &Path) -> bool {
    canonical(a) == canonical(b)
}

/// Two spellings of one folder, e.g. one through a symlink (`/tmp` on macOS).
pub(crate) fn same_path(a: &str, b: &str) -> bool {
    a == b || same(Path::new(a), Path::new(b))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_worktree_paths_match_git_spelling() {
        for (path, expected) in [
            (r"\\?\C:\Users\Me\repo", "C:/Users/Me/repo"),
            (r"c:\src\repo", "c:/src/repo"),
            (r"\\?\UNC\server\share\repo", "//server/share/repo"),
            (r"\\server\share\repo", "//server/share/repo"),
            (r"\\?\Volume{abc}\repo", r"\\?\Volume{abc}\repo"),
        ] {
            assert_eq!(windows_worktree_path(path), expected);
        }
    }

    #[test]
    fn reads_the_porcelain_list() {
        let text = "worktree /src/acme\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/main\0\0\
                    worktree /src/acme-hotfix\0HEAD 2222222222222222222222222222222222222222\0branch refs/heads/fix/login\0locked usb drive\0\0\
                    worktree /src/acme-spike\0HEAD 3333333333333333333333333333333333333333\0detached\0prunable gitdir file points to non-existent location\0\0";
        let list = parse_list(text);
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].name, "acme");
        assert!(list[0].main && !list[1].main);
        assert_eq!(list[0].branch.as_deref(), Some("main"));
        assert_eq!(list[1].branch.as_deref(), Some("fix/login"));
        assert_eq!(list[1].locked.as_deref(), Some("usb drive"));
        assert_eq!(list[2].branch, None);
        assert!(list[2].missing);
        assert!(!list[0].missing && list[0].locked.is_none());
    }

    #[test]
    fn leaves_out_a_bare_main_repository() {
        let text = "worktree /src/acme.git\0bare\0\0worktree /src/acme-main\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/main\0\0";
        let list = parse_list(text);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "acme-main");
        assert!(!list[0].main);
    }
}
