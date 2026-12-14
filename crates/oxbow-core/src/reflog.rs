//! Lost work: where `HEAD`, local and remote-tracking branches have been, from git's own reflog.
//!
//! The Operation Log only knows what Oxbow did. A reset, a rebase or a deleted branch done in a
//! terminal or another app leaves its trace only in the reflog, and a commit no branch has any
//! more stays there until git expires the entry (`gc.reflogExpireUnreachable`, 30 days by
//! default). This lists those entries, newest first, and marks the commits no branch, tag or
//! remote branch has, so they can be looked at and kept on a new branch.

use std::collections::{HashMap, HashSet};

use gix::bstr::ByteSlice;
use serde::Serialize;

use crate::cli::GitCommand;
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

// Git writes "update by push" for both a fast-forward and a force push.
// Pair moves in the complete remote log, but resolve ambiguous pushes only
// when they can affect the filter, or when their label will be displayed.
#[derive(Default)]
struct Pushes<'a> {
    older: HashMap<usize, &'a ReflogEntry>,
    parents: HashMap<&'a str, &'a [String]>,
    rewrites: HashMap<(&'a str, &'a str), bool>,
}

impl<'a> Pushes<'a> {
    fn new(moves: &'a [ReflogEntry], query: &ReflogQuery) -> Result<Self> {
        let mut pushes = Self::default();
        if matches!(query.kind.as_str(), "" | "other" | "forcePush") && matches!(query.source.as_str(), "" | "remote") {
            let mut older = HashMap::new();
            for (i, entry) in moves.iter().enumerate().rev().filter(|(_, e)| e.remote) {
                crate::cli::check_stop()?;
                if let Some(old) = older.insert(&entry.source, entry)
                    && entry.message == "update by push"
                    && old.id != entry.id
                    && !entry.parents.contains(&old.id)
                {
                    pushes.older.insert(i, old);
                }
            }
        }
        Ok(pushes)
    }

    fn kind(&mut self, repo: &Repo, moves: &'a [ReflogEntry], i: usize) -> Result<&'a str> {
        let entry = &moves[i];
        let Some(&old) = self.older.get(&i) else {
            return Ok(&entry.kind);
        };
        // A reachable commit cannot descend from a lost one.
        if old.lost && !entry.lost {
            return Ok("forcePush");
        }
        let key = (old.id.as_str(), entry.id.as_str());
        if let std::collections::hash_map::Entry::Vacant(slot) = self.rewrites.entry(key) {
            // Local logs often record the intervening commits. Look back a bounded
            // distance on the first-parent chain before asking Git for a full walk.
            if self.parents.is_empty() {
                for e in moves {
                    crate::cli::check_stop()?;
                    self.parents.insert(&e.id, &e.parents);
                }
            }
            let mut path = entry.parents.as_slice();
            for _ in 0..64 {
                let Some(next) = path.first().and_then(|id| self.parents.get(id.as_str())) else {
                    break;
                };
                path = next;
                if path.contains(&old.id) {
                    break;
                }
            }
            slot.insert(!path.contains(&old.id) && !repo.ancestry(&old.id, &entry.id)?);
        }
        Ok(if self.rewrites[&key] { "forcePush" } else { &entry.kind })
    }
}

impl Repo {
    pub fn reflog_page(&self, query: &ReflogQuery) -> Result<ReflogPage> {
        let moves = self.reflog_entries()?;
        let mut pushes = Pushes::new(&moves, query)?;
        let needle = query.text.trim().to_lowercase();
        let filtered = !needle.is_empty()
            || !query.source.is_empty()
            || !query.kind.is_empty()
            || query.from.is_some()
            || query.until.is_some();
        let mut lost = HashSet::new();
        let mut entries = Vec::new();
        let mut total = 0;
        let mut newer = HashMap::new();
        let rewrite_filter = matches!(query.kind.as_str(), "forcePush" | "reset" | "amend" | "rebase");
        for (i, e) in moves.iter().enumerate() {
            crate::cli::check_stop()?;
            // A rewrite points at its replacement. Include the old tip it displaced
            // even if the rewrite itself falls outside the query's date or text.
            let next = if rewrite_filter {
                newer.insert((e.remote, &e.source), i)
            } else {
                None
            };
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
                    .any(|s| s.to_lowercase().contains(&needle)));
            if !matches {
                continue;
            }
            let display = entries.len() < query.limit.max(1);
            let action = if display || !query.kind.is_empty() {
                pushes.kind(self, &moves, i)?
            } else {
                &e.kind
            };
            if !query.kind.is_empty() && query.kind != action {
                let Some(next) = next else { continue };
                if !e.lost || pushes.kind(self, &moves, next)? != query.kind {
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
            empty: moves.is_empty(),
        })
    }

