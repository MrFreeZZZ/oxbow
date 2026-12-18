//! Typed commands only. Never print an intent, POST body, workflow input or variable.
use super::{
    pages::{id, opt},
    transport::{Client, Result, check_status, numeric},
    *,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum CiIntent {
    Start {
        reference: CiRef,
        workflow: Option<String>,
        fields: BTreeMap<String, String>,
    },
    Run {
        run: String,
        sha: String,
        attempt: Option<u32>,
        action: CiAction,
        reference: Option<CiRef>,
    },
    Job {
        run: String,
        sha: String,
        attempt: Option<u32>,
        job: String,
        status: CiStatus,
        action: CiAction,
        fields: BTreeMap<String, String>,
    },
    Stage {
        run: String,
        sha: String,
        stage: String,
        jobs: Vec<String>,
        fields: BTreeMap<String, String>,
    },
    Deployment {
        run: String,
        sha: String,
        job: String,
        deployment: String,
        environment: String,
        approve: bool,
        play: bool,
        comment: String,
    },
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CiOutcome {
    pub run: Option<String>,
    pub job: Option<String>,
    pub started: Vec<String>,
    pub stopped: Option<String>,
    pub approved_only: bool,
    pub uncertain: bool,
}

fn variables(input: &BTreeMap<String, String>) -> Result<Vec<Value>> {
    if input.len() > 100
        || input.iter().any(|(k, v)| {
            k.is_empty()
                || k.len() > 255
                || !k.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
                || v.len() > 65536
        })
    {
        return Err(CiError::Unsupported);
    }
    Ok(input
        .iter()
        .map(|(key, value)| json!({"key":key,"value":value}))
        .collect())
}

fn current(detail: &RunDetail, sha: &str, attempt: Option<u32>) -> Result<()> {
    if detail.summary.sha != sha || sha.is_empty() || detail.summary.attempt != attempt || !detail.jobs_complete {
        return Err(CiError::Stale);
    }
    Ok(())
}

fn eligible<'a>(detail: &'a RunDetail, job_id: &str, action: CiAction) -> Result<&'a CiJob> {
    let job = detail.jobs.iter().find(|j| j.key.id == job_id).ok_or(CiError::Stale)?;
    if !job.actions.contains(&action)
        || job.retried
        || (matches!(action, CiAction::PlayJob | CiAction::Approve | CiAction::Reject) && job.gate != JobGate::Ready)
        || (job.deployment.as_ref().is_some_and(|d| d.pending > 0 || d.rejected)
            && !matches!(action, CiAction::Approve | CiAction::Reject))
    {
        return Err(CiError::Stale);
    }
    Ok(job)
}

