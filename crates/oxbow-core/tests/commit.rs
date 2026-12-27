mod support;

use std::sync::atomic::AtomicBool;

use oxbow_core::{DiffContext, Error, FileStatus, LineKind, Repo, Source};
use support::Fixture;

#[test]
fn history_counts_distinguish_empty_commits_from_unknown_changes() {
    let mut fx = Fixture::new();
    let root = fx.commit("a", "one", "Root");
    fx.git(&["commit", "--allow-empty", "-m", "Empty"]);
    let empty = fx.git(&["rev-parse", "HEAD"]);
    let repo = Repo::open(fx.path()).unwrap();
    let ids = [empty, "missing".into(), root];
    assert_eq!(
        repo.commit_file_counts(&ids, &AtomicBool::new(false)).unwrap(),
        [Some(0), None, Some(1)]
    );
    assert!(matches!(
        repo.commit_file_counts(&ids, &AtomicBool::new(true)),
        Err(Error::Cancelled)
    ));
}

#[test]
fn commit_detail_lists_changed_files_with_counts() {
    let mut fx = Fixture::new();
    fx.write("keep.txt", "same\n");
    fx.write("old_name.txt", "one\ntwo\nthree\nfour\nfive\n");
    fx.commit("src/app.rs", "fn main() {\n    let timeout = 10;\n}\n", "Root");
    fx.git(&["mv", "old_name.txt", "new_name.txt"]);
    fx.write("src/app.rs", "fn main() {\n    let timeout = 30;\n}\n");
    fx.write("logo.png", "\u{0}\u{1}PNG");
    let id = fx.commit("README.md", "# Oxbow\n", "Raise timeout\n\nLogin needs more time.");

    let repo = Repo::open(fx.path()).unwrap();
    let detail = repo.commit_detail(&id).unwrap();
    let counts = repo
        .commit_file_counts(std::slice::from_ref(&id), &AtomicBool::new(false))
        .unwrap();
    assert_eq!(counts, [Some(detail.files.len())]);
    assert_eq!(detail.summary, "Raise timeout");
    assert_eq!(detail.body, "Login needs more time.");
    assert_eq!(detail.author.name, "Alexander");
    assert_eq!(detail.parents.len(), 1);

    let files: Vec<_> = detail
        .files
        .iter()
        .map(|f| (f.path.as_str(), f.status, f.additions, f.deletions, f.binary))
        .collect();
    assert_eq!(
        files,
        [
            ("README.md", FileStatus::Added, 1, 0, false),
            ("logo.png", FileStatus::Added, 0, 0, true),
            ("new_name.txt", FileStatus::Renamed, 0, 0, false),
            ("src/app.rs", FileStatus::Modified, 1, 1, false),
        ]
    );
    assert_eq!(detail.files[2].old_path.as_deref(), Some("old_name.txt"));

    let diffs = repo.commit_diff(&id, Some("src/app.rs"), DiffContext::Compact).unwrap();
    assert_eq!(diffs.len(), 1);
    let lines = &diffs[0].hunks[0].lines;
    let kinds: Vec<_> = lines.iter().map(|l| l.kind).collect();
    assert_eq!(
        kinds,
        [LineKind::Context, LineKind::Removed, LineKind::Added, LineKind::Context]
    );
    let changed: Vec<_> = lines[2]
        .words
        .as_ref()
        .unwrap()
        .iter()
        .filter(|w| w.changed)
        .map(|w| w.text.as_str())
        .collect();
    assert_eq!(changed, ["30"]);

    let all = repo.commit_diff(&id, None, DiffContext::Compact).unwrap();
    assert_eq!(all.len(), 4);
}

#[test]
fn root_commit_diffs_against_nothing() {
    let mut fx = Fixture::new();
    let id = fx.commit("a.txt", "a\nb\n", "Root");
    let repo = Repo::open(fx.path()).unwrap();
    let detail = repo.commit_detail(&id).unwrap();
    assert!(detail.parents.is_empty());
    assert_eq!(detail.files[0].additions, 2);
}

