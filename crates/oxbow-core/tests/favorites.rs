mod support;

use oxbow_core::Repo;
use support::Fixture;

#[test]
fn missing_file_can_be_on_the_257th_newest_local_tip() {
    use std::io::Write;
    use std::process::{Command, Stdio};
    use std::sync::{Arc, atomic::AtomicBool};

    let mut fx = Fixture::new();
    let first = fx.commit("lost", "saved", "Original");
    fx.git(&["branch", "archive"]);
    fx.git(&["rm", "lost"]);
    fx.git(&["commit", "-qm", "Remove file"]);

    let mut child = Command::new("git")
        .current_dir(fx.path())
        .args(["fast-import", "--quiet"])
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    for i in 0..256 {
        writeln!(
            input,
            "commit refs/heads/newer-{i}\ncommitter A <a@example.org> {} +0000\ndata 3\nnew\n",
            1_710_000_000 + i
        )
        .unwrap();
    }
    drop(input);
    assert!(child.wait().unwrap().success());

    let repo = Repo::open(fx.path()).unwrap();
    let cancel = Arc::new(AtomicBool::new(true));
    assert!(matches!(
        oxbow_core::cli::stoppable(&cancel, || repo.favorite_file_branch("lost")),
        Err(oxbow_core::Error::Cancelled)
    ));
    let found = repo.favorite_file_branch("lost").unwrap().unwrap();
    assert_eq!(found.r#ref, "refs/heads/archive");
    assert_eq!(found.tip, first);
}

#[test]
fn favorite_targets_follow_the_repository_format_and_only_public_history_roots() {
    if !support::git_at_least(2, 45) {
        return;
    }
    for hash in ["sha1", "sha256"] {
        for refs in ["files", "reftable"] {
            let mut fx = Fixture::with_formats(hash, refs);
            let repo = Repo::open(fx.path()).unwrap();
            assert!(!repo.favorite_path("file", None).unwrap());
            let first = fx.commit("file", "one", "first");
            fx.git(&["rm", "file"]);
            fx.git(&["commit", "-qm", "removed"]);
            let deleted = fx.git(&["rev-parse", "HEAD"]);
            let other = fx.commit("other", "two", "other");
            fx.git(&["reset", "--hard", &deleted]);
            fx.git(&["update-ref", "refs/private/test", &other]);
            let repo = repo.reopen().unwrap();
            assert!(repo.is_full_oid(&other));
            assert!(!repo.is_full_oid(&"0".repeat(other.len())));
            assert_eq!(repo.is_full_oid(&other[..40]), hash == "sha1");
            assert!(repo.favorite_commit(&first).unwrap());
            assert!(!repo.favorite_commit(&other).unwrap());
            // Source authorization belongs to the caller, which knows saved entries.
            assert!(repo.favorite_path("other", Some(&other)).unwrap());
            assert!(!repo.favorite_path("file", None).unwrap());
            assert!(repo.favorite_path("file", Some(&first)).unwrap());
            assert!(repo.favorite_path("file", Some(&deleted)).unwrap());
            fx.git(&["tag", "-a", "main", "-m", "only tag", &other]);
            assert!(repo.reopen().unwrap().favorite_commit(&other).unwrap());
            fx.git(&["tag", "-d", "main"]);
            fx.git(&["update-ref", "refs/remotes/origin/other", &other]);
            assert!(repo.reopen().unwrap().favorite_commit(&other).unwrap());
            fx.git(&["update-ref", "-d", "refs/remotes/origin/other"]);
            fx.git(&["switch", "--detach", &other]);
            assert!(repo.reopen().unwrap().favorite_commit(&other).unwrap());
            fx.git(&["switch", "main"]);
            fx.git(&["branch", "side", &other]);
            assert!(repo.reopen().unwrap().favorite_commit(&other).unwrap());
            fx.git(&["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/absent"]);
            let repo = repo.reopen().unwrap();
            assert!(repo.favorite_branches(&["refs/heads/gone"]).is_ok());
            assert!(repo.favorite_branches(&["refs/remotes/origin/HEAD"]).is_err());
        }
    }
}

use oxbow_core::{Error, FavoriteKey as Key, FavoriteStatus::*, cli};
use std::sync::{Arc, atomic::AtomicBool};

fn commit(oid: &str) -> Key {
    Key::Commit { oid: oid.into() }
}

fn file(path: &str) -> Key {
    Key::File { path: path.into() }
}

fn branch(name: &str) -> Key {
    Key::Branch {
        r#ref: format!("refs/heads/{name}"),
    }
}

#[test]
fn facts_distinguish_public_roots_head_and_worktrees_in_mixed_formats() {
    if !support::git_at_least(2, 45) {
        return;
    }
    let mut tabs = Vec::new();
    for hash in ["sha1", "sha256"] {
        for refs in ["files", "reftable"] {
            let mut fx = Fixture::with_formats(hash, refs);
            let empty = Repo::open(fx.path()).unwrap();
            let facts = empty
                .favorite_facts(&[file("a"), branch("main")], None, false, None)
                .unwrap();
            assert!(facts.iter().all(|fact| fact.status == Missing));
            let base = fx.commit("a", "base", "Root");
            let root_time = fx.git(&["show", "-s", "--format=%ct"]).parse::<i64>().unwrap();
            fx.git(&["switch", "-c", "side"]);
            let side = fx.commit("side", "side", "Merge parent");
            fx.git(&["switch", "main"]);
            fx.commit("main", "main", "Other parent");
            fx.git(&["merge", "--no-ff", "side", "-m", "Merge"]);
            let tip = fx.git(&["rev-parse", "HEAD"]);
            let old = fx.commit("old", "old", "Reflog only");
            fx.git(&["reset", "--hard", &tip]);
            let hidden = fx.commit("путь x", "x", "Tag only");
            fx.git(&["tag", "-a", "side", "-m", "Tag"]);
            fx.git(&["reset", "--hard", &tip]);
            let remote = fx.commit("remote", "x", "Remote only");
            fx.git(&["update-ref", "refs/remotes/origin/r", &remote]);
            fx.git(&["reset", "--hard", &tip]);
            fx.git(&["switch", "--detach"]);
            fx.git(&["mv", "a", "путь x"]);
            fx.git(&["commit", "-m", "Renamed"]);
            let detached = fx.git(&["rev-parse", "HEAD"]);
            let linked = fx.path().with_file_name("linked");
            fx.git(&["worktree", "add", linked.to_str().unwrap(), "main"]);
            let other = Repo::open(&linked).unwrap();
            let repo = Repo::open(fx.path()).unwrap();
            let missing = "a".repeat(base.len());
            let keys = [
                commit(&base),
                commit(&side),
                commit(&old),
                commit(&hidden),
                commit(&remote),
                commit(&detached),
                commit(&missing),
                branch("side"),
                branch("gone"),
                file("путь x"),
                file("a"),
            ];
            let facts = repo
                .favorite_facts(&keys, Some(&detached), false, Some(&hidden))
                .unwrap();
            assert_eq!(
                facts.iter().map(|f| f.status).collect::<Vec<_>>(),
                [
                    Available,
                    Available,
                    OutsideHistory,
                    Available,
                    Available,
                    Available,
                    Missing,
                    Available,
                    Missing,
                    Available,
                    Missing
                ]
            );
            assert_eq!(facts[2].label.as_deref(), Some("Reflog only"));
            assert_eq!(facts[3].in_head, Some(Some(false)));
            assert_eq!(facts[0].in_head, None);
            assert_eq!(facts[7].oid.as_ref(), Some(&side));
            assert_eq!(facts[9].commit_time, None);
            let facts = other.favorite_facts(&keys, Some(&tip), true, Some(&side)).unwrap();
            assert_eq!(facts[1].in_head, Some(Some(true)));
            assert_eq!(facts[5].status, OutsideHistory);
            assert_eq!(facts[9].status, Missing);
            assert_eq!(facts[10].commit_time, Some(root_time));
            assert!(other.favorite_facts(&keys, Some(&detached), false, None).is_err());
            let target = repo.favorite_file_branch("a").unwrap().unwrap();
            assert_eq!(target.r#ref, "refs/heads/main");
            assert_eq!(target.tip, tip);
            assert!(repo.favorite_file_branch("absent").unwrap().is_none());
            let mut walk = repo.favorite_branch_walk(&tip).unwrap();
            let page = walk.page(&tip, None, 2).unwrap();
            assert_eq!(page.items[0].id, tip);
            let next = page.next.unwrap();
            assert!(walk.page(&side, Some(&next), 2).is_err());
            let more = walk.page(&tip, Some(&next), 2).unwrap();
            assert!(more.next.is_none());
            assert!(walk.page(&tip, Some(&next), 2).is_err());
            let ids: std::collections::HashSet<_> = page.items.iter().chain(&more.items).map(|row| &row.id).collect();
            assert_eq!(ids.len(), 4);
            assert!(ids.contains(&base) && ids.contains(&side));
            fx.git(&["branch", "gone", &old]);
            let refreshed = repo
                .reopen()
                .unwrap()
                .favorite_facts(&keys, Some(&detached), false, Some(&old))
                .unwrap();
            assert_eq!(refreshed[2].status, Available);
            assert_eq!(refreshed[2].in_head, Some(Some(false)));
            assert_eq!(refreshed[8].status, Available);
            tabs.push((fx, repo, detached));
        }
    }
    for (_, repo, oid) in &tabs {
        for id in [
            "0".repeat(oid.len()),
            oid[..39].to_owned(),
            oid.to_uppercase(),
            "a".repeat(104 - oid.len()),
        ] {
            assert!(repo.favorite_facts(&[commit(&id)], Some(oid), false, None).is_err());
        }
        assert!(
            repo.favorite_facts(&[commit(oid)], Some(oid), false, Some(oid))
                .unwrap()[0]
                .in_head
                == Some(Some(true))
        );
    }
}

#[test]
fn damaged_objects_and_incomplete_refs_do_not_report_deletions() {
    let mut fx = Fixture::files();
    let first = fx.commit("file", "first", "Root");
    let tip = fx.commit("file", "last", "Tip");
    fx.git(&["branch", "broken", &first]);
    let repo = Repo::open(fx.path()).unwrap();
    let keys = [commit(&first), branch("broken"), branch("gone")];
    let cancel = Arc::new(AtomicBool::new(true));
    assert!(matches!(
        cli::stoppable(&cancel, || repo.favorite_facts(&keys, Some(&tip), false, Some(&first))),
        Err(Error::Cancelled)
    ));
    let object = fx.path().join(".git/objects").join(&first[..2]).join(&first[2..]);
    std::fs::rename(&object, object.with_extension("saved")).unwrap();
    std::fs::write(&object, b"corrupt").unwrap();
    let facts = repo
        .reopen()
        .unwrap()
        .favorite_facts(&keys, Some(&tip), false, None)
        .unwrap();
    assert!(facts.iter().all(|fact| fact.status == Unknown));
}

#[cfg(unix)]
#[test]
fn cancellation_reaches_the_running_merge_base() {
    use std::{
        os::unix::fs::PermissionsExt,
        sync::atomic::Ordering,
        time::{Duration, Instant},
    };
    let dir = tempfile::tempdir().unwrap();
    let git = dir.path().join("git");
    let path = std::env::var("PATH").unwrap();
    std::fs::write(
        &git,
        r#"#!/bin/sh
case " $* " in
  *" merge-base --is-ancestor "*) touch .started; exec sleep 15 ;;
esac
PATH="$REAL_GIT_PATH" exec git "$@"
"#,
    )
    .unwrap();
    std::fs::set_permissions(&git, std::fs::Permissions::from_mode(0o755)).unwrap();
    if !support::in_child(|cmd| {
        cmd.env("REAL_GIT_PATH", &path)
            .env("PATH", format!("{}:{path}", dir.path().display()));
    }) {
        return;
    }
    let mut fx = Fixture::new();
    let first = fx.commit("file", "first", "Root");
    let tip = fx.commit("file", "last", "Tip");
    let repo = Repo::open(fx.path()).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let token = stop.clone();
    let start = Instant::now();
    let worker = std::thread::spawn(move || {
        cli::stoppable(&token, || {
            repo.favorite_facts(&[commit(&first)], Some(&tip), false, Some(&first))
        })
    });
    while !fx.path().join(".started").exists() {
        assert!(!worker.is_finished() && start.elapsed() < Duration::from_secs(5));
        std::thread::sleep(Duration::from_millis(10));
    }
    stop.store(true, Ordering::Relaxed);
    assert!(matches!(worker.join().unwrap(), Err(Error::Cancelled)));
    assert!(start.elapsed() < Duration::from_secs(8));
}

#[test]
fn facts_validate_bounds_and_report_corrupt_walk_separately_from_missing_objects() {
    let mut fx = Fixture::files();
    let base = fx.commit("a", "base", "Base");
    let lost = fx.commit("b", "later", "Lost");
    fx.git(&["reset", "--hard", &base]);
    let tip = fx.commit("c", "unrelated", "Tip");
    let repo = Repo::open(fx.path()).unwrap();
    assert!(
        repo.favorite_facts(&vec![file("a"); 257], Some(&tip), false, None)
            .is_err()
    );
    assert!(
        repo.favorite_facts(&[file("a")], Some(&tip), false, Some(&base))
            .is_err()
    );
    assert!(
        repo.favorite_facts(&[commit("worktree")], Some(&tip), false, None)
            .is_err()
    );
    assert!(repo.favorite_file_branch("../a").is_err());
    assert!(repo.favorite_branch_walk(&tip).unwrap().page(&tip, None, 101).is_err());
    assert!(!repo.favorite_commit(&tip.to_uppercase()).unwrap());
    assert!(!repo.favorite_path("c", Some(&tip.to_uppercase())).unwrap());
    let object = fx.path().join(".git/objects").join(&base[..2]).join(&base[2..]);
    std::fs::rename(&object, object.with_extension("saved")).unwrap();
    let facts = repo
        .reopen()
        .unwrap()
        .favorite_facts(&[commit(&lost), commit(&base)], Some(&tip), false, None)
        .unwrap();
    assert_eq!(facts[0].status, Unknown);
    assert_eq!(facts[1].status, Missing);
}

#[cfg(unix)]
#[test]
fn failed_ancestry_preserves_status_and_disables_lazy_fetch_for_git_reads() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let git = dir.path().join("git");
    let path = std::env::var("PATH").unwrap();
    std::fs::write(
        &git,
        r#"#!/bin/sh
if test -f .check-local; then
  test "$GIT_NO_LAZY_FETCH" = 1 || touch .fetch-enabled
  case " $* " in
    *" merge-base --is-ancestor "*) exit 128 ;;
  esac
fi
PATH="$REAL_GIT_PATH" exec git "$@"
"#,
    )
    .unwrap();
    std::fs::set_permissions(&git, std::fs::Permissions::from_mode(0o755)).unwrap();
    if !support::in_child(|cmd| {
        cmd.env("REAL_GIT_PATH", &path)
            .env("PATH", format!("{}:{path}", dir.path().display()));
    }) {
        return;
    }
    let mut fx = Fixture::new();
    let first = fx.commit("a", "first", "Root");
    let tip = fx.commit("a", "last", "Tip");
    let repo = Repo::open(fx.path()).unwrap();
    fx.write(".check-local", "");
    let facts = repo
        .favorite_facts(&[commit(&first), branch("gone")], Some(&tip), false, Some(&first))
        .unwrap();
    assert_eq!(facts[0].status, Available);
    assert_eq!(facts[0].in_head, Some(None));
    assert!(serde_json::to_value(&facts[0]).unwrap()["inHead"].is_null());
    assert_eq!(facts[1].status, Missing);
    assert!(!fx.path().join(".fetch-enabled").exists());
}

