//! Lost work: where `HEAD`, local and remote-tracking branches have been, from git's own reflog.
//!
//! The Operation Log only knows what Oxbow did. A reset, a rebase or a deleted branch done in a
//! terminal or another app leaves its trace only in the reflog, and a commit no branch has any
//! more stays there until git expires the entry (`gc.reflogExpireUnreachable`, 30 days by
//! default). This lists those entries, newest first, and marks the commits no branch, tag or
//! remote branch has, so they can be looked at and kept on a new branch.

use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use gix::bstr::ByteSlice;
use gix::refs::file::log::LineRef;
use serde::Serialize;

use crate::cli::{GitCommand, check_stop};
use crate::error::{Error, Result};
use crate::repo::Repo;

/// One move. Different refs and repeated visits to a commit remain separate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReflogEntry {
    pub id: String,
    /// `HEAD` or the branch whose reflog has the entry.
    pub source: String,
    pub remote: bool,
    /// The entry the way git names it, e.g. `HEAD@{3}` or `main@{1}`.
    pub selector: String,
    /// When the ref moved there, in seconds since the Unix epoch.
    pub time: i64,
    /// The icon: commit, amend, reset, checkout, rebase, merge, pull, cherry, revert, branch or
    /// other.
    pub kind: String,
    /// What git wrote for the move, e.g. `reset: moving to HEAD~2`.
    pub message: String,
    pub summary: String,
    pub author_name: String,
    pub author_email: String,
    pub parents: Vec<String>,
    /// No branch, tag or remote branch has the commit, and `HEAD` is not on it.
    pub lost: bool,
    /// How many commits only this one keeps: itself and the lost commits before it.
    pub lost_count: usize,
    /// A newer lost commit in the list whose history has this one: keeping that one keeps this.
    pub within: Option<String>,
    /// Approximate expiry of this entry, not a deletion deadline.
    pub expires: Option<i64>,
}

#[derive(serde::Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct ReflogQuery {
    pub all_moves: bool,
    pub source: String,
    pub kind: String,
    pub text: String,
    pub from: Option<i64>,
    pub until: Option<i64>,
    pub limit: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReflogPage {
    pub entries: Vec<ReflogEntry>,
    pub total: usize,
    pub lost_total: usize,
    pub empty: bool,
}

#[derive(Default)]
struct Expiry {
    all: Option<u32>,
    unreachable: Option<u32>,
}

struct ReflogExpiry {
    global: Expiry,
    patterns: Vec<(String, Expiry)>,
}

impl ReflogExpiry {
    fn read(repo: &Repo) -> Result<Self> {
        let mut rules = Self {
            global: Expiry {
                all: Some(90),
                unreachable: Some(30),
            },
            patterns: Vec::new(),
        };
        let out = repo.spawn(
            &GitCommand::new([
                "config",
                "--null",
                "--get-regexp",
                r"^gc\.(.*\.)?reflogexpire(unreachable)?$",
            ]),
            None,
        )?;
        if !out.status.success() && out.status.code() != Some(1) {
            return Err(Error::Git(String::from_utf8_lossy(&out.stderr).into_owned()));
        }
        for item in String::from_utf8_lossy(&out.stdout).split_terminator('\0') {
            let Some((key, value)) = item.split_once('\n') else {
                continue;
            };
            let Some((section, name)) = key.rsplit_once('.') else {
                continue;
            };
            let rule = if let Some(pattern) = section.strip_prefix("gc.") {
                // Git takes the first matching pattern, with both limits from that
                // section. An omitted limit there means never, even with a global value.
                let i = rules
                    .patterns
                    .iter()
                    .position(|(p, _)| p == pattern)
                    .unwrap_or_else(|| {
                        rules.patterns.push((pattern.to_owned(), Expiry::default()));
                        rules.patterns.len() - 1
                    });
                &mut rules.patterns[i].1
            } else {
                &mut rules.global
            };
            let days = crate::oplog::expiry_days(value);
            if name == "reflogexpire" {
                rule.all = days;
            } else {
                rule.unreachable = days;
            }
        }
        Ok(rules)
    }

    fn days(&self, entry: &ReflogEntry) -> Option<u32> {
        let mut rule = &self.global;
        if !self.patterns.is_empty() {
            let reference = match (entry.remote, entry.source.as_str()) {
                (true, name) => format!("refs/remotes/{name}"),
                (false, "HEAD") => "HEAD".into(),
                (false, name) => format!("refs/heads/{name}"),
            };
            for (pattern, expiry) in &self.patterns {
                if gix::glob::wildmatch(
                    pattern.as_bytes().as_bstr(),
                    reference.as_bytes().as_bstr(),
                    gix::glob::wildmatch::Mode::empty(),
                ) {
                    rule = expiry;
                    break;
                }
            }
        }
        rule.all.into_iter().chain(rule.unreachable).min()
    }
}

