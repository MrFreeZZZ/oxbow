//! Talking to remotes: where the checked-out branch is tracked, and what went wrong when a
//! fetch, pull or push failed.

use std::hash::{Hash, Hasher};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use gix::bstr::ByteSlice;
use serde::Serialize;

use crate::action::Action;
use crate::cli::GitCommand;
use crate::error::{Error, Result};
use crate::repo::{Repo, local_branch_ref};

/// What a timer fetch would contact and which refs it would fetch, without contacting a remote.
#[derive(Clone, PartialEq, Eq, Hash)]
pub struct FetchTarget {
    name: String,
    url: Option<gix::url::Url>,
    local_path: Option<PathBuf>,
    refspecs: Vec<gix::refspec::RefSpec>,
}

impl FetchTarget {
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Only for matching pause notices during this app process.
    pub fn pause_id(&self) -> String {
        let mut hash = std::collections::hash_map::DefaultHasher::new();
        self.hash(&mut hash);
        format!("{:016x}", hash.finish())
    }

    pub(crate) fn tag_target(&self, workdir: &Path) -> Option<String> {
        let url = self.url.as_ref()?;
        let address = url.to_bstring();
        let mut hash = gix::hash::hasher(gix::hash::Kind::Sha1);
        hash.update(address.as_ref());
        if self.local_path.is_some() && gix::path::from_bstr(url.path.as_bstr()).is_ok_and(|path| !path.is_absolute()) {
            hash.update(workdir.as_os_str().as_encoded_bytes());
        }
        Some(hash.try_finalize().expect("SHA-1 is available").to_string())
    }
}

#[derive(PartialEq, Eq)]
pub struct AutoFetchPlan {
    pub targets: Vec<FetchTarget>,
    /// The one configured remote, or None for an all-remotes fetch.
    pub remote: Option<String>,
    pub command: GitCommand,
}

impl AutoFetchPlan {
    pub fn credential_failure(&self, error: &Error) -> Option<&FetchTarget> {
        let output = fetch_error_output(error)?;
        if output.contains("Host key verification failed") || output.contains("REMOTE HOST IDENTIFICATION HAS CHANGED")
        {
            return None;
        }
        let credential = output.lines().any(|line| {
            line.starts_with("fatal: Authentication failed for ")
                || line.starts_with("fatal: could not read Username for ")
                || line.starts_with("fatal: could not read Password for ")
                || (line.starts_with("fatal: unable to access ")
                    && line.ends_with("The requested URL returned error: 401"))
                || line.split_once(": Permission denied (").is_some_and(|(host, methods)| {
                    !host.starts_with("remote: ")
                        && host.contains('@')
                        && methods.ends_with(").")
                        && methods.contains("publickey")
                })
        });
        if !credential {
            return None;
        }
        if let [target] = self.targets.as_slice() {
            return Some(target);
        }
        let failed = failed_fetch_children(output, &self.targets)?;
        match failed.as_slice() {
            [target] => Some(target),
            _ => None,
        }
    }
}

fn fetch_error_output(error: &Error) -> Option<&str> {
    let Error::Command {
        code: Some(1 | 128),
        output,
        ..
    } = error
    else {
        return None;
    };
    (!output.contains("Oxbow stopped it:")).then_some(output)
}

/// Git prints these exact summaries for failed children of --multiple/--all. Child
/// stderr may interleave, so individual lines cannot be paired with names in order.
fn failed_fetch_children<'a>(output: &str, targets: &'a [FetchTarget]) -> Option<Vec<&'a FetchTarget>> {
    let mut failed = Vec::new();
    for name in output
        .lines()
        .filter_map(|line| line.strip_prefix("error: could not fetch "))
    {
        let target = targets.iter().find(|target| target.name() == name)?;
        if failed.contains(&target) {
            return None;
        }
        failed.push(target);
    }
    (!failed.is_empty()).then_some(failed)
}

pub fn successful_fetch_targets<'a>(targets: &'a [FetchTarget], error: Option<&Error>) -> Vec<&'a FetchTarget> {
    let Some(error) = error else {
        return targets.iter().collect();
    };
    fetch_error_output(error)
        .and_then(|output| failed_fetch_children(output, targets))
        .map_or_else(Vec::new, |failed| {
            targets.iter().filter(|target| !failed.contains(target)).collect()
        })
}

impl Repo {
    // Older Git only reports a failed write on stash pop. Require a real
    // lock beside this worktree's index before offering lock recovery.
    pub(crate) fn stash_write_lock(&self, output: &str) -> Option<String> {
        if !output.lines().any(|line| line.trim() == "error: could not write index") {
            return None;
        }
        let lock = self.git_path("index").ok()?.with_added_extension("lock");
        let lock = lock.parent()?.canonicalize().ok()?.join(lock.file_name()?);
        if !lock.symlink_metadata().ok()?.is_file() {
            return None;
        }
        lock.to_str().map(str::to_owned)
    }

