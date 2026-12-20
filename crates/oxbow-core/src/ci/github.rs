use super::{
    pages::{duration, id, opt, time},
    transport::{Client, Result},
    *,
};
use crate::pulls::text;
use serde_json::Value;

fn step(v: &Value) -> Result<CiStep> {
    let raw_status = text(v, "status");
    let conclusion = opt(v, "conclusion");
    Ok(CiStep {
        number: v["number"]
            .as_u64()
            .and_then(|n| n.try_into().ok())
            .ok_or(CiError::Unavailable)?,
        name: text(v, "name"),
        status: github_status(&raw_status, conclusion.as_deref()),
        raw_status,
        conclusion,
        started_at: time(v, "started_at"),
        finished_at: time(v, "completed_at"),
    })
}

fn job(run: &RunSummary, v: &Value) -> Result<CiJob> {
    if v["run_id"].is_number() && id(&v["run_id"])? != run.key.id {
        return Err(CiError::Stale);
    }
    let start = time(v, "started_at");
    let end = time(v, "completed_at");
    let raw_status = text(v, "status");
    let conclusion = opt(v, "conclusion");
    let status = github_status(&raw_status, conclusion.as_deref());
    let steps = v["steps"]
        .as_array()
        .into_iter()
        .flatten()
        .map(step)
        .collect::<Result<_>>()?;
    Ok(CiJob {
        gate: JobGate::Unknown,
        deployment: None,
        key: JobKey {
            run: run.key.clone(),
            attempt: run.attempt,
            id: id(&v["id"])?,
        },
        name: text(v, "name"),
        stage: None,
        status,
        raw_status,
        conclusion,
        started_at: start,
        finished_at: end,
        duration: duration(start, end),
        web_url: opt(v, "html_url"),
        allow_failure: false,
        retried: false,
        steps,
        actions: if matches!(status, CiStatus::Failed | CiStatus::Canceled) {
            vec![CiAction::RerunJob]
        } else {
            vec![]
        },
    })
}

impl Client {
    pub(super) fn github_run(&self, v: &Value) -> Result<RunSummary> {
        if v["repository"]["id"].is_number() && id(&v["repository"]["id"])? != self.target.project_id {
            return Err(CiError::Stale);
        }
        let key = RunKey {
            target: self.target.clone(),
            id: id(&v["id"])?,
        };
        let raw_status = text(v, "status");
        let conclusion = opt(v, "conclusion");
        let status = github_status(&raw_status, conclusion.as_deref());
        let started_at = time(v, "run_started_at");
        let finished_at = if raw_status == "completed" {
            time(v, "updated_at")
        } else {
            None
        };
        let reviews = v["pull_requests"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|pr| pr["base"]["repo"]["id"] == v["repository"]["id"] || pr["base"]["repo"].is_null())
            .filter_map(|pr| id(&pr["number"]).ok())
            .collect::<Vec<_>>();
        let source = text(v, "event");
        let ref_name = text(v, "head_branch");
        let ref_type = if !reviews.is_empty() || source == "pull_request" {
            CiRefType::Branch
        } else {
            CiRefType::Unknown
        };
        let name = text(v, "name");
        let workflow = id(&v["workflow_id"]).ok().map(|id| CiWorkflow {
            id,
            name: name.clone(),
            path: text(v, "path"),
        });
        Ok(RunSummary {
            key,
            number: id(&v["run_number"])?,
            title: opt(v, "display_title").unwrap_or(name),
            source,
            actor: opt(&v["actor"], "login"),
            workflow,
            attempt: v["run_attempt"].as_u64().and_then(|n| n.try_into().ok()),
            ref_name,
            ref_type,
            sha: text(v, "head_sha"),
            created_at: time(v, "created_at"),
            started_at,
            finished_at,
            duration: duration(started_at, finished_at),
            status,
            raw_status,
            conclusion,
            reviews,
            web_url: opt(v, "html_url"),
        })
    }

    pub(super) fn github_detail(&self, id: &str, attempt: Option<u32>) -> Result<RunDetail> {
        let run = format!("/actions/runs/{id}");
        let path = match attempt {
            Some(0) => return Err(CiError::Stale),
            Some(n) => format!("{run}/attempts/{n}"),
            None => run.clone(),
        };
        let row = self.get(&path)?.data;
        let summary = self.github_run(&row)?;
        let jobs_path = match summary.attempt {
            Some(n) => format!("{run}/attempts/{n}/jobs"),
            None => format!("{run}/jobs"),
        };
        let mut jobs = self
            .collect_pages(&jobs_path, "jobs")?
            .iter()
            .map(|v| job(&summary, v))
            .collect::<Result<Vec<_>>>()?;
        let actions = if attempt.is_some() {
            for j in &mut jobs {
                j.actions.clear()
            }
            Vec::new()
        } else {
            use CiAction::*;
            match summary.status {
                CiStatus::Running | CiStatus::Queued => vec![CancelRun],
                CiStatus::Failed => vec![RerunFailed, RerunAll],
                CiStatus::Passed | CiStatus::Canceled => vec![RerunAll],
                _ => vec![],
            }
        };
        Ok(RunDetail {
            summary,
            jobs,
            stages: None,
            jobs_complete: true,
            reviews_complete: row["pull_requests"].is_array(),
            actions,
        })
    }
}
