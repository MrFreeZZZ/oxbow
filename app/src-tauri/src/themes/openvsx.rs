//! Registry searches fetch pinned manifests only. URLs never cross the IPC boundary.
use std::collections::{HashSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::{StreamExt, stream};
use reqwest::{Client, Response, StatusCode, Url, header};
use serde::{Deserialize, Serialize};
use tauri::{State, WebviewWindow};
use tokio::sync::oneshot;

use super::{ThemeCatalog, archive::ARCHIVE_LIMIT, parse, source::CandidatePackage};
use crate::{CommandResult, preferences::preview, session::Session};

const EXPIRED: &str = "This theme search is no longer active.";
const NETWORK: &str = "Cannot reach Open VSX. Check your connection and try again.";
const TIMEOUT: &str = "Open VSX request timed out.";
const INVALID: &str = "Invalid Open VSX response.";
const UNSAFE: &str = "Untrusted Open VSX address.";
const METADATA_LIMIT: usize = 2 * 1024 * 1024;
const PAGE_SIZE: usize = 20;
const API: &str = "https://open-vsx.org/api/";

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RequestId {
    session_id: u64,
    sequence: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    key: String,
    variant_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Page {
    request_id: RequestId,
    offset: usize,
    total_size: usize,
    package_count: usize,
    next_offset: Option<usize>,
    failed: usize,
    packages: Vec<Arc<CandidatePackage>>,
    rows: Vec<Row>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Results {
    offset: usize,
    total_size: usize,
    extensions: Vec<serde_json::Value>,
}

#[derive(Deserialize, PartialEq)]
struct Release {
    namespace: String,
    name: String,
    version: String,
}

impl Release {
    fn valid(&self) -> bool {
        [&self.namespace, &self.name, &self.version].into_iter().all(|s| {
            (1..=256).contains(&s.len())
                && s != "."
                && s != ".."
                && s.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-+".contains(&c))
        })
    }

    fn matches(&self, package: &CandidatePackage) -> bool {
        package.source == "openvsx"
            && package.name == self.name
            && package.publisher.as_ref() == Some(&self.namespace)
            && package.version.as_ref() == Some(&self.version)
    }
}

#[derive(Deserialize)]
struct Metadata {
    #[serde(flatten)]
    release: Release,
    files: Files,
}

#[derive(Deserialize)]
struct Files {
    manifest: String,
}

type Identity = (String, String);

fn installed(themes: &ThemeCatalog) -> HashSet<Identity> {
    themes
        .installed
        .iter()
        .filter(|t| t.source == "openvsx")
        .filter_map(|t| Some((t.publisher.clone()?, t.extension_id.clone()?)))
        .collect()
}

#[derive(Default)]
struct Search {
    id: RequestId,
    query: String,
    next_offset: Option<usize>,
    seen: HashSet<Identity>,
    cancel: Option<oneshot::Sender<()>>,
}

#[derive(Default)]
pub(crate) struct Registry {
    client: Mutex<Option<Client>>,
    retry_at: Mutex<Option<Instant>>,
    cache: Mutex<VecDeque<Arc<CandidatePackage>>>,
    active: Mutex<Search>,
}

#[derive(Clone, Copy)]
enum Resource {
    Api,
    File,
    #[allow(dead_code)] // Reserved for the selected package, never fetched by search.
    Archive,
}

impl Resource {
    fn check(self, url: &Url) -> CommandResult<()> {
        let host = url.host_str();
        let allowed =
            host == Some("open-vsx.org") || (!matches!(self, Self::Api) && host == Some("openvsx.eclipsecontent.org"));
        if !allowed
            || url.scheme() != "https"
            || url.port().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(UNSAFE.into());
        }
        Ok(())
    }

    fn limits(self) -> (Duration, usize) {
        match self {
            Self::Archive => (Duration::from_secs(60), ARCHIVE_LIMIT),
            _ => (Duration::from_secs(15), METADATA_LIMIT),
        }
    }
}

fn retry_after(value: &str) -> Duration {
    use time::{OffsetDateTime, format_description::well_known::Rfc2822};
    let seconds = value.parse::<u64>().ok().or_else(|| {
        let date = OffsetDateTime::parse(value, &Rfc2822).ok()?;
        Some((date.unix_timestamp() - OffsetDateTime::now_utc().unix_timestamp()).max(0) as u64)
    });
    Duration::from_secs(seconds.unwrap_or(60).clamp(1, 86_400))
}

impl Registry {
    fn client(&self) -> CommandResult<Client> {
        let mut client = self.client.lock().expect("registry lock");
        if let Some(client) = client.as_ref() {
            return Ok(client.clone());
        }
        // The updater also uses rustls-no-provider with ring, but might never have run.
        if rustls::crypto::CryptoProvider::get_default().is_none() {
            #[allow(deprecated)] // Match the updater's provider without adding a second TLS stack.
            let _ = rustls::crypto::ring::default_provider().install_default();
        }
        let http = Client::builder()
            .https_only(true)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| NETWORK)?;
        *client = Some(http.clone());
        Ok(http)
    }

    fn check_rate(&self) -> CommandResult<()> {
        if let Some(deadline) = *self.retry_at.lock().expect("registry lock")
            && let Some(delay) = deadline.checked_duration_since(Instant::now())
        {
            let seconds = delay.as_secs() + u64::from(delay.subsec_nanos() > 0);
            return Err(format!("Open VSX rate limit reached. Try again in {seconds} seconds."));
        }
        Ok(())
    }

    async fn get<F: Future<Output = CommandResult<Response>> + Send>(
        &self,
        kind: Resource,
        mut url: Url,
        send: &(impl Fn(Url) -> F + Sync),
    ) -> CommandResult<(Url, Vec<u8>)> {
        let (timeout, limit) = kind.limits();
        tokio::time::timeout(timeout, async {
            for hop in 0..=3 {
                kind.check(&url)?;
                self.check_rate()?;
                let mut response = send(url.clone()).await?;
                match response.status() {
                    StatusCode::OK => (),
                    StatusCode::TOO_MANY_REQUESTS => {
                        let after = response
                            .headers()
                            .get(header::RETRY_AFTER)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("");
                        let deadline = Instant::now() + retry_after(after);
                        let mut retry = self.retry_at.lock().expect("registry lock");
                        *retry = Some(retry.unwrap_or(deadline).max(deadline));
                        drop(retry);
                        self.check_rate()?;
                        return Err(NETWORK.into());
                    }
                    StatusCode::MOVED_PERMANENTLY
                    | StatusCode::FOUND
                    | StatusCode::SEE_OTHER
                    | StatusCode::TEMPORARY_REDIRECT
                    | StatusCode::PERMANENT_REDIRECT
                        if hop < 3 =>
                    {
                        let location = response
                            .headers()
                            .get(header::LOCATION)
                            .and_then(|v| v.to_str().ok())
                            .ok_or(INVALID)?;
                        url = url.join(location).map_err(|_| UNSAFE)?;
                        continue;
                    }
                    status if status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT => {
                        return Err(NETWORK.into());
                    }
                    status => return Err(format!("Open VSX returned HTTP {}.", status.as_u16())),
                }
                let too_large = "Open VSX response exceeds the size limit.";
                if response.content_length().is_some_and(|size| size > limit as u64) {
                    return Err(too_large.into());
                }
                let mut body = Vec::new();
                while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK)? {
                    if chunk.len() > limit - body.len() {
                        return Err(too_large.into());
                    }
                    body.extend_from_slice(&chunk);
                }
                return Ok((url, body));
            }
            Err(INVALID.into())
        })
        .await
        .map_err(|_| TIMEOUT)?
    }

    async fn manifest<F: Future<Output = CommandResult<Response>> + Send>(
        &self,
        release: Release,
        send: &(impl Fn(Url) -> F + Sync),
    ) -> CommandResult<Option<Arc<CandidatePackage>>> {
        if let Some(found) = self
            .cache
            .lock()
            .expect("registry lock")
            .iter()
            .find(|p| release.matches(p))
            .cloned()
        {
            return Ok(Some(found));
        }
        let path = format!("{}/{}/{}", release.namespace, release.name, release.version);
        let url = Url::parse(API).unwrap().join(&path).map_err(|_| INVALID)?;
        let (base, bytes) = self.get(Resource::Api, url, send).await?;
        let meta: Metadata = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
        if meta.release != release || meta.files.manifest.trim().is_empty() {
            return Err(INVALID.into());
        }
        let url = base.join(&meta.files.manifest).map_err(|_| UNSAFE)?;
        let (_, bytes) = self.get(Resource::File, url, send).await?;
        let package = match parse::manifest(bytes, None, "openvsx") {
            Err(message) if message == parse::NO_THEMES => return Ok(None),
            package => Arc::new(package?),
        };
        if !release.matches(&package) {
            return Err(INVALID.into());
        }
        let mut cache = self.cache.lock().expect("registry lock");
        if cache.len() == 100 {
            cache.pop_front();
        }
        cache.push_back(package.clone());
        Ok(Some(package))
    }

    fn cancel(&self, id: RequestId) {
        let mut active = self.active.lock().expect("registry lock");
        if active.id <= id {
            // Dropping the sender stops the whole page, including any pending requests.
            *active = Search {
                id,
                ..Default::default()
            };
        }
    }

    async fn search<F: Future<Output = CommandResult<Response>> + Send>(
        &self,
        query: &str,
        offset: usize,
        id: RequestId,
        installed: &HashSet<Identity>,
        send: &(impl Fn(Url) -> F + Sync),
    ) -> CommandResult<Page> {
        let (tx, rx) = oneshot::channel();
        {
            let mut active = self.active.lock().expect("registry lock");
            if id > active.id && offset == 0 {
                *active = Search {
                    id,
                    query: query.into(),
                    next_offset: Some(0),
                    ..Default::default()
                };
            }
            if id != active.id || query != active.query || active.next_offset != Some(offset) || active.cancel.is_some()
            {
                return Err(EXPIRED.into());
            }
            active.cancel = Some(tx);
        }
        let mut seen = HashSet::new();
        let result = tokio::select! {
            biased;
            _ = rx => return Err(EXPIRED.into()),
            result = self.page(query, offset, id, installed, &mut seen, send) => result,
        };
        let mut active = self.active.lock().expect("registry lock");
        if active.id != id || active.cancel.take().is_none() {
            return Err(EXPIRED.into());
        }
        let page = result?;
        active.next_offset = page.next_offset;
        active.seen.extend(seen);
        Ok(page)
    }

    async fn page<F: Future<Output = CommandResult<Response>> + Send>(
        &self,
        query: &str,
        offset: usize,
        id: RequestId,
        installed: &HashSet<Identity>,
        seen: &mut HashSet<Identity>,
        send: &(impl Fn(Url) -> F + Sync),
    ) -> CommandResult<Page> {
        let mut url = Url::parse("https://open-vsx.org/api/-/search").unwrap();
        url.query_pairs_mut()
            .append_pair("category", "Themes")
            .append_pair("query", query)
            .append_pair("size", &PAGE_SIZE.to_string())
            .append_pair("offset", &offset.to_string());
        let (_, bytes) = self.get(Resource::Api, url, send).await?;
        let results: Results = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
        let count = results.extensions.len();
        // Open VSX also returns offset: 0 for later pages. The cursor belongs to
        // the request, and advances by the unfiltered number of packages below.
        if (results.offset != 0 && results.offset != offset) || count > PAGE_SIZE {
            return Err(INVALID.into());
        }
        let mut failed = 0;
        let mut manifests = Vec::new();
        {
            let active = self.active.lock().expect("registry lock");
            if active.id != id || active.cancel.is_none() {
                return Err(EXPIRED.into());
            }
            for item in results.extensions {
                let Some(release) = serde_json::from_value::<Release>(item).ok().filter(Release::valid) else {
                    failed += 1;
                    continue;
                };
                let identity = (release.namespace.clone(), release.name.clone());
                if !installed.contains(&identity) && !active.seen.contains(&identity) && seen.insert(identity) {
                    manifests.push(self.manifest(release, send));
                }
            }
        }
        let attempts = manifests.len();
        let mut unavailable = 0;
        let mut downloads = stream::iter(manifests).buffer_unordered(4);
        let mut packages = Vec::new();
        while let Some(result) = downloads.next().await {
            self.check_rate()?;
            match result {
                Ok(Some(package)) => packages.push(package),
                Ok(None) => (),
                Err(error) => {
                    if matches!(error.as_str(), NETWORK | TIMEOUT) {
                        unavailable += 1;
                    }
                    failed += 1;
                }
            }
        }
        // Keep the cursor for Retry on an outage. A page of icons or invalid
        // manifests, by contrast, must still advance to the next page.
        if attempts > 0 && unavailable == attempts {
            return Err(NETWORK.into());
        }
        let mut variants = packages
            .iter()
            .flat_map(|p| p.variants.iter().map(move |v| (p, v)))
            .collect::<Vec<_>>();
        variants.sort_by_cached_key(|(p, v)| {
            (
                v.name.to_lowercase(),
                p.publisher.as_deref().unwrap().to_lowercase(),
                &p.name,
                &v.variant_id,
            )
        });
        let rows = variants
            .into_iter()
            .map(|(p, v)| Row {
                key: p.key.clone(),
                variant_id: v.variant_id.clone(),
            })
            .collect();
        let next = offset.checked_add(count).ok_or(INVALID)?;
        Ok(Page {
            request_id: id,
            offset,
            total_size: results.total_size,
            package_count: count,
            next_offset: (count > 0 && next < results.total_size).then_some(next),
            failed,
            packages,
            rows,
        })
    }
}

