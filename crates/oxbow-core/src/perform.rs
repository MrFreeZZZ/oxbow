//! Running an [`Action`] ([`Repo::perform`]): its git commands one after another, with the
//! snapshot for Undo before them, the secrets check and the checks before a commit, progress
//! and Stop.

//! The working copy: what changed since the last commit, staging and committing.
//!
//! Status and diffs come from the `git` command line, so they honor every setting that affects
//! them (ignore rules, attributes, line endings, fsmonitor), and a hunk shown on screen is
//! exactly the hunk `git apply` gets when it is staged. Every change to the repository is an
//! [`Action`] that turns into the [`GitCommand`]s shown in the confirmation sheet.

mod approval;
use approval::Attempt;
pub use approval::dismiss_secret_approval;
pub(crate) use approval::expire_older_approvals;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::action::{Action, ActionEvent};
use crate::cli::GitCommand;
use crate::error::{Error, Result};
use crate::operation::{MergeMethod, OperationKind};
use crate::repo::{HeadInfo, Repo};
use crate::secrets::{
    self,
    guard::{SecretState, SecretTarget},
};
use crate::worktree::Side;

/// What the Console calls the commands that take the snapshots an Undo goes back to.
pub(crate) const UNDO_SNAPSHOT: &str = "snapshot for Undo";

/// A `.gitignore` bigger than this isn't added to: it is read whole and written back.
pub(crate) const MAX_GITIGNORE_BYTES: u64 = 16 * 1024 * 1024;
pub(crate) const COMMIT_IDENTITY_CONFIG: &str = "user.useConfigOnly=true";

struct CheckedCommit {
    continuation: Option<Continuation>,
    list: Option<CheckedList>,
    state: Option<SecretState>,
    revision: u64,
}

#[derive(Clone, PartialEq, Eq)]
struct Continuation {
    kind: OperationKind,
    step: Option<(usize, usize)>,
    source: Option<String>,
    operation_ids: Vec<Option<String>>,
    message: Option<String>,
    branch: Option<String>,
    hooks: bool,
}

struct CheckedList {
    head: HeadInfo,
    index: gix::index::File,
}

