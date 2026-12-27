#![allow(dead_code)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::thread;

/// A throwaway repository driven through the `git` command line.
pub struct Fixture {
    _dir: tempfile::TempDir,
    pub path: PathBuf,
    clock: u32,
}

impl Fixture {
    pub fn new() -> Self {
        Self::init(&[])
    }

    /// Fixed legacy OIDs used only in the precomputed SHA-1 ambiguity cases.
    pub fn legacy_ids() -> Self {
        Self::init(&["--object-format=sha1"])
    }

    pub fn files() -> Self {
        if git_at_least(2, 45) {
            Self::init(&[&ref_flag("files")])
        } else {
            Self::new()
        }
    }

    pub fn with_formats(hash: &str, refs: &str) -> Self {
        let mut fx = Self::init(&[&format!("--object-format={hash}"), &ref_flag(refs)]);
        fx.check_formats(hash, refs);
        fx
    }

    fn init(extra: &[&str]) -> Self {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join("repo");
        std::fs::create_dir(&path).unwrap();
        let mut fixture = Fixture {
            _dir: dir,
            path,
            clock: 0,
        };
        check_config(fixture.path());
        let mut args = vec!["init", "-q", "-b", "main"];
        args.extend_from_slice(extra);
        fixture.git(&args);
        if extra.is_empty() {
            let before = fixture.clock;
            fixture.check_defaults();
            fixture.clock = before;
        }
        // Commits made through `Repo` use the repository's own identity, like a configured machine.
        fixture.git(&["config", "user.name", "Alexander"]);
        fixture.git(&["config", "user.email", "alexander@example.com"]);
        fixture
    }

    /// Run git in the repository with a fixed identity and a clock that moves forward per call.
    pub fn git(&mut self, args: &[&str]) -> String {
        self.clock += 60;
        let date = format!("{} +0000", 1_700_000_000 + self.clock);
        self.git_at(args, &date)
    }

    pub fn git_at(&self, args: &[&str], date: &str) -> String {
        let output = Command::new("git")
            .args(args)
            .current_dir(&self.path)
            .env("GIT_AUTHOR_NAME", "Alexander")
            .env("GIT_AUTHOR_EMAIL", "alexander@example.com")
            .env("GIT_COMMITTER_NAME", "Alexander")
            .env("GIT_COMMITTER_EMAIL", "alexander@example.com")
            .env("GIT_AUTHOR_DATE", date)
            .env("GIT_COMMITTER_DATE", date)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .expect("git runs");
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    pub fn write(&self, file: &str, content: &str) {
        let path = self.path.join(file);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, content).unwrap();
    }

    /// Write a file and commit it with `message`. Returns the new commit id.
    pub fn commit(&mut self, file: &str, content: &str, message: &str) -> String {
        self.write(file, content);
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "-m", message]);
        self.git(&["rev-parse", "HEAD"])
    }

    pub fn check_defaults(&mut self) {
        if let Ok(hash) = std::env::var("GIT_DEFAULT_HASH") {
            assert_eq!(self.git(&["rev-parse", "--show-object-format"]), hash);
        }
        if let Ok(refs) = std::env::var("GIT_DEFAULT_REF_STORAGE_FORMAT") {
            assert_eq!(self.ref_format(), refs);
        }
    }

    fn ref_format(&mut self) -> String {
        let flag = "--show-ref-storage-format";
        let result = self.git(&["rev-parse", flag]);
        if result == flag {
            self.git(&["rev-parse", "--show-ref-format"])
        } else {
            result
        }
    }

    pub fn check_formats(&mut self, hash: &str, refs: &str) {
        assert_eq!(self.git(&["rev-parse", "--show-object-format"]), hash);
        assert_eq!(self.ref_format(), refs);
        let storage = self.git(&["rev-parse", "--show-object-storage-format"]);
        if storage == "--show-object-storage-format" {
            assert!(!git_at_least(2, 98));
        } else {
            assert_eq!(storage, "files");
        }
        let objects = self.git(&["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
        let common = self.git(&["rev-parse", "--path-format=absolute", "--git-common-dir"]);
        assert_eq!(Path::new(&objects), Path::new(&common).join("objects"));
    }

    pub fn migrate_to_reftable(&mut self) -> bool {
        if !git_at_least(2, 49) {
            eprintln!("Skipping migration with reflogs on Git before 2.49");
            return false;
        }
        assert_eq!(self.ref_format(), "files");
        self.git(&["refs", "migrate", &ref_flag("reftable")]);
        assert_eq!(self.ref_format(), "reftable");
        true
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// A stand-in for GitHub's or GitLab's API answering each request by its path: the first route
/// whose prefix matches, else 404; an answer starting with a status (`"401 {…}"`) has it. A route `"/graphql markFileAsViewed"` also needs its words in the body.
pub fn server(routes: Vec<(&'static str, &'static str)>) -> String {
    stand_in(routes).0
}

/// Each request a stand-in got: its path and body.
pub type Seen = Arc<Mutex<Vec<(String, String)>>>;

/// [`server`], also keeping each request's path and body as they came.
pub fn stand_in(routes: Vec<(&'static str, &'static str)>) -> (String, Seen) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let kept = seen.clone();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { break };
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            if reader.read_line(&mut line).is_err() {
                continue;
            }
            let mut length = 0;
            loop {
                let mut header = String::new();
                reader.read_line(&mut header).unwrap();
                if header.trim().is_empty() {
                    break;
                }
                if let Some(value) = header.to_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let body = String::from_utf8_lossy(&body).into_owned();
            let path = line.split_whitespace().nth(1).unwrap_or("").to_owned();
            kept.lock().unwrap().push((path.clone(), body.clone()));
            let (status, answer) = routes
                .iter()
                .find(|(route, _)| {
                    let (prefix, words) = route.split_once(' ').unwrap_or((route, ""));
                    path.starts_with(prefix) && body.contains(words)
                })
                .map_or((404, r#"{"message":"Not Found"}"#), |(_, answer)| {
                    // `"401 {…}"` answers with that status.
                    match answer.split_once(' ').filter(|(code, _)| code.len() == 3) {
                        Some((code, rest)) if code.parse::<u16>().is_ok() => (code.parse().unwrap(), rest),
                        _ => (200, *answer),
                    }
                });
            let mut stream = stream;
            let _ = write!(
                stream,
                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
                answer.len()
            );
        }
    });
    (address, seen)
}