/// Keep one bounded, immutable view shared by clones. Filtering never holds the lock.
pub(crate) type ReflogCache = Arc<Mutex<CachedReflog>>;
#[derive(Default)]
pub(crate) struct CachedReflog {
    generation: u64,
    log: Option<Arc<Reflog>>,
}

const CACHE_BYTES: usize = 16 * 1024 * 1024;

struct Reflog {
    stamp: u64,
    use_git_ancestry: bool,
    // Oldest to newest in each physical log. Only the display order follows timestamps.
    moves: Vec<ReflogEntry>,
    order: Vec<usize>,
    /// For an ambiguous push, the previous log entry and the result of its first ancestry check.
    pushes: HashMap<usize, Arc<OnceLock<bool>>>,
    /// Index of the rewrite immediately after a move. Never bridge unreadable entries.
    newer: HashMap<usize, usize>,
}

impl Reflog {
    fn kind(&self, owner: &Repo, repo: &gix::Repository, i: usize) -> Result<&str> {
        let entry = &self.moves[i];
        let Some(answer) = self.pushes.get(&i) else {
            return Ok(&entry.kind);
        };
        let old = &self.moves[i - 1];
        if answer.get().is_none() {
            let rewritten = (old.lost && !entry.lost)
                || if self.use_git_ancestry {
                    let status = owner
                        .spawn(
                            &GitCommand::new(["merge-base", "--is-ancestor", &old.id, &entry.id]),
                            None,
                        )?
                        .status;
                    match status.code() {
                        Some(0) => false,
                        Some(1) => true,
                        _ => return Err(Error::Git("Cannot check push ancestry".into())),
                    }
                } else {
                    !repo
                        .is_ancestor(
                            gix::ObjectId::from_hex(old.id.as_bytes()).map_err(Error::git)?,
                            gix::ObjectId::from_hex(entry.id.as_bytes()).map_err(Error::git)?,
                        )
                        .map_err(Error::git)?
                };
            check_stop()?;
            let _ = answer.set(rewritten);
        }
        Ok(if answer.get() == Some(&true) {
            "forcePush"
        } else {
            &entry.kind
        })
    }

    fn fits_cache(&self) -> bool {
        let mut bytes = self.moves.capacity() * size_of::<ReflogEntry>()
            + self.order.capacity() * size_of::<usize>()
            + (self.newer.capacity() + self.pushes.capacity()) * 3 * size_of::<usize>()
            + self.pushes.len() * (2 * size_of::<usize>() + size_of::<OnceLock<bool>>());
        for e in &self.moves {
            bytes += [
                &e.id,
                &e.source,
                &e.selector,
                &e.kind,
                &e.message,
                &e.summary,
                &e.author_name,
                &e.author_email,
            ]
            .into_iter()
            .chain(&e.parents)
            .chain(&e.within)
            .map(String::capacity)
            .sum::<usize>()
                + e.parents.capacity() * size_of::<String>();
            if bytes > CACHE_BYTES {
                return false;
            }
        }
        true
    }
}

enum Source {
    File(PathBuf),
    Table(Vec<(gix::ObjectId, String, i64, usize)>),
}

struct Log {
    data: Source,
    source: String,
    remote: bool,
}

impl Log {
    /// Stream one reflog at a time. The physical position, including commits since pruned,
    /// is what determines a numeric selector. Never buffer the whole output of git log -g.
    fn visit(&self, mut visit: impl FnMut(usize, gix::ObjectId, &gix::bstr::BStr, i64) -> Result<()>) -> Result<usize> {
        let file = match &self.data {
            Source::File(path) => std::fs::File::open(path).map_err(Error::git)?,
            Source::Table(rows) => {
                let total = rows.last().map_or(0, |row| row.3 + 1);
                for (oid, message, time, selector) in rows.iter().rev() {
                    check_stop()?;
                    visit(total - selector - 1, *oid, message.as_bytes().as_bstr(), *time)?;
                }
                return Ok(total);
            }
        };
        let mut reader = BufReader::new(file);
        let mut bytes = Vec::new();
        let mut count = 0;
        loop {
            check_stop()?;
            bytes.clear();
            if reader.read_until(b'\n', &mut bytes).map_err(Error::git)? == 0 {
                break;
            }
            // Like Git, skip malformed lines but count a valid record even when
            // the object it names is gone and the record cannot be displayed.
            if let Ok(line) = LineRef::from_bytes(&bytes) {
                visit(count, line.new_oid(), line.message, line.signature.seconds())?;
                count += 1;
            }
        }
        Ok(count)
    }