    /// Full ref names avoid ambiguous tags. Read every move in one walk, including older work.
    pub fn reflog_entries(&self) -> Result<Vec<ReflogEntry>> {
        let mut refs = self
            .run(&GitCommand::new([
                "for-each-ref",
                "--format=%(refname)",
                "refs/heads",
                "refs/remotes",
            ]))?
            .stdout;
        let head = self.head()?.commit.is_some();
        if head {
            refs.push_str("HEAD\n");
        }
        if refs.is_empty() {
            return Ok(Vec::new());
        }
        let out = self.run_with_input(
            &GitCommand::new([
                "log",
                "-g",
                "--stdin",
                "--date=unix",
                "--no-color",
                "--no-show-signature",
                "--no-notes",
                "--format=%H%x00%gD%x00%gs%x00%s%x00%an%x00%ae%x00%P",
                "--",
            ]),
            Some(refs.as_bytes()),
        )?;
        let mut counts = HashMap::new();
        let mut entries = Vec::new();
        for line in out.stdout.lines() {
            crate::cli::check_stop()?;
            let invalid = || Error::Git("Could not read the complete Git reflog.".into());
            let mut fields = line.splitn(7, '\0');
            let id = fields.next().ok_or_else(invalid)?;
            let (reference, date) = fields.next().and_then(|s| s.rsplit_once("@{")).ok_or_else(invalid)?;
            let time = date.trim_end_matches('}').parse().map_err(|_| invalid())?;
            let source = reference
                .strip_prefix("refs/heads/")
                .or_else(|| reference.strip_prefix("refs/remotes/"))
                .unwrap_or(reference);
            let n = counts.entry(reference).or_insert(0usize);
            let message = fields.next().ok_or_else(invalid)?;
            entries.push(ReflogEntry {
                id: id.into(),
                source: source.into(),
                remote: reference.starts_with("refs/remotes/"),
                selector: format!("{source}@{{{n}}}"),
                time,
                kind: if reference.starts_with("refs/remotes/")
                    && (message.ends_with(": forced-update") || message.ends_with(": forced update"))
                {
                    "forcePush"
                } else {
                    kind_of(message)
                }
                .into(),
                message: message.into(),
                summary: fields.next().ok_or_else(invalid)?.into(),
                author_name: fields.next().ok_or_else(invalid)?.into(),
                author_email: fields.next().ok_or_else(invalid)?.into(),
                parents: fields
                    .next()
                    .ok_or_else(invalid)?
                    .split_whitespace()
                    .map(str::to_owned)
                    .collect(),
                lost: false,
                lost_count: 0,
                within: None,
                expires: None,
            });
            *n += 1;
        }
        // Prefer a local branch to HEAD for the same move, preserving each log's order.
        entries.sort_by_key(|e| (std::cmp::Reverse(e.time), e.remote, e.source == "HEAD"));
        self.mark_lost(&mut entries, head)?;
        Ok(entries)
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
        let out = self.run_with_input(&GitCommand::new(args), Some(input.as_bytes()))?;
        let graph: Vec<_> = out
            .stdout
            .lines()
            .filter_map(|line| {
                let mut ids = line.split_whitespace();
                Some((ids.next()?, ids.collect::<Vec<_>>()))
            })
            .collect();
        // Parents follow children. Carry the outermost lost tip down to entries it keeps.
        let mut within = HashMap::new();
        for (id, parents) in &graph {
            let Some(tip) = within.get(id).copied().or_else(|| ids.contains(id).then_some(*id)) else {
                continue;
            };
            for parent in parents {
                within.entry(*parent).or_insert(tip);
            }
        }
        // Count a linear chain once. A merge's two sides can share ancestors.
        let parents: HashMap<_, _> = graph.iter().map(|(id, p)| (*id, p.as_slice())).collect();
        let mut counts = HashMap::new();
        for (id, up) in graph.iter().rev() {
            crate::cli::check_stop()?;
            let count = match up.as_slice() {
                [] => 1,
                [p] => 1 + counts.get(p).copied().unwrap_or(0),
                _ => {
                    let mut seen = HashSet::new();
                    let mut todo = vec![*id];
                    while let Some(node) = todo.pop() {
                        if let Some(ancestors) = parents.get(node)
                            && seen.insert(node)
                        {
                            todo.extend(ancestors.iter().copied());
                        }
                    }
                    seen.len()
                }
            };
            counts.insert(*id, count);
        }
        drop(ids);
        if counts.is_empty() {
            return Ok(());
        }
        let expiry = ReflogExpiry::read(self)?;
        for e in entries {
            if let Some(count) = counts.get(e.id.as_str()) {
                e.lost = true;
                e.lost_count = *count;
                e.within = within.get(e.id.as_str()).map(|s| s.to_string());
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
