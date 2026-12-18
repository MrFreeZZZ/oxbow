//! Signed URLs must never inherit an API token or reach the webview.
use super::{
    CiError,
    transport::{Client, Reply, Result, check_status},
};
use std::{
    io::{Read, Write},
    path::Path,
};
use url::Url;

fn signed_request(location: &str) -> Result<ureq::http::Request<String>> {
    let url = Url::parse(location).map_err(|_| CiError::Unavailable)?;
    let host = url.domain().unwrap_or_default().trim_end_matches('.');
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || !host.contains('.')
        || host.ends_with(".local")
        || host.ends_with(".localhost")
        || host.ends_with(".internal")
    {
        return Err(CiError::Forbidden);
    }
    ureq::http::Request::builder()
        .method("GET")
        .uri(url.as_str())
        .body(String::new())
        .map_err(|_| CiError::Unavailable)
}

impl Client {
    pub(super) fn download(&self, path: &str) -> Result<Reply> {
        for attempt in 0..2 {
            let mut response = self.send(path, None)?;
            for hop in 0..=4 {
                self.active()?;
                if !response.status().is_redirection() {
                    if hop > 0 && attempt == 0 && matches!(response.status().as_u16(), 401 | 403) {
                        break;
                    }
                    check_status(&response, false)?;
                    return Ok(response);
                }
                if hop == 4 {
                    return Err(CiError::Unavailable);
                }
                let location = response
                    .headers()
                    .get("location")
                    .and_then(|v| v.to_str().ok())
                    .ok_or(CiError::Unavailable)?;
                let request = signed_request(location)?;
                response = self.agent.run(request).map_err(|_| CiError::Offline)?;
            }
        }
        Err(CiError::Unavailable)
    }
    pub(super) fn save(&self, path: &str, to: &Path) -> Result<()> {
        let mut reader = self.download(path)?.into_body().into_reader();
        persist(
            &mut reader,
            to,
            || self.active(),
            || self.check.as_ref().ok_or(CiError::Forbidden)?(),
        )
    }
}

fn persist(
    reader: &mut impl Read,
    to: &Path,
    active: impl Fn() -> Result<()>,
    verify: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let mut file =
        tempfile::NamedTempFile::new_in(to.parent().ok_or(CiError::Unavailable)?).map_err(|_| CiError::Unavailable)?;
    let mut buf = vec![0; 64 * 1024];
    loop {
        active()?;
        let n = reader.read(&mut buf).map_err(|_| CiError::Offline)?;
        if n == 0 {
            break;
        }
        file.write_all(&buf[..n]).map_err(|_| CiError::Unavailable)?;
    }
    active()?;
    file.flush().map_err(|_| CiError::Unavailable)?;
    verify()?;
    active()?;
    file.persist(to).map_err(|_| CiError::Unavailable)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn redirect_strips_credentials() {
        let req = signed_request("https://objects.example.com/signed?signature=hidden").unwrap();
        assert!(req.headers().is_empty());
    }
    #[test]
    fn reject_unsafe_location() {
        for location in [
            "http://cdn.example.com",
            "https://127.0.0.1/a",
            "https://[::1]",
            "file:///tmp/x",
            "https://evil@cdn.example.com",
            "https://a.localhost",
            "https://cdn.example.com:8443",
        ] {
            assert!(signed_request(location).is_err());
        }
    }
    #[test]
    fn cancel_preserves_destination() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("existing");
        std::fs::write(&target, b"keep").unwrap();
        assert_eq!(
            persist(&mut &b"new"[..], &target, || Err(CiError::Canceled), || Ok(())),
            Err(CiError::Canceled)
        );
        assert_eq!(
            persist(&mut &b"new"[..], &target, || Ok(()), || Err(CiError::Stale)),
            Err(CiError::Stale)
        );
        assert_eq!(std::fs::read(&target).unwrap(), b"keep");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
