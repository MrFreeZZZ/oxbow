//! Turning an [`Action`] into the git commands it runs ([`Repo::plan`]): what the
//! confirmation sheet shows is exactly what [`Repo::perform`] runs.

//! The working copy: what changed since the last commit, staging and committing.
//!
//! Status and diffs come from the `git` command line, so they honor every setting that affects
//! them (ignore rules, attributes, line endings, fsmonitor), and a hunk shown on screen is
//! exactly the hunk `git apply` gets when it is staged. Every change to the repository is an
//! [`Action`] that turns into the [`GitCommand`]s shown in the confirmation sheet.

use crate::action::{Action, Plan, PullMode};
use crate::cli::{GitCommand, literal};
use crate::commit::FileStatus;
use crate::config;
use crate::edit::plan_reset;
use crate::error::{Error, Result};
use crate::lfs;
use crate::oplog::short_id;
use crate::repo::{Repo, branch_label, local_branch_ref};
use crate::tags;
use crate::worktree::Side;

/// Execution builds fresh commands but never needs the sheet's description of commit checks.
#[derive(Clone, Copy, PartialEq, Eq)]
enum PlanPurpose {
    Preview,
    Execute,
}

/// Put uncommitted changes, new files included, aside before switching to `branch`.
pub(crate) fn stash_before(branch: &str) -> GitCommand {
    GitCommand::new([
        "stash".to_owned(),
        "push".to_owned(),
        "--include-untracked".to_owned(),
        "-m".to_owned(),
        format!("Before switching to {branch}"),
    ])
    .comment("keeps your uncommitted files in the stash, new ones too")
}

/// What a commit or push says when Settings turned hooks off.
pub(crate) const HOOKS_OFF: &str = "--no-verify: Git hooks are turned off in Settings";

/// Explicit branch refs keep local and remote tags with the same name out of a push.
pub(crate) fn refspec(branch: &str, upstream: &str) -> String {
    format!("{}:{}", local_branch_ref(branch), local_branch_ref(upstream))
}

pub(crate) fn stdin_note(path: &str, header: &str) -> String {
    format!("the patch of the {header} hunk of {path} comes on stdin")
}

pub(crate) fn hunk_command(side: Side, forward: bool) -> GitCommand {
    let args: &[&str] = match (side, forward) {
        (_, true) => &["apply", "--cached", "-"],
        (Side::Staged, false) => &["apply", "--cached", "--reverse", "-"],
        (Side::Unstaged, false) => &["apply", "--reverse", "-"],
    };
    GitCommand::new(args.iter().copied())
}

/// A message split at its blank lines, each paragraph trimmed.
pub(crate) fn paragraphs(message: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    for line in message.lines() {
        if line.trim().is_empty() {
            if !current.is_empty() {
                out.push(current.join("\n").trim().to_owned());
                current.clear();
            }
        } else {
            current.push(line.trim_end());
        }
    }
    if !current.is_empty() {
        out.push(current.join("\n").trim().to_owned());
    }
    out
}

fn push_lease(repo: &Repo, branch: &str, lease: Option<&str>) -> Result<String> {
    let Some(id) = lease.filter(|id| !branch.contains(':') && repo.is_full_oid(id)) else {
        return Err(Error::Git(format!(
            "Review {branch} again before pushing. Its expected remote commit is missing."
        )));
    };
    Ok(format!("--force-with-lease={}:{id}", local_branch_ref(branch)))
}

/// Match the two naming schemes from offerBackup, including collision suffixes.
/// Ordinary user branches such as backup/release are still part of the stack.
pub(crate) fn is_backup_branch(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("backup/").or_else(|| name.strip_prefix("backup-")) else {
        return false;
    };
    let Some((source, purpose)) = rest.rsplit_once("-before-") else {
        return false;
    };
    let reason = match purpose.split_once('-') {
        Some((reason, n)) if n.parse::<u32>().is_ok_and(|n| n >= 2) => reason,
        _ => purpose,
    };
    !source.is_empty() && matches!(reason, "reset" | "stack" | "delete" | "rebase")
}

#[derive(Clone, PartialEq, Eq, serde::Deserialize)]
pub struct BackupBranch {
    pub name: String,
    pub source: Option<String>,
    pub commit: String,
}

impl Repo {
    /// A bare updateRefs key is true, whereas updateRefs = is false.
    pub(crate) fn rebase_updates_refs(&self) -> bool {
        self.run(&GitCommand::new(["config", "--bool", "--get", "rebase.updateRefs"]))
            .is_ok_and(|out| out.stdout.trim() == "true")
    }

    // Check both loose and packed branches. Any failure leaves the decision to Git.
    fn may_have_backup(&self) -> bool {
        if self.uses_reftable() {
            return true;
        }
        let repo = self.local();
        let Ok(refs) = repo.references() else { return true };
        let Ok(mut branches) = refs.local_branches() else {
            return true;
        };
        branches.any(|r| match r {
            Ok(branch) => branch.name().as_bstr().starts_with(b"refs/heads/backup"),
            Err(_) => true,
        })
    }

    /// Git cannot exclude individual refs from --update-refs. Only turn it off
    /// when a saved tip is actually in the range that can be rewritten.
    pub(crate) fn backup_in_range(&self, base: Option<&str>) -> Result<bool> {
        if !self.may_have_backup() || self.head()?.commit.is_none() {
            return Ok(false);
        }
        let mut args = vec!["for-each-ref", "--format=%(refname:strip=2)", "--merged=HEAD"];
        if let Some(base) = base {
            args.extend(["--no-merged", base]);
        }
        args.extend(["refs/heads/backup/", "refs/heads/backup-*"]);
        Ok(self.run(&GitCommand::new(args))?.stdout.lines().any(is_backup_branch))
    }

