//! Running actions: planning one for its confirmation, performing it with Activity's
//! progress and Stop, and fetching in the background.

use std::path::Path;
use std::sync::atomic::Ordering;
use std::time::Instant;

use oxbow_core::console;
use oxbow_core::remote::successful_fetch_targets;
use oxbow_core::{Action, Failure, Plan};
use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::console_window::ConsoleRequests;
use crate::repos::tell_others;
use crate::session::{RepoRequest, Session, at, current, logged, read, workdir_key};
use crate::turns::{GiveWay, Running};
use crate::{CommandResult, favorites};

/// Closing an old sheet must not revoke a newer prompt for this worktree.
#[tauri::command]
pub(crate) fn dismiss_secret_approval(id: String) {
    oxbow_core::perform::dismiss_secret_approval(&id);
}

/// The git commands an action will run, for the confirmation sheet.
#[tauri::command]
pub(crate) async fn plan_action(
    window: RepoRequest,
    session: State<'_, Session>,
    action: Action,
    backup: Option<oxbow_core::plan::BackupBranch>,
) -> CommandResult<Plan> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Prepare an action", move || {
        let mut plan = repo.plan_with_backup(&action, backup.as_ref())?;
        plan.not_kept = repo.not_kept(&action)?;
        Ok(plan)
    })
    .await
}

// A confirmation can stay open while another window writes, or wait behind it in the queue.
fn check_log_tip(repo: &oxbow_core::Repo, action: &Action, expected: Option<&str>) -> CommandResult<()> {
    if let Some(expected) = expected
        && matches!(action, Action::Restore { .. } | Action::ClearOperationLog)
        && repo.operation_log_tip().map_err(|err| err.to_string())?.as_deref() != Some(expected)
    {
        return Err("The Operation Log changed. Refresh it and review the steps before trying again.".into());
    }
    Ok(())
}

/// Run an action, sending each command and output line to the window as an `action-event`. A
/// failure comes back explained, so the sheet can offer the way out. With `without_undo` it
/// runs even when the state before it can't be saved for Undo, once that was chosen.
#[tauri::command]
pub(crate) async fn perform_action(
    app: AppHandle,
    window: RepoRequest,
    session: State<'_, Session>,
    action: Action,
    backup: Option<oxbow_core::plan::BackupBranch>,
    without_undo: Option<bool>,
    expected_log_tip: Option<String>,
) -> Result<String, Box<Failure>> {
    run_action(
        app,
        window,
        session,
        action,
        backup,
        Intent::Perform {
            without_undo: without_undo.unwrap_or(false),
        },
        expected_log_tip,
    )
    .await
}

/// A separate command so a missing IPC flag can never turn a recheck into a write.
#[tauri::command]
pub(crate) async fn recheck_secrets(
    app: AppHandle,
    window: RepoRequest,
    session: State<'_, Session>,
    action: Action,
    backup: Option<oxbow_core::plan::BackupBranch>,
) -> Result<String, Box<Failure>> {
    let intent = Intent::recheck(&action)?;
    run_action(app, window, session, action, backup, intent, None).await
}

fn failed(message: String) -> Box<Failure> {
    Box::new(Failure {
        kind: oxbow_core::FailureKind::Other,
        output: message,
        incoming: Vec::new(),
        remote_tip: None,
        hook: None,
        ssh: None,
        secrets: None,
        secrets_truncated: false,
        secret_approval: None,
        retry_fix_expect: None,
        check: None,
        tracking: None,
        console: None,
        index_lock: None,
    })
}

enum Intent {
    Recheck,
    Perform { without_undo: bool },
}

impl Intent {
    fn recheck(action: &Action) -> Result<Self, Box<Failure>> {
        action
            .can_recheck_secrets()
            .then_some(Self::Recheck)
            .ok_or_else(|| failed("This action can’t be checked for secrets.".into()))
    }

    fn writes(&self) -> bool {
        matches!(self, Self::Perform { .. })
    }
}