    fn entries(
        &self,
        repo: &gix::Repository,
        entries: &mut Vec<ReflogEntry>,
        exclude: Option<&HashSet<gix::ObjectId>>,
        encoded: &mut HashMap<gix::ObjectId, Vec<usize>>,
    ) -> Result<Vec<usize>> {
        let start = entries.len();
        let mut positions = Vec::new();
        let total = self.visit(|pos, oid, message, time| {
            let message = message.to_str_lossy();
            let kind = if self.remote && (message.ends_with(": forced-update") || message.ends_with(": forced update"))
            {
                "forcePush"
            } else {
                kind_of(&message)
            };
            if exclude.is_some_and(|ids| kind != "commit" || ids.contains(&oid)) {
                return Ok(());
            }
            let Ok(commit) = repo.find_commit(oid) else {
                return Ok(());
            };
            let decoded = commit.decode().map_err(Error::git)?;
            if decoded.encoding.is_some() {
                encoded.entry(oid).or_default().push(entries.len());
            }
            let author = decoded.author().map_err(Error::git)?;
            positions.push(pos);
            entries.push(ReflogEntry {
                id: oid.to_string(),
                source: self.source.clone(),
                remote: self.remote,
                selector: String::new(),
                time,
                kind: kind.into(),
                message: message.into_owned(),
                summary: decoded.message().summary().to_str_lossy().into_owned(),
                author_name: author.name.to_str_lossy().into_owned(),
                author_email: author.email.to_str_lossy().into_owned(),
                parents: commit.parent_ids().map(|p| p.to_string()).collect(),
                lost: false,
                lost_count: 0,
                within: None,
                expires: None,
            });
            Ok(())
        })?;
        for (entry, pos) in entries[start..].iter_mut().zip(&positions) {
            entry.selector = format!("{}@{{{}}}", self.source, total - pos - 1);
        }
        Ok(positions)
    }
}

fn stamp_path(path: &Path, stamp: &mut DefaultHasher) -> Result<bool> {
    path.hash(stamp);
    let meta = match path.metadata() {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(Error::git(err)),
    };
    (meta.len(), meta.modified().map_err(Error::git)?).hash(stamp);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        (meta.ino(), meta.ctime(), meta.ctime_nsec()).hash(stamp);
    }
    Ok(meta.is_file())
}

fn object_stamp(repo: &gix::Repository, stamp: &mut DefaultHasher) -> Result<()> {
    // A prune can remove loose objects without touching any ref or log.
    let objects = repo.common_dir().join("objects");
    stamp_path(&objects.join("pack"), stamp)?;
    let mut buckets = Vec::new();
    for entry in std::fs::read_dir(&objects).map_err(Error::git)? {
        let name = entry.map_err(Error::git)?.file_name();
        if name.len() == 2 && name.as_encoded_bytes().iter().all(u8::is_ascii_hexdigit) {
            buckets.push(name);
        }
    }
    buckets.sort_unstable();
    for name in buckets {
        check_stop()?;
        stamp_path(&objects.join(name), stamp)?;
    }
    Ok(())
}

impl Repo {
    fn logs(&self, local_only: bool, cache: bool) -> Result<(Vec<Log>, u64, bool)> {
        check_stop()?;
        let repo = self.local();
        if self.uses_reftable() {
            return self.table_logs(local_only);
        }
        let head = self.head()?;
        let mut stamp = DefaultHasher::new();
        let mut logs = Vec::new();
        if head.commit.is_some() {
            let path = repo.git_dir().join("logs/HEAD");
            if stamp_path(&path, &mut stamp)? {
                logs.push(Log {
                    data: Source::File(path),
                    source: "HEAD".into(),
                    remote: false,
                });
            }
        }
        let refs = repo.references().map_err(Error::git)?;
        let iter = if local_only { refs.local_branches() } else { refs.all() }.map_err(Error::git)?;
        for reference in iter {
            check_stop()?;
            // A broken ref must not prevent fsck from finding other recoverable objects.
            let reference = match reference {
                Err(_) if !cache && !local_only => continue,
                other => other.map_err(Error::git)?,
            };
            let gix::refs::TargetRef::Object(target) = reference.target() else {
                continue;
            };
            let name = reference.name().as_bstr();
            let remote = name.starts_with(b"refs/remotes/");
            if !remote && !name.starts_with(b"refs/heads/") {
                if name.starts_with(b"refs/tags/") || name.starts_with(b"refs/replace/") {
                    (name, target).hash(&mut stamp);
                }
                continue;
            }
            (name, target).hash(&mut stamp);
            let path = repo
                .common_dir()
                .join("logs")
                .join(gix::path::from_bstr(name).map_err(Error::git)?);
            if stamp_path(&path, &mut stamp)? {
                let source = crate::repo::branch_label(&name.to_str_lossy()).to_owned();
                logs.push(Log {
                    data: Source::File(path),
                    source,
                    remote,
                });
            }
        }
        if cache {
            (&head.branch, &head.commit, self.shallow_stamp()).hash(&mut stamp);
            stamp_path(&repo.common_dir().join("packed-refs"), &mut stamp)?;
            object_stamp(&repo, &mut stamp)?;
            Self::hash_settings(&repo, head.branch.as_deref(), &["gc"], &mut stamp);
        }
        Ok((logs, stamp.finish(), head.commit.is_some()))
    }

