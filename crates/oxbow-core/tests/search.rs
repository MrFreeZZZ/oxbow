mod support;

use oxbow_core::{Repo, SearchMode, SearchQuery};
use support::Fixture;

fn find(repo: &Repo, mode: SearchMode, text: &str) -> Vec<(String, Vec<String>)> {
    let query = SearchQuery {
        mode,
        text: text.into(),
        branch: None,
        since: None,
        author: None,
    };
    let result = repo.search(&query).unwrap();
    result.hits.into_iter().map(|h| (h.id, h.files)).collect()
}

#[test]
fn every_mode_finds_what_git_log_finds() {
    let mut fx = Fixture::new();
    let root = fx.commit("src/app.rs", "fn main() {}\n", "Root");
    let limit = fx.commit(
        "src/rate_limit.rs",
        "struct RateLimit;\n",
        "Add a limiter\n\nKeeps login attempts in check.",
    );
    fx.git(&["switch", "-q", "-c", "docs"]);
    let docs = fx.commit("docs/API.md", "RateLimit headers\n", "Document the limiter");

    let repo = Repo::open(fx.path()).unwrap();
    // Message: any case, the description counts too, every branch.
    let ids: Vec<_> = find(&repo, SearchMode::Message, "LOGIN ATTEMPTS")
        .into_iter()
        .map(|h| h.0)
        .collect();
    assert_eq!(ids, std::slice::from_ref(&limit));
    let ids: Vec<_> = find(&repo, SearchMode::Message, "limiter")
        .into_iter()
        .map(|h| h.0)
        .collect();
    assert_eq!(ids, [docs.clone(), limit.clone()]);
    // Code: commits that add or remove the text, with their files.
    assert_eq!(
        find(&repo, SearchMode::Code, "RateLimit"),
        [
            (docs.clone(), vec!["docs/API.md".to_owned()]),
            (limit.clone(), vec!["src/rate_limit.rs".to_owned()])
        ]
    );
    // File: any case, only the files that matched.
    assert_eq!(
        find(&repo, SearchMode::File, "api"),
        [(docs, vec!["docs/API.md".to_owned()])]
    );
    assert_eq!(find(&repo, SearchMode::Author, "alexander").len(), 3);
    assert!(find(&repo, SearchMode::Author, "maria").is_empty());
    assert_eq!(
        find(&repo, SearchMode::File, "app.rs"),
        [(root, vec!["src/app.rs".to_owned()])]
    );
}

#[test]
fn branch_filter_limits_the_search() {
    let mut fx = Fixture::new();
    let main = fx.commit("a.txt", "one\n", "Fix login");
    fx.git(&["switch", "-q", "-c", "topic"]);
    fx.commit("a.txt", "two\n", "Fix login again");
    fx.git(&["tag", "main", "HEAD"]);
    let repo = Repo::open(fx.path()).unwrap();
    let query = SearchQuery {
        mode: SearchMode::Message,
        text: "login".into(),
        branch: Some("main".into()),
        since: None,
        author: None,
    };
    let result = repo.search(&query).unwrap();
    assert_eq!(result.hits.iter().map(|h| h.id.clone()).collect::<Vec<_>>(), [main]);
    assert_eq!(result.command, "git log refs/heads/main --oneline -i -F --grep=login");
}

#[test]
fn a_sha_prefix_resolves_anywhere_in_the_repository() {
    let mut fx = Fixture::new();
    let root = fx.commit("a.txt", "1\n", "Root");
    let second = fx.commit("a.txt", "2\n", "Second");
    fx.git(&["branch", "0000000", &second]);
    fx.git(&["tag", "1111111", &second]);
    fx.git(&["branch", &root[..7], &second]);
    fx.git(&["tag", "-a", "-m", "Release", "release", &second]);
    let tag_id = fx.git(&["rev-parse", "refs/tags/release"]);
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.resolve_commit(&root[..7]).as_deref(), Some(root.as_str()));
    assert_eq!(
        repo.resolve_commit(&root.to_uppercase()[..10]).as_deref(),
        Some(root.as_str())
    );
    assert_eq!(repo.resolve_commit("main"), None);
    assert_eq!(repo.resolve_commit("abc"), None);
    assert_eq!(repo.resolve_commit("0000000"), None);
    assert_eq!(repo.resolve_commit("1111111"), None);
    assert_eq!(repo.resolve_commit(&tag_id), None);
}