#[test]
fn unknown_commit_is_an_error() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    let repo = Repo::open(fx.path()).unwrap();
    assert!(repo.commit_detail("0123456789012345678901234567890123456789").is_err());
    assert!(repo.commit_detail("not-a-sha").is_err());
}

#[test]
fn unusual_changes_are_described() {
    let mut fx = Fixture::new();
    // `git add -A` keeps the mode set with `update-index` instead of reading it from the disk.
    fx.git(&["config", "core.filemode", "false"]);
    let body: String = (1..=20).map(|i| format!("line {i}\n")).collect();
    fx.write("retry.rs", &body);
    fx.write("release.sh", "echo hi\n");
    fx.write("windows.rs", "a\r\nb\r\n");
    fx.write("font.woff2", "\u{0}old");
    fx.commit("big.json", "", "Root");
    fx.git(&["mv", "retry.rs", "backoff.rs"]);
    fx.write("backoff.rs", &body.replace("line 3\n", "line three\n"));
    fx.git(&["update-index", "--chmod=+x", "release.sh"]);
    fx.write("windows.rs", "a\nb\n");
    fx.write("font.woff2", "\u{0}newer");
    let big: String = (1..=30).map(|i| format!("{i}\n")).collect();
    let id = fx.commit("big.json", &big, "Unusual");

    let repo = Repo::open(fx.path()).unwrap();
    let detail = repo.commit_detail(&id).unwrap();
    let file = |p: &str| detail.files.iter().find(|f| f.path == p).unwrap().clone();

    let renamed = file("backoff.rs");
    assert_eq!(renamed.status, FileStatus::Renamed);
    assert_eq!(renamed.similarity, Some(95));

    let mode = file("release.sh").mode.unwrap();
    assert_eq!((mode.old.as_str(), mode.new.as_str()), ("100644", "100755"));

    let eol = file("windows.rs").eol.unwrap();
    assert_eq!((eol.from.as_str(), eol.to.as_str(), eol.lines), ("CRLF", "LF", 2));
    assert!(file("backoff.rs").eol.is_none());

    let font = file("font.woff2");
    assert!(font.binary);
    assert_eq!((font.old_size, font.new_size), (Some(4), Some(6)));

    let diffs = repo.commit_diff(&id, Some("font.woff2"), DiffContext::Compact).unwrap();
    let Some(oxbow_core::Source::Blob { id: blob }) = &diffs[0].new else {
        panic!("no new side")
    };
    assert_eq!(repo.read_source(&diffs[0].new.clone().unwrap()).unwrap(), b"\0newer");
    assert_eq!(blob.len(), id.len());

    let mut limited = repo.clone();
    limited.set_diff_options(oxbow_core::DiffOptions {
        max_lines: 10,
        ..repo.diff_options()
    });
    let big = &limited
        .commit_diff(&id, Some("big.json"), DiffContext::Compact)
        .unwrap()[0];
    assert!(big.limited && big.hunks.is_empty());
    assert_eq!(big.file.additions, 30);
    let small = &limited
        .commit_diff(&id, Some("backoff.rs"), DiffContext::Compact)
        .unwrap()[0];
    assert!(!small.limited && !small.hunks.is_empty());
}

#[test]
fn working_copy_reports_mode_and_line_endings() {
    let mut fx = Fixture::new();
    fx.write("release.sh", "echo hi\n");
    fx.commit("windows.rs", "a\r\nb\r\n", "Root");
    fx.write("windows.rs", "a\nb\n");
    fx.git(&["update-index", "--chmod=+x", "release.sh"]);

    let repo = Repo::open(fx.path()).unwrap();
    let eol = repo
        .working_diff("windows.rs", oxbow_core::Side::Unstaged, false)
        .unwrap();
    assert_eq!(eol.file.eol.as_ref().unwrap().lines, 2);
    assert!(eol.hunks[0].lines[0].cr);
    assert!(matches!(eol.new, Some(oxbow_core::Source::Worktree { .. })));
    let mode = repo
        .working_diff("release.sh", oxbow_core::Side::Staged, false)
        .unwrap();
    assert_eq!(mode.file.mode.unwrap().new, "100755");
}