impl Repo {
    fn continuation_ids(&self, kind: OperationKind, step: Option<(usize, usize)>) -> Result<Vec<Option<String>>> {
        let dir = self.git_dir();
        let names: &[&str] = match kind {
            OperationKind::Merge => &["MERGE_HEAD"],
            OperationKind::Rebase => &[
                "REBASE_HEAD",
                "rebase-merge/onto",
                "rebase-merge/orig-head",
                "rebase-merge/stopped-sha",
                "rebase-apply/onto",
                "rebase-apply/orig-head",
                "rebase-apply/original-commit",
            ],
            OperationKind::CherryPick => &["CHERRY_PICK_HEAD"],
            OperationKind::Revert => &["REVERT_HEAD"],
            OperationKind::Am => {
                if let Some((n, _)) = step {
                    use std::io::Read;
                    // A plain patch may not have a From <sha> header. Bind the approval to
                    // the whole mail, including edits that leave the header unchanged.
                    let mut file = std::fs::File::open(dir.join(format!("rebase-apply/{n:04}")))
                        .map_err(|_| secrets::changed())?;
                    let mut hash = gix::hash::hasher(self.local().object_hash());
                    let mut buffer = [0; 64 * 1024];
                    loop {
                        crate::cli::check_stop()?;
                        match file.read(&mut buffer) {
                            Ok(0) => break,
                            Ok(n) => hash.update(&buffer[..n]),
                            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                            Err(_) => return Err(secrets::changed()),
                        }
                    }
                    return Ok(vec![Some(
                        hash.try_finalize().map_err(Error::git)?.to_hex().to_string(),
                    )]);
                }
                &[]
            }
            _ => &[],
        };
        names
            .iter()
            .map(|name| {
                if self.uses_reftable()
                    && !dir.join(name).try_exists().map_err(|_| secrets::changed())?
                    && matches!(*name, "CHERRY_PICK_HEAD" | "REBASE_HEAD" | "REVERT_HEAD")
                {
                    return self.operation_ref(name).map_err(|_| secrets::changed());
                }
                match std::fs::read_to_string(dir.join(name)) {
                    Ok(data) if !data.trim().is_empty() && data.trim().lines().all(|id| self.is_full_oid(id)) => {
                        Ok(Some(data))
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                    _ => Err(secrets::changed()),
                }
            })
            .collect()
    }

    fn continuation(&self) -> Result<Continuation> {
        let op = self.operation()?.ok_or_else(secrets::changed)?;
        if op.conflicted != 0 && op.kind != OperationKind::StashApply {
            return Err(Error::Git("Resolve the remaining conflicts before continuing.".into()));
        }
        let (source, operation_ids) = if op.kind == OperationKind::Squash {
            let (source, external) = self.checked_squash_source()?;
            (source, vec![external])
        } else {
            (op.commit.map(|c| c.id), self.continuation_ids(op.kind, op.step)?)
        };
        Ok(Continuation {
            operation_ids,
            kind: op.kind,
            step: op.step,
            source,
            branch: op.branch,
            message: op.message,
            hooks: crate::config::run_hooks(),
        })
    }

    fn check_continuation(&self, attempt: &Attempt, cancel: &Arc<AtomicBool>) -> Result<Option<CheckedCommit>> {
        let op = self.continuation()?;
        if op.kind == OperationKind::StashApply && attempt.retry() {
            return Err(secrets::changed());
        }
        let policy = secrets::rules_snapshot();
        attempt.verify_policy(policy.revision)?;
        let state = if policy.enabled && op.kind != OperationKind::StashApply {
            Some(crate::console::role("secrets check", || {
                crate::cli::stoppable(cancel, || attempt.check(self, &SecretTarget::Index, Some(&op), None))
            })?)
        } else {
            None
        };
        Ok(Some(CheckedCommit {
            list: None,
            continuation: Some(op),
            state,
            revision: policy.revision,
        }))
    }

    fn list_index(&self, path: &Path) -> Result<gix::index::File> {
        gix::index::File::at(path, self.local().object_hash(), false, Default::default()).map_err(Error::git)
    }

    // Compare paths, modes and staged object IDs directly, without writing any trees.
    fn verify_list(&self, checked: &CheckedList, path: &Path) -> Result<()> {
        let index = self.list_index(path)?;
        let same = checked.index.entries().iter().zip(index.entries()).all(|(a, b)| {
            a.id == b.id && a.mode == b.mode && a.stage() == b.stage() && a.path(&checked.index) == b.path(&index)
        });
        if !same || checked.index.entries().len() != index.entries().len() || self.head()? != checked.head {
            return Err(Error::Changed(
                "The changelist or HEAD changed during checks. Review the changes and commit again.".into(),
            ));
        }
        Ok(())
    }

    /// Check Again never enters the execution path. It can issue a fresh prompt, but
    /// cannot spend one, stage files, run user checks, save Undo or create a commit.
    pub fn recheck_secrets(
        &self,
        action: &Action,
        backup: Option<&crate::plan::BackupBranch>,
        cancel: &Arc<AtomicBool>,
    ) -> Result<()> {
        if !action.can_recheck_secrets() {
            return Err(secrets::changed());
        }
        let mut action = action.clone();
        approval::approval(&mut action);
        let retry = if let Action::Fix { expect, .. } = &mut action {
            let retry = expect.clone();
            expect.retry_index = None;
            Some(retry)
        } else {
            None
        };
        crate::cli::stoppable(cancel, || {
            let mut attempt = Attempt::begin(self, &action, backup, false)?;
            if !secrets::rules_snapshot().enabled {
                return Err(Error::Changed("The secrets check is off. Review your settings.".into()));
            }
            match &action {
                Action::Continue { .. } => {
                    let checked = self.check_continuation(&attempt, cancel)?;
                    if checked.is_none_or(|c| c.state.is_none()) {
                        return Err(secrets::changed());
                    }
                }
                Action::Fix { expect, .. } => {
                    attempt.prepare_fix(self)?;
                    if !attempt.has_selection() {
                        self.check_fix(expect)?;
                    }
                    crate::console::role("secrets check", || {
                        attempt.check(self, &attempt.retry_target(), None, retry)
                    })?;
                }
                _ => {
                    self.check_commit_content(&attempt, &action, None, cancel)?;
                }
            }
            Ok(())
        })
    }

    /// Fail before the Undo snapshot. A changelist's checks share a private index
    /// even when the user has opted out of the secrets check.
    fn check_commit_content(
        &self,
        attempt: &Attempt,
        action: &Action,
        on_event: Option<&mut dyn FnMut(ActionEvent)>,
        cancel: &Arc<AtomicBool>,
    ) -> Result<CheckedCommit> {
        let (empty, skip_checks, list) = match action {
            Action::Commit {
                empty,
                skip_checks,
                changelist,
                ..
            } => (*empty, *skip_checks, changelist.is_some()),
            Action::AddToCommit { skip_checks, .. } => (false, *skip_checks, false),
            _ => unreachable!(),
        };
        let policy = secrets::rules_snapshot();
        attempt.verify_policy(policy.revision)?;
        let scan = policy.enabled && !empty;
        let stage = || {
            // A clean filter can print file contents while preparing either private index.
            crate::console::without_output(|| {
                crate::cli::stoppable(cancel, || {
                    self.changelist_check_index(&self.execution_plan(action, None)?.commands)
                })
            })
            .map_err(|error| match error {
                Error::Command { code, .. } if scan => Error::SecretScan {
                    reason: "Git could not prepare the changelist index",
                    retry_fix_expect: None,
                    code,
                },
                Error::Command { .. } => Error::Git("Git could not prepare the changelist index".into()),
                other => other,
            })
        };
        let prepare = |role| -> Result<_> {
            if list {
                let staged = crate::console::role(role, stage)?;
                let checked = CheckedList {
                    head: self.head()?,
                    index: self.list_index(&staged.path())?,
                };
                return Ok((Some(staged), Some(checked)));
            }
            Ok((None, None))
        };
        let (mut scratch, mut checked) = (None, None);
        let mut state = None;
        if scan {
            (scratch, checked) = prepare("secrets check")?;
            let target = scratch.as_ref().map_or(SecretTarget::Index, SecretTarget::Changelist);
            state = Some(crate::console::role("secrets check", || {
                crate::cli::stoppable(cancel, || attempt.check(self, &target, None, None))
            })?);
        }
        let checks = if skip_checks || on_event.is_none() {
            Vec::new()
        } else {
            self.enabled_commit_checks()?
        };
        if let Some(on_event) = on_event
            && !checks.is_empty()
        {
            if !scan {
                (scratch, checked) = prepare(crate::checks::CHECKS_ROLE)?;
            }
            self.run_commit_checks(checks, scratch.as_ref(), on_event, cancel)?;
            // A formatter may change the list. Reject that before saving Undo.
            if let Some(checked) = &checked {
                let fresh = crate::console::role(crate::checks::CHECKS_ROLE, stage)?;
                self.verify_list(checked, &fresh.path())?;
            } else if let Some(original) = &state {
                state = Some(crate::console::role("secrets check", || {
                    crate::cli::stoppable(cancel, || self.recheck_after_checks(original, attempt))
                })?);
            }
        }
        Ok(CheckedCommit {
            continuation: None,
            list: checked,
            state,
            revision: policy.revision,
        })
    }

    fn recheck_after_checks(&self, original: &SecretState, attempt: &Attempt) -> Result<SecretState> {
        let target = SecretTarget::Index;
        let current = self.capture_secret_state(&target).map_err(secrets::safe_error)?;
        if original == &current {
            return Ok(current);
        }
        if attempt.retry() || !original.same_head_and_target(&current) {
            return Err(secrets::changed());
        }
        // A formatter may legitimately stage a fix. Scan that exact edit once.
        let input = self.freeze_secret_input(&target).map_err(secrets::safe_error)?;
        if input.state != current {
            return Err(secrets::changed());
        }
        attempt.scan(self, input, None, None)
    }

    /// Run `action`. Returns what the last command printed.
    pub fn perform(&self, action: &Action) -> Result<String> {
        self.perform_with(action, &mut |_| {}, &Arc::new(AtomicBool::new(false)))
    }

    /// Run `action`, reporting each command and each line it prints to `on_event`. Setting
    /// `cancel` stops it: while the state before is still being saved nothing has run, and it
    /// ends there with [`Error::Cancelled`]; once the action runs, its running command stops,
    /// and what it did by then is still written down for Undo. The step goes into the Operation
    /// Log with the state before and after it, so it can be undone. When the state before can't
    /// be saved nothing runs ([`Error::NoUndo`]): see [`Repo::perform_without_undo`]. A step
    /// that ran but can't be written to the log is reported as [`ActionEvent::NotLogged`].
    pub fn perform_with(
        &self,
        action: &Action,
        on_event: &mut dyn FnMut(ActionEvent),
        cancel: &Arc<AtomicBool>,
    ) -> Result<String> {
        self.perform_with_backup(action, on_event, cancel, false, None)
    }

    /// [`Repo::perform_with`] once it was chosen to go on without Undo: the state before is
    /// saved when it can be, and nothing stops the action when it can't.
    pub fn perform_without_undo(
        &self,
        action: &Action,
        on_event: &mut dyn FnMut(ActionEvent),
        cancel: &Arc<AtomicBool>,
    ) -> Result<String> {
        self.perform_with_backup(action, on_event, cancel, true, None)
    }

    pub fn perform_with_backup(
        &self,
        action: &Action,
        on_event: &mut dyn FnMut(ActionEvent),
        cancel: &Arc<AtomicBool>,
        without_undo: bool,
        backup: Option<&crate::plan::BackupBranch>,
    ) -> Result<String> {
        let mut attempt = crate::cli::stoppable(cancel, || Attempt::begin(self, action, backup, without_undo))?;
        crate::cli::stoppable(cancel, || attempt.prepare_fix(self))?;
        if let Action::AddToCommit { commit, .. } = action
            && (!self.is_full_oid(commit) || self.rev(commit).as_ref() != Some(commit))
        {
            return Err(secrets::changed());
        }
        // Nothing force pushes a protected branch or rewrites its pushed commits.
        self.check_protected(action)?;
        self.check_push_source(action)?;
        // A fix planned for another state never starts: the sheet shows the new plan.
        if let Action::Fix { expect, .. } = action {
            if !attempt.has_selection() {
                self.check_fix(expect)?;
            }
            crate::cli::stoppable(cancel, || attempt.verify_retry(self))?;
        }
        // A file's change that no longer fits, or would conflict, is refused before anything
        // is saved or runs: no failed step in the Operation Log for it.
        if let Action::RevertFile { .. }
        | Action::CherryPickFile { .. }
        | Action::ApplySuggestion { .. }
        | Action::TakeFile { .. }
        | Action::ResolveWorking { .. } = action
        {
            self.execution_plan(action, None)?;
        }
        if let Action::Resolve { path, stages, .. } = action {
            self.verify_conflict(path, stages.as_deref())?;
        }
        if matches!(action, Action::Commit { empty: true, .. }) {
            self.check_empty_commit_state(&self.execution_plan(action, None)?.commands[0])?;
            crate::cli::stoppable(cancel, || attempt.verify_retry(self))?;
        }
        if let Action::Commit { amend, .. } = action {
            self.check_commit_identity(*amend, cancel)?;
        }
        let checked = match action {
            Action::Commit { .. } | Action::AddToCommit { .. } => {
                Some(self.check_commit_content(&attempt, action, Some(on_event), cancel)?)
            }
            Action::Continue { .. } => self.check_continuation(&attempt, cancel)?,
            _ => None,
        };
        if let Action::WorktreeAdd {
            path,
            branch,
            copy: Some(copy),
            ..
        } = action
        {
            let added = self.perform_unlogged(action, on_event, cancel, &attempt, None, &mut false);
            return self.copy_to_new_worktree(path, branch, copy, added, on_event, cancel);
        }
        // Loading a key or saving patches changes nothing in the repository. A worktree is a folder: undoing the
        // branch a new one made would pull it from under that folder, and a removed one's files
        // were never in a snapshot. A submodule's folder is another repository, also in no
        // snapshot.
        if let Action::AddSshKey { .. }
        | Action::SavePatches { .. }
        | Action::WorktreeAdd { .. }
        | Action::WorktreeRemove { .. }
        | Action::WorktreeLock { .. }
        | Action::WorktreeUnlock { .. }
        | Action::WorktreePrune
        | Action::WorktreeRepair { .. }
        | Action::SubmoduleUpdate { .. }
        | Action::SubmoduleSync { .. }
        | Action::SubmoduleAdd { .. }
        | Action::SubmoduleRemove { .. } = action
        {
            // Several submodules go one at a time: one that fails doesn't stop the others.
            if let Action::SubmoduleUpdate { paths, latest } = action
                && paths.len() != 1
                && !self.submodules_among(paths).is_empty()
            {
                return self.update_submodules(paths, *latest, on_event, cancel);
            }
            return self.perform_unlogged(action, on_event, cancel, &attempt, None, &mut false);
        }
        // A bisect step only checks out a commit to test, and undoing one would not take back
        // git's notes on the answers; the stash made before it stays in the list until Finish.
        if let Action::BisectStart { .. } | Action::BisectMark { .. } | Action::BisectReset = action {
            let result = self.perform_unlogged(action, on_event, cancel, &attempt, None, &mut false);
            self.forget_bisect_stash();
            return result;
        }
        if let Action::ClearOperationLog = action {
            let out = self.perform_unlogged(action, on_event, cancel, &attempt, None, &mut false)?;
            self.clear_operation_log()?;
            return Ok(out);
        }
        // The state before, for Undo, saved before anything is written: without it the step
        // can't be undone, which is asked about first rather than found out after. A fetch
        // mostly moves branches on remotes, which Undo leaves alone anyway: it never waits.
        // Stop while it is saved ends the step here: nothing has been written yet. Always read
        // whole, staging too: the watch hears of a file saved a moment ago only later, so no
        // count of what it heard says the files are still as a step before had them.
        let stash_edit = matches!(action, Action::StashRename { .. } | Action::StashRemoveFiles { .. });
        let stash_only = stash_edit || matches!(action, Action::Restore { id, .. } if self.restores_only_stashes(id));
        let required =
            matches!(action, Action::UseRemoteTag { .. }) || (!without_undo && !matches!(action, Action::Fetch { .. }));
        let before = match crate::console::role(UNDO_SNAPSHOT, || {
            crate::cli::stoppable(cancel, || self.snapshot_before(action, stash_only))
        }) {
            Ok(before) => Some(before),
            Err(Error::Cancelled) => return Err(Error::Cancelled),
            // A busy checkout cannot be bypassed by retrying without Undo.
            Err(err @ Error::Changed(_)) if crate::stash::requires_idle_checkout(action) => return Err(err),
            Err(err) if matches!(action, Action::StashRemoveFiles { .. }) => {
                return Err(Error::Git(format!(
                    "Couldn’t save the original stash for Undo. No files were removed. {err}"
                )));
            }
            Err(err) if required => {
                let retry = crate::cli::stoppable(cancel, || attempt.no_undo(self, checked.as_ref()))?;
                return Err(Error::NoUndo(err.to_string(), retry.map(crate::error::RetryId)));
            }
            Err(_) => None,
        };
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        if let Action::UseRemoteTag {
            name,
            local_id,
            remote_id,
            ..
        } = action
        {
            let before = before.expect("a tag replacement requires an Undo snapshot");
            if !before.tag_is(name, local_id) {
                return Err(crate::tags::tag_changed());
            }
            let output = self.use_remote_tag(action, on_event, cancel)?;
            let recorded = crate::console::role(UNDO_SNAPSHOT, || {
                crate::cli::unstoppable(|| self.record(action, &before, &before.with_tag(name, remote_id), false))
            });
            if let Err(err) = recorded {
                on_event(ActionEvent::NotLogged {
                    reason: err.to_string(),
                });
            }
            return Ok(output);
        }
        let restore_stashes = match action {
            Action::Restore { id, after } => self.prepare_restore(id, *after, stash_only)?,
            _ => None,
        };
        // Copy and Push writes down what it copies first: a copy resolved by hand after a
        // conflict has other changes, and must not be copied again.
        if let Action::ReplayAndPush {
            branch, base, lease, ..
        } = action
        {
            self.check_push_source(action)?;
            let commits = self.missing_commits(&format!("refs/heads/{branch}"), base, lease)?;
            if !commits.is_empty() {
                self.record_replay(branch, &commits)?;
            }
        }
        // A pick of Copy and Push finished by hand: which commit it became. Aborted: forgotten.
        let replaying = match action {
            Action::Continue { .. } | Action::Abort => self.replay_in_progress(),
            _ => None,
        };
        // Steps of a fix noted for a pick or revert that is over by now, finished elsewhere.
        if !matches!(action, Action::Continue { .. }) {
            self.forget_fix_rest();
        }
        if let Action::EditStack { plan } = action {
            self.remember_return(plan);
        }
        let head = || self.head().ok().and_then(|head| head.commit);
        let list_head = matches!(
            action,
            Action::Commit {
                changelist: Some(_),
                ..
            }
        )
        .then(head);
        let mut started = false;
        let result = self.perform_unlogged(action, on_event, cancel, &attempt, checked.as_ref(), &mut started);
        if !started
            && matches!(
                result,
                Err(Error::Changed(_) | Error::SecretScan { .. } | Error::Cancelled | Error::Secrets(_))
            )
        {
            if let Action::Commit {
                changelist: Some(id), ..
            } = action
            {
                let _ = self.after_changelist_commit(id, false, false);
            }
            return result;
        }
        // A list's commit made, then the index failed to follow: what the list held is in the
        // commit, while the index still has what it had before.
        let list_committed = result.is_err()
            && !matches!(result, Err(Error::Changed(_)))
            && list_head.is_some_and(|before| before != head());
        let result = result.map_err(|err| {
            if list_committed {
                Error::Git(format!(
                    "the commit was made, but git couldn't update what is staged after it: {err}"
                ))
            } else {
                err
            }
        });
        if started
            && matches!(
                action,
                Action::Merge {
                    method: MergeMethod::Squash,
                    ..
                } | Action::Continue { .. }
                    | Action::Abort
                    | Action::Commit { .. }
                    | Action::Reset { .. }
                    | Action::Restore { .. }
                    | Action::AddToCommit { .. }
                    | Action::Fix {
                        fix: crate::fix::Fix::AddToLast { .. },
                        ..
                    }
            )
        {
            self.cancel_squash_start();
        }
        self.forget_return();
        if let Action::Continue { .. } | Action::Abort | Action::Skip = action {
            self.forget_fix_rest();
        }
        // A note that can't be written is said once the step itself is written down.
        let mut noted = Ok(());
        if let Some((branch, source, tip)) = &replaying {
            match action {
                // Continue goes on with the picks left and can stop on the next one's conflict
                // after it made this one's copy: the copy is noted either way. Nothing is noted
                // when it stopped before making a commit.
                Action::Continue { .. } => {
                    let note = self.note_replay_copy(branch, source, tip);
                    if result.is_ok() {
                        noted = note;
                    }
                }
                _ if result.is_ok() => noted = self.forget_replay(branch),
                _ => {}
            }
        }
        if matches!(action, Action::Restore { .. }) && !stash_only {
            // read-tree forgets what git knew about the files on disk.
            let _ = self.run(&GitCommand::new(["update-index", "-q", "--refresh"]));
        }
        // The action ran (or failed part way): a step that can't be written is said apart from
        // the action's own result, which stands either way. Stop pressed meanwhile doesn't stop
        // the writing down: without it Undo couldn't take back what the action did.
        let recorded = match before {
            _ if stash_edit && result.is_err() => Ok(()),
            Some(before) => crate::console::role(UNDO_SNAPSHOT, || {
                crate::cli::unstoppable(|| {
                    // Staging changes the index only; it never writes a file.
                    let after = if before.stash_only() {
                        self.snapshot_of_stashes(&before)?
                    } else if crate::oplog::stages_only(action) {
                        self.snapshot_of_index(&before)?
                    } else {
                        self.snapshot()?
                    };
                    self.record_planned(action, &before, &after, result.is_err(), restore_stashes.as_deref())
                })
            })
            .map(|_| ()),
            None => Err(Error::Git("there was no snapshot from before it".into())),
        };
        if let Err(err) = recorded {
            on_event(ActionEvent::NotLogged {
                reason: err.to_string(),
            });
        }
        if let Action::Commit {
            changelist: Some(id), ..
        } = action
        {
            // The commit stands either way: a list left behind is only tidied up later.
            let _ = self.after_changelist_commit(id, result.is_ok() || list_committed, list_committed);
        }
        noted.and(result)
    }

    fn perform_unlogged(
        &self,
        action: &Action,
        on_event: &mut dyn FnMut(ActionEvent),
        cancel: &Arc<AtomicBool>,
        attempt: &Attempt,
        checked: Option<&CheckedCommit>,
        started: &mut bool,
    ) -> Result<String> {
        if let Action::Commit { message, .. } | Action::Reword { message, .. } = action
            && message.trim().is_empty()
        {
            return Err(Error::Git("the commit message is empty".into()));
        }
        if matches!(action, Action::Commit { empty: true, .. }) {
            let command = self.execution_plan(action, None)?.commands.remove(0);
            return self.perform_empty_commit(command, on_event, cancel, attempt, started);
        }
        // Each file is a part, with its progress, and one that fails doesn't stop the others.
        if let Action::LfsPull { include, paths } = action {
            return self.lfs_download(include.as_deref(), paths, on_event, cancel);
        }
        let (side, path, header, check, lines) = match action {
            Action::StageHunk {
                path,
                header,
                check,
                lines,
            } => (Side::Unstaged, path, header, check, lines),
            Action::DiscardHunk {
                path,
                header,
                check,
                lines,
            } => (Side::Unstaged, path, header, check, lines),
            Action::UnstageHunk {
                path,
                header,
                check,
                lines,
            } => (Side::Staged, path, header, check, lines),
            _ => {
                if let Action::Resolve {
                    path,
                    picks,
                    text,
                    stages,
                } = action
                {
                    if stages
                        .as_ref()
                        .is_some_and(|s| self.conflict_version(path).as_ref().ok() != Some(s))
                    {
                        return Err(Error::Git(format!("{path} changed since it was shown; open it again")));
                    }
                    self.write_resolution(path, picks, text.as_deref(), stages.as_deref())?;
                }
                if let Action::Ignore { pattern, .. } = action {
                    self.add_ignore_rule(pattern)?;
                }
                // The note of a conflicted apply goes when the apply is finished or undone.
                let pending = self.pending_apply().is_some()
                    && matches!(action, Action::Continue { .. } | Action::Abort)
                    && self.operation()?.is_some_and(|op| op.kind == OperationKind::StashApply);
                if pending
                    && matches!(action, Action::Abort)
                    && let Some(apply) = self.pending_apply()
                {
                    self.remove_brought_back(&apply)?;
                }
                // Files git will not restore over, so an undo of the apply leaves them be.
                let in_the_way = match action {
                    Action::StashApply { id, .. } => self.untracked_in_the_way(id),
                    _ => Vec::new(),
                };
                let mut last = String::new();
                let mut updated_submodules = false;
                let stash_before = match action {
                    Action::BisectStart { stash: true, .. } => Some(self.stash_tip()),
                    _ => None,
                };
                // A fix, or a Continue of one, that stops on conflicts notes the steps left.
                let fix_start = match action {
                    Action::Fix { .. } => Some(self.head()?.branch),
                    Action::Continue { .. } | Action::Skip if self.has_fix_rest() => Some(None),
                    _ => None,
                };
                let tag_target_before = self.tag_mutation_target(action);
                let commands = self.execution_plan(action, attempt.backup)?.commands;
                attempt.check_fix_plan(&commands)?;
                if let Some(op) = checked.and_then(|c| c.continuation.as_ref()) {
                    let sub = commands.first().and_then(|c| c.subcommand());
                    let valid = match op.kind {
                        OperationKind::Merge | OperationKind::Squash => {
                            let Action::Continue { message, .. } = action else {
                                return Err(secrets::changed());
                            };
                            // Planning reads MERGE_MSG/SQUASH_MSG again. Even a temporary
                            // edit during that read must not replace the reviewed message.
                            let expected = crate::operation::merge_commit(
                                message
                                    .as_deref()
                                    .filter(|m| !m.trim().is_empty())
                                    .or(op.message.as_deref()),
                                op.kind == OperationKind::Squash,
                            );
                            commands.first().is_some_and(|c| c.args == expected.args)
                        }
                        OperationKind::Am => sub == Some("am"),
                        OperationKind::Rebase => sub == Some("rebase"),
                        OperationKind::CherryPick => sub == Some("cherry-pick"),
                        OperationKind::Revert => sub == Some("revert"),
                        OperationKind::StashApply => matches!(sub, Some("reset" | "stash" | "update-index")),
                    };
                    if !valid {
                        return Err(secrets::changed());
                    }
                }
                let mut pull_fork = None;
                for (at, command) in commands.iter().enumerate() {
                    if let Some((ancestor, of)) = &command.only_if_ancestor
                        && !self.is_ancestor(ancestor, of)
                    {
                        continue;
                    }
                    if let Some((name, was)) = &command.only_if_moved
                        && self.rev(name) == *was
                    {
                        continue;
                    }
                    let mut staged = None;
                    if matches!(
                        action,
                        Action::Merge {
                            method: MergeMethod::Squash,
                            ..
                        }
                    ) && command.subcommand() == Some("commit")
                    {
                        staged = self.check_continuation(attempt, cancel)?;
                        let Some(op) = staged.as_ref().and_then(|c| c.continuation.as_ref()) else {
                            return Err(secrets::changed());
                        };
                        if op.kind != OperationKind::Squash
                            || op.hooks
                                == command
                                    .args
                                    .iter()
                                    .take_while(|arg| *arg != "-m")
                                    .any(|arg| arg == "--no-verify")
                            || op.source.is_none()
                            || op.source.as_ref() != commands.first().and_then(|c| c.args.last())
                        {
                            return Err(secrets::changed());
                        }
                    }
                    if command.secrets_check {
                        let Action::Fix {
                            fix: crate::fix::Fix::AddToLast { paths, skip_checks, .. },
                            ..
                        } = action
                        else {
                            return Err(secrets::changed());
                        };
                        let target = if paths.is_empty() {
                            SecretTarget::Index
                        } else {
                            SecretTarget::Only(&command.only_paths)
                        };
                        let policy = secrets::rules_snapshot();
                        attempt.verify_policy(policy.revision)?;
                        let post_stage = attempt.post_stage(self)?;
                        let mut state = if policy.enabled {
                            Some(crate::console::role("secrets check", || {
                                crate::cli::stoppable(cancel, || attempt.check(self, &target, None, post_stage))
                            })?)
                        } else {
                            None
                        };
                        if !skip_checks {
                            let checks = self.enabled_commit_checks()?;
                            if !checks.is_empty() {
                                if let Err(mut err) = self.run_commit_checks(checks, None, on_event, cancel) {
                                    if let Error::Check(failed) = &mut err {
                                        failed.retry_fix_expect = attempt.post_stage(self)?.map(Box::new);
                                    }
                                    return Err(err);
                                }
                                if let Some(original) = &state
                                    && paths.is_empty()
                                {
                                    state = Some(crate::console::role("secrets check", || {
                                        crate::cli::stoppable(cancel, || self.recheck_after_checks(original, attempt))
                                    })?);
                                }
                            }
                        }
                        staged = Some(CheckedCommit {
                            continuation: None,
                            list: None,
                            state,
                            revision: policy.revision,
                        });
                    }
                    self.write_todo(command)?;
                    updated_submodules |= command.args.first().is_some_and(|a| a == "submodule");
                    if let Some(next) = commands.get(at + 1)
                        && let Some(tracking) = &next.pull_tracking
                    {
                        // Like git pull, look for a previous upstream tip before the branch fetch.
                        self.check_pull_worktree(next)?;
                        pull_fork = self.pull_fork_point(tracking);
                    }
                    let command = match &command.pull_tracking {
                        Some(tracking) => self.rebase_fetched_branch(tracking, pull_fork.as_deref(), command)?,
                        None => command.clone(),
                    };
                    // A formatter may have changed a whole file or a run's list since the checks.
                    // Compare the tree actually staged for commit, not just paths or patch text.
                    // The secret state below already covers the entire list, flags and HEAD.
                    if let Some(checked) = checked.filter(|c| c.state.is_none()).and_then(|c| c.list.as_ref())
                        && command.subcommand() == Some("commit")
                    {
                        let index = command
                            .path_env
                            .get("GIT_INDEX_FILE")
                            .ok_or_else(|| Error::Git("Missing changelist index".into()))?;
                        self.verify_list(checked, index)?;
                    }
                    let command = crate::ssh::interactive(command);
                    on_event(ActionEvent::command(command.display()));
                    if let Action::Push { branch, .. } = action
                        && command.subcommand() == Some("push")
                    {
                        self.check_push_submodules(branch)?;
                    }
                    if at == 0 || command.subcommand() == Some("push") {
                        self.check_protected(action)?;
                    }
                    if let Action::PullRequestMerged { remote, base, .. } = action
                        && at > 0
                        && self
                            .plan_pull_request_merged(remote, base)?
                            .get(at)
                            .is_none_or(|step| step.args != command.args)
                    {
                        return Err(Error::Changed(format!(
                            "The checkout of {base} changed. Check the worktrees before updating it."
                        )));
                    }
                    if let Action::DeleteMergedBranch { base, branch, sha } = action {
                        let name = format!("refs/heads/{branch}");
                        if command.subcommand() == Some("config") {
                            if self.read_ref_target(&name)?.is_some() {
                                return Err(Error::Changed(format!("{branch} reappeared. Its settings were kept.")));
                            }
                        } else if self
                            .plan_delete_merged_branch(base, branch, sha)?
                            .first()
                            .is_none_or(|step| step.subcommand() != command.subcommand())
                        {
                            return Err(Error::Changed(format!("{branch} changed before deletion.")));
                        }
                    }
                    if let Some(backup) = attempt.backup {
                        let created = at > 0;
                        if self.direct_ref(&format!("refs/heads/{}", backup.name))?.as_ref()
                            != created.then_some(&backup.commit)
                            || (!created || at == 1)
                                && match &backup.source {
                                    Some(source) => {
                                        self.direct_ref(&format!("refs/heads/{source}"))?.as_ref()
                                            != Some(&backup.commit)
                                    }
                                    None => self.head()?.commit.as_ref() != Some(&backup.commit),
                                }
                        {
                            return Err(Error::Changed(
                                "The source or backup changed. Review the operation again.".into(),
                            ));
                        }
                    }
                    if command.subcommand() == Some("add") && matches!(action, Action::Fix { .. }) {
                        if let Action::Fix { expect, .. } = action {
                            self.check_fix(expect)?;
                        }
                        crate::cli::stoppable(cancel, || attempt.verify_retry(self))?;
                    }
                    if let Action::StashStore {
                        id,
                        message,
                        recovery: false,
                        drop_id,
                    } = action
                    {
                        self.verify_drop(drop_id.as_deref(), id, message, &self.stash_records()?)?;
                    }
                    if let Some(expected) = &command.expected_stashes
                        && self.stash_records()? != *expected
                    {
                        return Err(Error::Changed(
                            "The stash list changed. No entries were removed. Reload the list to check for duplicates."
                                .into(),
                        ));
                    }
                    let is_pull =
                        command.subcommand() == Some("pull") && command.args.iter().any(|arg| arg == "--rebase");
                    let git_dir = is_pull.then(|| self.git_dir());
                    let before_pull = git_dir.as_deref().map(crate::remote::fetch_head_diagnostics);
                    // Patches and path lists both go in on stdin and share the action's Stop.
                    // Staging a list uses a disposable index. Its first user-visible
                    // change is the commit, not the preceding read-tree/add/apply.
                    if let Some(commit) = staged.as_ref().or(checked)
                        && (if commit.continuation.is_some() {
                            staged.is_some() || at == 0
                        } else {
                            command.subcommand() == Some("commit")
                        })
                    {
                        if let Some(expected) = &commit.continuation
                            && &self.continuation()? != expected
                        {
                            return Err(secrets::changed());
                        }
                        attempt.verify_policy(commit.revision)?;
                        // Remote refs and unselected files can change during the scan
                        // without changing the index. Revalidate even on the first attempt.
                        if let Action::Fix { expect, .. } = action
                            && attempt.post_stage(self)?.is_none()
                        {
                            self.check_fix(expect)?;
                        }
                        if let Some(state) = &commit.state {
                            let target = if let Some(index) = command.path_env.get("GIT_INDEX_FILE") {
                                SecretTarget::ActualList(index)
                            } else if !command.only_paths.is_empty() {
                                SecretTarget::Only(&command.only_paths)
                            } else {
                                SecretTarget::Index
                            };
                            crate::console::role("secrets check", || {
                                crate::cli::stoppable(cancel, || self.verify_secret_state(&target, state))
                            })?;
                        }
                        attempt.verify_policy(commit.revision)?;
                    }
                    if let Action::Merge {
                        branch,
                        method: MergeMethod::Squash,
                        ..
                    } = action
                        && let [git, option, source] = command.args.as_slice()
                        && git == "merge"
                        && option == "--squash"
                    {
                        self.begin_squash(branch, source)?;
                    }
                    let implicit_start = self.implicit_branch_start(action, &command)?;
                    if checked.is_none_or(|c| c.list.is_none()) || command.subcommand() == Some("commit") {
                        *started = true;
                    }
                    let ran = crate::console::main(|| {
                        if command.input.is_some() {
                            self.run_cancellable(&command, cancel)
                        } else {
                            self.run_streaming(&command, &mut |line| on_event(ActionEvent::Line(line)), cancel)
                        }
                    });
                    if let (Some(git_dir), Some(before), Err(error)) = (git_dir, before_pull, &ran)
                        && crate::remote::pull_multiple_branches(error)
                    {
                        let after = crate::remote::fetch_head_diagnostics(&git_dir);
                        crate::console::note(format!("FETCH_HEAD before: {before}.\nFETCH_HEAD after: {after}."));
                    }
                    // This is the last step. Earlier changes stand and the stash keeps what
                    // git couldn't bring back as it was.
                    if let Err(error) = &ran
                        && command
                            .args
                            .starts_with(&["stash".to_owned(), "pop".to_owned(), "--index".to_owned()])
                        && (fix_start.is_some() || matches!(action, Action::Abort | Action::BisectReset))
                        && self.conflicted_paths().is_ok_and(|p| p.is_empty())
                    {
                        if let Error::Command { output, .. } = error
                            && let Some(path) = self
                                .repo_index_lock(error)
                                .map(str::to_owned)
                                .or_else(|| self.stash_write_lock(output))
                        {
                            return Err(Error::StashKeptByIndexLock {
                                output: output.clone(),
                                path,
                            });
                        }
                        return Err(Error::StashKept);
                    }
                    // A squash stopped on conflicts, or merged and left to its commit, which can
                    // fail too: the commit that finishes it by hand names the branch.
                    if let Action::Merge {
                        branch,
                        method: MergeMethod::Squash,
                        message,
                    } = action
                        && let [git, option, source] = command.args.as_slice()
                        && git == "merge"
                        && option == "--squash"
                    {
                        if self.git_dir().join("SQUASH_MSG").try_exists().map_err(Error::git)?
                            || !self.conflicted_paths()?.is_empty()
                        {
                            self.remember_squash(branch, source, message.as_deref())?;
                        } else {
                            // Already up to date: there is no staged squash to commit.
                            self.cancel_squash_start();
                            return ran.map(|out| {
                                if out.stdout.trim().is_empty() {
                                    out.stderr
                                } else {
                                    out.stdout
                                }
                            });
                        }
                    }
                    // With a locked config, branch may exit nonzero after creating the
                    // ref, while switch can report success for the same partial result.
                    if matches!(ran, Err(Error::Command { .. }))
                        && command.subcommand() == Some("branch")
                        && let Some((_, tip)) = &implicit_start
                        && let Action::CreateBranch { name, .. } = action
                        && self.direct_ref(&crate::repo::local_branch_ref(name))?.as_ref() == Some(tip)
                    {
                        self.verify_branch_step(action, &command, implicit_start.as_ref())?;
                    }
                    let out = ran.inspect_err(|_| {
                        if let Some(start) = &fix_start {
                            self.note_fix_rest(action, start.clone(), &commands, at);
                        }
                        if let Action::StashApply { id, pop, .. } = action
                            && self.conflicted_paths().is_ok_and(|p| !p.is_empty())
                        {
                            self.remember_apply(id, *pop, &in_the_way);
                        }
                    })?;
                    self.verify_branch_step(action, &command, implicit_start.as_ref())?;
                    if let Some(before) = &stash_before
                        && command.args.first().is_some_and(|a| a == "stash")
                    {
                        self.note_bisect_stash(before.as_deref());
                    }
                    // GitLab says where the merge request is on stderr, beside git's own words.
                    last = if matches!(
                        action,
                        Action::Push {
                            merge_request: Some(_),
                            ..
                        }
                    ) {
                        format!("{}{}", out.stderr, out.stdout)
                    } else if out.stdout.trim().is_empty() {
                        out.stderr
                    } else {
                        out.stdout
                    };
                }
                // The pull brought the first submodules, which the last fetch didn't know of.
                if let Action::Pull { submodules: true, .. } = action
                    && !updated_submodules
                    && !self.submodule_list().unwrap_or_default().is_empty()
                {
                    let command = crate::ssh::interactive(crate::submodules::submodule_update());
                    on_event(ActionEvent::command(command.display()));
                    crate::console::main(|| {
                        self.run_streaming(&command, &mut |line| on_event(ActionEvent::Line(line)), cancel)
                    })?;
                }
                if pending {
                    self.forget_apply();
                }
                self.after_tags(action, tag_target_before.as_deref());
                return Ok(last);
            }
        };
        // Staging goes forward; unstaging and discarding apply the patch in reverse.
        let forward = matches!(action, Action::StageHunk { .. });
        let patch = self.hunk_patch(path, side, header, check, lines.as_deref(), forward)?;
        let command = crate::plan::hunk_command(side, forward);
        on_event(ActionEvent::command(command.display()));
        let out = crate::console::main(|| self.run_with_input(&command, Some(patch.as_bytes())))?;
        Ok(out.stdout)
    }

    fn check_commit_identity(&self, amend: bool, cancel: &AtomicBool) -> Result<()> {
        if !amend && self.explicit_commit_identity(cancel)? {
            return Ok(());
        }
        if !amend {
            self.check_git_identity("GIT_AUTHOR_IDENT", cancel)?;
        }
        self.check_git_identity("GIT_COMMITTER_IDENT", cancel)
    }

    fn explicit_commit_identity(&self, cancel: &AtomicBool) -> Result<bool> {
        // Unlike a single-variable probe, `git var -l` happily prints inferred identities.
        // Read both explicit identities with one Git config query; unusual values get strict probes.
        if ["GIT_CONFIG", "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE"]
            .iter()
            .any(|key| std::env::var_os(key).is_some())
        {
            return Ok(false);
        }
        let command = GitCommand::new([
            "config",
            "--includes",
            "--null",
            "--get-regexp",
            r"^(user|author|committer)\.(name|email)$",
        ]);
        let stdout = match crate::console::role("check Git identity", || {
            crate::console::without_output(|| self.run_cancellable(&command, cancel))
        }) {
            Ok(out) => out.stdout,
            Err(Error::Cancelled) => return Err(Error::Cancelled),
            Err(_) => return Ok(false),
        };
        let Some(values) = stdout
            .split_terminator('\0')
            .map(|row| row.split_once('\n'))
            .collect::<Option<std::collections::BTreeMap<_, _>>>()
        else {
            return Ok(false);
        };
        let explicit = |env: &str, personal: &str, default: &str| match std::env::var(env) {
            Ok(value) => value.chars().any(|c| c.is_alphanumeric()),
            Err(std::env::VarError::NotPresent) => values
                .get(personal)
                .or_else(|| values.get(default))
                .is_some_and(|value| value.chars().any(|c| c.is_alphanumeric())),
            Err(std::env::VarError::NotUnicode(_)) => false,
        };
        Ok(explicit("GIT_AUTHOR_NAME", "author.name", "user.name")
            && explicit("GIT_AUTHOR_EMAIL", "author.email", "user.email")
            && explicit("GIT_COMMITTER_NAME", "committer.name", "user.name")
            && explicit("GIT_COMMITTER_EMAIL", "committer.email", "user.email"))
    }

    fn check_git_identity(&self, identity: &str, cancel: &AtomicBool) -> Result<()> {
        let command = GitCommand::new(["-c", COMMIT_IDENTITY_CONFIG, "var", identity]).env("LC_ALL", "C");
        let output = crate::console::role("check Git identity", || {
            crate::console::without_output(|| self.run_cancellable(&command, cancel))
        });
        match output {
            Ok(out) => {
                let identity = out
                    .stdout
                    .rsplit_once(" <")
                    .and_then(|(name, rest)| rest.split_once('>').map(|(email, _)| (name.trim(), email.trim())));
                if identity.is_some_and(|(name, email)| !name.is_empty() && !email.is_empty()) {
                    Ok(())
                } else {
                    Err(Error::CommitIdentity)
                }
            }
            Err(Error::Command { ref output, .. })
                if output.contains("identity unknown")
                    || output.contains("auto-detection is disabled")
                    || output.contains("empty ident name") =>
            {
                Err(Error::CommitIdentity)
            }
            Err(err @ Error::Command { .. }) => Err(Error::git(err)),
            Err(err) => Err(err),
        }
    }

    fn implicit_branch_start(&self, action: &Action, command: &GitCommand) -> Result<Option<(String, String)>> {
        let Action::CreateBranch { name, start: None, .. } = action else {
            return Ok(None);
        };
        if !matches!(command.subcommand(), Some("branch" | "switch"))
            || command.args.iter().any(|arg| arg == "--no-track")
            || self.effective_value("branch.autoSetupMerge")?.as_deref() != Some("always")
            || self.read_ref_target(&crate::repo::local_branch_ref(name))?.is_some()
        {
            return Ok(None);
        }
        let head = self.head()?;
        Ok(head
            .branch
            .zip(head.commit)
            .map(|(branch, tip)| (crate::repo::local_branch_ref(&branch), tip)))
    }

    fn verify_branch_step(
        &self,
        action: &Action,
        command: &GitCommand,
        implicit_start: Option<&(String, String)>,
    ) -> Result<()> {
        let switched = command.subcommand() == Some("switch");
        let (branch, expected, stash) = match action {
            Action::Track { remote, branch, stash } if switched => {
                (branch, Some(format!("refs/remotes/{remote}/{branch}")), *stash)
            }
            Action::CreateBranch {
                name,
                publish: Some(remote),
                ..
            } if command.subcommand() == Some("push") => (name, Some(format!("refs/remotes/{remote}/{name}")), false),
            Action::CreateBranch {
                name,
                stash,
                start: None,
                ..
            } if switched || command.subcommand() == Some("branch") => {
                (name, implicit_start.map(|(branch, _)| branch.clone()), *stash)
            }
            Action::CreateBranch { name, stash, .. } if switched || command.subcommand() == Some("branch") => {
                let start = command
                    .args
                    .last()
                    .filter(|s| s.starts_with("refs/heads/") || s.starts_with("refs/remotes/"));
                let mode = self
                    .effective_value("branch.autoSetupMerge")?
                    .unwrap_or_else(|| "true".into());
                let expected = start
                    .filter(|s| {
                        !command.args.iter().any(|v| v == "--no-track")
                            && (mode == "always"
                                || (s.starts_with("refs/remotes/")
                                    && matches!(mode.as_str(), "true" | "yes" | "on" | "1")))
                    })
                    .cloned();
                (name, expected, *stash)
            }
            _ => return Ok(()),
        };
        if switched && self.head()?.branch.as_ref() != Some(branch) {
            return Err(Error::Changed(format!(
                "Git did not switch to {branch}. Check the current branch before continuing."
            )));
        }
        if let Some(expected) = expected {
            let reference = crate::repo::local_branch_ref(branch);
            let actual = self
                .run(&GitCommand::new(["for-each-ref", "--format=%(upstream)", &reference]))?
                .stdout;
            if actual.trim_end() != expected {
                let done = if switched {
                    "Switched to"
                } else if command.subcommand() == Some("push") {
                    "Published"
                } else {
                    "Created"
                };
                let kept = if stash {
                    " Your changes are still in the stash."
                } else {
                    ""
                };
                return Err(Error::Git(format!(
                    "{done} {branch}. The upstream {} wasn’t set. Check the configuration lock and set the upstream on {branch}.{kept}",
                    crate::repo::branch_label(&expected)
                )));
            }
        }
        Ok(())
    }

    fn check_empty_commit_state(&self, command: &GitCommand) -> Result<()> {
        if command.subcommand() != Some("commit")
            || !command.args.windows(2).any(|args| args == ["--allow-empty", "--only"])
        {
            return Err(secrets::changed());
        }
        if self.operation()?.is_some() || !self.conflicted_paths()?.is_empty() {
            return Err(Error::Git(
                "finish the current Git operation or resolve the conflicts before making a commit without changes"
                    .into(),
            ));
        }
        if !self.hook_enabled("prepare-commit-msg")?
            && (command
                .args
                .iter()
                .take_while(|arg| *arg != "-m")
                .any(|arg| arg == "--no-verify")
                || !self.hook_enabled("commit-msg")?)
        {
            return Err(Error::Git(
                "Git's hook settings disable the file check for a commit without changes".into(),
            ));
        }
        Ok(())
    }

    fn perform_empty_commit(
        &self,
        mut command: GitCommand,
        on_event: &mut dyn FnMut(ActionEvent),
        cancel: &Arc<AtomicBool>,
        attempt: &Attempt,
        started: &mut bool,
    ) -> Result<String> {
        // A check before commit or an external Git command can change the state since preflight.
        self.check_empty_commit_state(&command)?;
        let repo = self.local();
        let tree = match self.head()?.commit {
            Some(id) => crate::commit::find_commit(&repo, &id)?
                .tree_id()
                .map_err(Error::git)?
                .detach(),
            None => gix::ObjectId::empty_tree(repo.object_hash()),
        };
        let original = self.run_cancellable(&GitCommand::new(["rev-parse", "--git-path", "hooks"]), cancel)?;
        let original = self.workdir().join(original.stdout.trim_end_matches(['\r', '\n']));
        let guarded = crate::cli::private_temp_folder("oxbow-commit-").map_err(Error::git)?;
        let git = crate::config::git();
        // Git passes command-line config to hooks; restore the caller's config before forwarding.
        let config = std::env::var("GIT_CONFIG_PARAMETERS").ok();
        for name in [
            "pre-commit",
            "prepare-commit-msg",
            "commit-msg",
            "post-commit",
            "post-index-change",
            "reference-transaction",
            "pre-auto-gc",
        ] {
            let original = original.join(name);
            let forward = crate::trust::runnable(&original);
            // Git can stage from a hook even with --only and caches the tree after pre-commit.
            let check = matches!(name, "pre-commit" | "prepare-commit-msg" | "commit-msg");
            if !check && !forward {
                continue;
            }
            let script = empty_commit_hook(
                forward.then_some(original.as_path()),
                Path::new(git.get_program()),
                config.as_deref(),
                check.then_some(tree),
            );
            let hook = guarded.path().join(name);
            crate::cli::write_private(&hook, script.as_bytes()).map_err(Error::git)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(hook, std::fs::Permissions::from_mode(0o700)).map_err(Error::git)?;
            }
        }

        on_event(ActionEvent::command(command.display()));
        crate::cli::stoppable(cancel, || attempt.verify_retry(self))?;
        let config = format!("core.hooksPath={}", guarded.path().display());
        command.args.splice(
            ..0,
            [
                "-c".to_owned(),
                config,
                "-c".to_owned(),
                "hook.pre-commit.jobs=1".to_owned(),
                "-c".to_owned(),
                "hook.prepare-commit-msg.jobs=1".to_owned(),
                "-c".to_owned(),
                "hook.commit-msg.jobs=1".to_owned(),
            ],
        );
        *started = true;
        let out = crate::console::main(|| {
            self.run_streaming(&command, &mut |line| on_event(ActionEvent::Line(line)), cancel)
        })?;
        Ok(if out.stdout.trim().is_empty() {
            out.stderr
        } else {
            out.stdout
        })
    }