async fn run_action(
    app: AppHandle,
    window: RepoRequest,
    session: State<'_, Session>,
    action: Action,
    backup: Option<oxbow_core::plan::BackupBranch>,
    intent: Intent,
    expected_log_tip: Option<String>,
) -> Result<String, Box<Failure>> {
    // Only the window that asked shows the output: Settings runs actions of its own.
    let from_settings = window.label() == "settings";
    let progress = window.clone();
    let writing = intent.writes();
    let repo = current(&session, &window).map_err(failed)?;
    // Resolve aliases while the folder still exists, and keep tab-mode changes out of removal.
    let removing = match &action {
        Action::WorktreeRemove { path, .. } if writing => Some(workdir_key(&repo.workdir().join(path))),
        _ => None,
    };
    let _topology = removing
        .as_ref()
        .map(|_| session.topology())
        .transpose()
        .map_err(failed)?;
    // Its own Stop, heard by the Stop of the window that asked until the run is over.
    let stop = if let Some(path) = &removing {
        let address = window
            .address
            .as_ref()
            .ok_or_else(|| failed("No repository is open".into()))?;
        session
            .start_worktree_remove(address, window.label(), path)
            .map_err(failed)?
    } else if matches!(action, Action::Fetch { .. }) {
        session.start_worktree_git(&window).map_err(failed)?
    } else {
        session.start_change(&window, window.label(), false).map_err(failed)?
    };
    let cancel = stop.cancel.clone();
    let events = app.clone();
    let turns = session.turns.clone();
    let turn_window = window.turn_key();
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let _stop = stop;
        let title = if matches!(intent, Intent::Recheck) {
            "Check staged changes for secrets".to_owned()
        } else {
            repo.action_title(&action)
        };
        // A change running in the repository goes first, from this window, Settings or another.
        let common = repo.common_dir();
        let change = Running::new(&turn_window, repo.name(), title.clone());
        let turn = turns.take(&common, change, &cancel, |other| {
            let event = oxbow_core::ActionEvent::Waiting {
                title: other.title.clone(),
                window: other.folder.clone(),
            };
            progress.progress("action-event", event);
        });
        let Some(_turn) = turn else {
            let mut failure = failed(String::new());
            failure.kind = oxbow_core::FailureKind::Cancelled;
            return Err(failure);
        };
        if writing {
            check_log_tip(&repo, &action, expected_log_tip.as_deref()).map_err(failed)?;
        }
        if let Some(path) = &removing {
            // Git also accepts a worktree name or path suffix. Only remove the folder we reserved.
            let known = repo
                .worktree_list()
                .map_err(|err| Box::new(repo.explain_failure(&action, &err)))?;
            if !known.iter().any(|tree| workdir_key(Path::new(&tree.path)) == *path) {
                return Err(failed(format!(
                    "{} isn’t a worktree of this repository.",
                    path.display()
                )));
            }
        }
        let kind = console::EntryKind::Action;
        let (mut done, target) = console::scope_with_reference(Some(repo.workdir()), kind, title, || {
            let Intent::Perform { without_undo } = intent else {
                return repo
                    .recheck_secrets(&action, backup.as_ref(), &cancel)
                    .map(|()| String::new())
                    .map_err(|err| Box::new(repo.explain_failure(&action, &err)));
            };
            let mut rename = if matches!(action, Action::RenameBranch { .. }) {
                let file = progress.ensure_open().and_then(|_| favorites::location(&progress));
                favorites::Rename::prepare(file, &repo, &action)
            } else {
                None
            };
            let mut emit = |event| {
                if let Some(rename) = &mut rename {
                    rename.observe(&event);
                }
                progress.progress("action-event", event);
            };
            let fresh;
            let repo = if matches!(action, Action::Fetch { .. }) {
                fresh = repo
                    .reopen()
                    .map_err(|err| Box::new(repo.explain_failure(&action, &err)))?;
                &fresh
            } else {
                &repo
            };
            let manual = match &action {
                Action::Fetch { remote } => Some((remote.as_deref(), repo.fetch_targets(remote.as_deref()))),
                _ => None,
            };
            let result = repo.perform_with_backup(&action, &mut emit, &cancel, without_undo, backup.as_ref());
            if let Some((remote, targets)) = manual
                && !cancel.load(Ordering::Relaxed)
                && let Ok(fresh) = repo.reopen()
                && fresh.fetch_targets(remote) == targets
            {
                let resumed = turns.resume_fetches(
                    &common,
                    &fresh,
                    successful_fetch_targets(&targets, result.as_ref().err()),
                );
                notify_fetch_resumed(&events, &progress, repo, resumed);
            }
            if let Some(rename) = rename {
                let snapshot = rename.finish(
                    repo,
                    result.is_ok(),
                    || progress.ensure_open(),
                    |event, payload| {
                        if let Some(address) = &progress.address {
                            events
                                .state::<Session>()
                                .emit_repo(&events, address, event, payload, true);
                        }
                    },
                );
                if let Some(snapshot) = snapshot {
                    let _ = favorites::publish(&progress, &snapshot, true);
                }
            }
            result.map_err(|err| Box::new(repo.explain_failure(&action, &err)))
        });
        if let (Err(failure), Some(target)) = (&mut done, target) {
            events.state::<ConsoleRequests>().remember(&target, repo.workdir());
            failure.console = Some(Box::new(target));
        }
        let session = events.state::<Session>();
        if done.is_ok()
            && let Some(path) = &removing
        {
            crate::windows::worktree_removed(&events, &session, path);
        }
        // Done or not, it may have changed what the other windows show.
        if writing {
            tell_others(&events, &session, &repo, progress.address.as_ref());
        }
        done
    })
    .await;
    // The repository window shows the remotes and branches Settings just changed.
    if writing
        && from_settings
        && let Some(address) = &window.address
    {
        session.emit_repo(&app, address, "repo-touched", (), true);
    }
    joined.unwrap_or_else(|err| Err(failed(err.to_string())))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PullSetup {
    mode: oxbow_core::PullMode,
    autostash: bool,
}