    pub(crate) fn repo_index_lock<'a>(&self, error: &'a Error) -> Option<&'a str> {
        let lock = index_lock_path(error)?;
        let expected = self.git_path("index").ok()?.with_added_extension("lock");
        let reported = self.workdir().join(lock);
        let same = reported == expected
            || reported.file_name() == expected.file_name()
                && reported
                    .parent()
                    .zip(expected.parent())
                    .is_some_and(|(reported, expected)| {
                        reported
                            .canonicalize()
                            .ok()
                            .zip(expected.canonicalize().ok())
                            .is_some_and(|(reported, expected)| reported == expected)
                    });
        same.then_some(lock)
    }

    /// Resolve the timer's targets and command from this snapshot of the repository config.
    pub fn auto_fetch(&self) -> Option<AutoFetchPlan> {
        self.auto_fetch_matching(|_| true)
    }

    pub fn auto_fetch_matching(&self, include: impl FnMut(&FetchTarget) -> bool) -> Option<AutoFetchPlan> {
        let remotes = self.remotes();
        let remote = match remotes.as_slice() {
            [] => return None,
            [remote] => Some(remote.clone()),
            _ => None,
        };
        let targets: Vec<_> = self
            .fetch_targets(remote.as_deref())
            .into_iter()
            .filter(include)
            .collect();
        if targets.is_empty() {
            return None;
        }
        let mut command = self.fetch_command(remote.as_deref());
        // Keep the group fixed while the fetch waits for its turn.
        if remote.is_none() {
            command.args.pop();
            command.args.extend(["--multiple".into(), "--".into()]);
            command.args.extend(targets.iter().map(|target| target.name.clone()));
            command.comment = None;
        } else {
            command.args.insert(command.args.len() - 1, "--".into());
        }
        Some(AutoFetchPlan {
            targets,
            remote,
            command: crate::ssh::noninteractive(command).env("LC_ALL", "C"),
        })
    }

    /// Normalize an explicit remote and an all-remotes fetch to comparable target lists.
    pub fn fetch_targets(&self, remote: Option<&str>) -> Vec<FetchTarget> {
        self.fetch_targets_for(remote, false)
    }

    pub fn all_fetch_targets(&self) -> Vec<FetchTarget> {
        self.fetch_targets_for(None, true)
    }

    /// Settings changes can retire a pause even if nothing is fetched.
    pub fn fetch_target_ids(&self) -> Vec<String> {
        self.all_fetch_targets().iter().map(FetchTarget::pause_id).collect()
    }

    fn fetch_targets_for(&self, remote: Option<&str>, include_skipped: bool) -> Vec<FetchTarget> {
        let Ok(repo) = self.display_repo(None) else {
            return Vec::new();
        };
        Self::read_fetch_targets(&repo, self.workdir(), remote, include_skipped)
    }

    pub(crate) fn read_fetch_targets(
        repo: &gix::Repository,
        workdir: &Path,
        remote: Option<&str>,
        include_skipped: bool,
    ) -> Vec<FetchTarget> {
        let config = repo.config_snapshot();
        if crate::config::needs_git(repo, "remote.") {
            return effective_fetch_targets(workdir, remote, include_skipped).unwrap_or_default();
        }
        let names = match remote {
            Some(name) => vec![name.to_owned()],
            None => repo.remote_names().iter().map(|name| name.to_string()).collect(),
        };
        names
            .into_iter()
            .filter(|name| {
                if remote.is_some() || include_skipped {
                    return true;
                }
                // Git uses whichever spelling of this setting occurs last.
                let key = config
                    .plumbing()
                    .sections_by_name("remote")
                    .into_iter()
                    .flatten()
                    .filter(|section| section.header().subsection_name() == Some(name.as_bytes().as_bstr()))
                    .filter_map(|section| {
                        section
                            .value_names()
                            .filter(|key| {
                                key.eq_ignore_ascii_case("skipFetchAll")
                                    || key.eq_ignore_ascii_case("skipDefaultUpdate")
                            })
                            .last()
                    })
                    .last();
                !key.and_then(|key| config.boolean(format!("remote.{name}.{key}").as_str()))
                    .unwrap_or(false)
            })
            .map(|name| {
                let direction = gix::remote::Direction::Fetch;
                let found = repo
                    .try_find_remote(name.as_bytes().as_bstr())
                    .and_then(|found| found.ok());
                let url = found.as_ref().and_then(|remote| remote.url(direction)).cloned();
                let local_path = url
                    .as_ref()
                    .filter(|url| url.scheme == gix::url::Scheme::File && url.host.is_none())
                    .and_then(|url| gix::path::from_bstr(url.path.as_bstr()).ok())
                    .map(|path| {
                        let path = workdir.join(path);
                        path.canonicalize().unwrap_or(path)
                    });
                let refspecs = found
                    .map(|remote| remote.refspecs(direction).to_vec())
                    .unwrap_or_default();
                FetchTarget {
                    name,
                    url,
                    local_path,
                    refspecs,
                }
            })
            .collect()
    }
}

/// Let the selected Git evaluate conditional includes in the actual worktree.
/// Resolve the rewritten URL without contacting a server. An unreadable
/// setting must not authorize a timer fetch.
fn effective_fetch_targets(dir: &Path, remote: Option<&str>, include_skipped: bool) -> Result<Vec<FetchTarget>> {
    let read =
        |args: &[&str]| crate::cli::run_in(dir, &GitCommand::new(args.iter().copied()), None).map(|out| out.stdout);
    let config = crate::config::selected_config(dir, r"^(remote\.|url\..*\.insteadof$)")?;
    #[derive(Default)]
    struct Target<'a> {
        address: Option<&'a str>,
        skip: bool,
        fetch: Vec<gix::refspec::RefSpec>,
    }
    let mut by_name = std::collections::BTreeMap::<&str, Target<'_>>::new();
    let mut rewrite = false;
    for row in config.split_terminator('\0') {
        let (key, value) = row.split_once('\n').unwrap_or((row, "true"));
        if key.starts_with("url.") {
            rewrite = true;
            continue;
        }
        let Some((name, key)) = key.strip_prefix("remote.").and_then(|rest| rest.rsplit_once('.')) else {
            continue;
        };
        if remote.is_some_and(|r| r != name) {
            continue;
        }
        let target = by_name.entry(name).or_default();
        match key {
            // The first URL wins, unless an empty value clears all earlier URLs.
            "url" if value.is_empty() => target.address = None,
            "url" => {
                target.address.get_or_insert(value);
            }
            "skipfetchall" | "skipdefaultupdate" => {
                target.skip = match value.to_ascii_lowercase().as_str() {
                    "yes" | "true" | "on" | "1" => true,
                    "no" | "false" | "off" | "0" | "" => false,
                    _ => return Err(Error::Git(format!("Invalid remote setting for {name}."))),
                }
            }
            "fetch" => target.fetch.push(
                gix::refspec::parse(value.into(), gix::refspec::parse::Operation::Fetch)
                    .map_err(Error::git)?
                    .to_owned(),
            ),
            _ => {}
        }
    }
    let mut targets = Vec::new();
    for (name, target) in by_name {
        if remote.is_none() && !include_skipped && target.skip {
            continue;
        }
        let resolved;
        let address = if rewrite {
            resolved = read(&["remote", "get-url", "--", name])?;
            resolved.trim_end()
        } else {
            // As with git remote get-url, a remote with no fetch URL
            // (including an explicit reset) uses its own name.
            target.address.unwrap_or(name)
        };
        let refspecs = target.fetch;
        let url = gix::url::parse(address.as_bytes()).map_err(Error::git)?;
        let local_path = (url.scheme == gix::url::Scheme::File && url.host.is_none())
            .then(|| gix::path::from_bstr(url.path.as_bstr()).ok())
            .flatten()
            .map(|path| {
                let path = dir.join(path);
                path.canonicalize().unwrap_or(path)
            });
        targets.push(FetchTarget {
            name: name.into(),
            url: Some(url),
            local_path,
            refspecs,
        });
    }
    Ok(targets)
}

/// The upstream of the checked-out branch and how far apart the two are.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tracking {
    /// Remote the upstream lives on, e.g. `origin`.
    pub remote: String,
    /// Branch name on the remote, e.g. `main`.
    pub branch: String,
    /// Commits on the local branch that the upstream does not have.
    pub ahead: u32,
    /// Commits on the upstream that the local branch does not have, as of the last fetch.
    pub behind: u32,
    /// The upstream branch was deleted on the remote.
    pub gone: bool,
    /// The upstream's tip when every commit it has that the branch lacks was on this branch
    /// before: an edited message, a squash, a drop or Edit Stack rewrote pushed commits. Push
    /// then replaces them with `--force-with-lease` at this tip; a pull would bring them back.
    /// Only for the checked-out branch.
    pub rewritten: Option<String>,
    /// With `rewritten`: commits someone pushed on top of the old versions, which the branch
    /// does not have yet. Push copies them onto the branch first, so neither their work nor the
    /// rewrite is lost; a pull with rebase would drop an edited message as already upstream.
    pub replay: Option<Replay>,
}

/// Commits to copy onto a rewritten branch before it replaces its old versions on the remote.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Replay {
    /// The remote branch as this clone last pushed it: the old versions end here.
    pub base: String,
    /// What others pushed after it that the branch has no copy of, oldest first.
    pub commits: Vec<CommitBrief>,
}

