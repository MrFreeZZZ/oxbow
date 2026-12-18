//! IDs cross IPC as strings. Timestamps are Unix seconds and durations are seconds.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Hash, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CiProvider {
    Github,
    Gitlab,
}

#[derive(Debug, Clone, Hash, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CiTarget {
    pub provider: CiProvider,
    pub host: String,
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_url: Option<String>,
    pub path: String,
    pub account: String,
    pub session: String,
}

#[derive(Debug, Clone, Hash, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunKey {
    pub target: CiTarget,
    pub id: String,
}

#[derive(Debug, Clone, Hash, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobKey {
    pub run: RunKey,
    pub attempt: Option<u32>,
    pub id: String,
}

#[derive(Debug, Clone, Copy, Hash, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CiStatus {
    Running,
    Queued,
    Passed,
    Failed,
    Canceled,
    Skipped,
    Manual,
    Waiting,
    Warning,
    Unknown,
}

#[derive(Debug, Clone, Copy, Hash, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CiError {
    SignedOut,
    Forbidden,
    Unavailable,
    NotFound,
    Offline,
    RateLimited,
    Unsupported,
    Stale,
    Canceled,
    UnknownOutcome,
}

#[derive(Debug, Clone, Copy, Hash, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CiRefType {
    Branch,
    Tag,
    Unknown,
}