#[tauri::command]
pub(crate) async fn search_theme_packages(
    window: WebviewWindow,
    session: State<'_, Session>,
    registry: State<'_, Registry>,
    query: String,
    offset: usize,
    request_id: RequestId,
) -> CommandResult<Page> {
    preview::check_owner(&session, window.label(), request_id.session_id, None)?;
    let installed = installed(&session.themes.lock().expect("session lock"));
    let client = registry.client()?;
    let send = |url| {
        let request = client.get(url);
        async move { request.send().await.map_err(|_| NETWORK.into()) }
    };
    let owner_closed = async {
        loop {
            tokio::time::sleep(Duration::from_millis(250)).await;
            if preview::check_owner(&session, window.label(), request_id.session_id, None).is_err() {
                registry.cancel(request_id);
                break;
            }
        }
    };
    let page = tokio::select! {
        _ = owner_closed => return Err(EXPIRED.into()),
        page = registry.search(&query, offset, request_id, &installed, &send) => page?,
    };
    preview::check_owner(&session, window.label(), request_id.session_id, None)?;
    Ok(page)
}

#[tauri::command]
pub(crate) fn cancel_theme_search(
    window: WebviewWindow,
    session: State<'_, Session>,
    registry: State<'_, Registry>,
    request_id: RequestId,
) -> CommandResult<()> {
    preview::check_owner(&session, window.label(), request_id.session_id, None)?;
    registry.cancel(request_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tauri::http;

    const SEARCH: &str = include_str!("../../../tests/fixtures/themes/openvsx/search.json");
    const META: &str = include_str!("../../../tests/fixtures/themes/openvsx/metadata.json");
    const MANIFEST: &str = include_str!("../../../tests/fixtures/themes/openvsx/manifest.json");
    const ID: RequestId = RequestId {
        session_id: 1,
        sequence: 1,
    };

    fn ok(data: impl Into<String>) -> Response {
        http::Response::new(data.into()).into()
    }

    async fn registry(url: Url) -> CommandResult<Response> {
        Ok(match url.path() {
            "/api/-/search" if url.query().unwrap().ends_with("offset=4") => {
                ok(r#"{"offset":0,"totalSize":7,"extensions":[{"namespace":"night","name":"duo","version":"2.1.0"}]}"#)
            }
            "/api/-/search" => {
                assert_eq!(url.query(), Some("category=Themes&query=red+%26+blue&size=20&offset=0"));
                ok(SEARCH)
            }
            "/api/night/duo/2.0.0" => ok(META),
            "/api/night/duo/2.0.0/file/package.json" => ok(MANIFEST),
            "/api/day/duo/2.0.0" => ok(META.replace("night", "day")),
            "/api/day/duo/2.0.0/file/package.json" => ok(MANIFEST.replace("night", "day")),
            "/api/night/icons/1.0.0" => ok(META.replace("duo", "icons").replace("2.0.0", "1.0.0")),
            "/api/night/icons/1.0.0/file/package.json" => {
                ok(r#"{"publisher":"night","name":"icons","version":"1.0.0","contributes":{"iconThemes":[]}}"#)
            }
            "/api/night/broken/1.0.0" => ok("not json"),
            _ => panic!("unexpected fetch: {url}"),
        })
    }

    #[tokio::test]
    async fn pinned_manifests_sort_variants_and_preserve_raw_pagination() {
        let client = Registry::default();
        let calls = AtomicUsize::new(0);
        let send = async |url: Url| {
            calls.fetch_add(1, Ordering::SeqCst);
            registry(url).await
        };
        let query = "red & blue";
        let page = client.search(query, 0, ID, &Default::default(), &send).await.unwrap();
        let ipc = serde_json::to_string(&page).unwrap();
        assert!(!ipc.contains("https://") && !ipc.contains("themes/soft.json"));
        assert_eq!(
            (page.package_count, page.total_size, page.next_offset, page.failed),
            (4, 6, Some(4), 1)
        );
        assert_eq!(page.packages.len(), 2);
        let rows: Vec<_> = page
            .rows
            .iter()
            .map(|row| {
                let package = page.packages.iter().find(|p| p.key == row.key).unwrap();
                let variant = package
                    .variants
                    .iter()
                    .find(|v| v.variant_id == row.variant_id)
                    .unwrap();
                assert_eq!(variant.look, "dark");
                (variant.name.as_str(), package.publisher.as_deref().unwrap())
            })
            .collect();
        assert_eq!(
            rows,
            [
                ("Duo", "day"),
                ("Duo", "night"),
                ("Duo Soft", "day"),
                ("Duo Soft", "night")
            ]
        );
        assert_eq!(calls.load(Ordering::SeqCst), 8);
        let next = client.search(query, 4, ID, &Default::default(), &send).await.unwrap();
        assert_eq!(next.offset, 4);
        assert_eq!((next.package_count, next.total_size, next.next_offset), (1, 7, Some(5)));
        assert!(next.rows.is_empty());
        assert!(client.search(query, 4, ID, &Default::default(), &send).await.is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 9);
    }

    #[tokio::test]
    async fn superseded_and_cancelled_requests_drop_the_pending_fetch() {
        let client = Registry::default();
        let newer = RequestId { sequence: 2, ..ID };
        let waiting = async |_: Url| std::future::pending::<CommandResult<Response>>().await;
        let installed = Default::default();
        let (old, new) = tokio::join!(biased;
            client.search("slow", 0, ID, &installed, &waiting),
            client.search("red & blue", 0, newer, &installed, &registry)
        );
        assert!(old.is_err() && new.is_ok());
        assert!(client.search("slow", 0, ID, &installed, &waiting).await.is_err());
        let (page, ()) = tokio::join!(biased;
            client.search("red & blue", 4, newer, &installed, &waiting),
            async { client.cancel(newer); }
        );
        assert!(page.is_err());
    }

    #[tokio::test]
    async fn rate_limit_blocks_retry_without_repeating_the_request() {
        let client = Registry::default();
        let calls = AtomicUsize::new(0);
        let send = async |_: Url| {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok(http::Response::builder()
                .status(429)
                .header("Retry-After", "30")
                .body("")
                .unwrap()
                .into())
        };
        for _ in 0..2 {
            assert!(
                client
                    .search("", 0, ID, &Default::default(), &send)
                    .await
                    .err()
                    .unwrap()
                    .contains("30")
            );
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(retry_after("Wed, 21 Oct 2015 07:28:00 GMT"), Duration::from_secs(1));
    }

    #[tokio::test]
    async fn filters_only_exact_installed_registry_packages_and_retries_failed_pages() {
        let entry = |source: &str, publisher: &str, name: &str| {
            serde_json::json!({
                "id": "test", "packageId": "p", "variantId": "v", "revision": "r", "look": "dark",
                "highContrast": false, "name": "Duo", "packageName": "Duo", "version": "1.0.0",
                "source": source, "publisher": publisher, "extensionId": name
            })
        };
        let catalog = serde_json::from_value(serde_json::json!({
            "generation": 1, "installed": [
                entry("openvsx", "day", "duo"), entry("openvsx", "night", "other"),
                entry("vsix", "night", "duo")
            ]
        }))
        .unwrap();
        let installed = installed(&catalog);
        let client = Registry::default();
        let query = "red & blue";
        let fail = async |_: Url| Err(NETWORK.to_string());
        assert!(client.search(query, 0, ID, &installed, &fail).await.is_err());
        let page = client.search(query, 0, ID, &installed, &registry).await.unwrap();
        assert_eq!(page.packages.len(), 1);
        assert_eq!(page.packages[0].publisher.as_deref(), Some("night"));
        assert_eq!(page.next_offset, Some(4));
        assert!(client.search(query, 4, ID, &installed, &fail).await.is_err());
        assert!(client.search(query, 4, ID, &installed, &registry).await.is_ok());
    }

    #[tokio::test]
    async fn retry_the_same_page_after_losing_the_network_during_package_fetches() {
        let client = Registry::default();
        let installed = Default::default();
        let search = |url: &Url| {
            let offset = url.query_pairs().last().unwrap().1.parse::<usize>().unwrap();
            let fixtures: Results = serde_json::from_str(SEARCH).unwrap();
            let extensions = match offset {
                0 => &fixtures.extensions[2..3], // Icons only.
                1 => &fixtures.extensions[..2],
                3 => &fixtures.extensions[3..], // Malformed metadata only.
                _ => panic!("unexpected offset: {offset}"),
            };
            ok(serde_json::json!({"offset":0,"totalSize":4,"extensions":extensions}).to_string())
        };
        let send = async |url: Url| {
            if url.path() == "/api/-/search" {
                return Ok(search(&url));
            }
            registry(url).await
        };
        let first = client.search("", 0, ID, &installed, &send).await.unwrap();
        assert!(first.rows.is_empty());
        assert_eq!((first.next_offset, first.failed), (Some(1), 0));
        for stage in ["metadata", "manifest", "partial"] {
            let lose_network = async |url: Url| {
                if url.path() != "/api/-/search"
                    && match stage {
                        "metadata" => true,
                        "manifest" => url.path().ends_with("package.json"),
                        _ => url.path().contains("/day/"),
                    }
                {
                    return Err(NETWORK.into());
                }
                send(url).await
            };
            let result = client.search("", 1, ID, &installed, &lose_network).await;
            if stage == "partial" {
                let page = result.unwrap();
                assert_eq!((page.rows.len(), page.next_offset, page.failed), (2, Some(3), 1));
            } else {
                assert_eq!(result.err().as_deref(), Some(NETWORK));
            }
        }
        let last = client.search("", 3, ID, &installed, &send).await.unwrap();
        assert!(last.rows.is_empty());
        assert_eq!((last.next_offset, last.failed), (None, 1));
    }

    #[tokio::test]
    async fn only_four_concurrent_fetches_and_one_hundred_cached_manifests() {
        let client = Registry::default();
        let active = AtomicUsize::new(0);
        let peak = AtomicUsize::new(0);
        let requests = AtomicUsize::new(0);
        let send = async |url: Url| {
            if url.path() == "/api/-/search" {
                let offset = url.query_pairs().last().unwrap().1.parse::<usize>().unwrap();
                let extensions = (offset..offset + PAGE_SIZE)
                    .map(|i| {
                        serde_json::json!({
                            "name":"duo", "namespace":format!("n{i}"), "version":"2.0.0"
                        })
                    })
                    .collect::<Vec<_>>();
                return Ok(ok(
                    serde_json::json!({"offset":0,"totalSize":120,"extensions":extensions}).to_string(),
                ));
            }
            requests.fetch_add(1, Ordering::SeqCst);
            peak.fetch_max(active.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
            tokio::task::yield_now().await;
            active.fetch_sub(1, Ordering::SeqCst);
            let publisher = url.path().split('/').nth(2).unwrap();
            let template = if url.path().ends_with("package.json") {
                MANIFEST
            } else {
                META
            };
            Ok(ok(template.replace("night", publisher)))
        };
        for offset in (0..120).step_by(PAGE_SIZE) {
            let page = client.search("", offset, ID, &Default::default(), &send).await.unwrap();
            assert_eq!(page.offset, offset);
            assert_eq!(page.next_offset, (offset < 100).then_some(offset + PAGE_SIZE));
            assert_eq!(page.rows.len(), 40);
        }
        assert_eq!(peak.load(Ordering::SeqCst), 4);
        assert_eq!(client.cache.lock().unwrap().len(), 100);
        let cached = Release {
            namespace: "n119".into(),
            name: "duo".into(),
            version: "2.0.0".into(),
        };
        assert!(client.manifest(cached, &send).await.unwrap().is_some());
        assert_eq!(requests.load(Ordering::SeqCst), 240);
        let other = Release {
            namespace: "n119".into(),
            name: "duo".into(),
            version: "3.0.0".into(),
        };
        assert!(client.manifest(other, &send).await.is_err());
        assert_eq!(requests.load(Ordering::SeqCst), 241);
    }

    #[tokio::test]
    async fn reject_mismatched_manifests_and_invalid_ids() {
        let client = Registry::default();
        let send = async |url: Url| {
            if url.path().ends_with("package.json") {
                Ok(ok(MANIFEST.replace("night", "day")))
            } else {
                registry(url).await
            }
        };
        let mut release = Release {
            namespace: "night".into(),
            name: "duo".into(),
            version: "2.0.0".into(),
        };
        for bad in ["..", "//other.org/", "a?a", "%2e%2e"] {
            release.name = bad.into();
            assert!(!release.valid());
        }
        release.name = "duo".into();
        assert!(client.manifest(release, &send).await.is_err());
        assert!(client.cache.lock().unwrap().is_empty());
    }

    fn redirect(location: &str) -> Response {
        http::Response::builder()
            .status(302)
            .header("Location", location)
            .body("")
            .unwrap()
            .into()
    }

    #[tokio::test]
    async fn check_each_redirect_including_relative_and_cdn_targets() {
        let client = Registry::default();
        client.client().unwrap();
        let base = Url::parse(API).unwrap();
        let cdn = "https://openvsx.eclipsecontent.org/duo";
        let send = async |url: Url| match url.path() {
            "/api/" => Ok(redirect("../manifest")),
            "/manifest" => Ok(redirect(cdn)),
            "/duo" => Ok(redirect("package.json")),
            "/package.json" => Ok(ok(MANIFEST)),
            _ => panic!("unexpected fetch: {url}"),
        };
        let (url, body) = client.get(Resource::File, base.clone(), &send).await.unwrap();
        assert_eq!(url.as_str(), "https://openvsx.eclipsecontent.org/package.json");
        assert_eq!(body, MANIFEST.as_bytes());
        assert_eq!(
            client.get(Resource::Api, base.clone(), &send).await.unwrap_err(),
            UNSAFE
        );
        for bad in [
            "//open-vsx.org.evil.invalid",
            "http://open-vsx.org",
            "https://user@open-vsx.org",
            "https://open-vsx.org:8443",
            "//127.0.0.1",
            "file:///tmp",
        ] {
            let send = async |url: Url| {
                assert_eq!(url, base);
                Ok(redirect(bad))
            };
            assert_eq!(
                client.get(Resource::File, base.clone(), &send).await.unwrap_err(),
                UNSAFE
            );
        }
        let calls = AtomicUsize::new(0);
        let cycle = async |_: Url| {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok(redirect("/loop"))
        };
        assert!(client.get(Resource::Api, base, &cycle).await.is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 4);
    }

    #[tokio::test]
    async fn bound_downloads_even_without_content_length() {
        let client = Registry::default();
        assert_eq!(Resource::Archive.limits(), (Duration::from_secs(60), 25 * 1024 * 1024));
        assert_eq!(Resource::File.limits(), (Duration::from_secs(15), 2 * 1024 * 1024));
        let send = async |_: Url| {
            let chunks = stream::iter([Ok::<_, std::io::Error>(vec![0u8; METADATA_LIMIT]), Ok(vec![0])]);
            Ok(http::Response::new(reqwest::Body::wrap_stream(chunks)).into())
        };
        let err = client
            .get(Resource::File, Url::parse(API).unwrap(), &send)
            .await
            .unwrap_err();
        assert!(err.contains("size limit"));
    }
}