/// Why a fetch, pull or push failed, so the app can offer the way out.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FailureKind {
    /// The remote has commits the local branch does not have.
    Rejected,
    /// `--force-with-lease` refused: the remote moved since it was looked at.
    StaleLease,
    /// The remote did not accept the credentials, or there were none.
    Auth,
    /// The remote could not be reached.
    Network,
    /// A local hook (pre-push, pre-commit, commit-msg) stopped the command.
    Hook,
    /// A pull stopped on conflicts.
    Conflict,
    /// Git found more than one FETCH_HEAD merge target while pulling with rebase.
    PullMultipleBranches,
    /// Switching branches would overwrite uncommitted changes.
    LocalChanges,
    /// `git branch -d` refused: the branch has commits that are not merged.
    NotMerged,
    /// Git reported that it could not acquire the index lock.
    IndexLock,
    /// The user pressed Stop.
    Cancelled,
    /// The secrets check found what looks like a password or key in the staged lines.
    Secrets,
    SecretExpired,
    SecretScan,
    /// A check before commit failed.
    Check,
    /// Git could not resolve the identity for a commit.
    CommitIdentity,
    /// The repository changed since the action was planned, so nothing ran.
    Changed,
    /// The steps ran, but the files put aside could not be brought back from the stash.
    StashKept,
    /// The snapshot for Undo couldn't be taken, so nothing ran.
    NoUndo,
    /// Some parts of an action that goes over several, e.g. Update All, failed; the rest ran.
    PartlyDone,
    Other,
}

/// A commit in a short list, e.g. what the remote has that the local branch does not.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitBrief {
    pub id: String,
    pub summary: String,
    pub author_name: String,
    /// Commit time, seconds since the Unix epoch.
    pub time: i64,
}

/// A failed action, explained for the sheet that offers the way out.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    pub kind: FailureKind,
    /// What git printed, or the error's message.
    pub output: String,
    /// For a rejected push: what the remote has that the local branch does not.
    pub incoming: Vec<CommitBrief>,
    /// For a rejected push: where the remote branch is now, for `--force-with-lease`.
    pub remote_tip: Option<String>,
    /// For a hook that stopped the command: its name, or both names when either of the
    /// `pre-commit` and `commit-msg` hooks could have.
    pub hook: Option<Box<String>>,
    /// For a refused SSH connection: what Oxbow found out, and so which fix fits.
    pub ssh: Option<Box<crate::ssh::SshCheck>>,
    /// For a commit the secrets check stopped: the lines it found.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secrets: Option<Box<Vec<crate::secrets::SecretFinding>>>,
    pub secrets_truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret_approval: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_fix_expect: Option<Box<crate::fix::FixExpect>>,
    /// For a commit a check before commit stopped: its command, as typed in Settings.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub check: Option<Box<String>>,
    /// For a rejected push of commits rewritten here: the branch's tracking after the fetch,
    /// with the lease to use and what others pushed on top of the old versions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tracking: Option<Box<Tracking>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub console: Option<Box<crate::console::EntryReference>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub index_lock: Option<Box<String>>,
}

impl Repo {
    /// Explain why `action` failed with `error`. A rejected push fetches the remote branch to
    /// tell whose commits are in the way.
    pub fn explain_failure(&self, action: &Action, error: &Error) -> Failure {
        let pushing = matches!(
            action,
            Action::Push { no_verify: false, .. }
                | Action::PullAndPush { no_verify: false, .. }
                | Action::ReplayAndPush { no_verify: false, .. }
        );
        let pre_push = pushing && self.has_pre_push_hook();
        let mut kind = classify_failure(error, pre_push);
        let index_lock = self.repo_index_lock(error);
        if kind == FailureKind::IndexLock && index_lock.is_none() {
            kind = FailureKind::Other;
        }
        // git's words depend on its language; files left in conflict don't.
        if kind == FailureKind::Other && self.conflicted_paths().is_ok_and(|p| !p.is_empty()) {
            kind = FailureKind::Conflict;
        }
        let mut hook = pre_push.then(|| "pre-push".to_owned());
        // A commit or an edited message the pre-commit or commit-msg hook stopped. With hooks off
        // in Settings they did not run, so they are not to blame.
        if let Action::Commit { no_verify: false, .. } | Action::Reword { no_verify: false, .. } = action
            && crate::config::run_hooks()
            && kind == FailureKind::Other
            && let Error::Command { output, .. } = error
        {
            let hooks: Vec<&str> = ["pre-commit", "commit-msg"]
                .into_iter()
                .filter(|name| self.has_hook(name))
                .collect();
            if !hooks.is_empty() && !commit_refused(output) {
                kind = FailureKind::Hook;
                hook = Some(hooks.join(" or "));
            }
        }
        let output = match error {
            Error::Command { output, .. }
                if matches!(action, Action::PushBranches { .. }) && output.contains("does not support --atomic") =>
            {
                "This server does not support atomic pushes. No branches changed. Review and push the branches individually.".to_owned()
            }
            Error::Command { output, .. } | Error::StashKeptByIndexLock { output, .. } => output.trim().to_owned(),
            // Nothing ran: the sheet lists the lines instead.
            Error::Secrets(_) => String::new(),
            // The end of what the check printed; git did not run.
            Error::Check(failed) => failed.output.clone(),
            // Nothing ran: the sheet says so in its own words, under git's.
            Error::NoUndo(reason, _) => reason.clone(),
            other => other.to_string(),
        };
        let mut failure = Failure {
            kind,
            output,
            incoming: Vec::new(),
            remote_tip: None,
            hook: hook.filter(|_| kind == FailureKind::Hook).map(Box::new),
            ssh: None,
            secrets: match error {
                Error::Secrets(found) => Some(Box::new(found.findings.clone())),
                _ => None,
            },
            secret_approval: match error {
                Error::Secrets(report) => report.approval.clone(),
                Error::NoUndo(_, Some(id)) => Some(id.0.clone()),
                _ => None,
            },
            retry_fix_expect: match error {
                Error::Secrets(report) => report.retry_fix_expect.clone(),
                Error::SecretScan { retry_fix_expect, .. } => retry_fix_expect.clone(),
                Error::Check(failed) => failed.retry_fix_expect.clone(),
                _ => None,
            },
            secrets_truncated: matches!(error,Error::Secrets(report) if report.truncated),
            check: match error {
                Error::Check(failed) => Some(Box::new(failed.command.clone())),
                _ => None,
            },
            tracking: None,
            console: None,
            index_lock: index_lock.map(|path| Box::new(crate::console::mask(path))),
        };
        if kind == FailureKind::Auth
            && let Some(remote) = self.remote_of(action)
        {
            failure.ssh = self.check_ssh(&remote).map(Box::new);
        }
        if matches!(kind, FailureKind::Rejected | FailureKind::StaleLease)
            && let Action::Push { remote, upstream, .. }
            | Action::PullAndPush { remote, upstream, .. }
            | Action::ReplayAndPush { remote, upstream, .. } = action
        {
            failure.incoming = self.incoming(remote, upstream).unwrap_or_default();
            failure.remote_tip = self.remote_tip(remote, upstream);
            // After that fetch: whether the push was replacing commits rewritten here, and
            // what others pushed on top of them meanwhile.
            failure.tracking = self
                .tracking()
                .ok()
                .flatten()
                .filter(|t| t.rewritten.is_some())
                .map(Box::new);
        }
        failure
    }

