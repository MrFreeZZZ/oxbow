//! Dispatch forms come from the workflow on the selected ref, not from a guessed schema.
use super::{
    pages::{id, opt},
    transport::{Client, Result, encode, numeric},
    *,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CiRef {
    pub name: String,
    pub kind: CiRefType,
    pub sha: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowInput {
    pub key: String,
    pub label: String,
    pub kind: String,
    pub required: bool,
    pub default: Option<String>,
    pub options: Vec<String>,
}

fn scalar(v: &Value) -> Result<String> {
    match v {
        Value::Bool(_) | Value::Number(_) => Ok(v.to_string()),
        Value::String(s) if !s.contains("${{") => Ok(s.clone()),
        _ => Err(CiError::Unsupported),
    }
}

fn parse(source: &[u8]) -> Result<Vec<WorkflowInput>> {
    if source.len() > 512 * 1024 {
        return Err(CiError::Unsupported);
    }
    let root: Value = serde_saphyr::from_slice(source).map_err(|_| CiError::Unsupported)?;
    let on = &root["on"];
    if on == "workflow_dispatch"
        || on
            .as_array()
            .is_some_and(|events| events.iter().any(|e| e == "workflow_dispatch"))
    {
        return Ok(vec![]);
    }
    let dispatch = on.get("workflow_dispatch").ok_or(CiError::Unsupported)?;
    if !dispatch.is_null() && !dispatch.is_object() {
        return Err(CiError::Unsupported);
    }
    let Some(inputs) = dispatch.get("inputs") else {
        return Ok(vec![]);
    };
    let fields = inputs
        .as_object()
        .filter(|map| map.len() <= 25)
        .ok_or(CiError::Unsupported)?;
    fields
        .iter()
        .map(|(key, value)| {
            if !value.is_object() || key.is_empty() {
                return Err(CiError::Unsupported);
            }
            let kind = opt(value, "type").unwrap_or_else(|| "string".into());
            if !matches!(
                kind.as_str(),
                "string" | "boolean" | "number" | "choice" | "environment"
            ) {
                return Err(CiError::Unsupported);
            }
            let options: Vec<String> = value["options"]
                .as_array()
                .into_iter()
                .flatten()
                .map(scalar)
                .collect::<Result<_>>()?;
            if kind == "choice" && options.is_empty() {
                return Err(CiError::Unsupported);
            }
            let default = value.get("default").map(scalar).transpose()?;
            Ok(WorkflowInput {
                key: key.clone(),
                label: opt(value, "description").unwrap_or_else(|| key.clone()),
                kind,
                required: value["required"].as_bool().unwrap_or(false),
                default,
                options,
            })
        })
        .collect()
}

pub(super) fn validate(fields: &[WorkflowInput], values: &BTreeMap<String, String>) -> Result<()> {
    if values.keys().any(|key| !fields.iter().any(|f| &f.key == key)) {
        return Err(CiError::Stale);
    }
    for field in fields {
        let value = values
            .get(&field.key)
            .or(field.default.as_ref())
            .map(String::as_str)
            .unwrap_or_default();
        if value.is_empty() && !field.required {
            continue;
        }
        let valid = match field.kind.as_str() {
            "choice" | "environment" => field.options.iter().any(|option| option == value),
            "boolean" => matches!(value, "true" | "false"),
            "number" => value.parse::<f64>().is_ok_and(f64::is_finite),
            _ => !value.is_empty(),
        };
        if !valid {
            return Err(CiError::Stale);
        }
    }
    Ok(())
}

impl Client {
    pub fn refs(&self) -> Result<Vec<CiRef>> {
        let mut refs = Vec::new();
        for (kind, name) in [(CiRefType::Branch, "branches"), (CiRefType::Tag, "tags")] {
            let path = if self.lab() {
                format!("/repository/{name}")
            } else {
                format!("/{name}")
            };
            for row in self.collect_named(&path, "")? {
                let Some(name) = opt(&row, "name") else { continue };
                let Some(sha) = opt(&row["commit"], if self.lab() { "id" } else { "sha" }) else {
                    continue;
                };
                refs.push(CiRef { name, kind, sha });
            }
        }
        Ok(refs)
    }

    pub(super) fn check_ref(&self, reference: &CiRef) -> Result<()> {
        if reference.name.is_empty()
            || reference.name.len() > 1000
            || reference.name.split('/').any(|p| matches!(p, "" | "." | ".."))
        {
            return Err(CiError::Stale);
        }
        // Both dispatch APIs take a short ref name. Never guess when a tag shadows a branch.
        let refs = self.refs()?;
        let mut matches = refs.iter().filter(|r| r.name == reference.name);
        if matches.next() != Some(reference) || matches.next().is_some() {
            return Err(CiError::Stale);
        }
        Ok(())
    }

    fn workflow_file(&self, path: &str, sha: Option<&str>) -> Result<Vec<u8>> {
        let file = path
            .strip_prefix(".github/workflows/")
            .filter(|s| !s.contains('/') && (s.ends_with(".yml") || s.ends_with(".yaml")))
            .ok_or(CiError::Unsupported)?;
        let query = sha.map(|s| format!("?ref={}", encode(s))).unwrap_or_default();
        let data = self
            .get(&format!("/contents/.github/workflows/{}{query}", encode(file)))?
            .data;
        if data["encoding"] != "base64" || data["type"] != "file" {
            return Err(CiError::Unsupported);
        }
        let content = data["content"]
            .as_str()
            .filter(|s| s.len() < 800_000)
            .ok_or(CiError::Unsupported)?;
        STANDARD
            .decode(content.replace(['\n', '\r'], ""))
            .map_err(|_| CiError::Unavailable)
    }

    pub fn workflow_inputs(&self, workflow: &str, reference: &CiRef) -> Result<Vec<WorkflowInput>> {
        if self.lab() {
            return Err(CiError::Unsupported);
        }
        let workflow = numeric(workflow)?;
        let v = self.get(&format!("/actions/workflows/{workflow}"))?.data;
        if id(&v["id"])? != workflow || v["state"] != "active" {
            return Err(CiError::Stale);
        }
        let path = opt(&v, "path").ok_or(CiError::Unsupported)?;
        parse(&self.workflow_file(&path, None)?)?;
        let mut fields = parse(&self.workflow_file(&path, Some(&reference.sha))?)?;
        if fields.iter().any(|f| f.kind == "environment") {
            let names: Vec<_> = self
                .collect_named("/environments", "environments")?
                .iter()
                .filter_map(|e| opt(e, "name"))
                .collect();
            for f in &mut fields {
                if f.kind == "environment" {
                    f.options = names.clone()
                }
            }
        }
        Ok(fields)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn typed_dispatch_preserves_false_and_zero() {
        let fields=parse(b"on:\n  workflow_dispatch:\n    inputs:\n      dry_run: {type: boolean, default: false, required: true}\n      amount: {type: number, default: 0}\n      environment: {type: choice, options: [staging, production], default: staging}").unwrap();
        assert_eq!(
            fields.iter().find(|f| f.key == "dry_run").unwrap().default.as_deref(),
            Some("false")
        );
        assert!(validate(&fields, &BTreeMap::new()).is_ok());
        assert_eq!(
            validate(&fields, &BTreeMap::from([("environment".into(), "typo".into())])),
            Err(CiError::Stale)
        );
    }
    #[test]
    fn triggers_and_untrusted_yaml() {
        assert!(parse(b"on: [push, workflow_dispatch]").unwrap().is_empty());
        assert!(parse(b"on: push").is_err());
        assert!(parse(b"on: [").is_err());
        assert!(parse(&vec![b'a'; 520_000]).is_err());
    }
}