#[test]
fn working_diff_over_the_limit_reads_no_patch() {
    let mut fx = Fixture::new();
    fx.commit("data.txt", "start\n", "Root");
    let long: String = (0..30).map(|i| format!("line {i}\n")).collect();
    fx.write("data.txt", &long);

    let mut repo = Repo::open(fx.path()).unwrap();
    repo.set_diff_options(oxbow_core::DiffOptions {
        max_lines: 10,
        ..repo.diff_options()
    });
    let diff = repo
        .working_diff("data.txt", oxbow_core::Side::Unstaged, false)
        .unwrap();
    assert!(diff.limited && !diff.too_large && diff.hunks.is_empty());
    assert_eq!((diff.file.additions, diff.file.deletions), (30, 1));
    assert!(matches!(diff.old, Some(oxbow_core::Source::Blob { .. })));
    assert!(matches!(diff.new, Some(oxbow_core::Source::Worktree { .. })));

    // Staged, both sides are blobs, read from `git diff --raw`.
    fx.git(&["add", "data.txt"]);
    let staged = repo.working_diff("data.txt", oxbow_core::Side::Staged, false).unwrap();
    assert!(staged.limited);
    let (Some(oxbow_core::Source::Blob { id: old }), Some(oxbow_core::Source::Blob { id: new })) =
        (&staged.old, &staged.new)
    else {
        panic!("no blob sides");
    };
    assert_eq!(repo.read_source(&staged.new.clone().unwrap()).unwrap(), long.as_bytes());
    assert_ne!(old, new);
    assert_eq!(repo.source_size(&staged.new.clone().unwrap()), Some(long.len() as u64));
    // A preview reads a side only up to its size limit.
    let side = staged.new.clone().unwrap();
    assert!(repo.read_source_within(&side, long.len() as u64 - 1).is_err());
    assert_eq!(
        repo.read_source_within(&side, long.len() as u64).unwrap(),
        long.as_bytes()
    );
}

#[test]
fn a_blob_too_big_to_diff_still_shows_whether_it_is_binary() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "1\n", "Root");
    let big = 17 * 1024 * 1024;
    fx.write("large.bmp", &format!("BM\0{}", "x".repeat(big)));
    let id = fx.commit("big.txt", &"line\n".repeat(big / 5 + 1), "Big files");
    let repo = Repo::open(fx.path()).unwrap();

    let diffs = repo.commit_diff(&id, None, DiffContext::Compact).unwrap();
    let diff = |p: &str| diffs.iter().find(|d| d.file.path == p).unwrap();
    // A picture keeps its preview: binary, not "too large to diff".
    let picture = diff("large.bmp");
    assert!(picture.file.binary && !picture.too_large);
    assert_eq!(picture.file.new_size, Some(big as u64 + 3));
    assert!(picture.new.is_some());
    let text = diff("big.txt");
    assert!(!text.file.binary && text.too_large);
}

#[test]
fn where_a_shallow_clone_stops_the_commit_waits_for_its_parent() {
    let mut origin = Fixture::new();
    for n in 1..=4 {
        origin.commit("a.txt", &format!("{n}\n"), &format!("Commit {n}"));
    }
    let mut clone = Fixture::new();
    let url = format!("file://{}", origin.path().display());
    let dir = clone.path().join("shallow");
    let dir = dir.to_str().unwrap();
    clone.git(&["clone", "-q", "--depth=2", &url, dir]);
    let end = clone.git(&["-C", dir, "rev-parse", "HEAD~1"]);
    let repo = Repo::open(dir).unwrap();

    let detail = repo.commit_detail(&end).unwrap();
    let counts = || {
        repo.commit_file_counts(std::slice::from_ref(&end), &AtomicBool::new(false))
            .unwrap()
    };
    assert_eq!(counts(), [None]);
    assert!(detail.shallow_end);
    assert_eq!(detail.parents.len(), 1);
    assert!(detail.files.is_empty());
    assert!(repo.commit_diff(&end, None, DiffContext::Compact).unwrap().is_empty());

    clone.git(&["-C", dir, "fetch", "-q", "--deepen=1", "origin"]);
    let detail = repo.commit_detail(&end).unwrap();
    assert_eq!(counts(), [Some(1)]);
    assert!(!detail.shallow_end);
    assert_eq!(detail.files.len(), 1);
    assert_eq!(repo.commit_diff(&end, None, DiffContext::Compact).unwrap().len(), 1);
}

