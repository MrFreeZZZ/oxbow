mod support;

use oxbow_core::graph::{STASH_COLOR, TRUNK_COLOR, color_for_name};
use oxbow_core::{Error, History, HistoryOptions, HistoryRow, RefKind, Repo};
use support::Fixture;

#[test]
fn opens_from_a_subfolder_and_rejects_plain_folders() {
    let mut fx = Fixture::new();
    fx.commit("src/lib.rs", "fn a() {}\n", "Initial commit");
    let repo = Repo::open(fx.path().join("src")).expect("opens from a subfolder");
    assert_eq!(repo.name(), "repo");

    let plain = tempfile::tempdir().unwrap();
    assert!(matches!(Repo::open(plain.path()), Err(Error::NotARepository { .. })));
}

#[test]
fn opens_sha256_and_sha1_together() {
    if !support::git_at_least(2, 45) {
        return;
    }
    let mut repos = Vec::new();
    for hash in ["sha1", "sha256"] {
        for refs in ["files", "reftable"] {
            let mut fx = Fixture::with_formats(hash, refs);
            let id = fx.commit("a", "initial", "Root");
            let repo = Repo::open(fx.path()).unwrap();
            repos.push((fx, id, repo));
        }
    }
    for (fx, id, repo) in repos {
        for tab in [repo, Repo::open(fx.path()).unwrap()] {
            let history = tab.history(&HistoryOptions::default()).unwrap();
            assert_eq!(history.head.commit.as_deref(), Some(id.as_str()));
        }
    }
}

#[test]
fn empty_repository_has_no_rows() {
    let fx = Fixture::new();
    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions::default())
        .unwrap();
    assert!(history.rows.is_empty());
    assert_eq!(history.head.branch.as_deref(), Some("main"));
    assert_eq!(history.head.commit, None);
}

#[test]
fn trunk_is_column_zero_and_branches_go_right() {
    let mut fx = Fixture::new();
    let root = fx.commit("a.txt", "1\n", "Root");
    fx.git(&["checkout", "-q", "-b", "feature/login"]);
    fx.commit("b.txt", "1\n", "Add login form");
    fx.commit("b.txt", "2\n", "Validate login form");
    fx.git(&["checkout", "-q", "main"]);
    fx.commit("a.txt", "2\n", "Bump version");
    fx.git(&["tag", "-a", "v1.0.0", "-m", "Release"]);

    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions::default())
        .unwrap();
    let summaries: Vec<_> = history.rows.iter().map(|r| r.summary.as_str()).collect();
    assert_eq!(
        summaries,
        ["Bump version", "Validate login form", "Add login form", "Root"]
    );
    assert_eq!(history.trunk.as_deref(), Some("main"));
    assert_eq!(history.trunk_tip_row, Some(0));

    let main_tip = &history.rows[0];
    assert_eq!((main_tip.graph.column, main_tip.graph.color), (0, TRUNK_COLOR));
    let labels: Vec<_> = main_tip
        .labels
        .iter()
        .map(|l| (l.name.as_str(), l.kind, l.head))
        .collect();
    assert_eq!(
        labels,
        [("main", RefKind::Local, true), ("v1.0.0", RefKind::Tag, false)]
    );

    let feature = &history.rows[1];
    assert_eq!(feature.graph.column, 1);
    assert_eq!(feature.graph.color, color_for_name("feature/login"));
    assert_eq!(feature.labels[0].name, "feature/login");

    // The feature line ends at the root, which gets a fork ring in the feature's color.
    let root_row = &history.rows[3];
    assert_eq!(root_row.id, root);
    assert_eq!(root_row.graph.column, 0);
    assert_eq!(root_row.graph.fork_colors, [color_for_name("feature/login")]);
    // Nothing has a remote, so nothing counts as unpushed.
    assert!(history.rows.iter().all(|r| !r.unpushed));
}

#[test]
fn merge_commits_carry_the_merged_branch_color() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "1\n", "Root");
    fx.git(&["checkout", "-q", "-b", "topic"]);
    fx.commit("t.txt", "1\n", "Topic work");
    fx.git(&["checkout", "-q", "main"]);
    fx.commit("a.txt", "2\n", "Main work");
    fx.git(&["merge", "-q", "--no-edit", "topic"]);
    fx.git(&["branch", "-q", "-D", "topic"]);

    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions::default())
        .unwrap();
    let merge = &history.rows[0];
    assert_eq!(merge.summary, "Merge branch 'topic'");
    assert_eq!(merge.parents.len(), 2);
    assert_eq!(merge.graph.merge_colors, [color_for_name("topic")]);
    let topic = history.rows.iter().find(|r| r.summary == "Topic work").unwrap();
    assert_eq!(topic.graph.color, color_for_name("topic"));
    assert_ne!(topic.graph.column, 0);
}

#[test]
fn commits_missing_from_the_remote_are_unpushed() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "1\n", "Pushed");
    let remote = tempfile::tempdir().unwrap();
    let remote_path = remote.path().to_str().unwrap().to_owned();
    fx.git(&["init", "-q", "--bare", &remote_path]);
    fx.git(&["remote", "add", "origin", &remote_path]);
    fx.git(&["push", "-q", "-u", "origin", "main"]);
    fx.commit("a.txt", "2\n", "Local only");

    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions::default())
        .unwrap();
    assert_eq!(history.remotes, ["origin"]);
    let flags: Vec<_> = history.rows.iter().map(|r| (r.summary.as_str(), r.unpushed)).collect();
    assert_eq!(flags, [("Local only", true), ("Pushed", false)]);
    assert!(history.segments_at(0)[0].dashed);
    let pushed_labels: Vec<_> = history.rows[1].labels.iter().map(|l| l.name.as_str()).collect();
    assert_eq!(pushed_labels, ["origin/main"]);
}

#[test]
fn unpushed_commits_of_branches_and_merges_are_the_ones_git_names() {
    use std::collections::HashSet;
    let mut fx = Fixture::new();
    for i in 0..60 {
        fx.commit("a.txt", &format!("{i}\n"), &format!("Main {i}"));
    }
    let remote = tempfile::tempdir().unwrap();
    let remote_path = remote.path().to_str().unwrap().to_owned();
    fx.git(&["init", "-q", "--bare", &remote_path]);
    fx.git(&["remote", "add", "origin", &remote_path]);
    fx.git(&["push", "-q", "-u", "origin", "main"]);
    // A branch from far back, pushed in part; main goes on and merges it.
    fx.git(&["checkout", "-q", "-b", "feature", "main~40"]);
    for i in 0..5 {
        fx.commit("b.txt", &format!("{i}\n"), &format!("Feature {i}"));
    }
    fx.git(&["push", "-q", "origin", "feature~2:refs/heads/feature"]);
    fx.git(&["checkout", "-q", "main"]);
    fx.commit("a.txt", "local\n", "Main local");
    fx.git(&["merge", "-q", "--no-ff", "-m", "Merge feature", "feature"]);
    fx.git(&["checkout", "-q", "-b", "spare", "main~1"]);
    fx.commit("c.txt", "1\n", "Spare");
    fx.git(&["checkout", "-q", "main"]);
    let exact: HashSet<String> = fx
        .git(&["rev-list", "--branches", "HEAD", "--not", "--remotes"])
        .lines()
        .map(str::to_owned)
        .collect();
    assert_eq!(exact.len(), 5);

    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions::default())
        .unwrap();
    assert!(!history.unpushed_pending);
    let marked: HashSet<String> = history
        .rows
        .iter()
        .filter(|r| r.unpushed)
        .map(|r| r.id.clone())
        .collect();
    assert_eq!(marked, exact);
}

