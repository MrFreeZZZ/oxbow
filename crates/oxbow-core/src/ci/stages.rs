//! Resolve job gates from this pipeline's graph, never from REST job order.
use super::{
    pages::{id, opt},
    transport::{Client, Result, encode},
    *,
};
use serde_json::{Value, json};
use std::collections::HashMap;

fn blocks(job: &CiJob) -> bool {
    use CiStatus::*;
    !matches!(job.status, Passed | Skipped | Warning) && !(job.status == Manual && job.allow_failure)
}

fn gate(job: &CiJob, node: &Value, jobs: &[CiJob], stages: &[String]) -> Option<JobGate> {
    match node["schedulingType"].as_str()? {
        "dag" => {
            let needs = &node["needs"];
            if needs["pageInfo"]["hasNextPage"] != false {
                return None;
            }
            for need in needs["nodes"].as_array()? {
                let name = need["name"].as_str()?;
                let mut matches = jobs.iter().filter(|j| !j.retried && j.name == name);
                let dependency = matches.next()?;
                if matches.next().is_some() || dependency.key == job.key {
                    return None;
                }
                if blocks(dependency) {
                    return Some(JobGate::Waiting(name.to_owned()));
                }
            }
        }
        "stage" => {
            let index = |j: &CiJob| stages.iter().position(|s| Some(s) == j.stage.as_ref());
            let current = index(job)?;
            for other in jobs.iter().filter(|j| !j.retried && blocks(j)) {
                if index(other)? < current {
                    return Some(JobGate::Waiting(other.stage.clone()?));
                }
            }
        }
        _ => return None,
    }
    Some(JobGate::Ready)
}

impl Client {
    pub(super) fn job_gates(&self, pipeline: &Value, detail: &mut RunDetail) -> Result<()> {
        let iid = id(&pipeline["iid"])?;
        let query = "query($path:ID!,$iid:ID!,$after:String){project(fullPath:$path){pipeline(iid:$iid){
            id stages(first:100){nodes{name} pageInfo{hasNextPage}}
            jobs(first:10,after:$after,retried:false){pageInfo{hasNextPage endCursor}
              nodes{id schedulingType needs(first:50){nodes{name} pageInfo{hasNextPage}}}}
        }}}";
        let mut after = None;
        let mut gates = HashMap::new();
        loop {
            self.active()?;
            let vars = json!({"path":self.target.path,"iid":iid,"after":after}).to_string();
            let reply = self.get(&format!("/graphql?query={}&variables={}", encode(query), encode(&vars)))?;
            let result = &reply.data["data"]["project"]["pipeline"];
            if !reply.data["errors"].is_null()
                || result["id"].as_str().and_then(|s| s.rsplit('/').next()) != Some(detail.summary.key.id.as_str())
                || result["stages"]["pageInfo"]["hasNextPage"] != false
            {
                return Err(CiError::Unavailable);
            }
            let stages = result["stages"]["nodes"]
                .as_array()
                .ok_or(CiError::Unavailable)?
                .iter()
                .map(|s| opt(s, "name").ok_or(CiError::Unavailable))
                .collect::<Result<Vec<_>>>()?;
            if detail.stages.as_ref().is_some_and(|prior| prior != &stages) {
                return Err(CiError::Stale);
            }
            let jobs = &result["jobs"];
            for node in jobs["nodes"].as_array().ok_or(CiError::Unavailable)? {
                let key = node["id"]
                    .as_str()
                    .and_then(|s| s.rsplit('/').next())
                    .ok_or(CiError::Unavailable)?;
                let job = detail.jobs.iter().find(|j| j.key.id == key).ok_or(CiError::Stale)?;
                let state = gate(job, node, &detail.jobs, &stages).unwrap_or_default();
                if gates.insert(key.to_owned(), state).is_some() {
                    return Err(CiError::Stale);
                }
            }
            detail.stages = Some(stages);
            let page = &jobs["pageInfo"];
            if page["hasNextPage"] == false {
                break;
            }
            let cursor = opt(page, "endCursor").ok_or(CiError::Unavailable)?;
            if after.as_ref() == Some(&cursor) || jobs["nodes"].as_array().is_none_or(Vec::is_empty) {
                return Err(CiError::Unavailable);
            }
            after = Some(cursor);
        }
        if gates.len() != detail.jobs.len() {
            return Err(CiError::Stale);
        }
        for job in &mut detail.jobs {
            job.gate = gates.remove(&job.key.id).unwrap_or_default();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::gitlab::job;
    use super::*;

    #[test]
    fn dag_checks_same_stage_needs_and_ignores_unrelated_jobs() {
        let run: RunSummary = serde_json::from_str(include_str!("../../../../app/tests/fixtures/ciRun.json")).unwrap();
        let smoke = job(
            &run.key,
            &json!({"id":1,"stage":"prod","name":"smoke","status":"running"}),
        )
        .unwrap();
        let deploy = job(
            &run.key,
            &json!({"id":2,"stage":"prod","name":"deploy","status":"manual"}),
        )
        .unwrap();
        let mut jobs = vec![smoke, deploy.clone()];
        let stages = vec!["test".into(), "prod".into()];
        let mut node =
            json!({"schedulingType":"dag","needs":{"nodes":[{"name":"smoke"}],"pageInfo":{"hasNextPage":false}}});
        assert_eq!(
            gate(&deploy, &node, &jobs, &stages),
            Some(JobGate::Waiting("smoke".into()))
        );
        jobs[0].status = CiStatus::Passed;
        assert_eq!(gate(&deploy, &node, &jobs, &stages), Some(JobGate::Ready));
        jobs[0].stage = Some("test".into());
        jobs[0].status = CiStatus::Failed;
        node["needs"]["nodes"] = json!([]);
        assert_eq!(gate(&deploy, &node, &jobs, &stages), Some(JobGate::Ready));
        node["needs"]["pageInfo"]["hasNextPage"] = json!(true);
        assert_eq!(gate(&deploy, &node, &jobs, &stages), None);
        let stage = json!({"schedulingType":"stage"});
        for status in [
            CiStatus::Running,
            CiStatus::Queued,
            CiStatus::Failed,
            CiStatus::Canceled,
            CiStatus::Manual,
            CiStatus::Waiting,
        ] {
            jobs[0].status = status;
            assert_eq!(
                gate(&deploy, &stage, &jobs, &stages),
                Some(JobGate::Waiting("test".into()))
            );
        }
        jobs[0].status = CiStatus::Manual;
        jobs[0].allow_failure = true;
        assert_eq!(gate(&deploy, &stage, &jobs, &stages), Some(JobGate::Ready));
        assert_eq!(gate(&deploy, &stage, &jobs, &[]), None);
    }
}