#[test]
fn stars_use_the_fetched_ref_even_when_another_branch_has_the_source_name() {
    if !support::git_at_least(2, 45) {
        return;
    }
    for hash in ["sha1", "sha256"] {
        for storage in ["files", "reftable"] {
            let mut fx = Fixture::with_formats(hash, storage);
            let tip = fx.commit("file", "one", "first");
            fx.git(&["remote", "add", "origin", "."]);
            fx.git(&[
                "config",
                "remote.origin.fetch",
                "+refs/heads/main:refs/remotes/origin/actual",
            ]);
            fx.git(&[
                "config",
                "--add",
                "remote.origin.fetch",
                "+refs/heads/another:refs/remotes/origin/main",
            ]);
            for name in ["main", "actual"] {
                fx.git(&["update-ref", &format!("refs/remotes/origin/{name}"), &tip]);
            }
            fx.git(&["config", "branch.main.remote", "origin"]);
            fx.git(&["config", "branch.main.merge", "refs/heads/main"]);
            fx.git(&["worktree", "add", "--detach", "linked", "HEAD"]);
            for root in [fx.path().to_owned(), fx.path().join("linked")] {
                let repo = Repo::open(root).unwrap();
                let links = repo.favorite_branches(&[]).unwrap();
                let actual = "refs/remotes/origin/actual";
                assert_eq!(links["refs/heads/main"].as_deref(), Some(actual));
                assert_eq!(links[actual].as_deref(), Some("refs/heads/main"));
                assert_eq!(links["refs/remotes/origin/main"], None);
                let history = repo.history(&Default::default()).unwrap();
                let main = history.refs.iter().find(|r| r.name == "main").unwrap();
                assert_eq!(serde_json::to_value(main).unwrap()["upstreamRef"], actual);
                assert_eq!(main.tracking.as_ref().unwrap().branch, "main");
            }
        }
    }
}