    /// gix's ref store reads loose and packed references only. Ask Git to walk
    /// reftables, still excluding symbolic refs and streaming the command's output.
    fn table_names(&self, local_only: bool) -> Result<(String, bool)> {
        let mut args = vec![
            "for-each-ref",
            "--format=%(if)%(symref)%(then)%(else)%(refname)%(end)",
            "refs/heads",
        ];
        if !local_only {
            args.push("refs/remotes");
        }
        let mut refs = String::new();
        self.read_records(&GitCommand::new(args), None, |name| {
            if !name.is_empty() {
                refs.push_str(name);
                refs.push('\n');
            }
        })?;
        let out = self.spawn(&GitCommand::new(["rev-parse", "--verify", "--quiet", "HEAD"]), None)?;
        let head = match out.status.code() {
            Some(0) => true,
            Some(1) if out.stderr.is_empty() => false,
            _ => return Err(Error::Git("Cannot read HEAD for the reflog.".into())),
        };
        Ok((refs, head))
    }

    fn table_ids(&self, refs: &str) -> Result<HashSet<gix::ObjectId>> {
        let mut ids = HashSet::new();
        if !refs.is_empty() {
            let cmd = GitCommand::new([
                "log",
                "-g",
                "--stdin",
                "--no-color",
                "--no-show-signature",
                "--no-notes",
                "--format=%H",
                "--",
            ]);
            self.read_raw_records(&cmd, Some(refs.as_bytes()), |line| {
                let raw = line
                    .strip_suffix(b"\n")
                    .ok_or_else(|| Error::Git("Incomplete reflog ID.".into()))?;
                let oid = gix::ObjectId::from_hex(raw.strip_suffix(b"\r").unwrap_or(raw)).map_err(Error::git)?;
                if oid.kind() != self.object_hash() || oid.is_null() {
                    return Err(Error::Git("Invalid reflog ID.".into()));
                }
                ids.insert(oid);
                Ok(())
            })?;
        }
        Ok(ids)
    }

    fn table_logs(&self, local_only: bool) -> Result<(Vec<Log>, u64, bool)> {
        let (mut refs, head) = self.table_names(local_only)?;
        if head {
            refs.push_str("HEAD\n");
        }
        Ok((self.table_entries(&refs)?, 0, head))
    }

