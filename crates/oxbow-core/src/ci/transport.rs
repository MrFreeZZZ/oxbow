//! CI has no general-purpose HTTP command. All paths originate in a provider adapter.
use super::{CiError, CiProvider, CiRateLimit, CiTarget};
use serde_json::Value;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use ureq::http::{Request, Response};
use url::Url;

static PAUSES: LazyLock<Mutex<HashMap<(String, String), Instant>>> = LazyLock::new(Default::default);

fn wait_time(status: u16, rate: Option<CiRateLimit>, now: i64) -> Option<Duration> {
    let seconds = rate
        .and_then(|r| {
            r.retry_after.map(i64::from).or_else(|| {
                if r.remaining == Some(0) {
                    r.reset_at.map(|reset| reset.saturating_sub(now))
                } else {
                    None
                }
            })
        })
        .or((status == 429).then_some(60))?;
    Some(Duration::from_secs(seconds.clamp(1, 86400) as u64))
}

pub type Result<T> = std::result::Result<T, CiError>;
pub(super) type Reply = Response<ureq::Body>;

pub struct Client {
    pub target: CiTarget,
    pub(super) base: String,
    token: String,
    pub(super) check: Option<Box<dyn Fn() -> Result<()>>>,
    pub(super) agent: ureq::Agent,
    cancel: Arc<AtomicBool>,
}

pub(super) struct Json {
    pub data: Value,
    pub etag: Option<String>,
    pub unchanged: bool,
    pub next: bool,
    pub total: Option<u32>,
    pub limit: Option<CiRateLimit>,
}

pub fn encode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes())
        .collect::<String>()
        .replace('+', "%20")
}

pub fn numeric(s: &str) -> Result<&str> {
    s.parse::<u64>()
        .ok()
        .filter(|v| *v > 0 && v.to_string() == s)
        .map(|_| s)
        .ok_or(CiError::Stale)
}

pub fn valid_path(path: &str) -> bool {
    path.contains('/')
        && path.split('/').all(|part| {
            !matches!(part, "" | "." | "..")
                && part
                    .chars()
                    .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.'))
        })
}

fn api_base(target: &CiTarget, web: &str) -> Result<String> {
    if !valid_path(&target.path) {
        return Err(CiError::Stale);
    }
    match target.provider {
        CiProvider::Github if target.host == "github.com" && target.path.split('/').count() == 2 => {
            Ok(format!("https://api.github.com/repos/{}", target.path))
        }
        CiProvider::Gitlab => {
            let url = Url::parse(web).map_err(|_| CiError::Stale)?;
            if !matches!(url.scheme(), "https" | "http")
                || url.cannot_be_a_base()
                || url.host().is_none()
                || !url.username().is_empty()
                || url.password().is_some()
                || url.query().is_some()
                || url.fragment().is_some()
                || url[url::Position::BeforeHost..url::Position::AfterPort] != target.host
            {
                return Err(CiError::Stale);
            }
            Ok(format!(
                "{}/api/v4/projects/{}",
                web.trim_end_matches('/'),
                encode(&target.path)
            ))
        }
        _ => Err(CiError::Stale),
    }
}

fn header<'a>(response: &'a Reply, name: &str) -> Option<&'a str> {
    response.headers().get(name)?.to_str().ok()
}

pub(super) fn limit(response: &Reply) -> Option<CiRateLimit> {
    let remaining = header(response, "x-ratelimit-remaining")
        .or_else(|| header(response, "ratelimit-remaining"))
        .and_then(|v| v.parse().ok());
    let reset_at = header(response, "x-ratelimit-reset")
        .or_else(|| header(response, "ratelimit-reset"))
        .and_then(|v| v.parse().ok());
    let retry_after = header(response, "retry-after").and_then(|v| v.parse().ok());
    (remaining.is_some() || reset_at.is_some() || retry_after.is_some()).then_some(CiRateLimit {
        remaining,
        reset_at,
        retry_after,
    })
}

pub(super) fn check_status(reply: &Reply, write: bool) -> Result<()> {
    Err(match reply.status().as_u16() {
        206 => CiError::Unavailable,
        200..=299 => return Ok(()),
        401 => CiError::SignedOut,
        403 if limit(reply).is_some_and(|l| l.remaining == Some(0) || l.retry_after.is_some()) => CiError::RateLimited,
        403 => CiError::Forbidden,
        404 | 410 => CiError::NotFound,
        409 | 422 => CiError::Stale,
        429 => CiError::RateLimited,
        500..=599 if write => CiError::UnknownOutcome,
        _ => CiError::Unavailable,
    })
}

impl Client {
    pub fn new(target: CiTarget, web: &str, token: String, cancel: Arc<AtomicBool>) -> Result<Self> {
        if token.is_empty() || target.account.is_empty() {
            return Err(CiError::SignedOut);
        }
        let base = api_base(&target, web)?;
        Ok(Self {
            target,
            base,
            token,
            check: None,
            cancel,
            agent: crate::github::agent_config(true).new_agent(),
        })
    }
    pub(super) fn active(&self) -> Result<()> {
        if self.cancel.load(Ordering::Acquire) {
            Err(CiError::Canceled)
        } else {
            Ok(())
        }
    }

