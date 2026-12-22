//! Incremental parser for the zero-context patch from Git's staged diff.
use super::{
    LINE_LIMIT, MAX_FINDINGS, PatchPath, RuleSet, SecretFinding, SecretReport, Syntax, first_hit, new_path, scan_error,
    syntax,
};
use crate::cli::check_stop;
use crate::error::{Error, Result};

// More than two fully octal-escaped long paths. Never truncate a name used by Unstage.
const HEADER_LIMIT: usize = 256 * 1024;

#[derive(Default, PartialEq, Eq)]
enum Phase {
    #[default]
    Start,
    Header,
    AwaitHunk,
    Hunk,
}

#[derive(Default)]
enum Header {
    #[default]
    NeedsHunks,
    New,
    Deleted,
    MetadataOnly,
}

impl Header {
    // With --full-index only an empty blob can be added or deleted without
    // a hunk. A mode change followed by IDs also needs hunks.
    fn after_index(&self, ids: &[u8]) -> Self {
        if matches!(self, Self::New | Self::Deleted)
            && let Some((old, new)) = std::str::from_utf8(ids).ok().and_then(|s| s.split_once(".."))
        {
            let (blob, absent) = if matches!(self, Self::New) {
                (new, old)
            } else {
                (old, new)
            };
            if absent.len() == blob.len()
                && absent.bytes().all(|b| b == b'0')
                && gix::ObjectId::from_hex(blob.as_bytes()).is_ok_and(|id| id.is_empty_blob())
            {
                return Self::MetadataOnly;
            }
        }
        Self::NeedsHunks
    }
}

#[derive(Default)]
struct File {
    phase: Phase,
    header: Header,
    path: Option<PatchPath>,
    format: Syntax,
    decoded: String,
    gitlink: bool,
    line: u32,
    old_left: u32,
    new_left: u32,
}

pub(super) struct PatchScanner<'a> {
    rules: &'a RuleSet,
    pending: Vec<u8>,
    file: File,
    report: SecretReport,
}

impl<'a> PatchScanner<'a> {
    pub(super) fn new(rules: &'a RuleSet) -> Self {
        Self {
            rules,
            pending: Vec::new(),
            file: File::default(),
            report: SecretReport::default(),
        }
    }

    pub(super) fn push(&mut self, chunk: &[u8]) -> Result<()> {
        for part in chunk.split_inclusive(|&b| b == b'\n') {
            check_stop()?;
            let data = part.strip_suffix(b"\n").unwrap_or(part);
            let first = self.pending.first().or(data.first()).copied();
            if self.file.phase == Phase::Hunk && matches!(first, Some(b'-' | b' ')) {
                // A context or deletion can be arbitrarily large. Keep just its marker.
                if self.pending.is_empty() {
                    self.pending.push(data[0]);
                }
            } else {
                let added = self.file.phase == Phase::Hunk && first == Some(b'+');
                let max = if added { LINE_LIMIT + 1 } else { HEADER_LIMIT };
                let len = self.pending.len().saturating_add(data.len());
                // A CR can be the last byte of a chunk and LF the first of the next.
                let cr = data.last().or(self.pending.last()) == Some(&b'\r');
                if len > max + usize::from(cr) {
                    return Err(scan_error(if added {
                        "an added line exceeds 8 MiB"
                    } else {
                        "oversized diff header"
                    }));
                }
                if self.pending.is_empty() && data.len() < part.len() {
                    let line = data.strip_suffix(b"\r").unwrap_or(data);
                    self.file.read(line, self.rules, &mut self.report)?;
                    continue;
                }
                // Near the limit avoid doubling a nearly full 8 MiB buffer for CRLF.
                if len > self.pending.capacity() && self.pending.capacity() > LINE_LIMIT / 2 {
                    self.pending.reserve_exact(LINE_LIMIT + 2 - self.pending.len());
                }
                self.pending.extend_from_slice(data);
            }
            if data.len() < part.len() {
                let line = self.pending.strip_suffix(b"\r").unwrap_or(&self.pending);
                self.file.read(line, self.rules, &mut self.report)?;
                self.pending.clear();
            }
        }
        check_stop()
    }

