mod support;

use oxbow_core::WorkingScope::{AllChanges, StagedOnly};
use oxbow_core::{CompareMode, Repo};
use support::Fixture;

fn with_remote() -> Fixture {
    let mut fx = Fixture::new();
    fx.commit("root", "1", "Root");
    fx.git(&["remote", "add", "origin", "."]);
    fx.git(&["update-ref", "refs/remotes/origin/stable", "HEAD"]);
    fx.git(&["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/stable"]);
    fx.git(&["switch", "-qc", "payments"]);
    fx.commit("pay", "1", "Payment");
    fx.git(&["update-ref", "refs/remotes/origin/team/payments", "HEAD"]);
    fx.git(&["branch", "--set-upstream-to=origin/team/payments", "payments"]);
    fx.git(&["tag", "payments", "HEAD~1"]);
    fx
}

#[test]
fn comparison_base_uses_the_first_checkout_and_caches_the_parents_upstream_only_in_the_app() {
    let mut fx = with_remote();
    fx.git(&["switch", "-qc", "fix/a.b-more"]);
    fx.git(&["switch", "-q", "main"]);
    fx.git(&["switch", "-qc", "fix/aXb"]);
    fx.git(&["switch", "-q", "payments"]);
    fx.git(&["switch", "-qc", "fix/a.b"]);
    fx.commit("receipt", "1", "Receipt");
    fx.git(&["switch", "-q", "main"]);
    fx.git(&["switch", "-q", "fix/a.b"]);
    let key = "branch.fix/a.b.vscode-merge-base";
    let repo = Repo::open(fx.path()).unwrap();
    let history = repo.history(&Default::default()).unwrap();
    assert_eq!(
        history.comparison_base.as_deref(),
        Some("refs/remotes/origin/team/payments")
    );
    assert_eq!(history.trunk.as_deref(), Some("main"));
    assert_eq!(repo.config_value(key), None);
    repo.remember_comparison_base(&history);
    assert_eq!(repo.config_value(key).as_deref(), Some("origin/team/payments"));
    fx.git(&["config", key, "origin/stable"]);
    repo.remember_comparison_base(&history);
    let history = repo.history(&Default::default()).unwrap();
    assert_eq!(history.comparison_base.as_deref(), Some("refs/remotes/origin/stable"));
    fx.git(&["config", key, "origin/gone"]);
    assert_eq!(
        repo.history(&Default::default()).unwrap().comparison_base.as_deref(),
        Some("refs/remotes/origin/team/payments")
    );
}

#[test]
fn comparison_base_preserves_the_exact_branch_subsection() {
    let mut fx = with_remote();
    fx.git(&["switch", "-qc", "Fix/UI.v2"]);
    fx.git(&["config", "branch.Fix/UI.v2.vscode-merge-base", "origin/stable"]);
    fx.git(&["config", "branch.fix/ui.v2.vscode-merge-base", "origin/team/payments"]);
    let repo = Repo::open(fx.path()).unwrap();
    let history = repo.history(&Default::default()).unwrap();
    assert_eq!(history.comparison_base.as_deref(), Some("refs/remotes/origin/stable"));
    assert!(!history.reads.iter().any(|cmd| cmd.contains("vscode-merge-base")));
}

#[test]
fn comparison_base_survives_expired_logs_and_never_writes_in_restricted_mode() {
    let mut fx = with_remote();
    fx.git(&["switch", "-qc", "topic"]);
    fx.git(&["reflog", "expire", "--expire=all", "--all"]);
    let repo = Repo::open(fx.path()).unwrap();
    let history = repo.history(&Default::default()).unwrap();
    assert_eq!(history.comparison_base.as_deref(), Some("refs/remotes/origin/stable"));
    oxbow_core::trust::restrict(repo.workdir(), &[]).unwrap();
    repo.remember_comparison_base(&history);
    oxbow_core::trust::lift(repo.workdir());
    assert_eq!(repo.config_value("branch.topic.vscode-merge-base"), None);
    fx.git(&["config", "branch.topic.vscode-merge-base", "origin/team/payments"]);
    let history = repo.history(&Default::default()).unwrap();
    assert_eq!(
        history.comparison_base.as_deref(),
        Some("refs/remotes/origin/team/payments")
    );
}

#[test]
fn comparison_base_accepts_explicit_remote_and_local_sources_and_rejects_a_cached_local_branch() {
    let mut fx = with_remote();
    for (branch, source) in [
        ("local", "refs/heads/payments"),
        ("remote", "refs/remotes/origin/team/payments"),
    ] {
        fx.git(&["switch", "--no-track", "-qc", branch, source]);
        fx.git(&["config", &format!("branch.{branch}.vscode-merge-base"), "main"]);
        let repo = Repo::open(fx.path()).unwrap();
        let history = repo.history(&Default::default()).unwrap();
        assert_eq!(
            history.comparison_base.as_deref(),
            Some("refs/remotes/origin/team/payments")
        );
    }
}

