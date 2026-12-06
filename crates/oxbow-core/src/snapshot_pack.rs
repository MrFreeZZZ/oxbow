//! Blob-only input for Git's fast-import. Git still rechecks the full worktree for Undo.

use std::ffi::{CString, OsStr};
use std::fs::{File, Metadata, OpenOptions};
use std::io::{BufWriter, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path};

use gix::index::entry::{Mode, Stage, Stat, stat::Time};
use tempfile::TempPath;

use crate::error::Result;

pub(crate) struct PackInput {
    pub(crate) bytes: Vec<u8>,
    pub(crate) hints: Vec<Hint>,
}

pub(crate) struct Hint {
    path: Vec<u8>,
    mark: usize,
    stat: Stat,
    mode: Mode,
}

#[derive(Clone, Copy)]
struct StatCutoff {
    device: u64,
    older_than: i64,
}

impl StatCutoff {
    fn for_index(index: &Path) -> Option<Self> {
        let metadata = index.metadata().ok()?;
        // Use the scratch file's filesystem clock. Leave a full two-second tick
        // between a file's timestamps and the start of the read.
        Some(Self {
            device: metadata.dev(),
            older_than: metadata.ctime().checked_sub(2)?,
        })
    }

    fn admits(self, device: u64, mtime: i64, ctime: i64) -> bool {
        device == self.device && mtime < self.older_than && ctime < self.older_than
    }
}

/// Prepare the optional seed only for many small tracked edits.
pub(crate) fn prepare(workdir: &Path, index: &Path, changed: &[u8], minimum: usize) -> Result<Option<PackInput>> {
    let paths = changed.split(|&byte| byte == 0).filter(|path| !path.is_empty());
    if paths.clone().count() < minimum {
        return Ok(None);
    }
    let Ok(root) = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(workdir)
    else {
        return Ok(None);
    };
    let cutoff = StatCutoff::for_index(index);
    let mut input = PackInput {
        bytes: Vec::new(),
        hints: Vec::new(),
    };
    for (number, path) in paths.enumerate() {
        crate::cli::check_stop()?;
        if append_blob(&root, path, number + 1, cutoff, &mut input).is_none() {
            return Ok(None);
        }
    }
    input.bytes.extend_from_slice(b"done\n");
    Ok(Some(input))
}

fn append_blob(root: &File, path: &[u8], mark: usize, cutoff: Option<StatCutoff>, input: &mut PackInput) -> Option<()> {
    // shortcut: bound the in-memory stream; large inputs keep Git's existing snapshot path.
    const MAX_FILE: u64 = 1024 * 1024;
    const MAX_INPUT: usize = 32 * 1024 * 1024;
    let file = open_beneath(root, Path::new(OsStr::from_bytes(path)))?;
    let metadata = file.metadata().ok()?;
    let len = metadata.len();
    if !metadata.is_file() || len > MAX_FILE || input.bytes.len() + len as usize + 64 > MAX_INPUT {
        return None;
    }
    let hint = cutoff
        .filter(|cutoff| cutoff.admits(metadata.dev(), metadata.mtime(), metadata.ctime()))
        .and_then(|_| index_stat(&metadata));
    input.bytes.extend_from_slice(b"blob\n");
    if hint.is_some() {
        writeln!(input.bytes, "mark :{mark}").ok()?;
    }
    writeln!(input.bytes, "data {len}").ok()?;
    // Never let a racing size change corrupt fast-import's byte framing.
    if (&file).take(len + 1).read_to_end(&mut input.bytes).ok()? as u64 != len {
        return None;
    }
    input.bytes.push(b'\n');
    if let Some((stat, mode)) = hint
        && file.metadata().ok().and_then(|metadata| index_stat(&metadata)) == hint
    {
        input.hints.push(Hint {
            path: path.to_vec(),
            mark,
            stat,
            mode,
        });
    }
    Some(())
}

fn index_stat(metadata: &Metadata) -> Option<(Stat, Mode)> {
    let stat = Stat {
        mtime: Time {
            secs: metadata.mtime().try_into().ok()?,
            nsecs: metadata.mtime_nsec().try_into().ok()?,
        },
        ctime: Time {
            secs: metadata.ctime().try_into().ok()?,
            nsecs: metadata.ctime_nsec().try_into().ok()?,
        },
        dev: metadata.dev() as u32,
        ino: metadata.ino() as u32,
        uid: metadata.uid(),
        gid: metadata.gid(),
        size: metadata.len().try_into().ok()?,
    };
    let mode = if metadata.mode() & 0o100 == 0 {
        Mode::FILE
    } else {
        Mode::FILE_EXECUTABLE
    };
    Some((stat, mode))
}

