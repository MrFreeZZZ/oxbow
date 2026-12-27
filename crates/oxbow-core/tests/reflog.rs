mod support;

use oxbow_core::Repo;
use support::Fixture;

#[test]
fn reflog_uses_in_process_ancestry_checks_even_for_pushes_with_gaps() {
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
    assert_eq!(count("other", "Two ahead", true), 0);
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

#[test]
fn clone_default_branch_has_one_remote_move_per_update() {
    let mut fx = Fixture::new();
    let base = fx.commit("a", "base", "Start");
    let clone = tempfile::tempdir().unwrap();
    fx.git(&["clone", "-q", ".", clone.path().to_str().unwrap()]);
    let repo = Repo::open(clone.path()).unwrap();
    let remote = "refs/remotes/origin/main";
    assert_eq!(
        repo.run(&oxbow_core::GitCommand::new([
            "symbolic-ref",
            "refs/remotes/origin/HEAD"
        ]))
        .unwrap()
        .stdout
        .trim(),
        remote
    );
    let next = fx.commit("a", "second", "Next");
    repo.run(&oxbow_core::GitCommand::new(["fetch", "origin"])).unwrap();
    repo.run(&oxbow_core::GitCommand::new(["update-ref", remote, &base]))
        .unwrap();
    let page = repo
        .reflog_page(&oxbow_core::reflog::ReflogQuery {
            source: "remote".into(),
            all_moves: true,
            limit: 50,
            ..Default::default()
        })
        .unwrap();
    let expected = repo
        .run(&oxbow_core::GitCommand::new(["log", "-g", "--format=%H", remote, "--"]))
        .unwrap();
    let ids = expected.stdout.lines().collect::<Vec<_>>();
    assert_eq!(page.total, ids.len());
    assert_eq!(page.entries.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), ids);
    assert!(page.entries.iter().all(|e| e.source == "origin/main"));
    assert_eq!(page.entries[0].id, base);
    assert_eq!(page.entries[1].id, next);
}

#[test]
fn a_merge_push_through_the_second_parent_is_a_fast_forward() {
    let mut fx = Fixture::new();
    let base = fx.commit("a", "base", "Start");
    let old = fx.git(&["commit-tree", "HEAD^{tree}", "-p", &base, "-m", "Old"]);
    let second = fx.git(&["commit-tree", "HEAD^{tree}", "-p", &old, "-m", "Second side"]);
    let merge = fx.git(&["commit-tree", "HEAD^{tree}", "-p", &base, "-p", &second, "-m", "Merge"]);
    let remote = "refs/remotes/origin/main";
    for id in [&old, &merge] {
        fx.git(&["update-ref", "-m", "update by push", remote, id]);
    }
    let repo = Repo::open(fx.path()).unwrap();
    let query = oxbow_core::reflog::ReflogQuery {
        source: "remote".into(),
        all_moves: true,
        kind: "forcePush".into(),
        limit: 20,
        ..Default::default()
    };
    assert_eq!(repo.reflog_page(&query).unwrap().total, 0);
    fx.git_at(
        &["update-ref", "-m", "update by push", remote, &base],
        "1600000000 +0000",
    );
    let page = repo.reflog_page(&query).unwrap();
    assert_eq!(page.total, 2);
    assert_eq!(page.entries[0].id, merge);
    assert_eq!(page.entries[1].id, base);
    assert_eq!(page.entries[1].kind, "forcePush");
    assert_eq!(page.entries[1].selector, "origin/main@{0}");
}