#[test]
fn history_limit_truncates() {
    let mut fx = Fixture::new();
    for i in 0..5 {
        fx.commit("a.txt", &format!("{i}\n"), &format!("Commit {i}"));
    }
    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions {
            limit: 3,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(history.rows.len(), 3);
    assert!(history.truncated);
    // The oldest loaded commit's line keeps going down past the limit.
    assert_eq!(history.segments_at(2).len(), 1);
}

#[test]
fn every_commit_knows_its_branch() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "1\n", "Root");
    fx.git(&["checkout", "-q", "-b", "auth/1-models"]);
    fx.commit("m.txt", "1\n", "Models");
    fx.git(&["checkout", "-q", "-b", "auth/2-api"]);
    fx.commit("api.txt", "1\n", "Api");
    fx.git(&["checkout", "-q", "main"]);
    fx.commit("a.txt", "2\n", "Main work");

    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions::default())
        .unwrap();
    let branches: Vec<_> = history
        .rows
        .iter()
        .map(|r| (r.summary.as_str(), r.graph.branch.as_deref()))
        .collect();
    assert_eq!(
        branches,
        [
            ("Main work", Some("main")),
            ("Api", Some("auth/2-api")),
            ("Models", Some("auth/1-models")),
            ("Root", Some("main")),
        ]
    );
}

#[test]
fn stashes_hang_off_the_commit_they_were_made_on() {
    let mut fx = Fixture::new();
    let root = fx.commit("a.txt", "1\n", "Root");
    fx.write("a.txt", "2\n");
    fx.write("new.txt", "untracked\n");
    fx.git(&["stash", "push", "-q", "--include-untracked", "-m", "First try"]);
    let base = fx.commit("b.txt", "1\n", "Second");
    fx.write("b.txt", "2\n");
    fx.git(&["stash", "push", "-q", "-m", "Second try"]);

    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions::default())
        .unwrap();
    let rows: Vec<_> = history.rows.iter().map(|r| r.summary.as_str()).collect();
    assert_eq!(rows, ["On main: Second try", "Second", "On main: First try", "Root"]);

    assert_eq!(history.stashes.len(), 2);
    assert_eq!(history.stashes[0].message, "On main: Second try");
    let newest = &history.rows[0];
    assert_eq!(newest.id, history.stashes[0].id);
    assert_eq!(newest.parents, [base]);
    assert_eq!(newest.graph.color, STASH_COLOR);
    assert!(newest.unpushed);
    assert_eq!(newest.labels[0].name, "stash@{0}");
    assert_eq!(newest.labels[0].kind, RefKind::Stash);

    // The index and untracked-files commits of a stash are not rows.
    let older = &history.rows[2];
    assert_eq!(older.labels[0].name, "stash@{1}");
    assert_eq!(older.parents, [root]);
    assert_eq!(history.rows.len(), 4);
}

#[test]
fn uncommitted_changes_sit_on_top_in_the_color_of_head() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "1\n", "Root");
    fx.git(&["checkout", "-q", "-b", "feature/x"]);
    fx.commit("b.txt", "1\n", "Feature work");
    fx.write("b.txt", "2\n");
    fx.write("c.txt", "new\n");
    fx.git(&["add", "c.txt"]);

    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions::default())
        .unwrap();
    let wip = &history.rows[0];
    assert_eq!(wip.id, oxbow_core::WORKTREE_ID);
    let summary = wip.worktree.as_ref().unwrap();
    assert_eq!((summary.files, summary.staged, summary.unstaged), (2, 1, 1));
    let head = &history.rows[1];
    assert_eq!(head.summary, "Feature work");
    assert_eq!(wip.parents, std::slice::from_ref(&head.id));
    // Same color as HEAD's line, which keeps its own color and branch.
    assert_eq!(wip.graph.color, color_for_name("feature/x"));
    assert_eq!(head.graph.color, color_for_name("feature/x"));
    assert_eq!(head.graph.branch.as_deref(), Some("feature/x"));
    assert!(history.segments_at(0)[0].dashed);
    assert_eq!(history.trunk_tip_row, Some(2));

    // A clean working copy has no such row.
    fx.git(&["stash", "-q"]);
    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions::default())
        .unwrap();
    assert!(history.rows.iter().all(|r| r.worktree.is_none()));
}

#[test]
fn the_chosen_production_branch_is_the_trunk() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "1\n", "Root");
    fx.git(&["checkout", "-q", "-b", "develop"]);
    fx.commit("b.txt", "1\n", "Develop work");
    fx.git(&["checkout", "-q", "main"]);
    fx.commit("a.txt", "2\n", "Main work");

    let repo = Repo::open(fx.path()).unwrap();
    repo.set_local_config(oxbow_core::history::PRODUCTION_KEY, Some("refs/heads/develop"))
        .unwrap();
    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions::default())
        .unwrap();
    assert_eq!(history.trunk.as_deref(), Some("develop"));
    let develop = history.rows.iter().find(|r| r.summary == "Develop work").unwrap();
    assert_eq!(develop.graph.color, TRUNK_COLOR);
    // main is checked out, so it takes column 0, but in its own color.
    let main = history.rows.iter().find(|r| r.summary == "Main work").unwrap();
    assert_eq!((main.graph.column, main.graph.color), (0, color_for_name("main")));

    // A chosen branch that is gone leaves no trunk rather than falling back.
    repo.set_local_config(oxbow_core::history::PRODUCTION_KEY, Some("refs/heads/gone"))
        .unwrap();
    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions::default())
        .unwrap();
    assert_eq!(history.trunk, None);
}

#[test]
fn without_main_or_master_the_checked_out_branch_is_not_the_trunk() {
    let mut fx = Fixture::new();
    fx.git(&["checkout", "-q", "-b", "trunk-less"]);
    fx.commit("a.txt", "1\n", "Root");
    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions::default())
        .unwrap();
    assert_eq!(history.trunk, None);
    assert_ne!(history.rows[0].graph.color, TRUNK_COLOR);
}

#[test]
fn a_line_without_a_name_keeps_its_color_as_history_grows() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "1\n", "Root");
    fx.git(&["checkout", "-q", "-b", "topic"]);
    fx.commit("b.txt", "1\n", "Topic work");
    fx.git(&["checkout", "-q", "main"]);
    fx.commit("a.txt", "2\n", "Main work");
    fx.git(&["merge", "-q", "--no-ff", "-m", "Merge work", "topic"]);
    fx.git(&["branch", "-q", "-D", "topic"]);
    let color = |fx: &Fixture| {
        let history = Repo::open(fx.path())
            .unwrap()
            .history(&HistoryOptions::default())
            .unwrap();
        history
            .rows
            .iter()
            .find(|r| r.summary == "Topic work")
            .unwrap()
            .graph
            .color
    };
    let before = color(&fx);
    fx.commit("a.txt", "3\n", "Later");
    fx.commit("a.txt", "4\n", "Even later");
    assert_eq!(color(&fx), before);
}

#[test]
fn until_loads_down_to_an_older_commit() {
    let mut fx = Fixture::new();
    let mut ids = Vec::new();
    for i in 0..8 {
        ids.push(fx.commit("a.txt", &format!("{i}\n"), &format!("Commit {i}")));
    }
    let repo = Repo::open(fx.path()).unwrap();
    // Commit 1 is the 7th newest: past a limit of 3, so the history goes on to it.
    let history = repo
        .history(&HistoryOptions {
            limit: 3,
            until: Some(ids[1].clone()),
            ..Default::default()
        })
        .unwrap();
    assert!(history.rows.iter().any(|r| r.id == ids[1]));
    // A whole page more was loaded, which here is the rest of the history.
    assert_eq!(history.rows.len(), 8);
    assert_eq!(history.loaded, 8);
    assert!(!history.truncated);

    // A commit no branch reaches: the history stays as asked for.
    fx.git(&["switch", "-q", "--detach", &ids[0]]);
    let lost = fx.commit("b.txt", "x\n", "Lost");
    fx.git(&["switch", "-q", "main"]);
    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions {
            limit: 3,
            until: Some(lost),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(history.rows.len(), 3);
    assert!(history.truncated);
}

#[test]
fn straight_lines_come_as_runs() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "1\n", "Root");
    fx.git(&["switch", "-q", "-c", "feature"]);
    for i in 0..3 {
        fx.commit("b.txt", &format!("{i}\n"), &format!("Feature {i}"));
    }
    fx.git(&["switch", "-q", "main"]);
    for i in 0..3 {
        fx.commit("a.txt", &format!("main {i}\n"), &format!("Main {i}"));
    }
    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions::default())
        .unwrap();
    // The trunk runs straight down column 0 through all its rows: one run, not a segment per row.
    assert!(
        history
            .runs
            .iter()
            .any(|run| run.column == 0 && run.thick && run.last > run.first)
    );
    for row in history.rows.iter() {
        assert!(row.graph.segments.iter().all(|s| s.from != s.to));
    }
    // Every row but the root still has its lines.
    let last = history.rows.len() - 1;
    for row in 0..last {
        assert!(!history.segments_at(row).is_empty(), "row {row}");
    }
    assert!(history.segments_at(last).is_empty());
}