/// Build a separate index so an attributes change can retry from the original.
pub(crate) fn marked_index(
    original: &Path,
    mut index: gix::index::File,
    marks: &Path,
    hints: &[Hint],
) -> Result<Option<TempPath>> {
    let Some(candidate) = write_marked_index(original, &mut index, marks, hints) else {
        crate::cli::check_stop()?;
        return Ok(None);
    };
    crate::cli::check_stop()?;
    Ok(Some(candidate))
}

fn write_marked_index(original: &Path, index: &mut gix::index::File, marks: &Path, hints: &[Hint]) -> Option<TempPath> {
    const MAX_MARKS: u64 = 8 * 1024 * 1024;
    let mut text = String::new();
    if File::open(marks)
        .ok()?
        .take(MAX_MARKS + 1)
        .read_to_string(&mut text)
        .ok()? as u64
        > MAX_MARKS
    {
        return None;
    }
    let mut ids = std::collections::HashMap::new();
    for line in text.lines() {
        let (mark, hex) = line.split_once(' ')?;
        let mark = mark.strip_prefix(':')?.parse::<usize>().ok()?;
        let id = gix::ObjectId::from_hex(hex.as_bytes()).ok()?;
        if id.kind() != index.object_hash() || id.is_null() || ids.insert(mark, id).is_some() {
            return None;
        }
    }

    // The new index has a newer timestamp. Preserve Git's racy-entry protection
    // for paths whose metadata was obtained from the older index.
    let old_mtime = original.metadata().ok()?.mtime();
    for entry in index.entries_mut() {
        if i64::from(entry.stat.mtime.secs) >= old_mtime {
            entry.stat = Stat::default();
        }
    }
    let mut used = false;
    for hint in hints {
        crate::cli::check_stop().ok()?;
        let id = ids.get(&hint.mark)?;
        if let Some(entry) = index.entry_mut_by_path_and_stage(hint.path.as_slice().into(), Stage::Unconflicted)
            && entry.mode == hint.mode
        {
            entry.stat = hint.stat;
            entry.id = *id;
            used = true;
        }
    }
    if !used {
        return None;
    }
    let mut file = tempfile::Builder::new()
        .prefix("snapshot-marked-")
        .suffix(".index")
        .tempfile_in(original.parent()?)
        .ok()?;
    let options = gix::index::write::Options {
        extensions: gix::index::write::Extensions::None,
        ..Default::default()
    };
    let mut output = BufWriter::new(file.as_file_mut());
    index.write_to(&mut output, options).ok()?;
    output.flush().ok()?;
    drop(output);
    Some(file.into_temp_path())
}

fn open_beneath(root: &File, path: &Path) -> Option<File> {
    let mut parts = path.components().peekable();
    let mut parent = None;
    while let Some(part) = parts.next() {
        let Component::Normal(name) = part else { return None };
        if name.as_bytes().eq_ignore_ascii_case(b".git") {
            return None;
        }
        let name = CString::new(name.as_bytes()).ok()?;
        let flags = libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK;
        let flags = if parts.peek().is_some() {
            flags | libc::O_DIRECTORY
        } else {
            flags
        };
        let dir = parent.as_ref().unwrap_or(root);
        // SAFETY: dir is open and name is one NUL-terminated relative component.
        let fd = unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return None;
        }
        // SAFETY: the successful call returned a new descriptor owned by this function.
        parent = Some(unsafe { File::from_raw_fd(fd) });
    }
    parent
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pack_does_not_read_through_any_symlink_or_fifo() {
        let worktree = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("file"), b"outside").unwrap();
        std::os::unix::fs::symlink(outside.path(), worktree.path().join("directory")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("file"), worktree.path().join("file")).unwrap();
        let fifo = CString::new(worktree.path().join("fifo").as_os_str().as_bytes()).unwrap();
        // SAFETY: this is a valid NUL-terminated path in the temporary directory.
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        for path in [b"directory/file\0".as_slice(), b"file\0", b"fifo\0"] {
            assert!(
                prepare(worktree.path(), &worktree.path().join("index"), path, 1)
                    .unwrap()
                    .is_none()
            );
        }
    }

    #[test]
    fn coarse_timestamps_at_the_read_boundary_are_not_seeded() {
        // A two-second filesystem tick at 100 can cover changes at 100 and 101.
        let cutoff = StatCutoff {
            device: 12,
            older_than: 98,
        };
        assert!(cutoff.admits(12, 96, 96));
        assert!(!cutoff.admits(12, 96, 98));
        assert!(!cutoff.admits(12, 96, 100));
        assert!(!cutoff.admits(12, 100, 96));
        assert!(!cutoff.admits(13, 96, 96));
    }
}
