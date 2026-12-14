mod support;

use oxbow_core::Repo;
use support::Fixture;

#[test]
fn reflog_skips_ancestry_checks_for_pushes_outside_the_results() {
    use oxbow_core::console::{self, EntryKind};
    use oxbow_core::reflog::ReflogQuery;

    let mut fx = Fixture::new();
    let base = fx.commit("a", "base", "Start");
    let remote = "refs/remotes/origin/topic";
    fx.git(&["update-ref", "-m", "update by push", remote, &base]);
    // Missing intermediate commits in the reflog force an actual ancestry check.
    let middle = fx.git(&["commit-tree", "HEAD^{tree}", "-p", &base, "-m", "Middle"]);
    let next = fx.git(&["commit-tree", "HEAD^{tree}", "-p", &middle, "-m", "Two ahead"]);
    fx.git(&["update-ref", "-m", "update by push", remote, &next]);
    let latest = fx.git(&["commit-tree", "HEAD^{tree}", "-p", &next, "-m", "Latest"]);
    fx.git(&["update-ref", "-m", "update by push", remote, &latest]);
    let repo = Repo::open(fx.path()).unwrap();
    let count = |kind: &str, text: &str, all_moves: bool| {
        console::clear(Some(repo.workdir())).unwrap();
        let query = ReflogQuery {
            all_moves,
            kind: kind.into(),
            text: text.into(),
            limit: 1,
            ..Default::default()
        };
        console::scope(Some(repo.workdir()), EntryKind::Read, "Read reflog", || {
            repo.reflog_page(&query)
        })
        .unwrap();
        console::entries(Some(repo.workdir()))
            .into_iter()
            .flat_map(|entry| entry.commands)
            .filter(|command| command.display.starts_with("git merge-base --is-ancestor"))
            .count()
    };
    assert_eq!(count("other", "Two ahead", true), 1);
    assert_eq!(count("other", "Latest", true), 0);
    assert_eq!(count("reset", "", true), 0);
    assert_eq!(count("", "", true), 0);
    assert_eq!(count("forcePush", "", false), 0);
    assert_eq!(count("", "", false), 0);
    // Once a local branch records the intermediate commit, the reflog proves
    // this is a fast-forward without another Git invocation.
    fx.git(&["update-ref", "refs/heads/known", &middle]);
    assert_eq!(count("other", "Two ahead", true), 0);
}

#[test]
fn reflog_dates_and_lost_count_precede_paging() {
    let mut fx = Fixture::new();
    let base = fx.commit("a", "base", "Start");
    let first = fx.commit("a", "new", "Local"); // main and HEAD
    let tip = fx.git(&["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Remote only"]);
    let remote = "refs/remotes/origin/topic";
    fx.git(&["update-ref", "-m", "update by push", remote, &tip]);
    fx.git(&["update-ref", "-m", "update by push", remote, &base]);
    fx.git(&["reset", "--hard", &base]);
    let repo = Repo::open(fx.path()).unwrap();
    let moves = repo.reflog_entries().unwrap();
    let from = moves.iter().find(|e| e.id == first).unwrap().time;
    let until = moves.iter().find(|e| e.remote && e.id == base).unwrap().time;
    let mut query = oxbow_core::reflog::ReflogQuery {
        from: Some(from),
        until: Some(until),
        all_moves: true,
        limit: 1,
        ..Default::default()
    };
    let page = repo.reflog_page(&query).unwrap();
    assert_eq!(page.entries.len(), 1);
    assert_eq!(page.entries[0].id, tip);
    assert_eq!(page.total, 3);
    assert_eq!(page.lost_total, 2);
    assert_eq!(serde_json::to_value(&page).unwrap()["lostTotal"], 2);

    query.all_moves = false;
    let page = repo.reflog_page(&query).unwrap();
    assert_eq!((page.total, page.lost_total), (2, 2));
    query.kind = "forcePush".into();
    let page = repo.reflog_page(&query).unwrap();
    assert_eq!((page.total, page.lost_total), (1, 1));
    assert_eq!(page.entries[0].id, tip, "the push itself was outside the range");

    query.kind.clear();
    query.until = Some(page.entries[0].time);
    let page = repo.reflog_page(&query).unwrap();
    assert_eq!((page.total, page.lost_total), (1, 1));
    assert_eq!(page.entries[0].id, first);
    assert_eq!(page.entries[0].within.as_ref(), Some(&tip));
    query.until = Some(from);
    let page = repo.reflog_page(&query).unwrap();
    assert_eq!((page.total, page.lost_total), (0, 0));
    assert!(!page.empty);
}