#[test]
fn lost_merge_counts_shared_history_once_and_cache_tracks_refs_logs_and_config() {
    use oxbow_core::console::{self, EntryKind};
    let mut fx = Fixture::new();
    let base = fx.commit("a", "base", "Start");
    let common = fx.commit("b", "shared", "Shared");
    let left = fx.commit("c", "one", "Left");
    let right = fx.git(&["commit-tree", "HEAD^{tree}", "-p", &common, "-m", "Right"]);
    let merge = fx.git(&["commit-tree", "HEAD^{tree}", "-p", &left, "-p", &right, "-m", "Merge"]);
    fx.git(&["reset", "--hard", &merge]);
    fx.git(&["reset", "--hard", &base]);
    fx.git(&["config", "gc.refs/heads/*.reflogExpire", "6.days"]);
    fx.git(&["config", "gc.refs/heads/main.reflogExpire", "2.days"]);
    let repo = Repo::open(fx.path()).unwrap();
    let read = || {
        repo.reflog_entries()
            .unwrap()
            .into_iter()
            .find(|e| e.source == "main" && e.id == merge)
    };
    let first = read().unwrap();
    assert_eq!(first.lost_count, 4);
    assert_eq!(first.expires, Some(first.time + 6 * 86400));
    let inside = repo
        .reflog_entries()
        .unwrap()
        .into_iter()
        .find(|e| e.id == common)
        .unwrap();
    assert_eq!(inside.within.as_ref(), Some(&merge));
    assert_eq!(inside.lost_count, 1);
    console::clear(Some(repo.workdir())).unwrap();
    console::scope(Some(repo.workdir()), EntryKind::Read, "Read reflog", || {
        let q = oxbow_core::reflog::ReflogQuery {
            text: "MeRgE".into(),
            limit: 1,
            ..Default::default()
        };
        assert_eq!(repo.reopen().unwrap().reflog_page(&q).unwrap().entries[0].id, merge);
        Ok::<(), oxbow_core::Error>(())
    })
    .unwrap();
    assert!(
        console::entries(Some(repo.workdir()))
            .iter()
            .all(|e| e.commands.is_empty())
    );
    repo.clone().clear_reflog_cache();
    console::scope(Some(repo.workdir()), EntryKind::Read, "Read reflog", || {
        repo.reflog_entries()
    })
    .unwrap();
    assert!(
        console::entries(Some(repo.workdir()))
            .iter()
            .flat_map(|e| &e.commands)
            .any(|c| c.display.starts_with("git rev-list"))
    );
    fx.git(&["config", "--unset", "gc.refs/heads/*.reflogExpire"]);
    assert_eq!(read().unwrap().expires, Some(first.time + 2 * 86400));
    fx.git(&["tag", "keep", &merge]);
    assert!(!read().unwrap().lost);
    fx.git(&["pack-refs", "--all"]);
    fx.git(&["tag", "-d", "keep"]);
    assert!(read().unwrap().lost);
    fx.git(&["reflog", "expire", "--expire=all", "refs/heads/main"]);
    assert!(read().is_none());
}

#[test]
fn a_missing_object_keeps_older_selectors_and_a_cancelled_query_never_uses_cached_results() {
    let mut fx = Fixture::new();
    let base = fx.commit("a", "base", "Root");
    let lost = fx.commit("a", "missing", "Pruned");
    fx.git(&["reset", "--hard", &base]);
    let path = fx.path().join(".git/logs/HEAD");
    if !fx.path().join(".git/reftable").is_dir() {
        let log = std::fs::read_to_string(&path).unwrap();
        std::fs::write(&path, format!("{log}invalid line\n")).unwrap();
    }
    let repo = Repo::open(fx.path()).unwrap();
    let q = oxbow_core::reflog::ReflogQuery {
        source: "head".into(),
        all_moves: true,
        limit: 10,
        ..Default::default()
    };
    let before = repo.reflog_page(&q).unwrap();
    assert_eq!(before.entries[1].selector, "HEAD@{1}");
    assert_eq!(before.entries[1].id, lost);
    std::fs::remove_file(fx.path().join(".git/objects").join(&lost[..2]).join(&lost[2..])).unwrap();
    let page = repo.reflog_page(&q).unwrap();
    assert_eq!(page.total, 2);
    assert_eq!(page.entries[1].selector, "HEAD@{2}");
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let cancelled = oxbow_core::cli::stoppable(&stop, || repo.reflog_page(&q));
    assert!(matches!(cancelled, Err(oxbow_core::Error::Cancelled)));
}

#[test]
fn linked_worktrees_have_distinct_head_logs_and_shared_branch_logs() {
    let mut fx = Fixture::new();
    fx.commit("a", "base", "Root");
    let linked = fx.path().parent().unwrap().join("linked");
    fx.git(&["worktree", "add", "-b", "other", linked.to_str().unwrap()]);
    let main = fx.commit("a", "next", "Main only");
    let repo = Repo::open(&linked).unwrap();
    let entries = repo.reflog_entries().unwrap();
    assert!(entries.iter().any(|e| e.source == "main" && e.id == main));
    assert!(entries.iter().any(|e| e.source == "HEAD"));
    assert!(entries.iter().all(|e| e.source != "HEAD" || e.id != main));
}

#[test]
fn reftable_repositories_use_gits_reflog_reader_when_supported() {
    let mut fx = Fixture::files();
    let base = fx.commit("a", "base", "Root");
    let lost = fx.commit("a", "new", "Lost");
    fx.git(&["reset", "--hard", &base]);
    if !fx.migrate_to_reftable() {
        return;
    }
    let repo = Repo::open(fx.path()).unwrap();
    let entries = repo.reflog_entries().unwrap();
    assert!(entries.iter().any(|e| e.source == "HEAD" && e.id == lost && e.lost));
    assert!(entries.iter().any(|e| e.source == "main" && e.id == lost && e.lost));
}