/// How Pull will go here, for the words of its confirmation.
#[tauri::command]
pub(crate) async fn pull_setup(window: RepoRequest, session: State<'_, Session>) -> CommandResult<PullSetup> {
    let repo = current(&session, &window)?;
    read(&window, at(&repo), "Read pull settings", move || {
        Ok(PullSetup {
            mode: repo.pull_mode(),
            autostash: repo.pull_autostash(),
        })
    })
    .await
}

/// A fetch in the background that hears nothing from the remote for this long has lost the
/// network: it gives up rather than hold the repository's turn, and the next one tries again.
const FETCH_QUIET_LIMIT: std::time::Duration = std::time::Duration::from_secs(2 * 60);

/// How a background fetch ended.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Fetched {
    /// Remote branches and tags that are new, moved or gone.
    updated: u32,
    /// It stopped part way for an action, as a fetch of the timer does.
    gave_way: bool,
    remote: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FetchFailure {
    #[serde(flatten)]
    failure: Box<Failure>,
    /// Present only for a Git command that ran; null means all remotes.
    #[serde(skip_serializing_if = "Option::is_none")]
    remote: Option<Option<String>>,
    /// The one target newly paused by this attempt.
    #[serde(skip_serializing_if = "Option::is_none")]
    paused_remote: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    paused_target: Option<String>,
}

#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum FetchResult {
    Fetched(Fetched),
    Skipped {
        #[serde(rename = "retryAfterMs")]
        retry_after_ms: Option<u64>,
    },
}

#[cfg(test)]
#[test]
fn fetch_result_distinguishes_skips_from_completed_fetches() {
    use serde_json::{json, to_value};
    let fetched = FetchResult::Fetched(Fetched {
        updated: 1,
        gave_way: false,
        remote: None,
    });
    assert_eq!(
        to_value(fetched).unwrap(),
        json!({ "updated": 1, "gaveWay": false, "remote": null })
    );
    for retry_after_ms in [None, Some(5000)] {
        let skipped = FetchResult::Skipped { retry_after_ms };
        assert_eq!(to_value(skipped).unwrap(), json!({ "retryAfterMs": retry_after_ms }));
    }
}

#[cfg(test)]
#[test]
fn fetch_failure_names_the_newly_paused_target_in_activity() {
    let failure = FetchFailure {
        failure: Box::new(Failure {
            kind: oxbow_core::FailureKind::Auth,
            output: "Authentication failed".into(),
            incoming: Vec::new(),
            remote_tip: None,
            hook: None,
            ssh: None,
            secrets: None,
            secrets_truncated: false,
            secret_approval: None,
            retry_fix_expect: None,
            check: None,
            tracking: None,
            console: None,
            index_lock: None,
        }),
        remote: Some(None),
        paused_remote: Some("origin".into()),
        paused_target: Some("opaque".into()),
    };
    let json = serde_json::to_value(failure).unwrap();
    assert_eq!(json["kind"], "auth");
    assert_eq!(json["pausedRemote"], "origin");
    assert_eq!(json["pausedTarget"], "opaque");
}