#[test]
fn a_shallow_clone_says_so() {
    let mut fx = Fixture::new();
    for i in 0..5 {
        fx.commit("a.txt", &format!("{i}\n"), &format!("Commit {i}"));
    }
    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions::default())
        .unwrap();
    assert!(!history.shallow);

    let dir = tempfile::tempdir().unwrap();
    let url = format!("file://{}", fx.path().display());
    let clone = dir.path().join("clone");
    let status = std::process::Command::new("git")
        .args(["clone", "-q", "--depth", "2", &url])
        .arg(&clone)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .status()
        .unwrap();
    assert!(status.success());
    let repo = Repo::open(&clone).unwrap();
    let history = repo.history(&HistoryOptions::default()).unwrap();
    assert!(history.shallow);
    assert_eq!(history.rows.len(), 2);
    assert!(!history.truncated);

    repo.perform(&oxbow_core::Action::Unshallow {
        remote: "origin".into(),
    })
    .unwrap();
    let history = Repo::open(&clone).unwrap().history(&HistoryOptions::default()).unwrap();
    assert!(!history.shallow);
    assert_eq!(history.rows.len(), 5);
}

#[test]
fn a_reload_with_nothing_moved_reuses_the_rows() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "1\n", "Root");
    fx.commit("a.txt", "2\n", "Second");
    let repo = Repo::open(fx.path()).unwrap();
    let options = HistoryOptions::default();
    let mut cache = oxbow_core::HistoryCache::default();

    let first = repo.history_with(&options, &mut cache, None).unwrap();
    assert!(!first.same);
    assert_eq!(first.rows.len(), 2);

    // Nothing moved: the caller's rows stand, only the key comes back.
    let again = repo.history_with(&options, &mut cache, Some(&first.key)).unwrap();
    assert_eq!(again.key, first.key);
    assert!(again.same && again.rows.is_empty() && again.runs.is_empty());

    // Edited files add the row of uncommitted changes: new rows. Its counts follow the files.
    fx.write("a.txt", "3\n");
    let dirty = repo.history_with(&options, &mut cache, Some(&first.key)).unwrap();
    assert!(!dirty.same);
    let dirty_rows = assemble(&first.rows, &dirty);
    assert_eq!(dirty_rows.len(), 3);
    assert_eq!(dirty.rows[0].worktree.as_ref().unwrap().unstaged, 1);
    fx.write("b.txt", "new\n");
    let more = repo.history_with(&options, &mut cache, Some(&dirty.key)).unwrap();
    assert!(more.same);
    assert_eq!(more.rows.len(), 1, "only the row of uncommitted changes");
    assert_eq!(more.rows[0].worktree.as_ref().unwrap().unstaged, 2);
    assert_eq!(more.changes.as_ref().unwrap().unstaged.len(), 2);

    // A commit moves the branch: the rows are built again.
    fx.git(&["add", "-A"]);
    fx.git(&["commit", "-q", "-m", "Third"]);
    let moved = repo.history_with(&options, &mut cache, Some(&more.key)).unwrap();
    assert!(!moved.same);
    assert_eq!(moved.rows[0].summary, "Third");
    let moved_rows = assemble(&dirty_rows, &moved);
    assert_eq!(moved_rows, repo.history(&options).unwrap().rows.as_slice());
    assert_eq!(moved_rows.len(), 3);
}

/// The rows of `answer`, put together from `known`, the rows of the key it was asked with.
fn assemble(known: &[HistoryRow], answer: &History) -> Vec<HistoryRow> {
    if answer.same {
        let mut rows = answer.rows.to_vec();
        rows.extend(known.iter().filter(|r| r.worktree.is_none()).cloned());
        return rows;
    }
    if answer.pieces.is_empty() {
        return answer.rows.to_vec();
    }
    let mut fresh = answer.rows.iter();
    let mut rows = Vec::new();
    for piece in &answer.pieces {
        match piece.known {
            Some(from) => rows.extend(known[from..from + piece.len].iter().cloned()),
            None => rows.extend(fresh.by_ref().take(piece.len).cloned()),
        }
    }
    assert!(fresh.next().is_none(), "every new row has its place");
    rows
}

#[test]
fn loading_more_commits_sends_only_the_new_rows() {
    let mut fx = Fixture::new();
    for n in 1..=12 {
        let file = if (5..=8).contains(&n) { "s.txt" } else { "a.txt" };
        fx.commit(file, &format!("{n}\n"), &format!("Commit {n}"));
        if n == 4 {
            fx.git(&["checkout", "-q", "-b", "side"]);
        }
        if n == 8 {
            fx.git(&["checkout", "-q", "main"]);
        }
    }
    fx.git(&["merge", "-q", "--no-edit", "side"]);
    let repo = Repo::open(fx.path()).unwrap();
    let mut cache = oxbow_core::HistoryCache::default();
    let page = |limit| HistoryOptions {
        limit,
        ..Default::default()
    };

    let first = repo.history_with(&page(5), &mut cache, None).unwrap();
    assert!(first.truncated && first.pieces.is_empty());
    assert_eq!(first.rows.len(), 5);

    let more = repo.history_with(&page(10), &mut cache, Some(&first.key)).unwrap();
    let rows = assemble(&first.rows, &more);
    assert_eq!(
        rows,
        repo.history(&page(10)).unwrap().rows.as_slice(),
        "the same as loaded at once"
    );
    assert!(
        more.rows.len() < rows.len(),
        "{} rows sent of {}",
        more.rows.len(),
        rows.len()
    );
    assert!(more.pieces.iter().any(|p| p.known == Some(0)));

    // A new commit on top: the rows below it come from the caller.
    fx.commit("b.txt", "1\n", "On top");
    let after = repo.history_with(&page(10), &mut cache, Some(&more.key)).unwrap();
    let next = assemble(&rows, &after);
    assert_eq!(next, repo.history(&page(10)).unwrap().rows.as_slice());
    assert_eq!(next[0].summary, "On top");
    assert!(after.rows.len() < next.len());
}

#[test]
fn rows_asked_with_an_old_key_come_whole() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "1\n", "Root");
    fx.commit("a.txt", "2\n", "Second");
    let repo = Repo::open(fx.path()).unwrap();
    let options = HistoryOptions::default();
    let mut cache = oxbow_core::HistoryCache::default();
    let first = repo.history_with(&options, &mut cache, None).unwrap();
    fx.commit("a.txt", "3\n", "Third");
    let _dropped = repo.history_with(&options, &mut cache, Some(&first.key)).unwrap();
    fx.commit("a.txt", "4\n", "Fourth");
    // The caller still has the first rows: the last ones built are not what it has.
    let next = repo.history_with(&options, &mut cache, Some(&first.key)).unwrap();
    assert!(next.pieces.is_empty());
    assert_eq!(next.rows.len(), 4);
}

