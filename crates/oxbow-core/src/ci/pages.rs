//! Provider-neutral paging and active counts. Never follow pagination URLs from responses.
use super::{
    transport::{Client, Json, Result, encode, numeric},
    *,
};
use serde_json::Value;
use std::collections::HashSet;

pub(super) fn opt(v: &Value, k: &str) -> Option<String> {
    v[k].as_str().filter(|s| !s.is_empty()).map(str::to_owned)
}

pub(super) fn id(v: &Value) -> Result<String> {
    v.as_u64()
        .filter(|n| *n > 0)
        .map(|n| n.to_string())
        .ok_or(CiError::Unavailable)
}

pub(super) fn time(v: &Value, k: &str) -> Option<i64> {
    let s = v[k].as_str()?;
    let mut stamp = crate::pulls::parse_time(s);
    if stamp <= 0 {
        return None;
    }
    if s.as_bytes().get(19) == Some(&b'.')
        && let Some(zone) = s.get(19..).and_then(|s| s.get(s.len().checked_sub(6)?..))
        && matches!(zone.as_bytes()[0], b'+' | b'-')
        && zone.as_bytes()[3] == b':'
    {
        let seconds = zone.get(1..3)?.parse::<i64>().ok()? * 3600 + zone.get(4..)?.parse::<i64>().ok()? * 60;
        stamp += if zone.starts_with('+') { -seconds } else { seconds };
    }
    Some(stamp)
}
pub(super) fn duration(start: Option<i64>, end: Option<i64>) -> Option<u64> {
    (end? - start?).try_into().ok()
}

fn rows<'a>(page: &'a Json, key: &str) -> Result<&'a [Value]> {
    let data = if key.is_empty() { &page.data } else { &page.data[key] };
    data.as_array().map(|a| a.as_slice()).ok_or(CiError::Unavailable)
}
fn cursor(cursor: Option<&str>) -> Result<u32> {
    cursor
        .unwrap_or("1")
        .parse::<u32>()
        .ok()
        .filter(|n| (1..=100_000).contains(n))
        .ok_or(CiError::Stale)
}

impl Client {
    pub(super) fn lab(&self) -> bool {
        self.target.provider == CiProvider::Gitlab
    }
    pub(super) fn collect_pages(&self, path: &str, key: &str) -> Result<Vec<Value>> {
        self.collect_by(path, key, "id")
    }

    pub(super) fn collect_named(&self, path: &str, key: &str) -> Result<Vec<Value>> {
        self.collect_by(path, key, "name")
    }

    fn collect_by(&self, path: &str, key: &str, field: &str) -> Result<Vec<Value>> {
        let mut items = Vec::new();
        let mut seen = HashSet::new();
        let mut total = None;
        let sep = if path.contains('?') { '&' } else { '?' };
        for n in 1..=50 {
            let page = self.get(&format!("{path}{sep}per_page=100&page={n}"))?;
            let slice = rows(&page, key)?;
            total = total
                .or(page.total)
                .or_else(|| page.data["total_count"].as_u64().and_then(|n| u32::try_from(n).ok()));
            for item in slice {
                let identity = if field == "name" {
                    opt(item, field).ok_or(CiError::Unavailable)?
                } else {
                    id(&item[field])?
                };
                if seen.insert(identity) {
                    items.push(item.clone());
                }
            }
            if !page.next && slice.len() < 100 {
                if total.is_some_and(|count| items.len() < count as usize) {
                    return Err(CiError::Unavailable);
                }
                return Ok(items);
            }
        }
        Err(CiError::Unavailable)
    }

    pub fn workflows(&self) -> Result<Vec<CiWorkflow>> {
        if self.lab() {
            return Err(CiError::Unsupported);
        }
        self.collect_pages("/actions/workflows", "workflows")?
            .iter()
            .filter(|v| v["state"] == "active")
            .map(|v| {
                Ok(CiWorkflow {
                    id: id(&v["id"])?,
                    name: opt(v, "name").ok_or(CiError::Unavailable)?,
                    path: opt(v, "path").ok_or(CiError::Unavailable)?,
                })
            })
            .collect()
    }

    fn list_path(&self, query: &CiQuery) -> Result<String> {
        if self.lab() {
            Ok("/pipelines".into())
        } else if let Some(workflow) = &query.workflow_id {
            Ok(format!("/actions/workflows/{}/runs", numeric(workflow)?))
        } else {
            Ok("/actions/runs".into())
        }
    }

