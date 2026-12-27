//! Storage as seen by the selected Git. A forced backend can hide every reference
//! while Git still reports success, so compare it to a process reading the disk defaults.
use std::path::{Path, PathBuf};

use crate::cli::{GitCommand, run_in};
use crate::error::{Error, Result};

const OVERRIDES: [&str; 4] = [
    "GIT_REF_STORAGE_FORMAT",
    "GIT_REFERENCE_BACKEND",
    "GIT_OBJECT_STORAGE_FORMAT",
    "GIT_OBJECT_DIRECTORY",
];

/// Cache the agreement with Git only for this exact checkout and storage.
/// Discovery still runs on every reopen so config, packs and refs stay fresh.
pub(crate) fn stamp(shared: &gix::ThreadSafeRepository) -> Option<u64> {
    use std::hash::{Hash, Hasher};
    if OVERRIDES
        .iter()
        .chain(["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"].iter())
        .any(|key| std::env::var_os(key).is_some())
    {
        return None;
    }
    let repo = shared.to_thread_local();
    let mut stamp = std::collections::hash_map::DefaultHasher::new();
    crate::config::program()?.hash(&mut stamp);
    repo.object_hash().hash(&mut stamp);
    for path in [repo.workdir()?, repo.git_dir(), repo.common_dir(), shared.objects_dir()] {
        path.hash(&mut stamp);
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let info = path.metadata().ok()?;
            if !info.is_dir() {
                return None;
            }
            (info.dev(), info.ino()).hash(&mut stamp);
        }
        #[cfg(not(unix))]
        path.canonicalize().ok()?.hash(&mut stamp);
    }
    for path in [
        repo.common_dir().join("config"),
        repo.git_dir().join("config.worktree"),
        repo.git_dir().join("commondir"),
    ] {
        match std::fs::metadata(path) {
            Ok(info) => (info.len(), info.modified().ok()?).hash(&mut stamp),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => false.hash(&mut stamp),
            Err(_) => return None,
        }
    }
    for dir in [repo.common_dir(), repo.git_dir()] {
        dir.join("reftable/tables.list").try_exists().ok()?.hash(&mut stamp);
    }
    for section in repo.config_snapshot().plumbing().sections() {
        let name = section.header().name();
        if name.eq_ignore_ascii_case(b"extensions") || name.eq_ignore_ascii_case(b"core") {
            section.to_bstring().hash(&mut stamp);
        }
    }
    for (key, value) in std::env::vars_os() {
        if key.as_encoded_bytes().starts_with(b"GIT_CONFIG") {
            (key, value).hash(&mut stamp);
        }
    }
    Some(stamp.finish())
}

#[derive(Debug, PartialEq)]
pub(crate) struct Storage {
    pub hash: String,
    pub git_dir: PathBuf,
    pub objects: PathBuf,
    pub reftable: bool,
}

impl Storage {
    pub fn read(path: &Path) -> Result<Self> {
        let read = |args: &[&str], clean: bool| {
            let cmd = GitCommand::new(args.iter().copied());
            crate::cli::storage_probe(path, &cmd, if clean { &OVERRIDES } else { &[] })
        };
        let version = crate::config::git_version()?;
        let modern = crate::config::version_at_least(&version, 2, 98);
        let ref_flag = if modern {
            "--show-ref-storage-format"
        } else {
            "--show-ref-format"
        };
        let absolute = crate::config::version_at_least(&version, 2, 31);
        let mut args = vec![
            "rev-parse",
            "--show-object-format",
            ref_flag,
            "--show-object-storage-format",
            "--absolute-git-dir",
        ];
        if absolute {
            args.push("--path-format=absolute");
        }
        args.extend(["--git-path", "objects"]);
        let probe = |clean| {
            let out = read(&args, clean)?;
            let lines = out.lines().collect::<Vec<_>>();
            let [hash, refs, objects, git_dir, directory] = lines.as_slice() else {
                return Err(Error::Git("Git did not report the repository storage paths".into()));
            };
            check_hash(hash)?;
            let refs = match *refs {
                "--show-ref-format" if !crate::config::version_at_least(&version, 2, 45) => "files",
                value => value,
            };
            if *objects != "--show-object-storage-format" || modern {
                check_objects(objects)?;
            }
            if directory.is_empty()
                || (absolute && !Path::new(directory).is_absolute())
                || !Path::new(git_dir).is_absolute()
            {
                return Err(Error::Git("Git did not report absolute storage paths".into()));
            }
            Ok(Self {
                hash: (*hash).into(),
                git_dir: git_dir.into(),
                objects: path.join(directory),
                reftable: check_refs(refs)?,
            })
        };
        let storage = probe(false)?;
        if OVERRIDES.iter().any(|key| std::env::var_os(key).is_some()) && probe(true)? != storage {
            return Err(Error::Git(
                "Git is using a different reference store or object directory for this repository.".into(),
            ));
        }
        Ok(storage)
    }

    pub fn verify(&self, repo: &gix::ThreadSafeRepository) -> Result<()> {
        let local = repo.to_thread_local();
        if self.hash != local.object_hash().to_string() {
            return Err(Error::Git("Git and Oxbow report different object formats.".into()));
        }
        for (git, local) in [(&self.git_dir, repo.git_dir()), (&self.objects, repo.objects_dir())] {
            if git.canonicalize().map_err(Error::git)? != local.canonicalize().map_err(Error::git)? {
                return Err(Error::Git(format!(
                    "Git and Oxbow use different storage paths ({} and {}).",
                    git.display(),
                    local.display()
                )));
            }
        }
        Ok(())
    }
}