#[test]
fn a_new_unreadable_tracker_invalidates_even_cached_favorite_links() {
    let mut fx = Fixture::with_formats("sha1", "files");
    let tip = fx.commit("file", "one", "first");
    fx.git(&["remote", "add", "origin", "."]);
    fx.git(&["update-ref", "refs/remotes/origin/main", &tip]);
    for name in ["main", "second"] {
        fx.git(&["config", &format!("branch.{name}.remote"), "origin"]);
        fx.git(&["config", &format!("branch.{name}.merge"), "refs/heads/main"]);
    }
    let repo = Repo::open(fx.path()).unwrap();
    let mut cache = oxbow_core::HistoryCache::default();
    let mut read = || {
        let h = repo.history_with(&Default::default(), &mut cache, None).unwrap();
        serde_json::to_value(h.refs.iter().find(|r| r.name == "main").unwrap()).unwrap()
    };
    assert_eq!(read()["upstreamRef"], "refs/remotes/origin/main");
    std::fs::write(fx.path().join(".git/refs/heads/second"), "f".repeat(40)).unwrap();
    assert!(read()["upstreamRef"].is_null());
    assert!(repo.favorite_branches(&[]).is_err());
}

#[test]
fn recent_pages_do_not_revisit_the_tip() {
    let mut fx = Fixture::files();
    let parent = fx.commit("a", "first", "parent");
    let tip = fx.commit("a", "second", "tip");
    let repo = Repo::open(fx.path()).unwrap();
    let mut walk = repo.favorite_branch_walk(&tip).unwrap();
    let first = walk.page(&tip, None, 1).unwrap();
    // A replay from offset zero would need this object again.
    let object = fx.path().join(".git/objects").join(&tip[..2]).join(&tip[2..]);
    std::fs::rename(&object, object.with_extension("saved")).unwrap();
    let next = walk.page(&tip, first.next.as_ref(), 1).unwrap();
    assert_eq!(next.items[0].id, parent);
    assert!(next.next.is_none());
}

