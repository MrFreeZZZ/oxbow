//! Resolve each CI operation against the tab, remotes and saved account at execution time.
use crate::{
    accounts, gitlab_accounts,
    session::{RepoRequest, Session, current},
};
use oxbow_core::ci::{
    transport::{Client, Result, valid_path},
    *,
};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

fn binding(tab: &str, repo: &std::path::Path, item: &str) -> String {
    let mut hash = Sha256::new();
    for bytes in [tab.as_bytes(), repo.as_os_str().as_encoded_bytes(), item.as_bytes()] {
        hash.update(bytes);
        hash.update([0]);
    }
    digest_hex(hash)
}

fn digest_hex(hash: Sha256) -> String {
    use std::fmt::Write;
    let mut digest = String::with_capacity(64);
    for byte in hash.finalize() {
        let _ = write!(digest, "{byte:02x}");
    }
    digest
}

fn discover(app: &AppHandle, window: &RepoRequest) -> Result<Vec<CiTarget>> {
    let repo = current(&app.state::<Session>(), window).map_err(|_| CiError::Stale)?;
    if oxbow_core::trust::is_restricted(repo.workdir())
        || !crate::trusted::check(app, &repo).map_err(|_| CiError::Forbidden)?.1
    {
        return Err(CiError::Forbidden);
    }
    let tab = window.turn_key();
    let mut targets = Vec::new();
    let gh = accounts::saved(app);
    let mut add = |provider, host: String, path: String, web_url: String, account: &str, item: &str| {
        if !valid_path(&path)
            || targets
                .iter()
                .any(|t: &CiTarget| t.provider == provider && t.host == host && t.path == path)
        {
            return;
        }
        targets.push(CiTarget {
            provider,
            host,
            project_id: path.clone(),
            web_url: Some(web_url),
            path,
            account: account.to_owned(),
            session: binding(&tab, repo.workdir(), item),
        });
    };
    for project in repo.github_projects() {
        add(
            CiProvider::Github,
            "github.com".into(),
            project.full_name(),
            format!("https://github.com/{}", project.full_name()),
            gh.as_ref().map_or("", |g| &g.login),
            gh.as_ref().and_then(|g| g.item.as_deref()).unwrap_or_default(),
        );
    }
    let accounts = gitlab_accounts::saved(app);
    let servers: Vec<_> = accounts.iter().map(|a| a.server()).collect();
    for project in repo.gitlab_projects(&servers) {
        let account = accounts
            .iter()
            .find(|a| a.host == project.host && format!("{}/{}", a.web, project.path) == project.web_url);
        add(
            CiProvider::Gitlab,
            project.host,
            project.path,
            project.web_url,
            account.map_or("", |a| &a.username),
            account.map_or("", |a| &a.item),
        );
    }
    Ok(targets)
}

fn require_target(targets: &[CiTarget], target: &CiTarget) -> Result<()> {
    let mut local = target.clone();
    if local.project_id != local.path {
        transport::numeric(&local.project_id)?;
        local.project_id = local.path.clone();
    }
    if !targets.contains(&local) {
        return Err(CiError::Stale);
    }
    if target.account.is_empty() {
        return Err(CiError::SignedOut);
    }
    Ok(())
}

#[tauri::command]
pub async fn ci_targets(window: RepoRequest) -> Result<Vec<CiTarget>> {
    tauri::async_runtime::spawn_blocking(move || discover(window.app_handle(), &window))
        .await
        .map_err(|_| CiError::Unavailable)?
}

async fn with_client<T: Send + 'static>(
    window: RepoRequest,
    target: CiTarget,
    lane: &'static str,
    work: impl FnOnce(&Client) -> Result<T> + Send + 'static,
) -> Result<T> {
    let app = window.app_handle().clone();
    let stop = app.state::<Session>().lane(&window, Some(format!("ci-{lane}")));
    tauri::async_runtime::spawn_blocking(move || {
        require_target(&discover(&app, &window)?, &target)?;
        let (web, token) = match target.provider {
            CiProvider::Github => (
                "https://github.com".to_owned(),
                app.state::<accounts::Accounts>().token(&app),
            ),
            CiProvider::Gitlab => {
                let account = gitlab_accounts::saved(&app)
                    .into_iter()
                    .find(|a| a.host == target.host && a.username == target.account)
                    .ok_or(CiError::SignedOut)?;
                let token = app.state::<gitlab_accounts::GitLabTokens>().token(&account);
                (account.web, token)
            }
        };
        let mut client = Client::new(target, &web, token.ok_or(CiError::SignedOut)?, stop)?;
        require_target(&discover(&app, &window)?, &client.target)?;
        if matches!(lane, "action" | "download") {
            let expected = client.target.clone();
            client.guard_writes(move || require_target(&discover(&app, &window)?, &expected));
            return work(&client);
        }
        let value = work(&client)?;
        require_target(&discover(&app, &window)?, &client.target)?;
        Ok(value)
    })
    .await
    .map_err(|_| CiError::Unavailable)?
}