/// What a background fetch printed, with the number Activity gave the fetch: a fetch of the
/// repository open before may still be printing while the next one runs.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FetchEvent {
    fetch: Option<u64>,
    remote: Option<String>,
    event: oxbow_core::ActionEvent,
}

/// Fetch one remote or all in the background: no sheet, git's progress goes to the window
/// as `fetch-event`s, and a failure comes back explained, for Activity. `fetch` is Activity's
/// number for it; without one (another view's quiet fetch) Stop doesn't reach it.
#[tauri::command]
pub(crate) async fn fetch_in_background(
    app: AppHandle,
    window: RepoRequest,
    session: State<'_, Session>,
    remote: Option<String>,
    fetch: Option<u64>,
    auto: Option<bool>,
    expected_target: Option<String>,
) -> Result<FetchResult, FetchFailure> {
    let failure = |output: String| Failure {
        kind: oxbow_core::FailureKind::Other,
        output,
        incoming: Vec::new(),
        remote_tip: None,
        hook: None,
        ssh: None,
        secrets: None,
        secrets_truncated: false,
        secret_approval: None,
        retry_fix_expect: None,
        check: None,
        tracking: None,
        console: None,
        index_lock: None,
    };
    let failed = move |output: String| FetchFailure {
        failure: Box::new(failure(output)),
        remote: None,
        paused_remote: None,
        paused_target: None,
    };
    let cancelled = move || FetchFailure {
        failure: Box::new(Failure {
            kind: oxbow_core::FailureKind::Cancelled,
            ..failure(String::new())
        }),
        remote: None,
        paused_remote: None,
        paused_target: None,
    };
    let worktree_run = session.start_worktree_git(&window).map_err(failed)?;
    let (repo, cancel) = session
        .slot(&window, |slot| {
            let repo = slot
                .repo
                .clone()
                .ok_or_else(|| failed("No repository is open".to_owned()))?;
            let cancel = match fetch {
                Some(id) => slot.start_fetch(id).ok_or_else(cancelled)?,
                None => slot.close_cancel.clone(),
            };
            Ok::<_, FetchFailure>((repo, cancel))
        })
        .ok_or_else(|| failed("No repository is open".to_owned()))??;
    // A fetch of the timer stops for an action rather than make it wait.
    let gives_way = (auto == Some(true)).then(|| GiveWay::new(cancel.clone()));
    let progress = window.clone();
    let turn_window = window.turn_key();
    let turns = session.turns.clone();
    let origin = repo.workdir().to_path_buf();
    let events = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _worktree_run = worktree_run;
        if cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        let auto = auto == Some(true);
        let repo = repo.reopen().map_err(|err| failed(err.to_string()))?;
        let common = repo.common_dir();
        if auto {
            progress.progress(
                "fetch-event",
                FetchEvent {
                    fetch,
                    remote: None,
                    event: oxbow_core::ActionEvent::FetchTargets {
                        targets: repo.fetch_target_ids(),
                    },
                },
            );
        }
        let (plan, remote, mut reservation) = if auto {
            let Some(plan) = turns.auto_fetch_plan(&common, &repo) else {
                return Ok(FetchResult::Skipped { retry_after_ms: None });
            };
            match turns.reserve_auto_fetch(&common, plan.targets.clone(), Instant::now()) {
                Ok(reservation) => {
                    let remote = plan.remote.clone();
                    (Some(plan), remote, Some(reservation))
                }
                Err(retry) => {
                    return Ok(FetchResult::Skipped {
                        retry_after_ms: retry.map(|delay| delay.as_millis() as u64 + 1),
                    });
                }
            }
        } else {
            (None, remote, None)
        };
        let action = Action::Fetch { remote: remote.clone() };
        let (kind, title) = if auto {
            (console::EntryKind::Background, "Auto fetch".to_owned())
        } else {
            (
                console::EntryKind::Action,
                format!("Fetch {}", remote.as_deref().unwrap_or("all remotes")),
            )
        };
        let emit = |event| {
            progress.progress(
                "fetch-event",
                FetchEvent {
                    fetch,
                    remote: remote.clone(),
                    event,
                },
            );
        };
        // A change running in the repository goes first, from any window.
        let mut change = Running::new(&turn_window, repo.name(), title.clone());
        if let Some(way) = &gives_way {
            change = change.giving_way(way.clone());
        }
        let turn = turns.take(&common, change, &cancel, |other| {
            emit(oxbow_core::ActionEvent::Waiting {
                title: other.title.clone(),
                window: other.folder.clone(),
            })
        });
        let gave_way = || gives_way.as_ref().is_some_and(GiveWay::gave_way);
        let Some(_turn) = turn else {
            return Err(cancelled());
        };
        let repo = repo.reopen().map_err(|err| failed(err.to_string()))?;
        if let Some(expected) = &expected_target
            && !repo
                .fetch_targets(remote.as_deref())
                .iter()
                .any(|target| target.pause_id() == *expected)
        {
            emit(oxbow_core::ActionEvent::FetchTargets {
                targets: repo.fetch_target_ids(),
            });
            return Ok(FetchResult::Skipped { retry_after_ms: None });
        }
        if let Some(plan) = &plan
            && turns.auto_fetch_plan(&common, &repo).as_ref() != Some(plan)
        {
            emit(oxbow_core::ActionEvent::FetchTargets {
                targets: repo.fetch_target_ids(),
            });
            return Ok(FetchResult::Skipped { retry_after_ms: None });
        }
        let manual_targets = (!auto).then(|| repo.fetch_targets(remote.as_deref()));
        let mut updated = 0;
        let (mut done, target) = console::scope_with_reference(Some(repo.workdir()), kind, title, || {
            let command = plan
                .as_ref()
                .map_or_else(|| repo.fetch_command(remote.as_deref()), |plan| plan.command.clone());
            let command = command.with_progress().quiet_limit(FETCH_QUIET_LIMIT);
            emit(oxbow_core::ActionEvent::command(command.display()));
            let started = Instant::now();
            let result = console::main(|| {
                repo.run_streaming(
                    &command,
                    &mut |line| {
                        if !line.progress && oxbow_core::remote::is_ref_update(&line.text) {
                            updated += 1;
                        }
                        emit(oxbow_core::ActionEvent::Line(line));
                    },
                    &cancel,
                )
            });
            if !matches!(result, Err(oxbow_core::Error::Cancelled))
                && let Some(reservation) = &mut reservation
            {
                reservation.attempted(started);
            }
            if let Some(targets) = &manual_targets
                && !cancel.load(Ordering::Relaxed)
                && let Ok(fresh) = repo.reopen()
                && fresh.fetch_targets(remote.as_deref()) == *targets
            {
                let resumed = turns.resume_fetches(
                    &common,
                    &fresh,
                    successful_fetch_targets(targets, result.as_ref().err()),
                );
                notify_fetch_resumed(&app, &progress, &repo, resumed);
            }
            match result {
                Ok(_) => Ok(Fetched {
                    updated,
                    gave_way: false,
                    remote: remote.clone(),
                }),
                // Stopped for an action: the next fetch of the timer tries again.
                Err(oxbow_core::Error::Cancelled) if gave_way() => Ok(Fetched {
                    updated,
                    gave_way: true,
                    remote: remote.clone(),
                }),
                Err(err) => {
                    let paused = plan.as_ref().and_then(|plan| {
                        let target = plan.credential_failure(&err)?;
                        if cancel.load(Ordering::Relaxed)
                            || gave_way()
                            || !repo
                                .reopen()
                                .is_ok_and(|fresh| fresh.fetch_targets(Some(target.name())).contains(target))
                        {
                            return None;
                        }
                        let common = crate::turns::canonical(&common);
                        let workdir = crate::session::workdir_key(repo.workdir());
                        if app.state::<Session>().slot(&progress, |_| {
                            !cancel.load(Ordering::Relaxed)
                                && turns.pause_fetch(&common, &workdir, target, plan, started)
                        }) != Some(true)
                        {
                            return None;
                        }
                        let remote = target.name().to_owned();
                        console::note(format!("Auto Fetch paused for {remote}. Fetch manually to resume it."));
                        Some((remote, target.pause_id()))
                    });
                    let (paused_remote, paused_target) = paused.unzip();
                    let failed_action = paused_remote.as_ref().map_or_else(
                        || action.clone(),
                        |remote| Action::Fetch {
                            remote: Some(remote.clone()),
                        },
                    );
                    Err(FetchFailure {
                        failure: Box::new(repo.explain_failure(&failed_action, &err)),
                        remote: Some(remote.clone()),
                        paused_remote,
                        paused_target,
                    })
                }
            }
        });
        if let (Err(failure), Some(target)) = (&mut done, target) {
            failure.failure.console = Some(Box::new(target));
        }
        if updated > 0 {
            tell_others(&app, &app.state::<Session>(), &repo, progress.address.as_ref());
        }
        done.map(FetchResult::Fetched)
    })
    .await
    .unwrap_or_else(|err| Err(failed(err.to_string())));
    if !session
        .slot(&window, |slot| {
            if !slot.fetch_is_current(fetch) {
                return false;
            }
            if let Some(target) = result.as_ref().err().and_then(|err| err.failure.console.as_deref()) {
                events.state::<ConsoleRequests>().remember(target, &origin);
            }
            true
        })
        .unwrap_or(false)
    {
        return Err(cancelled());
    }
    result
}

