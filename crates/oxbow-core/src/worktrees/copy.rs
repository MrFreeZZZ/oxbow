use std::collections::BTreeSet;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use gix::bstr::ByteSlice;
use serde::{Deserialize, Serialize};

use crate::action::{ActionEvent, PartState};
use crate::cli::GitCommand;
use crate::error::{Error, Result};
use crate::repo::Repo;

pub const WORKTREE_FILES_CONFIG: &str = "oxbow.worktreefiles";
const COPY_ROLE: &str = "copy ignored files";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreeCopy {
    pub source: String,
    pub paths: Vec<String>,
}

fn valid_path(path: &str) -> bool {
    !path.contains(['\0', '\\', ':'])
        && path
            .split('/')
            .all(|part| gix::validate::path::component(part.as_bytes().as_bstr(), None, Default::default()).is_ok())
}

pub fn validate_worktree_files(value: &str) -> Result<Vec<String>> {
    let paths: Vec<String> = serde_json::from_str(value).map_err(Error::git)?;
    let mut names = BTreeSet::new();
    if paths.iter().all(|path| valid_path(path) && names.insert(path)) {
        Ok(paths)
    } else {
        Err(Error::Git(
            "Use unique file paths relative to the repository root.".into(),
        ))
    }
}

impl Repo {
    pub fn worktree_copy_files(&self) -> Result<Vec<String>> {
        match self.run(&GitCommand::new(["config", "--local", "--get", WORKTREE_FILES_CONFIG])) {
            Ok(output) => validate_worktree_files(output.stdout.trim_end()),
            Err(Error::Command { code: Some(1), .. }) => Ok(Vec::new()),
            Err(err) => Err(err),
        }
    }

    pub(crate) fn copy_to_new_worktree(
        &self,
        path: &str,
        branch: &str,
        copy: &WorktreeCopy,
        added: Result<String>,
        on_event: &mut dyn FnMut(ActionEvent),
        cancel: &AtomicBool,
    ) -> Result<String> {
        if added.as_ref().is_err_and(|err| !matches!(err, Error::Cancelled)) || copy.paths.is_empty() {
            return added;
        }
        let destination = self.workdir().join(path);
        let target = crate::cli::unstoppable(|| {
            let from_matches = super::same(self.workdir(), Path::new(&copy.source));
            let registered = crate::console::role(COPY_ROLE, || self.listed_worktrees())
                .ok()?
                .into_iter()
                .any(|tree| {
                    !tree.main
                        && !tree.missing
                        && super::same(Path::new(&tree.path), &destination)
                        && tree.branch.as_deref() == Some(branch)
                });
            if !from_matches || !registered {
                return None;
            }
            let target = Repo::open(&destination).ok()?;
            (super::same(&target.common_dir(), &self.common_dir())
                && super::same(target.workdir(), &destination)
                && !super::same(self.workdir(), target.workdir()))
            .then_some(target)
        });
        if target.is_none() && added.is_err() {
            return added;
        }

        let mut names = BTreeSet::new();
        let mut skipped = Vec::new();
        let mut notes = Vec::new();
        let mut copied = 0;
        let mut seen = BTreeSet::new();
        let shown_paths: Vec<String> = copy
            .paths
            .iter()
            .enumerate()
            .map(|(index, path)| {
                let shown = serde_json::to_string(path).expect("a path serializes");
                if seen.insert(path) {
                    shown
                } else {
                    format!("{shown} (entry {})", index + 1)
                }
            })
            .collect();
        on_event(ActionEvent::Parts {
            names: shown_paths.clone(),
        });
        let destination_ignored = target.as_ref().and_then(|target| {
            if cancel.load(Ordering::Relaxed) {
                return None;
            }
            let mut input = String::new();
            for path in copy.paths.iter().filter(|path| valid_path(path)) {
                input.push_str("./");
                input.push_str(path);
                input.push('\0');
            }
            if input.is_empty() {
                None
            } else {
                let command = GitCommand::new(["check-ignore", "-z", "--stdin"]).input(input);
                crate::console::role(COPY_ROLE, || target.ignored_paths(&command, cancel))
            }
        });
        for (path, shown) in copy.paths.iter().zip(shown_paths) {
            let result = if cancel.load(Ordering::Relaxed) {
                Err("stopped".to_owned())
            } else if !valid_path(path) {
                Err("invalid relative file path".to_owned())
            } else if !names.insert(path) {
                Err("duplicate path".to_owned())
            } else if let Some(target) = &target {
                crate::console::role(COPY_ROLE, || {
                    self.copy_ignored_file(target, path, destination_ignored.as_ref(), cancel)
                })
            } else {
                Err("couldn’t verify the source and new worktree".to_owned())
            };
            match result {
                Ok(()) => {
                    copied += 1;
                    notes.push(format!("Copied {shown}."));
                    on_event(ActionEvent::Part {
                        name: shown,
                        state: PartState::Done,
                        error: None,
                        inner: None,
                    });
                }
                Err(reason) => {
                    let reason = if cancel.load(Ordering::Relaxed) {
                        "stopped"
                    } else {
                        &reason
                    };
                    notes.push(format!("Skipped {shown}: {reason}."));
                    skipped.push(format!("{shown} ({reason})"));
                    on_event(ActionEvent::Part {
                        name: shown,
                        state: PartState::Failed,
                        error: Some(reason.to_owned()),
                        inner: None,
                    });
                }
            }
        }
        crate::console::note(notes.join("\n"));
        let folder = super::folder_name(path);
        let total = copy.paths.len();
        let files = if total == 1 { "file" } else { "files" };
        let mut output = format!("Created {folder} and copied {copied} of {total} {files}.");
        if !skipped.is_empty() {
            output.push_str(&format!(" Skipped {}.", skipped.join(", ")));
        }
        Ok(output)
    }