#[test]
fn a_big_commit_lists_its_files_at_once_and_diffs_them_a_page_at_a_time() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    for n in 0..6 {
        fx.write(&format!("f{n}.txt"), &"line\n".repeat(10));
    }
    let id = fx.commit("a.txt", "b\n", "Many files");
    let repo = Repo::open(fx.path()).unwrap();
    let go = AtomicBool::new(false);

    // The list alone: paths and how each changed, no counts.
    let quick = repo.commit_detail_with(&id, None, &go).unwrap();
    assert!(!quick.counted);
    assert_eq!(quick.files.len(), 7);
    assert!(quick.files.iter().all(|f| f.additions == 0));
    let counted = repo.commit_detail(&id).unwrap();
    assert!(counted.counted);
    assert_eq!(counted.files[1].additions, 10);
    // Files whose diffs are shown already are not counted again.
    let rest = repo.commit_detail_with(&id, Some(3), &go).unwrap();
    assert_eq!(rest.counted_from, 3);
    assert_eq!(rest.files[1].additions, 0);
    assert_eq!(rest.files[4].additions, 10);

    // Pages of about 25 lines: the files come in order, each once.
    let mut paths = Vec::new();
    let mut from = Some(0);
    let mut pages = 0;
    while let Some(at) = from {
        let page = repo.commit_diff_page(&id, at, 25, DiffContext::Compact, &go).unwrap();
        assert_eq!(page.files, 7);
        paths.extend(page.diffs.iter().map(|d| d.file.path.clone()));
        from = page.next;
        pages += 1;
    }
    let all: Vec<_> = counted.files.iter().map(|f| f.path.clone()).collect();
    assert_eq!(paths, all);
    assert!(pages > 1);

    // A newer question stopped it.
    let stop = AtomicBool::new(true);
    assert!(matches!(
        repo.commit_diff_page(&id, 0, 25, DiffContext::Compact, &stop),
        Err(Error::Cancelled)
    ));
    assert!(matches!(
        repo.commit_detail_with(&id, Some(0), &stop),
        Err(Error::Cancelled)
    ));
    // So does a file's diff of its own.
    assert!(matches!(
        repo.commit_diff_with(&id, Some("f0.txt"), DiffContext::Compact, &stop),
        Err(Error::Cancelled)
    ));
    assert_eq!(
        repo.commit_diff_with(&id, Some("f0.txt"), DiffContext::Compact, &go)
            .unwrap()[0]
            .file
            .additions,
        10
    );
}

#[test]
fn source_totals_keep_order_and_isolate_unreadable_sources() {
    let mut fx = Fixture::new();
    fx.commit("lines.txt", "one\r\ntwo\nlast", "Root");
    let blob = Source::Blob {
        id: fx.git(&["rev-parse", "HEAD:lines.txt"]),
    };
    fx.write("empty.txt", "");
    let file = Source::Worktree {
        path: "empty.txt".into(),
    };
    let missing = Source::Worktree {
        path: "gone.txt".into(),
    };
    let invalid = Source::Blob { id: "invalid".into() };
    let repo = Repo::open(fx.path()).unwrap();
    assert!(repo.source_totals(&[]).is_empty());
    assert_eq!(
        repo.source_totals(&[blob.clone(), missing, file.clone(), invalid, blob]),
        vec![Some(3), None, Some(0), None, Some(3)]
    );
    fx.write("empty.txt", "now a line\n");
    assert_eq!(repo.source_totals(&[file]), vec![Some(1)]);
}