    /// The remote `action` talks to; for a fetch of every remote, the default one.
    fn remote_of(&self, action: &Action) -> Option<String> {
        match action {
            Action::Fetch { remote: None } => self.default_remote(),
            Action::Fetch { remote: Some(remote) }
            | Action::Pull { remote, .. }
            | Action::Push { remote, .. }
            | Action::PullAndPush { remote, .. }
            | Action::ReplayAndPush { remote, .. }
            | Action::PushTags { remote, .. }
            | Action::FetchTags { remote }
            | Action::UseRemoteTag { remote, .. }
            | Action::Unshallow { remote }
            | Action::PushBranches { remote, .. }
            | Action::PullRequestMerged { remote, .. }
            | Action::DeleteRemoteBranch { remote, .. } => Some(remote.clone()),
            // New Branch fetches first, or publishes after.
            Action::CreateBranch {
                fetch: Some(remote), ..
            }
            | Action::CreateBranch {
                publish: Some(remote), ..
            } => Some(remote.clone()),
            _ => None,
        }
    }

    /// Upstream of the checked-out branch; `None` when it has none or `HEAD` is detached.
    pub fn tracking(&self) -> Result<Option<Tracking>> {
        let Some(branch) = self.head()?.branch else {
            return Ok(None);
        };
        let mut tracking = self.tracking_for_branch(&branch)?;
        if let Some(t) = &mut tracking
            && t.behind > 0
        {
            self.find_rewrite(&branch, t);
        }
        Ok(tracking)
    }

    /// Rechecking a push destination needs neither the checkout nor rewrite detection.
    pub(crate) fn tracking_for_branch(&self, branch: &str) -> Result<Option<Tracking>> {
        let out = self.run(&GitCommand::new([
            "for-each-ref",
            "--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream:track,nobracket)",
            &format!("refs/heads/{branch}"),
        ]))?;
        Ok(parse_tracking(out.stdout.trim_end()))
    }

    /// Fill `rewritten` (and `replay`) when the remote branch still has old versions of commits
    /// the local `branch` has since rewritten or dropped: an edited message, a squash, Undo
    /// Commit, Edit Stack. See `rewrite_base` for how the old versions are told apart from
    /// someone else's commits: a remote state that only came in with a fetch or pull, which
    /// the branch once fast-forwarded to and an undo took back, is not replaced.
    pub(crate) fn find_rewrite(&self, branch: &str, t: &mut Tracking) {
        let local = format!("refs/heads/{branch}");
        let Some(tip) = self.remote_tip(&t.remote, &t.branch) else {
            return;
        };
        let Some(base) = self.rewrite_base(&local, &t.remote, &t.branch, &tip) else {
            return;
        };
        if base == tip {
            t.rewritten = Some(tip);
            return;
        }
        // Someone pushed on top of the old versions. Their commits are copied over, which a
        // merge among them would not survive: that one is left to sort out by hand. So is
        // any doubt about which of theirs the branch already has.
        if !self.is_ancestor(&base, &tip) || self.has_merges(&format!("{base}..{tip}")).unwrap_or(true) {
            return;
        }
        let Ok(commits) = self.missing_commits(&local, &base, &tip) else {
            return;
        };
        t.rewritten = Some(tip);
        if !commits.is_empty() {
            t.replay = Some(Replay { base, commits });
        }
    }

    /// Where the old versions on the remote end, when the branch rewrote them:
    /// - the state this clone last pushed, once the branch has left it (any rewrite, dropping
    ///   commits too); or
    /// - for commits this clone never pushed (cloned, pulled), the newest remote commit the
    ///   branch once pointed at, when every old version up to it has a copy with the same
    ///   changes on the branch (an edited message, a new order): replacing them loses nothing.
    fn rewrite_base(&self, local: &str, remote: &str, upstream: &str, tip: &str) -> Option<String> {
        if let Some(pushed) = self.last_pushed(remote, upstream)
            && !self.is_ancestor(&pushed, local)
            && self.in_reflog(local, &pushed)
        {
            return Some(pushed);
        }
        let reflog = self.reflog(local)?;
        let fork = self.run(&GitCommand::new(["merge-base", local, tip])).ok()?;
        let fork = fork.stdout.trim();
        let theirs = self
            .run(&GitCommand::new(["rev-list", &format!("{fork}..{tip}")]))
            .ok()?;
        let base = theirs.stdout.lines().find(|id| reflog.contains(*id))?.to_owned();
        if self.has_merges(&format!("{fork}..{base}")).unwrap_or(true) {
            return None;
        }
        let lost = self
            .run(&GitCommand::new([
                "rev-list",
                "--cherry-pick",
                "--right-only",
                "--no-merges",
                &format!("{local}...{base}"),
            ]))
            .ok()?;
        lost.stdout.trim().is_empty().then_some(base)
    }

    fn reflog(&self, reference: &str) -> Option<std::collections::HashSet<String>> {
        let out = self
            .run(&GitCommand::new([
                "reflog",
                "show",
                "--format=%H",
                "--max-count=500",
                reference,
            ]))
            .ok()?;
        Some(out.stdout.lines().map(str::to_owned).collect())
    }

    /// Where this clone last pushed `remote`/`upstream`: the newest "update by push" entry of
    /// its reflog.
    fn last_pushed(&self, remote: &str, upstream: &str) -> Option<String> {
        let out = self
            .run(&GitCommand::new([
                "reflog",
                "show",
                "--format=%H%x09%gs",
                "--max-count=500",
                &format!("refs/remotes/{remote}/{upstream}"),
            ]))
            .ok()?;
        out.stdout
            .lines()
            .filter_map(|line| line.split_once('\t'))
            .find(|(_, subject)| *subject == "update by push")
            .map(|(id, _)| id.to_owned())
    }

    fn in_reflog(&self, reference: &str, id: &str) -> bool {
        self.run(&GitCommand::new([
            "reflog",
            "show",
            "--format=%H",
            "--max-count=500",
            reference,
        ]))
        .is_ok_and(|out| out.stdout.lines().any(|line| line == id))
    }