    fn table_entries(&self, refs: &str) -> Result<Vec<Log>> {
        #[derive(Default)]
        struct Rows {
            entries: Vec<(gix::ObjectId, String, i64, usize)>,
            cursor: usize,
        }
        let mut logs = std::collections::BTreeMap::<String, Rows>::new();
        if !refs.is_empty() {
            let mut invalid = false;
            self.read_records(
                &GitCommand::new([
                    "log",
                    "-g",
                    "--stdin",
                    "--date=unix",
                    "--no-color",
                    "--no-show-signature",
                    "--no-notes",
                    "--format=%H%x00%gD%x00%gs",
                    "--",
                ]),
                Some(refs.as_bytes()),
                |line| {
                    let parse = || {
                        let mut fields = line.splitn(3, '\0');
                        let id = gix::ObjectId::from_hex(fields.next()?.as_bytes()).ok()?;
                        let (name, time) = fields.next()?.rsplit_once("@{")?;
                        Some((
                            name,
                            (
                                id,
                                fields.next()?.to_owned(),
                                time.strip_suffix('}')?.parse().ok()?,
                                0usize,
                            ),
                        ))
                    };
                    if let Some((name, row)) = parse() {
                        if let Some(rows) = logs.get_mut(name) {
                            rows.entries.push(row);
                        } else {
                            logs.insert(
                                name.to_owned(),
                                Rows {
                                    entries: vec![row],
                                    cursor: 0,
                                },
                            );
                        }
                    } else {
                        invalid = true;
                    }
                },
            )?;
            // Git skips pruned objects. Only the numeric selector, without --date,
            // retains those gaps. Match physical order per ref, including duplicate OIDs.
            self.read_records(
                &GitCommand::new([
                    "log",
                    "-g",
                    "--stdin",
                    "--no-color",
                    "--no-show-signature",
                    "--no-notes",
                    "--format=%H%x00%gD",
                    "--",
                ]),
                Some(refs.as_bytes()),
                |line| {
                    let mut assign = || {
                        let (id, selector) = line.split_once('\0')?;
                        let (name, index) = selector.rsplit_once("@{")?;
                        let index = index.strip_suffix('}')?.parse::<usize>().ok()?;
                        let Rows {
                            entries: rows,
                            cursor: at,
                        } = logs.get_mut(name)?;
                        if *at > 0 && rows.get(*at - 1)?.3 >= index {
                            return None;
                        }
                        let row = rows.get_mut(*at)?;
                        if row.0 != id {
                            return None;
                        }
                        row.3 = index;
                        *at += 1;
                        Some(())
                    };
                    invalid |= assign().is_none();
                },
            )?;
            invalid |= logs.values().any(|rows| rows.cursor != rows.entries.len());
            if invalid {
                return Err(Error::Git("Could not read the complete Git reflog.".into()));
            }
        }
        let logs = logs
            .into_iter()
            .map(|(name, rows)| Log {
                source: crate::repo::branch_label(&name).to_owned(),
                remote: name.starts_with("refs/remotes/"),
                data: Source::Table(rows.entries),
            })
            .collect();
        Ok(logs)
    }

    pub(crate) fn logged_ids(&self) -> Result<HashSet<gix::ObjectId>> {
        if self.uses_reftable() {
            let (mut refs, head) = self.table_names(false)?;
            if head {
                refs.push_str("HEAD\n");
            }
            return self.table_ids(&refs);
        }
        let mut ids = HashSet::new();
        for log in self.logs(false, false)?.0 {
            log.visit(|_, oid, _, _| {
                ids.insert(oid);
                Ok(())
            })?;
        }
        Ok(ids)
    }

    // Git knows the declared character sets. Batch only commits with an encoding
    // header, once per object even when it occurs in multiple reflogs.
    fn decode_reflog_commits(
        &self,
        entries: &mut [ReflogEntry],
        encoded: HashMap<gix::ObjectId, Vec<usize>>,
    ) -> Result<()> {
        if encoded.is_empty() {
            return Ok(());
        }
        let mut ids = String::new();
        for id in encoded.keys() {
            ids.push_str(&id.to_string());
            ids.push('\n');
        }
        self.read_records(
            &GitCommand::new([
                "log",
                "--no-walk",
                "--stdin",
                "--no-show-signature",
                "--encoding=UTF-8",
                "--format=%H%x00%an%x00%ae%x00%s",
            ]),
            Some(ids.as_bytes()),
            |line| {
                let mut fields = line.splitn(4, '\0');
                if let (Some(id), Some(name), Some(email), Some(summary)) =
                    (fields.next(), fields.next(), fields.next(), fields.next())
                    && let Ok(id) = gix::ObjectId::from_hex(id.as_bytes())
                    && let Some(indices) = encoded.get(&id)
                {
                    for &index in indices {
                        let entry = &mut entries[index];
                        name.clone_into(&mut entry.author_name);
                        email.clone_into(&mut entry.author_email);
                        summary.clone_into(&mut entry.summary);
                    }
                }
            },
        )
    }

    /// Fix a Mistake only wants commits made on HEAD and absent from local branch logs.
    pub(crate) fn detached_commits(&self) -> Result<Vec<ReflogEntry>> {
        let (logs, head, mut local) = if self.uses_reftable() {
            let (refs, head) = self.table_names(true)?;
            if !head {
                return Ok(Vec::new());
            }
            (self.table_entries("HEAD\n")?, head, self.table_ids(&refs)?)
        } else {
            let (logs, _, head) = self.logs(true, false)?;
            (logs, head, HashSet::new())
        };
        let mut entries = Vec::new();
        for log in logs.iter().filter(|log| log.source != "HEAD") {
            log.visit(|_, oid, _, _| {
                local.insert(oid);
                Ok(())
            })?;
        }
        if let Some(log) = logs.iter().find(|log| log.source == "HEAD") {
            let mut encoded = HashMap::new();
            log.entries(&self.reopen()?.local(), &mut entries, Some(&local), &mut encoded)?;
            self.decode_reflog_commits(&mut entries, encoded)?;
        }
        entries.reverse();
        let mut seen = HashSet::new();
        entries.retain(|e| seen.insert(e.id.clone()));
        self.mark_lost(&mut entries, head)?;
        entries.retain(|e| e.lost && e.within.is_none());
        entries.truncate(5);
        Ok(entries)
    }

