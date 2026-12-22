//! Registry searches fetch pinned manifests only. URLs never cross the IPC boundary.
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use futures_util::{StreamExt, stream};
use reqwest::{Client, Response, StatusCode, Url, header};
use serde::{Deserialize, Serialize};
use tauri::{State, WebviewWindow};
use tokio::sync::oneshot;
use uuid::Uuid;

use super::{
    ThemeCatalog,
    archive::ARCHIVE_LIMIT,
    discovery::Summary,
    install::{Prepared, digest},
    parse,
    source::{CandidatePackage, ThemeSource, inspect_theme_source},
};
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

#[derive(Clone, Deserialize, PartialEq)]
struct Release {
    namespace: String,
    name: String,
    version: String,
}

impl Release {
    fn installed(catalog: &ThemeCatalog, package_id: &str, revision: &str) -> CommandResult<Self> {
        let entry = catalog
            .installed
            .iter()
            .find(|t| t.package_id == package_id && t.revision == revision && t.source == "openvsx")
            .ok_or("The installed copy changed. Open Theme Details again.")?;
        let invalid = "Missing or invalid Open VSX package identity.";
        let release = Self {
            namespace: entry.publisher.clone().ok_or(invalid)?,
            name: entry.extension_id.clone().ok_or(invalid)?,
            version: entry.version.clone().ok_or(invalid)?,
        };
        release.valid().then_some(release).ok_or_else(|| invalid.into())
    }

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

pub(super) fn newer_stable(current: &str, next: &str) -> CommandResult<bool> {
    let version = |s: &str| semver::Version::parse(s).map_err(|_| "Invalid Open VSX package version.");
    let current = version(current)?;
    let next = version(next)?;
    Ok(next.pre.is_empty() && next.cmp_precedence(&current).is_gt())
}

#[derive(Deserialize)]
struct Metadata {
    #[serde(flatten)]
    release: Release,
    #[serde(default, rename = "preRelease")]
    pre_release: bool,
    files: Files,
}

#[derive(Deserialize)]
struct Files {
    manifest: String,
    download: Option<String>,
    sha256: Option<String>,
}

type Identity = (String, String);
const CHANGED: &str = "The Open VSX source changed. Review the new version before installing.";

// A small receipt for each visible result survives eviction from the manifest cache.
// Never take a URL, identity, path or expected digest from the webview.
#[derive(Clone)]
struct Pin {
    release: Release,
    fingerprint: String,
    update_checksum: Option<String>,
}

impl Pin {
    fn new(package: &CandidatePackage) -> Self {
        let paths = package.variants.iter().map(|v| &v.path).collect::<Vec<_>>();
        let data = (
            &package.publisher,
            &package.name,
            &package.version,
            &package.display_name,
            &package.license,
            &package.variants,
            paths,
        );
        Self {
            release: Release {
                namespace: package.publisher.clone().unwrap(),
                name: package.name.clone(),
                version: package.version.clone().unwrap(),
            },
            fingerprint: digest(&serde_json::to_vec(&data).expect("manifest fields")),
            update_checksum: None,
        }
    }

    fn validate(&self, package: &CandidatePackage) -> CommandResult<()> {
        if self.release.matches(package) && self.fingerprint == Self::new(package).fingerprint {
            return Ok(());
        }
        Err(CHANGED.into())
    }
}

#[derive(Clone)]
pub(super) struct Download {
    pub(super) prepared: Arc<Prepared>,
    search: RequestId,
    checksum: String,
    pub(super) update: bool,
}

// Owned by Imports, so closing the picker releases everything even on an OS or owner change.
// Keep normalized data only. Neither the archive nor a temporary directory survives inspection.
#[derive(Default)]
pub(super) struct Downloads(VecDeque<Download>);

impl Downloads {
    pub(super) fn get(&self, key: &str) -> Option<Download> {
        self.0.iter().find(|d| d.prepared.package.key == key).cloned()
    }

    fn remember(&mut self, download: Download) -> CommandResult<()> {
        const LIMIT: usize = 3 * ARCHIVE_LIMIT;
        if download.prepared.bytes > LIMIT {
            return Err("Prepared theme data exceeds 75 MiB.".into());
        }
        self.0
            .retain(|d| d.prepared.package.key != download.prepared.package.key);
        self.0.push_back(download);
        while self.0.len() > 3 || self.0.iter().map(|d| d.prepared.bytes).sum::<usize>() > LIMIT {
            self.0.pop_front();
        }
        Ok(())
    }
}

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
    pins: HashMap<String, Pin>,
    selected: Option<(u64, String)>,
    cancel: Option<oneshot::Sender<()>>,
}

#[derive(Default)]
pub(crate) struct Registry {
    key_seed: OnceLock<Uuid>,
    client: Mutex<Option<Client>>,
    retry_at: Mutex<Option<Instant>>,
    cache: Mutex<VecDeque<Arc<CandidatePackage>>>,
    active: Mutex<Search>,
    preparing: tokio::sync::Mutex<()>,
}

