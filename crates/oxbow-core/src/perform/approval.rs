//! A prompt authorizes one execution in one working tree. A retry without
//! Undo may reuse the snapshot for comparison, never the permission to skip.
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use super::{CheckedCommit, Continuation};
use crate::action::Action;
use crate::error::{Error, Result};
use crate::fix::{Fix, FixSelection};
use crate::plan::BackupBranch;
use crate::repo::Repo;
use crate::secrets::{
    self,
    guard::{FrozenInput, SecretState, SecretTarget},
};

const LIFETIME: Duration = Duration::from_secs(600);
static PENDING: LazyLock<Mutex<HashMap<PathBuf, Pending>>> = LazyLock::new(Default::default);

pub(crate) fn expire_older_approvals(revision: u64) {
    // A newer publication may already have issued its own prompts.
    PENDING
        .lock()
        .expect("pending secret approvals")
        .retain(|_, pending| pending.state.revision >= revision);
}

struct Pending {
    expires: Instant,
    id: String,
    staged_before_prompt: bool,
    action: Action,
    backup: Option<BackupBranch>,
    hooks: bool,
    state: SecretState,
    continuation: Option<Continuation>,
    without_undo: bool,
    // A spent approval retained only to check a NoUndo retry.
    compare_only: bool,
}

/// Dismiss only the prompt that was closed, even if a different tab has since run.
pub fn dismiss_secret_approval(id: &str) {
    let now = Instant::now();
    PENDING
        .lock()
        .expect("pending secret approvals")
        .retain(|_, pending| pending.id != id && now < pending.expires);
}

fn fresh_id() -> Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| secrets::scan_error("cannot create a confirmation"))?;
    Ok(format!("{:032x}", u128::from_le_bytes(bytes)))
}

fn valid(now: Instant, expires: Instant, revision: u64, current: u64) -> bool {
    now < expires && revision == current
}

#[test]
fn expires_at_ten_minutes_or_on_revision_change() {
    let now = Instant::now();
    let expires = now + LIFETIME;
    assert!(valid(expires - Duration::from_nanos(1), expires, 1, 1));
    assert!(!valid(now + Duration::from_secs(600), expires, 1, 1));
    assert!(!valid(now, expires, 1, 2));
}

pub(super) fn approval(action: &mut Action) -> Option<String> {
    match action {
        Action::Commit { secret_approval, .. }
        | Action::AddToCommit { secret_approval, .. }
        | Action::Continue { secret_approval, .. }
        | Action::Fix {
            fix: Fix::AddToLast { secret_approval, .. },
            ..
        } => secret_approval.take(),
        _ => None,
    }
}

pub(super) struct Attempt<'a> {
    pub(super) backup: Option<&'a BackupBranch>,
    action: &'a Action,
    hooks: bool,
    without_undo: bool,
    previous: Option<Pending>,
    revision: u64,
    selection: Option<FixSelection>,
}