    pub fn related(&self, sha: String, review: Option<String>) -> Result<Vec<RunSummary>> {
        if let Some(number) = review.as_deref().filter(|_| self.lab()) {
            let path = format!("/merge_requests/{}/pipelines?per_page=30", numeric(number)?);
            let page = self.get(&path)?;
            let mut rows_out = Vec::new();
            for entry in rows(&page, "")? {
                let full;
                let data = if entry["project_id"].is_null() {
                    let pipeline = id(&entry["id"])?;
                    full = match self.get(&format!("/pipelines/{pipeline}")) {
                        Ok(reply) => reply.data,
                        Err(CiError::NotFound | CiError::Forbidden) => continue,
                        Err(error) => return Err(error),
                    };
                    if full["id"] != entry["id"] || full["sha"] != entry["sha"] {
                        continue;
                    }
                    &full
                } else {
                    entry
                };
                if id(&data["project_id"])? != self.target.project_id {
                    continue;
                }
                let mut row = self.gitlab_run(data)?;
                row.reviews.push(number.to_owned());
                rows_out.push(row);
            }
            return Ok(rows_out);
        }
        if !matches!(sha.len(), 40 | 64) || !sha.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(CiError::Stale);
        }
        let query = CiQuery {
            sha: Some(sha.clone()),
            ..Default::default()
        };
        Ok(self
            .runs(&query, None)?
            .items
            .into_iter()
            .filter(|r| r.sha == sha && review.as_ref().is_none_or(|number| r.reviews.contains(number)))
            .collect())
    }

    pub fn runs(&self, query: &CiQuery, after: Option<&str>) -> Result<CiPage<RunSummary>> {
        self.runs_if_changed(query, after, None)
    }

    pub fn runs_if_changed(
        &self,
        query: &CiQuery,
        after: Option<&str>,
        tag: Option<&str>,
    ) -> Result<CiPage<RunSummary>> {
        let n = cursor(after)?;
        let lab = self.lab();
        let mut path = format!("{}?per_page=30&page={n}", self.list_path(query)?);
        if lab {
            path.push_str("&order_by=id&sort=desc");
        }
        for (key, value) in [
            (if lab { "ref" } else { "branch" }, &query.ref_name),
            (if lab { "source" } else { "event" }, &query.source),
            (if lab { "sha" } else { "head_sha" }, &query.sha),
        ] {
            if let Some(value) = value {
                path.push_str(&format!("&{key}={}", encode(value)));
            }
        }
        if let Some(status) = query.status {
            use CiStatus::*;
            let filter = match (lab, status) {
                (true, Running) => "running",
                (false, Running) => "in_progress",
                (true, Failed) => "failed",
                (false, Failed) => "failure",
                (true, Canceled) => "canceled",
                (false, Canceled) => "cancelled",
                (_, Passed) => "success",
                _ => "",
            };
            if !filter.is_empty() {
                path.push_str(&format!("&status={filter}"))
            }
        }
        let page = self.conditional(&path, tag)?;
        if page.unchanged {
            return Ok(CiPage {
                items: Vec::new(),
                unchanged: true,
                etag: page.etag,
                complete: false,
                next_cursor: None,
                rate_limit: page.limit,
            });
        }
        let data = rows(&page, if lab { "" } else { "workflow_runs" })?;
        let mut seen = HashSet::new();
        let mut items = Vec::new();
        for row in data {
            let run = if lab {
                self.gitlab_run(row)?
            } else {
                self.github_run(row)?
            };
            if seen.insert(run.key.id.clone()) {
                items.push(run);
            }
        }
        let next = page.next || data.len() == 30;
        Ok(CiPage {
            items,
            etag: page.etag,
            unchanged: false,
            complete: !next,
            next_cursor: next.then(|| (n + 1).to_string()),
            rate_limit: page.limit,
        })
    }

    pub fn summary(&self) -> Result<CiSummary> {
        let lab = self.lab();
        let path = self.list_path(&CiQuery::default())?;
        let key = if lab { "" } else { "workflow_runs" };
        let active = if lab { "running" } else { "in_progress" };
        let mut ids = HashSet::new();
        let mut running = None;
        let mut rate_limit = None;
        for n in 1..=10 {
            let page = self.get(&format!("{path}?status={active}&per_page=100&page={n}"))?;
            let data = rows(&page, key)?;
            rate_limit = page.limit.clone();
            if let Some(count) = page
                .total
                .or_else(|| page.data["total_count"].as_u64().and_then(|n| u32::try_from(n).ok()))
            {
                running = Some(count);
                break;
            }
            for item in data {
                ids.insert(id(&item["id"])?);
            }
            if !page.next && data.len() < 100 {
                running = Some(ids.len() as u32);
                break;
            }
        }
        let mut queued = false;
        if running == Some(0) {
            let status = if lab { "pending" } else { "queued" };
            let page = self.get(&format!("{path}?status={status}&per_page=1"))?;
            queued = !rows(&page, key)?.is_empty();
            rate_limit = page.limit.or(rate_limit);
        }
        Ok(CiSummary {
            running,
            queued,
            fresh: true,
            complete: running.is_some(),
            rate_limit,
        })
    }
    pub fn detail(&self, id: &str, attempt: Option<u32>) -> Result<RunDetail> {
        numeric(id)?;
        let detail = if self.lab() {
            if attempt.is_some() {
                return Err(CiError::Stale);
            }
            self.gitlab_detail(id)?
        } else {
            self.github_detail(id, attempt)?
        };
        if detail.summary.key.id != id || attempt.is_some() && detail.summary.attempt != attempt {
            return Err(CiError::Stale);
        }
        Ok(detail)
    }
}