    pub(super) fn finish(mut self) -> Result<SecretReport> {
        check_stop()?;
        if !self.pending.is_empty() {
            self.file.read(&self.pending, self.rules, &mut self.report)?;
        }
        self.file.complete()?;
        check_stop()?;
        Ok(self.report)
    }
}

fn invalid() -> Error {
    scan_error("incomplete or invalid Git diff")
}

fn range(field: &str, sign: char) -> Result<(u32, u32)> {
    let field = field.strip_prefix(sign).ok_or_else(invalid)?;
    let (begin, count) = field.split_once(',').unwrap_or((field, "1"));
    let begin = begin.parse().map_err(|_| invalid())?;
    let count = count.parse().map_err(|_| invalid())?;
    if begin == 0 && count != 0 {
        return Err(invalid());
    }
    Ok((begin, count))
}

// Keep valid UTF-8 borrowed. For arbitrary blobs reuse one decoding buffer
// per file instead of allocating for every short run between binary LFs.
fn added_text<'a>(bytes: &'a [u8], decoded: &'a mut String) -> &'a str {
    let mut chunks = bytes.utf8_chunks();
    let Some(first) = chunks.next() else {
        return "";
    };
    if first.invalid().is_empty() {
        return first.valid();
    }
    decoded.clear();
    for chunk in std::iter::once(first).chain(chunks) {
        decoded.push_str(chunk.valid());
        if !chunk.invalid().is_empty() {
            decoded.push(char::REPLACEMENT_CHARACTER);
        }
    }
    decoded
}

impl File {
    fn complete(&self) -> Result<()> {
        if self.phase == Phase::AwaitHunk
            || self.phase == Phase::Header && !matches!(self.header, Header::MetadataOnly)
            || self.old_left != 0
            || self.new_left != 0
        {
            return Err(invalid());
        }
        Ok(())
    }

