//! The Welcome window: cloning a repository and creating a new one.

use std::path::Path;

use oxbow_core::config;
use oxbow_core::console;
use serde::Serialize;
use tauri::{AppHandle, State};

use crate::session::{RepoRequest, Session, blocking, logged};
use crate::{CommandResult, accounts, trusted};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WelcomeInfo {
    version: String,
    git: oxbow_core::GitInfo,
    name: Option<String>,
    email: Option<String>,
    ssh: oxbow_core::SshSource,
    /// `init.defaultBranch`, when set.
    default_branch: Option<String>,
    home: String,
    /// Where clones and new repositories go unless the user picks another folder.
    projects: String,
    gitignores: Vec<(String, String)>,
    licenses: Vec<(String, String)>,
}

/// What the Welcome window says about this computer's Git setup.
#[tauri::command]
pub(crate) async fn welcome_info(app: AppHandle) -> CommandResult<WelcomeInfo> {
    let version = format!("{} ({})", app.package_info().version, env!("OXBOW_COMMIT"));
    logged(None, console::EntryKind::Read, "Read the Git setup", move || {
        let global = config::global_config();
        let home = config::home_dir().unwrap_or_default();
        let projects = ["Developer", "Projects", "projects", "src", "Code", "code"]
            .iter()
            .map(|name| home.join(name))
            .find(|dir| dir.is_dir())
            .unwrap_or_else(|| home.clone());
        Ok(WelcomeInfo {
            version,
            git: config::git_info(),
            name: global.get("user.name").cloned(),
            email: global.get("user.email").cloned(),
            ssh: config::ssh_source(),
            default_branch: global.get("init.defaultbranch").cloned(),
            home: home.display().to_string(),
            projects: projects.display().to_string(),
            gitignores: oxbow_core::setup::GITIGNORES
                .iter()
                .map(|(key, name, _)| ((*key).to_owned(), (*name).to_owned()))
                .collect(),
            licenses: oxbow_core::setup::LICENSES
                .iter()
                .map(|(key, name, _)| ((*key).to_owned(), (*name).to_owned()))
                .collect(),
        })
    })
    .await
}

/// Whether a folder is free to clone into: `missing`, `empty`, `files` or `file`.
#[tauri::command]
pub(crate) fn folder_state(path: String) -> &'static str {
    let path = Path::new(&path);
    if !path.exists() {
        "missing"
    } else if !path.is_dir() {
        "file"
    } else if std::fs::read_dir(path).is_ok_and(|mut entries| entries.next().is_none()) {
        "empty"
    } else {
        "files"
    }
}

#[tauri::command]
pub(crate) async fn probe_remote(
    app: tauri::AppHandle,
    accounts: State<'_, accounts::Accounts>,
    url: String,
) -> CommandResult<oxbow_core::RemoteProbe> {
    // Signed in, a private repository on github.com can count its commits too.
    let mut github = oxbow_core::github::Client::default();
    if let Some(token) = accounts.token(&app) {
        github = github.with_token(token);
    }
    logged(None, console::EntryKind::Read, "Check the remote", move || {
        oxbow_core::setup::probe_remote(&url, &github)
    })
    .await
}

#[tauri::command]
pub(crate) fn clone_command(options: oxbow_core::CloneOptions) -> CommandResult<oxbow_core::GitCommand> {
    oxbow_core::setup::clone_command(&options).map_err(|err| err.to_string())
}

/// Clone, sending each line git prints to the window as a `clone-line`. Stop (`stop_action`)
/// ends it and removes what it made.
#[tauri::command]
pub(crate) async fn clone_repo(
    app: AppHandle,
    window: RepoRequest,
    session: State<'_, Session>,
    options: oxbow_core::CloneOptions,
) -> CommandResult<String> {
    // Dropped once the run is over: Stop no longer reaches it.
    let stop = session.new_stop(&window);
    let cancel = stop.cancel.clone();
    let path = options.path.display().to_string();
    let title = format!("Clone {}", console::mask(&options.url));
    logged(
        Some(options.path.clone()),
        console::EntryKind::Action,
        title,
        move || {
            oxbow_core::setup::clone(&options, &mut |line| window.progress("clone-line", line), &cancel)?;
            // A clone brings neither hooks nor settings along.
            trusted::remember(&app, &options.path, &[]);
            Ok(())
        },
    )
    .await?;
    Ok(path)
}

#[tauri::command]
pub(crate) async fn plan_new_repo(options: oxbow_core::NewRepoOptions) -> CommandResult<oxbow_core::NewRepoPlan> {
    blocking(move || oxbow_core::setup::plan_new_repo(&options)).await
}

/// The repository New Repository made, and what the secrets check found that held back its
/// first commit.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreatedRepo {
    path: String,
    secrets: Vec<oxbow_core::SecretFinding>,
    secrets_truncated: bool,
    secret_scan_error: Option<String>,
}

#[tauri::command]
pub(crate) async fn create_repo(app: AppHandle, options: oxbow_core::NewRepoOptions) -> CommandResult<CreatedRepo> {
    logged(
        Some(options.path.clone()),
        console::EntryKind::Action,
        "Create a repository",
        move || {
            created(
                &options.path,
                oxbow_core::setup::create_repo_with_report(&options),
                |path| trusted::remember(&app, path, &[]),
            )
        },
    )
    .await
}

fn created(
    path: &Path,
    result: oxbow_core::Result<oxbow_core::SecretReport>,
    remember: impl FnOnce(&Path),
) -> oxbow_core::Result<CreatedRepo> {
    let (report, secret_scan_error) = match result {
        Ok(report) => (report, None),
        Err(error @ (oxbow_core::Error::SecretScan { .. } | oxbow_core::Error::Changed(_))) => {
            (oxbow_core::SecretReport::default(), Some(error.to_string()))
        }
        Err(error) => return Err(error),
    };
    remember(path);
    Ok(CreatedRepo {
        path: path.display().to_string(),
        secrets: report.findings,
        secrets_truncated: report.truncated,
        secret_scan_error,
    })
}

#[test]
fn create_does_not_remember_a_repository_that_won_the_init_race() {
    let path = Path::new("occupied");
    let error = oxbow_core::Error::Git("File exists".into());
    assert!(created(path, Err(error), |_| panic!("unexpected trust record")).is_err());
}

#[test]
fn a_blocked_first_commit_still_returns_and_remembers_the_created_repo() {
    use oxbow_core::Error;
    let path = Path::new("example");
    for err in [
        Error::SecretScan {
            reason: "invalid diff",
            code: None,
            retry_fix_expect: None,
        },
        Error::Changed("changed".into()),
    ] {
        let message = err.to_string();
        let mut remembered = false;
        let result = created(path, Err(err), |saved| remembered = saved == path).unwrap();
        assert!(remembered);
        assert!(result.secrets.is_empty() && !result.secrets_truncated);
        assert_eq!(result.secret_scan_error, Some(message));
    }
    assert!(created(path, Err(Error::Cancelled), |_| panic!()).is_err());
}
