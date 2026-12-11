//! Browse Files at This Commit: a commit's folders and files, a file's text there, Save As.

mod support;

use std::sync::atomic::{AtomicBool, Ordering};

use oxbow_core::Error;
use oxbow_core::Repo;
use oxbow_core::browse::{MAX_TEXT, TreeKind};
use support::Fixture;

/// `README.md`, `src/lib.rs` and `src/bin/tool.sh`, then a commit that changes `src/lib.rs`.
fn project() -> (Fixture, String) {
    let mut fx = Fixture::new();
    fx.write("README.md", "# Demo\n");
    fx.write("src/bin/tool.sh", "#!/bin/sh\necho hi\n");
    let first = fx.commit("src/lib.rs", "pub fn one() {}\n", "First");
    fx.commit("src/lib.rs", "pub fn two() {}\n", "Second");
    (fx, first)
}

#[test]
fn a_folder_lists_its_folders_first_then_its_files() {
    let (fx, first) = project();
    let repo = Repo::open(fx.path()).unwrap();
    let top = repo.tree_at(&first, "").unwrap();
    let shown: Vec<(&str, TreeKind)> = top.iter().map(|i| (i.path.as_str(), i.kind)).collect();
    assert_eq!(shown, [("src", TreeKind::Folder), ("README.md", TreeKind::File)]);
    assert_eq!(top[1].size, 7);
    let src = repo.tree_at(&first, "src").unwrap();
    let names: Vec<&str> = src.iter().map(|i| i.path.as_str()).collect();
    assert_eq!(names, ["src/bin", "src/lib.rs"]);
    assert!(
        repo.tree_at(&first, "nothere")
            .unwrap_err()
            .to_string()
            .contains("no folder nothere")
    );
    assert!(repo.tree_at("nothere", "").is_err());
}

#[test]
fn a_file_reads_as_the_commit_has_it() {
    let (fx, first) = project();
    let repo = Repo::open(fx.path()).unwrap();
    let file = repo.file_at(&first, "src/lib.rs").unwrap();
    assert_eq!(file.text.as_deref(), Some("pub fn one() {}\n"));
    assert!(!file.binary && !file.lfs);
    assert_eq!(
        repo.file_at("HEAD", "src/lib.rs").unwrap().text.as_deref(),
        Some("pub fn two() {}\n")
    );
    // A branch or a tag names a commit too.
    assert_eq!(
        repo.file_at("main", "README.md").unwrap().text.as_deref(),
        Some("# Demo\n")
    );
    assert!(
        repo.file_at(&first, "src")
            .unwrap_err()
            .to_string()
            .contains("has no file src")
    );
    assert_eq!(
        repo.files_at(&first).unwrap(),
        ["README.md", "src/bin/tool.sh", "src/lib.rs"]
    );
}

#[test]
fn binary_big_and_lfs_files_show_no_text_or_say_so() {
    let mut fx = Fixture::new();
    std::fs::write(fx.path().join("logo.png"), b"\x89PNG\0\0data").unwrap();
    fx.write(
        "video.mp4",
        "version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12345\n",
    );
    fx.write("big.txt", &"x".repeat(MAX_TEXT as usize + 1));
    let head = fx.commit("a.txt", "a\n", "Files");
    let repo = Repo::open(fx.path()).unwrap();
    let logo = repo.file_at(&head, "logo.png").unwrap();
    assert!(logo.binary && logo.text.is_none());
    assert!(repo.file_at(&head, "video.mp4").unwrap().lfs);
    let big = repo.file_at(&head, "big.txt").unwrap();
    assert_eq!((big.text.is_none(), big.size), (true, MAX_TEXT + 1));
}

#[test]
fn binary_check_reads_the_requested_snapshot() {
    let mut fx = Fixture::new();
    std::fs::write(fx.path().join("content.txt"), b"binary\0").unwrap();
    std::fs::write(fx.path().join("large.txt"), vec![0; MAX_TEXT as usize + 1]).unwrap();
    fx.write("large-text.txt", &"x".repeat(MAX_TEXT as usize + 1));
    let binary = fx.commit("note.txt", "note\n", "Binary files");
    let text = fx.commit("content.txt", "now text\n", "Text file");
    let repo = Repo::open(fx.path()).unwrap();

    assert!(repo.file_is_binary(&binary, "content.txt").unwrap());
    assert!(repo.file_is_binary(&text, "large.txt").unwrap());
    assert!(!repo.file_is_binary(&text, "large-text.txt").unwrap());
    assert!(!repo.file_is_binary(&text, "content.txt").unwrap());
    assert!(repo.file_is_binary(&text, "missing.txt").is_err());
}