    /// Release the tab's cached data, including across clones and concurrent reads.
    pub fn clear_reflog_cache(&self) {
        let old = {
            let mut cache = self.reflog_cache.lock().unwrap_or_else(|e| e.into_inner());
            cache.generation = cache.generation.wrapping_add(1);
            cache.log.take()
        };
        drop(old);
    }

    // Reopen once per read. An old ODB can retain unlinked packs after gc and
    // the replace refs from when the tab opened. Use the same handle for ancestry.
    fn table_stamp(&self, repo: &gix::Repository) -> Result<u64> {
        let mut stamp = DefaultHasher::new();
        for dir in
            std::iter::once(repo.git_dir()).chain((repo.common_dir() != repo.git_dir()).then_some(repo.common_dir()))
        {
            let list = dir.join("reftable/tables.list");
            if stamp_path(&list, &mut stamp)? {
                std::fs::read(list).map_err(Error::git)?.hash(&mut stamp);
            }
        }
        self.shallow_stamp().hash(&mut stamp);
        object_stamp(repo, &mut stamp)?;
        for section in repo.config_snapshot().plumbing().sections() {
            let name = section.header().name();
            if ["gc", "core", "replace", "i18n"]
                .iter()
                .any(|n| name.eq_ignore_ascii_case(n.as_bytes()))
            {
                section.to_bstring().hash(&mut stamp);
            }
        }
        for key in ["GIT_REPLACE_REF_BASE", "GIT_NO_REPLACE_OBJECTS"] {
            std::env::var_os(key).hash(&mut stamp);
        }
        Ok(stamp.finish())
    }

    fn reflog_index(&self) -> Result<(Arc<Reflog>, gix::Repository)> {
        check_stop()?;
        let repo = self.reopen()?.local();
        let generation = self.reflog_cache.lock().unwrap_or_else(|e| e.into_inner()).generation;
        let (mut logs, stamp, mut head) = if self.uses_reftable() {
            (vec![], self.table_stamp(&repo)?, false)
        } else {
            self.logs(false, true)?
        };
        if stamp != 0
            && let Some(cached) = &self.reflog_cache.lock().unwrap_or_else(|e| e.into_inner()).log
            && cached.stamp == stamp
        {
            return Ok((cached.clone(), repo));
        }
        if self.uses_reftable() {
            (logs, _, head) = self.table_logs(false)?;
        }
        let mut moves = Vec::new();
        let mut encoded = HashMap::new();
        let mut newer = HashMap::new();
        let mut pushes = HashMap::new();
        for log in logs {
            let start = moves.len();
            let positions = log.entries(&repo, &mut moves, None, &mut encoded)?;
            for (offset, pair) in positions.windows(2).enumerate() {
                if pair[0] + 1 != pair[1] {
                    continue;
                }
                let i = start + offset + 1;
                let (old, entry) = (&moves[i - 1], &moves[i]);
                if matches!(entry.kind.as_str(), "reset" | "amend" | "rebase" | "forcePush")
                    || (entry.remote && entry.message == "update by push")
                {
                    newer.insert(i - 1, i);
                }
                if entry.remote
                    && entry.message == "update by push"
                    && old.id != entry.id
                    && !entry.parents.contains(&old.id)
                {
                    pushes.insert(i, Arc::new(OnceLock::new()));
                }
            }
        }
        self.decode_reflog_commits(&mut moves, encoded)?;
        self.mark_lost(&mut moves, head)?;
        let mut order: Vec<_> = (0..moves.len()).rev().collect();
        order.sort_by_key(|&i| {
            let e = &moves[i];
            (std::cmp::Reverse(e.time), e.remote, e.source == "HEAD")
        });
        let use_git_ancestry = self.uses_reftable()
            && !pushes.is_empty()
            && !self
                .run(&GitCommand::new([
                    "for-each-ref",
                    "--count=1",
                    "--format=%(refname)",
                    "refs/replace",
                ]))?
                .stdout
                .is_empty();
        if use_git_ancestry {
            // Different remotes can log the same push. Share its lazy answer
            // only in this immutable view, including its replace-ref stamp.
            let mut pairs = HashMap::new();
            for (&i, answer) in &mut pushes {
                let key = (&moves[i - 1].id, &moves[i].id);
                *answer = pairs.entry(key).or_insert_with(|| answer.clone()).clone();
            }
        }
        let result = Arc::new(Reflog {
            stamp,
            use_git_ancestry,
            moves,
            order,
            pushes,
            newer,
        });
        check_stop()?;
        if stamp != 0
            && result.fits_cache()
            && (if self.uses_reftable() {
                self.table_stamp(&repo)?
            } else {
                self.logs(false, true)?.1
            }) == stamp
        {
            check_stop()?;
            let mut cache = self.reflog_cache.lock().unwrap_or_else(|e| e.into_inner());
            if cache.generation == generation {
                cache.log = Some(result.clone());
            }
        }
        Ok((result, repo))
    }