#[test]
fn a_deeper_fetch_of_a_shallow_clone_rebuilds_the_rows() {
    let mut origin = Fixture::new();
    for n in 1..=6 {
        origin.commit("a.txt", &format!("{n}\n"), &format!("Commit {n}"));
    }
    let mut clone = Fixture::new();
    let url = format!("file://{}", origin.path().display());
    let dir = clone.path().join("shallow");
    clone.git(&["clone", "-q", "--depth=3", &url, dir.to_str().unwrap()]);
    let repo = Repo::open(&dir).unwrap();
    let options = HistoryOptions::default();
    let mut cache = oxbow_core::HistoryCache::default();

    let first = repo.history_with(&options, &mut cache, None).unwrap();
    assert_eq!(first.rows.len(), 3);
    let stamp = |h: &oxbow_core::History| serde_json::to_value(h).unwrap()["shallowStamp"].clone();
    assert!(stamp(&first).is_string());
    let page = repo
        .history(&HistoryOptions {
            limit: 1,
            ..options.clone()
        })
        .unwrap();
    assert_ne!(page.key, first.key);
    assert_eq!(stamp(&page), stamp(&first));

    // No ref moves, but the history now stops one commit further back.
    clone.git(&["-C", dir.to_str().unwrap(), "fetch", "-q", "--deepen=1", "origin"]);
    let deeper = repo.history_with(&options, &mut cache, Some(&first.key)).unwrap();
    assert!(!deeper.same);
    assert!(first.shallow && deeper.shallow);
    assert_eq!(first.head, deeper.head);
    assert_ne!(stamp(&first), stamp(&deeper));
    assert_eq!(assemble(&first.rows, &deeper).len(), 4);

    let again = repo.history_with(&options, &mut cache, Some(&deeper.key)).unwrap();
    assert!(again.same);
    assert_eq!(stamp(&again), stamp(&deeper));
    clone.git(&["-C", dir.to_str().unwrap(), "fetch", "-q", "--unshallow", "origin"]);
    let full = repo.history_with(&options, &mut cache, Some(&again.key)).unwrap();
    assert!(!full.shallow);
    assert_ne!(stamp(&full), stamp(&deeper));
}

#[test]
fn history_lists_the_git_commands_it_ran() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "1\n", "Root");
    let repo = Repo::open(fx.path()).unwrap();
    let history = repo.history(&HistoryOptions::default()).unwrap();
    assert!(
        history.reads.iter().any(|c| c.starts_with("git status --porcelain=v2")),
        "{:?}",
        history.reads
    );
    assert!(history.reads.iter().any(|c| c.starts_with("git for-each-ref")));
    // Each read lists its own commands only.
    let again = repo.history(&HistoryOptions::default()).unwrap();
    assert_eq!(again.reads, history.reads);
}

#[test]
fn far_behind_remote_branches_still_mark_the_loaded_commits() {
    use std::io::Write;
    let mut fx = Fixture::new();
    fx.commit("a.txt", "root\n", "Root");
    let root = fx.git(&["rev-parse", "HEAD"]);
    // 12,000 commits on top of the root, more than the walk of unpushed ones takes.
    let mut script = String::new();
    for i in 1..=12_000 {
        script.push_str(&format!(
            "commit refs/heads/main\ncommitter A <a@x> {} +0000\ndata 3\nc{}\n{}M 644 inline a.txt\ndata 2\n{}\n\n",
            1_700_000_000 + i,
            i % 10,
            if i == 1 {
                format!("from {root}\n")
            } else {
                String::new()
            },
            i % 10
        ));
    }
    let mut child = std::process::Command::new("git")
        .args(["fast-import", "--quiet"])
        .current_dir(fx.path())
        .stdin(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(script.as_bytes()).unwrap();
    assert!(child.wait().unwrap().success());
    fx.git(&["reset", "-q", "--hard", "main"]);

    // The remote is still at the root: every loaded commit is unpushed.
    fx.git(&["update-ref", "refs/remotes/origin/main", &root]);
    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions::default())
        .unwrap();
    assert_eq!(history.rows.len(), 2000);
    assert!(history.rows.iter().all(|r| r.unpushed));

    // A thousand commits ahead: the exact walk.
    let pushed = fx.git(&["rev-parse", "main~1000"]);
    fx.git(&["update-ref", "refs/remotes/origin/main", &pushed]);
    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions::default())
        .unwrap();
    let ahead = history.rows.iter().take_while(|r| r.unpushed).count();
    assert_eq!(ahead, 1000);
    assert!(history.rows[1000..].iter().all(|r| !r.unpushed));
}

#[test]
fn unpushed_marks_match_git_however_far_the_walk_would_go() {
    use std::collections::HashSet;
    use std::io::Write;
    use std::sync::atomic::AtomicBool;
    let mut fx = Fixture::new();
    fx.commit("a.txt", "root\n", "Root");
    let root = fx.git(&["rev-parse", "HEAD"]);
    // main and side each 12,000 commits on the root, their dates interleaved. origin/main is a
    // commit of its own on main~50, dated before all of them: the loaded commits it reaches
    // are pushed, though it is not loaded itself.
    let mut script = String::new();
    let mut add = |branch: &str, mark: usize, from: Option<String>, time: i64| {
        script.push_str(&format!(
            "commit refs/heads/{branch}\nmark :{mark}\ncommitter A <a@x> {time} +0000\ndata 2\nc\n{}M 644 inline a.txt\ndata 2\n{}\n\n",
            from.map_or_else(String::new, |f| format!("from {f}\n")),
            mark % 10
        ));
    };
    for i in 1..=12_000 {
        let first = (i == 1).then(|| root.clone());
        add("main", i, first.clone(), 1_700_000_000 + 2 * i as i64);
        add("side", 20_000 + i, first, 1_700_000_001 + 2 * i as i64);
    }
    add("pushed", 40_000, Some(":11950".into()), 1_600_000_000);
    let mut child = std::process::Command::new("git")
        .args(["fast-import", "--quiet"])
        .current_dir(fx.path())
        .stdin(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(script.as_bytes()).unwrap();
    assert!(child.wait().unwrap().success());
    fx.git(&["update-ref", "refs/remotes/origin/main", "pushed"]);
    fx.git(&["update-ref", "-d", "refs/heads/pushed"]);
    fx.git(&["reset", "-q", "--hard", "main"]);
    let exact: HashSet<String> = fx
        .git(&["rev-list", "--branches", "--not", "--remotes"])
        .lines()
        .map(str::to_owned)
        .collect();
    assert_eq!(exact.len(), 12_050);

    let repo = Repo::open(fx.path()).unwrap();
    let history = repo.history(&HistoryOptions::default()).unwrap();
    assert_eq!(history.rows.len(), 2000);
    // Past the walk it takes, the commits it met are marked and the others wait.
    assert!(history.unpushed_pending);
    assert!(
        history
            .rows
            .iter()
            .filter(|r| r.unpushed)
            .all(|r| exact.contains(&r.id))
    );
    let unknown: Vec<String> = history
        .rows
        .iter()
        .filter(|r| !r.unpushed)
        .map(|r| r.id.clone())
        .collect();
    assert!(repo.settle_unpushed(&unknown, &AtomicBool::new(false)).unwrap());

    // Opened afresh, as each reload does, it marks them as git does.
    for history in [
        repo.history(&HistoryOptions::default()).unwrap(),
        repo.reopen().unwrap().history(&HistoryOptions::default()).unwrap(),
    ] {
        assert!(!history.unpushed_pending);
        let wrong: Vec<&str> = history
            .rows
            .iter()
            .filter(|r| r.unpushed != exact.contains(&r.id))
            .map(|r| r.summary.as_str())
            .collect();
        assert!(wrong.is_empty(), "{} rows marked wrong", wrong.len());
        assert!(history.rows.iter().any(|r| !r.unpushed));
    }
    // A stopped settling keeps nothing.
    assert!(matches!(
        repo.reopen()
            .unwrap()
            .settle_unpushed(&["0".repeat(40)], &AtomicBool::new(true)),
        Err(oxbow_core::Error::Cancelled)
    ));
}

#[test]
fn current_branch_only_shows_the_branch_its_upstream_and_the_trunk() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "1\n", "Root");
    fx.git(&["checkout", "-q", "-b", "topic"]);
    fx.commit("t.txt", "1\n", "Topic work");
    fx.git(&["checkout", "-q", "main"]);
    fx.commit("a.txt", "2\n", "Main work");
    fx.git(&["merge", "-q", "--no-edit", "topic"]);
    fx.git(&["checkout", "-q", "-b", "other", "main~1"]);
    fx.commit("o.txt", "1\n", "Other work");
    fx.git(&["checkout", "-q", "-b", "feature", "main"]);
    fx.commit("f.txt", "1\n", "Feature work");
    fx.write("f.txt", "2\n");

    let repo = Repo::open(fx.path()).unwrap();
    assert!(repo.history(&HistoryOptions::default()).unwrap().focus.is_none());
    let history = repo
        .history(&HistoryOptions {
            focus: true,
            ..Default::default()
        })
        .unwrap();
    let focus = history.focus.as_ref().unwrap();
    let shown: Vec<_> = focus.rows.iter().map(|&r| history.rows[r].summary.as_str()).collect();
    assert_eq!(
        shown,
        [
            "Uncommitted changes",
            "Feature work",
            "Merge branch 'topic'",
            "Main work",
            "Root"
        ]
    );
    assert_eq!(focus.graph.len(), focus.rows.len());
    // The feature line sits in column 0, the trunk beside it until the fork point.
    assert_eq!(focus.graph[1].column, 0);
    // The merged topic line is left out: it stops short instead of running on.
    let merge = &focus.graph[2];
    assert_eq!(merge.cuts.len(), 1);
    assert_eq!(merge.cuts[0].color, color_for_name("topic"));
    assert_ne!(merge.cuts[0].to, merge.column);
    assert!(merge.width >= merge.cuts[0].to);
    assert_eq!(merge.merge_colors, [color_for_name("topic")]);
    // The whole history keeps every commit.
    assert_eq!(history.rows.len(), 7);
    assert!(history.rows.iter().all(|r| r.graph.cuts.is_empty()));
}

