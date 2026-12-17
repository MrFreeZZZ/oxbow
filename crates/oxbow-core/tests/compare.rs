mod support;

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
    assert!(same.reads.is_empty());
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
    let mut fx = Fixture::new();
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
    let (mut fx, _, main, feature) = diverged();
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
