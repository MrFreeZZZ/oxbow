use super::{
    pages::{id, opt},
    transport::{Client, Result, numeric},
    *,
};
use serde::Serialize;
use std::path::Path;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Artifact {
    pub id: String,
    pub name: String,
    pub size: Option<u64>,
    pub expired: bool,
    pub job: Option<String>,
}

impl Client {
    pub fn artifacts(&self, run: &str, attempt: Option<u32>) -> Result<Vec<Artifact>> {
        let run = numeric(run)?;
        if self.lab() {
            return self
                .collect_pages(&format!("/pipelines/{run}/jobs?include_retried=false"), "")?
                .iter()
                .filter(|v| v["artifacts_file"]["filename"].is_string())
                .map(|v| {
                    Ok(Artifact {
                        id: id(&v["id"])?,
                        name: opt(&v["artifacts_file"], "filename").unwrap_or_else(|| "artifacts.zip".into()),
                        size: v["artifacts_file"]["size"].as_u64(),
                        job: opt(v, "name"),
                        expired: false,
                    })
                })
                .collect();
        }
        if attempt.is_some() {
            return Err(CiError::Unsupported);
        }
        self.collect_pages(&format!("/actions/runs/{run}/artifacts"), "artifacts")?
            .iter()
            .map(|v| {
                Ok(Artifact {
                    id: id(&v["id"])?,
                    name: format!("{}.zip", opt(v, "name").unwrap_or_else(|| "artifact".into())),
                    size: v["size_in_bytes"].as_u64(),
                    job: None,
                    expired: v["expired"].as_bool().unwrap_or(false),
                })
            })
            .collect()
    }
    pub fn save_artifact(&self, run: &str, id: &str, to: &Path) -> Result<()> {
        let id = numeric(id)?;
        let item = self
            .artifacts(run, None)?
            .into_iter()
            .find(|x| x.id == id)
            .ok_or(CiError::NotFound)?;
        if item.expired {
            return Err(CiError::NotFound);
        }
        let path = if self.lab() {
            format!("/jobs/{id}/artifacts")
        } else {
            format!("/actions/artifacts/{id}/zip")
        };
        self.save(&path, to)
    }
}