#[test]
fn current_branch_only_follows_a_new_upstream_without_a_ref_moving() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "1\n", "Root");
    fx.git(&["checkout", "-q", "-b", "old"]);
    fx.commit("o.txt", "1\n", "Old upstream work");
    fx.git(&["checkout", "-q", "-b", "new", "main"]);
    fx.commit("n.txt", "1\n", "New upstream work");
    fx.git(&["checkout", "-q", "-b", "feature", "main"]);
    fx.commit("f.txt", "1\n", "Feature work");
    fx.git(&["remote", "add", "origin", "https://example.com/r.git"]);
    fx.git(&["update-ref", "refs/remotes/origin/old", "old"]);
    fx.git(&["update-ref", "refs/remotes/origin/new", "new"]);
    fx.git(&["branch", "-q", "-D", "old", "new"]);
    fx.git(&["branch", "-q", "--set-upstream-to=origin/old", "feature"]);

    let repo = Repo::open(fx.path()).unwrap();
    let options = HistoryOptions {
        focus: true,
        ..Default::default()
    };
    let mut cache = oxbow_core::HistoryCache::default();
    let shown = |h: &oxbow_core::History, rows: &[oxbow_core::HistoryRow]| -> Vec<String> {
        let focus = h.focus.as_ref().unwrap();
        focus.rows.iter().map(|&r| rows[r].summary.clone()).collect()
    };
    let first = repo.history_with(&options, &mut cache, None).unwrap();
    let rows = first.rows.clone();
    assert!(shown(&first, &rows).contains(&"Old upstream work".to_owned()));

    fx.git(&["branch", "-q", "--set-upstream-to=origin/new", "feature"]);
    let again = repo.history_with(&options, &mut cache, Some(&first.key)).unwrap();
    assert!(!again.same, "a new upstream makes a new focused graph");
    let now = shown(&again, &assemble(&rows, &again));
    assert!(now.contains(&"New upstream work".to_owned()), "{now:?}");
    assert!(!now.contains(&"Old upstream work".to_owned()), "{now:?}");
}

#[test]
fn a_failing_status_keeps_the_row_of_changes_as_unknown() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "one\n", "First");
    // A damaged index: `git status` can't read it, the commits still can be.
    std::fs::write(fx.path().join(".git/index"), "not an index").unwrap();
    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions::default())
        .unwrap();
    assert!(history.changes.is_none());
    assert!(
        history
            .problems
            .iter()
            .any(|p| p.part == oxbow_core::ReadPart::Changes && !p.error.is_empty())
    );
    // Without a .gitmodules there are no submodules, read or not: that part didn't fail.
    assert!(
        !history
            .problems
            .iter()
            .any(|p| p.part == oxbow_core::ReadPart::Submodules),
        "{:?}",
        history.problems
    );
    let row = &history.rows[0];
    assert!(row.worktree.as_ref().is_some_and(|w| w.unknown));
    assert_eq!(history.rows[1].summary, "First");
}

#[test]
fn a_clean_read_has_no_problems() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "one\n", "First");
    let history = Repo::open(fx.path())
        .unwrap()
        .history(&HistoryOptions::default())
        .unwrap();
    assert!(history.problems.is_empty());
    assert!(history.rows.iter().all(|r| r.worktree.is_none()));
}

#[test]
fn quiet_history_rechecks_the_confirmed_index_snapshot() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "base\n", "First");
    let repo = Repo::open(fx.path()).unwrap();
    let mut cache = oxbow_core::HistoryCache::default();
    let quiet = HistoryOptions {
        quiet: true,
        seen: Some(12),
        worktree_seen: Some(7),
        ..Default::default()
    };
    let clean = repo.history_with(&quiet, &mut cache, None).unwrap();
    let status = |h: &History| h.reads.iter().any(|c| c.starts_with("git status"));
    fx.write("a.txt", "edited\n");
    fx.git(&["add", "a.txt"]);
    let mut index = repo.working_changes(1, quiet.worktree_seen).unwrap();
    cache.after_index_write(Some(&index));
    let dirty = repo.history_with(&quiet, &mut cache, Some(&clean.key)).unwrap();
    assert!(status(&dirty));
    assert_eq!(dirty.rows[0].worktree.unwrap().staged, 1);

    // Every case starts with the same offered snapshot, not the previous test's refresh.
    let read = |index: &oxbow_core::history::WorkingChanges, options: &HistoryOptions| {
        let mut next = cache.clone();
        next.after_index_write(Some(index));
        repo.history_with(options, &mut next, Some(&dirty.key)).unwrap()
    };
    let stable = read(&index, &quiet);
    assert!(!status(&stable));
    assert!(std::sync::Arc::ptr_eq(stable.changes.as_ref().unwrap(), &index.changes));
    assert!(status(&read(
        &index,
        &HistoryOptions {
            quiet: false,
            ..quiet.clone()
        }
    )));
    assert!(status(&read(
        &index,
        &HistoryOptions {
            quiet: true,
            ..Default::default()
        }
    )));
    assert!(status(&read(&repo.working_changes(2, None).unwrap(), &quiet)));
    let mut invalid = index.clone();
    invalid.invalidate();
    assert!(status(&read(&invalid, &quiet)));

    fx.git(&["branch", "other"]);
    let refs = read(
        &index,
        &HistoryOptions {
            seen: Some(13),
            ..quiet.clone()
        },
    );
    assert!(!status(&refs) && !refs.unchanged);
    assert!(refs.refs.iter().any(|r| r.name == "other"));
    fx.git(&["symbolic-ref", "HEAD", "refs/heads/other"]);
    assert!(status(&read(&index, &quiet)));
    index = repo.working_changes(3, quiet.worktree_seen).unwrap();
    fx.git(&["commit", "--allow-empty", "--only", "-qm", "Next"]);
    assert!(status(&read(&index, &quiet)));

    index = repo.working_changes(4, quiet.worktree_seen).unwrap();
    fx.write("new.txt", "new\n");
    let more = read(
        &index,
        &HistoryOptions {
            worktree_seen: Some(8),
            ..quiet.clone()
        },
    );
    assert!(status(&more));
    assert_eq!(more.changes.unwrap().unstaged[0].path, "new.txt");
    fx.write("a.txt", "changed before the watch noticed\n");
    let edited = read(&index, &quiet);
    assert!(status(&edited));
    assert_eq!(edited.rows[0].worktree.unwrap().unstaged, 2);

    index = repo.working_changes(5, quiet.worktree_seen).unwrap();
    fx.git(&["add", "a.txt"]);
    let staged = read(&index, &quiet);
    assert!(status(&staged));
    assert_eq!(staged.rows[0].worktree.unwrap().unstaged, 1);

    fx.git(&["restore", "--staged", "--worktree", "a.txt"]);
    std::fs::remove_file(fx.path().join("new.txt")).unwrap();
    index = repo.working_changes(6, quiet.worktree_seen).unwrap();
    let back = read(&index, &quiet);
    assert!(status(&back));
    assert!(back.rows[0].worktree.is_none());
    fx.write("a.txt", "dirty again\n");
    index = repo.working_changes(7, quiet.worktree_seen).unwrap();
    std::fs::write(fx.path().join(".git/index"), "broken").unwrap();
    assert!(repo.working_changes(8, quiet.worktree_seen).is_err());
    let broken = read(&index, &quiet);
    assert!(status(&broken));
    assert!(broken.changes.is_none() && broken.rows[0].worktree.unwrap().unknown);
}

