use std::collections::BTreeSet;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use gix::bstr::ByteSlice;
use serde::{Deserialize, Serialize};

use crate::action::{ActionEvent, PartState};
use crate::cli::{GitCommand, literal};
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
        for (path, shown) in copy.paths.iter().zip(shown_paths) {
            let result = if cancel.load(Ordering::Relaxed) {
                Err("stopped".to_owned())
            } else if !valid_path(path) {
                Err("invalid relative file path".to_owned())
            } else if !names.insert(path) {
                Err("duplicate path".to_owned())
            } else if let Some(target) = &target {
                crate::console::role(COPY_ROLE, || self.copy_ignored_file(target, path, cancel))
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

    fn copy_ignored_file(&self, target: &Repo, path: &str, cancel: &AtomicBool) -> std::result::Result<(), String> {
        let mut file = safe::source(self.workdir(), path).map_err(copy_error)?;
        self.require_ignored(path, "source", cancel)?;
        target.require_ignored(path, "destination", cancel)?;
        let still_ignored = || {
            target
                .require_ignored(path, "destination", cancel)
                .map_err(io::Error::other)
        };
        safe::copy(target.workdir(), path, &mut file, cancel, still_ignored).map_err(copy_error)
    }

    fn require_ignored(&self, path: &str, side: &str, cancel: &AtomicBool) -> std::result::Result<(), String> {
        let check = self
            .run_cancellable(&GitCommand::new(["ls-files", "-z", "--", &literal(path)]), cancel)
            .map_err(|_| format!("couldn’t check the {side} index"))?;
        if !check.stdout.is_empty() {
            return Err(format!("tracked in the {side}"));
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
    match err.kind() {
        io::ErrorKind::AlreadyExists => "the destination already exists".into(),
        io::ErrorKind::NotFound => "the file or a parent folder is missing".into(),
        io::ErrorKind::PermissionDenied => "permission denied or a linked path".into(),
        io::ErrorKind::NotADirectory | io::ErrorKind::InvalidInput => "not a regular file or folder".into(),
        io::ErrorKind::Other => err.to_string(),
        _ => format!("filesystem error ({err})"),
    }
}

fn transfer(source: &mut File, target: &mut File, cancel: &AtomicBool) -> io::Result<()> {
    let mut buffer = [0; 64 * 1024];
    loop {
        check_stop(cancel)?;
        let bytes = source.read(&mut buffer)?;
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

    fn mkdir_at(parent: &File, name: &CStr) -> io::Result<()> {
        // SAFETY: parent stays open and name is one valid NUL-terminated component.
        if unsafe { libc::mkdirat(parent.as_raw_fd(), name.as_ptr(), 0o700) } == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }

    fn parent(root: &Path, path: &str, create: bool) -> io::Result<(File, CString)> {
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
                Err(err) if create && err.kind() == io::ErrorKind::NotFound => {
                    match mkdir_at(&dir, &name) {
                        Ok(()) => {}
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
        let (dir, name) = parent(root, path, false)?;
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
        let (dir, name) = parent(root, path, true)?;
        let mut stage = loop {
            let sequence = NEXT.fetch_add(1, Ordering::Relaxed);
            let name = CString::new(format!(".oxbow-copy-{}-{sequence}", std::process::id())).unwrap();
            match mkdir_at(&dir, &name) {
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

    pub fn copy(
        root: &Path,
        path: &str,
        source: &mut File,
        cancel: &AtomicBool,
        check_destination: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        let (parents, path) = parent(root, path, true)?;
        let folder = path.parent().expect("destination has a parent");
        let mut file = if supports_acls(parents.last().expect("at least the worktree root is open"))? {
            let file = tempfile::Builder::new().make_in(folder, |temp| {
                OpenOptions::new()
                    .read(true)
                    .write(true)
                    .create_new(true)
                    .access_mode(FILE_GENERIC_READ | FILE_GENERIC_WRITE | WRITE_DAC)
                    .open(temp)
            })?;
            restrict(file.as_file())?;
            file
        } else {
            tempfile::NamedTempFile::new_in(folder)?
        };
        transfer(source, file.as_file_mut(), cancel)?;
        check_destination()?;
        check_stop(cancel)?;
        file.persist_noclobber(path).map_err(|err| err.error)?;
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