#[test]
fn lost_work_ignores_tags_that_share_branch_names() {
    let mut fx = Fixture::new();
    let root = fx.commit("a.txt", "a\n", "Root");
    let lost = fx.git(&["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Branch-only commit"]);
    let lost = lost.trim();
    fx.git(&["update-ref", "refs/heads/child", lost]);
    fx.git(&["update-ref", "refs/heads/child", &root]);
    fx.git(&["tag", "child", &root]);
    let repo = Repo::open(fx.path()).unwrap();
    let entry = repo
        .reflog_entries()
        .unwrap()
        .into_iter()
        .find(|e| e.id == lost)
        .unwrap();
    assert_eq!(entry.source, "child");
    assert!(entry.lost);
}

#[test]
fn a_hard_reset_in_a_terminal_leaves_the_commits_as_lost_work() {
    let mut fx = Fixture::new();
    let root = fx.commit("a.txt", "a\n", "Root");
    let first = fx.commit("b.txt", "b\n", "Add b");
    let second = fx.commit("c.txt", "c\n", "Add c");
    fx.git(&["reset", "-q", "--hard", &root]);
    let repo = Repo::open(fx.path()).unwrap();

    let entries = repo.reflog_entries().unwrap();
    let get = |id: &str| {
        entries
            .iter()
            .find(|e| e.id == id)
            .unwrap_or_else(|| panic!("{id} in {entries:#?}"))
    };

    let tip = get(&second);
    assert!(tip.lost);
    assert_eq!(tip.lost_count, 2);
    assert_eq!(tip.within, None);
    assert_eq!(tip.summary, "Add c");
    assert_eq!(tip.kind, "commit");
    assert_eq!(tip.parents, vec![first.clone()]);
    assert_eq!(tip.expires, Some(tip.time + 30 * 86_400));

    let inner = get(&first);
    assert!(inner.lost);
    assert_eq!(inner.within.as_deref(), Some(second.as_str()));

    // The reset itself moved HEAD and main to a commit main has.
    let now = get(&root);
    assert!(!now.lost);
    assert_eq!(now.kind, "reset");
    assert_eq!(now.expires, None);
    assert_eq!(entries[0].id, root, "newest first");
}

#[test]
fn a_deleted_branch_is_found_through_heads_reflog() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    fx.git(&["switch", "-q", "-c", "topic"]);
    let work = fx.commit("t.txt", "t\n", "Topic work");
    fx.git(&["switch", "-q", "main"]);
    fx.git(&["branch", "-q", "-D", "topic"]);
    let repo = Repo::open(fx.path()).unwrap();

    let entries = repo.reflog_entries().unwrap();
    let found = entries.iter().find(|e| e.id == work).expect("the topic commit");
    assert!(found.lost);
    assert_eq!(found.source, "HEAD");
    assert!(found.selector.starts_with("HEAD@{"), "{}", found.selector);
}

#[test]
fn an_amended_commit_keeps_the_old_version_and_names_the_branch() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    let old = fx.commit("b.txt", "b\n", "Add b");
    fx.write("b.txt", "better b\n");
    fx.git(&["commit", "-q", "-a", "--amend", "-m", "Add a better b"]);
    let amended = fx.git(&["rev-parse", "HEAD"]);
    let repo = Repo::open(fx.path()).unwrap();

    let entries = repo.reflog_entries().unwrap();
    let new = entries.iter().find(|e| e.id == amended).unwrap();
    assert_eq!(new.kind, "amend");
    assert_eq!(new.source, "main", "a branch's entry is preferred to HEAD's");
    assert!(new.selector.starts_with("main@{"));
    assert!(!new.lost);
    let before = entries.iter().find(|e| e.id == old).unwrap();
    assert!(before.lost);
    assert_eq!(before.lost_count, 1);
}