    pub fn reflog_entries(&self) -> Result<Vec<ReflogEntry>> {
        let (log, _) = self.reflog_index()?;
        Ok(log.order.iter().map(|&i| log.moves[i].clone()).collect())
    }

    pub fn reflog_page(&self, query: &ReflogQuery) -> Result<ReflogPage> {
        let (log, repo) = self.reflog_index()?;
        let needle = query.text.trim();
        // Avoid compiling empty searches or expanding a large paste into a regex.
        let search = if needle.is_empty() || needle.len() > 4096 {
            None
        } else {
            regex::RegexBuilder::new(&regex::escape(needle))
                .case_insensitive(true)
                .build()
                .ok()
        };
        let literal = if search.is_none() {
            needle.to_lowercase()
        } else {
            String::new()
        };
        let contains = |text: &str| match &search {
            Some(pattern) => pattern.is_match(text),
            None => text.to_lowercase().contains(&literal),
        };
        let filtered = !needle.is_empty()
            || !query.source.is_empty()
            || !query.kind.is_empty()
            || query.from.is_some()
            || query.until.is_some();
        let mut lost = HashSet::new();
        let mut entries = Vec::new();
        let mut total = 0;
        for &i in &log.order {
            check_stop()?;
            let e = &log.moves[i];
            if !query.all_moves && (!e.lost || (!filtered && e.within.is_some()) || lost.contains(&e.id)) {
                continue;
            }
            let source = if e.remote {
                "remote"
            } else if e.source == "HEAD" {
                "head"
            } else {
                "local"
            };
            let matches = query.from.is_none_or(|from| e.time >= from)
                && query.until.is_none_or(|until| e.time < until)
                && (query.source.is_empty() || query.source == source)
                && (needle.is_empty()
                    || [
                        &e.id,
                        &e.selector,
                        &e.summary,
                        &e.author_name,
                        &e.author_email,
                        &e.message,
                    ]
                    .iter()
                    .any(|s| contains(s)));
            if !matches {
                continue;
            }
            let display = entries.len() < query.limit.max(1);
            let action = if display || matches!(query.kind.as_str(), "other" | "forcePush") {
                log.kind(self, &repo, i)?
            } else {
                &e.kind
            };
            if !query.kind.is_empty() && query.kind != action {
                let Some(&next) = log.newer.get(&i) else { continue };
                if !e.lost
                    || !matches!(query.kind.as_str(), "reset" | "forcePush" | "amend" | "rebase")
                    || log.kind(self, &repo, next)? != query.kind
                {
                    continue;
                }
            }
            if e.lost {
                lost.insert(&e.id);
            }
            total += 1;
            if display {
                let mut row = e.clone();
                row.kind = action.to_owned();
                entries.push(row);
            }
        }
        Ok(ReflogPage {
            entries,
            total,
            lost_total: lost.len(),
            empty: log.moves.is_empty(),
        })
    }