    /// Add `pattern` as a line at the end of the top `.gitignore`, creating it if needed.
    fn add_ignore_rule(&self, pattern: &str) -> Result<()> {
        let pattern = pattern.trim_end_matches(['\r', '\n']);
        if pattern.trim().is_empty() || pattern.contains('\n') {
            return Err(Error::Git("an ignore rule is one line of text".into()));
        }
        let file = self.workdir().join(".gitignore");
        // Bytes, not text: git reads a `.gitignore` that isn't UTF-8 just fine, and its rules
        // must stay. Only a missing file starts empty; any other read error stops here. Like
        // git, never through a symlink: a repository could commit one that points at a file of
        // yours outside it, and the rule would be written there.
        let mut text = match std::fs::symlink_metadata(&file) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(err) => return Err(Error::Git(format!("could not read .gitignore: {err}"))),
            Ok(meta) if !meta.is_file() => {
                return Err(Error::Git(
                    ".gitignore is a link or a folder, not a plain file; Oxbow leaves it alone".into(),
                ));
            }
            Ok(_) => match crate::lfs::read_regular(&file, MAX_GITIGNORE_BYTES + 1) {
                Some(bytes) if bytes.len() as u64 <= MAX_GITIGNORE_BYTES => bytes,
                Some(_) => return Err(Error::Git(".gitignore is too big to add a rule to here".into())),
                None => return Err(Error::Git("could not read .gitignore as a plain file".into())),
            },
        };
        let line = |l: &[u8]| l.strip_suffix(b"\r").unwrap_or(l) == pattern.as_bytes();
        if text.split(|&c| c == b'\n').any(line) {
            return Ok(());
        }
        if !text.is_empty() && !text.ends_with(b"\n") {
            text.push(b'\n');
        }
        text.extend_from_slice(pattern.as_bytes());
        text.push(b'\n');
        // A new file renamed over the old one: a rename replaces a symlink put there in the
        // meantime instead of writing through it.
        let fresh = self.workdir().join(format!(".gitignore.oxbow-{}", std::process::id()));
        let written = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&fresh)
            .and_then(|mut f| {
                std::io::Write::write_all(&mut f, &text)?;
                // The file keeps its permissions.
                match std::fs::symlink_metadata(&file) {
                    Ok(meta) if meta.is_file() => f.set_permissions(meta.permissions()),
                    _ => Ok(()),
                }
            })
            .and_then(|()| std::fs::rename(&fresh, &file));
        if written.is_err() {
            let _ = std::fs::remove_file(&fresh);
        }
        written.map_err(|err| Error::Git(format!("could not write .gitignore: {err}")))
    }
}