#[test]
fn a_branch_made_at_a_lost_commit_keeps_it() {
    let mut fx = Fixture::new();
    let root = fx.commit("a.txt", "a\n", "Root");
    let work = fx.commit("b.txt", "b\n", "Add b");
    fx.git(&["reset", "-q", "--hard", &root]);
    fx.git(&["branch", "rescue", &work]);
    let repo = Repo::open(fx.path()).unwrap();

    let entries = repo.reflog_entries().unwrap();
    assert!(entries.iter().all(|e| !e.lost), "{entries:#?}");
}

#[test]
fn the_expiry_follows_git_config() {
    let mut fx = Fixture::new();
    let root = fx.commit("a.txt", "a\n", "Root");
    let work = fx.commit("b.txt", "b\n", "Add b");
    fx.git(&["reset", "-q", "--hard", &root]);
    fx.git(&["config", "gc.reflogExpireUnreachable", "2.weeks"]);
    let repo = Repo::open(fx.path()).unwrap();
    let entries = repo.reflog_entries().unwrap();
    let lost = entries.iter().find(|e| e.id == work).unwrap();
    assert_eq!(lost.expires, Some(lost.time + 14 * 86_400));

    let expiry = |source: &str| {
        let entries = repo.reflog_entries().unwrap();
        let entry = entries.iter().find(|e| e.id == work && e.source == source).unwrap();
        entry.expires.map(|date| date - entry.time)
    };
    fx.git(&["config", "gc.reflogExpire", "now"]);
    assert_eq!(expiry("HEAD"), Some(0));
    fx.git(&["config", "--unset", "gc.reflogExpire"]);
    fx.git(&["config", "gc.reflogExpireUnreachable", "never"]);
    assert_eq!(expiry("HEAD"), Some(90 * 86_400));
    fx.git(&["config", "gc.reflogExpire", "never"]);
    assert_eq!(expiry("HEAD"), None);

    fx.git(&["update-ref", "refs/remotes/origin/topic", &work]);
    fx.git(&["update-ref", "refs/remotes/origin/topic", &root]);
    fx.git(&["config", "gc.refs/remotes/*.reflogExpire", "1.week"]);
    assert_eq!(expiry("origin/topic"), Some(7 * 86_400));
    assert_eq!(expiry("HEAD"), None);
    fx.git(&["config", "gc.reflogExpireUnreachable", "now"]);
    assert_eq!(expiry("origin/topic"), Some(7 * 86_400));
    fx.git(&["config", "gc.refs/remotes/*.reflogExpireUnreachable", "1.day"]);
    assert_eq!(expiry("origin/topic"), Some(86_400));
}

#[test]
fn a_new_repository_has_no_reflog() {
    let fx = Fixture::new();
    let repo = Repo::open(fx.path()).unwrap();
    assert!(repo.reflog_entries().unwrap().is_empty());
}

#[test]
fn newer_reachable_commits_cannot_hide_a_lost_commit() {
    let mut fx = Fixture::new();
    let base = fx.commit("a", "base", "Start");
    let lost = fx.commit("b", "lost", "Lost work");
    fx.git(&["reset", "--hard", &base]);
    let mut stream = String::new();
    for i in 0..305 {
        stream.push_str(&format!(
            "commit refs/heads/main\ncommitter Test <test@example.com> {} +0000\ndata 3\nnew\n",
            1800000000 + i
        ));
        if i == 0 {
            stream.push_str(&format!("from {base}\n"));
        }
        stream.push_str("M 100644 inline a\ndata 1\na\n\ncheckpoint\n");
    }
    let repo = Repo::open(fx.path()).unwrap();
    repo.run_with_input(
        &oxbow_core::GitCommand::new(["fast-import", "--quiet"]),
        Some(stream.as_bytes()),
    )
    .unwrap();
    assert!(fx.git(&["rev-list", "--count", "main"]).parse::<usize>().unwrap() > 300);
    assert!(repo.reflog_entries().unwrap().iter().any(|e| e.id == lost && e.lost));
}