    /// The commits of `from..to` that `local` has no copy of, oldest first. A copy has the same
    /// changes (the patch, as rebase compares them), or is one Copy and Push made: a cherry-pick
    /// that stopped on conflicts and was resolved by hand changes the patch, so those are told
    /// by their place in its record. Matching names, dates or messages prove nothing: a commit
    /// wrongly taken for copied would be deleted from the remote by the force push.
    pub(crate) fn missing_commits(&self, local: &str, from: &str, to: &str) -> Result<Vec<CommitBrief>> {
        let uncopied = self.run(&GitCommand::new([
            "rev-list",
            "--cherry-pick",
            "--right-only",
            "--no-merges",
            &format!("{local}...{to}"),
        ]))?;
        let uncopied: std::collections::HashSet<&str> = uncopied.stdout.lines().collect();
        let copied = self.recorded_copies(local)?;
        let theirs = self.run(&GitCommand::new([
            "log",
            "--reverse",
            "--format=%H%x00%s%x00%an%x00%ct",
            &format!("{from}..{to}"),
        ]))?;
        Ok(parse_briefs(&theirs.stdout)
            .into_iter()
            .filter(|c| uncopied.contains(c.id.as_str()) && !copied.contains(&c.id))
            .collect())
    }

    /// Remember what Copy and Push is about to copy onto `branch`: `pick <source>` lines. A
    /// pick that stops on conflicts and is finished by hand gets a `copy <source> <target>`
    /// line once Continue makes its commit (`note_replay_copy`); only those count as copies
    /// in `missing_commits`. Copies already noted for the branch are kept.
    pub(crate) fn record_replay(&self, branch: &str, commits: &[CommitBrief]) -> Result<()> {
        let path = self.git_file(REPLAY_RECORD)?;
        let mut text = format!("branch {branch}\n");
        for line in self.replay_record(branch).iter().filter(|l| l.starts_with("copy ")) {
            text.push_str(line);
            text.push('\n');
        }
        for c in commits {
            text.push_str(&format!("pick {}\n", c.id));
        }
        write_record(&path, &text)
    }

    /// The lines of the Copy and Push record for `branch`, after its `branch` line; none when
    /// there is no record, it is for another branch, or it can't be read.
    fn replay_record(&self, branch: &str) -> Vec<String> {
        let Some(text) = self
            .git_file(REPLAY_RECORD)
            .ok()
            .and_then(|path| std::fs::read_to_string(path).ok())
        else {
            return Vec::new();
        };
        let mut lines = text.lines();
        if lines.next() != Some(&format!("branch {branch}")) {
            return Vec::new();
        }
        lines.map(str::to_owned).collect()
    }

    /// The cherry-pick a Continue is about to finish, when Copy and Push started it: its
    /// source commit and the branch's tip before the Continue.
    pub(crate) fn replay_in_progress(&self) -> Option<(String, String, String)> {
        let branch = self.head().ok()?.branch?;
        let source = self.operation_ref("CHERRY_PICK_HEAD").ok()??;
        if !self.replay_record(&branch).contains(&format!("pick {source}")) {
            return None;
        }
        let tip = self
            .run(&GitCommand::new(["rev-parse", &format!("refs/heads/{branch}")]))
            .ok()?;
        Some((branch, source, tip.stdout.trim().to_owned()))
    }

    /// After a Continue finished a pick of Copy and Push by hand: the commit it made right
    /// after `before` is the copy of `source`.
    pub(crate) fn note_replay_copy(&self, branch: &str, source: &str, before: &str) -> Result<()> {
        let made = self.run(&GitCommand::new([
            "rev-list",
            "--reverse",
            "--first-parent",
            &format!("{before}..refs/heads/{branch}"),
        ]))?;
        let Some(target) = made.stdout.lines().next() else {
            return Ok(());
        };
        let path = self.git_file(REPLAY_RECORD)?;
        let mut text = format!("branch {branch}\n");
        for line in self.replay_record(branch) {
            text.push_str(&line);
            text.push('\n');
        }
        text.push_str(&format!("copy {source} {target}\n"));
        write_record(&path, &text)
    }

    /// After an Abort of Copy and Push's cherry-pick: what it was about to copy is no longer
    /// in progress, and copies the abort took back are gone. Only copies still on the branch
    /// are kept.
    pub(crate) fn forget_replay(&self, branch: &str) -> Result<()> {
        let path = self.git_file(REPLAY_RECORD)?;
        let local = format!("refs/heads/{branch}");
        let mut text = format!("branch {branch}\n");
        for line in self.replay_record(branch) {
            if let Some((_, target)) = line.strip_prefix("copy ").and_then(|rest| rest.split_once(' '))
                && self.copy_on(target, &local)?
            {
                text.push_str(&line);
                text.push('\n');
            }
        }
        write_record(&path, &text)
    }

    /// The commits Copy and Push copied onto `local` by hand after a conflict: each noted
    /// target must still be on the branch. Nothing else counts, not a commit's place after
    /// the start, nor its author or time.
    fn recorded_copies(&self, local: &str) -> Result<std::collections::HashSet<String>> {
        let mut copies = std::collections::HashSet::new();
        let Some(branch) = local.strip_prefix("refs/heads/") else {
            return Ok(copies);
        };
        for line in self.replay_record(branch) {
            if let Some((source, target)) = line.strip_prefix("copy ").and_then(|rest| rest.split_once(' '))
                && self.copy_on(target, local)?
            {
                copies.insert(source.to_owned());
            }
        }
        Ok(copies)
    }

    /// Whether the noted copy `target` is still on `local`. One taken off the branch may be
    /// gone from the repository since; a check git couldn't make is an error, not a copy to
    /// make again.
    fn copy_on(&self, target: &str, local: &str) -> Result<bool> {
        Ok(self.object_exists(target) && self.ancestry(target, local)?)
    }

    /// Upstream of every local branch that has one, by branch name.
    pub fn branch_tracking(&self) -> Result<std::collections::HashMap<String, Tracking>> {
        let out = self.run(&GitCommand::new([
            "for-each-ref",
            "--format=%(refname)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream:track,nobracket)",
            "refs/heads",
        ]))?;
        Ok(out
            .stdout
            .lines()
            .filter_map(|line| {
                let (name, rest) = line.split_once('\0')?;
                // Short ref names gain a `heads/` prefix when a tag has the same name.
                let branch = crate::repo::local_branch_name(name)?;
                Some((branch.to_owned(), parse_tracking(rest)?))
            })
            .collect())
    }

    /// What deleting the local `branch` would lose.
    pub fn deletion_check(&self, branch: &str) -> Result<DeletionCheck> {
        let upstream = self
            .branch_tracking()?
            .remove(branch)
            .filter(|t| !t.gone)
            .map(|t| format!("{}/{}", t.remote, t.branch));
        let lost = self.only_on(Some(branch), None)?;
        let lost_with_upstream = match &upstream {
            Some(upstream) => self.only_on(Some(branch), Some(upstream))?,
            None => lost.clone(),
        };
        Ok(DeletionCheck {
            lost,
            lost_with_upstream,
        })
    }

    /// Commits of the remote branch `remote_branch` (`origin/x`) that no other branch, remote
    /// branch or tag has: what deleting it on the remote would lose.
    pub fn remote_deletion_check(&self, remote_branch: &str) -> Result<Vec<CommitBrief>> {
        self.only_on(None, Some(remote_branch))
    }