#[test]
fn a_sha_prefix_shared_by_two_commits_is_ambiguous() {
    let mut fx = Fixture::legacy_ids();
    let tree = fx.git(&["write-tree"]);
    // These messages produce distinct commits with the same prefix on the fixture clock.
    let first = fx.git(&["commit-tree", &tree, "-m", "Collision 140"]);
    let second = fx.git(&["commit-tree", &tree, "-m", "Collision 20"]);
    assert_ne!(first, second);
    assert_eq!(&first[..4], &second[..4]);

    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.resolve_commit(&first[..4]), None);
    for id in [&first, &second] {
        assert_eq!(repo.resolve_commit(&id[..5]).as_deref(), Some(id.as_str()));
    }
}

#[test]
fn file_search_finds_names_with_tabs_and_spaces() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    let id = fx.commit("hello\tworld.txt", "x\n", "Add a tab");
    fx.commit(" spaced .txt", "y\n", "Add spaces");
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(
        find(&repo, SearchMode::File, "hello\tworld"),
        [(id, vec!["hello\tworld.txt".to_owned()])]
    );
    let spaced = find(&repo, SearchMode::File, "spaced");
    assert_eq!(spaced[0].1, [" spaced .txt"]);
}

#[test]
fn file_search_finds_names_with_control_bytes() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    let id = fx.commit("pre\u{1}post.txt", "x\n", "Add a control byte");
    // A name that looks like the start of the next commit.
    let header = format!("\u{1}{id}");
    let other = fx.commit(&header, "y\n", "Add a name like an id");
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(
        find(&repo, SearchMode::File, "pre\u{1}post"),
        [(id.clone(), vec!["pre\u{1}post.txt".to_owned()])]
    );
    assert_eq!(find(&repo, SearchMode::File, &header), [(other, vec![header.clone()])]);
}

#[test]
fn a_file_search_takes_the_text_as_it_is_not_as_a_pattern() {
    let mut fx = Fixture::new();
    fx.commit("pagea.txt", "a\n", "Plain");
    let brackets = fx.commit("routes/page[ab].txt", "x\n", "Brackets");
    let unicode = fx.commit("docs/Straße.md", "s\n", "Unicode");
    let repo = Repo::open(fx.path()).unwrap();
    let files = |text: &str| -> Vec<String> {
        find(&repo, SearchMode::File, text)
            .into_iter()
            .flat_map(|(_, files)| files)
            .collect()
    };
    assert_eq!(files("page[ab]"), ["routes/page[ab].txt"]);
    assert_eq!(files("PAGE[AB]"), ["routes/page[ab].txt"]);
    assert_eq!(find(&repo, SearchMode::File, "[ab]")[0].0, brackets);
    assert_eq!(files("e[a"), ["routes/page[ab].txt"]);
    assert_eq!(files("straße"), ["docs/Straße.md"]);
    assert_eq!(find(&repo, SearchMode::File, "straße")[0].0, unicode);
    assert_eq!(files("pagea"), ["pagea.txt"]);
}

/// Names a Windows disk can't hold.
#[cfg(unix)]
#[test]
fn a_file_search_finds_stars_question_marks_and_backslashes_as_they_are() {
    let mut fx = Fixture::new();
    fx.commit("axb.txt", "a\n", "Plain");
    fx.commit("a*b.txt", "s\n", "Star");
    fx.commit("what?.txt", "q\n", "Question");
    fx.commit("back\\slash.txt", "b\n", "Backslash");
    let repo = Repo::open(fx.path()).unwrap();
    let files = |text: &str| -> Vec<String> {
        find(&repo, SearchMode::File, text)
            .into_iter()
            .flat_map(|(_, files)| files)
            .collect()
    };
    assert_eq!(files("a*b"), ["a*b.txt"]);
    assert_eq!(files("t?"), ["what?.txt"]);
    assert_eq!(files("k\\s"), ["back\\slash.txt"]);
    assert_eq!(files("*"), ["a*b.txt"]);
}

#[test]
fn compare_finds_commits_across_branches_by_message_author_and_sha() {
    let mut fx = Fixture::new();
    let root = fx.commit("a", "1", "First");
    fx.git(&["switch", "-q", "-c", "topic"]);
    let topic = fx.commit("a", "2", "Set balance interval\n\nUse local time.");
    fx.git(&["switch", "-q", "main"]);
    let tip = fx.commit("a", "3", "Other");
    let repo = Repo::open(fx.path()).unwrap();
    for query in [
        "INTERVAL alexANDer balance",
        "local @EXAMPLE.com",
        &topic[0..7].to_uppercase(),
        &topic,
    ] {
        let found = repo.compare_candidates(query).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].id, topic);
        assert_eq!(found[0].summary, "Set balance interval");
        assert_eq!(found[0].author_email, "alexander@example.com");
        assert!(found[0].time > 0);
    }
    let found = repo.compare_candidates("alexander").unwrap();
    assert_eq!(found.iter().map(|c| &c.id).collect::<Vec<_>>(), [&tip, &topic, &root]);
    assert!(repo.compare_candidates("  ").unwrap().is_empty());
}