    fn copy_ignored_file(
        &self,
        target: &Repo,
        path: &str,
        destination_ignored: Option<&BTreeSet<String>>,
        cancel: &AtomicBool,
    ) -> std::result::Result<(), String> {
        let mut file = safe::source(self.workdir(), path).map_err(copy_error)?;
        self.require_ignored(path, "source", None, cancel)?;
        target.require_ignored(path, "destination", destination_ignored, cancel)?;
        let still_ignored = || {
            // check-ignore also checks the current index, including changes while copying.
            target
                .require_ignored(path, "destination", None, cancel)
                .map_err(io::Error::other)
        };
        safe::copy(target.workdir(), path, &mut file, cancel, still_ignored).map_err(copy_error)
    }

    fn ignored_paths(&self, command: &GitCommand, cancel: &AtomicBool) -> Option<BTreeSet<String>> {
        match self.run_cancellable(command, cancel) {
            Ok(output) => Some(
                output
                    .stdout
                    .split_terminator('\0')
                    .filter_map(|path| path.strip_prefix("./"))
                    .map(str::to_owned)
                    .collect(),
            ),
            Err(Error::Command { code: Some(1), .. }) => Some(BTreeSet::new()),
            // One invalid path (e.g. behind a submodule) can fail the whole batch.
            Err(_) => None,
        }
    }

    fn require_ignored(
        &self,
        path: &str,
        side: &str,
        ignored: Option<&BTreeSet<String>>,
        cancel: &AtomicBool,
    ) -> std::result::Result<(), String> {
        if let Some(ignored) = ignored {
            return if ignored.contains(path) {
                Ok(())
            } else {
                Err(format!("not ignored in the {side}"))
            };
        }
        // check-ignore tests a pathname and rejects literal pathspec magic; ./ disarms a leading colon.
        match self.run_cancellable(
            &GitCommand::new(["check-ignore", "-q", "--", &format!("./{path}")]),
            cancel,
        ) {
            Ok(_) => Ok(()),
            Err(Error::Command { code: Some(1), .. }) => Err(format!("not ignored in the {side}")),
            Err(_) => Err(format!("couldn’t check ignore rules in the {side}")),
        }
    }
}

fn copy_error(err: io::Error) -> String {
    #[cfg(unix)]
    if err.raw_os_error() == Some(libc::ELOOP) {
        return "permission denied or a linked path".into();
    }
    match err.kind() {
        io::ErrorKind::AlreadyExists => "the destination already exists".into(),
        io::ErrorKind::NotFound => "the file or a parent folder is missing".into(),
        io::ErrorKind::PermissionDenied => "permission denied or a linked path".into(),
        io::ErrorKind::NotADirectory | io::ErrorKind::InvalidInput => "not a regular file or folder".into(),
        io::ErrorKind::Other => err.to_string(),
        _ => format!("filesystem error ({err})"),
    }
}

fn transfer(source: &mut impl Read, target: &mut impl Write, cancel: &AtomicBool) -> io::Result<()> {
    let mut buffer = vec![0; 64 * 1024];
    loop {
        check_stop(cancel)?;
        let bytes = match source.read(&mut buffer) {
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            result => result?,
        };
        if bytes == 0 {
            return Ok(());
        }
        target.write_all(&buffer[..bytes])?;
    }
}