    /// Commits, newest first, of the local `branch` and the remote branch `remote_branch`
    /// (`origin/x`) that no other branch, remote branch or tag has.
    fn only_on(&self, branch: Option<&str>, remote_branch: Option<&str>) -> Result<Vec<CommitBrief>> {
        let mut args = vec![
            "log".to_owned(),
            "--max-count=50".to_owned(),
            "--format=%H%x00%s%x00%an%x00%ct".to_owned(),
        ];
        args.extend(branch.map(|b| format!("refs/heads/{b}")));
        args.extend(remote_branch.map(|b| format!("refs/remotes/{b}")));
        args.push("--not".to_owned());
        // `--exclude` applies to the next `--branches` or `--remotes`, with names relative to it.
        args.extend(branch.map(|b| format!("--exclude={b}")));
        args.push("--branches".to_owned());
        args.extend(remote_branch.map(|b| format!("--exclude={b}")));
        args.extend(["--remotes".to_owned(), "--tags".to_owned()]);
        Ok(parse_briefs(&self.run(&GitCommand::new(args))?.stdout))
    }

    /// The remote to publish new branches to: `origin`, or the only remote there is.
    pub fn default_remote(&self) -> Option<String> {
        let remotes = self.remotes();
        if remotes.iter().any(|r| r == "origin") {
            Some("origin".to_owned())
        } else {
            remotes.into_iter().next()
        }
    }

    /// Commits on `remote`/`branch` that `HEAD` does not have, newest first, after fetching that
    /// branch so the list is current.
    pub fn incoming(&self, remote: &str, branch: &str) -> Result<Vec<CommitBrief>> {
        let tracking = format!("refs/remotes/{remote}/{branch}");
        let refspec = format!("+{}:{tracking}", local_branch_ref(branch));
        self.run(&GitCommand::new(["fetch", "--quiet", remote, &refspec]))?;
        let out = self.run(&GitCommand::new([
            "log",
            "--max-count=20",
            "--format=%H%x00%s%x00%an%x00%ct",
            &format!("HEAD..{tracking}"),
        ]))?;
        Ok(parse_briefs(&out.stdout))
    }

    /// The commit a remote-tracking branch points at, as of the last fetch.
    pub fn remote_tip(&self, remote: &str, branch: &str) -> Option<String> {
        self.run(&GitCommand::new([
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("refs/remotes/{remote}/{branch}"),
        ]))
        .ok()
        .map(|out| out.stdout.trim().to_owned())
        .filter(|id| !id.is_empty())
    }

    /// Pull with rebase requires clean tracked files even when a fast-forward
    /// could keep unrelated edits. Ignore untracked files and dirty submodule contents.
    pub(crate) fn check_pull_worktree(&self, planned: &GitCommand) -> Result<()> {
        if planned.args.iter().any(|arg| arg == "--autostash") {
            return Ok(());
        }
        let status = self.run(&GitCommand::new([
            "--no-optional-locks",
            "status",
            "--porcelain",
            "--untracked-files=no",
            "--ignore-submodules=dirty",
        ]))?;
        if !status.stdout.is_empty() {
            return Err(Error::Git(
                "Commit or stash your changes before pulling with rebase.".into(),
            ));
        }
        Ok(())
    }

    pub(crate) fn pull_fork_point(&self, tracking: &str) -> Option<String> {
        self.run(&GitCommand::new(["merge-base", "--fork-point", tracking, "HEAD"]))
            .ok()
            .map(|out| out.stdout.trim().to_owned())
            .filter(|id| !id.is_empty())
    }

    /// Finish a pull with one pinned target. A second network fetch could change the
    /// range after the backup check. Keep pull's fast-forward and fork-point behavior.
    pub(crate) fn rebase_fetched_branch(
        &self,
        tracking: &str,
        fork: Option<&str>,
        planned: &GitCommand,
    ) -> Result<GitCommand> {
        let tip = self.commit_id("FETCH_HEAD")?;
        if self.compare_commit_id(tracking)? != tip {
            return Err(Error::Git(format!(
                "The fetched commit does not match {tracking}. Fetch and try again."
            )));
        }
        let ff = self.ancestry("HEAD", &tip)?;
        let mut args = if ff { vec!["merge", "--ff-only"] } else { vec!["rebase"] };
        if planned.args.iter().any(|arg| arg == "--autostash") {
            args.push("--autostash");
        } else {
            // Edits can appear during fetch. Respect the reviewed autostash setting.
            self.check_pull_worktree(planned)?;
            args.push("--no-autostash");
        }
        if ff {
            args.push(&tip);
        } else {
            let base = match fork {
                Some(old) if !self.ancestry(old, &tip)? => old,
                _ => &tip,
            };
            if self.backup_in_range(Some(base))? {
                args.push("--no-update-refs");
            }
            args.extend(["--onto", &tip, base]);
        }
        Ok(GitCommand::new(args))
    }

    /// Whether a pre-push hook is installed, honoring `core.hooksPath`.
    pub(crate) fn has_pre_push_hook(&self) -> bool {
        self.has_hook("pre-push")
    }

    /// Whether the hook `name` is installed and hooks are on in Settings, honoring
    /// `core.hooksPath`.
    pub(crate) fn has_hook(&self, name: &str) -> bool {
        if !crate::config::run_hooks() || crate::trust::is_restricted(self.workdir()) {
            return false;
        }
        if crate::config::git_at_least(2, 54) {
            return self.run(&GitCommand::new(["hook", "list", name])).is_ok_and(|out| {
                out.stdout.lines().any(|line| {
                    !line.is_empty() && !line.starts_with("disabled\t") && !line.starts_with("event-disabled\t")
                })
            });
        }
        let Ok(out) = self.run(&GitCommand::new(["rev-parse", "--git-path", &format!("hooks/{name}")])) else {
            return false;
        };
        crate::trust::runnable(&self.workdir().join(out.stdout.trim()))
    }

    pub(crate) fn hook_enabled(&self, name: &str) -> Result<bool> {
        let key = format!("hook.{name}.enabled");
        match self.run(&GitCommand::new(["config", "--includes", "--type=bool", "--get", &key])) {
            Ok(out) => Ok(out.stdout.trim() == "true"),
            Err(Error::Command { code: Some(1), .. }) => Ok(true),
            Err(error) => Err(error),
        }
    }
}

/// What deleting a local branch would lose, for the confirmation sheet.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletionCheck {
    /// Commits on no other branch, remote branch or tag, the branch's upstream included.
    pub lost: Vec<CommitBrief>,
    /// The same when the upstream is deleted too, its own commits included.
    pub lost_with_upstream: Vec<CommitBrief>,
}

/// Lines of `git log --format=%H%x00%s%x00%an%x00%ct`: NUL, unlike any other byte, is never in
/// a subject or a name.
pub(crate) fn parse_briefs(out: &str) -> Vec<CommitBrief> {
    out.lines()
        .filter_map(|line| {
            let mut parts = line.split('\0');
            Some(CommitBrief {
                id: parts.next()?.to_owned(),
                summary: parts.next()?.to_owned(),
                author_name: parts.next()?.to_owned(),
                time: parts.next()?.parse().unwrap_or(0),
            })
        })
        .collect()
}

/// Where Copy and Push writes down what it copies, in the git directory.
const REPLAY_RECORD: &str = "oxbow/replay";