#[test]
fn a_quiet_refresh_with_nothing_changed_runs_no_git() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "1\n", "Root");
    fx.git(&["checkout", "-q", "-b", "feature"]);
    fx.commit("b.txt", "1\n", "On feature");
    fx.write("a.txt", "edited\n");
    let repo = Repo::open(fx.path()).unwrap();
    let mut cache = oxbow_core::HistoryCache::default();
    // `seen`: what the window's watch had noticed when each read began.
    let read = |cache: &mut oxbow_core::HistoryCache, seen: u64, quiet: bool, known: Option<&str>| {
        let options = HistoryOptions {
            seen: Some(seen),
            quiet,
            ..Default::default()
        };
        repo.history_with(&options, cache, known).unwrap()
    };
    let asked = |h: &History, what: &str| {
        h.reads
            .iter()
            .any(|r| r.contains(what) && !(what == "for-each-ref" && r.contains("%(objectname)%00%(symref)")))
    };

    let first = read(&mut cache, 1, false, None);
    assert!(asked(&first, "status") && asked(&first, "for-each-ref") && !asked(&first, "worktree list"));
    assert!(!first.unchanged);

    // The window came back to the front; the watch noticed nothing.
    let quiet = read(&mut cache, 1, true, Some(&first.key));
    support::quiet_reads(&fx, &quiet.reads);
    assert!(quiet.unchanged && quiet.same);
    assert_eq!(format!("{:?}", quiet.changes), format!("{:?}", first.changes));
    assert_eq!(quiet.worktrees, first.worktrees);

    // A reload after something done here asks for the changes again, not for what the refs
    // and settings still give.
    let after = read(&mut cache, 1, false, Some(&first.key));
    assert!(asked(&after, "status") && !asked(&after, "for-each-ref") && !asked(&after, "worktree list"));
    assert!(!after.unchanged);

    // The watch noticed an edit.
    fx.write("b.txt", "edited\n");
    let edited = read(&mut cache, 2, true, Some(&after.key));
    assert!(asked(&edited, "status") && !asked(&edited, "for-each-ref"));
    assert_eq!(edited.changes.as_ref().unwrap().unstaged.len(), 2);
    assert!(!edited.unchanged);

    // Staged outside, before the watch counted it: what is staged says so.
    fx.git(&["add", "b.txt"]);
    let staged = read(&mut cache, 2, true, Some(&edited.key));
    assert!(asked(&staged, "status"));
    assert_eq!(staged.changes.as_ref().unwrap().staged.len(), 1);

    // A new branch moves no file: the changes are taken again, the upstreams asked for.
    fx.git(&["branch", "other"]);
    let branched = read(&mut cache, 2, true, Some(&staged.key));
    assert!(!asked(&branched, "status") && asked(&branched, "for-each-ref") && !asked(&branched, "worktree list"));
    assert!(!branched.unchanged);
    assert!(read(&mut cache, 2, true, Some(&branched.key)).unchanged);

    // Another worktree, and later its folder gone.
    let other = fx.path().parent().unwrap().join("other-folder");
    fx.git(&["worktree", "add", "-q", other.to_str().unwrap(), "other"]);
    let added = read(&mut cache, 2, true, Some(&branched.key));
    assert!(asked(&added, "worktree list"));
    assert_eq!(added.worktrees.len(), 2);
    std::fs::remove_dir_all(&other).unwrap();
    let gone = read(&mut cache, 2, true, Some(&added.key));
    assert!(asked(&gone, "worktree list"));
    assert!(gone.worktrees[1].missing);

    // Without a watch of the files, the changes are always asked for.
    let unwatched = HistoryOptions {
        quiet: true,
        ..Default::default()
    };
    let blind = repo.history_with(&unwatched, &mut cache, Some(&gone.key)).unwrap();
    assert!(asked(&blind, "status") && !blind.unchanged);
}

#[test]
fn an_upstream_set_in_an_included_file_shows_once_the_file_changes() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "base\n", "base");
    fx.git(&["remote", "add", "origin", "/nonexistent/remote"]);
    fx.git(&["update-ref", "refs/remotes/origin/main", "HEAD"]);
    fx.git(&["update-ref", "refs/remotes/origin/other", "HEAD"]);
    fx.write(".git/upstreams.conf", "");
    fx.git(&["config", "include.path", "upstreams.conf"]);
    let repo = Repo::open(fx.path()).unwrap();
    let mut cache = oxbow_core::HistoryCache::default();
    let branch = |h: &History| h.tracking.as_ref().map(|t| t.branch.clone());
    let first = repo.history_with(&HistoryOptions::default(), &mut cache, None).unwrap();
    assert_eq!(branch(&first), None);

    // The included file was empty when the repository was opened.
    fx.write(
        ".git/upstreams.conf",
        "[branch \"main\"]\nremote = origin\nmerge = refs/heads/main\n",
    );
    let set = repo.history_with(&HistoryOptions::default(), &mut cache, None).unwrap();
    assert_eq!(branch(&set).as_deref(), Some("main"));

    // Changed again, refs where they were: a reload after the window comes back to the front
    // sees it as well.
    fx.write(
        ".git/upstreams.conf",
        "[branch \"main\"]\nremote = origin\nmerge = refs/heads/other\n",
    );
    let options = HistoryOptions {
        quiet: true,
        seen: Some(1),
        ..Default::default()
    };
    let quiet = repo.history_with(&options, &mut cache, Some(&set.key)).unwrap();
    assert_eq!(branch(&quiet).as_deref(), Some("other"));
    assert!(!quiet.unchanged);
}

#[test]
fn the_changes_come_with_the_history_before_their_lines_are_counted() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "1\n2\n3\n4\n5\n6\n7\n8\n", "Root");
    fx.write("a.txt", "1\nx\n3\n4\n5\n6\ny\n8\n");
    let repo = Repo::open(fx.path()).unwrap();
    let mut cache = oxbow_core::HistoryCache::default();
    let read = |cache: &mut oxbow_core::HistoryCache, quiet: bool| {
        let options = HistoryOptions {
            seen: Some(1),
            quiet,
            ..Default::default()
        };
        repo.history_with(&options, cache, None).unwrap()
    };
    let asked = |h: &History, what: &str| h.reads.iter().any(|r| r.contains(what));

    // Listed by `git status` alone: no `git diff --numstat` before the history is answered.
    let first = read(&mut cache, false);
    assert!(asked(&first, "status") && !asked(&first, "numstat"));
    let listed = first.changes.clone().unwrap();
    assert!(!listed.counted);
    assert_eq!(listed.unstaged[0].additions, 0);

    // Counted after, they are what the next quiet read gives while nothing changes.
    let mut counted = (*listed).clone();
    repo.count_lines(&mut counted).unwrap();
    assert!(counted.counted);
    assert_eq!((counted.unstaged[0].additions, counted.unstaged[0].deletions), (2, 2));
    let counted = std::sync::Arc::new(counted);
    cache.keep_counts(&counted, &first.changes_stamp, first.head.commit.as_deref());
    cache.keep_counts(&listed, &first.changes_stamp, first.head.commit.as_deref());
    let mut different_status = (*counted).clone();
    different_status.unstaged[0].status = oxbow_core::FileStatus::Deleted;
    cache.keep_counts(
        &std::sync::Arc::new(different_status),
        &first.changes_stamp,
        first.head.commit.as_deref(),
    );
    let quiet = read(&mut cache, true);
    support::quiet_reads(&fx, &quiet.reads);
    assert!(std::sync::Arc::ptr_eq(quiet.changes.as_ref().unwrap(), &counted));

    // The disk changed before the watcher reported it. Status and line counts need fresh data.
    fx.write("a.txt", "a different edit before the watcher runs\n");
    let edited = read(&mut cache, true);
    assert!(asked(&edited, "status"));
    assert!(!edited.may_keep_changes);
    assert!(!edited.changes.as_ref().unwrap().counted);
    assert_ne!(edited.changes_stamp, quiet.changes_stamp);
    std::fs::remove_file(fx.path().join("a.txt")).unwrap();
    let deleted = read(&mut cache, true);
    assert_eq!(
        deleted.changes.as_ref().unwrap().unstaged[0].status,
        oxbow_core::FileStatus::Deleted
    );
    fx.write("a.txt", "1\nx\n3\n4\n5\n6\ny\n8\n");

    // Staging a part of the file instead of another changes no file and no list: the stamp
    // still tells.
    let stage = |fx: &mut Fixture, text: &str| {
        fx.write("part.tmp", text);
        let id = fx.git(&["hash-object", "-w", "part.tmp"]);
        std::fs::remove_file(fx.path().join("part.tmp")).unwrap();
        fx.git(&["update-index", "--cacheinfo", &format!("100644,{},a.txt", id.trim())]);
    };
    stage(&mut fx, "1\nx\n3\n4\n5\n6\n7\n8\n");
    let one = read(&mut cache, false);
    stage(&mut fx, "1\n2\n3\n4\n5\n6\ny\n8\n");
    let other = read(&mut cache, false);
    assert_eq!(
        format!("{:?}", one.changes.as_ref().map(|c| (&c.staged, &c.unstaged))),
        format!("{:?}", other.changes.as_ref().map(|c| (&c.staged, &c.unstaged)))
    );
    assert_ne!(one.changes_stamp, other.changes_stamp);
}