impl<'a> Attempt<'a> {
    pub(super) fn begin(
        repo: &Repo,
        action: &'a Action,
        backup: Option<&'a BackupBranch>,
        without_undo: bool,
    ) -> Result<Self> {
        let policy = secrets::rules_snapshot();
        let hooks = crate::config::run_hooks();
        let mut attempt = Self {
            action,
            backup,
            hooks,
            without_undo,
            previous: None,
            selection: None,
            revision: policy.revision,
        };

        let mut all = PENDING.lock().expect("pending secret approvals");
        let now = Instant::now();
        if !matches!(
            action,
            Action::Commit { .. }
                | Action::Continue { .. }
                | Action::AddToCommit { .. }
                | Action::Fix {
                    fix: Fix::AddToLast { .. },
                    ..
                }
        ) {
            all.remove(repo.workdir());
            return Ok(attempt);
        }
        let mut requested = action.clone();
        let id = approval(&mut requested);
        let expired = all.get(repo.workdir()).is_some_and(|p| {
            !p.compare_only && Some(&p.id) == id.as_ref() && now >= p.expires && p.state.revision == policy.revision
        });
        all.retain(|_, p| valid(now, p.expires, p.state.revision, policy.revision));
        if expired {
            return Err(Error::SecretExpired);
        }
        if id.is_none() && !without_undo {
            all.remove(repo.workdir());
            return Ok(attempt);
        }
        let Some(pending) = all.get(repo.workdir()) else {
            drop(all);
            if id.is_none()
                && (!policy.enabled
                    || matches!(action, Action::Continue { .. })
                        && repo
                            .operation()?
                            .is_some_and(|op| op.kind == crate::operation::OperationKind::StashApply))
            {
                return Ok(attempt);
            }
            return Err(secrets::changed());
        };
        if Some(&pending.id) != id.as_ref() {
            return Err(secrets::changed());
        }
        let pending = all.remove(repo.workdir()).expect("pending under lock");
        drop(all);
        if (matches!(action, Action::Commit { empty: true, .. }) && !pending.compare_only)
            || pending.action != requested
            || pending.backup.as_ref() != backup
            || pending.hooks != hooks
            || pending.without_undo != without_undo
        {
            return Err(secrets::changed());
        }
        attempt.previous = Some(pending);
        Ok(attempt)
    }

    // An attempt consumes the ID before any fallible repository reads.
    pub(super) fn prepare_fix(&mut self, repo: &Repo) -> Result<()> {
        if let Action::Fix {
            fix: Fix::AddToLast { paths, .. },
            expect,
        } = self.action
            && !paths.is_empty()
        {
            let (now, selection) = repo.fix_selection(paths)?;
            if &now != expect {
                return Err(secrets::changed());
            }
            self.selection = Some(selection);
        }

        Ok(())
    }

    pub(super) fn has_selection(&self) -> bool {
        self.selection.is_some()
    }

    pub(super) fn check_fix_plan(&self, commands: &[crate::cli::GitCommand]) -> Result<()> {
        let Some(selection) = &self.selection else {
            return Ok(());
        };
        let amend = commands.iter().find(|cmd| cmd.secrets_check);
        if amend.is_none_or(|cmd| cmd.only_paths != selection.only) {
            return Err(secrets::changed());
        }
        // Never repeat staging after the user reviewed the post-stage snapshot.
        if self.previous.as_ref().is_some_and(|p| p.staged_before_prompt)
            && commands.iter().any(|cmd| cmd.subcommand() == Some("add"))
        {
            return Err(secrets::changed());
        }
        Ok(())
    }