#[derive(Clone, Copy)]
enum Resource {
    Api,
    File,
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

async fn request(client: &Client, url: Url) -> CommandResult<Response> {
    client.get(url).send().await.map_err(|_| NETWORK.into())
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

    async fn metadata<F: Future<Output = CommandResult<Response>> + Send>(
        &self,
        release: &Release,
        latest: bool,
        send: &(impl Fn(Url) -> F + Sync),
    ) -> CommandResult<(Url, Metadata)> {
        let mut path = format!("{}/{}", release.namespace, release.name);
        if !latest {
            path.push('/');
            path.push_str(&release.version);
        }
        let url = Url::parse(API).unwrap().join(&path).map_err(|_| INVALID)?;
        let (base, bytes) = self.get(Resource::Api, url, send).await?;
        let meta: Metadata = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
        if !meta.release.valid() || meta.release.namespace != release.namespace || meta.release.name != release.name {
            return Err(INVALID.into());
        }
        if !latest && meta.release.version != release.version {
            return Err(CHANGED.into());
        }
        Ok((base, meta))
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
        let (base, meta) = self.metadata(&release, false, send).await?;
        self.read_manifest(base, meta, send).await
    }

    async fn read_manifest<F: Future<Output = CommandResult<Response>> + Send>(
        &self,
        base: Url,
        meta: Metadata,
        send: &(impl Fn(Url) -> F + Sync),
    ) -> CommandResult<Option<Arc<CandidatePackage>>> {
        let Metadata { release, files, .. } = meta;
        if files.manifest.trim().is_empty() {
            return Err(INVALID.into());
        }
        let url = base.join(&files.manifest).map_err(|_| UNSAFE)?;
        let (_, bytes) = self.get(Resource::File, url, send).await?;
        let mut package = match parse::manifest(bytes, None, "openvsx") {
            Err(message) if message == parse::NO_THEMES => return Ok(None),
            package => package?,
        };
        if !release.matches(&package) {
            return Err(INVALID.into());
        }
        // The same exact release and manifest keep their temporary ID across
        // eviction and new queries without keeping an unbounded table of keys.
        let seed = self.key_seed.get_or_init(Uuid::new_v4);
        let key = digest(format!("{seed}/{}", Pin::new(&package).fingerprint).as_bytes());
        package.key = Uuid::parse_str(&key[..32]).unwrap().to_string();
        let package = Arc::new(package);
        let mut cache = self.cache.lock().expect("registry lock");
        cache.retain(|p| !release.matches(p));
        if cache.len() == 100 {
            cache.pop_front();
        }
        cache.push_back(package.clone());
        Ok(Some(package))
    }

    async fn refresh<F: Future<Output = CommandResult<Response>> + Send>(
        &self,
        id: RequestId,
        key: &str,
        send: &(impl Fn(Url) -> F + Sync),
    ) -> CommandResult<Arc<CandidatePackage>> {
        let pin = {
            let active = self.active.lock().expect("registry lock");
            if active.id != id {
                return Err(EXPIRED.into());
            }
            // An update must retain its checksum. Only a fresh check can replace it.
            active
                .pins
                .get(key)
                .filter(|pin| pin.update_checksum.is_none())
                .ok_or(EXPIRED)?
                .clone()
        };
        // Search can lag behind a release. Read the publisher's exact extension
        // directly, bypassing both the search index and cached manifest.
        let (base, meta) = self.metadata(&pin.release, true, send).await?;
        let package = self.read_manifest(base, meta, send).await?.ok_or(parse::NO_THEMES)?;
        let mut active = self.active.lock().expect("registry lock");
        if active.id != id || active.pins.remove(key).is_none() {
            return Err(EXPIRED.into());
        }
        active.pins.insert(package.key.clone(), Pin::new(&package));
        Ok(package)
    }

    async fn checksum<F: Future<Output = CommandResult<Response>> + Send>(
        &self,
        url: Option<&Url>,
        send: &(impl Fn(Url) -> F + Sync),
    ) -> CommandResult<String> {
        let url = url.ok_or("Open VSX did not provide a SHA-256 checksum.")?;
        let (_, bytes) = self.get(Resource::File, url.clone(), send).await?;
        if bytes.len() != 64 || !bytes.iter().all(u8::is_ascii_hexdigit) {
            return Err("Invalid Open VSX SHA-256 checksum.".into());
        }
        Ok(String::from_utf8(bytes).unwrap().to_ascii_lowercase())
    }

    async fn archive_info<F: Future<Output = CommandResult<Response>> + Send>(
        &self,
        base: &Url,
        files: &Files,
        send: &(impl Fn(Url) -> F + Sync),
    ) -> CommandResult<(Url, String)> {
        let url = |value: &str| base.join(value).map_err(|_| UNSAFE);
        let checksum = files
            .sha256
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(url)
            .transpose()?;
        let checksum = self.checksum(checksum.as_ref(), send).await?;
        let archive = url(files
            .download
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .ok_or("Missing Open VSX archive.")?)?;
        Resource::Archive.check(&archive)?;
        Ok((archive, checksum))
    }

    async fn download<F: Future<Output = CommandResult<Response>> + Send>(
        &self,
        pin: Pin,
        key: String,
        variant: &str,
        search: RequestId,
        cached: Option<Download>,
        send: &(impl Fn(Url) -> F + Sync),
    ) -> CommandResult<Download> {
        if let Some(download) = &cached
            && download.search == search
        {
            return Ok(download.clone());
        }
        let manifest = self.manifest(pin.release.clone(), send).await?.ok_or(CHANGED)?;
        pin.validate(&manifest)?;
        if !manifest.variants.iter().any(|v| v.variant_id == variant) {
            return Err("Theme variant unavailable.".into());
        }
        let (base, meta) = self.metadata(&pin.release, false, send).await?;
        let (url, checksum) = self.archive_info(&base, &meta.files, send).await?;
        let update = pin.update_checksum.is_some();
        if pin
            .update_checksum
            .is_some_and(|expected| meta.pre_release || expected != checksum)
        {
            return Err(CHANGED.into());
        }
        if let Some(download) = cached
            && download.checksum == checksum
        {
            return Ok(Download {
                search,
                update,
                ..download
            });
        }
        let (_, bytes) = self.get(Resource::Archive, url, send).await?;
        tokio::task::spawn_blocking(move || {
            if digest(&bytes) != checksum {
                return Err("Open VSX SHA-256 checksum mismatch.".into());
            }
            let mut package = inspect_theme_source(ThemeSource::OpenVsx(bytes))?;
            // Localized labels can differ when a VSIX supplies package.nls.json.
            if !pin.release.matches(&package)
                || manifest.variants.len() != package.variants.len()
                || manifest.variants.iter().zip(&package.variants).any(|(a, b)| {
                    a.variant_id != b.variant_id
                        || a.path != b.path
                        || a.look != b.look
                        || a.high_contrast != b.high_contrast
                })
            {
                return Err("The VSIX does not match the Open VSX manifest.".into());
            }
            package.key = key;
            Ok(Download {
                prepared: Arc::new(Prepared::new(package)?),
                search,
                checksum,
                update,
            })
        })
        .await
        .map_err(|e| e.to_string())?
    }

    pub(super) async fn verify(&self, download: &Download) -> CommandResult<()> {
        let client = self.client()?;
        self.verify_with(download, &|url| request(&client, url)).await
    }

    async fn verify_with<F: Future<Output = CommandResult<Response>> + Send>(
        &self,
        download: &Download,
        send: &(impl Fn(Url) -> F + Sync),
    ) -> CommandResult<()> {
        let release = Pin::new(&download.prepared.package).release;
        let (base, meta) = self.metadata(&release, true, send).await?;
        if meta.release != release || (download.update && meta.pre_release) {
            return Err(CHANGED.into());
        }
        let (_, checksum) = self.archive_info(&base, &meta.files, send).await?;
        if checksum != download.checksum {
            self.cache
                .lock()
                .expect("registry lock")
                .retain(|p| !release.matches(p));
            return Err(CHANGED.into());
        }
        Ok(())
    }

    fn selected(&self, id: RequestId, candidate: &str) -> bool {
        let active = self.active.lock().expect("registry lock");
        active.id == id && active.selected.as_ref().is_some_and(|(_, key)| key == candidate)
    }

    async fn prepare<F: Future<Output = CommandResult<Response>> + Send>(
        &self,
        session: &Session,
        reservation: RequestId,
        candidate: String,
        variant: &str,
        check: impl Fn(Option<u64>) -> CommandResult<()>,
        send: &(impl Fn(Url) -> F + Sync),
    ) -> CommandResult<Summary> {
        let RequestId { session_id, sequence } = reservation;
        check(Some(sequence))?;
        let (pin, search) = {
            let mut active = self.active.lock().expect("registry lock");
            if active.id.session_id != session_id || active.selected.as_ref().is_some_and(|(seq, _)| *seq > sequence) {
                return Err(EXPIRED.into());
            }
            let pin = active.pins.get(&candidate).ok_or(EXPIRED)?.clone();
            active.selected = Some((sequence, candidate.clone()));
            (pin, active.id)
        };
        // Two variants can overlap while the first archive is still in flight. Let
        // the first fill the cache, but only publish the newest reservation.
        let _guard = self.preparing.lock().await;
        check(Some(sequence))?;
        let cached = session.imports.lock().expect("session lock").downloads.get(&candidate);
        let download = {
            let cancelled = async {
                loop {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    if check(None).is_err() || !self.selected(search, &candidate) {
                        break;
                    }
                }
            };
            tokio::select! {
                _ = cancelled => return Err(EXPIRED.into()),
                result = self.download(pin, candidate.clone(), variant, search, cached, send) => result?,
            }
        };
        let _writes = session.settings_writes.lock().await;
        check(None)?;
        let package = download.prepared.clone();
        if !package.entries.iter().any(|e| e.variant_id == variant) {
            return Err("Theme variant unavailable.".into());
        }
        if !self.selected(search, &candidate) {
            return Err(EXPIRED.into());
        }
        let mut imports = session.imports.lock().expect("session lock");
        imports.downloads.remember(download)?;
        check(Some(sequence))?;
        let summary = Summary::new(&package, session);
        imports.current = Some(package);
        Ok(summary)
    }

    pub(crate) fn end_session(&self) {
        self.cache.lock().expect("registry lock").clear();
        let mut active = self.active.lock().expect("registry lock");
        *active = Search {
            id: active.id,
            ..Default::default()
        };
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

    // Checks and searches share the same picker and cancellation sequence. Only
    // an explicit check can grant a preview of an already installed extension.
    async fn check_update<F: Future<Output = CommandResult<Response>> + Send>(
        &self,
        id: RequestId,
        release: &Release,
        send: &(impl Fn(Url) -> F + Sync),
    ) -> CommandResult<Option<Arc<CandidatePackage>>> {
        let (tx, rx) = oneshot::channel();
        {
            let mut active = self.active.lock().expect("registry lock");
            if id <= active.id {
                return Err(EXPIRED.into());
            }
            *active = Search {
                id,
                cancel: Some(tx),
                ..Default::default()
            };
        }
        let check = async {
            let (base, meta) = self.metadata(release, true, send).await?;
            if meta.pre_release || !newer_stable(&release.version, &meta.release.version)? {
                return Ok(None);
            }
            let (_, checksum) = self.archive_info(&base, &meta.files, send).await?;
            let package = self.read_manifest(base, meta, send).await?.ok_or(parse::NO_THEMES)?;
            Ok::<_, String>(Some((package, checksum)))
        };
        let result = tokio::select! {
            biased;
            _ = rx => return Err(EXPIRED.into()),
            result = check => result,
        };
        let mut active = self.active.lock().expect("registry lock");
        if active.id != id || active.cancel.take().is_none() {
            return Err(EXPIRED.into());
        }
        let Some((package, checksum)) = result? else {
            return Ok(None);
        };
        let mut pin = Pin::new(&package);
        pin.update_checksum = Some(checksum);
        active.pins.insert(package.key.clone(), pin);
        Ok(Some(package))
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
        for package in &page.packages {
            active.pins.insert(package.key.clone(), Pin::new(package));
        }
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
pub(crate) async fn check_theme_update(
    window: WebviewWindow,
    session: State<'_, Session>,
    registry: State<'_, Registry>,
    request_id: RequestId,
    package_id: String,
    revision: String,
) -> CommandResult<Option<Arc<CandidatePackage>>> {
    preview::check_owner(&session, window.label(), request_id.session_id, None)?;
    let release = Release::installed(&session.themes.lock().expect("session lock"), &package_id, &revision)?;
    let client = registry.client()?;
    let update = registry
        .check_update(request_id, &release, &|url| request(&client, url))
        .await?;
    preview::check_owner(&session, window.label(), request_id.session_id, None)?;
    Ok(update)
}

#[tauri::command]
pub(crate) async fn refresh_theme_package(
    window: WebviewWindow,
    session: State<'_, Session>,
    registry: State<'_, Registry>,
    request_id: RequestId,
    candidate: String,
) -> CommandResult<Arc<CandidatePackage>> {
    preview::check_owner(&session, window.label(), request_id.session_id, None)?;
    let client = registry.client()?;
    let package = registry
        .refresh(request_id, &candidate, &|url| request(&client, url))
        .await?;
    preview::check_owner(&session, window.label(), request_id.session_id, None)?;
    Ok(package)
}

#[tauri::command]
pub(crate) async fn prepare_theme_package(
    window: WebviewWindow,
    session: State<'_, Session>,
    registry: State<'_, Registry>,
    session_id: u64,
    sequence: u64,
    candidate: String,
    variant: String,
) -> CommandResult<Summary> {
    let owner = window.label();
    preview::check_owner(&session, owner, session_id, Some(sequence))?;
    let client = registry.client()?;
    registry
        .prepare(
            &session,
            RequestId { session_id, sequence },
            candidate,
            &variant,
            |seq| preview::check_owner(&session, owner, session_id, seq),
            &|url| request(&client, url),
        )
        .await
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
    let send = |url| request(&client, url);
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

    fn archive(manifest: &str) -> Vec<u8> {
        use std::io::{Cursor, Write};
        use zip::{ZipWriter, write::SimpleFileOptions};
        let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
        for (file, data) in [
            ("package.json", manifest),
            ("themes/dark.json", r##"{"colors":{"editor.background":"#112233"}}"##),
            ("themes/soft.json", r##"{"colors":{"editor.background":"#778899"}}"##),
        ] {
            archive
                .start_file(format!("extension/{file}"), SimpleFileOptions::default())
                .unwrap();
            archive.write_all(data.as_bytes()).unwrap();
        }
        archive.finish().unwrap().into_inner()
    }

    async fn duo(client: &Registry) -> Arc<CandidatePackage> {
        let page = client
            .search("red & blue", 0, ID, &Default::default(), &registry)
            .await
            .unwrap();
        page.packages
            .into_iter()
            .find(|p| p.publisher.as_deref() == Some("night"))
            .unwrap()
    }

    #[tokio::test]
    async fn update_checks_only_the_installed_extension_and_pins_the_stable_release() {
        let client = Registry::default();
        let profile = Session::default();
        let root = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let previous = archive(&MANIFEST.replace("2.0.0", "1.9.0"));
        let old = Prepared::new(inspect_theme_source(ThemeSource::OpenVsx(previous)).unwrap()).unwrap();
        let soft = &old.entries[0];
        let (catalog, settings) = old
            .apply(
                root.path(),
                &ThemeCatalog::default(),
                "oxbow.theme.dark",
                &soft.variant_id,
                Ok,
            )
            .unwrap();
        let release = Release::installed(&catalog, &soft.package_id, &soft.revision).unwrap();
        assert!(Release::installed(&catalog, &soft.package_id, "stale").is_err());
        let mut local = catalog.clone();
        for entry in &mut local.installed {
            entry.source = "vsix".into();
        }
        assert!(Release::installed(&local, &soft.package_id, &soft.revision).is_err());
        let request_id = |sequence| RequestId { sequence, ..ID };
        for (i, version) in ["1.9.0", "1.9.0+build", "1.8.9", "2.0.0-rc.1", "1.10.0"]
            .iter()
            .enumerate()
        {
            let send = async |url: Url| {
                assert_eq!(url.path(), "/api/night/duo");
                let mut meta = serde_json::from_str::<serde_json::Value>(META).unwrap();
                meta["version"] = (*version).into();
                meta["preRelease"] = (i == 4).into();
                Ok(ok(meta.to_string()))
            };
            assert!(
                client
                    .check_update(request_id(i as u64 + 1), &release, &send)
                    .await
                    .unwrap()
                    .is_none()
            );
        }
        for (i, status) in [404, 503].into_iter().enumerate() {
            let send = async |_: Url| Ok(http::Response::builder().status(status).body("").unwrap().into());
            assert!(
                client
                    .check_update(request_id(6 + i as u64), &release, &send)
                    .await
                    .is_err()
            );
        }
        let wrong = async |_: Url| Ok(ok(META.replace("night", "other")));
        assert!(client.check_update(request_id(8), &release, &wrong).await.is_err());
        assert_eq!(ThemeCatalog::read(root.path()).unwrap(), catalog);

        let manifest = MANIFEST.replace("2.0.0", "1.10.0").replace("Duo Soft", "Duo Gentle");
        let bytes = archive(&manifest);
        let send = async |url: Url| match url.path() {
            "/api/night/duo" | "/api/night/duo/1.10.0" => Ok(ok(META.replace("2.0.0", "1.10.0"))),
            path if path.ends_with("package.json") => Ok(ok(&manifest)),
            path if path.ends_with(".sha256") => Ok(ok(digest(&bytes))),
            path if path.ends_with(".vsix") => Ok(http::Response::new(bytes.clone()).into()),
            path => panic!("unexpected request: {path}"),
        };
        let package = client
            .check_update(request_id(9), &release, &send)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(package.version.as_deref(), Some("1.10.0"));
        let prerelease = async |url: Url| {
            if matches!(url.path(), "/api/night/duo" | "/api/night/duo/1.10.0") {
                let mut meta = serde_json::from_str::<serde_json::Value>(&META.replace("2.0.0", "1.10.0")).unwrap();
                meta["preRelease"] = true.into();
                return Ok(ok(meta.to_string()));
            }
            send(url).await
        };
        // A search refresh must never turn a checked offer into an ordinary install.
        assert_eq!(
            client
                .refresh(request_id(9), &package.key, &prerelease)
                .await
                .unwrap_err(),
            EXPIRED
        );
        assert_eq!(
            client
                .prepare(
                    &profile,
                    ID,
                    package.key.clone(),
                    &soft.variant_id,
                    |_| Ok(()),
                    &prerelease
                )
                .await
                .err()
                .unwrap(),
            CHANGED
        );
        let changed = async |url: Url| {
            if url.path().ends_with(".sha256") {
                return Ok(ok("0".repeat(64)));
            }
            send(url).await
        };
        assert_eq!(
            client
                .prepare(
                    &profile,
                    ID,
                    package.key.clone(),
                    &soft.variant_id,
                    |_| Ok(()),
                    &changed
                )
                .await
                .err()
                .unwrap(),
            CHANGED
        );
        client
            .prepare(&profile, ID, package.key.clone(), &soft.variant_id, |_| Ok(()), &send)
            .await
            .unwrap();
        let download = profile.imports.lock().unwrap().downloads.get(&package.key).unwrap();
        let selected = &download.prepared.entries[0];
        let trial = format!("trial-{}", selected.revision);
        let (planning, applying) = {
            let imports = profile.imports.lock().unwrap();
            assert!(
                imports
                    .review(&package.key, &selected.variant_id, &selected.id, &trial)
                    .is_err()
            );
            (
                imports.review_package(&package.key, &selected.id, &trial).unwrap(),
                imports.review_current(&selected.id, &trial).unwrap(),
            )
        };
        let next = planning.recheck().unwrap();
        let plan =
            super::super::install::Plan::read(root.path(), &catalog, &soft.package_id, &soft.revision, Some(&next))
                .unwrap();
        assert_eq!(client.verify_with(&download, &prerelease).await.unwrap_err(), CHANGED);
        assert_eq!(client.verify_with(&download, &changed).await.unwrap_err(), CHANGED);
        assert_eq!(ThemeCatalog::read(root.path()).unwrap(), catalog);
        client.verify_with(&download, &send).await.unwrap();
        let approved = applying.recheck().unwrap();
        plan.apply(root.path(), &catalog, Some(approved), || Ok(()), |_| Ok(()))
            .unwrap();
        let reopened = ThemeCatalog::read(root.path()).unwrap();
        let installed = reopened.entry(&soft.id).unwrap();
        assert_eq!(installed.version.as_deref(), Some("1.10.0"));
        assert_eq!(installed.name, "Duo Gentle");
        assert_ne!(installed.revision, soft.revision);
        assert_eq!(
            crate::settings::read(&root.path().join("settings.json")).unwrap(),
            settings.values
        );
    }

    #[tokio::test]
    async fn overlapping_variants_share_a_verified_archive_after_manifest_eviction() {
        let client = Registry::default();
        let package = duo(&client).await;
        client.cache.lock().unwrap().clear();
        let root = oxbow_core::cli::private_temp_folder("theme-").unwrap();
        let profile = Session::default();
        let bytes = archive(MANIFEST);
        let requests = AtomicUsize::new(0);
        let selected = AtomicUsize::new(1);
        let entered = tokio::sync::Notify::new();
        let resume = tokio::sync::Notify::new();
        let send = async |url: Url| {
            if url.path().ends_with(".vsix") {
                assert_eq!(requests.fetch_add(1, Ordering::SeqCst), 0);
                entered.notify_one();
                resume.notified().await;
                return Ok(http::Response::new(bytes.clone()).into());
            }
            if url.path().ends_with(".sha256") {
                return Ok(ok(digest(&bytes).to_uppercase()));
            }
            if url.path() == "/api/night/duo" {
                return Ok(ok(META));
            }
            registry(url).await
        };
        let check = |seq: Option<u64>| {
            if seq.is_some_and(|s| s as usize != selected.load(Ordering::SeqCst)) {
                Err(EXPIRED.into())
            } else {
                Ok(())
            }
        };
        let prepare = |sequence, index: usize| {
            client.prepare(
                &profile,
                RequestId { sequence, ..ID },
                package.key.clone(),
                &package.variants[index].variant_id,
                check,
                &send,
            )
        };
        let (first, second) = tokio::join!(prepare(1, 1), async {
            entered.notified().await;
            assert!(profile.settings_writes.try_lock().is_ok());
            selected.store(2, Ordering::SeqCst);
            resume.notify_one();
            prepare(2, 0).await
        });
        assert_eq!(first.err().unwrap(), EXPIRED);
        second.unwrap();
        prepare(2, 1).await.unwrap();
        assert_eq!(client.cache.lock().unwrap().front().unwrap().key, package.key);
        // Replacing the query drops its pins. The prepared release must still
        // map back to the same ID when the short manifest cache has expired.
        client.cache.lock().unwrap().clear();
        let newer = RequestId { sequence: 2, ..ID };
        let page = client
            .search("red & blue", 0, newer, &Default::default(), &send)
            .await
            .unwrap();
        assert!(page.packages.iter().any(|p| p.key == package.key));
        prepare(2, 0).await.unwrap();
        assert_eq!(requests.load(Ordering::SeqCst), 1);
        let download = profile.imports.lock().unwrap().downloads.get(&package.key).unwrap();
        let soft = &download.prepared.entries[0];
        assert_eq!(soft.name, "Duo Soft");
        assert_eq!(soft.sample.as_ref().unwrap()[0].as_deref(), Some("#778899"));
        let other = &download.prepared.entries[1];
        assert_eq!(other.sample.as_ref().unwrap()[0].as_deref(), Some("#112233"));
        let trial = format!("trial-{}", soft.revision);
        {
            let imports = profile.imports.lock().unwrap();
            assert!(imports.review_package(&package.key, &soft.id, &trial).is_err());
            assert!(imports.review_current(&soft.id, &trial).is_err());
        }
        let review = profile
            .imports
            .lock()
            .unwrap()
            .review(&package.key, &soft.variant_id, &soft.id, &trial)
            .unwrap();
        client.verify_with(&download, &send).await.unwrap();
        assert_eq!(requests.load(Ordering::SeqCst), 1);
        assert!(root.path().read_dir().unwrap().next().is_none());
        let approved = review.recheck().unwrap();
        let (catalog, settings) = approved
            .apply(
                root.path(),
                &ThemeCatalog::default(),
                "oxbow.theme.dark",
                &soft.variant_id,
                Ok,
            )
            .unwrap();
        let installed = &catalog.installed[0];
        assert_eq!(settings.values["oxbow.theme.dark"], installed.id);
        assert_eq!(installed.variant_id, soft.variant_id);
        assert_eq!(catalog.installed.len(), 2);
        assert_eq!(catalog.installed[0].revision, soft.revision);
        assert_eq!(ThemeCatalog::read(root.path()).unwrap(), catalog);

        // A failed Trash operation leaves the old revision behind. The cached search
        // result must still be installable without reusing that directory.
        use super::super::install::{Change, Plan};
        let plan = Plan::read(root.path(), &catalog, &installed.package_id, &installed.revision, None).unwrap();
        let Change::Applied(empty, _, Some(_)) = plan
            .apply(
                root.path(),
                &catalog,
                None,
                || Ok(()),
                |_| Err("Trash unavailable".into()),
            )
            .unwrap()
        else {
            panic!("expected a removal with a warning");
        };
        let review = profile
            .imports
            .lock()
            .unwrap()
            .review(&package.key, &soft.variant_id, &soft.id, &trial)
            .unwrap();
        let (again, settings) = review
            .recheck()
            .unwrap()
            .apply(root.path(), &empty, "oxbow.theme.dark", &soft.variant_id, Ok)
            .unwrap();
        assert_ne!(again.installed[0].package_id, installed.package_id);
        assert_eq!(settings.values["oxbow.theme.dark"], again.installed[0].id);
        assert_eq!(again.installed.len(), 2);
        assert!(
            again
                .installed
                .iter()
                .all(|e| e.package_id == again.installed[0].package_id)
        );
        assert!(installed.payload(root.path()).unwrap().is_some());
        assert!(again.installed[0].payload(root.path()).unwrap().is_some());
        let changed = async |url: Url| {
            assert_eq!(url.path(), "/api/night/duo");
            Ok(ok(META.replace("2.0.0", "2.1.0")))
        };
        assert_eq!(client.verify_with(&download, &changed).await.unwrap_err(), CHANGED);
        let tampered = async |url: Url| {
            if url.path().ends_with(".sha256") {
                return Ok(ok("0".repeat(64)));
            }
            send(url).await
        };
        assert_eq!(client.verify_with(&download, &tampered).await.unwrap_err(), CHANGED);
    }

    #[tokio::test]
    async fn refresh_uses_exact_second_page_identity_even_if_search_still_lists_an_old_version() {
        let client = Registry::default();
        let stale = async |url: Url| {
            if url.path() == "/api/-/search" {
                let publisher = if url.query().unwrap().ends_with("offset=0") {
                    "day"
                } else {
                    "night"
                };
                return Ok(ok(serde_json::json!({"offset":0,"totalSize":2,"extensions":[
                    {"namespace":publisher,"name":"duo","version":"2.0.0"}
                ]})
                .to_string()));
            }
            registry(url).await
        };
        let first = client.search("duo", 0, ID, &Default::default(), &stale).await.unwrap();
        let second = client.search("duo", 1, ID, &Default::default(), &stale).await.unwrap();
        let old = &second.packages[0];
        let wrong = async |_: Url| Ok(ok(META.replace("night", "day")));
        assert!(client.refresh(ID, &old.key, &wrong).await.is_err());
        let latest = async |url: Url| {
            Ok(match url.path() {
                "/api/night/duo" => ok(META.replace("2.0.0", "2.1.0")),
                "/api/night/duo/2.1.0/file/package.json" => ok(MANIFEST.replace("2.0.0", "2.1.0")),
                _ => panic!("unexpected fetch during refresh: {url}"),
            })
        };
        let updated = client.refresh(ID, &old.key, &latest).await.unwrap();
        assert_ne!(old.key, updated.key);
        assert_eq!(updated.version.as_deref(), Some("2.1.0"));
        assert_eq!(updated.variants[0].variant_id, old.variants[0].variant_id);
        let active = client.active.lock().unwrap();
        assert!(active.pins.contains_key(&first.packages[0].key));
        assert!(active.pins.contains_key(&updated.key));
        assert!(!active.pins.contains_key(&old.key));
    }

    #[tokio::test]
    async fn refocused_package_with_changed_checksum_gets_fresh_content() {
        let client = Registry::default();
        let package = duo(&client).await;
        let requests = AtomicUsize::new(0);
        let load = async |search, cached, data: Vec<u8>| {
            let send = async |url: Url| {
                if url.path().ends_with(".sha256") {
                    return Ok(ok(digest(&data)));
                }
                if url.path().ends_with(".vsix") {
                    requests.fetch_add(1, Ordering::SeqCst);
                    return Ok(http::Response::new(data.clone()).into());
                }
                registry(url).await
            };
            client
                .download(
                    Pin::new(&package),
                    package.key.clone(),
                    &package.variants[0].variant_id,
                    search,
                    cached,
                    &send,
                )
                .await
                .unwrap()
        };
        let first = load(ID, None, archive(MANIFEST)).await;
        let previous = first.checksum.clone();
        let second = load(
            RequestId { sequence: 2, ..ID },
            Some(first),
            archive(&format!("{MANIFEST} ")),
        )
        .await;
        assert_ne!(second.checksum, previous);
        assert_eq!(requests.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn cancel_drops_archive_io_and_never_grants_a_preview() {
        let client = Registry::default();
        let package = duo(&client).await;
        let profile = Session::default();
        let send = async |url: Url| {
            if url.path().ends_with(".vsix") {
                client.cancel(ID);
                return std::future::pending().await;
            }
            if url.path().ends_with(".sha256") {
                return Ok(ok("0".repeat(64)));
            }
            registry(url).await
        };
        let request = client.prepare(
            &profile,
            ID,
            package.key.clone(),
            &package.variants[0].variant_id,
            |_| Ok(()),
            &send,
        );
        let result = tokio::time::timeout(Duration::from_secs(2), request).await.unwrap();
        assert_eq!(result.err().unwrap(), EXPIRED);
        assert!(profile.imports.lock().unwrap().downloads.0.is_empty());
        assert!(profile.imports.lock().unwrap().current.is_none());
    }

    #[tokio::test]
    async fn reject_changed_publisher_extension_version_path_and_digest() {
        let client = Registry::default();
        let package = duo(&client).await;
        for manifest in [
            MANIFEST.replace("night", "other"),
            MANIFEST.replace("duo", "alias"),
            MANIFEST.replace("2.0.0", "2.0.1"),
            MANIFEST
                .replace("soft.json", "dark.json")
                .replace("\"label\": \"Duo Soft\"", "\"id\": \"other\""),
            MANIFEST.into(),
        ] {
            let bytes = archive(&manifest);
            let mismatch = manifest == MANIFEST;
            let send = async |url: Url| {
                if url.path().ends_with(".sha256") {
                    return Ok(ok(if mismatch { "0".repeat(64) } else { digest(&bytes) }));
                }
                if url.path().ends_with(".vsix") {
                    return Ok(http::Response::new(bytes.clone()).into());
                }
                registry(url).await
            };
            let result = client
                .download(
                    Pin::new(&package),
                    package.key.clone(),
                    &package.variants[0].variant_id,
                    ID,
                    None,
                    &send,
                )
                .await;
            let message = result.err().unwrap();
            assert!(
                message.contains(if mismatch { "SHA-256" } else { "manifest" }),
                "{message}"
            );
        }
    }

    #[test]
    fn normalized_cache_is_bounded_reuses_active_packages_and_drops_on_close() {
        let mut imports = super::super::discovery::Imports::default();
        let make = |key: &str, size| {
            let mut package = inspect_theme_source(ThemeSource::OpenVsx(archive(MANIFEST))).unwrap();
            package.key = key.into();
            let mut prepared = Prepared::new(package).unwrap();
            prepared.bytes = size;
            Download {
                prepared: Arc::new(prepared),
                search: ID,
                checksum: String::new(),
                update: false,
            }
        };
        for key in ["a", "b", "c"] {
            imports.downloads.remember(make(key, ARCHIVE_LIMIT)).unwrap();
        }
        let first = imports.downloads.get("a").unwrap();
        let weak = Arc::downgrade(&first.prepared);
        imports.downloads.remember(first).unwrap();
        imports.downloads.remember(make("d", 1)).unwrap();
        assert_eq!(imports.downloads.0.len(), 3);
        assert!(imports.downloads.get("b").is_none());
        imports.downloads.remember(make("e", ARCHIVE_LIMIT + 1)).unwrap();
        assert_eq!(imports.downloads.0.len(), 3);
        imports.downloads.remember(make("f", 2 * ARCHIVE_LIMIT)).unwrap();
        assert_eq!(imports.downloads.0.len(), 1);
        assert!(imports.downloads.remember(make("g", 3 * ARCHIVE_LIMIT + 1)).is_err());
        assert!(weak.upgrade().is_none());
        let last = Arc::downgrade(&imports.downloads.get("f").unwrap().prepared);
        drop(imports);
        assert!(last.upgrade().is_none());
    }

    #[tokio::test]
    async fn malformed_or_missing_checksum_never_fetches_an_archive() {
        let client = Registry::default();
        for checksum in [None, Some("bad"), Some(""), Some(&"Z".repeat(64))] {
            let url = checksum.map(|_| Url::parse("https://open-vsx.org/hash").unwrap());
            let send = async |url: Url| {
                assert_eq!(url.path(), "/hash");
                Ok(ok(checksum.unwrap()))
            };
            assert!(
                client
                    .checksum(url.as_ref(), &send)
                    .await
                    .unwrap_err()
                    .contains("SHA-256")
            );
        }
    }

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