#[test]
fn a_remote_only_rewrite_and_repeated_moves_are_searchable() {
    let mut fx = Fixture::new();
    let base = fx.commit("a", "base", "Start");
    let lost = fx.git(&["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Remote only"]);
    let remote = "refs/remotes/origin/topic";
    fx.git(&["update-ref", "-m", "fetch: first", remote, &lost]);
    fx.git(&["update-ref", "-m", "fetch: forced-update", remote, &base]);
    fx.git(&["switch", "-c", "other"]);
    fx.git(&["switch", "main"]);
    let rows = Repo::open(fx.path()).unwrap().reflog_entries().unwrap();
    assert!(
        rows.iter()
            .any(|e| e.id == lost && e.lost && e.source == "origin/topic")
    );
    assert!(rows.iter().any(|e| e.id == base && e.kind == "forcePush"));
    let repo = Repo::open(fx.path()).unwrap();
    let mut query = oxbow_core::reflog::ReflogQuery {
        kind: "forcePush".into(),
        source: "remote".into(),
        text: "REMOTE ONLY".into(),
        limit: 1,
        ..Default::default()
    };
    let page = repo.reflog_page(&query).unwrap();
    assert_eq!(page.entries[0].id, lost);
    query.kind.clear();
    query.source = "head".into();
    query.text = "alexander@".into();
    query.all_moves = true;
    let page = repo.reflog_page(&query).unwrap();
    assert_eq!(page.total, 3);
    assert_eq!(page.entries.len(), 1);
    assert_eq!(rows.iter().filter(|e| e.source == "HEAD" && e.id == base).count(), 3);
}

#[test]
fn reset_filter_finds_the_displaced_tip_with_log_customizations() {
    let mut fx = Fixture::new();
    let base = fx.commit("a", "base", "Start");
    let lost = fx.commit("a", "tip", "Rescue");
    fx.git(&["reset", "--hard", &base]);
    fx.git(&["config", "log.showSignature", "true"]);
    fx.git(&["config", "color.ui", "always"]);
    let repo = Repo::open(fx.path()).unwrap();
    let page = repo
        .reflog_page(&oxbow_core::reflog::ReflogQuery {
            kind: "reset".into(),
            limit: 80,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(page.total, 1);
    assert_eq!(page.entries[0].id, lost);
}

#[test]
fn force_push_filter_detects_a_real_rewind_but_not_a_multi_commit_fast_forward() {
    let mut fx = Fixture::new();
    let host = tempfile::tempdir().unwrap();
    let url = host.path().join("remote.git");
    fx.git(&["init", "-q", "--bare", url.to_str().unwrap()]);
    fx.git(&["remote", "add", "origin", url.to_str().unwrap()]);
    let base = fx.commit("a", "base", "Start");
    fx.git(&["push", "-q", "origin", "main:feature"]);
    fx.commit("b", "next", "Next");
    let tip = fx.commit("c", "last", "Last");
    fx.git(&["push", "-q", "origin", "main:feature"]);
    let repo = Repo::open(fx.path()).unwrap();
    let mut query = oxbow_core::reflog::ReflogQuery {
        source: "remote".into(),
        kind: "forcePush".into(),
        all_moves: true,
        limit: 80,
        ..Default::default()
    };
    assert_eq!(repo.reflog_page(&query).unwrap().total, 0);
    fx.git(&["reset", "--hard", &base]);
    fx.git(&[
        "push",
        "-q",
        &format!("--force-with-lease=refs/heads/feature:{tip}"),
        "origin",
        "main:feature",
    ]);
    let moves = repo.reflog_page(&query).unwrap();
    assert_eq!(moves.total, 2);
    assert_eq!(moves.entries[0].kind, "forcePush");
    assert_eq!(moves.entries[0].id, base);
    query.all_moves = false;
    let lost = repo.reflog_page(&query).unwrap();
    assert_eq!(lost.total, 1);
    assert_eq!(lost.entries[0].id, tip);
    query.all_moves = true;
    query.kind.clear();
    let all = repo.reflog_page(&query).unwrap();
    assert_eq!(all.total, 3);
    assert_eq!(all.entries[0].kind, "forcePush");
    assert_eq!(all.entries[1].kind, "other");
    query.kind = "other".into();
    let other = repo.reflog_page(&query).unwrap();
    assert_eq!(other.total, 2);
    assert!(other.entries.iter().all(|e| e.selector != all.entries[0].selector));
}