    pub(super) fn retry_target(&self) -> SecretTarget<'_> {
        self.selection
            .as_ref()
            .map_or(SecretTarget::Index, |s| SecretTarget::Only(&s.only))
    }

    pub(super) fn verify_retry(&self, repo: &Repo) -> Result<()> {
        if let Some(old) = &self.previous {
            repo.verify_secret_state(&self.retry_target(), &old.state)?;
        }
        Ok(())
    }

    pub(super) fn retry(&self) -> bool {
        self.previous.is_some()
    }

    pub(super) fn verify_policy(&self, revision: u64) -> Result<()> {
        if revision != self.revision
            || self.hooks != crate::config::run_hooks()
            || self.previous.as_ref().is_some_and(|p| p.state.revision != revision)
            || revision != secrets::secret_rules_revision()
        {
            return Err(secrets::changed());
        }
        Ok(())
    }

    pub(super) fn post_stage(&self, repo: &Repo) -> Result<Option<crate::fix::FixExpect>> {
        let Some(selection) = &self.selection else {
            return Ok(None);
        };
        let Action::Fix {
            fix: Fix::AddToLast { paths, .. },
            expect,
        } = self.action
        else {
            return Err(secrets::changed());
        };
        let (fresh, now) = repo.fix_selection(paths)?;
        let mut expected = expect.clone();
        expected.files.clone_from(&fresh.files);
        if fresh != expected || &now != selection {
            return Err(secrets::changed());
        }
        Ok(Some(fresh))
    }

    fn approved(&self) -> bool {
        self.previous.as_ref().is_some_and(|p| !p.compare_only)
    }

    fn save(
        &self,
        repo: &Repo,
        state: &SecretState,
        op: Option<&Continuation>,
        compare_only: bool,
        action: Action,
        id: String,
    ) -> Result<()> {
        if self.hooks != crate::config::run_hooks() || state.revision != secrets::secret_rules_revision() {
            return Err(secrets::changed());
        }
        let pending = Pending {
            expires: self
                .previous
                .as_ref()
                .filter(|_| compare_only)
                .map_or_else(|| Instant::now() + LIFETIME, |p| p.expires),
            action,
            id,
            // Only a first NoUndo prompt precedes Fix's own staging.
            staged_before_prompt: !compare_only || self.previous.is_some(),
            hooks: self.hooks,
            backup: self.backup.cloned(),
            state: state.clone(),
            continuation: op.cloned(),
            compare_only,
            without_undo: self.without_undo || compare_only,
        };
        let mut all = PENDING.lock().expect("pending secret approvals");
        let now = Instant::now();
        all.retain(|_, p| now < p.expires);
        all.insert(repo.workdir().to_owned(), pending);
        Ok(())
    }

    pub(super) fn no_undo(&self, repo: &Repo, checked: Option<&CheckedCommit>) -> Result<Option<String>> {
        let snapshot;
        let (state, op) = if let Some(checked) = checked
            && let Some(state) = &checked.state
        {
            (state, checked.continuation.as_ref())
        } else if matches!(
            self.action,
            Action::Fix {
                fix: Fix::AddToLast { .. },
                ..
            } | Action::Commit { empty: true, .. }
        ) && secrets::rules_snapshot().enabled
        {
            snapshot = repo
                .capture_secret_state(&self.retry_target())
                .map_err(secrets::safe_error)?;
            if self.previous.as_ref().is_some_and(|p| p.state != snapshot) {
                return Err(secrets::changed());
            }
            (&snapshot, None)
        } else {
            return Ok(None);
        };
        let mut action = self.action.clone();
        let id = match approval(&mut action) {
            Some(id) => id,
            None => fresh_id()?,
        };
        self.save(repo, state, op, true, action, id.clone())?;
        Ok(Some(id))
    }

    pub(super) fn check(
        &self,
        repo: &Repo,
        target: &SecretTarget<'_>,
        op: Option<&Continuation>,
        retry: Option<crate::fix::FixExpect>,
    ) -> Result<SecretState> {
        let input = repo.freeze_secret_input(target).map_err(|error| {
            let mut err = secrets::safe_error(error);
            if let Error::SecretScan { retry_fix_expect, .. } = &mut err {
                *retry_fix_expect = retry.clone().map(Box::new);
            }
            err
        })?;
        input.state.verify_staged_selection()?;
        if let Some(expected) = retry.as_ref().and_then(|e| e.retry_index.as_ref())
            && *expected != input.state.index_fingerprint()
        {
            return Err(secrets::changed());
        }
        if let Some(p) = &self.previous {
            if p.continuation.as_ref() != op
                || (p.state != input.state
                    && !(p.compare_only
                        && !p.staged_before_prompt
                        && matches!(self.action, Action::Fix { .. })
                        && p.state.same_selected_files(&input.state)))
            {
                return Err(secrets::changed());
            }
            if self.approved() {
                return Ok(input.state);
            }
        }
        self.scan(repo, input, op, retry)
    }

    pub(super) fn scan(
        &self,
        repo: &Repo,
        input: FrozenInput,
        op: Option<&Continuation>,
        retry: Option<crate::fix::FixExpect>,
    ) -> Result<SecretState> {
        let mut report = repo.scan_frozen(&input).map_err(|mut err| {
            if let Error::SecretScan { retry_fix_expect, .. } = &mut err
                && let Action::Fix { expect, .. } = self.action
            {
                let mut next = retry.unwrap_or_else(|| expect.clone());
                next.retry_index = Some(input.state.index_fingerprint());
                *retry_fix_expect = Some(Box::new(next));
            }
            err
        })?;
        if report.findings.is_empty() {
            return Ok(input.state);
        }
        if !matches!(self.action, Action::Merge { .. }) {
            let mut action = self.action.clone();
            approval(&mut action);
            if let Action::Fix { expect, .. } = &mut action {
                let fresh = match self.post_stage(repo)? {
                    Some(value) => value,
                    None => repo.fix_selection(&[])?.0,
                };
                expect.files.clone_from(&fresh.files);
                if *expect != fresh {
                    return Err(secrets::changed());
                }
                report.retry_fix_expect = Some(Box::new(fresh));
            }
            let id = fresh_id()?;
            self.save(repo, &input.state, op, false, action, id.clone())?;
            report.approval = Some(id);
        }
        Err(Error::Secrets(report))
    }
}