#[test]
fn unchanged_lines_between_hunks_are_read_from_the_old_side() {
    let mut fx = Fixture::new();
    let before: String = (1..=60).map(|n| format!("line {n}\n")).collect::<String>() + "last\r\n";
    fx.commit("notes.txt", &before, "Root");
    let after = before
        .replace("line 10\n", "line ten\n")
        .replace("line 50\n", "line fifty\n");
    let id = fx.commit("notes.txt", &after, "Edit");

    let repo = Repo::open(fx.path()).unwrap();
    let diff = &repo.commit_diff(&id, Some("notes.txt"), DiffContext::Compact).unwrap()[0];
    assert_eq!(diff.hunks.len(), 2);
    let old = diff.old.clone().unwrap();
    // The gap after the first hunk starts at line 14.
    let read = repo.read_lines(&old, 14, 3).unwrap();
    let texts: Vec<_> = read.lines.iter().map(|l| l.text.as_str()).collect();
    assert_eq!(texts, ["line 14", "line 15", "line 16"]);
    assert_eq!(read.total, 61);
    let last = repo.read_lines(&old, 60, 5).unwrap();
    assert_eq!(last.lines.len(), 2);
    assert_eq!((last.lines[1].text.as_str(), last.lines[1].cr), ("last", true));
    assert!(repo.read_lines(&old, 62, 5).unwrap().lines.is_empty());
    assert_eq!(repo.read_lines(&old, 1, 0).unwrap().total, 61);

    // Uncommitted changes read theirs from the index, which the working copy doesn't move.
    fx.write("notes.txt", &after.replace("line 30\n", "line thirty\n"));
    let working = repo
        .working_diff("notes.txt", oxbow_core::Side::Unstaged, false)
        .unwrap();
    let read = repo.read_lines(&working.old.clone().unwrap(), 50, 1).unwrap();
    assert_eq!(read.lines[0].text, "line fifty");
}

#[test]
fn lines_of_a_file_on_disk_are_read_again_once_it_changes() {
    let mut fx = Fixture::new();
    let text = |word: &str| -> String { (1..=40).map(|n| format!("{word} {n}\n")).collect() };
    fx.commit("notes.txt", &text("line"), "Root");
    let repo = Repo::open(fx.path()).unwrap();
    let file = Source::Worktree {
        path: "notes.txt".into(),
    };
    let at = |secs: u64| std::time::SystemTime::now() - std::time::Duration::from_secs(secs);
    let set_time = |time| {
        std::fs::File::options()
            .write(true)
            .open(fx.path().join("notes.txt"))
            .unwrap()
            .set_modified(time)
            .unwrap();
    };
    let first = |repo: &Repo| repo.read_lines(&file, 1, 1).unwrap().lines[0].text.clone();

    // Saved a while ago: its lines are kept.
    set_time(at(60));
    assert_eq!(first(&repo), "line 1");
    assert_eq!(repo.read_lines(&file, 40, 5).unwrap().lines.len(), 1);
    // Edited outside to the same size, and saved later: read again.
    fx.write("notes.txt", &text("LINE"));
    set_time(at(30));
    assert_eq!(first(&repo), "LINE 1");
    // Grown, at the same time as before: read again.
    fx.write("notes.txt", &(text("more") + "extra\n"));
    set_time(at(30));
    assert_eq!(first(&repo), "more 1");
    assert_eq!(repo.read_lines(&file, 1, 0).unwrap().total, 41);
    // Replaced by another file, as editors save: read again.
    let other = fx.path().join("notes.new");
    std::fs::write(&other, text("swap") + "extra\n").unwrap();
    std::fs::rename(&other, fx.path().join("notes.txt")).unwrap();
    set_time(at(30));
    assert_eq!(first(&repo.reopen().unwrap()), "swap 1");
}