#[test]
fn comparison_base_notices_remote_head_appearing_without_a_branch_moving() {
    let mut fx = with_remote();
    fx.git(&["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
    fx.git(&["switch", "-q", "main"]);
    let repo = Repo::open(fx.path()).unwrap();
    let mut cache = oxbow_core::HistoryCache::default();
    let read = |cache: &mut _, seen| {
        let options = oxbow_core::HistoryOptions {
            quiet: true,
            seen: Some(seen),
            ..Default::default()
        };
        repo.history_with(&options, cache, None).unwrap()
    };
    assert!(read(&mut cache, 1).comparison_base.is_none());
    fx.git(&["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/stable"]);
    let updated = read(&mut cache, 2);
    assert_eq!(updated.comparison_base.as_deref(), Some("refs/remotes/origin/stable"));
    let same = read(&mut cache, 2);
    assert_eq!(same.comparison_base, updated.comparison_base);
    if fx.path().join(".git/reftable").is_dir() {
        let (fetch, rest) = same.reads.split_last().unwrap();
        assert!(fetch.starts_with("git log -g --remotes "), "{fetch}");
        support::quiet_reads(&fx, rest);
    } else {
        assert!(same.reads.is_empty());
    }
}

#[test]
fn comparison_base_does_not_replace_a_new_remote_selected_after_the_read() {
    let mut fx = with_remote();
    fx.git(&["switch", "-qc", "topic"]);
    let repo = Repo::open(fx.path()).unwrap();
    let history = repo.history(&Default::default()).unwrap();
    let key = "branch.topic.vscode-merge-base";
    fx.git(&["update-ref", "refs/remotes/origin/new", "HEAD"]);
    fx.git(&["config", key, "origin/new"]);
    repo.remember_comparison_base(&history);
    assert_eq!(repo.config_value(key).as_deref(), Some("origin/new"));
}

#[test]
fn comparison_base_falls_back_to_remote_head_only_and_skips_detached_head() {
    let mut fx = with_remote();
    fx.git(&["switch", "-qc", "unpublished"]);
    fx.git(&["switch", "-qc", "child"]);
    let repo = Repo::open(fx.path()).unwrap();
    let history = repo.history(&Default::default()).unwrap();
    assert_eq!(history.comparison_base.as_deref(), Some("refs/remotes/origin/stable"));
    fx.git(&["switch", "--detach", "-q"]);
    repo.remember_comparison_base(&history);
    assert_eq!(repo.config_value("branch.child.vscode-merge-base"), None);
    assert!(repo.history(&Default::default()).unwrap().comparison_base.is_none());
    fx.git(&["switch", "-q", "child"]);
    fx.git(&["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
    assert!(repo.history(&Default::default()).unwrap().comparison_base.is_none());
}

/// main and feature split at `base`; each has its own commits after that.
fn diverged() -> (Fixture, String, String, String) {
    diverged_in(Fixture::new())
}

fn diverged_in(mut fx: Fixture) -> (Fixture, String, String, String) {
    let base = fx.commit("shared.txt", "one\n", "Base");
    fx.git(&["switch", "-q", "-c", "feature"]);
    fx.commit("feature.txt", "new\n", "Add feature");
    let feature = fx.commit("shared.txt", "one\nfeature\n", "Extend shared");
    fx.git(&["switch", "-q", "main"]);
    let main = fx.commit("main.txt", "fix\n", "Fix on main");
    (fx, base, main, feature)
}

#[test]
fn since_split_shows_only_what_the_branch_changed() {
    let (fx, base, main, feature) = diverged();
    let repo = Repo::open(fx.path()).unwrap();
    let c = repo.compare("main", "feature", CompareMode::Split).unwrap();
    assert_eq!(c.merge_base.as_ref().map(|m| m.id.as_str()), Some(base.as_str()));
    assert_eq!((c.ahead_count, c.behind_count), (2, 1));
    assert_eq!(c.ahead[0].id, feature);
    assert_eq!(c.ahead[0].summary, "Extend shared");
    assert_eq!(c.behind[0].id, main);
    assert_eq!(c.from, base);
    let files: Vec<_> = c.files.iter().map(|f| f.file.path.as_str()).collect();
    assert_eq!(files, ["feature.txt", "shared.txt"]);
    assert_eq!(c.files[1].last.as_deref(), Some(feature.as_str()));
    assert_eq!(c.command, "git diff main...feature");
}

#[test]
fn tip_to_tip_also_shows_the_base_side_undone() {
    let (fx, _, main, feature) = diverged();
    let repo = Repo::open(fx.path()).unwrap();
    let c = repo.compare("main", "feature", CompareMode::Tips).unwrap();
    assert_eq!(c.from, main);
    let files: Vec<_> = c.files.iter().map(|f| (f.file.path.as_str(), f.only_base)).collect();
    assert_eq!(
        files,
        [("feature.txt", false), ("main.txt", true), ("shared.txt", false)]
    );
    assert_eq!(c.files[1].last.as_deref(), Some(main.as_str()));
    assert_eq!(c.command, "git diff main..feature");
    let diffs = repo
        .tree_diff(&c.from, &feature, Some("main.txt"), oxbow_core::DiffContext::Compact)
        .unwrap();
    assert_eq!(diffs[0].file.deletions, 1);
}

#[test]
fn tip_to_tip_tracks_the_rename_on_either_side_even_after_an_edit() {
    let mut fx = Fixture::new();
    let text = "a stable line\nanother stable line\n";
    let original = fx.commit("original.txt", text, "Original file");
    let edited = fx.commit("original.txt", &format!("{text}edit\n"), "Edit before rename");
    fx.git(&["mv", "original.txt", "moved.txt"]);
    fx.git(&["commit", "-qm", "Rename file"]);
    let renamed = fx.git(&["rev-parse", "HEAD"]);
    let repo = Repo::open(fx.path()).unwrap();

    for before in [&original, &edited] {
        for (base, target, reverse) in [(before, &renamed, false), (&renamed, before, true)] {
            let c = repo.compare(base, target, CompareMode::Tips).unwrap();
            assert_eq!(c.files.len(), 1);
            let change = &c.files[0];
            assert_eq!(change.file.status, oxbow_core::FileStatus::Renamed);
            assert_eq!(change.last.as_deref(), Some(renamed.as_str()));
            assert_eq!(change.only_base, reverse);
        }
    }
}

#[test]
fn unrelated_histories_compare_tips() {
    let mut fx = Fixture::new();
    let main = fx.commit("main.txt", "main\n", "Main root");
    fx.git(&["switch", "-q", "--orphan", "other"]);
    let other = fx.commit("other.txt", "other\n", "Other root");
    let repo = Repo::open(fx.path()).unwrap();

    let c = repo.compare("main", "other", CompareMode::Split).unwrap();
    assert_eq!(c.mode, CompareMode::Tips);
    assert!(c.merge_base.is_none());
    assert_eq!((&c.from, &c.target_id), (&main, &other));
    assert_eq!(c.command, "git diff main..other");
    let files: Vec<_> = c.files.iter().map(|f| (f.file.path.as_str(), f.only_base)).collect();
    assert_eq!(files, [("main.txt", true), ("other.txt", false)]);
}

#[test]
fn unknown_names_are_errors() {
    let (fx, ..) = diverged();
    let repo = Repo::open(fx.path()).unwrap();
    assert!(repo.compare("main", "--output=x", CompareMode::Split).is_err());
    assert!(repo.compare("main", "nope", CompareMode::Split).is_err());
}

#[test]
fn pages_and_counts_add_up_to_the_whole_diff() {
    use std::sync::atomic::AtomicBool;
    let (fx, _, _, feature) = diverged();
    let repo = Repo::open(fx.path()).unwrap();
    let c = repo.compare("main", "feature", CompareMode::Tips).unwrap();
    // The list comes at once, its counts later.
    assert!(c.files.iter().all(|f| f.file.additions == 0 && f.file.deletions == 0));
    let never = AtomicBool::new(false);
    let counted = repo.tree_files_with(&c.from, &feature, Some(0), &never).unwrap();
    assert_eq!(counted.len(), c.files.len());
    assert!(counted.iter().any(|f| f.additions + f.deletions > 0));
    let skipped = repo.tree_files_with(&c.from, &feature, Some(1), &never).unwrap();
    assert_eq!((skipped[0].additions, skipped[0].deletions), (0, 0));
    assert_eq!(
        skipped[1..].iter().map(|f| f.additions).collect::<Vec<_>>(),
        counted[1..].iter().map(|f| f.additions).collect::<Vec<_>>()
    );

    let whole = repo
        .tree_diff(&c.from, &feature, None, oxbow_core::DiffContext::Compact)
        .unwrap();
    let mut paged = Vec::new();
    let mut at = Some(0);
    while let Some(from) = at {
        // A budget of one line still brings a file per page.
        let page = repo
            .tree_diff_page(&c.from, &feature, from, 1, oxbow_core::DiffContext::Compact, &never)
            .unwrap();
        assert_eq!(page.files, whole.len());
        assert_eq!(page.diffs.len(), 1);
        paged.extend(page.diffs);
        at = page.next;
    }
    assert_eq!(
        serde_json::to_value(&paged).unwrap(),
        serde_json::to_value(&whole).unwrap()
    );
    assert!(matches!(
        repo.tree_diff_page(
            &c.from,
            &feature,
            0,
            1,
            oxbow_core::DiffContext::Compact,
            &AtomicBool::new(true)
        ),
        Err(oxbow_core::Error::Cancelled)
    ));
}

#[test]
fn a_file_with_a_tab_or_a_quote_in_its_name_knows_its_last_commit() {
    let (mut fx, _, _, _) = diverged();
    fx.git(&["switch", "-q", "feature"]);
    let tab = fx.commit("tab\there \"q\".txt", "x\n", "Add an odd name");
    let repo = Repo::open(fx.path()).unwrap();
    let c = repo.compare("main", "feature", CompareMode::Split).unwrap();
    let file = c.files.iter().find(|f| f.file.path.starts_with("tab")).unwrap();
    assert_eq!(file.last.as_deref(), Some(tab.as_str()));
}

#[test]
fn a_file_changed_before_the_newest_500_commits_keeps_its_commit() {
    let mut fx = Fixture::new();
    fx.commit("shared.txt", "one\n", "Base");
    fx.git(&["switch", "-q", "-c", "feature"]);
    let old = fx.commit("shared.txt", "one\nfeature\n", "Extend shared");
    // 501 more commits on top, in one go.
    let mut stream = String::new();
    for i in 0..501 {
        let message = format!("Step {i}");
        stream += &format!(
            "commit refs/heads/feature\ncommitter Alexander <alexander@example.com> {} +0000\ndata {}\n{message}\n",
            1_800_000_000 + i,
            message.len()
        );
        if i == 0 {
            stream += &format!("from {old}\n");
        }
    }
    let mut import = std::process::Command::new("git")
        .args(["fast-import", "--quiet"])
        .current_dir(fx.path())
        .stdin(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    std::io::Write::write_all(&mut import.stdin.take().unwrap(), stream.as_bytes()).unwrap();
    assert!(import.wait().unwrap().success());
    fx.git(&["checkout", "-q", "-f", "feature"]);
    fx.git(&["switch", "-q", "main"]);
    fx.commit("shared.txt", "one\nmain\n", "Change shared on main");
    let repo = Repo::open(fx.path()).unwrap();
    for mode in [CompareMode::Split, CompareMode::Tips] {
        let c = repo.compare("main", "feature", mode).unwrap();
        assert_eq!(c.ahead_count, 502);
        let shared = c.files.iter().find(|f| f.file.path == "shared.txt").unwrap();
        assert_eq!(shared.last.as_deref(), Some(old.as_str()));
        assert!(!shared.only_base);
    }
}

#[test]
fn qualified_refs_compare_the_selected_branch_remote_or_tag() {
    let (mut fx, base, main, feature) = diverged();
    fx.git(&["branch", "origin/feature", &main]);
    fx.git(&["update-ref", "refs/remotes/origin/feature", &feature]);
    fx.git(&["tag", "-a", "-m", "Tag with the same name", "origin/feature", &base]);
    let repo = Repo::open(fx.path()).unwrap();

    let local = "refs/heads/origin/feature";
    let remote = "refs/remotes/origin/feature";
    let tag = "refs/tags/origin/feature";
    let forward = repo.compare(local, tag, CompareMode::Tips).unwrap();
    assert_eq!((&forward.base_id, &forward.target_id), (&main, &base));
    assert_eq!((forward.ahead_count, forward.behind_count), (0, 1));
    assert_eq!(forward.command, format!("git diff {local}..{tag}"));

    let swapped = repo.compare(tag, local, CompareMode::Split).unwrap();
    assert_eq!((&swapped.base_id, &swapped.target_id), (&base, &main));
    assert_eq!((swapped.ahead_count, swapped.behind_count), (1, 0));
    assert_eq!(swapped.command, format!("git diff {tag}...{local}"));

    let tracked = repo.compare(&main[..7], remote, CompareMode::Tips).unwrap();
    assert_eq!((&tracked.base_id, &tracked.target_id), (&main, &feature));

    // A deleted branch must not fall back to a tag whose name looks like its full ref.
    fx.git(&["tag", local, &base]);
    fx.git(&["branch", "-D", "origin/feature"]);
    assert!(repo.compare(local, tag, CompareMode::Tips).is_err());
}

#[test]
fn bare_hex_compares_only_commit_ids_even_when_refs_match() {
    let (mut fx, base, main, feature) = diverged();
    let prefix = &feature[..9];
    let missing = "cafedecafbadc0de";
    for name in [prefix, missing] {
        fx.git(&["branch", name, &main]);
        fx.git(&["tag", name, &base]);
    }
    let blob = fx.git(&["rev-parse", "HEAD:main.txt"]);
    let repo = Repo::open(fx.path()).unwrap();

    for sha in [prefix, &prefix.to_ascii_uppercase(), &feature] {
        let c = repo.compare(&main, sha, CompareMode::Tips).unwrap();
        assert_eq!(c.target_id, feature);
        assert_eq!(c.command, format!("git diff {main}..{feature}"));
    }
    for (reference, expected) in [("refs/heads", &main), ("refs/tags", &base)] {
        let c = repo
            .compare("HEAD", &format!("{reference}/{missing}"), CompareMode::Tips)
            .unwrap();
        assert_eq!(&c.target_id, expected);
    }
    assert!(repo.compare("HEAD", missing, CompareMode::Tips).is_err());
    assert!(repo.compare("HEAD", &blob, CompareMode::Tips).is_err());
}

#[test]
fn annotated_tag_object_id_compares_its_commit() {
    let (mut fx, _, main, feature) = diverged();
    fx.git(&["tag", "-a", "-m", "Release", "release", &feature]);
    let tag_id = fx.git(&["rev-parse", "refs/tags/release"]);
    assert_ne!(tag_id, feature);
    let repo = Repo::open(fx.path()).unwrap();

    let c = repo.compare(&main, &tag_id, CompareMode::Tips).unwrap();
    assert_eq!(c.target_id, feature);
    assert_eq!(c.command, format!("git diff {main}..{feature}"));
}

#[test]
fn abbreviated_commit_id_ignores_a_colliding_blob() {
    let (mut fx, _, main, feature) = diverged_in(Fixture::legacy_ids());
    let prefix = &feature[..4];
    // This blob shares the first four hex digits of the fixture's feature tip.
    fx.write("collision.txt", "compare collision 71025\n");
    let blob = fx.git(&["hash-object", "-w", "collision.txt"]);
    assert!(blob.starts_with(prefix));
    let repo = Repo::open(fx.path()).unwrap();

    let c = repo.compare(&main, prefix, CompareMode::Tips).unwrap();
    assert_eq!(c.target_id, feature);
}

#[test]
fn working_copy_comparison_reports_git_clean_snapshot_endings() {
    use oxbow_core::{
        DiffContext, Side,
        commit::LineEnding::{Crlf, Lf},
    };

    let mut fx = Fixture::new();
    fx.write(".gitattributes", "*.txt text eol=crlf\n");
    let id = fx.commit("a.txt", "one\n", "Root");
    fx.write("a.txt", "two\r\n");
    let repo = Repo::open(fx.path()).unwrap();
    let comparison = repo.compare_with_working_copy(&id, "a.txt").unwrap();
    fx.write("a.txt", "three\r\n");
    let diff = repo
        .tree_diff(
            &comparison.base_id,
            &comparison.target_id,
            Some("a.txt"),
            DiffContext::Compact,
        )
        .unwrap();
    assert_eq!(diff[0].line_endings, Some([Some(Lf), Some(Lf)]));
    assert!(
        diff[0]
            .hunks
            .iter()
            .flat_map(|h| &h.lines)
            .any(|line| line.text == "two")
    );
    assert_eq!(
        repo.working_diff("a.txt", Side::Unstaged, false).unwrap().line_endings,
        Some([Some(Lf), Some(Crlf)])
    );
}

#[test]
fn deleted_full_ref_is_not_reinterpreted() {
    let mut fx = with_remote();
    fx.git(&["tag", "-a", "aabb", "-m", "annotated"]);
    fx.git(&["branch", "aabb", "main"]);
    let repo = Repo::open(fx.path()).unwrap();
    let compare = |base| repo.compare_working_tree(base, StagedOnly);
    let id = fx.git(&["rev-parse", "HEAD"]);
    assert_eq!(compare("refs/tags/aabb").unwrap().comparison.base_id, id);
    assert_eq!(compare(&id[..10]).unwrap().comparison.base_id, id);
    assert_ne!(compare("refs/heads/aabb").unwrap().comparison.base_id, id);
    fx.git(&["branch", "-D", "aabb"]);
    fx.git(&["tag", "refs/heads/aabb"]);
    for bad in ["refs/heads/aabb", "refs/tags/aabb~1", "HEAD", "main", "refs/stash"] {
        assert!(compare(bad).is_err(), "{bad}");
    }
}

#[test]
fn working_scopes_use_checkout_index() {
    let mut fx = Fixture::new();
    fx.write("revert", "0");
    fx.write("rename", "rename");
    fx.write("deleted", "old");
    let base = fx.commit("value", "0", "Base");
    fx.commit("value", "1", "Head");
    let repo = Repo::open(fx.path()).unwrap();
    let expected = fx.git(&["rev-parse", "HEAD^{tree}"]);
    for scope in [AllChanges, StagedOnly] {
        let c = repo.compare_working_tree(&base, scope).unwrap().comparison;
        assert_eq!(c.target_id, expected);
        assert_eq!(c.files.len(), 1);
    }
    fx.write("value", "2");
    fx.write("revert", "staged");
    fx.git(&["add", "-u"]);
    fx.git(&["mv", "rename", "new"]);
    fx.git(&["rm", "deleted"]);
    let staged = fx.git(&["write-tree"]);
    fx.write("deleted", "recreated");
    fx.write("value", "3");
    fx.write("revert", "0");
    fx.write("untracked", "skip");
    let cached = repo.compare_working_tree(&base, StagedOnly).unwrap();
    assert_eq!(cached.comparison.target_id, staged);
    assert_eq!(cached.comparison.command, format!("git diff --cached {base} --"));
    let c = repo.compare_working_tree(&base, AllChanges).unwrap().comparison;
    assert_eq!(c.command, format!("git diff {base} --"));
    assert_eq!(c.from, base);
    assert_eq!(c.files.len(), 3);
    assert!(c.files.iter().any(|f| f.file.old_path.as_deref() == Some("rename")));
    assert!(c.files.iter().all(|f| f.last.is_none()));
    fx.git(&["add", "-u"]);
    assert_eq!(c.target_id, fx.git(&["write-tree"]));
}

#[test]
fn working_snapshot_is_private() {
    let mut fx = Fixture::new();
    let base = fx.commit("file", "base", "Base");
    fx.write("file", "staged");
    fx.git(&["add", "-u"]);
    fx.git(&["update-index", "--split-index"]);
    fx.write("file", "disk");
    let repo = Repo::open(fx.path()).unwrap();
    let state = |fx: &mut Fixture| {
        let mut files: Vec<_> = std::fs::read_dir(fx.path().join(".git"))
            .unwrap()
            .flatten()
            .filter(|f| f.file_name().to_string_lossy().contains("index"))
            .map(|f| {
                (
                    f.file_name(),
                    f.metadata().unwrap().modified().unwrap(),
                    std::fs::read(f.path()).unwrap(),
                )
            })
            .collect();
        files.sort();
        (
            files,
            fx.git(&["show-ref"]),
            fx.git(&["reflog", "--all"]),
            fx.git(&["count-objects", "-v"]),
            std::fs::read(fx.path().join("file")).unwrap(),
        )
    };
    let status = fx.git(&["--no-optional-locks", "status", "--short"]);
    let before = state(&mut fx);
    let all = repo.compare_working_tree(&base, AllChanges).unwrap();
    let staged = repo.compare_working_tree(&base, StagedOnly).unwrap();
    assert_ne!(all.comparison.target_id, staged.comparison.target_id);
    assert_eq!(before, state(&mut fx));
    assert_eq!(status, fx.git(&["--no-optional-locks", "status", "--short"]));
}

#[test]
fn working_conflicts_exclude_only_unresolved_index_paths() {
    let mut fx = Fixture::new();
    let path = if cfg!(windows) {
        "file [1].txt"
    } else {
        "tab\tfile\n*.txt"
    };
    let base = fx.commit(path, "base", "Base");
    let old = fx.git(&["rev-parse", &format!("HEAD:{path}")]);
    fx.write(path, "theirs");
    let new = fx.git(&["hash-object", "-w", "--", path]);
    let repo = Repo::open(fx.path()).unwrap();
    let entries = [
        format!("0 {old}\t{path}"),
        format!("100644 {old} 1\t{path}"),
        format!("100644 {new} 3\t{path}"),
        format!("100644 {old} 2\tadded"),
        format!("100644 {new} 3\tadded"),
        String::new(),
    ]
    .join("\0");
    repo.run_with_input(
        &oxbow_core::cli::GitCommand::new(["update-index", "-z", "--index-info"]),
        Some(entries.as_bytes()),
    )
    .unwrap();
    fx.write(path, "<<<<<<< ours\n=======\n>>>>>>> theirs\n");
    fx.write("added", "both");
    let staged = || repo.compare_working_tree(&base, StagedOnly).unwrap();
    let c = staged();
    assert_eq!(c.unmerged_paths, ["added", path]);
    assert!(c.comparison.files.is_empty());
    assert!(c.comparison.command.is_empty());
    let disk = repo.compare_working_tree(&base, AllChanges).unwrap();
    assert!(disk.unmerged_paths.is_empty());
    assert_eq!(disk.comparison.files.len(), 2);
    fx.write(path, "resolved");
    assert_eq!(staged().unmerged_paths.len(), 2);
    fx.git(&["add", "-u"]);
    assert!(staged().unmerged_paths.is_empty());
}

#[test]
fn working_readers_share_one_snapshot() {
    use oxbow_core::DiffContext;
    use std::sync::atomic::AtomicBool;

    let mut fx = Fixture::new();
    fx.write("text", "base");
    let base = fx.commit("binary", "base", "Base");
    let repo = Repo::open(fx.path()).unwrap();
    let mut owners = Vec::new();
    for n in 0..6 {
        std::fs::write(fx.path().join("binary"), [0, n, 255]).unwrap();
        fx.write("text", &format!("content {n}"));
        owners.push(repo.compare_working_tree(&base, AllChanges).unwrap().comparison);
    }
    fx.git(&["add", "-u"]);
    let repo = repo.reopen().unwrap();
    let cancel = AtomicBool::new(false);
    let to = &owners[0].target_id;
    assert_eq!(repo.tree_files_with(&base, to, Some(0), &cancel).unwrap().len(), 2);
    let page = repo
        .tree_diff_page(&base, to, 0, 100, DiffContext::Compact, &cancel)
        .unwrap();
    let binary = page.diffs[0].new.as_ref().unwrap();
    assert_eq!(repo.source_size(binary), Some(3));
    assert_eq!(repo.read_source(binary).unwrap(), [0, 0, 255]);
    let diff = repo.tree_diff(&base, to, Some("text"), DiffContext::Compact).unwrap();
    let text = diff[0].new.as_ref().unwrap();
    assert_eq!(repo.read_lines(text, 1, 1).unwrap().lines[0].text, "content 0");
    repo.filtered_diff(
        [diff[0].old.clone().unwrap(), text.clone()],
        Default::default(),
        &cancel,
    )
    .unwrap();
    drop(owners);
    assert!(repo.read_source(binary).is_err());
}

#[test]
fn working_snapshot_honours_sparse_files_and_index_flags() {
    let mut fx = Fixture::new();
    fx.write("outside/tracked", "base");
    fx.write("inside/unchanged", "base");
    let base = fx.commit("inside/skip", "base", "Base");
    fx.git(&["sparse-checkout", "set", "--sparse-index", "inside"]);
    fx.git(&["update-index", "--assume-unchanged", "inside/unchanged"]);
    fx.git(&["update-index", "--skip-worktree", "inside/skip"]);
    fx.write("inside/unchanged", "disk");
    fx.write("inside/skip", "disk");
    fx.write("inside/intent", "new");
    fx.git(&["add", "-N", "inside/intent"]);
    let repo = Repo::open(fx.path()).unwrap();
    let c = repo.compare_working_tree(&base, StagedOnly).unwrap();
    assert!(c.comparison.files.is_empty());
    let c = repo.compare_working_tree(&base, AllChanges).unwrap();
    let paths = c
        .comparison
        .files
        .iter()
        .map(|f| f.file.path.as_str())
        .collect::<Vec<_>>();
    assert_eq!(paths, ["inside/intent", "inside/skip", "inside/unchanged"]);
}

#[test]
fn working_snapshot_does_not_run_external_helpers() {
    let mut fx = Fixture::new();
    fx.write(".gitattributes", "tracked filter=custom\n");
    let base = fx.commit("tracked", "base", "Base");
    fx.write("tracked", "working");
    fx.git(&["config", "filter.custom.clean", "touch marker; cat"]);
    fx.git(&["config", "core.fsmonitor", "touch marker;"]);
    let repo = Repo::open(fx.path()).unwrap();
    assert!(
        repo.compare_working_tree(&base, StagedOnly)
            .unwrap()
            .comparison
            .files
            .is_empty()
    );
    let error = repo.compare_working_tree(&base, AllChanges).unwrap_err();
    assert!(error.to_string().contains("external Git filter"), "{error}");
    assert!(!fx.path().join("marker").exists());
    let findings = oxbow_core::trust::scan(fx.path()).unwrap();
    oxbow_core::trust::restrict(fx.path(), &findings).unwrap();
    assert!(repo.compare_working_tree(&base, AllChanges).is_err());
    oxbow_core::trust::lift(fx.path());
    assert!(!fx.path().join("marker").exists());
    std::fs::remove_file(fx.path().join("tracked")).unwrap();
    let deleted = repo.compare_working_tree(&base, AllChanges).unwrap();
    assert_eq!(deleted.comparison.files.len(), 1);
    assert_eq!(deleted.comparison.files[0].file.status, oxbow_core::FileStatus::Deleted);
    fx.git(&["config", "--unset", "filter.custom.clean"]);
    fx.git(&["config", "filter.custom.smudge", "touch marker; cat"]);
    fx.write("tracked", "working");
    let modified = repo.compare_working_tree(&base, AllChanges).unwrap();
    assert_eq!(modified.comparison.files.len(), 1);
    assert!(!fx.path().join("marker").exists());
    let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let err = oxbow_core::cli::stoppable(&cancelled, || repo.compare_working_tree(&base, AllChanges));
    assert!(matches!(err, Err(oxbow_core::Error::Cancelled)));
}

#[test]
fn working_snapshot_tracks_hidden_files_and_linked_checkout_index() {
    let mut fx = Fixture::new();
    fx.write("tracked", "before");
    let base = fx.commit("skip", "before", "Base");
    let worktree = fx.path().parent().unwrap().join("linked");
    fx.git(&["worktree", "add", "--detach", worktree.to_str().unwrap(), "HEAD"]);
    let repo = Repo::open(&worktree).unwrap();
    let git = |args: &[&str]| {
        repo.run(&oxbow_core::cli::GitCommand::new(args.iter().copied()))
            .unwrap()
            .stdout
            .trim()
            .to_owned()
    };
    std::fs::write(worktree.join("tracked"), "linked").unwrap();
    git(&["add", "-u"]);
    let expected = git(&["write-tree"]);
    git(&["update-index", "--skip-worktree", "skip"]);
    std::fs::write(worktree.join("skip"), "hidden").unwrap();
    assert_eq!(
        repo.compare_working_tree(&base, StagedOnly)
            .unwrap()
            .comparison
            .target_id,
        expected
    );
    assert_eq!(
        repo.compare_working_tree(&base, AllChanges)
            .unwrap()
            .comparison
            .files
            .len(),
        2
    );
    assert_eq!(git(&["ls-files", "-v", "skip"]), "S skip");
}

#[cfg(unix)]
#[test]
fn working_snapshot_matches_git_for_line_endings_links_and_modes() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let mut fx = Fixture::new();
    fx.write(".gitattributes", "a.txt text eol=lf\n");
    fx.write("a.txt", "old\n");
    fx.write("link", "file");
    let base = fx.commit("tool", "echo", "Base");
    fx.write("a.txt", "new\r\n");
    std::fs::remove_file(fx.path().join("link")).unwrap();
    symlink("elsewhere", fx.path().join("link")).unwrap();
    std::fs::set_permissions(fx.path().join("tool"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let repo = Repo::open(fx.path()).unwrap();
    let c = repo.compare_working_tree(&base, AllChanges).unwrap();
    fx.git(&["add", "-u"]);
    assert_eq!(c.comparison.target_id, fx.git(&["write-tree"]));
}

#[test]
fn working_snapshot_tracks_gitlink_commit_only() {
    let mut lib = Fixture::new();
    lib.commit("lib", "first", "First");
    let mut fx = Fixture::new();
    let url = lib.path().display().to_string();
    fx.git(&["-c", "protocol.file.allow=always", "submodule", "add", &url, "sub"]);
    let base = fx.commit("root", "base", "Base");
    fx.write("sub/lib", "next");
    let repo = Repo::open(fx.path()).unwrap();
    assert!(
        repo.compare_working_tree(&base, AllChanges)
            .unwrap()
            .comparison
            .files
            .is_empty()
    );
    fx.git(&["-C", "sub", "commit", "-qam", "Next"]);
    let c = repo.compare_working_tree(&base, AllChanges).unwrap();
    assert_eq!(c.comparison.files[0].file.path, "sub");
    fx.git(&["add", "sub"]);
    assert_eq!(c.comparison.target_id, fx.git(&["write-tree"]));
}

#[test]
fn passive_reads_disable_all_commands_of_a_filter_with_an_equals_sign() {
    let mut fx = Fixture::new();
    fx.write(".gitattributes", "tracked filter=a=b\n");
    let base = fx.commit("tracked", "before", "Base");
    fx.write("tracked", "changed");
    for key in ["clean", "smudge", "process"] {
        fx.git(&["config", &format!("filter.a=b.{key}"), "echo called > marker; cat"]);
    }
    fx.git(&["config", "filter.a=b.required", "true"]);
    let repo = Repo::open(fx.path()).unwrap();
    let status = oxbow_core::overview::read(fx.path(), &Default::default()).unwrap();
    assert!(status.filters_disabled);
    let error = repo.compare_working_tree(&base, AllChanges).unwrap_err();
    assert!(error.to_string().contains("external Git filter"), "{error}");
    assert!(!fx.path().join("marker").exists());
    let findings = oxbow_core::trust::scan(fx.path()).unwrap();
    oxbow_core::trust::restrict(fx.path(), &findings).unwrap();
    oxbow_core::overview::read(fx.path(), &Default::default()).unwrap();
    assert!(repo.compare_working_tree(&base, AllChanges).is_err());
    oxbow_core::trust::lift(fx.path());
    assert!(!fx.path().join("marker").exists());
}

#[test]
fn a_local_empty_filter_overrides_the_global_one() {
    const CHILD: &str = "OXBOW_TEST_FILTER_CONFIG";
    if std::env::var_os(CHILD).is_none() {
        let config = tempfile::tempdir().unwrap();
        let global = config.path().join("gitconfig");
        std::fs::write(&global, "[filter \"example\"]\n clean = echo called > marker\n").unwrap();
        assert!(
            std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "a_local_empty_filter_overrides_the_global_one"])
                .env(CHILD, "1")
                .env("GIT_CONFIG_GLOBAL", global)
                .status()
                .unwrap()
                .success()
        );
        return;
    }
    let mut fx = Fixture::new();
    fx.write(".gitattributes", "tracked filter=example\n");
    let base = fx.commit("tracked", "before", "Base");
    fx.write("tracked", "changed");
    let repo = Repo::open(fx.path()).unwrap();
    assert!(repo.compare_working_tree(&base, AllChanges).is_err());
    fx.git(&["config", "filter.example.clean", ""]);
    assert_eq!(
        repo.compare_working_tree(&base, AllChanges)
            .unwrap()
            .comparison
            .files
            .len(),
        1
    );
    assert!(!fx.path().join("marker").exists());
}

// APFS rejects invalid UTF-8 before Git can see the file.
#[cfg(all(unix, not(target_os = "macos")))]
#[test]
fn working_paths_are_passed_to_git_as_bytes() {
    use oxbow_core::cli::GitCommand;
    use std::os::unix::ffi::OsStrExt;

    let mut fx = Fixture::new();
    let name = b"bad\xff.txt";
    let path = fx.path().join(std::ffi::OsStr::from_bytes(name));
    std::fs::write(&path, "original").unwrap();
    let base = fx.commit(".gitattributes", "\"bad\\377.txt\" filter=example\n", "Base");
    let repo = Repo::open(fx.path()).unwrap();
    let git = |args: &[&str], input: &[u8]| {
        repo.run_with_input(&GitCommand::new(args.iter().copied()), Some(input))
            .unwrap()
    };
    let mut input = name.to_vec();
    input.push(0);
    git(&["update-index", "--skip-worktree", "-z", "--stdin"], &input);
    std::fs::write(&path, "modified text").unwrap();
    assert_eq!(
        repo.compare_working_tree(&base, AllChanges)
            .unwrap()
            .comparison
            .files
            .len(),
        1
    );
    fx.git(&["config", "filter.example.clean", "echo called > marker; cat"]);
    let error = repo.compare_working_tree(&base, AllChanges).unwrap_err();
    assert!(error.to_string().contains("external Git filter"), "{error}");
    assert!(!fx.path().join("marker").exists());
    let oid = fx.git(&["hash-object", ".gitattributes"]);
    let mut entries = Vec::new();
    for mode in [format!("0 {oid}\t"), format!("100644 {oid} 2\t")] {
        entries.extend(mode.as_bytes());
        entries.extend(&input);
    }
    git(&["update-index", "-z", "--index-info"], &entries);
    let staged = repo.compare_working_tree(&base, StagedOnly).unwrap();
    assert_eq!(staged.unmerged_paths.len(), 1);
    assert!(staged.comparison.files.is_empty());
}

#[test]
fn skipped_path_under_a_replaced_directory_stays_in_the_index() {
    let mut fx = Fixture::new();
    let base = fx.commit("folder/file", "before", "Base");
    fx.git(&["update-index", "--skip-worktree", "folder/file"]);
    std::fs::remove_file(fx.path().join("folder/file")).unwrap();
    std::fs::remove_dir(fx.path().join("folder")).unwrap();
    fx.write("folder", "replacement");
    let repo = Repo::open(fx.path()).unwrap();
    assert!(
        repo.compare_working_tree(&base, AllChanges)
            .unwrap()
            .comparison
            .files
            .is_empty()
    );
}

#[test]
fn staged_conflict_never_removes_a_staged_child() {
    let mut fx = Fixture::new();
    let base = fx.commit("a", "base", "Base");
    let oid = fx.git(&["rev-parse", "HEAD:a"]);
    let repo = Repo::open(fx.path()).unwrap();
    let entries = format!("0 {oid}\ta\x00100644 {oid} 2\ta\x00100644 {oid}\ta/b\0");
    repo.run_with_input(
        &oxbow_core::cli::GitCommand::new(["update-index", "-z", "--index-info"]),
        Some(entries.as_bytes()),
    )
    .unwrap();
    let staged = repo.compare_working_tree(&base, StagedOnly).unwrap();
    assert!(
        staged.comparison.files.iter().any(|f| f.file.path == "a/b"),
        "{staged:?}"
    );
    assert_eq!(staged.unmerged_paths, ["a"]);
}

#[test]
fn staged_gitlink_conflict_uses_the_base_commit() {
    let mut fx = Fixture::new();
    let oid = fx.commit("root", "base", "Base");
    fx.git(&["update-index", "--add", "--cacheinfo", "160000", &oid, "sub"]);
    fx.git(&["commit", "-qm", "Gitlink"]);
    let base = fx.git(&["rev-parse", "HEAD"]);
    let repo = Repo::open(fx.path()).unwrap();
    let entries = format!("0 {oid}\tsub\x00160000 {oid} 1\tsub\x00160000 {base} 2\tsub\x00160000 {oid} 3\tsub\0");
    repo.run_with_input(
        &oxbow_core::cli::GitCommand::new(["update-index", "-z", "--index-info"]),
        Some(entries.as_bytes()),
    )
    .unwrap();
    let staged = repo.compare_working_tree(&base, StagedOnly).unwrap();
    assert_eq!(staged.unmerged_paths, ["sub"]);
    assert!(staged.comparison.files.is_empty());
}

#[test]
fn an_unborn_checkout_can_be_compared_with_a_branch() {
    let mut fx = Fixture::new();
    let base = fx.commit("file", "base", "Base");
    fx.git(&["switch", "--orphan", "empty"]);
    let repo = Repo::open(fx.path()).unwrap();
    for scope in [StagedOnly, AllChanges] {
        assert_eq!(
            repo.compare_working_tree(&base, scope).unwrap().comparison.files.len(),
            1
        );
    }
}

#[test]
fn three_racing_worktree_edits_exhaust_the_retry_budget() {
    use oxbow_core::console::{self, EntryKind};
    use std::{cell::Cell, rc::Rc};

    let mut fx = Fixture::new();
    let base = fx.commit("file", "base", "Base");
    let file = fx.path().join("file");
    std::fs::remove_file(&file).unwrap();
    let repo = Repo::open(fx.path()).unwrap();
    let attempts = Rc::new(Cell::new(0));
    let seen = attempts.clone();
    let result = console::observe(
        move |entry| {
            if entry
                .commands
                .iter()
                .filter(|c| c.display.ends_with(" write-tree"))
                .count()
                > seen.get()
            {
                seen.set(seen.get() + 1);
                std::fs::write(&file, "edited".repeat(seen.get())).unwrap();
            }
        },
        || {
            console::scope(Some(fx.path()), EntryKind::Action, "Compare", || {
                repo.compare_working_tree(&base, AllChanges)
            })
        },
    );
    let error = result.unwrap_err();
    assert!(
        error
            .to_string()
            .contains("The comparison changed while it was being read."),
        "{error}"
    );
    assert_eq!(attempts.get(), 3);
}

#[test]
fn an_inherited_filter_reset_is_honoured_in_restricted_mode() {
    const CHILD: &str = "OXBOW_TEST_RESTRICTED_RESET";
    if std::env::var_os(CHILD).is_none() {
        assert!(
            std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "an_inherited_filter_reset_is_honoured_in_restricted_mode"])
                .env(CHILD, "1")
                .env("GIT_CONFIG_COUNT", "1")
                .env("GIT_CONFIG_KEY_0", "filter.example.clean")
                .env("GIT_CONFIG_VALUE_0", "")
                .status()
                .unwrap()
                .success()
        );
        return;
    }
    let mut fx = Fixture::new();
    fx.write(".gitattributes", "tracked filter=example\n");
    let base = fx.commit("tracked", "before", "Base");
    fx.git(&["config", "filter.example.clean", "echo called > marker"]);
    fx.write("tracked", "after");
    let repo = Repo::open(fx.path()).unwrap();
    let findings = oxbow_core::trust::scan(fx.path()).unwrap();
    oxbow_core::trust::restrict(fx.path(), &findings).unwrap();
    let comparison = repo.compare_working_tree(&base, AllChanges);
    oxbow_core::trust::lift(fx.path());
    assert_eq!(comparison.unwrap().comparison.files.len(), 1);
    assert!(!fx.path().join("marker").exists());
}

#[test]
fn a_newly_dirty_filtered_file_cannot_slip_into_the_private_index() {
    use oxbow_core::console::{self, EntryKind};
    let mut fx = Fixture::new();
    fx.write(".gitattributes", "tracked filter=example\n");
    let base = fx.commit("tracked", "before", "Base");
    fx.git(&["config", "filter.example.clean", "echo called > marker"]);
    let repo = Repo::open(fx.path()).unwrap();
    let file = fx.path().join("tracked");
    let result = console::observe(
        move |entry| {
            if entry
                .commands
                .last()
                .is_some_and(|c| c.running && c.display.ends_with(" add -u"))
            {
                std::fs::write(&file, "edited during staging").unwrap();
            }
        },
        || {
            console::scope(Some(fx.path()), EntryKind::Action, "Compare", || {
                repo.compare_working_tree(&base, AllChanges)
            })
        },
    );
    let error = result.unwrap_err();
    assert!(error.to_string().contains("external Git filter"), "{error}");
    assert!(!fx.path().join("marker").exists());
}

#[test]
fn a_file_removed_during_staging_and_recreated_before_validation_is_retried() {
    use oxbow_core::console::{self, EntryKind};
    let mut fx = Fixture::new();
    let base = fx.commit("tracked", "before", "Base");
    let repo = Repo::open(fx.path()).unwrap();
    let file = fx.path().join("tracked");
    let result = console::observe(
        move |entry| {
            let Some(command) = entry.commands.last().filter(|c| c.running) else {
                return;
            };
            if entry.commands.iter().filter(|c| c.display.ends_with(" add -u")).count() != 1 {
                return;
            }
            if command.display.ends_with(" add -u") && file.exists() {
                std::fs::remove_file(&file).unwrap();
            } else if command.display.ends_with(" write-tree") {
                std::fs::write(&file, "edited during staging").unwrap();
            }
        },
        || {
            console::scope(Some(fx.path()), EntryKind::Action, "Compare", || {
                repo.compare_working_tree(&base, AllChanges)
            })
        },
    )
    .unwrap();
    fx.git(&["add", "-u"]);
    assert_eq!(result.comparison.target_id, fx.git(&["write-tree"]));
}