#[test]
fn an_expired_id_is_reported_once_and_never_accepted() {
    let mut fx = crate::secrets::support::Fixture::new();
    fx.commit("base", "base", "First");
    fx.write("demo.env", concat!("DB_PASS", "WORD=", "syntheticHost123\n"));
    fx.git(&["add", "demo.env"]);
    let repo = Repo::open(fx.path()).unwrap();
    let mut action: Action =
        serde_json::from_value(serde_json::json!({"kind":"commit","message":"Review","amend":false})).unwrap();
    let err = repo.perform(&action).unwrap_err();
    let id = repo.explain_failure(&action, &err).secret_approval.unwrap();
    if let Action::Commit { secret_approval, .. } = &mut action {
        *secret_approval = Some(id);
    }
    PENDING.lock().unwrap().get_mut(repo.workdir()).unwrap().expires = Instant::now();
    let expired = repo.perform(&action).unwrap_err();
    assert!(matches!(
        repo.explain_failure(&action, &expired).kind,
        crate::FailureKind::SecretExpired
    ));
    assert!(matches!(repo.perform(&action), Err(Error::Changed(_))));
}

#[test]
fn no_undo_expiry_is_not_a_secret_prompt_and_new_prompts_get_ten_minutes() {
    let mut fx = crate::secrets::support::Fixture::new();
    fx.commit("base", "base", "First");
    let repo = Repo::open(fx.path()).unwrap();
    let action: Action =
        serde_json::from_value(serde_json::json!({"kind":"commit","message":"Review","amend":false,"empty":true}))
            .unwrap();
    for expired in [true, false] {
        let first = Attempt::begin(&repo, &action, None, false).unwrap();
        let id = first.no_undo(&repo, None).unwrap().unwrap();
        let mut retry = action.clone();
        if let Action::Commit { secret_approval, .. } = &mut retry {
            *secret_approval = Some(id);
        }
        let now = Instant::now();
        PENDING.lock().unwrap().get_mut(repo.workdir()).unwrap().expires =
            if expired { now } else { now + Duration::from_secs(30) };
        let attempt = Attempt::begin(&repo, &retry, None, true);
        if expired {
            assert!(matches!(attempt, Err(Error::Changed(_))));
        } else {
            let attempt = attempt.unwrap();
            let state = &attempt.previous.as_ref().unwrap().state;
            let id = fresh_id().unwrap();
            attempt
                .save(&repo, state, None, false, action.clone(), id.clone())
                .unwrap();
            assert!(PENDING.lock().unwrap()[repo.workdir()].expires >= now + LIFETIME);
            dismiss_secret_approval(&id);
        }
    }
}