    pub fn guard_writes(&mut self, check: impl Fn() -> Result<()> + 'static) {
        self.check = Some(Box::new(check));
    }

    pub(super) fn send(&self, path: &str, body: Option<&Value>) -> Result<Reply> {
        self.request(path, body, None)
    }

    fn request(&self, path: &str, body: Option<&Value>, etag: Option<&str>) -> Result<Reply> {
        self.active()?;
        if (!path.is_empty() && !path.starts_with('/')) || path.contains('#') {
            return Err(CiError::Stale);
        }
        let account = (self.target.host.clone(), self.target.account.clone());
        if PAUSES
            .lock()
            .unwrap()
            .get(&account)
            .is_some_and(|until| *until > Instant::now())
        {
            return Err(CiError::RateLimited);
        }
        let endpoint = if path.starts_with("/graphql?") && self.lab() && body.is_none() {
            let (web, _) = self.base.rsplit_once("/api/v4/projects/").ok_or(CiError::Unsupported)?;
            format!("{web}/api{path}")
        } else {
            format!("{}{path}", self.base)
        };
        let mut builder = Request::builder()
            .method(if body.is_some() { "POST" } else { "GET" })
            .uri(endpoint);
        builder = match self.target.provider {
            CiProvider::Github => builder
                .header("Authorization", format!("Bearer {}", self.token))
                .header("X-GitHub-Api-Version", "2022-11-28")
                .header("Accept", "application/vnd.github+json"),
            CiProvider::Gitlab => builder.header("PRIVATE-TOKEN", &self.token),
        };
        if let Some(tag) = etag {
            builder = builder.header("If-None-Match", tag);
        }
        if body.is_some() {
            builder = builder.header("Content-Type", "application/json")
        }
        let req = builder
            .body(body.map(Value::to_string).unwrap_or_default())
            .map_err(|_| CiError::Unavailable)?;
        if body.is_some() {
            self.check.as_ref().ok_or(CiError::Forbidden)?()?;
            self.active()?;
        }
        let reply = self.agent.run(req).map_err(|_| {
            if body.is_some() {
                CiError::UnknownOutcome
            } else {
                CiError::Offline
            }
        })?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64;
        if let Some(wait) = wait_time(reply.status().as_u16(), limit(&reply), now) {
            let until = Instant::now() + wait;
            let mut pauses = PAUSES.lock().unwrap();
            pauses.retain(|_, t| *t > Instant::now());
            pauses
                .entry(account)
                .and_modify(|t| *t = (*t).max(until))
                .or_insert(until);
        }
        Ok(reply)
    }

    pub(super) fn get(&self, path: &str) -> Result<Json> {
        self.conditional(path, None)
    }

    pub(super) fn conditional(&self, path: &str, tag: Option<&str>) -> Result<Json> {
        let mut reply = self.request(path, None, tag)?;
        if reply.status().as_u16() == 304 && tag.is_some() {
            self.active()?;
            return Ok(Json {
                data: Value::Null,
                etag: tag.map(str::to_owned),
                unchanged: true,
                next: false,
                total: None,
                limit: limit(&reply),
            });
        }
        check_status(&reply, false)?;
        let etag = header(&reply, "etag").filter(|s| s.len() <= 512).map(str::to_owned);
        let next = header(&reply, "link").is_some_and(|s| s.contains("rel=\"next\""))
            || header(&reply, "x-next-page").is_some_and(|s| !s.is_empty());
        let total = header(&reply, "x-total").and_then(|n| n.parse().ok());
        let limit = limit(&reply);
        let bytes = reply
            .body_mut()
            .with_config()
            .limit(16 * 1024 * 1024)
            .read_to_vec()
            .map_err(|_| CiError::Unavailable)?;
        self.active()?;
        let data = serde_json::from_slice(&bytes).map_err(|_| CiError::Unavailable)?;
        Ok(Json {
            data,
            etag,
            unchanged: false,
            next,
            total,
            limit,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retry_after_90_is_respected() {
        let rate = CiRateLimit {
            remaining: Some(0),
            retry_after: Some(90),
            reset_at: None,
        };
        assert_eq!(wait_time(403, Some(rate), 0), Some(Duration::from_secs(90)));
    }
    fn lab() -> CiTarget {
        CiTarget {
            provider: CiProvider::Gitlab,
            host: "git.example.com:8443".into(),
            path: "org/sub/app".into(),
            web_url: None,
            project_id: "org/sub/app".into(),
            account: "sam".into(),
            session: "1".into(),
        }
    }
    #[test]
    fn foreign_host_no_token() {
        for web in [
            "https://evil.example",
            "https://git.example.com:8443@evil.example",
            "file:///tmp",
        ] {
            assert!(api_base(&lab(), web).is_err());
        }
        for path in ["org/../name", "org/%2e%2e/name", "org/name?x=1", "org/", "a\\b/c"] {
            assert!(!valid_path(path));
        }
    }
    #[test]
    fn gitlab_subgroup_and_base_path() {
        assert_eq!(
            api_base(&lab(), "https://git.example.com:8443/gitlab/").unwrap(),
            "https://git.example.com:8443/gitlab/api/v4/projects/org%2Fsub%2Fapp"
        );
    }
}