#[test]
fn comparison_keeps_direct_sha_lookup_outside_branch_history_and_prioritizes_it_over_text() {
    let mut fx = Fixture::new();
    let tree = fx.git(&["write-tree"]);
    let detached = fx.git(&["commit-tree", &tree, "-m", "Unreferenced"]);
    let prefix = &detached[..8];
    let tip = fx.commit("a", "1", &format!("Mention {prefix}"));
    let repo = Repo::open(fx.path()).unwrap();
    let found = repo.compare_candidates(prefix).unwrap();
    assert_eq!(found.iter().map(|c| &c.id).collect::<Vec<_>>(), [&detached, &tip]);
    assert_eq!(found[0].summary, "Unreferenced");
    assert_eq!(repo.compare_candidates(&detached).unwrap()[0].id, detached);
}

fn import_candidates(count: usize) -> Fixture {
    import_into(Fixture::new(), count)
}

fn import_into(fx: Fixture, count: usize) -> Fixture {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let mut child = Command::new("git")
        .current_dir(fx.path())
        .args(["fast-import", "--quiet"])
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    for i in 0..count {
        let mut message = format!("Row {i}\n\nHidden body");
        for boundary in [10, 11, 35, 36, 100, 101, 552] {
            if i < boundary {
                message.push_str(&format!(" match-{boundary}."));
            }
        }
        writeln!(
            input,
            "commit refs/heads/main\ncommitter Alexander <alex@example.com> 1700000000 +0000\ndata {}\n{message}\n",
            message.len()
        )
        .unwrap();
    }
    drop(input);
    assert!(child.wait().unwrap().success());
    fx
}

fn candidate_ids(repo: &Repo, query: &str) -> Vec<String> {
    let search = repo.candidate_search(query, Default::default()).unwrap();
    let mut ids = Vec::new();
    loop {
        let page = search
            .page(ids.len(), if ids.is_empty() { 10 } else { 25 }, None)
            .unwrap();
        let limit = if ids.is_empty() { 10 } else { 25 };
        let len = page.items.len();
        ids.extend(page.items.into_iter().map(|row| row.id));
        if len < limit || page.total == Some(ids.len()) {
            break;
        }
    }
    assert_eq!(search.total().unwrap(), ids.len());
    ids
}

#[test]
fn candidate_pages_cover_every_tip_once() {
    let mut fx = import_into(Fixture::files(), 552);
    let repo = Repo::open(fx.path()).unwrap();
    let all = fx.git(&["rev-list", "main"]);
    let ids: Vec<_> = all.lines().collect();
    for count in [0, 10, 11, 35, 36, 100, 101, 552] {
        assert_eq!(candidate_ids(&repo, &format!("match-{count}.")), ids[552 - count..]);
    }
    assert_eq!(repo.compare_candidates("hidden").unwrap().len(), 100);
    let tree = fx.git(&["write-tree"]);
    let side = fx.git(&["commit-tree", &tree, "-p", ids[10], "-m", "side"]);
    let merge = fx.git(&["commit-tree", &tree, "-p", ids[0], "-p", &side, "-m", "merge"]);
    fx.git(&["update-ref", "refs/remotes/origin/other", &merge]);
    let release = fx.git(&["commit-tree", &tree, "-p", &side, "-m", "release"]);
    fx.git(&["tag", "-a", "v1", "-m", "tag", &release]);
    let head = fx.git(&["commit-tree", &tree, "-p", ids[11], "-m", "detached"]);
    fx.git(&["checkout", "--detach", &head]);
    let mut expected = fx
        .git(&["rev-list", "--all", "HEAD"])
        .lines()
        .map(String::from)
        .collect::<Vec<_>>();
    expected.sort();
    let mut pages = candidate_ids(&repo, "");
    if fx.migrate_to_reftable() {
        assert_eq!(candidate_ids(&Repo::open(fx.path()).unwrap(), ""), pages);
    }
    pages.sort();
    assert_eq!(pages, expected);
}