#[test]
fn save_as_writes_the_file_of_the_commit() {
    let (fx, first) = project();
    let repo = Repo::open(fx.path()).unwrap();
    let to = fx.path().join("old-lib.rs");
    repo.save_file_at(&first, "src/lib.rs", &to).unwrap();
    assert_eq!(std::fs::read_to_string(&to).unwrap(), "pub fn one() {}\n");
    // The file on disk stays as it is.
    assert_eq!(
        std::fs::read_to_string(fx.path().join("src/lib.rs")).unwrap(),
        "pub fn two() {}\n"
    );
}

#[test]
fn content_search_reads_only_text_of_the_requested_tree() {
    let mut fx = Fixture::new();
    let unusual = if cfg!(windows) { "src/a b.txt" } else { "src/a b:c.txt" };
    fx.write(unusual, "first\r\n\r\nThe Key.[x]\r\nThe key.[x]\r\n");
    fx.write("deploy/migration.sql", "SELECT release_only;\n");
    fx.write(
        "lfs.txt",
        "version https://git-lfs.github.com/spec/v1\noid sha256:key.[x]\n",
    );
    std::fs::write(fx.path().join("binary.txt"), b"\0key.[x]").unwrap();
    fx.write("too big.txt", &format!("key.[x]{}", " ".repeat(MAX_TEXT as usize)));
    let first = fx.commit("src/service.py", "def choose_backend():\n    pass\n", "Release");
    fx.git(&["tag", "v1.0", &first]);
    fx.git(&["rm", "deploy/migration.sql"]);
    let second = fx.commit("README.md", "Updated\n", "Modern release");
    fx.write("src/service.py", "only_uncommitted\n");
    let repo = Repo::open(fx.path()).unwrap();
    let cancel = AtomicBool::new(false);
    let search = |rev, query, exact| repo.search_text_at(rev, query, exact, None, &cancel).unwrap();

    let found = search(&first, "key.[x]", false);
    assert_eq!(
        found
            .hits
            .iter()
            .map(|h| (h.path.as_str(), h.line, h.preview.as_str()))
            .collect::<Vec<_>>(),
        [(unusual, 3, "The Key.[x]"), (unusual, 4, "The key.[x]")]
    );
    assert_eq!(search(&first, "key.[x]", true).hits[0].line, 4);
    assert_eq!(
        search(&first, "release_only", false).hits[0].path,
        "deploy/migration.sql"
    );
    assert!(search(&second, "release_only", false).hits.is_empty());
    assert_eq!(search(&second, "choose_backend", false).hits[0].path, "src/service.py");
    assert!(search(&first, "only_uncommitted", false).hits.is_empty());
    assert!(search(&first, "first\nThe", false).hits.is_empty());
    assert!(search("unknown", "  ", false).hits.is_empty());
    cancel.store(true, Ordering::Relaxed);
    assert!(matches!(
        repo.search_text_at(&first, "key", false, None, &cancel),
        Err(Error::Cancelled)
    ));
}

#[test]
fn content_search_matches_the_stored_link_target() {
    let mut fx = Fixture::new();
    fx.commit("target.txt", "text inside target\n", "Target file");
    fx.write("link-blob", "target.txt");
    let blob = fx.git(&["hash-object", "-w", "link-blob"]);
    fx.git(&["update-index", "--add", "--cacheinfo", &format!("120000,{blob},link")]);
    fx.git(&["commit", "-m", "Add link"]);
    let repo = Repo::open(fx.path()).unwrap();
    let cancel = AtomicBool::new(false);
    let search = |query| repo.search_text_at("HEAD", query, true, None, &cancel).unwrap();

    let targets = search("target.txt").hits;
    assert_eq!(targets.len(), 1);
    assert_eq!((targets[0].path.as_str(), targets[0].line), ("link", 1));
    assert_eq!(
        Some(&targets[0].preview),
        repo.file_at("HEAD", "link").unwrap().text.as_ref()
    );
    let contents = search("inside target").hits;
    assert_eq!(contents.len(), 1);
    assert_eq!(contents[0].path, "target.txt");
}