#[derive(Debug, Clone, Copy, Hash, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CiAction {
    CancelRun,
    RerunFailed,
    RerunAll,
    RunAgain,
    RerunJob,
    CancelJob,
    PlayJob,
    PlayStage,
    Approve,
    Reject,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CiQuery {
    pub workflow_id: Option<String>,
    pub ref_name: Option<String>,
    pub source: Option<String>,
    pub sha: Option<String>,
    pub status: Option<CiStatus>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CiRateLimit {
    pub remaining: Option<u32>,
    pub reset_at: Option<i64>,
    pub retry_after: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CiPage<T> {
    pub items: Vec<T>,
    pub etag: Option<String>,
    pub unchanged: bool,
    pub next_cursor: Option<String>,
    pub complete: bool,
    pub rate_limit: Option<CiRateLimit>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CiSummary {
    pub running: Option<u32>,
    pub queued: bool,
    pub fresh: bool,
    pub complete: bool,
    pub rate_limit: Option<CiRateLimit>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CiWorkflow {
    pub id: String,
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSummary {
    pub key: RunKey,
    pub number: String,
    pub title: String,
    pub source: String,
    pub actor: Option<String>,
    pub workflow: Option<CiWorkflow>,
    pub attempt: Option<u32>,
    pub ref_name: String,
    pub ref_type: CiRefType,
    pub sha: String,
    pub created_at: Option<i64>,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
    pub duration: Option<u64>,
    pub status: CiStatus,
    pub raw_status: String,
    pub conclusion: Option<String>,
    pub reviews: Vec<String>,
    pub web_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CiStep {
    pub number: u32,
    pub name: String,
    pub status: CiStatus,
    pub raw_status: String,
    pub conclusion: Option<String>,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JobGate {
    #[default]
    Unknown,
    Ready,
    Waiting(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CiJob {
    #[serde(default)]
    pub gate: JobGate,
    #[serde(default)]
    pub deployment: Option<Deployment>,
    pub key: JobKey,
    pub name: String,
    pub stage: Option<String>,
    pub status: CiStatus,
    pub raw_status: String,
    pub conclusion: Option<String>,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
    pub duration: Option<u64>,
    pub web_url: Option<String>,
    pub allow_failure: bool,
    pub retried: bool,
    pub steps: Vec<CiStep>,
    pub actions: Vec<CiAction>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Deployment {
    pub id: String,
    pub environment: String,
    pub pending: u32,
    pub rejected: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunDetail {
    pub summary: RunSummary,
    pub jobs: Vec<CiJob>,
    pub stages: Option<Vec<String>>,
    pub jobs_complete: bool,
    pub reviews_complete: bool,
    pub actions: Vec<CiAction>,
}

pub fn github_status(status: &str, conclusion: Option<&str>) -> CiStatus {
    use CiStatus::*;
    match status {
        "in_progress" => Running,
        "queued" | "requested" | "pending" => Queued,
        "waiting" => Waiting,
        "completed" => match conclusion {
            Some("success") => Passed,
            Some("failure" | "timed_out" | "startup_failure") => Failed,
            Some("cancelled") => Canceled,
            Some("action_required") => Waiting,
            Some("neutral" | "skipped" | "stale") => Skipped,
            _ => Unknown,
        },
        _ => Unknown,
    }
}

pub fn gitlab_status(status: &str, allow_failure: bool) -> CiStatus {
    use CiStatus::*;
    match status {
        "running" => Running,
        "created" | "preparing" | "pending" | "scheduled" | "waiting_for_resource" => Queued,
        "success" => Passed,
        "failed" if allow_failure => Warning,
        "failed" => Failed,
        "canceled" => Canceled,
        "skipped" => Skipped,
        "manual" => Manual,
        "blocked" => Waiting,
        _ => Unknown,
    }
}

/// A manual job alone says nothing about whether the pipeline is blocked.
pub fn gitlab_pipeline_status(status: CiStatus, jobs: &[CiJob]) -> CiStatus {
    if status == CiStatus::Passed
        && jobs
            .iter()
            .any(|job| !job.retried && job.allow_failure && job.status == CiStatus::Warning)
    {
        CiStatus::Warning
    } else {
        status
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    const RUN: &str = include_str!("../../../../app/tests/fixtures/ciRun.json");

    fn summary() -> RunSummary {
        serde_json::from_str(RUN).unwrap()
    }

    #[test]
    fn run_matches_typescript_fixture() {
        let run = summary();
        assert_eq!(run.key.id, "9007199254740993");
        assert_eq!(run.status, github_status(&run.raw_status, run.conclusion.as_deref()));
        assert_eq!(
            serde_json::to_value(run).unwrap(),
            serde_json::from_str::<serde_json::Value>(RUN).unwrap()
        );
    }

    #[test]
    fn same_number_different_workflows() {
        let first = summary();
        let mut second = first.clone();
        second.key.id = "9007199254740992".into();
        second.workflow.as_mut().unwrap().id = "20".into();
        assert_eq!(first.number, second.number);
        assert_eq!(HashSet::from([first.key, second.key]).len(), 2);
    }

    fn job(id: &str) -> CiJob {
        CiJob {
            gate: JobGate::Unknown,
            deployment: None,
            key: JobKey {
                run: summary().key,
                attempt: Some(1),
                id: id.into(),
            },
            name: "Integration tests".into(),
            stage: None,
            status: CiStatus::Failed,
            raw_status: "completed".into(),
            conclusion: Some("failure".into()),
            started_at: Some(1750000077),
            finished_at: Some(1750000140),
            duration: Some(63),
            web_url: None,
            allow_failure: false,
            retried: false,
            steps: vec![],
            actions: vec![],
        }
    }

    #[test]
    fn matrix_names_repeat() {
        let first = job("101");
        let second = job("102");
        assert_eq!(first.name, second.name);
        let mut retry = first.key.clone();
        retry.attempt = Some(2);
        assert_eq!(HashSet::from([first.key, second.key, retry]).len(), 3);
    }

    #[test]
    fn only_a_current_allowed_failure_changes_a_successful_pipeline() {
        use CiStatus::*;
        let mut audit = job("103");
        audit.key.run.target.provider = CiProvider::Gitlab;
        audit.key.attempt = None;
        audit.allow_failure = true;
        audit.conclusion = None;
        let status = |job: &CiJob| gitlab_pipeline_status(Passed, std::slice::from_ref(job));
        audit.raw_status = "manual".into();
        audit.status = gitlab_status(&audit.raw_status, audit.allow_failure);
        assert_eq!(status(&audit), Passed);
        audit.raw_status = "failed".into();
        audit.status = gitlab_status(&audit.raw_status, audit.allow_failure);
        assert_eq!(status(&audit), Warning);
        assert_eq!(gitlab_pipeline_status(Failed, std::slice::from_ref(&audit)), Failed);
        audit.retried = true;
        assert_eq!(status(&audit), Passed);
    }

    #[test]
    fn github_status_and_conclusion() {
        use CiStatus::*;
        for (status, conclusion, expected) in [
            ("queued", None, Queued),
            ("pending", None, Queued),
            ("waiting", None, Waiting),
            ("in_progress", None, Running),
            ("completed", Some("success"), Passed),
            ("completed", Some("failure"), Failed),
            ("completed", Some("timed_out"), Failed),
            ("completed", Some("cancelled"), Canceled),
            ("completed", Some("action_required"), Waiting),
            ("completed", Some("neutral"), Skipped),
            ("completed", Some("stale"), Skipped),
            ("completed", Some("future"), Unknown),
            ("future", None, Unknown),
        ] {
            assert_eq!(github_status(status, conclusion), expected, "{status} {conclusion:?}");
        }
    }

    #[test]
    fn gitlab_keeps_manual_actions_separate_from_the_queue() {
        use CiStatus::*;
        for (status, expected) in [
            ("created", Queued),
            ("pending", Queued),
            ("running", Running),
            ("manual", Manual),
            ("blocked", Waiting),
            ("skipped", Skipped),
            ("canceled", Canceled),
            ("success", Passed),
            ("failed", Failed),
            ("future", Unknown),
        ] {
            assert_eq!(gitlab_status(status, false), expected, "{status}");
        }
        assert_eq!(gitlab_status("failed", true), Warning);
        assert_eq!(gitlab_status("success", true), Passed);
    }
}