    fn read(&mut self, line: &[u8], rules: &RuleSet, report: &mut SecretReport) -> Result<()> {
        if line
            .strip_prefix(b"* Unmerged path ")
            .is_some_and(|path| !path.is_empty())
        {
            // An unmerged entry has no stage-zero content. Keep checking
            // unrelated staged files, but never swallow a truncated hunk.
            self.complete()?;
            *self = Self::default();
        } else if line.starts_with(b"diff --git ") {
            self.complete()?;
            *self = Self {
                phase: Phase::Header,
                ..Default::default()
            };
        } else if let Some(hunk) = line.strip_prefix(b"@@ ") {
            if !matches!(self.phase, Phase::AwaitHunk | Phase::Hunk) || self.old_left != 0 || self.new_left != 0 {
                return Err(invalid());
            }
            let header = String::from_utf8_lossy(hunk);
            let mut fields = header.split_ascii_whitespace();
            (_, self.old_left) = range(fields.next().ok_or_else(invalid)?, '-')?;
            (self.line, self.new_left) = range(fields.next().ok_or_else(invalid)?, '+')?;
            if fields.next() != Some("@@") || self.new_left != 0 && self.path.is_none() {
                return Err(invalid());
            }
            self.phase = Phase::Hunk;
        } else if self.phase == Phase::Header {
            if line.len() > HEADER_LIMIT {
                return Err(invalid());
            }
            if let Some(path) = line.strip_prefix(b"+++ ") {
                if path != b"/dev/null" {
                    // With core.quotePath enabled Git encodes non-UTF8 names as octal escapes.
                    let path = new_path(std::str::from_utf8(path).map_err(|_| invalid())?)?;
                    self.format = syntax(Some(&path.name));
                    self.path = Some(path);
                }
                self.phase = Phase::AwaitHunk;
            } else if line.starts_with(b"new file mode ") {
                self.header = Header::New;
                self.gitlink = line.ends_with(b" 160000");
            } else if line.starts_with(b"deleted file mode ") {
                self.header = Header::Deleted;
            } else if let Some(ids) = line.strip_prefix(b"index ") {
                self.gitlink |= line.ends_with(b" 160000");
                self.header = self.header.after_index(ids);
            } else if line.starts_with(b"new mode ") || line.starts_with(b"rename to ") {
                self.header = Header::MetadataOnly;
                if line.starts_with(b"new mode ") {
                    self.gitlink = line.ends_with(b" 160000");
                }
            } else if line.starts_with(b"--- ") {
                self.header = Header::NeedsHunks;
            } else if ![
                b"old mode ".as_slice(),
                b"rename from ",
                b"similarity index ",
                b"dissimilarity index ",
            ]
            .iter()
            .any(|prefix| line.starts_with(prefix))
            {
                return Err(invalid());
            }
        } else if self.phase == Phase::Hunk {
            match line.first() {
                Some(b'+') => {
                    self.new_left = self.new_left.checked_sub(1).ok_or_else(invalid)?;
                    let path = self.path.as_ref().ok_or_else(invalid)?;
                    if line.len() - 1 > LINE_LIMIT {
                        return Err(scan_error("an added line exceeds 8 MiB"));
                    }
                    if !self.gitlink
                        && !report.truncated
                        && let Some((kind, _)) =
                            first_hit(added_text(&line[1..], &mut self.decoded), self.format, &rules.own)
                    {
                        if report.findings.len() == MAX_FINDINGS {
                            report.truncated = true;
                        } else {
                            report.findings.push(SecretFinding {
                                path: path.escaped.as_ref().unwrap_or(&path.name).clone(),
                                can_unstage: path.escaped.is_none(),
                                line: self.line,
                                kind,
                                masked: crate::console::MASK.to_owned(),
                            });
                        }
                    }
                }
                Some(b'-') => {
                    self.old_left = self.old_left.checked_sub(1).ok_or_else(invalid)?;
                    return Ok(());
                }
                Some(b' ') | None => {
                    self.old_left = self.old_left.checked_sub(1).ok_or_else(invalid)?;
                    self.new_left = self.new_left.checked_sub(1).ok_or_else(invalid)?;
                }
                Some(b'\\') => return Ok(()), // No newline at end of file.
                _ => return Err(invalid()),
            }
            self.line = self.line.checked_add(1).ok_or_else(invalid)?;
        } else {
            return Err(invalid());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::{rules_snapshot, scan_patch_with};

    const KEY: &str = concat!("AKIA", "Q7XKZ3M4P2LJ6WVB");
    const FIRST: &str = "diff --git a/file b/file\n--- /dev/null\n+++ b/file\n@@ -0,0 +1 @@\n";

    fn scan(bytes: &[u8], size: usize) -> Result<SecretReport> {
        let rules = rules_snapshot();
        let mut scanner = PatchScanner::new(&rules);
        for chunk in bytes.chunks(size) {
            scanner.push(chunk)?;
        }
        scanner.finish()
    }

    #[test]
    fn stream_matches_complete_patch() {
        let patch = format!(
            "diff --git a/old b/old\n--- a/old\n+++ /dev/null\n@@ -1 +0,0 @@\n-{KEY}\n\
            diff --git a/x b/x\nold mode 100644\nnew mode 100755\n\
            diff --git a/dir/file b/dir/file\n--- /dev/null\n+++ \"b/dir/\\377\\t\\n\"\t\n@@ -0,0 +1,2 @@\r\n\
            +++ notes {KEY}\r\n+skip {KEY} # oxbow:allow\n\
            diff --git a/dir/other b/dir/other\n--- a/dir/other\n+++ b/dir/путь с пробелами\t\n\
            @@ -2,2 +2,2 @@ release\n common\n-removed {KEY}\n+новый {KEY}\r\n\
            @@ -4,0 +5 @@\n+{KEY}\n\\ No newline at end of file\n\
            diff --git a/dep b/dep\nindex 0123..3456 160000\n--- a/dep\n+++ b/dep\n@@ -1 +1 @@\n-Subproject commit before\n+Subproject commit {KEY}\n\
            diff --git a/dep b/dep\nnew file mode 160000\n--- /dev/null\n+++ b/dep\n@@ -0,0 +1 @@\n+Subproject commit {KEY}\n\
            diff --git a/file b/file\nold mode 160000\nnew mode 100644\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-before\n+Subproject commit {KEY}"
        );
        let report = scan_patch_with(patch.as_bytes(), &rules_snapshot()).unwrap();
        assert_eq!(report.findings.len(), 4);
        assert!(!report.findings[0].can_unstage);
        assert_eq!(
            (report.findings[1].path.as_str(), report.findings[1].line),
            ("dir/путь с пробелами", 3)
        );
        assert_eq!(report.findings[2].line, 5);
        assert_eq!(report.findings[3].path, "file");
        for size in [1, 7, 4096, usize::MAX] {
            assert_eq!(scan(patch.as_bytes(), size).unwrap(), report);
            assert_eq!(scan(b"", size).unwrap(), SecretReport::default());
        }
    }

    #[test]
    fn gitlinks_never_expand_but_renamed_regular_files_are_checked() {
        let mut fx = crate::secrets::support::Fixture::new();
        let mut nested = crate::secrets::support::Fixture::new();
        let old = nested.commit("one", "safe", "First");
        let new = nested.commit("two", KEY, "Second");
        fx.write("before", &format!("Subproject commit {KEY}\n"));
        fx.git(&["add", "before"]);
        fx.git(&["update-index", "--add", "--cacheinfo", "160000", &old, "dep"]);
        fx.git(&["commit", "-qm", "Base"]);
        fx.git(&["update-index", "--cacheinfo", "160000", &new, "dep"]);
        fx.git(&["mv", "before", "after"]);
        fx.git(&["config", "diff.renames", "true"]);
        let repo = crate::Repo::open(fx.path()).unwrap();
        for checkout in [false, true] {
            if checkout {
                std::fs::rename(nested.path(), fx.path().join("dep")).unwrap();
                // This Git configuration really does include the nested change by default.
                let expanded = fx.git(&[
                    "diff",
                    "--cached",
                    "--submodule=diff",
                    "--",
                    &crate::cli::literal("dep"),
                ]);
                assert!(expanded.contains(KEY));
            }
            for mode in ["short", "log", "diff"] {
                fx.git(&["config", "diff.submodule", mode]);
                let report = repo.staged_secret_report().unwrap();
                assert_eq!(report.findings.len(), 1, "{mode}, checkout={checkout}");
                assert_eq!(report.findings[0].path, "after");
                assert_eq!(report.findings[0].line, 1);
            }
        }
    }

    #[test]
    fn non_utf8_lines_reuse_storage_and_keep_visible_tokens() {
        let mut decoded = String::new();
        for line in [
            &b"before\xffafter\xe2\x82"[..],
            b"",
            b"\xff",
            b"\xf0\x90\x80\x80",
            b"text",
            b"a\xff\xfe\x00z",
        ] {
            assert_eq!(added_text(line, &mut decoded), String::from_utf8_lossy(line));
        }
        let mut patch = FIRST.as_bytes().to_vec();
        patch.extend_from_slice(b"+\0\xff ");
        patch.extend_from_slice(KEY.as_bytes());
        assert_eq!(scan(&patch, 2).unwrap().findings.len(), 1);
    }

    #[test]
    fn unmerged_paths_and_renames_do_not_hide_additions() {
        let patch = format!(
            "* Unmerged path foo\ndiff --git a/x b/f\nrename from x\nrename to f 160000\n--- a/x\n+++ b/f 160000\n@@ -0,0 +1 @@\n+{KEY}\n* Unmerged path bar\n"
        );
        for chunk in [1, 17, 4096] {
            let report = scan(patch.as_bytes(), chunk).unwrap();
            assert_eq!(report.findings.len(), 1);
            assert_eq!(report.findings[0].path, "f 160000");
            assert!(scan(format!("{FIRST}* Unmerged path foo\n").as_bytes(), chunk).is_err());
        }
    }

    #[test]
    fn limits_apply_to_added_bytes_even_after_truncation() {
        let rules = rules_snapshot();
        for n in [MAX_FINDINGS, MAX_FINDINGS + 1, 55] {
            let input = format!(
                "diff --git a/x b/x\n+++ b/x\n@@ -0,0 +1,{n} @@\n{}",
                format!("+{KEY}\n").repeat(n)
            );
            let report = scan(input.as_bytes(), 7).unwrap();
            assert_eq!(report, scan_patch_with(input.as_bytes(), &rules).unwrap());
            assert_eq!(report.truncated, n > MAX_FINDINGS);
            assert_eq!(report.findings.len(), MAX_FINDINGS);
            let mut parser = PatchScanner::new(&rules);
            parser.push(input.as_bytes()).unwrap();
            parser.push(b"@@ -0,0 +100 @@\n+").unwrap();
            assert!(parser.push(&vec![b'x'; LINE_LIMIT + 1]).is_err());
        }
        let mut input = FIRST.as_bytes().to_vec();
        input.extend_from_slice(format!("+{KEY} ").as_bytes());
        input.resize(FIRST.len() + 1 + LINE_LIMIT, 0xff);
        input.push(b'\r');
        let mut parser = PatchScanner::new(&rules);
        parser.push(&input).unwrap();
        parser.push(b"\n").unwrap();
        assert_eq!(parser.finish().unwrap().findings.len(), 1);
        assert!(scan(&input, 4096).is_err(), "CR at EOF is data");
    }

    #[test]
    fn invalid_or_incomplete_patch_stops_the_scan() {
        for suffix in [
            "",
            "index 111..222 100644\n",
            "new file mode 100644\n",
            "new file mode 100644\nindex 0000..e69d\n",
            "old mode 100644\nnew mode 100755\nindex 111..222\n",
            "new file mode 100644\n--- /dev/null\n",
            "+++ \"b/unterminated\n@@ -0,0 +1 @@\n+x",
            "+++ bad\n@@ -0,0 +1 @@\n+x",
            "@@ -0,0 +1 @@\n+x",
            "+++ b/x\n@@ malformed @@\n+x",
            "+++ b/x\n@@ -0,0 +1,2 @@\n+x\n",
            "+++ b/x\n+no hunk",
        ] {
            let patch = format!("diff --git a/x b/x\n{suffix}");
            assert!(scan(patch.as_bytes(), 1).is_err());
        }
        let rules = rules_snapshot();
        let mut parser = PatchScanner::new(&rules);
        parser.push(b"diff --git a/x b/x\n+++ b/").unwrap();
        assert!(parser.push(&vec![b'x'; LINE_LIMIT + 1]).is_err());
    }

    #[test]
    fn cancellation_cannot_finalize_a_partial_report() {
        use std::sync::{Arc, atomic::AtomicBool};
        let rules = rules_snapshot();
        let mut parser = PatchScanner::new(&rules);
        parser.push(format!("{FIRST}+{KEY}\n").as_bytes()).unwrap();
        let cancel = Arc::new(AtomicBool::new(true));
        crate::cli::stoppable(&cancel, || {
            assert!(matches!(parser.push(b"diff --git a/x b/x\n"), Err(Error::Cancelled)));
            assert!(matches!(parser.finish(), Err(Error::Cancelled)));
        });
    }

    #[test]
    fn stream_can_exceed_the_old_whole_patch_limit() {
        let rules = rules_snapshot();
        let mut parser = PatchScanner::new(&rules);
        parser
            .push(b"diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1,33 @@\n")
            .unwrap();
        let mut deletion = vec![b'a'; LINE_LIMIT + 1];
        deletion[0] = b'-';
        deletion.push(b'\n');
        parser.push(&deletion[..LINE_LIMIT]).unwrap();
        assert_eq!(parser.pending.len(), 1);
        parser.push(&deletion).unwrap();
        let mut added = deletion;
        added[..13].copy_from_slice(b"+oxbow:allow ");
        for _ in 0..32 {
            parser.push(&added).unwrap();
            assert!(parser.pending.is_empty());
        }
        parser.push(format!("+{KEY}\n").as_bytes()).unwrap();
        let report = parser.finish().unwrap();
        assert_eq!(report.findings.len(), 1);
        assert_eq!(report.findings[0].line, 33);
    }
}