#[test]
fn diff_line_endings_come_from_both_complete_versions() {
    use oxbow_core::Side;
    use oxbow_core::commit::LineEnding::{Crlf, Lf, Mixed, None as NoEol};

    let mut fx = Fixture::new();
    let middle: String = (0..20).map(|i| format!("line {i}\n")).collect();
    fx.write("delete", "old\r\n");
    fx.commit("plain", &format!("start\r\n{middle}last\n"), "Root");
    let changed = format!("start\r\n{middle}changed\n");
    fx.write("plain", &changed);
    fx.git(&["add", "plain"]);
    fx.write("plain", &changed.replace('\n', "\r\n").replace("\r\r", "\r"));
    fx.write("single", "unterminated");
    fx.git(&["rm", "delete"]);

    let repo = Repo::open(fx.path()).unwrap();
    let staged = repo.working_diff("plain", Side::Staged, false).unwrap();
    assert!(staged.hunks.iter().flat_map(|h| &h.lines).all(|l| !l.cr));
    assert_eq!(staged.line_endings, Some([Some(Mixed), Some(Mixed)]));
    let unstaged = repo.working_diff("plain", Side::Unstaged, false).unwrap();
    assert_eq!(unstaged.line_endings, Some([Some(Mixed), Some(Crlf)]));
    let added = repo.working_diff("single", Side::Unstaged, false).unwrap();
    assert_eq!(added.line_endings, Some([None, Some(NoEol)]));
    let deleted = repo.working_diff("delete", Side::Staged, false).unwrap();
    assert_eq!(deleted.line_endings, Some([Some(Crlf), None]));

    let id = fx.commit("plain", &format!("start\n{middle}last\n"), "Use LF");
    let diff = repo.commit_diff(&id, Some("plain"), DiffContext::Compact).unwrap();
    assert_eq!(diff[0].line_endings, Some([Some(Mixed), Some(Lf)]));
}

#[test]
fn line_endings_distinguish_empty_cr_and_mixed_files() {
    use oxbow_core::{
        Side,
        commit::LineEnding::{Cr, Empty, Lf, Mixed},
    };

    let mut fx = Fixture::new();
    fx.write("filled", "");
    fx.commit("cleared", "text\n", "Root");
    fx.write("cleared", "");
    fx.write("filled", "text\n");
    fx.write("empty", "");
    fx.write("mixed", "one\rtwo\r\nthree\n");
    fx.write("mac", "one\rtwo\r");
    let repo = Repo::open(fx.path()).unwrap();
    let endings = |path| repo.working_diff(path, Side::Unstaged, false).unwrap().line_endings;
    assert_eq!(endings("empty"), Some([None, Some(Empty)]));
    assert_eq!(endings("cleared"), Some([Some(Lf), Some(Empty)]));
    assert_eq!(endings("filled"), Some([Some(Empty), Some(Lf)]));
    assert_eq!(endings("mixed"), Some([None, Some(Mixed)]));
    assert_eq!(endings("mac"), Some([None, Some(Cr)]));
    assert_eq!(serde_json::to_string(&Cr).unwrap(), "\"CR\"");
}

#[cfg(unix)]
#[test]
fn symlinks_have_no_line_endings_in_working_staged_or_commit_diffs() {
    use oxbow_core::Side;

    let mut fx = Fixture::new();
    fx.commit("target", "one\r\ntwo\r\n", "Root");
    std::os::unix::fs::symlink("target", fx.path().join("link")).unwrap();
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(
        repo.working_diff("link", Side::Unstaged, false).unwrap().line_endings,
        None
    );
    fx.git(&["add", "link"]);
    assert_eq!(
        repo.working_diff("link", Side::Staged, false).unwrap().line_endings,
        None
    );
    fx.git(&["commit", "-qm", "Add link"]);
    let id = fx.git(&["rev-parse", "HEAD"]);
    let diff = repo.commit_diff(&id, Some("link"), DiffContext::Compact).unwrap();
    assert_eq!(diff[0].line_endings, None);
}

