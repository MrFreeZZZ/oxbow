//! Index a VSIX in memory. Only requested theme files are decompressed.
use std::collections::BTreeMap;
use std::io::Cursor;

use zip::ZipArchive;

use super::source::{FILE_LIMIT, bounded, relative};
use crate::CommandResult;

pub(super) const ARCHIVE_LIMIT: usize = 25 * 1024 * 1024;
const INVALID: &str = "Invalid VSIX archive.";

pub(super) struct Archive(ZipArchive<Cursor<Vec<u8>>>);

impl Archive {
    pub(super) fn new(data: Vec<u8>) -> CommandResult<Self> {
        if data.len() > ARCHIVE_LIMIT {
            return Err("VSIX exceeds 25 MiB.".into());
        }
        let mut zip = ZipArchive::new(Cursor::new(data)).map_err(|_| INVALID)?;
        if zip.len() > 4096 {
            return Err("VSIX exceeds 4096 entries.".into());
        }
        zip.validate_header_consistency().map_err(|_| INVALID)?;
        let mut names = BTreeMap::new();
        for i in 0..zip.len() {
            let item = zip.by_index_raw(i).map_err(|_| INVALID)?;
            let dir = item.is_dir();
            let kind = item.unix_mode().unwrap_or_default() & 0o170000;
            if item.encrypted() || item.is_symlink() || (kind != 0 && kind != if dir { 0o040000 } else { 0o100000 }) {
                return Err("Unsupported VSIX entry.".into());
            }
            let name = std::str::from_utf8(item.name_raw()).map_err(|_| INVALID)?;
            let path = name.strip_suffix('/').unwrap_or(name);
            if relative("", path)? != path || names.insert(path.to_lowercase(), dir).is_some() {
                return Err("Conflicting VSIX paths.".into());
            }
        }
        for (path, dir) in &names {
            if !dir {
                let prefix = format!("{path}/");
                if names
                    .range(prefix.clone()..)
                    .next()
                    .is_some_and(|(next, _)| next.starts_with(&prefix))
                {
                    return Err("VSIX file conflicts with a directory.".into());
                }
            }
        }
        Ok(Self(zip))
    }

    pub(super) fn read(&mut self, path: &str) -> CommandResult<Option<Vec<u8>>> {
        let name = format!("extension/{path}");
        let Some(index) = self.0.index_for_name_raw(name.as_bytes()) else {
            return Ok(None);
        };
        let entry = self.0.by_index(index).map_err(|_| INVALID)?;
        let size = entry.size();
        let data = bounded(entry, FILE_LIMIT)?;
        if data.len() as u64 != size {
            return Err(INVALID.into());
        }
        Ok(Some(data))
    }
}