/// Check the live markers even on a storage cache hit. The name of a
/// regular branch can change without invalidating Git's storage probe.
pub(crate) fn verify_layout(local: &gix::Repository, reftable: bool) -> Result<()> {
    if reftable {
        if !local.common_dir().join("reftable/tables.list").is_file() {
            return Err(Error::Git("Cannot verify the reftable storage path.".into()));
        }
    } else {
        let head = std::fs::read(local.git_dir().join("HEAD")).map_err(Error::git)?;
        if head.trim_ascii() == b"ref: refs/heads/.invalid" {
            return Err(Error::Git("Git reported files for a reftable checkout.".into()));
        }
    }
    Ok(())
}

pub(crate) fn check_hash(hash: &str) -> Result<()> {
    match hash {
        "sha1" | "sha256" => Ok(()),
        _ => Err(Error::Git(format!("Unsupported Git object format ({hash})."))),
    }
}

fn check_refs(value: &str) -> Result<bool> {
    match value {
        "files" => Ok(false),
        "reftable" => Ok(true),
        _ => Err(Error::Git(format!(
            "Oxbow can’t open repositories with custom reference storage ({value})."
        ))),
    }
}

fn check_objects(value: &str) -> Result<()> {
    if value == "files" {
        Ok(())
    } else {
        Err(Error::Git(format!(
            "Oxbow can’t open repositories with custom object storage ({value})."
        )))
    }
}

pub(crate) struct Defaults {
    pub reftable: bool,
    /// Clone selects the algorithm of its source, even if the source is empty.
    pub hash: Option<String>,
}

/// Validate init defaults before allowing Git to create any storage, including outside the destination.
pub(crate) fn defaults(dir: &Path, clone: bool) -> Result<Defaults> {
    let cmd = GitCommand::new([
        "config",
        "--includes",
        "--null",
        "--get-regexp",
        r"^init\.default(objectformat|objectstorageformat|refformat|refstorageformat)$",
    ]);
    let settings = match run_in(dir, &cmd, None) {
        Ok(out) => out.stdout,
        Err(Error::Command { code: Some(1), .. }) => String::new(),
        Err(e) => return Err(e),
    };
    let get = |keys: &[&str]| {
        settings.split_terminator('\0').rev().find_map(|s| {
            let (k, v) = s.split_once('\n').unwrap_or((s, ""));
            keys.contains(&k).then_some(v)
        })
    };
    let env = |name: &str| std::env::var_os(name).map(|v| v.to_string_lossy().into_owned());
    let build = crate::config::git_build()?;
    let default = |prefix: &str| build.lines().find_map(|line| line.strip_prefix(prefix));
    let hash = if clone {
        None
    } else {
        let hash = env("GIT_DEFAULT_HASH").unwrap_or_else(|| {
            get(&["init.defaultobjectformat"])
                .or_else(|| default("default-hash: "))
                .unwrap_or("sha1")
                .to_owned()
        });
        check_hash(&hash)?;
        Some(hash)
    };
    let refs = env("GIT_DEFAULT_REF_STORAGE_FORMAT").or_else(|| env("GIT_DEFAULT_REF_FORMAT"));
    let reftable = check_refs(
        refs.as_deref()
            .or_else(|| get(&["init.defaultrefformat", "init.defaultrefstorageformat"]))
            .or_else(|| default("default-ref-storage-format: "))
            .unwrap_or("files"),
    )?;
    let objects = env("GIT_DEFAULT_OBJECT_STORAGE_FORMAT");
    check_objects(
        objects
            .as_deref()
            .or_else(|| get(&["init.defaultobjectstorageformat"]))
            .unwrap_or("files"),
    )?;
    for key in ["GIT_REF_STORAGE_FORMAT", "GIT_REFERENCE_BACKEND"] {
        if let Some(value) = env(key)
            && check_refs(&value)? != reftable
        {
            return Err(Error::Git(format!(
                "{key} conflicts with the default reference storage."
            )));
        }
    }
    if let Some(value) = env("GIT_OBJECT_STORAGE_FORMAT") {
        check_objects(&value)?;
    }
    for key in [
        "GIT_OBJECT_DIRECTORY",
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
    ] {
        if std::env::var_os(key).is_some() {
            return Err(Error::Git(format!("Unset {key} before creating a repository.")));
        }
    }
    Ok(Defaults { reftable, hash })
}

pub(crate) fn entry(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(Error::git(e)),
    }
}

pub(crate) fn nearest_folder(path: &Path) -> Result<&Path> {
    for dir in path.ancestors() {
        if entry(dir)? {
            return Ok(dir);
        }
    }
    Err(Error::Git(format!("Couldn’t locate the parent of {}", path.display())))
}

/// A malformed gitfile or a bare repo that safe.bareRepository hides is still occupied.
pub(crate) fn has_marker(path: &Path) -> Result<bool> {
    let root = path.canonicalize().map_err(Error::git)?;
    for dir in root.ancestors() {
        if entry(&dir.join(".git"))?
            || (entry(&dir.join("HEAD"))? && (entry(&dir.join("config"))? || entry(&dir.join("objects"))?))
        {
            return Ok(true);
        }
    }
    Ok(false)
}