#[test]
fn reflog_and_fix_skip_a_pruned_pack_but_keep_the_other_detached_commit() {
    let mut fx = Fixture::new();
    fx.commit("a", "base", "Start");
    fx.git(&["checkout", "--detach"]);
    let gone = fx.commit("a", "gone", "Pruned");
    fx.git(&["checkout", "--detach", "main"]);
    let kept = fx.commit("a", "kept", "Survivor");
    fx.git(&["checkout", "main"]);
    fx.git(&["repack", "-ad"]);
    let repo = Repo::open(fx.path()).unwrap();
    assert!(repo.reflog_entries().unwrap().iter().any(|e| e.id == gone));
    assert_eq!(repo.fix_state().unwrap().lost.len(), 2);

    // Keep an old log pointing into a pack that Git has just removed.
    let path = fx.path().join(".git/logs/HEAD");
    let table = fx.path().join(".git/reftable");
    let saved = if table.is_dir() {
        std::fs::read_dir(&table)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect::<Vec<_>>()
    } else {
        vec![path]
    };
    let logs = saved
        .into_iter()
        .map(|p| {
            let data = std::fs::read(&p).unwrap();
            (p, data)
        })
        .collect::<Vec<_>>();
    fx.git(&["tag", "keep", &kept]);
    fx.git(&["reflog", "expire", "--expire=now", "--all"]);
    fx.git(&["gc", "--prune=now"]);
    fx.git(&["tag", "-d", "keep"]);
    for (path, log) in logs {
        std::fs::write(path, log).unwrap();
    }
    assert!(
        repo.run(&oxbow_core::GitCommand::new(["cat-file", "-e", &gone]))
            .is_err()
    );
    let state = repo.fix_state().unwrap();
    assert_eq!(state.lost.len(), 1);
    assert_eq!(state.lost[0].id, kept);
    let entries = repo.reflog_entries().unwrap();
    assert!(entries.iter().all(|e| e.id != gone));
    assert!(entries.iter().any(|e| e.id == kept && e.lost));
}

#[test]
fn push_ancestry_tracks_replacements_after_open() {
    let mut fx = Fixture::new();
    let base = fx.commit("a", "base", "Start");
    let middle = fx.commit("a", "two", "Middle");
    let tip = fx.commit("a", "three", "Tip");
    let remote = "refs/remotes/origin/topic";
    for id in [&base, &tip] {
        fx.git(&["update-ref", "-m", "update by push", remote, id]);
    }
    fx.git(&["branch", "keep", &base]);
    let repo = Repo::open(fx.path()).unwrap();
    let query = oxbow_core::reflog::ReflogQuery {
        source: "remote".into(),
        all_moves: true,
        limit: 10,
        ..Default::default()
    };
    let kind = || repo.reflog_page(&query).unwrap().entries.remove(0).kind;
    assert_ne!(kind(), "forcePush");
    fx.git(&["replace", "--graft", &middle]);
    assert_eq!(kind(), "forcePush");
    fx.git(&["replace", "-d", &middle]);
    assert_ne!(kind(), "forcePush");
}

#[test]
fn pasted_reflog_search_is_literal_even_for_very_long_queries() {
    let mut fx = Fixture::new();
    fx.commit("a", "base", "A [literal] Title");
    let repo = Repo::open(fx.path()).unwrap();
    let mut query = oxbow_core::reflog::ReflogQuery {
        all_moves: true,
        source: "head".into(),
        text: "[LITERAL]".into(),
        ..Default::default()
    };
    assert_eq!(repo.reflog_page(&query).unwrap().total, 1);
    query.text = "a".repeat(300_000);
    assert_eq!(repo.reflog_page(&query).unwrap().total, 0);
    query.text.clear();
    assert_eq!(repo.reflog_page(&query).unwrap().total, 1);
}

#[test]
fn reflog_decodes_the_declared_commit_encoding() {
    let mut fx = Fixture::new();
    std::fs::write(fx.path().join(".git/message"), b"caf\xe9\n").unwrap();
    fx.git(&[
        "-c",
        "i18n.commitEncoding=ISO-8859-1",
        "commit",
        "--allow-empty",
        "-F",
        ".git/message",
    ]);
    let entries = Repo::open(fx.path()).unwrap().reflog_entries().unwrap();
    assert_eq!(entries.len(), 2);
    assert!(entries.iter().all(|e| e.summary == "café"));
}