#[test]
fn candidate_search_ignores_graph_filters() {
    let mut fx = import_candidates(36);
    let id = fx.git(&["rev-parse", "main~35"]);
    let repo = Repo::open(fx.path()).unwrap();
    let search = repo
        .candidate_search("EXAMPLE alexander Hidden", Default::default())
        .unwrap();
    assert_eq!(search.page(0, 10, Some(&id)).unwrap().selected.unwrap().id, id);
    assert_eq!(search.total().unwrap(), 36);
    assert_eq!(search.page(35, 25, None).unwrap().items[0].id, id);
    assert!(search.page(0, 10, None).unwrap().items.iter().all(|row| row.id != id));
    fx.git(&["commit", "--allow-empty", "-m", "moved"]);
    assert!(!search.is_current(&repo).unwrap());
}

#[test]
fn candidate_prefix_checks_the_object_database() {
    let mut fx = Fixture::legacy_ids();
    let tree = fx.git(&["write-tree"]);
    let one = fx.git(&["commit-tree", &tree, "-m", "Collision 140"]);
    let two = fx.git(&["commit-tree", &tree, "-m", "Collision 20"]);
    assert_eq!(one[..4], two[..4]);
    let prefix = &one[..8];
    let tip = fx.commit("a", "blob", &format!("Mention {one}"));
    fx.git(&["branch", prefix, &tip]);
    let blob = fx.git(&["rev-parse", "HEAD:a"]);
    let repo = Repo::open(fx.path()).unwrap();
    for query in [&one[..4], &blob] {
        let page = repo
            .candidate_search(query, Default::default())
            .unwrap()
            .page(0, 10, None)
            .unwrap();
        assert!(page.direct_id.is_none());
    }
    assert_eq!(candidate_ids(&repo, prefix), [one.clone(), tip]);
    assert_eq!(candidate_ids(&repo, &one), [one]);
}

#[test]
#[ignore = "manual timing on a large generated repository"]
fn candidate_search_timing() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Instant;

    let fx = import_candidates(200_000);
    let repo = Repo::open(fx.path()).unwrap();
    let start = Instant::now();
    let search = repo.candidate_search("", Default::default()).unwrap();
    let first = search.page(0, 10, None).unwrap();
    assert_eq!(first.items.len(), 10);
    eprintln!("first 10 {:?}, count {:?}", start.elapsed(), first.total);
    assert_eq!(search.total().unwrap(), 200_000);
    eprintln!("total {:?}", start.elapsed());
    let last = Instant::now();
    assert_eq!(search.page(199_975, 25, None).unwrap().items.len(), 25);
    eprintln!("last page {:?}", last.elapsed());
    let cancel = Arc::new(AtomicBool::new(false));
    let search = repo.candidate_search("hidden", cancel.clone()).unwrap();
    assert!(search.page(0, 10, None).unwrap().total.is_none());
    let stop = Instant::now();
    cancel.store(true, Ordering::Relaxed);
    assert!(matches!(search.total(), Err(oxbow_core::Error::Cancelled)));
    eprintln!("cancel {:?}", stop.elapsed());
}

#[test]
fn candidate_pages_respect_exact_sha_case_committer_date_and_cancellation() {
    use oxbow_core::Error;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    let mut fx = Fixture::new();
    let repo = Repo::open(fx.path()).unwrap();
    assert!(candidate_ids(&repo, "").is_empty());
    fx.git(&["commit", "--allow-empty", "--date=1000000000 +0000", "-m", "Original"]);
    let id = fx.git(&["rev-parse", "HEAD"]);
    let time = fx.git(&["show", "-s", "--format=%ct"]).parse::<i64>().unwrap();
    let mention = fx.commit("a", "blob", &format!("Mention {id}"));
    let cancel = Arc::new(AtomicBool::new(false));
    let search = repo.candidate_search(&id, cancel.clone()).unwrap();
    let page = search.page(0, 10, Some(&mention)).unwrap();
    assert_eq!(page.items[0].time, time);
    assert!(page.selected.is_none());
    assert!(search.page(0, 10, Some(&id.to_uppercase())).unwrap().selected.is_none());
    let caller = Arc::new(AtomicBool::new(true));
    assert!(matches!(
        oxbow_core::cli::stoppable(&caller, || search.total()),
        Err(Error::Cancelled)
    ));
    cancel.store(true, Ordering::Relaxed);
    assert!(matches!(search.total(), Err(Error::Cancelled)));
}

#[test]
fn candidate_walk_stops_between_pages() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    let fx = import_candidates(200);
    let repo = Repo::open(fx.path()).unwrap();
    let cancel = Arc::new(AtomicBool::new(false));
    let search = repo.candidate_search("hidden", cancel.clone()).unwrap();
    assert_eq!(search.page(0, 10, None).unwrap().total, None);
    cancel.store(true, Ordering::Relaxed);
    assert!(matches!(search.total(), Err(oxbow_core::Error::Cancelled)));
}
