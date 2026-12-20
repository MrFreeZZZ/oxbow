use super::{
    pages::{duration, id, opt, time},
    transport::{Client, Result},
    *,
};
use crate::pulls::text;
use serde_json::Value;

pub(super) fn job(run: &RunKey, v: &Value) -> Result<CiJob> {
    if v["pipeline"]["id"].is_number() && id(&v["pipeline"]["id"])? != run.id {
        return Err(CiError::Stale);
    }
    let start = time(v, "started_at");
    let end = time(v, "finished_at");
    let raw_status = text(v, "status");
    let allow_failure = v["allow_failure"].as_bool().unwrap_or(false);
    let status = gitlab_status(&raw_status, allow_failure);
    let actions = match status {
        CiStatus::Manual => vec![CiAction::PlayJob],
        CiStatus::Running => vec![CiAction::CancelJob],
        CiStatus::Failed | CiStatus::Canceled | CiStatus::Warning => vec![CiAction::RerunJob],
        _ => vec![],
    };
    Ok(CiJob {
        gate: JobGate::Unknown,
        deployment: None,
        key: JobKey {
            run: run.clone(),
            attempt: None,
            id: id(&v["id"])?,
        },
        name: text(v, "name"),
        stage: opt(v, "stage"),
        status,
        raw_status,
        conclusion: opt(v, "failure_reason"),
        started_at: start,
        finished_at: end,
        duration: v["duration"]
            .as_f64()
            .map(|n| n as u64)
            .or_else(|| duration(start, end)),
        web_url: opt(v, "web_url"),
        allow_failure,
        retried: false,
        steps: vec![],
        actions,
    })
}

impl Client {
    pub fn previous_jobs(&self, key: &RunKey) -> Result<Vec<CiJob>> {
        if !self.lab() || key.target != self.target {
            return Err(CiError::Stale);
        }
        let run = transport::numeric(&key.id)?;
        // Read history first. A retry between the two requests must not mark a new job as old.
        let all = self.collect_pages(&format!("/pipelines/{run}/jobs?include_retried=true"), "")?;
        let current = self.stage_jobs(run)?;
        let mut previous = Vec::new();
        for row in &all {
            let mut item = job(key, row)?;
            if !current.iter().any(|j| j.key.id == item.key.id) {
                item.actions.clear();
                item.retried = true;
                previous.push(item);
            }
        }
        Ok(previous)
    }

    pub fn stage_jobs(&self, run_id: &str) -> Result<Vec<CiJob>> {
        if !self.lab() {
            return Err(CiError::Unsupported);
        }
        let key = RunKey {
            target: self.target.clone(),
            id: transport::numeric(run_id)?.to_owned(),
        };
        let data = self.collect_pages(&format!("/pipelines/{run_id}/jobs?include_retried=false"), "")?;
        let mut jobs = data.iter().map(|v| job(&key, v)).collect::<Result<Vec<_>>>()?;
        jobs.sort_by_key(|j| j.key.id.parse::<u64>().unwrap_or_default());
        Ok(jobs)
    }

    pub(super) fn gitlab_run(&self, v: &Value) -> Result<RunSummary> {
        if v["project_id"].is_number() && id(&v["project_id"])? != self.target.project_id {
            return Err(CiError::Stale);
        }
        let number = id(&v["id"])?;
        let key = RunKey {
            target: self.target.clone(),
            id: number.clone(),
        };
        let raw_status = text(v, "status");
        let status = gitlab_status(&raw_status, false);
        let started_at = time(v, "started_at");
        let finished_at = time(v, "finished_at");
        let source = text(v, "source");
        let ref_name = text(v, "ref");
        let ref_type = match v["tag"].as_bool() {
            Some(true) => CiRefType::Tag,
            Some(false) => CiRefType::Branch,
            None => CiRefType::Unknown,
        };
        let title = opt(v, "name")
            .or_else(|| opt(&v["commit"], "title"))
            .unwrap_or_else(|| format!("Pipeline #{number}"));
        Ok(RunSummary {
            key,
            number,
            title,
            source,
            actor: opt(&v["user"], "username"),
            workflow: None,
            attempt: None,
            ref_name,
            ref_type,
            sha: text(v, "sha"),
            created_at: time(v, "created_at"),
            started_at,
            finished_at,
            duration: v["duration"]
                .as_f64()
                .map(|n| n as u64)
                .or_else(|| duration(started_at, finished_at)),
            status,
            raw_status,
            conclusion: None,
            reviews: Vec::new(),
            web_url: opt(v, "web_url"),
        })
    }

