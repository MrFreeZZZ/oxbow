//! Browse Files at This Commit: the folders and files of any commit's tree, read by gix one
//! folder at a time; a file's text as it is there; and the file saved elsewhere as it is there.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use gix::object::tree::EntryKind;
use serde::{Deserialize, Serialize};

use crate::commit::{is_binary, starts_binary};
use crate::error::{Error, Result};
use crate::repo::Repo;

/// A file bigger than this shows no text: Save As still writes it.
pub const MAX_TEXT: u64 = 8 * 1024 * 1024;

/// What a Git LFS pointer file starts with.
const LFS_POINTER: &[u8] = b"version https://git-lfs.github.com/spec/v1";
const SEARCH_PAGE: usize = 200;
const PREVIEW_LENGTH: usize = 160;
const SEARCH_CACHE_BYTES: usize = MAX_TEXT as usize;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseSearchCursor {
    pub path: String,
    pub line: usize,
    /// Where the next line starts in the preview's UTF-8 text.
    #[serde(default)]
    pub byte_offset: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BrowseSearchHit {
    pub path: String,
    pub line: usize,
    pub preview: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct BrowseSearchPage {
    pub hits: Vec<BrowseSearchHit>,
    pub next: Option<BrowseSearchCursor>,
}

/// One entry of a folder in a commit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeItem {
    pub name: String,
    /// From the repository's top folder.
    pub path: String,
    pub kind: TreeKind,
    /// Bytes of a file; 0 for the others.
    pub size: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TreeKind {
    Folder,
    File,
    /// A file that runs as a program.
    Executable,
    /// A symbolic link: its text is where it points.
    Link,
    /// Another repository's commit.
    Submodule,
}

/// A file as a commit has it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileAt {
    pub path: String,
    /// Its blob, for drawing a picture from its bytes.
    pub id: String,
    pub size: u64,
    /// Its text, or None for a binary file or one over [`MAX_TEXT`].
    pub text: Option<String>,
    pub binary: bool,
    /// A Git LFS pointer: the file itself is kept on the LFS server.
    pub lfs: bool,
}

impl Repo {
    fn browse_revision<'a>(&self, rev: &'a str) -> Result<std::borrow::Cow<'a, str>> {
        if !self.uses_reftable() || self.is_full_oid(rev) {
            return Ok(rev.into());
        }
        let tree = format!("{rev}^{{tree}}");
        let out = self
            .run(&crate::cli::GitCommand::new([
                "rev-parse",
                "--verify",
                "--end-of-options",
                &tree,
            ]))
            .map_err(|_| Error::UnknownCommit(rev.to_owned()))?;
        Ok(out.stdout.trim().to_owned().into())
    }

    /// The folder `dir` ("" for the top) of `rev`'s tree: folders first, then files, by name.
    pub fn tree_at(&self, rev: &str, dir: &str) -> Result<Vec<TreeItem>> {
        let repo = self.local();
        let mut tree = tree_of(&repo, &self.browse_revision(rev)?)?;
        if !dir.is_empty() {
            let entry = tree
                .peel_to_entry_by_path(dir)
                .map_err(Error::git)?
                .filter(|e| e.mode().is_tree())
                .ok_or_else(|| Error::Git(format!("{rev} has no folder {dir}")))?;
            tree = entry.object().map_err(Error::git)?.into_tree();
        }
        let mut out = Vec::new();
        for entry in tree.iter() {
            let entry = entry.map_err(Error::git)?;
            let name = entry.filename().to_string();
            let kind = match entry.kind() {
                EntryKind::Tree => TreeKind::Folder,
                EntryKind::Blob => TreeKind::File,
                EntryKind::BlobExecutable => TreeKind::Executable,
                EntryKind::Link => TreeKind::Link,
                EntryKind::Commit => TreeKind::Submodule,
            };
            let size = match kind {
                TreeKind::File | TreeKind::Executable => repo.find_header(entry.oid()).map_or(0, |h| h.size()),
                _ => 0,
            };
            let path = if dir.is_empty() {
                name.clone()
            } else {
                format!("{dir}/{name}")
            };
            out.push(TreeItem { name, path, kind, size });
        }
        out.sort_by(|a, b| {
            (a.kind != TreeKind::Folder)
                .cmp(&(b.kind != TreeKind::Folder))
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
                .then_with(|| a.name.cmp(&b.name))
        });
        Ok(out)
    }

    /// Every file of `rev`'s tree, sorted by path, for finding one by name.
    pub fn files_at(&self, rev: &str) -> Result<Vec<String>> {
        let repo = self.local();
        let tree = tree_of(&repo, &self.browse_revision(rev)?)?;
        paths_of(&tree)
    }

    /// Find a literal in the commit's text files and stored link targets, in path/line order.
    pub fn search_text_at(
        &self,
        rev: &str,
        query: &str,
        match_case: bool,
        after: Option<&BrowseSearchCursor>,
        cancel: &AtomicBool,
    ) -> Result<BrowseSearchPage> {
        let check = || {
            if cancel.load(Ordering::Relaxed) {
                Err(Error::Cancelled)
            } else {
                Ok(())
            }
        };
        check()?;
        if query.trim().is_empty() || query.contains('\n') || query.len() > MAX_TEXT as usize {
            return Ok(BrowseSearchPage::default());
        }
        let matcher = regex::RegexBuilder::new(&regex::escape(query))
            .case_insensitive(!match_case)
            .build()
            .map_err(Error::git)?;
        let mut repo = self.local();
        // Keep enough room to reuse a blob shared by several paths, without retaining a scan's
        // worth of decoded blobs.
        repo.object_cache_size(SEARCH_CACHE_BYTES);
        let tree = tree_of(&repo, &self.browse_revision(rev)?)?;

        struct Frame<'repo> {
            tree: gix::Tree<'repo>,
            next: usize,
            prefix: usize,
        }
        // Git orders a directory as its name followed by '/'. Descending immediately gives
        // bytewise path order with only the ancestor trees in memory.
        let mut stack = vec![Frame {
            tree,
            next: 0,
            prefix: 0,
        }];
        let mut path = Vec::new();
        let mut page = BrowseSearchPage::default();
        let mut last_offset = 0;
        while let Some(frame) = stack.last_mut() {
            check()?;
            let mut entries = gix::objs::TreeRefIter::from_bytes(&frame.tree.data[frame.next..], frame.tree.id.kind());
            let Some(entry) = entries.next() else {
                stack.pop();
                continue;
            };
            let entry = entry.map_err(Error::git)?;
            frame.next = entries.offset_to_next_entry(&frame.tree.data);
            if !entry.mode.is_tree() && !entry.mode.is_blob_or_symlink() {
                continue;
            }
            path.truncate(frame.prefix);
            path.extend_from_slice(entry.filename);
            if entry.mode.is_tree() {
                path.push(b'/');
                if after.is_none_or(|cursor| {
                    path.as_slice() >= cursor.path.as_bytes() || cursor.path.as_bytes().starts_with(&path)
                }) {
                    let tree = repo.find_tree(entry.oid.to_owned()).map_err(Error::git)?;
                    stack.push(Frame {
                        tree,
                        next: 0,
                        prefix: path.len(),
                    });
                }
                continue;
            }
            if after.is_some_and(|cursor| path.as_slice() < cursor.path.as_bytes()) {
                continue;
            }
            // Browse paths are UTF-8. A lossy path would not open the blob that matched.
            let Ok(path) = std::str::from_utf8(&path) else {
                continue;
            };
            let oid = entry.oid.to_owned();
            if repo.find_header(oid).map_err(Error::git)?.size() > MAX_TEXT {
                continue;
            }
            let blob = repo.find_blob(oid).map_err(Error::git)?;
            if (is_binary(&blob.data) && !entry.mode.is_link()) || blob.data.starts_with(LFS_POINTER) {
                continue;
            }
            let text = String::from_utf8_lossy(&blob.data);
            let cursor = after.filter(|cursor| cursor.path == path);
            let skip = cursor.map_or(0, |cursor| cursor.line);
            let offset = cursor.and_then(|cursor| cursor.byte_offset).filter(|&offset| {
                offset > 0
                    && skip <= offset
                    && text.is_char_boundary(offset)
                    && (offset == text.len() || text.as_bytes()[offset - 1] == b'\n')
            });
            let mut byte_offset = offset.unwrap_or(0);
            let base_line = offset.map_or(0, |_| skip);
            for (index, line) in text[byte_offset..].split_inclusive('\n').enumerate() {
                check()?;
                let number = base_line + index + 1;
                byte_offset += line.len();
                if number <= skip {
                    continue;
                }
                let line = line.strip_suffix('\n').unwrap_or(line);
                let line = line.strip_suffix('\r').unwrap_or(line);
                let Some(found) = matcher.find(line) else {
                    continue;
                };
                if page.hits.len() == SEARCH_PAGE {
                    check()?;
                    let last = &page.hits[SEARCH_PAGE - 1];
                    page.next = Some(BrowseSearchCursor {
                        path: last.path.clone(),
                        line: last.line,
                        byte_offset: Some(last_offset),
                    });
                    return Ok(page);
                }
                page.hits.push(BrowseSearchHit {
                    path: path.to_owned(),
                    line: number,
                    preview: search_preview(line, found.start(), found.end()),
                });
                last_offset = byte_offset;
            }
        }
        check()?;
        Ok(page)
    }

    /// The file `path` as `rev` has it: its text when it is text and not too big to show.
    pub fn file_at(&self, rev: &str, path: &str) -> Result<FileAt> {
        let repo = self.local();
        let (id, kind) = blob_of(&repo, &self.browse_revision(rev)?, path)?;
        let size = repo.find_header(id).map_err(Error::git)?.size();
        if size > MAX_TEXT {
            return Ok(FileAt {
                path: path.to_owned(),
                id: id.to_string(),
                size,
                text: None,
                binary: false,
                lfs: false,
            });
        }
        let data = repo.find_object(id).map_err(Error::git)?.detach().data;
        // A symbolic link's text is the path it points to.
        let binary = kind != EntryKind::Link && is_binary(&data);
        Ok(FileAt {
            path: path.to_owned(),
            id: id.to_string(),
            size,
            lfs: data.starts_with(LFS_POINTER),
            text: (!binary).then(|| String::from_utf8_lossy(&data).into_owned()),
            binary,
        })
    }

    /// Whether the file in this commit contains binary data, without returning its contents.
    pub fn file_is_binary(&self, rev: &str, path: &str) -> Result<bool> {
        let repo = self.local();
        let (id, kind) = blob_of(&repo, &self.browse_revision(rev)?, path)?;
        if kind == EntryKind::Link {
            return Ok(false);
        }
        let size = repo.find_header(id).map_err(Error::git)?.size();
        if size > MAX_TEXT {
            return starts_binary(&repo, id, size);
        }
        Ok(is_binary(&repo.find_blob(id).map_err(Error::git)?.data))
    }

    /// Save As: the file `path` as `rev` has it, written to `to`, byte for byte.
    pub fn save_file_at(&self, rev: &str, path: &str, to: &Path) -> Result<()> {
        let repo = self.local();
        let (id, _) = blob_of(&repo, &self.browse_revision(rev)?, path)?;
        let data = repo.find_object(id).map_err(Error::git)?.detach().data;
        std::fs::write(to, data).map_err(|err| Error::Git(format!("Couldn’t write {}: {err}", to.display())))
    }
}