#[tauri::command]
pub async fn ci_refs(window: RepoRequest, target: CiTarget) -> Result<Vec<CiRef>> {
    with_client(window, target, "refs", Client::refs).await
}

#[tauri::command]
pub async fn ci_workflow_inputs(
    window: RepoRequest,
    target: CiTarget,
    workflow: String,
    reference: CiRef,
) -> Result<Vec<WorkflowInput>> {
    with_client(window, target, "inputs", move |client| {
        client.workflow_inputs(&workflow, &reference)
    })
    .await
}

#[tauri::command]
pub async fn ci_execute(window: RepoRequest, target: CiTarget, intent: CiIntent) -> Result<CiOutcome> {
    use std::{
        collections::HashSet,
        sync::{LazyLock, Mutex},
    };
    static BUSY: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);
    struct Pending(String);
    impl Drop for Pending {
        fn drop(&mut self) {
            BUSY.lock().unwrap().remove(&self.0);
        }
    }
    let key = format!("{}/{}", target.host, target.path).to_lowercase();
    if !BUSY.lock().unwrap().insert(key.clone()) {
        return Err(CiError::Stale);
    }
    let pending = Pending(key);
    with_client(window, target, "action", move |client| {
        let _pending = pending;
        client.execute(intent)
    })
    .await
}

#[tauri::command]
pub async fn ci_resolve(window: RepoRequest, target: CiTarget) -> Result<String> {
    with_client(window, target, "resolve", Client::project_id).await
}

#[tauri::command]
pub async fn ci_related(
    window: RepoRequest,
    target: CiTarget,
    sha: String,
    review: Option<String>,
) -> Result<Vec<RunSummary>> {
    with_client(window, target, "related", move |client| client.related(sha, review)).await
}

#[tauri::command]
pub async fn ci_summary(window: RepoRequest, target: CiTarget) -> Result<CiSummary> {
    with_client(window, target, "summary", Client::summary).await
}