fn check_stop(cancel: &AtomicBool) -> io::Result<()> {
    if cancel.load(Ordering::Relaxed) {
        return Err(io::Error::other("stopped"));
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn an_interrupted_read_is_retried() {
    struct InterruptedOnce(bool);
    impl Read for InterruptedOnce {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            if !self.0 {
                self.0 = true;
                Err(io::ErrorKind::Interrupted.into())
            } else {
                Ok(0)
            }
        }
    }
    transfer(&mut InterruptedOnce(false), &mut Vec::new(), &AtomicBool::new(false)).unwrap();
}

#[cfg(unix)]
mod safe {
    use super::*;
    use std::ffi::{CStr, CString};
    use std::fs::OpenOptions;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::fs::OpenOptionsExt;
    use std::sync::atomic::AtomicU64;

    const DIRECTORY: i32 = libc::O_RDONLY | libc::O_DIRECTORY;
    const NO_FOLLOW: i32 = libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;
    const CONTENTS: &CStr = c"contents";

    fn open_at(parent: &File, name: &CStr, flags: i32) -> io::Result<File> {
        // SAFETY: parent stays open and name is one valid NUL-terminated component.
        let fd = unsafe { libc::openat(parent.as_raw_fd(), name.as_ptr(), flags | NO_FOLLOW, 0o600) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: openat returned a new descriptor.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    fn mkdir_at(parent: &File, name: &CStr, mode: libc::mode_t) -> io::Result<()> {
        // SAFETY: parent stays open and name is one valid NUL-terminated component.
        if unsafe { libc::mkdirat(parent.as_raw_fd(), name.as_ptr(), mode) } == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }

    #[derive(Default)]
    struct CreatedDirs(Vec<(File, CString)>);

    impl Drop for CreatedDirs {
        fn drop(&mut self) {
            for (parent, name) in self.0.iter().rev() {
                // SAFETY: parent is still open; only empty directories can be removed.
                unsafe { libc::unlinkat(parent.as_raw_fd(), name.as_ptr(), libc::AT_REMOVEDIR) };
            }
        }
    }

    fn parent(root: &Path, path: &str, mut created: Option<&mut CreatedDirs>) -> io::Result<(File, CString)> {
        let root = root.canonicalize()?;
        let mut dir = OpenOptions::new()
            .read(true)
            .custom_flags(DIRECTORY | NO_FOLLOW)
            .open(root)?;
        let mut names = path.split('/').peekable();
        while let Some(part) = names.next() {
            let name = CString::new(part).expect("validated file name");
            if names.peek().is_none() {
                return Ok((dir, name));
            }
            dir = match open_at(&dir, &name, DIRECTORY) {
                Err(err) if created.is_some() && err.kind() == io::ErrorKind::NotFound => {
                    let parent = dir.try_clone()?;
                    match mkdir_at(&dir, &name, 0o777) {
                        Ok(()) => created.as_deref_mut().unwrap().0.push((parent, name.clone())),
                        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
                        Err(err) => return Err(err),
                    }
                    open_at(&dir, &name, DIRECTORY)?
                }
                other => other?,
            };
        }
        unreachable!("validated path has at least one component")
    }

    pub fn source(root: &Path, path: &str) -> io::Result<File> {
        let (dir, name) = parent(root, path, None)?;
        let file = open_at(&dir, &name, libc::O_RDONLY)?;
        if !file.metadata()?.is_file() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(file)
    }

    struct Staging<'a> {
        parent: &'a File,
        name: CString,
        dir: Option<File>,
    }

    impl Drop for Staging<'_> {
        fn drop(&mut self) {
            // SAFETY: the descriptors and C strings live across unlinkat.
            unsafe {
                if let Some(dir) = &self.dir {
                    libc::unlinkat(dir.as_raw_fd(), CONTENTS.as_ptr(), 0);
                }
                libc::unlinkat(self.parent.as_raw_fd(), self.name.as_ptr(), libc::AT_REMOVEDIR);
            }
        }
    }

    pub fn copy(
        root: &Path,
        path: &str,
        source: &mut File,
        cancel: &AtomicBool,
        check_destination: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let mut created = CreatedDirs::default();
        let (dir, name) = parent(root, path, Some(&mut created))?;
        let mut metadata = std::mem::MaybeUninit::uninit();
        // SAFETY: dir is open and fstatat can write into metadata without following the last component.
        if unsafe {
            libc::fstatat(
                dir.as_raw_fd(),
                name.as_ptr(),
                metadata.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        } == 0
        {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        let err = io::Error::last_os_error();
        if err.kind() != io::ErrorKind::NotFound {
            return Err(err);
        }
        let mut stage = loop {
            let sequence = NEXT.fetch_add(1, Ordering::Relaxed);
            let name = CString::new(format!(".oxbow-copy-{}-{sequence}", std::process::id())).unwrap();
            match mkdir_at(&dir, &name, 0o700) {
                Ok(()) => {
                    break Staging {
                        parent: &dir,
                        name,
                        dir: None,
                    };
                }
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(err) => return Err(err),
            }
        };
        stage.dir = Some(open_at(&dir, &stage.name, DIRECTORY)?);
        let private = stage.dir.as_ref().expect("opened staging directory");
        let mut file = open_at(private, CONTENTS, libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL)?;
        transfer(source, &mut file, cancel)?;
        check_destination()?;
        check_stop(cancel)?;
        publish(private, &dir, &name)?;
        created.0.clear();
        Ok(())
    }

    fn publish(private: &File, dir: &File, name: &CStr) -> io::Result<()> {
        #[cfg(target_os = "macos")]
        // SAFETY: both directories are open and both names are NUL-terminated.
        let renamed = unsafe {
            libc::renameatx_np(
                private.as_raw_fd(),
                CONTENTS.as_ptr(),
                dir.as_raw_fd(),
                name.as_ptr(),
                libc::RENAME_EXCL,
            )
        };
        #[cfg(target_os = "linux")]
        // SAFETY: both directories are open and both names are NUL-terminated.
        let renamed = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                private.as_raw_fd(),
                CONTENTS.as_ptr(),
                dir.as_raw_fd(),
                name.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            if renamed == 0 {
                return Ok(());
            }
            let err = io::Error::last_os_error();
            if !can_link_after_rename(err.raw_os_error()) {
                return Err(err);
            }
        }
        // SAFETY: both directories are open; linkat publishes the complete file without replacing anything.
        if unsafe {
            libc::linkat(
                private.as_raw_fd(),
                CONTENTS.as_ptr(),
                dir.as_raw_fd(),
                name.as_ptr(),
                0,
            )
        } != 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn can_link_after_rename(error: Option<i32>) -> bool {
        error.is_some_and(|code| [libc::ENOSYS, libc::EINVAL, libc::EOPNOTSUPP, libc::ENOTSUP].contains(&code))
    }

    #[cfg(all(test, target_os = "macos"))]
    #[test]
    fn link_fallback_is_allowed_when_exclusive_rename_is_unsupported() {
        assert!(can_link_after_rename(Some(libc::ENOTSUP)));
        assert!(!can_link_after_rename(Some(libc::EEXIST)));
        assert!(!can_link_after_rename(Some(libc::EACCES)));
    }

    #[cfg(test)]
    #[test]
    fn stopping_before_publishing_removes_only_new_empty_directories() {
        let root = tempfile::tempdir().unwrap();
        let existing = root.path().join("existing");
        std::fs::create_dir(&existing).unwrap();
        let input = root.path().join("input");
        std::fs::write(&input, "private settings").unwrap();
        let mut input = File::open(input).unwrap();
        let cancel = AtomicBool::new(false);
        let stopped = copy(root.path(), "existing/new/sub/file", &mut input, &cancel, || {
            cancel.store(true, Ordering::Relaxed);
            Ok(())
        });
        assert!(stopped.is_err());
        assert!(existing.is_dir());
        assert!(existing.join("new").symlink_metadata().is_err());
    }
}

#[cfg(windows)]
mod safe {
    use super::*;
    use std::fs::OpenOptions;
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::os::windows::io::AsRawHandle;
    use std::path::PathBuf;
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{ERROR_INVALID_SECURITY_DESCR, ERROR_SUCCESS, LocalFree};
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1, SE_FILE_OBJECT, SetSecurityInfo,
    };
    use windows_sys::Win32::Security::{
        DACL_SECURITY_INFORMATION, GetSecurityDescriptorDacl, PROTECTED_DACL_SECURITY_INFORMATION,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_GENERIC_READ, FILE_GENERIC_WRITE, GetVolumeInformationByHandleW, WRITE_DAC,
    };
    use windows_sys::Win32::System::SystemServices::FILE_PERSISTENT_ACLS;

    fn open(path: &Path, directory: bool) -> io::Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .share_mode(0x0001 | 0x0002) // FILE_SHARE_READ | FILE_SHARE_WRITE, hold the name during copying.
            .custom_flags(0x00200000 | if directory { 0x02000000 } else { 0 })
            .open(path)?; // FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS
        let metadata = file.metadata()?;
        if metadata.file_attributes() & 0x0400 != 0 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        if (directory && !metadata.is_dir()) || (!directory && !metadata.is_file()) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(file)
    }

    fn parent(root: &Path, path: &str, create: bool) -> io::Result<(Vec<File>, PathBuf)> {
        let mut path_on_disk = root.to_path_buf();
        let mut handles = vec![open(root, true)?];
        let mut parts = path.split('/').peekable();
        while let Some(part) = parts.next() {
            path_on_disk.push(part);
            if parts.peek().is_none() {
                break;
            }
            let dir = match open(&path_on_disk, true) {
                Err(err) if create && err.kind() == io::ErrorKind::NotFound => {
                    match std::fs::create_dir(&path_on_disk) {
                        Ok(()) => {}
                        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
                        Err(err) => return Err(err),
                    }
                    open(&path_on_disk, true)?
                }
                other => other?,
            };
            handles.push(dir);
        }
        Ok((handles, path_on_disk))
    }

    pub fn source(root: &Path, path: &str) -> io::Result<File> {
        let (_parents, path) = parent(root, path, false)?;
        open(&path, false)
    }

    #[cfg(test)]
    #[test]
    fn failed_or_cancelled_copy_leaves_no_temporary_file() {
        let root = tempfile::tempdir().unwrap();
        let source_file = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(source_file.path(), "private settings").unwrap();
        for cancel_after_copy in [false, true] {
            let mut input = source_file.reopen().unwrap();
            let cancel = AtomicBool::new(false);
            let mut transferred = false;
            let result = copy(root.path(), ".env", &mut input, &cancel, || {
                transferred = true;
                if cancel_after_copy {
                    cancel.store(true, Ordering::Relaxed);
                    Ok(())
                } else {
                    Err(io::Error::other("could not check destination"))
                }
            });
            assert!(transferred, "{result:?}");
            assert!(result.is_err());
            assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
        }
    }

    pub fn copy(
        root: &Path,
        path: &str,
        source: &mut File,
        cancel: &AtomicBool,
        check_destination: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        let (parents, path) = parent(root, path, true)?;
        match path.symlink_metadata() {
            Ok(_) => return Err(io::ErrorKind::AlreadyExists.into()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
        let folder = path.parent().expect("destination has a parent");
        let acls = supports_acls(parents.last().expect("at least the worktree root is open"))?;
        let temp = tempfile::Builder::new().make_in(folder, |temp| {
            let mut options = OpenOptions::new();
            options.read(true).write(true).create_new(true).share_mode(0);
            if acls {
                options.access_mode(FILE_GENERIC_READ | FILE_GENERIC_WRITE | WRITE_DAC);
            }
            options.open(temp)
        })?;
        // Deletion requires closing the exclusive handle first, including on early returns.
        let temp_path;
        let mut file;
        (file, temp_path) = temp.into_parts();
        if acls {
            restrict(&file)?;
        }
        transfer(source, &mut file, cancel)?;
        check_destination()?;
        check_stop(cancel)?;
        drop(file);
        temp_path.persist_noclobber(path).map_err(|err| err.error)?;
        Ok(())
    }

    fn supports_acls(folder: &File) -> io::Result<bool> {
        let mut flags = 0;
        // SAFETY: the directory handle is live and omitted outputs are optional.
        let read = unsafe {
            GetVolumeInformationByHandleW(
                folder.as_raw_handle(),
                null_mut(),
                0,
                null_mut(),
                null_mut(),
                &mut flags,
                null_mut(),
                0,
            )
        };
        if read == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(flags & FILE_PERSISTENT_ACLS != 0)
    }

    fn restrict(file: &File) -> io::Result<()> {
        let sddl: Vec<u16> = "D:P(A;;FA;;;OW)(A;;FA;;;SY)".encode_utf16().chain([0]).collect();
        let mut descriptor = null_mut();
        // SAFETY: SDDL is NUL-terminated, the file handle is live, and the descriptor owns the DACL until LocalFree.
        unsafe {
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                null_mut(),
            ) == 0
            {
                return Err(io::Error::last_os_error());
            }
            let mut present = 0;
            let mut dacl = null_mut();
            let mut defaulted = 0;
            let result = if GetSecurityDescriptorDacl(descriptor, &mut present, &mut dacl, &mut defaulted) == 0 {
                Err(io::Error::last_os_error())
            } else if present == 0 || dacl.is_null() {
                Err(io::Error::from_raw_os_error(ERROR_INVALID_SECURITY_DESCR as i32))
            } else {
                let status = SetSecurityInfo(
                    file.as_raw_handle(),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    dacl,
                    null_mut(),
                );
                if status == ERROR_SUCCESS {
                    Ok(())
                } else {
                    Err(io::Error::from_raw_os_error(status as i32))
                }
            };
            LocalFree(descriptor);
            result
        }
    }
}