fn search_preview(line: &str, from: usize, to: usize) -> String {
    if line.chars().take(PREVIEW_LENGTH + 1).count() <= PREVIEW_LENGTH {
        return line.to_owned();
    }
    let matched = line[from..to].chars().take(PREVIEW_LENGTH - 2).count();
    let context = (PREVIEW_LENGTH - 2 - matched).min(40);
    let start = line[..from]
        .char_indices()
        .rev()
        .take(context)
        .last()
        .map_or(from, |(at, _)| at);
    let end = line[start..]
        .char_indices()
        .nth(PREVIEW_LENGTH - 2)
        .map_or(line.len(), |(at, _)| start + at);
    format!(
        "{}{}{}",
        if start > 0 { "…" } else { "" },
        &line[start..end],
        if end < line.len() { "…" } else { "" }
    )
}

/// The tree of `rev`: a commit, a branch, a tag or a tree.
fn tree_of<'r>(repo: &'r gix::Repository, rev: &str) -> Result<gix::Tree<'r>> {
    repo.rev_parse_single(rev)
        .map_err(|_| Error::UnknownCommit(rev.to_owned()))?
        .object()
        .map_err(Error::git)?
        .peel_to_tree()
        .map_err(Error::git)
}

/// The blob of a file of `rev`, and whether it is a link or a file.
pub(crate) fn blob_of(repo: &gix::Repository, rev: &str, path: &str) -> Result<(gix::ObjectId, EntryKind)> {
    let mut tree = tree_of(repo, rev)?;
    let entry = tree
        .peel_to_entry_by_path(path)
        .map_err(Error::git)?
        .filter(|e| e.mode().is_blob() || e.mode().is_link())
        .ok_or_else(|| Error::Git(format!("{rev} has no file {path}")))?;
    Ok((entry.object_id(), entry.mode().kind()))
}

/// Every file and link of `tree`, sorted by path.
pub(crate) fn paths_of(tree: &gix::Tree<'_>) -> Result<Vec<String>> {
    let entries = tree.traverse().breadthfirst.files().map_err(Error::git)?;
    let mut paths: Vec<String> = entries
        .into_iter()
        .filter(|e| e.mode.is_blob() || e.mode.is_link())
        .map(|e| e.filepath.to_string())
        .collect();
    paths.sort();
    Ok(paths)
}