#[test]
fn older_pages_go_on_from_where_the_last_page_stopped() {
    let mut fx = Fixture::new();
    for i in 0..4 {
        fx.commit("a.txt", &format!("{i}\n"), &format!("Main {i}"));
    }
    fx.git(&["checkout", "-q", "-b", "side"]);
    for i in 0..3 {
        fx.commit("b.txt", &format!("{i}\n"), &format!("Side {i}"));
    }
    fx.git(&["checkout", "-q", "main"]);
    fx.commit("a.txt", "4\n", "Main 4");
    fx.git(&["merge", "-q", "--no-ff", "-m", "Merge side", "side"]);
    // A commit dated before its parent: the walk can reach what comes after it twice.
    let parent = fx.git(&["rev-parse", "HEAD"]);
    let tree = fx.git(&["rev-parse", "HEAD^{tree}"]);
    fx.write(
        "skewed.txt",
        &format!(
            "tree {tree}\nparent {parent}\nauthor A <a@example.com> 1600000000 +0000\ncommitter A <a@example.com> 1600000000 +0000\n\nDated too early\n"
        ),
    );
    let skewed = fx.git(&["hash-object", "-t", "commit", "-w", "skewed.txt"]);
    std::fs::remove_file(fx.path().join("skewed.txt")).unwrap();
    fx.git(&["update-ref", "refs/heads/main", &skewed]);
    for i in 5..9 {
        fx.commit("a.txt", &format!("{i}\n"), &format!("Main {i}"));
    }
    let repo = Repo::open(fx.path()).unwrap();
    let rows = |h: &History| serde_json::to_value(&h.rows).unwrap();
    let mut cache = oxbow_core::HistoryCache::default();
    let page = |cache: &mut oxbow_core::HistoryCache, limit: usize| {
        let options = HistoryOptions {
            limit,
            ..Default::default()
        };
        let resumed = repo.history_with(&options, cache, None).unwrap();
        let fresh = repo.history(&options).unwrap();
        assert_eq!(rows(&resumed), rows(&fresh), "{limit} commits");
        assert_eq!(resumed.truncated, fresh.truncated);
        resumed
    };
    // Each page goes on from the commits the last one walked, and gives what a walk from the
    // start gives; back to fewer, the same.
    for limit in [3, 5, 8, 12, 100, 4] {
        page(&mut cache, limit);
    }
    let all = page(&mut cache, 100);
    assert_eq!(all.loaded, 14);
    assert!(all.rows.iter().any(|r| r.summary == "Dated too early"));

    // A new commit moves a tip: the walk starts again from the tips.
    fx.commit("a.txt", "new\n", "Newest");
    for limit in [2, 6, 100] {
        let h = page(&mut cache, limit);
        assert_eq!(h.rows[0].summary, "Newest");
    }
}

#[test]
fn older_pages_of_commits_made_in_the_same_second_come_as_one_walk_gives_them() {
    let mut fx = Fixture::new();
    // As a rebase writes them: every commit at the same time.
    let git = |fx: &Fixture, args: &[&str]| {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(fx.path())
            .env("GIT_AUTHOR_DATE", "1700000000 +0000")
            .env("GIT_COMMITTER_DATE", "1700000000 +0000")
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    };
    fx.commit("root.txt", "r\n", "Root");
    for b in 0..6 {
        git(&fx, &["checkout", "-q", "-B", &format!("b{b}"), "main"]);
        for i in 0..7 {
            fx.write(&format!("b{b}.txt"), &format!("{i}\n"));
            git(&fx, &["add", "-A"]);
            git(&fx, &["commit", "-q", "-m", &format!("b{b} {i}")]);
        }
        if b % 2 == 0 {
            git(&fx, &["checkout", "-q", "main"]);
            git(
                &fx,
                &["merge", "-q", "--no-ff", "-m", &format!("Merge b{b}"), &format!("b{b}")],
            );
        }
    }
    let repo = Repo::open(fx.path()).unwrap();
    let rows = |h: &History| h.rows.iter().map(|r| r.summary.clone()).collect::<Vec<_>>();
    let mut cache = oxbow_core::HistoryCache::default();
    for limit in [3, 7, 11, 19, 26, 33, 41, 100] {
        let options = HistoryOptions {
            limit,
            ..Default::default()
        };
        let resumed = repo.history_with(&options, &mut cache, None).unwrap();
        let fresh = repo.history(&options).unwrap();
        assert_eq!(rows(&resumed), rows(&fresh), "{limit} commits");
    }
}

#[test]
fn older_pages_of_a_shallow_clone_go_on_past_its_boundary() {
    let mut fx = Fixture::new();
    for i in 0..10 {
        fx.commit("a.txt", &format!("{i}\n"), &format!("Main {i}"));
    }
    fx.git(&["checkout", "-q", "-b", "feature", "HEAD~5"]);
    for i in 0..4 {
        fx.commit("b.txt", &format!("{i}\n"), &format!("Feature {i}"));
    }
    let dir = tempfile::tempdir().unwrap();
    let clone = dir.path().join("clone");
    let url = format!("file://{}", fx.path().display());
    let cloned = std::process::Command::new("git")
        .args(["clone", "-q", "--depth", "2", "--no-single-branch", &url])
        .arg(&clone)
        .status()
        .unwrap();
    assert!(cloned.success());
    let repo = Repo::open(&clone).unwrap();
    let rows = |h: &History| h.rows.iter().map(|r| r.summary.clone()).collect::<Vec<_>>();
    // Pages that stop right after a commit whose parents the clone doesn't have, too.
    for step in 1..4 {
        let mut cache = oxbow_core::HistoryCache::default();
        for limit in (step..10).step_by(step) {
            let options = HistoryOptions {
                limit,
                ..Default::default()
            };
            let resumed = repo.history_with(&options, &mut cache, None).unwrap();
            assert_eq!(
                rows(&resumed),
                rows(&repo.history(&options).unwrap()),
                "{limit} by {step}"
            );
        }
    }
}

#[test]
fn comparison_dates_include_tips_beyond_the_loaded_page() {
    let mut fx = Fixture::new();
    let old = fx.commit("a", "1", "Oldest");
    fx.git(&["branch", "aaa"]);
    fx.git(&["update-ref", "refs/remotes/origin/aaa", &old]);
    let new = fx.commit("a", "2", "Newest");
    fx.git(&["tag", "zzz", &new]);
    fx.git(&["tag", "-a", "aaa", "-m", "New tag on old commit", &old]);
    let expected = |fx: &mut Fixture, id: &str| fx.git(&["show", "-s", "--format=%ct", id]).parse::<i64>().unwrap();
    let old_time = expected(&mut fx, &old);
    let new_time = expected(&mut fx, &new);
    assert!(old_time < new_time);
    let repo = Repo::open(fx.path()).unwrap();
    let mut cache = oxbow_core::HistoryCache::default();
    let options = HistoryOptions {
        limit: 1,
        ..Default::default()
    };
    let first = repo.history_with(&options, &mut cache, None).unwrap();
    assert_eq!(first.rows.len(), 1);
    let again = repo.history_with(&options, &mut cache, Some(&first.key)).unwrap();
    assert!(again.same);
    for history in [&first, &again] {
        assert_eq!(history.refs.len(), 5);
        for r in &history.refs {
            assert_eq!(r.tip_time, Some(if r.target == old { old_time } else { new_time }));
        }
    }
    fx.git(&["update-ref", "refs/remotes/origin/aaa", &new]);
    let moved = repo.history_with(&options, &mut cache, None).unwrap();
    assert_eq!(
        moved.refs.iter().find(|r| r.name == "origin/aaa").unwrap().tip_time,
        Some(new_time)
    );
}