fn notify_fetch_resumed(
    app: &AppHandle,
    window: &RepoRequest,
    repo: &oxbow_core::Repo,
    resumed: Vec<(String, String)>,
) {
    if resumed.is_empty() {
        return;
    }
    let (remotes, targets): (Vec<_>, Vec<_>) = resumed.into_iter().unzip();
    console::note(format!("Auto Fetch resumed for {}.", remotes.join(", ")));
    let event = oxbow_core::ActionEvent::AutoFetchResumed { targets };
    window.progress(
        "fetch-event",
        FetchEvent {
            fetch: None,
            remote: None,
            event: event.clone(),
        },
    );
    let Some(address) = window.address.as_ref() else { return };
    let session = app.state::<Session>();
    let siblings = session
        .repositories
        .lock()
        .expect("session lock")
        .siblings(&crate::turns::canonical(&repo.common_dir()), address);
    let owner = (window.label() != address.window).then_some(address);
    for sibling in siblings.iter().chain(owner) {
        session.emit_repo(
            app,
            sibling,
            "fetch-event",
            FetchEvent {
                fetch: None,
                remote: None,
                event: event.clone(),
            },
            true,
        );
    }
}

/// Stop the background fetch.
#[tauri::command]
pub(crate) fn stop_fetch(window: RepoRequest, session: State<'_, Session>, fetch: u64) {
    session.slot(&window, |slot| slot.stop_fetch(fetch));
    session.turns.wake_waiters();
}

