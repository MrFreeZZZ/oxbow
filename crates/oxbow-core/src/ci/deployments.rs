use super::{
    pages::{id, opt},
    transport::{Client, Result, numeric},
    *,
};
use serde_json::Value;

fn deployment(row: &Value, run: &RunSummary, job: &str) -> Result<Deployment> {
    if row["sha"] != run.sha
        || row["ref"] != run.ref_name
        || id(&row["deployable"]["id"])? != job
        || id(&row["deployable"]["pipeline"]["id"])? != run.key.id
    {
        return Err(CiError::Stale);
    }
    let approvals = row["approvals"].as_array().into_iter().flatten();
    let rules = row["approval_summary"]["rules"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|r| r["deployment_approvals"].as_array().into_iter().flatten());
    let rejected = approvals.chain(rules).any(|a| a["status"] == "rejected");
    let pending = row["pending_approval_count"]
        .as_u64()
        .and_then(|n| n.try_into().ok())
        .or_else(|| {
            row["approval_summary"]["rules"].as_array().map(|rules| {
                rules
                    .iter()
                    .map(|r| {
                        let need = r["required_approvals"].as_u64().unwrap_or(1);
                        let voted = r["deployment_approvals"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter(|a| a["status"] == "approved")
                            .count();
                        need.saturating_sub(voted as u64).min(1000) as u32
                    })
                    .sum()
            })
        })
        .ok_or(CiError::Unsupported)?;
    Ok(Deployment {
        id: id(&row["id"])?,
        environment: opt(&row["environment"], "name").ok_or(CiError::Unavailable)?,
        pending,
        rejected,
    })
}

impl Client {
    pub(super) fn deployment_for(&self, run: &RunSummary, job: &str, deployment_id: &str) -> Result<Deployment> {
        let row = self.get(&format!("/deployments/{}", numeric(deployment_id)?))?.data;
        let info = deployment(&row, run, job)?;
        if info.id != deployment_id {
            return Err(CiError::Stale);
        }
        Ok(info)
    }

    pub(super) fn add_deployments(&self, detail: &mut RunDetail, created_at: Option<&str>) -> Result<()> {
        if !detail.jobs.iter().any(|j| {
            !j.retried
                && matches!(
                    j.status,
                    CiStatus::Manual
                        | CiStatus::Waiting
                        | CiStatus::Canceled
                        | CiStatus::Queued
                        | CiStatus::Failed
                        | CiStatus::Warning
                )
        }) {
            return Ok(());
        }
        // Limit paging to deployments updated since this pipeline was created.
        let mut path = "/deployments?order_by=updated_at&sort=desc".to_owned();
        if let Some(at) = created_at {
            path.push_str("&updated_after=");
            path.push_str(&transport::encode(at));
        }
        let candidates = match self.collect_pages(&path, "") {
            Ok(data) => data,
            Err(CiError::Canceled) => return Err(CiError::Canceled),
            Err(_) => {
                for job in &mut detail.jobs {
                    job.actions.retain(|a| matches!(a, CiAction::CancelJob));
                }
                detail.actions.retain(|a| matches!(a, CiAction::CancelRun));
                return Ok(());
            }
        };
        for row in &candidates {
            if row["sha"] != detail.summary.sha || row["ref"] != detail.summary.ref_name {
                continue;
            }
            let Ok(job_id) = id(&row["deployable"]["id"]) else {
                continue;
            };
            let Some(job) = detail
                .jobs
                .iter_mut()
                .find(|j| !j.retried && j.key.id == job_id && j.deployment.is_none())
            else {
                continue;
            };
            if !matches!(
                job.status,
                CiStatus::Manual
                    | CiStatus::Waiting
                    | CiStatus::Canceled
                    | CiStatus::Queued
                    | CiStatus::Failed
                    | CiStatus::Warning
            ) {
                continue;
            }
            let info = self.deployment_for(&detail.summary, &job_id, &id(&row["id"])?);
            match info {
                Ok(info) => {
                    if info.rejected || info.pending > 0 {
                        job.status = CiStatus::Waiting;
                        job.actions = if info.rejected {
                            vec![]
                        } else {
                            vec![CiAction::Approve, CiAction::Reject]
                        };
                        detail.actions.retain(|a| matches!(a, CiAction::CancelRun));
                    }
                    job.deployment = Some(info);
                }
                Err(CiError::Canceled) => return Err(CiError::Canceled),
                Err(_) => {
                    job.actions.clear();
                    detail.actions.retain(|a| matches!(a, CiAction::CancelRun));
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn matching_sha_does_not_authorize_another_job() {
        let run: RunSummary = serde_json::from_str(include_str!("../../../../app/tests/fixtures/ciRun.json")).unwrap();
        let data = serde_json::json!({"id":4,"sha":run.sha,"ref":run.ref_name,"environment":{"name":"production"},
            "deployable":{"id":17,"pipeline":{"id":run.key.id.parse::<u64>().unwrap()}},
            "approvals":[{"status":"rejected"}],"pending_approval_count":2});
        assert_eq!(deployment(&data, &run, "18"), Err(CiError::Stale));
        let info = deployment(&data, &run, "17").unwrap();
        assert!(info.rejected);
        assert_eq!(info.pending, 2);
    }
}