fn empty_commit_hook(original: Option<&Path>, git: &Path, config: Option<&str>, tree: Option<gix::ObjectId>) -> String {
    let quote_path = |path: &Path| {
        let path = path.to_string_lossy();
        #[cfg(windows)]
        let path = path.replace('\\', "/");
        crate::cli::shell_literal(&path)
    };
    let mut script = "#!/bin/sh\n".to_owned();
    if let Some(config) = config {
        script.push_str(&format!(
            "export GIT_CONFIG_PARAMETERS={}\n",
            crate::cli::shell_literal(config)
        ));
    } else {
        script.push_str("unset GIT_CONFIG_PARAMETERS\n");
    }
    if let Some(original) = original {
        let hook = quote_path(original);
        if tree.is_some() {
            script.push_str(&format!("{hook} \"$@\" || exit $?\n"));
        } else {
            script.push_str(&format!("exec {hook} \"$@\"\n"));
        }
    }
    if let Some(tree) = tree {
        let git = quote_path(git);
        script.push_str(&format!(
            "actual=$({git} write-tree) || exit $?\n[ \"$actual\" = {tree} ] || {{\n  printf '%s\\n' 'A Git hook changed the files of the commit without changes.' >&2\n  exit 1\n}}\n"
        ));
    }
    script
}

#[test]
fn empty_commit_hook_quotes_each_inserted_word() {
    let original = Some(Path::new("/repo/{docs,notes}/hook"));
    let git = Path::new("/tools/git");
    let tree = gix::ObjectId::empty_tree(gix::hash::Kind::Sha1);
    let check = empty_commit_hook(original, git, Some("~notes"), Some(tree));
    assert!(check.contains("export GIT_CONFIG_PARAMETERS='~notes'\n"));
    assert!(check.contains("'/repo/{docs,notes}/hook' \"$@\" || exit $?"));
    assert!(check.contains("actual=$('/tools/git' write-tree)"));
    let forward = empty_commit_hook(original, git, None, None);
    assert!(forward.contains("exec '/repo/{docs,notes}/hook' \"$@\""));
}