#[test]
fn raw_ref_target_keeps_symbolic_names_and_the_tag_object() {
    use oxbow_core::repo::RefTarget;
    let mut fx = Fixture::new();
    fx.commit("a", "content", "Root");
    fx.git(&["tag", "-a", "v1", "-m", "annotation"]);
    fx.git(&["symbolic-ref", "refs/heads/alias", "refs/heads/missing"]);
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.read_ref_target("refs/heads/missing").unwrap(), None);
    assert_eq!(
        repo.read_ref_target("refs/heads/alias").unwrap(),
        Some(RefTarget::Symbolic("refs/heads/missing".into()))
    );
    assert_eq!(
        repo.read_ref_target("refs/tags/v1").unwrap(),
        Some(RefTarget::Direct(fx.git(&["rev-parse", "refs/tags/v1"])))
    );
}

#[test]
fn quiet_git_reads_do_not_grow_with_the_number_of_branches() {
    let mut fx = Fixture::new();
    fx.commit("a", "initial", "Start");
    for i in 0..50 {
        fx.git(&["branch", &format!("topic-{i}")]);
    }
    let repo = Repo::open(fx.path()).unwrap();
    let mut cache = oxbow_core::HistoryCache::default();
    let options = HistoryOptions {
        quiet: true,
        seen: Some(1),
        ..Default::default()
    };
    let first = repo.history_with(&options, &mut cache, None).unwrap();
    let same = repo.history_with(&options, &mut cache, Some(&first.key)).unwrap();
    assert!(same.unchanged && same.same);
    support::quiet_reads(&fx, &same.reads);
}

#[test]
fn branch_conditions_follow_checkout_and_detached_history_skips_deleted_branches() {
    let mut fx = Fixture::new();
    fx.commit("a", "base", "Root");
    fx.git(&["config", "includeIf.onbranch:main.path", "on-main"]);
    fx.write(".git/on-main","[remote \"main-only\"]\n url = ../unused\n[oxbow]\n protectedBranches = topic\n productionBranch = refs/heads/topic\n");
    fx.git(&["config", "includeIf.gitdir/i:**/REPO/.GIT.path", "by-directory"]);
    fx.write(".git/by-directory", "[remote \"work\"]\n url = ../other\n");
    let repo = Repo::open(fx.path()).unwrap();
    let first = repo.history(&HistoryOptions::default()).unwrap();
    assert_eq!(first.protected, ["topic"]);
    assert_eq!(first.remotes, ["main-only", "work"]);
    assert_eq!(repo.remotes(), ["main-only", "work"]);
    assert_eq!(repo.production_setting().as_deref(), Some("refs/heads/topic"));
    let names = |repo: &Repo| {
        repo.all_fetch_targets()
            .into_iter()
            .map(|target| target.name().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(names(&repo), ["main-only", "work"]);
    fx.git(&["switch", "-c", "temp"]);
    let switched = repo.reopen().unwrap();
    assert_eq!(names(&switched), ["work"]);
    assert_eq!(switched.protected_branches(), ["main", "master"]);
    assert_eq!(switched.production_setting(), None);
    fx.git(&["switch", "main"]);
    let returned = switched.reopen().unwrap();
    assert_eq!(names(&returned), ["main-only", "work"]);
    assert_eq!(returned.protected_branches(), ["topic"]);
    assert_eq!(returned.production_setting().as_deref(), Some("refs/heads/topic"));
    fx.git(&["switch", "temp"]);
    fx.git(&["switch", "--detach", "HEAD"]);
    fx.git(&["branch", "-D", "temp"]);
    let detached = repo.reopen().unwrap().history(&HistoryOptions::default()).unwrap();
    assert_eq!(detached.remotes, ["work"]);
    assert_eq!(detached.previous_branch.as_deref(), Some("main"));
}

#[test]
fn cherry_pick_takes_precedence_over_a_broken_revert_head() {
    let mut fx = Fixture::new();
    let tip = fx.commit("a", "base", "Root");
    fx.git(&["update-ref", "CHERRY_PICK_HEAD", &tip]);
    fx.git(&["symbolic-ref", "REVERT_HEAD", "refs/heads/main"]);
    let repo = Repo::open(fx.path()).unwrap();
    let op = repo.operation().unwrap().unwrap();
    assert_eq!(op.kind, oxbow_core::OperationKind::CherryPick);
    let history = repo.history(&HistoryOptions::default()).unwrap();
    assert_eq!(history.operation.unwrap().kind, oxbow_core::OperationKind::CherryPick);
    assert!(!history.reads.iter().any(|r| r.contains("REVERT_HEAD")));
}

#[test]
fn dangling_operation_ref_is_not_an_idle_repository() {
    let mut fx = Fixture::new();
    fx.commit("a", "first", "Root");
    fx.git(&["symbolic-ref", "CHERRY_PICK_HEAD", "refs/heads/gone"]);
    let repo = Repo::open(fx.path()).unwrap();
    assert!(repo.operation().is_err());
    let history = repo.history(&HistoryOptions::default()).unwrap();
    assert!(
        history
            .problems
            .iter()
            .any(|p| p.part == oxbow_core::history::ReadPart::Operation)
    );
    assert!(!oxbow_core::overview::read(fx.path(), &false.into()).is_ok_and(|r| r.operation.is_none()));
}

#[cfg(unix)]
#[test]
fn gitdir_include_matches_a_physical_checkout_under_a_symlinked_home() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let real = dir.path().join("real");
    std::fs::create_dir_all(real.join("work")).unwrap();
    std::os::unix::fs::symlink(&real, &home).unwrap();
    std::fs::write(
        real.join(".gitconfig"),
        "[includeIf \"gitdir:~/work/\"]\n path = by-dir\n",
    )
    .unwrap();
    std::fs::write(real.join("by-dir"), "[remote \"work\"]\n url = ../local\n pushurl = https://github.com/team/physical.git\n[oxbow]\n protectedBranches = topic\n productionBranch = refs/heads/topic\n").unwrap();
    if !support::in_child(|child| {
        child
            .env("HOME", &home)
            .env("XDG_CONFIG_HOME", home.join(".config"))
            .env("TMPDIR", real.join("work").canonicalize().unwrap())
            .env_remove("GIT_CONFIG_GLOBAL");
    }) {
        return;
    }
    let mut fx = Fixture::new();
    fx.commit("a", "first", "Root");
    support::verify_setting(
        &mut std::process::Command::new("git"),
        fx.path(),
        "remote.work.url",
        "../local",
    )
    .unwrap();
    let repo = Repo::open(fx.path().canonicalize().unwrap()).unwrap();
    let mut cache = oxbow_core::HistoryCache::default();
    let options = HistoryOptions {
        seen: Some(1),
        quiet: true,
        ..Default::default()
    };
    let history = repo.history_with(&options, &mut cache, None).unwrap();
    let same = repo
        .reopen()
        .unwrap()
        .history_with(&options, &mut cache, Some(&history.key))
        .unwrap();
    support::quiet_reads(&fx, &same.reads);
    assert_eq!(history.remotes, ["work"]);
    assert_eq!(repo.remotes(), ["work"]);
    assert_eq!(repo.github_repo().unwrap().name, "physical");
    assert_eq!(repo.all_fetch_targets()[0].name(), "work");
    assert_eq!(repo.production_setting().as_deref(), Some("refs/heads/topic"));
    assert_eq!(history.protected, ["topic"]);
}