    fn pipeline_reviews(&self, summary: &RunSummary, project_id: &Value) -> Result<Vec<String>> {
        let sha = &summary.sha;
        if sha.len() < 7 || !sha.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(CiError::Unavailable);
        }
        if !project_id.is_number() {
            return Err(CiError::Unavailable);
        }
        let candidates = self.collect_pages(&format!("/repository/commits/{sha}/merge_requests"), "")?;
        if candidates.len() > 10 {
            return Err(CiError::Unavailable);
        }
        let mut reviews = Vec::new();
        for candidate in candidates.iter().filter(|v| v["target_project_id"] == *project_id) {
            let number = id(&candidate["iid"])?;
            let runs = self.collect_pages(&format!("/merge_requests/{number}/pipelines"), "")?;
            if runs.iter().any(|r| {
                (r["project_id"] == *project_id || r["project_id"].is_null() && r["sha"] == summary.sha)
                    && id(&r["id"]).as_ref() == Ok(&summary.key.id)
            }) {
                reviews.push(number);
            }
        }
        Ok(reviews)
    }

    pub(super) fn gitlab_detail(&self, run_id: &str) -> Result<RunDetail> {
        let path = format!("/pipelines/{run_id}");
        let pipeline = self.get(&path)?.data;
        let mut summary = self.gitlab_run(&pipeline)?;
        let data = self.collect_pages(&format!("{path}/jobs?include_retried=false"), "")?;
        let mut jobs = data.iter().map(|v| job(&summary.key, v)).collect::<Result<Vec<_>>>()?;
        if let Some(first) = data.first() {
            if summary.title == format!("Pipeline #{run_id}")
                && let Some(title) = opt(&first["commit"], "title")
            {
                summary.title = title;
            }
            if summary.actor.is_none() {
                summary.actor = opt(&first["user"], "username");
            }
        }
        let reviews_complete = if summary.source == "merge_request_event" {
            match self.pipeline_reviews(&summary, &pipeline["project_id"]) {
                Ok(reviews) => {
                    summary.reviews = reviews;
                    true
                }
                Err(CiError::Canceled) => return Err(CiError::Canceled),
                Err(_) => false,
            }
        } else {
            true
        };
        summary.status = gitlab_pipeline_status(summary.status, &jobs);
        let actions = match summary.status {
            CiStatus::Running | CiStatus::Queued => vec![CiAction::CancelRun],
            CiStatus::Failed => vec![CiAction::RerunFailed],
            CiStatus::Canceled | CiStatus::Passed | CiStatus::Warning => vec![CiAction::RunAgain],
            _ => vec![],
        };
        // GitLab lists newest job IDs first. Display creation order without inferring dependencies.
        jobs.sort_by_key(|j| j.key.id.parse::<u64>().unwrap_or_default());
        let mut detail = RunDetail {
            summary,
            jobs,
            stages: None,
            jobs_complete: true,
            reviews_complete,
            actions,
        };
        self.add_deployments(&mut detail, pipeline["created_at"].as_str())?;
        if detail.jobs.iter().any(|j| {
            j.actions
                .iter()
                .any(|a| matches!(a, CiAction::PlayJob | CiAction::Approve | CiAction::Reject))
        }) {
            // Keep the detail readable when GraphQL is unavailable. Unknown gates cannot authorize a POST.
            if let Err(CiError::Canceled) = self.job_gates(&pipeline, &mut detail) {
                return Err(CiError::Canceled);
            }
        }
        Ok(detail)
    }
}