pub fn git_at_least(major: u32, minor: u32) -> bool {
    static VERSION: std::sync::OnceLock<(u32, u32)> = std::sync::OnceLock::new();
    *VERSION.get_or_init(|| {
        let out = Command::new("git").arg("version").output().unwrap();
        assert!(out.status.success());
        let version = String::from_utf8(out.stdout).unwrap();
        let mut parts = version.strip_prefix("git version ").unwrap().split('.');
        (
            parts.next().unwrap().parse().unwrap(),
            parts.next().unwrap().parse().unwrap(),
        )
    }) >= (major, minor)
}

pub fn ref_flag(format: &str) -> String {
    if git_at_least(2, 98) {
        format!("--ref-storage-format={format}")
    } else {
        format!("--ref-format={format}")
    }
}

pub fn config_count() -> usize {
    std::env::var("GIT_CONFIG_COUNT").map_or(0, |v| v.parse().unwrap())
}

pub fn check_config(dir: &Path) {
    for n in 0..config_count() {
        let key = std::env::var(format!("GIT_CONFIG_KEY_{n}")).unwrap();
        if !matches!(
            key.to_ascii_lowercase().as_str(),
            "init.defaultbranch" | "safe.barerepository" | "protocol.file.allow"
        ) {
            continue;
        }
        let value = std::env::var(format!("GIT_CONFIG_VALUE_{n}")).unwrap();
        verify_setting(&mut Command::new("git"), dir, &key, &value).unwrap();
    }
}

/// Run just this test with process-local settings inherited by Git and its helpers.
pub fn in_child(configure: impl FnOnce(&mut Command)) -> bool {
    let thread = std::thread::current();
    let name = thread.name().unwrap();
    const CHILD: &str = "OXBOW_FIXTURE_TEST";
    if std::env::var(CHILD).as_deref() == Ok(name) {
        return true;
    }
    let mut cmd = Command::new(std::env::current_exe().unwrap());
    cmd.args(["--exact", name, "--nocapture"]).env(CHILD, name);
    configure(&mut cmd);
    let output = cmd.output().unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "{stdout} {}",
        String::from_utf8_lossy(&output.stderr)
    );
    false
}

pub fn verify_setting(cmd: &mut Command, dir: &Path, key: &str, value: &str) -> Result<(), String> {
    let out = cmd.current_dir(dir).args(["config", "--get", key]).output().unwrap();
    if out.status.success() && String::from_utf8_lossy(&out.stdout).trim_end() == value {
        Ok(())
    } else {
        Err(format!("missing or overridden {key}"))
    }
}

/// The reftable batch includes HEAD, operation refs and stash presence.
pub fn quiet_reads(fx: &Fixture, reads: &[String]) {
    if fx.path().join(".git/reftable").is_dir() {
        let expected = [
            "git for-each-ref --include-root-refs '--format=%(refname)%00%(objectname)%00%(symref)'",
            "git --no-replace-objects cat-file '--batch-check=%(objectname)'",
        ];
        assert_eq!(reads, expected);
    } else {
        assert!(reads.is_empty(), "{reads:?}");
    }
}