    /// The same source and SHA must still be current when execution acquires its turn.
    pub fn plan_with_backup(&self, action: &Action, backup: Option<&BackupBranch>) -> Result<Plan> {
        self.plan_for(action, backup, PlanPurpose::Preview)
    }

    pub(crate) fn execution_plan(&self, action: &Action, backup: Option<&BackupBranch>) -> Result<Plan> {
        self.plan_for(action, backup, PlanPurpose::Execute)
    }

    fn plan_for(&self, action: &Action, backup: Option<&BackupBranch>, purpose: PlanPurpose) -> Result<Plan> {
        let mut plan = self.build_plan(action, purpose)?;
        let Some(backup) = backup else { return Ok(plan) };
        let (source, commit) = match action {
            Action::Reset {
                mode: crate::ResetMode::Hard,
                ..
            }
            | Action::Merge {
                method: crate::MergeMethod::Rebase,
                ..
            } => {
                let head = self.head()?;
                (head.branch, head.commit)
            }
            Action::EditStack {
                plan: crate::StackPlan { top: name, .. },
            }
            | Action::DeleteBranch { name, force: true, .. } => {
                (Some(name.clone()), Some(self.commit_id(&local_branch_ref(name))?))
            }
            _ => return Err(Error::Git("This operation cannot create a backup branch.".into())),
        };
        if backup.source != source || commit.as_ref() != Some(&backup.commit) {
            return Err(Error::Git(
                "The branch changed. Review the operation again before creating a backup.".into(),
            ));
        }
        let name = backup.name.as_str();
        if !is_backup_branch(name)
            || self
                .run(&GitCommand::new(["check-ref-format", "--branch", name]))
                .is_err()
            || self.read_ref_target(&local_branch_ref(name))?.is_some()
        {
            return Err(Error::Git(format!(
                "Cannot create {name}. Review the backup branch name."
            )));
        }
        // Git's automatic update-refs would move the backup to the rewritten tip too.
        // Edit Stack's explicit update-ref instructions still run.
        if crate::config::git_at_least(2, 38) {
            for command in &mut plan.commands {
                if command.args.first().is_some_and(|s| s == "rebase") {
                    command.args.retain(|a| a != "--update-refs" && a != "--no-update-refs");
                    command.args.insert(1, "--no-update-refs".to_owned());
                    if matches!(action, Action::Merge { .. }) {
                        command.comment =
                            Some("Only the current branch moves. The backup stays at the original commit.".into());
                    }
                }
            }
        }
        plan.commands.insert(
            0,
            GitCommand::new(["branch", "--no-track", name, &backup.commit])
                .comment("keeps the original commits without switching branches"),
        );
        Ok(plan)
    }

    fn unstage_paths(&self, paths: &[String]) -> Result<Vec<String>> {
        let mut selected = paths.to_vec();
        if !self.ordinary_index_edits(paths) {
            // A rename is a deletion of the old path too: unstage both halves.
            for file in self.working_files()?.staged {
                if let Some(old) = file.old_path
                    && selected.contains(&file.path)
                    && !selected.contains(&old)
                {
                    selected.push(old);
                }
            }
        }
        Ok(selected)
    }

    /// The commands `action` will run.
    pub fn plan(&self, action: &Action) -> Result<Plan> {
        self.build_plan(action, PlanPurpose::Preview)
    }

    // A confirmation can stay open while another checkout, commit or upstream change happens.
    // Check again when rebuilding the plan after the action gets its turn.
    pub(crate) fn check_push_source(&self, action: &Action) -> Result<()> {
        let (expected, branch, remote, upstream, publish) = match action {
            Action::Push {
                expected_head: Some(id),
                branch,
                remote,
                upstream,
                set_upstream,
                ..
            } => (id, branch, remote, upstream, *set_upstream),
            Action::PullAndPush {
                expected_head: Some(id),
                branch,
                remote,
                upstream,
                ..
            }
            | Action::ReplayAndPush {
                expected_head: Some(id),
                branch,
                remote,
                upstream,
                ..
            } => (id, branch, remote, upstream, false),
            _ => return Ok(()),
        };
        let head = self.head()?;
        if head.branch.as_ref() != Some(branch) || head.commit.as_ref() != Some(expected) {
            return Err(Error::Changed(
                "The local branch changed. Review the commits before pushing again.".into(),
            ));
        }
        let same_target = match self.tracking_for_branch(branch)? {
            Some(t) if !t.gone => !publish && t.remote == *remote && t.branch == *upstream,
            Some(t) => {
                matches!(action, Action::Push { .. })
                    && t.remote == *remote
                    && (t.branch == *upstream || (publish && branch == upstream))
            }
            None => publish,
        };
        if !same_target {
            return Err(Error::Changed(
                "The upstream changed. Review the destination before pushing again.".into(),
            ));
        }
        Ok(())
    }