impl Client {
    fn post(&self, path: &str, data: Value) -> Result<Value> {
        let mut reply = self.send(path, Some(&data))?;
        check_status(&reply, true)?;
        let bytes = reply
            .body_mut()
            .with_config()
            .limit(2 * 1024 * 1024)
            .read_to_vec()
            .map_err(|_| CiError::UnknownOutcome)?;
        if bytes.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&bytes).map_err(|_| CiError::UnknownOutcome)
    }
    fn start(&self, reference: &CiRef, workflow: Option<&str>, fields: &BTreeMap<String, String>) -> Result<CiOutcome> {
        let mut result = CiOutcome::default();
        if self.lab() {
            if workflow.is_some() {
                return Err(CiError::Stale);
            }
            self.check_ref(reference)?;
            let response = self.post(
                "/pipeline",
                json!({"ref":reference.name,"variables":variables(fields)?}),
            )?;
            result.run = Some(id(&response["id"]).map_err(|_| CiError::UnknownOutcome)?);
        } else {
            let workflow = numeric(workflow.ok_or(CiError::Stale)?)?;
            let inputs = self.workflow_inputs(workflow, reference)?;
            workflow_inputs::validate(&inputs, fields)?;
            self.check_ref(reference)?;
            let response = self.post(
                &format!("/actions/workflows/{workflow}/dispatches"),
                json!({"ref":reference.name,"inputs":fields,"return_run_details":true}),
            )?;
            result.run = id(&response["workflow_run_id"])
                .or_else(|_| id(&response["run_id"]))
                .ok();
        }
        Ok(result)
    }

    fn play(&self, job: &str, fields: &BTreeMap<String, String>) -> Result<()> {
        if !self.lab() {
            return Err(CiError::Unsupported);
        }
        self.post(
            &format!("/jobs/{}/play", numeric(job)?),
            json!({"job_variables_attributes":variables(fields)?}),
        )?;
        Ok(())
    }

    fn stage(
        &self,
        detail: &RunDetail,
        name: &str,
        jobs: &[String],
        fields: &BTreeMap<String, String>,
    ) -> Result<CiOutcome> {
        let expected: HashSet<_> = detail
            .jobs
            .iter()
            .filter(|j| j.stage.as_deref() == Some(name) && j.actions.contains(&CiAction::PlayJob))
            .map(|j| &j.key.id)
            .collect();
        if !self.lab()
            || jobs.is_empty()
            || jobs.len() != expected.len()
            || jobs.iter().collect::<HashSet<_>>() != expected
        {
            return Err(CiError::Stale);
        }
        for job in jobs {
            eligible(detail, job, CiAction::PlayJob)?;
        }
        let run = &detail.summary.key.id;
        let mut outcome = CiOutcome {
            run: Some(run.clone()),
            ..Default::default()
        };
        for (i, key) in jobs.iter().enumerate() {
            let step = || {
                if i != 0 {
                    let fresh = self.detail(run, None)?;
                    current(&fresh, &detail.summary.sha, None)?;
                    let job = eligible(&fresh, key, CiAction::PlayJob)?;
                    if job.stage.as_deref() != Some(name) {
                        return Err(CiError::Stale);
                    }
                }
                self.play(key, fields)
            };
            if let Err(error) = step() {
                if i == 0 {
                    return Err(error);
                }
                outcome.stopped = Some(key.clone());
                outcome.uncertain = error == CiError::UnknownOutcome;
                break;
            }
            outcome.started.push(key.clone());
        }
        Ok(outcome)
    }

    pub fn project_id(&self) -> Result<String> {
        let project = self.get("")?.data;
        let canonical =
            opt(&project, if self.lab() { "path_with_namespace" } else { "full_name" }).ok_or(CiError::Stale)?;
        if !canonical.eq_ignore_ascii_case(&self.target.path) {
            return Err(CiError::Stale);
        }
        id(&project["id"])
    }

    pub fn execute(&self, intent: CiIntent) -> Result<CiOutcome> {
        use CiAction::*;
        // A repository can be deleted and recreated under the same name.
        if self.project_id()? != self.target.project_id {
            return Err(CiError::Stale);
        }
        let (run, sha, attempt) = match &intent {
            CiIntent::Start {
                reference,
                workflow,
                fields,
            } => return self.start(reference, workflow.as_deref(), fields),
            CiIntent::Run { run, sha, attempt, .. } | CiIntent::Job { run, sha, attempt, .. } => (run, sha, *attempt),
            CiIntent::Stage { run, sha, .. } | CiIntent::Deployment { run, sha, .. } => (run, sha, None),
        };
        let run = numeric(run)?;
        let detail = self.detail(run, None)?;
        current(&detail, sha, attempt)?;
        let mut result = CiOutcome {
            run: Some(run.into()),
            ..Default::default()
        };
        match &intent {
            CiIntent::Start { .. } => unreachable!(),
            CiIntent::Run { action, reference, .. } => {
                if !detail.actions.contains(action) {
                    return Err(CiError::Stale);
                }
                let path = match (self.lab(), action) {
                    (true, CancelRun) => format!("/pipelines/{run}/cancel"),
                    (true, RerunFailed) => format!("/pipelines/{run}/retry"),
                    (true, RunAgain) => {
                        let reference = reference.as_ref().ok_or(CiError::Stale)?;
                        if reference.name != detail.summary.ref_name
                            || (detail.summary.ref_type != CiRefType::Unknown
                                && detail.summary.ref_type != reference.kind)
                        {
                            return Err(CiError::Stale);
                        }
                        return self.start(reference, None, &BTreeMap::new());
                    }
                    (false, CancelRun) => format!("/actions/runs/{run}/cancel"),
                    (false, RerunFailed) => format!("/actions/runs/{run}/rerun-failed-jobs"),
                    (false, RerunAll) => format!("/actions/runs/{run}/rerun"),
                    _ => return Err(CiError::Unsupported),
                };
                self.post(&path, json!({}))?;
            }
            CiIntent::Job {
                job,
                status,
                action,
                fields,
                ..
            } => {
                let job = numeric(job)?;
                let valid = eligible(&detail, job, *action)?;
                if valid.status != *status {
                    return Err(CiError::Stale);
                }
                let answer = match (self.lab(), action) {
                    (true, PlayJob) => {
                        self.play(job, fields)?;
                        Value::Null
                    }
                    (true, CancelJob) => self.post(&format!("/jobs/{job}/cancel"), json!({}))?,
                    (true, RerunJob) => self.post(&format!("/jobs/{job}/retry"), json!({}))?,
                    (false, RerunJob) => self.post(&format!("/actions/jobs/{job}/rerun"), json!({}))?,
                    _ => return Err(CiError::Unsupported),
                };
                result.job = id(&answer["id"]).ok().or_else(|| Some(job.into()));
            }
            CiIntent::Stage {
                stage, jobs, fields, ..
            } => return self.stage(&detail, stage, jobs, fields),
            CiIntent::Deployment {
                job,
                deployment,
                environment,
                approve,
                play,
                comment,
                ..
            } => {
                if !self.lab() || (!approve && *play) || comment.len() > 4096 {
                    return Err(CiError::Unsupported);
                }
                let job = numeric(job)?;
                let info = eligible(&detail, job, if *approve { Approve } else { Reject })?
                    .deployment
                    .as_ref()
                    .ok_or(CiError::Stale)?;
                if info.id != *deployment || info.environment != *environment || info.rejected || info.pending == 0 {
                    return Err(CiError::Stale);
                }
                let path = format!("/deployments/{}/approval", numeric(deployment)?);
                self.post(
                    &path,
                    json!({"status":if *approve{"approved"}else{"rejected"},"comment":comment}),
                )?;
                result.job = Some(job.into());
                if *play {
                    let start = || {
                        let fresh = self.detail(run, None)?;
                        current(&fresh, sha, None)?;
                        let current = eligible(&fresh, job, PlayJob)?;
                        if current
                            .deployment
                            .as_ref()
                            .is_none_or(|d| d.id != *deployment || d.environment != *environment)
                        {
                            return Err(CiError::Stale);
                        }
                        let info = self.deployment_for(&fresh.summary, job, deployment)?;
                        if info.pending != 0 || info.rejected || info.environment != *environment {
                            return Err(CiError::Stale);
                        }
                        self.play(job, &BTreeMap::new())
                    };
                    if let Err(e) = start() {
                        result.approved_only = true;
                        result.uncertain = e == CiError::UnknownOutcome;
                    }
                }
            }
        }
        Ok(result)
    }
}