/// The public half of an SSH key, to paste into GitHub.
#[tauri::command]
pub(crate) fn public_key(key: String) -> CommandResult<String> {
    oxbow_core::ssh::public_key(&key).map_err(|err| err.to_string())
}

/// Ask the default remote which tags it has, so tags it lacks show as local. True when that
/// changed. Without a remote there is nothing to ask.
#[tauri::command]
pub(crate) async fn refresh_remote_tags(
    window: RepoRequest,
    session: State<'_, Session>,
    auto: Option<bool>,
) -> CommandResult<bool> {
    let repo = current(&session, &window)?;
    let worktree_run = session.start_worktree_git(&window)?;
    let turns = session.turns.clone();
    logged(
        Some(at(&repo)),
        console::EntryKind::Background,
        "Check the remote's tags",
        move || {
            let _worktree_run = worktree_run;
            check_remote_tags(&repo.reopen()?, &turns, auto == Some(true))
        },
    )
    .await
}

fn check_remote_tags(repo: &oxbow_core::Repo, turns: &crate::turns::Turns, auto: bool) -> oxbow_core::Result<bool> {
    let Some(remote) = repo.default_remote() else {
        return Ok(false);
    };
    if auto
        && repo
            .fetch_targets(Some(&remote))
            .iter()
            .any(|target| turns.fetch_paused(&repo.common_dir(), target))
    {
        return Ok(false);
    }
    repo.refresh_remote_tags(&remote)
}