    fn build_plan(&self, action: &Action, purpose: PlanPurpose) -> Result<Plan> {
        self.check_protected(action)?;
        self.check_push_source(action)?;
        if crate::stash::requires_idle_checkout(action)
            && (self.operation()?.is_some() || !self.conflicted_paths()?.is_empty())
        {
            return Err(crate::stash::busy_checkout());
        }
        if let Action::StashApplyFiles { head, .. } | Action::StashTakeVersion { head, .. } = action
            && self.head()? != *head
        {
            return Err(Error::Changed(
                "The checked-out branch or commit changed. Review the stash again.".into(),
            ));
        }
        let preview = purpose == PlanPurpose::Preview;
        let paths = |args: &[&str], paths: &[String]| {
            GitCommand::new(
                args.iter()
                    .map(|s| s.to_string())
                    .chain(["--".to_owned()])
                    .chain(paths.iter().map(|p| literal(p))),
            )
        };
        let mut steps = Vec::new();
        let commands = match action {
            Action::Stage { paths: p } => {
                if p.iter().any(|path| path.contains('\0')) {
                    return Err(Error::Git("a path cannot contain a NUL byte".into()));
                }
                let add = if !p.is_empty() && config::git_at_least(2, 25) {
                    let mut input = String::with_capacity(p.iter().map(|path| path.len() + ":(literal)\0".len()).sum());
                    for path in p {
                        input.push_str(&literal(path));
                        input.push('\0');
                    }
                    GitCommand::new(["add", "--pathspec-from-file=-", "--pathspec-file-nul"]).input(input)
                } else {
                    paths(&["add"], p)
                };
                vec![add.comment("add the files to the next commit")]
            }
            Action::Unstage { paths: p } => {
                if self.head()?.commit.is_some() {
                    let p = self.unstage_paths(p)?;
                    vec![
                        paths(&["restore", "--staged"], &p).comment("take them out of the next commit, keep the edits"),
                    ]
                } else {
                    vec![
                        paths(&["rm", "--cached", "-r", "--quiet"], p)
                            .comment("nothing is committed yet, so just unstage"),
                    ]
                }
            }
            Action::Discard { paths: p } => {
                let tree = self.working_files()?;
                let untracked: Vec<String> = p
                    .iter()
                    .filter(|path| {
                        tree.unstaged
                            .iter()
                            .any(|f| &f.path == *path && f.status == FileStatus::Untracked)
                    })
                    .cloned()
                    .collect();
                let tracked: Vec<String> = p.iter().filter(|path| !untracked.contains(path)).cloned().collect();
                let mut commands = Vec::new();
                if !tracked.is_empty() {
                    commands.push(
                        paths(&["restore", "--worktree"], &tracked).comment("put back the staged or committed version"),
                    );
                }
                if !untracked.is_empty() {
                    commands
                        .push(paths(&["clean", "-f"], &untracked).comment("delete the new files git does not track"));
                }
                commands
            }
            Action::StageHunk {
                path,
                header,
                check,
                lines,
            }
            | Action::UnstageHunk {
                path,
                header,
                check,
                lines,
            }
            | Action::DiscardHunk {
                path,
                header,
                check,
                lines,
            } => {
                let forward = matches!(action, Action::StageHunk { .. });
                let side = match action {
                    Action::UnstageHunk { .. } => Side::Staged,
                    _ => Side::Unstaged,
                };
                let cmd = hunk_command(side, forward);
                match lines {
                    None => vec![cmd.comment(stdin_note(path, header))],
                    Some(lines) => {
                        let patch = self.hunk_patch(path, side, header, check, Some(lines), forward)?;
                        let what = match action {
                            Action::StageHunk { .. } => {
                                "--cached: only the staging area changes, your file stays as is. By hand: git add -p, then e"
                            }
                            Action::UnstageHunk { .. } => "--reverse: take these lines back out of the staging area",
                            _ => "--reverse: undo just these lines in the file on disk",
                        };
                        vec![cmd.comment(what).input(patch)]
                    }
                }
            }
            Action::StageChangelist { list, paths } => self.plan_list_part(list.as_deref(), paths, false)?,
            Action::DiscardChangelist { list, paths } => self.plan_list_part(list.as_deref(), paths, true)?,
            Action::Untrack { paths: p } => vec![
                paths(&["rm", "-r", "--cached", "--quiet"], p)
                    .comment("stop tracking them: they stay on disk, and leave the repository with the next commit"),
            ],
            Action::Ignore { pattern, untrack } => {
                let mut commands = Vec::new();
                if let Some(path) = untrack {
                    commands.push(
                        GitCommand::new(["rm", "-r", "--cached", "--quiet", "--", &literal(path)])
                            .comment("stop tracking it: it stays on disk, and leaves the repository with the next commit"),
                    );
                }
                commands.push(
                    GitCommand::new(["add", "--", ".gitignore"])
                        .comment("stage .gitignore, so the rule reaches everyone with the next commit")
                        .before(format!("echo {} >> .gitignore", crate::cli::shell_quote(pattern))),
                );
                commands
            }
            Action::Commit {
                message,
                amend,
                empty,
                no_verify,
                sign_off,
                skip_checks,
                changelist,
                ..
            } => {
                if *empty && (*amend || changelist.is_some()) {
                    return Err(Error::Git("a commit without changes can't amend or take a changelist".into()));
                }
                let mut args = ["-c", crate::perform::COMMIT_IDENTITY_CONFIG, "commit"].map(str::to_owned).to_vec();
                if *empty {
                    args.extend(["--allow-empty".to_owned(), "--only".to_owned()]);
                }
                if *amend {
                    args.push("--amend".to_owned());
                }
                if *no_verify || !config::run_hooks() {
                    args.push("--no-verify".to_owned());
                }
                if *sign_off {
                    args.push("--signoff".to_owned());
                }
                // One -m per paragraph, as people type it; git puts the blank lines back between them.
                for paragraph in paragraphs(message) {
                    args.push("-m".to_owned());
                    args.push(paragraph);
                }
                let mut cmd = GitCommand::new(args);
                if preview && !skip_checks {
                    cmd.before = self.checks_before();
                }
                if let Some(id) = changelist {
                    let cmd = if *amend {
                        cmd.comment("replace the last commit with one that also has the changes of the list")
                    } else if *no_verify {
                        cmd.comment("--no-verify: skip the pre-commit and commit-msg hooks this once")
                    } else if !config::run_hooks() {
                        cmd.comment(HOOKS_OFF)
                    } else {
                        cmd.comment("commit what that staging area has")
                    };
                    self.plan_changelist_commit(id, cmd)?
                } else {
                    let cmd = if *empty {
                        cmd.comment("make a commit without changing any files")
                    } else if *amend {
                        cmd.comment("replace the last commit with one that also has the staged changes")
                    } else if *no_verify {
                        cmd.comment("--no-verify: skip the pre-commit and commit-msg hooks this once")
                    } else if !config::run_hooks() {
                        cmd.comment(HOOKS_OFF)
                    } else if *sign_off {
                        cmd.comment("--signoff: the message ends with Signed-off-by and your name and email")
                    } else {
                        cmd
                    };
                    vec![cmd]
                }
            }
            Action::Fetch { remote } => vec![self.fetch_command(remote.as_deref()).with_progress()],
            Action::Pull {
                remote,
                branch,
                fetch_first,
                submodules,
                mode,
            } => {
                let mut plan = Vec::new();
                if *fetch_first {
                    plan.push(self.fetch_command(Some(remote)).with_progress());
                }
                plan.extend(self.pull_commands(remote, branch, *mode)?);
                if *submodules {
                    plan.extend(self.submodules_after_pull(remote, branch));
                }
                plan
            }
            Action::Push {
                expected_head,
                remote,
                branch,
                upstream,
                set_upstream,
                force,
                lease,
                no_verify,
                submodules,
                merge_request,
            } => {
                self.check_push_submodules(branch)?;
                let mut args = vec!["push".to_owned()];
                let mut notes = Vec::new();
                if *submodules {
                    args.push("--recurse-submodules=on-demand".to_owned());
                    notes.push("--recurse-submodules=on-demand: push the submodule commits it records first".to_owned());
                }
                if *no_verify {
                    args.push("--no-verify".to_owned());
                    notes.push("--no-verify: skip the pre-push hook this one time".to_owned());
                } else if !config::run_hooks() {
                    args.push("--no-verify".to_owned());
                    notes.push(HOOKS_OFF.to_owned());
                }
                if *set_upstream {
                    args.push("-u".to_owned());
                    notes.push(format!("-u: remember {remote}/{upstream} as the upstream"));
                }
                match (force, lease) {
                    (true, Some(lease)) => {
                        args.push(push_lease(self, upstream, Some(lease))?);
                        notes.push(format!(
                            "--force-with-lease: overwrite only if {remote}/{upstream} is still {}",
                            short_id(lease)
                        ));
                    }
                    (true, None) => {
                        return Err(Error::Git("Force push requires the expected remote commit.".into()));
                    }
                    _ => {}
                }
                for (option, note) in merge_request.iter().flat_map(|m| m.push_options()) {
                    args.extend(["-o".to_owned(), option]);
                    if !note.is_empty() {
                        notes.push(note);
                    }
                }
                args.push(remote.clone());
                // Git needs a local branch for -u. Otherwise pin the exact reviewed object
                // even if an external process moves the branch after the last check.
                args.push(match expected_head {
                    Some(id) if !set_upstream => format!("{id}:{}", local_branch_ref(upstream)),
                    _ => refspec(branch, upstream),
                });
                if notes.is_empty() {
                    notes.push(format!("sends the commits {remote}/{upstream} does not have yet"));
                }
                vec![GitCommand::new(args).comment(notes.join("; ")).with_progress()]
            }
            Action::PullAndPush {
                remote,
                branch,
                upstream,
                no_verify,
                ..
            } => {
                let mut push = vec!["push".to_owned()];
                if *no_verify || !config::run_hooks() {
                    push.push("--no-verify".to_owned());
                }
                push.extend([remote.clone(), refspec(branch, upstream)]);
                let mut plan = self.pull_commands(remote, upstream, None)?;
                plan.push(
                    GitCommand::new(push)
                        .comment("then send your commits on top")
                        .with_progress(),
                );
                plan
            }
            Action::ReplayAndPush {
                remote,
                branch,
                upstream,
                base,
                lease,
                no_verify,
                ..
            } => self.plan_replay_and_push(remote, branch, upstream, base, lease, *no_verify)?,
            Action::AbortRebase => {
                vec![GitCommand::new(["rebase", "--abort"]).comment("back to where the branch was before the pull")]
            }
            Action::Switch { branch, stash, keep } => {
                if self.direct_ref(&local_branch_ref(branch))?.is_none() {
                    return Err(Error::Changed(format!("The local branch {branch} no longer exists.")));
                }
                let mut commands = Vec::new();
                if let Some(name) = keep {
                    commands.push(
                        GitCommand::new(["branch", name])
                            .comment(format!("{name} keeps the commits made without a branch")),
                    );
                }
                if *stash {
                    commands.push(stash_before(branch));
                }
                commands.push(
                    GitCommand::new(["switch", "--no-guess", branch]).comment("switch: the modern form of \"git checkout <branch>\""),
                );
                commands
            }
            Action::Detach { commit, stash } => {
                // The stash message reads better with a short sha; the command takes the whole
                // one, since seven characters can match more than one object.
                let full_sha = self.is_full_oid(commit);
                let short = if full_sha { &commit[..7] } else { commit.as_str() };
                let mut commands = Vec::new();
                if *stash {
                    commands.push(stash_before(short));
                }
                commands.push(
                    GitCommand::new(["switch", "--detach", commit.as_str()])
                        .comment("--detach: HEAD points at a commit, not at a branch"),
                );
                commands
            }
            Action::Track { remote, branch, stash } => {
                let mut commands = Vec::new();
                if *stash {
                    commands.push(stash_before(branch));
                }
                commands.push(
                    GitCommand::new([
                        "switch".to_owned(),
                        "--track".to_owned(),
                        format!("refs/remotes/{remote}/{branch}"),
                    ])
                        .comment(format!("--track: create {branch} that follows {remote}/{branch}")),
                );
                commands
            }
            Action::CreateBranch {
                name,
                start,
                switch,
                publish,
                fetch,
                stash,
            } => {
                let at = start
                    .as_deref()
                    .map_or("the current commit", branch_label);
                // A start on the remote just fetched is where the branch begins, not what it follows.
                let fetched_start = start.as_deref().filter(|start| {
                    fetch.as_deref().is_some_and(|remote| {
                        start.strip_prefix("refs/remotes/").unwrap_or(start).starts_with(&format!("{remote}/"))
                    })
                });
                let no_track = fetched_start.is_some();
                let mut args = if *switch { vec!["switch".to_owned()] } else { vec!["branch".to_owned()] };
                if no_track {
                    args.push("--no-track".to_owned());
                }
                if *switch {
                    args.push("-c".to_owned());
                }
                args.push(name.clone());
                args.extend(start.as_deref().map(|start| {
                    if no_track && !start.starts_with("refs/") {
                        format!("refs/remotes/{start}")
                    } else {
                        self.branch_revision(start)
                    }
                }));
                let head = self.head()?.branch;
                let mut commands = Vec::new();
                if let Some(remote) = fetch {
                    commands.push(self.fetch_command(Some(remote)).with_progress());
                }
                if *stash && *switch {
                    commands.push(stash_before(name));
                }
                let follows = if no_track {
                    format!("; --no-track: it doesn’t follow {at}")
                } else {
                    String::new()
                };
                commands.push(GitCommand::new(args).comment(if *switch {
                    format!("-c: create the branch at {at}, then switch to it{follows}")
                } else {
                    format!(
                        "creates the branch at {at}, you stay on {}{follows}",
                        head.as_deref().unwrap_or("the current commit")
                    )
                }));
                if let Some(remote) = publish {
                    commands.push(
                        GitCommand::new(["push", "-u", remote, &refspec(name, name)])
                            .comment(format!("-u: remember {remote}/{name} as its upstream"))
                            .with_progress(),
                    );
                }
                commands
            }
            Action::RenameBranch { from, to, upstream } => {
                let mut commands =
                    vec![GitCommand::new(["branch", "-m", from, to]).comment("-m: move, which renames the branch")];
                if let Some(up) = upstream {
                    commands.push(
                        GitCommand::new(["push", "-u", &up.remote, &refspec(to, to)])
                            .comment(format!("publish the new name and make {}/{to} the upstream", up.remote))
                            .with_progress(),
                    );
                    commands.push(
                        GitCommand::new([
                            "push".to_owned(),
                            up.remote.clone(),
                            "--delete".to_owned(),
                            local_branch_ref(&up.branch),
                        ])
                        .comment("then remove the old name there")
                        .with_progress(),
                    );
                }
                commands
            }
            Action::DeleteBranch { name, force, upstream } => {
                let mut commands = vec![if *force {
                    GitCommand::new(["branch", "-D", name])
                        .comment("-D: delete even though the commits are not merged anywhere")
                } else {
                    GitCommand::new(["branch", "-d", name]).comment("-d: deletes only when no work would be lost")
                }];
                if let Some(up) = upstream {
                    commands.push(
                        GitCommand::new([
                            "push".to_owned(),
                            up.remote.clone(),
                            "--delete".to_owned(),
                            local_branch_ref(&up.branch),
                        ])
                        .comment(format!("removes {}/{} for everyone", up.remote, up.branch))
                        .with_progress(),
                    );
                }
                commands
            }
            Action::DeleteRemoteBranch {
                remote,
                branch,
                expect: None,
            } => vec![
                GitCommand::new(["push", remote, "--delete", &local_branch_ref(branch)])
                    .comment("--delete: remove the branch on the remote")
                    .with_progress(),
            ],
            Action::DeleteRemoteBranch {
                remote,
                branch,
                expect: Some(sha),
            } => vec![
                GitCommand::new([
                    "push".to_owned(),
                    push_lease(self, branch, Some(sha))?,
                    remote.clone(),
                    "--delete".to_owned(),
                    local_branch_ref(branch),
                ])
                .comment(format!(
                    "--force-with-lease: only while {branch} there is still the commit that was merged, so newer pushes stay"
                ))
                .with_progress(),
            ],
            Action::Merge {
                branch,
                method,
                message,
            } => self.plan_merge(branch, *method, message.as_deref())?,
            Action::Continue { message, .. } => self.plan_continue(message.as_deref())?,
            Action::Abort => self.plan_abort()?,
            Action::Skip => self.plan_skip()?,
            Action::Resolve { path, .. } => vec![GitCommand::new(["add", "--", &literal(path)]).comment(format!(
                "stage the reviewed result of {path}; unchanged working text is not rewritten"
            ))],
            Action::ResolveWorking { path, stages } => {
                if self.verify_conflict(path, Some(stages))? {
                    return Err(Error::Git("resolve symbolic links and submodules by taking a side".into()));
                }
                vec![GitCommand::new(["add", "--", &literal(path)]).comment("stage the reviewed working file or its deletion without rewriting it")]
            }
            Action::TakeFile { path, side, stages } => self.plan_take_file(path, *side, stages)?,
            Action::CherryPick { commit } => self.plan_cherry_pick(commit)?,
            Action::SavePatches {
                to,
                since,
                count,
                into,
                one_file,
            } => self.plan_save_patches(to, since.as_deref(), *count, into, *one_file)?,
            Action::ApplyPatches { paths } => self.plan_apply_patches(paths)?,
            Action::Revert { commit } => self.plan_revert(commit)?,
            Action::RevertFile { commit, path, old_path } => {
                self.plan_file_patch(commit, path, old_path.as_deref(), true)?
            }
            Action::CherryPickFile { commit, path, old_path } => {
                self.plan_file_patch(commit, path, old_path.as_deref(), false)?
            }
            Action::TakeVersion { commit, path } => self.plan_take_version(commit, path)?,
            Action::RestoreLocalVersion { path, id } => self.plan_restore_local(path, id)?,
            Action::ApplySuggestion {
                commit,
                path,
                start,
                end,
                lines,
            } => self.plan_apply_suggestion(commit, path, *start, *end, lines)?,
            Action::Reset { commit, mode } => plan_reset(commit, *mode),
            Action::StashPush {
                message,
                paths,
                staged: true,
                ..
            } => {
                if !config::git_at_least(2, 35) {
                    return Err(Error::Git(
                        "Stash Staged needs git 2.35 or later; update git, or stash the files instead".into(),
                    ));
                }
                let mut args = vec!["stash".to_owned(), "push".to_owned(), "--staged".to_owned()];
                if let Some(message) = message.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
                    args.extend(["-m".to_owned(), message.to_owned()]);
                }
                if !paths.is_empty() {
                    args.push("--".to_owned());
                    args.extend(paths.iter().map(|p| literal(p)));
                }
                vec![GitCommand::new(args).comment("--staged: only what is staged goes into the stash; unstaged changes stay")]
            }
            Action::StashHunk {
                path,
                header,
                check,
                lines,
                message,
            } => {
                let lines = lines.as_deref();
                let forward = self.hunk_patch(path, Side::Unstaged, header, check, lines, true)?;
                let back = self.hunk_patch(path, Side::Unstaged, header, check, lines, false)?;
                let (stash, message) = self.stash_commit_of(&forward, message.as_deref())?;
                vec![
                    GitCommand::new(["stash", "store", "-m", &message, &stash])
                        .comment("a stash Oxbow made of these lines on the last commit joins the list"),
                    GitCommand::new(["apply", "--reverse", "-"])
                        .comment("--reverse: take just these lines out of the file on disk")
                        .input(back),
                ]
            }
            Action::StashPush {
                message,
                untracked,
                paths,
                ..
            } => {
                let mut args = vec!["stash".to_owned(), "push".to_owned()];
                if *untracked {
                    args.push("--include-untracked".to_owned());
                }
                if let Some(message) = message.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
                    args.extend(["-m".to_owned(), message.to_owned()]);
                }
                if !paths.is_empty() {
                    args.push("--".to_owned());
                    args.extend(paths.iter().map(|p| literal(p)));
                }
                let cmd = GitCommand::new(args);
                vec![match (paths.is_empty(), *untracked) {
                    (false, true) => cmd.comment("-- then paths: only these files; --include-untracked: new ones too"),
                    (false, false) => cmd.comment("-- then paths: only these files, the rest stays as it is"),
                    (true, true) => cmd.comment("--include-untracked: new files are stashed too"),
                    (true, false) => cmd.comment("new, untracked files stay where they are"),
                }]
            }
            Action::StashApply {
                index,
                id,
                pop,
                keep_index,
            } => {
                let name = self.stash_ref(*index, id)?;
                let mut args = vec!["stash", if *pop { "pop" } else { "apply" }];
                if *keep_index {
                    args.push("--index");
                }
                args.push(&name);
                let comment = match (*pop, *keep_index) {
                    (true, true) => "pop: apply, then delete the stash; --index: staged files come back staged",
                    (true, false) => "pop: apply, then delete the stash",
                    (false, true) => "the stash stays in the list; --index: staged files come back staged",
                    (false, false) => "the stash stays in the list",
                };
                vec![GitCommand::new(args).comment(comment)]
            }
            Action::StashApplyFiles { head: _, index, id, paths } => self.plan_apply_stash_files(*index, id, paths)?,
            Action::StashRemoveFiles { index, id, paths } => self.plan_remove_stash_files(*index, id, paths, preview)?,
            Action::StashTakeVersion { head: _, index, id, path } => self.plan_take_stash_version(*index, id, path)?,
            Action::StashRename { index, id, message } => self.plan_rename_stash(*index, id, message)?,
            Action::StashDrop { index, id, .. } => vec![
                GitCommand::new(["stash".to_owned(), "drop".to_owned(), self.stash_ref(*index, id)?])
                    .comment("later stashes move up one number"),
            ],
            Action::StashStore { id, message, recovery, drop_id } => {
                if !self.is_full_oid(id) {
                    return Err(Error::Git("Expected a stash commit ID.".into()));
                }
                let current = self.stash_records()?;
                if *recovery {
                    self.check_recovered_stash(id)?;
                } else {
                    self.verify_drop(drop_id.as_deref(), id, message, &current)?;
                }
                let mut store = if current.first().is_some_and(|entry| entry.id == *id) {
                    GitCommand::new(["reflog", "write", "refs/stash", id, id, message])
                } else {
                    GitCommand::new(["stash", "store", "-m", message, "--", id])
                };
                store.expected_stashes = Some(current);
                vec![store.comment("puts the dropped stash back as stash@{0}")]
            }
            Action::StashBranch { index, id, name } => vec![
                GitCommand::new([
                    "stash".to_owned(),
                    "branch".to_owned(),
                    name.clone(),
                    self.stash_ref(*index, id)?,
                ])
                .comment("a new branch where the stash was made, with the stash applied and dropped"),
            ],
            Action::AddRemote { name, url } => vec![
                GitCommand::new(["remote", "add", name, url])
                    .comment(format!("Fetch shows {name}’s branches as {name}/…")),
            ],
            Action::SetRemoteUrl { name, url } => vec![
                GitCommand::new(["remote", "set-url", name, url]).comment("fetch and push both use the new address"),
            ],
            Action::AddSshKey { key } => vec![crate::ssh::add_key_command(key)],
            Action::RemoveRemote { name } => vec![
                GitCommand::new(["remote", "remove", name])
                    .comment(format!("{name}/… branches go too; local branches stay")),
            ],
            Action::CreateTag {
                name,
                commit,
                message,
                push,
            } => tags::plan_create(name, commit, message.as_deref(), push.as_deref()),
            Action::PushTags { remote, names } => vec![tags::push_command(remote, names)],
            Action::DeleteTag { name, remote } => tags::plan_delete(name, remote.as_deref()),
            Action::FetchTags { remote } => tags::plan_fetch(remote),
            Action::UseRemoteTag { .. } => self.plan_remote_tag(action)?,
            Action::Unshallow { remote } => vec![
                GitCommand::new(["fetch", "--unshallow", remote.as_str()])
                    .comment("--unshallow: fetch the commits a shallow clone left out")
                    .with_progress(),
            ],
            Action::Optimize => {
                vec![GitCommand::new(["gc"]).comment("packs loose objects and drops ones nothing points at any more")]
            }
            Action::Restore { id, after } => self.plan_restore(id, *after)?,
            Action::ClearOperationLog => vec![
                GitCommand::new(["update-ref", "-d", crate::oplog::OPLOG_REF])
                    .comment("the snapshots go with git's next clean-up"),
            ],
            Action::EditStack { plan } => self.plan_edit_stack(plan)?,
            Action::AddToCommit { commit, skip_checks, .. } => {
                let mut commands = self.plan_add_to_commit(commit)?;
                // The checks run before anything: shown before the first command.
                if preview && !skip_checks && let Some(first) = commands.first_mut().filter(|c| c.before.is_none()) {
                    first.before = self.checks_before();
                }
                commands
            }
            Action::PushBranches { remote, branches } => {
                if branches.is_empty() {
                    return Err(Error::Git("Select branches to push.".into()));
                }
                let mut args = vec!["push".to_owned()];
                if branches.len() > 1 {
                    args.push("--atomic".to_owned());
                }
                for branch in branches {
                    args.push(push_lease(self, &branch.upstream, branch.lease.as_deref())?);
                }
                if !config::run_hooks() {
                    args.push("--no-verify".to_owned());
                }
                args.push(remote.clone());
                args.extend(branches.iter().map(|b| refspec(&b.branch, &b.upstream)));
                let comment = format!(
                    "Update the selected branches together only if each still points to its reviewed commit on {remote}"
                );
                vec![GitCommand::new(args).comment(comment).with_progress()]
            }
            Action::PullRequestMerged { remote, base, .. } => self.plan_pull_request_merged(remote, base)?,
            Action::DeleteMergedBranch { base, branch, sha } => self.plan_delete_merged_branch(base, branch, sha)?,
            Action::LfsTrack { pattern, paths, stage } => lfs::plan_track(pattern, paths, *stage),
            Action::LfsUntrack { pattern } => lfs::plan_untrack(pattern),
            Action::LfsPull { include, paths } => lfs::plan_pull(include.as_deref(), paths),
            Action::LfsPrune => lfs::plan_prune(),
            Action::LfsInstall { brew, pull } => lfs::plan_install(brew.as_deref(), *pull),
            Action::BisectStart {
                good,
                bad,
                stash,
                command,
            } => self.plan_bisect_start(good, bad, *stash, command.as_deref()),
            Action::BisectMark { mark, commit } => self.plan_bisect_mark(*mark, commit.as_deref())?,
            Action::BisectReset => self.plan_bisect_reset()?,
            Action::WorktreeAdd {
                path,
                branch,
                create,
                start,
                ..
            } => self.plan_worktree_add(path, branch, *create, start.as_deref()),
            Action::WorktreeRemove { path, force, stash } => self.plan_worktree_remove(path, *force, *stash)?,
            Action::WorktreeLock { path, reason } => self.plan_worktree_lock(path, reason.as_deref()),
            Action::WorktreeUnlock { path } => self.plan_worktree_unlock(path),
            Action::WorktreePrune => self.plan_worktree_prune(),
            Action::WorktreeRepair { path } => self.plan_worktree_repair(path),
            Action::SubmoduleUpdate { paths, latest } => self.plan_submodule_update(paths, *latest),
            Action::SubmoduleSync { paths } => self.plan_submodule_sync(paths),
            Action::SubmoduleAdd { url, path, branch } => self.plan_submodule_add(url, path, branch.as_deref()),
            Action::SubmoduleRemove { path } => self.plan_submodule_remove(path),
            Action::Fix { fix, .. } => {
                let plan = self.plan_fix(fix, preview)?;
                steps = plan.steps;
                plan.commands
            }
            Action::Reword { message, no_verify } => {
                let mut args = vec!["commit".to_owned(), "--amend".to_owned(), "--only".to_owned()];
                // The same hooks rule as Commit: off in Settings, or skipped this once.
                let skip = *no_verify || !config::run_hooks();
                if skip {
                    args.push("--no-verify".to_owned());
                }
                for paragraph in paragraphs(message) {
                    args.push("-m".to_owned());
                    args.push(paragraph);
                }
                let cmd = GitCommand::new(args);
                vec![if *no_verify {
                    cmd.comment("--only: just the message, staged changes stay staged; --no-verify: skip the pre-commit and commit-msg hooks this once")
                } else if skip {
                    cmd.comment(format!("--only: just the message; staged changes stay staged. {HOOKS_OFF}"))
                } else {
                    cmd.comment("--only: just the message; staged changes stay staged")
                }]
            }
        };
        Ok(Plan {
            commands,
            not_kept: Vec::new(),
            steps,
        })
    }

    pub fn pull_mode(&self) -> PullMode {
        if self.config_value("pull.ff").is_some_and(|ff| ff == "only") {
            PullMode::FastForward
        } else if self.config_bool("pull.rebase") == Some(false) {
            PullMode::Merge
        } else {
            PullMode::Rebase
        }
    }

    /// Whether Pull puts uncommitted changes aside and back (`rebase.autoStash`, on by default).
    pub fn pull_autostash(&self) -> bool {
        self.config_bool("rebase.autoStash").unwrap_or(true)
    }

    /// `git fetch` of one remote or all, pruning unless `fetch.prune` is turned off.
    pub fn fetch_command(&self, remote: Option<&str>) -> GitCommand {
        let prune = self.config_bool("fetch.prune").unwrap_or(true);
        let mut args = vec!["fetch"];
        if prune {
            args.push("--prune");
        }
        args.push(remote.unwrap_or("--all"));
        let comment = match (remote, prune) {
            (Some(remote), true) => format!("--prune: drop {remote}/* branches deleted on the remote"),
            (Some(remote), false) => format!("gets what is new on {remote}"),
            (None, true) => "--all: every remote, --prune: drop branches deleted there".to_owned(),
            (None, false) => "--all: every remote".to_owned(),
        };
        GitCommand::new(args).comment(comment)
    }

    /// `git pull` the way Settings › Git says: rebase (the default), merge or fast-forward only,
    /// read from `pull.rebase` and `pull.ff` so it matches a terminal.
    fn plan_replay_and_push(
        &self,
        remote: &str,
        branch: &str,
        upstream: &str,
        base: &str,
        lease: &str,
        no_verify: bool,
    ) -> Result<Vec<GitCommand>> {
        let force = push_lease(self, upstream, Some(lease))?;
        if !self.is_ancestor(base, lease) || self.has_merges(&format!("{base}..{lease}"))? {
            return Err(Error::Git(format!(
                "{remote}/{upstream} was rewritten or merged into since your last push; push with force or sort it out by hand"
            )));
        }
        let mut commands = Vec::new();
        let commits = self.missing_commits(&format!("refs/heads/{branch}"), base, lease)?;
        if !commits.is_empty() {
            let mut people: Vec<&str> = Vec::new();
            for c in &commits {
                if !people.contains(&c.author_name.as_str()) {
                    people.push(&c.author_name);
                }
            }
            let mut args = vec!["cherry-pick".to_owned()];
            args.extend(commits.iter().map(|c| c.id.clone()));
            commands.push(GitCommand::new(args).comment(format!(
                "copy {} by {} onto your rewritten {branch}; they keep their author",
                if commits.len() == 1 {
                    "the commit".to_owned()
                } else {
                    format!("the {} commits", commits.len())
                },
                people.join(", ")
            )));
        }
        let mut push = vec!["push".to_owned()];
        if no_verify || !config::run_hooks() {
            push.push("--no-verify".to_owned());
        }
        push.push(force);
        push.extend([remote.to_owned(), refspec(branch, upstream)]);
        commands.push(
            GitCommand::new(push)
                .comment(format!(
                    "--force-with-lease: replace the old versions only if {remote}/{upstream} is still {}",
                    short_id(lease)
                ))
                .with_progress(),
        );
        Ok(commands)
    }

    /// `mode` is the one picked for this pull; without it, the repository's setting.
    fn pull_commands(&self, remote: &str, branch: &str, mode: Option<PullMode>) -> Result<Vec<GitCommand>> {
        let (mode, note) = match mode.unwrap_or_else(|| self.pull_mode()) {
            PullMode::FastForward => ("--ff-only", "--ff-only: only if your branch has no commits of its own"),
            PullMode::Merge => (
                "--no-rebase",
                "--no-rebase: a merge commit joins the remote's commits with yours",
            ),
            PullMode::Rebase => ("--rebase", "--rebase: no merge commit, your commits go on top"),
        };
        let branch_ref = local_branch_ref(branch);
        let autostash = self.pull_autostash();
        let protect = mode == "--rebase" && self.backup_in_range(None)? && self.rebase_updates_refs();
        if protect
            && config::git_at_least(2, 38)
            && let Some(tip) = self.remote_tip(remote, branch)
        {
            // Pull fetches again even after Fetch All. Separate that fetch so the range
            // check and the rebase use the same commit, including after a force push.
            let tracking = format!("refs/remotes/{remote}/{branch}");
            let refspec = format!("+{branch_ref}:{tracking}");
            let fetch = GitCommand::new(["fetch", remote, &refspec]).with_progress();
            let mut args = vec!["rebase", if autostash { "--autostash" } else { "--no-autostash" }];
            if self.backup_in_range(Some(&tip))? {
                args.push("--no-update-refs");
            }
            args.push("FETCH_HEAD");
            let mut rebase = GitCommand::new(args).comment(
                "Fast-forward when possible. After fetching, disable update-refs only if a backup would move.",
            );
            rebase.pull_tracking = Some(tracking);
            return Ok(vec![fetch, rebase]);
        }
        let mut args = vec!["pull", mode];
        let mut comment = note.to_owned();
        if autostash {
            args.push("--autostash");
            comment.push_str("; --autostash: keep uncommitted files");
        }
        args.extend([remote, &branch_ref]);
        if protect {
            // No tracking ref to verify the fetched branch against, or an older Git.
            args.splice(0..0, ["-c", "rebase.updateRefs=false"]);
            comment.push_str(". Only the current branch moves to protect existing backups.");
        }
        Ok(vec![GitCommand::new(args).comment(comment).with_progress()])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commit_messages_split_into_paragraphs() {
        assert_eq!(
            paragraphs("  Summary\n\n\nFirst line\nsecond line  \n\n- item\n"),
            ["Summary", "First line\nsecond line", "- item"]
        );
        assert!(paragraphs(" \n ").is_empty());
    }
}