#[test]
fn filtered_comparison_reads_complete_blobs_and_preserves_original_diff() {
    use oxbow_core::text_filters::Filters;
    let mut fx = Fixture::new();
    let before = "{\n  \"z\": 1,\n  \"values\": [\n1,\n2,\n3,\n4,\n5,\n6\n],\n  \"a\": \"a b\"\n}\n";
    let after = before.replace("a b", "a  b");
    fx.commit("config.json", before, "Before");
    let id = fx.commit("config.json", &after, "After");
    let mut repo = Repo::open(fx.path()).unwrap();
    let original = || {
        repo.commit_diff(&id, Some("config.json"), DiffContext::Compact)
            .unwrap()
    };
    let raw = original();
    assert!(raw[0].hunks[0].old_start > 1);
    let sources = [raw[0].old.clone().unwrap(), raw[0].new.clone().unwrap()];
    assert_eq!(repo.read_source(&sources[0]).unwrap(), before.as_bytes());
    repo.set_diff_options(oxbow_core::DiffOptions {
        ignore_whitespace: true,
        ..repo.diff_options()
    });
    let stop = AtomicBool::new(false);
    let run = |filters| repo.filtered_diff(sources.clone(), filters, &stop).unwrap();
    assert!(run(Filters::default()).unchanged);
    let ignored = run(Filters {
        ignore_whitespace: true,
        ..Default::default()
    });
    assert!(!ignored.unchanged);
    assert!(ignored.hunks.is_empty());
    let exact = run(Filters {
        rules: vec![oxbow_core::text_filters::Rule {
            pattern: "values".into(),
            replacement: "items".into(),
        }],
        ..Default::default()
    });
    assert!(
        !exact.hunks.is_empty(),
        "a global preference must not leak into tab filters"
    );
    let json = run(Filters {
        json: true,
        ignore_whitespace: true,
        whole: true,
        ..Default::default()
    });
    let lines = &json.hunks[0].lines;
    assert_eq!(json.total, lines.len() - 1);
    assert_eq!(lines[1].text, "  \"a\": \"a b\",");
    assert_eq!(lines[2].text, "  \"a\": \"a  b\",");
    assert_eq!(lines[lines.len() - 2].text, "  \"z\": 1");
    assert!(lines.last().unwrap().no_eol);
    let restored = run(Filters {
        original: true,
        ..Default::default()
    });
    assert_eq!(
        serde_json::to_value(restored.hunks).unwrap(),
        serde_json::to_value(&raw[0].hunks).unwrap()
    );
    assert_eq!(repo.read_source(&sources[1]).unwrap(), after.as_bytes());
    assert!(
        repo.filtered_diff(
            [
                Source::Worktree {
                    path: "config.json".into()
                },
                sources[1].clone()
            ],
            Filters::default(),
            &stop
        )
        .is_err()
    );
}

#[test]
fn embedded_json_and_build_filter_preserve_real_log_changes() {
    use oxbow_core::text_filters::{Filters, Rule};
    let mut fx = Fixture::new();
    let before = r#"INFO payload={"z":1,"a":2} build=172 status=pending"#;
    let after = r#"INFO payload={"a":2,"z":1} build=173 status=paid"#;
    fx.commit("requests.log", before, "Before");
    let id = fx.commit("requests.log", after, "After");
    let repo = Repo::open(fx.path()).unwrap();
    let raw = repo
        .commit_diff(&id, Some("requests.log"), DiffContext::Compact)
        .unwrap();
    let sources = [raw[0].old.clone().unwrap(), raw[0].new.clone().unwrap()];
    let filters = Filters {
        embedded: true,
        rules: vec![Rule {
            pattern: r"build=\d+".into(),
            replacement: String::new(),
        }],
        ..Default::default()
    };
    let result = repo
        .filtered_diff(sources.clone(), filters, &AtomicBool::new(false))
        .unwrap();
    assert!(!result.unchanged);
    let lines = &result.hunks[0].lines;
    assert_eq!(lines[0].text, r#"INFO payload={"a":2,"z":1} […] status=pending"#);
    assert_eq!(lines[1].text, r#"INFO payload={"a":2,"z":1} […] status=paid"#);
    assert_eq!(repo.read_source(&sources[0]).unwrap(), before.as_bytes());
    assert_eq!(repo.read_source(&sources[1]).unwrap(), after.as_bytes());
}

#[test]
fn missing_index_uses_head_with_or_without_nested_attributes() {
    for attrs in [false, true] {
        let mut fx = Fixture::new();
        if attrs {
            fx.commit("src/.gitattributes", "*.txt -diff\n", "Attributes");
        }
        let id = fx.commit("src/a.txt", "test\n", "Content");
        let index = fx.path().join(".git/index");
        std::fs::rename(&index, fx.path().join(".git/previous")).unwrap();
        let repo = Repo::open(fx.path()).unwrap();
        let detail = repo.commit_detail(&id).unwrap();
        assert_eq!(detail.files.len(), 1);
        assert_eq!(detail.files[0].path, "src/a.txt");
        assert!(!index.exists());
    }
}