fn write_record(path: &std::path::Path, text: &str) -> Result<()> {
    let failed = |err: std::io::Error| Error::Git(format!("could not write {}: {err}", path.display()));
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(failed)?;
    }
    std::fs::write(path, text).map_err(failed)
}

/// `origin\0refs/heads/main\0ahead 2, behind 1` from `git for-each-ref`.
pub(crate) fn parse_tracking(line: &str) -> Option<Tracking> {
    let mut parts = line.split('\0');
    let remote = parts.next()?.to_owned();
    let branch = parts.next()?.strip_prefix("refs/heads/")?.to_owned();
    if remote.is_empty() || branch.is_empty() {
        return None;
    }
    let track = parts.next().unwrap_or_default();
    let count = |word: &str| {
        track
            .split(", ")
            .find_map(|part| part.strip_prefix(word)?.trim().parse().ok())
            .unwrap_or(0)
    };
    Some(Tracking {
        remote,
        branch,
        ahead: count("ahead "),
        behind: count("behind "),
        gone: track == "gone",
        rewritten: None,
        replay: None,
    })
}

/// Whether git itself refused a commit, before or without any hook: nothing staged, no name
/// or email, an empty message.
fn commit_refused(output: &str) -> bool {
    [
        "nothing to commit",
        "nothing added to commit",
        "no changes added to commit",
        "Author identity unknown",
        "empty ident name",
        "unable to auto-detect email",
        "Aborting commit due to empty commit message",
        "You have unmerged paths",
        "Committing is not possible",
    ]
    .iter()
    .any(|needle| output.contains(needle))
}

/// A line of `git fetch` saying a remote branch or tag is new, moved or gone, e.g.
/// ` * [new branch]      auth -> origin/auth` or `   1a2b3c4..5d6e7f8  main -> origin/main`.
pub fn is_ref_update(line: &str) -> bool {
    let mut chars = line.chars();
    chars.next() == Some(' ')
        && chars.next().is_some_and(|flag| " +-*t".contains(flag))
        && chars.next() == Some(' ')
        && line.contains(" -> ")
        && !line.contains("[up to date]")
}

/// Sort a failure by what git printed.
pub fn classify_failure(error: &Error, pushing_with_hook: bool) -> FailureKind {
    if pull_multiple_branches(error) {
        return FailureKind::PullMultipleBranches;
    }
    let output = match error {
        Error::Command { .. } if index_lock_path(error).is_some() => return FailureKind::IndexLock,
        Error::Command { output, .. } => output,
        Error::Cancelled => return FailureKind::Cancelled,
        Error::Secrets(_) => return FailureKind::Secrets,
        Error::SecretExpired => return FailureKind::SecretExpired,
        Error::SecretScan { .. } => return FailureKind::SecretScan,
        Error::Check(_) => return FailureKind::Check,
        Error::CommitIdentity => return FailureKind::CommitIdentity,
        Error::Changed(_) => return FailureKind::Changed,
        Error::StashKept | Error::StashKeptByIndexLock { .. } => return FailureKind::StashKept,
        Error::NoUndo(..) => return FailureKind::NoUndo,
        Error::PartlyDone { .. } => return FailureKind::PartlyDone,
        _ => return FailureKind::Other,
    };
    let has = |needle: &str| output.contains(needle);
    if has("stale info") {
        FailureKind::StaleLease
    } else if has("[rejected]") || has("non-fast-forward") || has("(fetch first)") {
        FailureKind::Rejected
    } else if has("CONFLICT") || has("could not apply") || has("Resolve all conflicts") {
        FailureKind::Conflict
    } else if has("would be overwritten by checkout") || has("would be overwritten by switch") {
        FailureKind::LocalChanges
    } else if has("is not fully merged") {
        FailureKind::NotMerged
    } else if has("Authentication failed")
        || has("could not read Username")
        || has("could not read Password")
        || has("terminal prompts disabled")
        || has("Invalid username or token")
        || has("Permission denied (publickey")
        || has("Host key verification failed")
        || has("The requested URL returned error: 403")
        || has("The requested URL returned error: 401")
    {
        FailureKind::Auth
    } else if has("Could not resolve host")
        || has("Could not resolve hostname")
        || has("Connection timed out")
        || has("Connection refused")
        || has("Network is unreachable")
        || has("Operation timed out")
        || has("unable to access")
    {
        FailureKind::Network
    } else if pushing_with_hook && !output.lines().any(|l| l.starts_with("To ")) {
        // The hook runs before anything is sent, so the remote never answered.
        FailureKind::Hook
    } else {
        FailureKind::Other
    }
}

pub(crate) fn index_lock_path(error: &Error) -> Option<&str> {
    let output = match error {
        Error::StashKeptByIndexLock { path, .. } => return Some(path),
        Error::Command { output, .. } => output,
        _ => return None,
    };
    output.lines().find_map(|line| {
        let line = line.trim();
        let diagnostic = line.strip_prefix("fatal: ").or_else(|| line.strip_prefix("error: "))?;
        let (path, _) = diagnostic.strip_prefix("Unable to create '")?.rsplit_once("': ")?;
        (Path::new(path).file_name()?.to_str()? == "index.lock").then_some(path)
    })
}

pub(crate) fn pull_multiple_branches(error: &Error) -> bool {
    matches!(error, Error::Command { command, output, .. }
        if (command.starts_with("git pull --rebase ") || command.starts_with("git -c rebase.updateRefs=false pull --rebase "))
            && output.lines().any(|line| line.trim() == "fatal: Cannot rebase onto multiple branches."))
}