    fn mark_lost(&self, entries: &mut [ReflogEntry], head: bool) -> Result<()> {
        if entries.is_empty() {
            return Ok(());
        }
        let mut args = vec![
            "rev-list",
            "--parents",
            "--topo-order",
            "--stdin",
            "--not",
            "--branches",
            "--tags",
            "--remotes",
        ];
        if head {
            args.push("HEAD");
        }
        args.push("--");
        let ids: HashSet<_> = entries.iter().map(|e| e.id.as_str()).collect();
        let input = ids.iter().copied().collect::<Vec<_>>().join("\n");
        let mut graph = Vec::new();
        self.read_records(&GitCommand::new(args), Some(input.as_bytes()), |line| {
            let mut words = line.split_whitespace();
            if let Some(id) = words.next() {
                graph.push((id.to_owned(), words.map(str::to_owned).collect::<Vec<_>>()));
            }
        })?;
        if graph.is_empty() {
            return Ok(());
        }
        // Parents follow children. Carry the outermost lost tip down to entries it keeps.
        let indices: HashMap<_, _> = graph.iter().enumerate().map(|(i, (id, _))| (id.as_str(), i)).collect();
        let mut within = vec![None; graph.len()];
        let mut children = vec![0; graph.len()];
        for (i, (id, parents)) in graph.iter().enumerate() {
            check_stop()?;
            let tip = within[i].or_else(|| ids.contains(id.as_str()).then_some(i));
            for &p in parents.iter().filter_map(|p| indices.get(p.as_str())) {
                if p <= i {
                    return Err(Error::Git("Git returned an invalid history order.".into()));
                }
                children[p] += 1;
                within[p] = within[p].or(tip);
            }
        }
        drop(ids);
        // Keep the lost ancestors as disjoint ranges of topological positions.
        // Long chains use a single range. At merges, union the parents' ranges
        // instead of walking the shared history again. Release each at its last use.
        let mut active = HashMap::<usize, Vec<std::ops::Range<usize>>>::new();
        let mut counts = vec![0; graph.len()];
        for (i, (_, parents)) in graph.iter().enumerate().rev() {
            check_stop()?;
            let mut ranges = Vec::new();
            for &p in parents.iter().filter_map(|p| indices.get(p.as_str())) {
                children[p] -= 1;
                if children[p] == 0 {
                    let mut inherited = active.remove(&p).unwrap();
                    if ranges.is_empty() {
                        ranges = inherited
                    } else {
                        ranges.append(&mut inherited);
                    }
                } else {
                    ranges.extend_from_slice(&active[&p]);
                }
            }
            ranges.push(i..i + 1);
            ranges.sort_unstable_by_key(|r| r.start);
            ranges.dedup_by(|next, prev| {
                if prev.end < next.start {
                    return false;
                }
                prev.end = prev.end.max(next.end);
                true
            });
            counts[i] = ranges.iter().map(|r| r.len()).sum();
            if children[i] != 0 {
                active.insert(i, ranges);
            }
        }
        let expiry = ReflogExpiry::read(self)?;
        for e in entries {
            check_stop()?;
            if let Some(&i) = indices.get(e.id.as_str()) {
                e.lost = true;
                e.lost_count = counts[i];
                e.within = within[i].map(|tip| graph[tip].0.clone());
                e.expires = expiry.days(e).map(|d| e.time.saturating_add(i64::from(d) * 86400));
            }
        }
        Ok(())
    }
}

/// The icon of a reflog message, from git's prefix for each command.
fn kind_of(message: &str) -> &'static str {
    let head = message.split(':').next().unwrap_or_default();
    if head.starts_with("commit (amend)") {
        "amend"
    } else if head.starts_with("commit (merge)") || head.starts_with("merge") {
        "merge"
    } else if head.starts_with("commit") {
        "commit"
    } else if head.starts_with("reset") {
        "reset"
    } else if head.starts_with("checkout") || head.starts_with("switch") {
        "checkout"
    } else if head.starts_with("rebase") {
        "rebase"
    } else if head.starts_with("pull") {
        "pull"
    } else if head.starts_with("cherry-pick") {
        "cherry"
    } else if head.starts_with("revert") {
        "revert"
    } else if head.starts_with("branch") || head.starts_with("Branch") {
        "branch"
    } else {
        "other"
    }
}

#[cfg(test)]
mod tests {
    use super::kind_of;

    #[test]
    fn kinds_follow_git_prefixes() {
        assert_eq!(kind_of("commit (amend): Fix"), "amend");
        assert_eq!(kind_of("commit (initial): Root"), "commit");
        assert_eq!(kind_of("commit: Fix"), "commit");
        assert_eq!(kind_of("reset: moving to HEAD~2"), "reset");
        assert_eq!(kind_of("checkout: moving from main to topic"), "checkout");
        assert_eq!(kind_of("rebase (finish): returning to refs/heads/topic"), "rebase");
        assert_eq!(kind_of("rebase -i (pick): Fix"), "rebase");
        assert_eq!(kind_of("merge topic: Fast-forward"), "merge");
        assert_eq!(kind_of("pull: Fast-forward"), "pull");
        assert_eq!(kind_of("cherry-pick: Fix"), "cherry");
        assert_eq!(kind_of("branch: Created from HEAD"), "branch");
        assert_eq!(kind_of("update by push"), "other");
    }
}