#[cfg(test)]
#[test]
fn automatic_tag_check_respects_a_fetch_pause_but_manual_check_still_runs() {
    let dir = oxbow_core::cli::private_temp_folder("oxbow-tag-check-").unwrap();
    assert!(
        std::process::Command::new("git")
            .arg("init")
            .current_dir(dir.path())
            .output()
            .unwrap()
            .status
            .success()
    );
    let repo = oxbow_core::Repo::open(dir.path()).unwrap();
    let turns = crate::turns::Turns::default();
    assert!(!check_remote_tags(&repo, &turns, true).unwrap());
    repo.run(&oxbow_core::cli::GitCommand::new([
        "remote",
        "add",
        "origin",
        "./missing-remote",
    ]))
    .unwrap();
    let repo = repo.reopen().unwrap();
    let plan = repo.auto_fetch().unwrap();
    let common = crate::turns::canonical(&repo.common_dir());
    let workdir = crate::session::workdir_key(repo.workdir());
    assert!(turns.pause_fetch(&common, &workdir, &plan.targets[0], &plan, Instant::now()));
    assert!(!check_remote_tags(&repo, &turns, true).unwrap());
    assert!(check_remote_tags(&repo, &turns, false).is_err());
}

#[cfg(test)]
#[test]
fn guarded_log_writes_reject_a_new_tip_after_confirmation() {
    let dir = oxbow_core::cli::private_temp_folder("oxbow-log-tip-").unwrap();
    assert!(
        std::process::Command::new("git")
            .arg("init")
            .current_dir(dir.path())
            .output()
            .unwrap()
            .status
            .success()
    );
    let repo = oxbow_core::Repo::open(dir.path()).unwrap();
    let stage = Action::Stage {
        paths: vec!["file.txt".into()],
    };
    std::fs::write(dir.path().join("file.txt"), "first").unwrap();
    repo.perform(&stage).unwrap();
    let tip = repo.operation_log().unwrap()[0].id.clone();
    let undo = Action::Restore {
        id: tip.clone(),
        after: false,
    };
    let clear = Action::ClearOperationLog;
    for action in [&undo, &clear] {
        check_log_tip(&repo, action, Some(&tip)).unwrap();
        assert!(check_log_tip(&repo, action, Some(&format!("{tip}:1"))).is_err());
    }
    std::fs::write(dir.path().join("file.txt"), "second").unwrap();
    repo.perform(&stage).unwrap();
    for action in [&undo, &clear] {
        assert!(check_log_tip(&repo, action, Some(&tip)).is_err());
        check_log_tip(&repo, action, None).unwrap();
    }
    check_log_tip(&repo, &stage, Some(&tip)).unwrap();
}

#[test]
fn rechecks_never_reserve_a_removal_or_broadcast_a_write() {
    let remove = Action::WorktreeRemove {
        path: "other".into(),
        force: true,
        stash: false,
    };
    assert!(Intent::recheck(&remove).is_err());
    assert!(Intent::recheck(&Action::ClearOperationLog).is_err());
    let action: Action =
        serde_json::from_value(serde_json::json!({"kind":"commit","message":"Review","amend":false})).unwrap();
    assert!(!Intent::recheck(&action).unwrap().writes());
    assert!(Intent::Perform { without_undo: false }.writes());
}

#[test]
fn dismiss_invalidates_a_read_only_prompt_without_changing_the_index() {
    let _policy = crate::preferences::POLICY_TEST.lock().unwrap();
    let dir = oxbow_core::cli::private_temp_folder("oxbow-recheck-").unwrap();
    assert!(
        std::process::Command::new("git")
            .arg("init")
            .current_dir(dir.path())
            .output()
            .unwrap()
            .status
            .success()
    );
    let repo = oxbow_core::Repo::open(dir.path()).unwrap();
    std::fs::write(
        dir.path().join("demo.env"),
        concat!("DB_PASS", "WORD=syntheticHidden345\n"),
    )
    .unwrap();
    repo.perform(&Action::Stage {
        paths: vec!["demo.env".into()],
    })
    .unwrap();
    let before = std::fs::read(dir.path().join(".git/index")).unwrap();
    let mut action: Action =
        serde_json::from_value(serde_json::json!({"kind":"commit","message":"Review","amend":false})).unwrap();
    let error = repo.recheck_secrets(&action, None, &Default::default()).unwrap_err();
    let id = repo.explain_failure(&action, &error).secret_approval.unwrap();
    dismiss_secret_approval(id.clone());
    if let Action::Commit { secret_approval, .. } = &mut action {
        *secret_approval = Some(id);
    }
    assert!(matches!(repo.perform(&action), Err(oxbow_core::Error::Changed(_))));
    assert_eq!(before, std::fs::read(dir.path().join(".git/index")).unwrap());
    assert_eq!(repo.operation_log().unwrap().len(), 1);
}