/// Read only bounded, non-identifying metadata from this worktree's FETCH_HEAD.
pub(crate) fn fetch_head_diagnostics(git_dir: &Path) -> String {
    const LIMIT: usize = 64 * 1024;
    let path = git_dir.join("FETCH_HEAD");
    match path.symlink_metadata() {
        Ok(meta) if meta.is_file() => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return "missing".into(),
        _ => return "unreadable".into(),
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let Ok(mut file) = options.open(path) else {
        return "unreadable".into();
    };
    let Ok(meta) = file.metadata() else {
        return "unreadable".into();
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return "unreadable".into();
        }
    }
    if !meta.is_file() {
        return "unreadable".into();
    }
    let mut bytes = Vec::new();
    if (&mut file).take(LIMIT as u64).read_to_end(&mut bytes).is_err() {
        return "unreadable".into();
    }
    let truncated = meta.len() > LIMIT as u64
        || (bytes.len() == LIMIT && file.metadata().is_ok_and(|meta| meta.len() > LIMIT as u64));
    if truncated && !bytes.ends_with(b"\n") {
        bytes.truncate(bytes.iter().rposition(|&b| b == b'\n').map_or(0, |end| end + 1));
    }
    // Git skips lines without an object ID, and IDs followed by the not-for-merge marker.
    let targets = bytes
        .split(|&b| b == b'\n')
        .filter(|line| {
            let mut fields = line.splitn(3, |b| *b == b'\t');
            let (Some(id), Some(marker), Some(_)) = (fields.next(), fields.next(), fields.next()) else {
                return false;
            };
            matches!(id.len(), 40 | 64) && id.iter().all(u8::is_ascii_hexdigit) && marker != b"not-for-merge"
        })
        .count();
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .and_then(|time| i64::try_from(time.as_secs()).ok())
        .map_or_else(
            || "unknown".into(),
            |seconds| gix::date::Time::new(seconds, 0).format_or_unix(gix::date::time::format::ISO8601_STRICT),
        );
    let suffix = if truncated { " (first 64 KiB; truncated)" } else { "" };
    let target_word = if targets == 1 { "target" } else { "targets" };
    format!(
        "{} B, mtime {modified}, {targets} merge {target_word}{suffix}",
        meta.len()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_legacy_stash_write_error_needs_a_regular_index_lock() {
        let fx = crate::secrets::support::Fixture::new();
        let repo = Repo::open(fx.path()).unwrap();
        let lock = fx.path().canonicalize().unwrap().join(".git/index.lock");
        let output = "error: could not write index\nThe stash entry is kept in case you need it again.";
        assert_eq!(repo.stash_write_lock(output), None);
        std::fs::write(&lock, "busy").unwrap();
        assert_eq!(repo.stash_write_lock("error: patch failed"), None);
        assert_eq!(repo.stash_write_lock(output).as_deref(), lock.to_str());
        assert_eq!(std::fs::read_to_string(&lock).unwrap(), "busy");
        #[cfg(unix)]
        {
            std::fs::rename(&lock, lock.with_extension("other")).unwrap();
            std::os::unix::fs::symlink(lock.with_extension("other"), &lock).unwrap();
            assert_eq!(repo.stash_write_lock(output), None);
        }
    }

    #[test]
    fn multiple_rebase_targets_are_classified_only_from_the_pull_command() {
        let failure = |command: &str, output: &str| Error::Command {
            command: command.into(),
            code: Some(128),
            output: output.into(),
        };
        let pull = "git pull --rebase --autostash origin refs/heads/main";
        let signature = "fatal: Cannot rebase onto multiple branches.";
        assert_eq!(
            classify_failure(&failure(pull, signature), true),
            FailureKind::PullMultipleBranches
        );
        assert_eq!(
            classify_failure(&failure("git push origin main", signature), true),
            FailureKind::Hook
        );
        assert_eq!(
            classify_failure(&failure("git fetch origin", signature), false),
            FailureKind::Other
        );
        assert_eq!(
            classify_failure(&failure(pull, "fatal: Délai de connexion dépassé."), false),
            FailureKind::Other
        );
        assert_eq!(
            classify_failure(&failure(pull, "fatal: unable to access 'origin'"), false),
            FailureKind::Network
        );
        assert_eq!(
            classify_failure(&failure(pull, "CONFLICT (content): Edit"), false),
            FailureKind::Conflict
        );
    }

    #[test]
    fn fetch_head_diagnostics_count_only_complete_merge_targets_within_the_limit() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(fetch_head_diagnostics(dir.path()), "missing");
        let path = dir.path().join("FETCH_HEAD");
        for width in [40, 64] {
            let hash = "b".repeat(width);
            std::fs::write(
                &path,
                format!("{hash}\t\turl\n{hash}\tnot-for-merge\turl\n{hash}0\t\tbad\n"),
            )
            .unwrap();
            assert!(fetch_head_diagnostics(dir.path()).ends_with("1 merge target"));
        }
        let id = "a".repeat(40);
        let contents = format!(
            "{id}\t\tsecret-url\n{id}\tnot-for-merge\tsecret-url\n{bad}\n{id}\t\t{long}\n",
            bad = "x".repeat(45),
            long = "x".repeat(64 * 1024)
        );
        std::fs::write(&path, &contents).unwrap();
        let details = fetch_head_diagnostics(dir.path());
        assert!(
            details.starts_with(&format!("{} B, mtime ", contents.len())),
            "{details}"
        );
        assert!(
            details.ends_with("1 merge target (first 64 KiB; truncated)"),
            "{details}"
        );
        assert!(!details.contains("secret-url"));
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(path).unwrap();
        assert_eq!(fetch_head_diagnostics(dir.path()), "unreadable");
    }

    fn failed(output: &str) -> Error {
        Error::Command {
            command: "git push".into(),
            code: Some(1),
            output: output.into(),
        }
    }

    #[test]
    fn fetch_lines_that_move_a_ref_are_counted() {
        assert!(is_ref_update(" * [new branch]      auth/3-ui  -> origin/auth/3-ui"));
        assert!(is_ref_update("   1a2b3c4..5d6e7f8  main       -> origin/main"));
        assert!(is_ref_update(
            " + 1a2b3c4...5d6e7f8 wip       -> origin/wip  (forced update)"
        ));
        assert!(is_ref_update(" - [deleted]         (none)     -> origin/old"));
        assert!(!is_ref_update("From github.com:acme/api"));
        assert!(!is_ref_update("Receiving objects:  64% (1203/1880)"));
        assert!(!is_ref_update(" = [up to date]      main       -> origin/main"));
        assert!(!is_ref_update(
            " ! [rejected]        main       -> origin/main  (non-fast-forward)"
        ));
    }

    #[test]
    fn tracking_counts_both_ways() {
        assert_eq!(
            parse_tracking("origin\0refs/heads/main\0ahead 2, behind 1"),
            Some(Tracking {
                remote: "origin".into(),
                branch: "main".into(),
                ahead: 2,
                behind: 1,
                gone: false,
                rewritten: None,
                replay: None
            })
        );
        let gone = parse_tracking("origin\0refs/heads/old\0gone").unwrap();
        assert!(gone.gone);
        assert_eq!(parse_tracking("origin\0refs/heads/x\0").unwrap().ahead, 0);
        assert_eq!(parse_tracking("\0\0"), None);
    }

    #[test]
    fn failures_are_sorted_by_what_git_printed() {
        let kind = |out: &str| classify_failure(&failed(out), false);
        assert_eq!(
            kind(" ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs"),
            FailureKind::Rejected
        );
        assert_eq!(
            kind(" ! [rejected]        main -> main (stale info)"),
            FailureKind::StaleLease
        );
        assert_eq!(
            kind("fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com"),
            FailureKind::Network
        );
        assert_eq!(
            kind("git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository."),
            FailureKind::Auth
        );
        assert_eq!(
            kind("CONFLICT (content): Merge conflict in a.txt\nerror: could not apply 1234567... Edit"),
            FailureKind::Conflict
        );
        assert_eq!(
            classify_failure(&failed("tests failed\nerror: failed to push some refs to 'x'"), true),
            FailureKind::Hook
        );
        assert_eq!(
            kind("error: Your local changes to the following files would be overwritten by checkout:\n\ta.txt"),
            FailureKind::LocalChanges
        );
        assert_eq!(
            kind("error: the branch 'x' is not fully merged\nhint: If you are sure you want to delete it"),
            FailureKind::NotMerged
        );
        assert_eq!(kind("something else"), FailureKind::Other);
        assert_eq!(classify_failure(&Error::Cancelled, false), FailureKind::Cancelled);
    }
}