#[tauri::command]
pub async fn ci_runs(
    window: RepoRequest,
    target: CiTarget,
    query: CiQuery,
    cursor: Option<String>,
    etag: Option<String>,
) -> Result<CiPage<RunSummary>> {
    with_client(window, target, "runs", move |client| {
        client.runs_if_changed(&query, cursor.as_deref(), etag.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn ci_detail(window: RepoRequest, key: RunKey, attempt: Option<u32>) -> Result<RunDetail> {
    with_client(window, key.target, "detail", move |client| {
        client.detail(&key.id, attempt)
    })
    .await
}

#[tauri::command]
pub async fn ci_previous_jobs(window: RepoRequest, key: RunKey) -> Result<Vec<CiJob>> {
    with_client(window, key.target.clone(), "previous-jobs", move |client| {
        client.previous_jobs(&key)
    })
    .await
}

#[tauri::command]
pub async fn ci_stage_jobs(window: RepoRequest, key: RunKey) -> Result<Vec<CiJob>> {
    with_client(window, key.target, "stage-jobs", move |client| {
        client.stage_jobs(&key.id)
    })
    .await
}

#[tauri::command]
pub async fn ci_workflows(window: RepoRequest, target: CiTarget) -> Result<Vec<CiWorkflow>> {
    with_client(window, target, "workflows", Client::workflows).await
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct LogCursor {
    bytes: usize,
    version: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogDelivery {
    cursor: LogCursor,
    append: bool,
    chunks: usize,
    skipped_lines: usize,
    truncated: bool,
}

// A trace endpoint can return the whole file even for an unchanged job. Verify the
// exact UTF-8 prefix before reusing it. No log or per-tab cache lives in the bridge.
fn log_delta(key: &JobKey, log: &LogWindow, prior: Option<LogCursor>) -> Result<(usize, LogCursor)> {
    let mut hash = Sha256::new();
    hash.update(serde_json::to_vec(key).map_err(|_| CiError::Unavailable)?);
    hash.update(log.skipped_lines.to_le_bytes());
    hash.update([u8::from(log.truncated)]);
    let mut start = 0;
    let mut hashed = 0;
    if let Some(cursor) = prior
        && let Some(prefix) = log.text.get(..cursor.bytes)
    {
        hash.update(prefix.as_bytes());
        hashed = cursor.bytes;
        if digest_hex(hash.clone()) == cursor.version {
            start = hashed;
        }
    }
    hash.update(&log.text.as_bytes()[hashed..]);
    Ok((
        start,
        LogCursor {
            bytes: log.text.len(),
            version: digest_hex(hash),
        },
    ))
}

#[tauri::command]
pub async fn ci_log(
    window: RepoRequest,
    key: JobKey,
    cursor: Option<LogCursor>,
    on_chunk: tauri::ipc::Channel<String>,
) -> Result<LogDelivery> {
    let (log, start, cursor) = with_client(window, key.run.target.clone(), "log", move |client| {
        let log = client.log(&key)?;
        let (start, cursor) = log_delta(&key, &log, cursor)?;
        Ok((log, start, cursor))
    })
    .await?;
    let mut remaining = &log.text[start..];
    let mut chunks = 0;
    while !remaining.is_empty() {
        let length = remaining.floor_char_boundary(512 * 1024);
        on_chunk
            .send(remaining[..length].to_owned())
            .map_err(|_| CiError::Canceled)?;
        remaining = &remaining[length..];
        chunks += 1;
    }
    Ok(LogDelivery {
        cursor,
        append: start > 0,
        chunks,
        skipped_lines: log.skipped_lines,
        truncated: log.truncated,
    })
}

#[tauri::command]
pub async fn ci_artifacts(window: RepoRequest, key: RunKey, attempt: Option<u32>) -> Result<Vec<Artifact>> {
    with_client(window, key.target, "artifacts", move |client| {
        client.artifacts(&key.id, attempt)
    })
    .await
}

#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CiFileRef {
    Log { key: JobKey },
    Artifact { key: RunKey, id: String, name: String },
}

fn safe_name(name: &str) -> String {
    let value: String = name
        .chars()
        .filter(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | ' ' | '.'))
        .take(110)
        .collect();
    let trimmed = value.trim_matches([' ', '.']);
    if trimmed.is_empty() {
        "artifact.zip".into()
    } else if !trimmed.ends_with(".zip") {
        format!("{trimmed}.zip")
    } else {
        trimmed.to_owned()
    }
}

#[tauri::command]
pub async fn save_ci_file(window: RepoRequest, source: CiFileRef) -> Result<bool> {
    use tauri_plugin_dialog::DialogExt;
    let app = window.app_handle().clone();
    let (target, name) = match &source {
        CiFileRef::Log { key } => (
            key.run.target.clone(),
            format!("job-{}.log", transport::numeric(&key.id)?),
        ),
        CiFileRef::Artifact { key, name, .. } => (key.target.clone(), safe_name(name)),
    };
    require_target(&discover(&app, &window)?, &target)?;
    let choice =
        tauri::async_runtime::spawn_blocking(move || app.dialog().file().set_file_name(name).blocking_save_file())
            .await
            .map_err(|_| CiError::Unavailable)?;
    let Some(choice) = choice else { return Ok(false) };
    let to = choice.into_path().map_err(|_| CiError::Unavailable)?;
    with_client(window, target, "download", move |client| {
        match source {
            CiFileRef::Log { key } => client.save_log(&key, &to)?,
            CiFileRef::Artifact { key, id, .. } => client.save_artifact(&key.id, &id, &to)?,
        }
        Ok(true)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filename_traversal() {
        assert_eq!(safe_name("../../build.zip"), "build.zip");
        assert_eq!(safe_name("../"), "artifact.zip");
        assert_eq!(safe_name("App.exe"), "App.exe.zip");
    }
    fn target() -> CiTarget {
        CiTarget {
            provider: CiProvider::Github,
            host: "github.com".into(),
            project_id: "a/b".into(),
            web_url: None,
            path: "a/b".into(),
            account: "sam".into(),
            session: "1".into(),
        }
    }
    #[test]
    fn unchanged_log_sends_nothing_and_only_a_verified_prefix_can_append() {
        let mut key = JobKey {
            run: RunKey {
                target: target(),
                id: "7".into(),
            },
            attempt: Some(1),
            id: "8".into(),
        };
        let mut log = LogWindow {
            text: "start🧪".into(),
            skipped_lines: 0,
            truncated: false,
        };
        let (start, cursor) = log_delta(&key, &log, None).unwrap();
        assert_eq!(start, 0);
        let (start, cursor) = log_delta(&key, &log, Some(cursor)).unwrap();
        assert_eq!(start, log.text.len());
        log.text.push_str(" end");
        let (start, cursor) = log_delta(&key, &log, Some(cursor)).unwrap();
        assert_eq!(&log.text[start..], " end");
        log.text.replace_range(..5, "again");
        let (start, cursor) = log_delta(&key, &log, Some(cursor)).unwrap();
        assert_eq!(start, 0);
        log.skipped_lines = 40;
        log.truncated = true;
        let (start, cursor) = log_delta(&key, &log, Some(cursor)).unwrap();
        assert_eq!(start, 0);
        key.attempt = Some(2);
        let (start, cursor) = log_delta(&key, &log, Some(cursor)).unwrap();
        assert_eq!(start, 0);
        log.text.clear();
        assert_eq!(log_delta(&key, &log, Some(cursor)).unwrap().0, 0);
    }

    #[test]
    fn switched_account_drops_response() {
        let a = target();
        let mut b = a.clone();
        b.account = "other".into();
        assert_eq!(require_target(&[b], &a), Err(CiError::Stale));
        assert_ne!(
            binding("1", "/test".as_ref(), "sam#1"),
            binding("1", "/test".as_ref(), "sam#2")
        );
    }
    #[test]
    fn ambiguous_remote_no_post() {
        let mut b = target();
        b.path = "other/repo".into();
        assert_eq!(require_target(&[b], &target()), Err(CiError::Stale));
        assert_eq!(require_target(&[], &target()), Err(CiError::Stale));
    }
}