#[test]
fn ambiguous_and_gone_upstreams_keep_their_actual_destination_for_search_only() {
    let mut fx = Fixture::files();
    let tip = fx.commit("file", "first", "tip");
    let actual = "refs/remotes/origin/actual";
    fx.git(&["remote", "add", "origin", "."]);
    fx.git(&[
        "config",
        "remote.origin.fetch",
        "+refs/heads/main:refs/remotes/origin/actual",
    ]);
    fx.git(&["update-ref", actual, &tip]);
    fx.git(&["branch", "second", "HEAD"]);
    for local in ["main", "second"] {
        fx.git(&["config", &format!("branch.{local}.remote"), "origin"]);
        fx.git(&["config", &format!("branch.{local}.merge"), "refs/heads/main"]);
    }
    for gone in [false, true] {
        if gone {
            fx.git(&["update-ref", "-d", actual]);
        }
        let repo = Repo::open(fx.path()).unwrap();
        let history = repo.history(&Default::default()).unwrap();
        for local in ["main", "second"] {
            let r = history.refs.iter().find(|r| r.name == local).unwrap();
            assert_eq!(r.tracking.as_ref().unwrap().gone, gone);
            assert_eq!(serde_json::to_value(r).unwrap()["upstreamRef"], actual);
        }
        assert!(repo.favorite_branches(&[]).unwrap().values().all(Option::is_none));
    }
}