#[test]
fn content_search_pages_by_path_and_line_and_bounds_the_preview() {
    let mut fx = Fixture::new();
    fx.write("a.txt", &"find me\r\n".repeat(199));
    fx.write(
        "a/x.txt",
        &format!(
            "{}find me{}\nfind me twice: find me\n",
            "α".repeat(500),
            "β".repeat(500)
        ),
    );
    let head = fx.commit("before.txt", "Other content\n", "Many matches");
    let repo = Repo::open(fx.path()).unwrap();
    let cancel = AtomicBool::new(false);
    let page = repo.search_text_at(&head, "find me", false, None, &cancel).unwrap();
    assert_eq!(page.hits.len(), 200);
    let last = page.hits.last().unwrap();
    assert_eq!((last.path.as_str(), last.line), ("a/x.txt", 1));
    assert!(last.preview.contains("find me"));
    assert!(last.preview.chars().count() <= 160);
    assert_eq!(page.next.as_ref().unwrap().byte_offset, Some(2008));
    let tail = repo
        .search_text_at(&head, "find me", false, page.next.as_ref(), &cancel)
        .unwrap();
    assert_eq!(tail.hits.len(), 1);
    assert_eq!((tail.hits[0].path.as_str(), tail.hits[0].line), ("a/x.txt", 2));
    assert!(tail.next.is_none());
}

#[test]
fn content_cursor_resumes_across_a_file_boundary_and_accepts_a_line_only_cursor() {
    let mut fx = Fixture::new();
    fx.write("a.txt", &format!("{}Ω last", "Ω\r\n".repeat(199)));
    fx.write("a/deep/file.txt", "Ω nested\n");
    let head = fx.commit("a0.txt", "Ω next\n", "Search files");
    let repo = Repo::open(fx.path()).unwrap();
    let cancel = AtomicBool::new(false);
    let first = repo.search_text_at(&head, "Ω", true, None, &cancel).unwrap();
    let cursor = first.next.unwrap();
    assert_eq!(
        (cursor.path.as_str(), cursor.line, cursor.byte_offset),
        ("a.txt", 200, Some(803))
    );
    let tail = repo.search_text_at(&head, "Ω", true, Some(&cursor), &cancel).unwrap();
    assert_eq!(
        tail.hits
            .iter()
            .map(|hit| (hit.path.as_str(), hit.line))
            .collect::<Vec<_>>(),
        [("a/deep/file.txt", 1), ("a0.txt", 1)]
    );
    let line_only = oxbow_core::browse::BrowseSearchCursor {
        byte_offset: None,
        ..cursor
    };
    assert_eq!(
        repo.search_text_at(&head, "Ω", true, Some(&line_only), &cancel)
            .unwrap(),
        tail
    );
}

#[test]
fn content_cursor_resumes_at_the_next_file_in_the_same_directory() {
    let mut fx = Fixture::new();
    fx.write("dir/a.txt", &"needle\n".repeat(200));
    let head = fx.commit("dir/b.txt", "other text\nneedle\n", "Sibling files");
    let repo = Repo::open(fx.path()).unwrap();
    let cancel = AtomicBool::new(false);
    let first = repo.search_text_at(&head, "needle", true, None, &cancel).unwrap();
    let cursor = first.next.unwrap();
    assert_eq!((cursor.path.as_str(), cursor.line), ("dir/a.txt", 200));
    let tail = repo
        .search_text_at(&head, "needle", true, Some(&cursor), &cancel)
        .unwrap();
    assert_eq!(tail.hits.len(), 1);
    assert_eq!((tail.hits[0].path.as_str(), tail.hits[0].line), ("dir/b.txt", 2));
    assert!(tail.next.is_none());
}

#[test]
fn content_search_reports_an_unavailable_blob_and_revision() {
    let mut fx = Fixture::new();
    let head = fx.commit("read.txt", "Needle\n", "Files");
    let blob = fx.git(&["rev-parse", "HEAD:read.txt"]);
    std::fs::remove_file(fx.path().join(".git/objects").join(&blob[..2]).join(&blob[2..])).unwrap();
    let repo = Repo::open(fx.path()).unwrap();
    let cancel = AtomicBool::new(false);
    assert!(repo.search_text_at(&head, "Needle", true, None, &cancel).is_err());
    assert!(matches!(
        repo.search_text_at("unknown", "Needle", true, None, &cancel),
        Err(Error::UnknownCommit(_))
    ));
}
