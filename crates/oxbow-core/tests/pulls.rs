//! Pull requests: reading one from a stand-in for GitHub's API, and bringing a merge home.

mod support;

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::thread;

use oxbow_core::github::Client;
use oxbow_core::pulls::{Call, Entry, GitHubRepo, Method, PullState};
use oxbow_core::{Action, Repo};
use support::{Fixture, server};

fn acme() -> GitHubRepo {
    GitHubRepo {
        owner: "acme".into(),
        name: "api".into(),
        remote: "origin".into(),
    }
}

const PULL: &str = r#"{"number":419,"title":"Expose /v2/sessions endpoint","state":"open","draft":false,"node_id":"PR_419",
 "html_url":"https://github.com/acme/api/pull/419","user":{"login":"alexander","avatar_url":"https://a/1"},
 "created_at":"2026-10-08T10:00:00Z","updated_at":"2026-10-08T12:00:00Z","body":"Adds handlers.",
 "head":{"ref":"auth/2-api","sha":"e17a5c9aaaa","repo":{"owner":{"login":"acme"}}},
 "base":{"ref":"auth/1-models","sha":"94d6f1f5afc7d017e0fb416fb4fe2c10cc923299","repo":{"owner":{"login":"acme"}}},
 "additions":94,"deletions":12,"changed_files":3,"commits":2,"mergeable":true,"mergeable_state":"blocked",
 "merged_at":null,"auto_merge":null,
 "requested_reviewers":[{"login":"maria"}],"requested_teams":[{"slug":"core"}]}"#;

const COMMITS: &str = r#"[
 {"sha":"7c0d4f2","commit":{"message":"Validate refresh token rotation","author":{"name":"Alexander"},"committer":{"date":"2026-10-08T09:00:00Z"}}},
 {"sha":"e17a5c9","commit":{"message":"Expose /v2/sessions endpoint\n\nGET and DELETE.","author":{"name":"Alexander"},"committer":{"date":"2026-10-08T09:30:00Z"}}}]"#;

const COMMENTS: &str = r#"[
 {"id":11,"path":"src/api/sessions.rs","commit_id":"c42","line":42,"original_line":42,"diff_hunk":"@@ -40,2 +40,3 @@\n pub async fn revoke() {\n+    app.sessions.revoke(id).await?;","body":"Revoking twice returns 500.","user":{"login":"kirill","avatar_url":"https://a/3"},"created_at":"2026-10-08T10:10:00Z"},
 {"id":12,"in_reply_to_id":11,"path":"src/api/sessions.rs","line":42,"diff_hunk":"","body":"Will fix.","user":{"login":"alexander","avatar_url":"https://a/1"},"created_at":"2026-10-08T10:20:00Z"}]"#;

const TIMELINE: &str = r#"[
 {"event":"committed","author":{"name":"Alexander"},"committer":{"date":"2026-10-08T09:00:00Z"}},
 {"event":"committed","author":{"name":"Alexander"},"committer":{"date":"2026-10-08T09:30:00Z"}},
 {"event":"review_requested","actor":{"login":"alexander"},"requested_reviewer":{"login":"maria"},"created_at":"2026-10-08T10:05:00Z"},
 {"event":"reviewed","user":{"login":"kirill","avatar_url":"https://a/3"},"state":"changes_requested","body":"Make revoke idempotent.","submitted_at":"2026-10-08T10:11:00Z"},
 {"event":"reviewed","user":{"login":"kirill","avatar_url":"https://a/3"},"state":"commented","body":"","submitted_at":"2026-10-08T10:12:00Z"},
 {"event":"commented","actor":{"login":"maria","avatar_url":"https://a/2"},"user":{"login":"maria","avatar_url":"https://a/2"},"body":"Looking today.","created_at":"2026-10-08T11:00:00Z"},
 {"event":"labeled","actor":{"login":"maria"},"created_at":"2026-10-08T11:01:00Z"}]"#;

const REPO: &str = r#"{"allow_merge_commit":false,"allow_squash_merge":true,"allow_rebase_merge":true,"allow_auto_merge":true,
 "delete_branch_on_merge":false,"default_branch":"main","permissions":{"push":true}}"#;

const RUNS: &str = r#"{"check_runs":[
 {"name":"test","status":"completed","conclusion":"failure","started_at":"2026-10-08T09:31:00Z","completed_at":"2026-10-08T09:33:47Z","html_url":"https://ci/1"},
 {"name":"test","status":"completed","conclusion":"success","started_at":"2026-10-08T09:20:00Z","completed_at":"2026-10-08T09:21:00Z"},
 {"name":"build","status":"in_progress","conclusion":null,"started_at":"2026-10-08T09:31:00Z","completed_at":null}]}"#;

const STATUS: &str = r#"[{"context":"ci/lint","state":"success","description":"No problems"}]"#;

const RULES: &str = r#"[{"type":"pull_request","parameters":{"required_approving_review_count":1}}]"#;

const THREADS: &str = r#"{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"isResolved":false,"comments":{"nodes":[{"databaseId":11}]}}]}}}}}"#;

#[test]
fn a_pull_request_is_read_in_full() {
    let address = server(vec![
        ("/repos/acme/api/pulls/419/commits", COMMITS),
        ("/repos/acme/api/pulls/419/comments", COMMENTS),
        ("/repos/acme/api/pulls/419", PULL),
        ("/repos/acme/api/issues/419/timeline", TIMELINE),
        ("/repos/acme/api/commits/e17a5c9aaaa/check-runs", RUNS),
        ("/repos/acme/api/commits/e17a5c9aaaa/statuses", STATUS),
        ("/repos/acme/api/rules/branches/auth/1-models", RULES),
        ("/graphql", THREADS),
        ("/repos/acme/api", REPO),
    ]);
    let client = Client::new(&address, &address).with_token("t");
    let pr = client.pull_request(&acme(), 419).unwrap();

    assert_eq!(pr.summary.state, PullState::Open);
    assert_eq!(pr.summary.base, "auth/1-models");
    assert_eq!(pr.base_sha.as_deref(), Some("94d6f1f5afc7d017e0fb416fb4fe2c10cc923299"));
    assert_eq!((pr.additions, pr.deletions, pr.commit_count), (94, 12, 2));
    assert_eq!(pr.mergeable_state, "blocked");
    assert_eq!(pr.summary.requested, ["maria", "acme/core"]);
    assert_eq!(pr.commits[1].summary, "Expose /v2/sessions endpoint");
    assert_eq!(pr.required_approvals, Some(1));
    assert!(!pr.settings.merge_commit && pr.settings.squash && pr.settings.auto_merge && pr.settings.can_push);

    // A later plain comment doesn't take back a request for changes.
    assert_eq!(pr.reviews.len(), 1);
    assert_eq!(
        (pr.reviews[0].author.login.as_str(), pr.reviews[0].state.as_str()),
        ("kirill", "changesRequested")
    );

    let shapes: Vec<String> = pr
        .timeline
        .iter()
        .map(|e| match e {
            Entry::Event { text, .. } => format!("event: {text}"),
            Entry::Review { state, .. } => format!("review: {state}"),
            Entry::Comment { body, .. } => format!("comment: {body}"),
            Entry::Thread {
                comments,
                resolved,
                line,
                commit,
                ..
            } => format!(
                "thread on {line:?} of {commit:?}: {} comments, resolved {resolved:?}",
                comments.len()
            ),
        })
        .collect();
    assert_eq!(
        shapes,
        [
            "event: pushed 2 commits",
            "event: requested a review from maria",
            "thread on Some(42) of Some(\"c42\"): 2 comments, resolved Some(false)",
            "review: changesRequested",
            "comment: Looking today."
        ]
    );

    let checks: Vec<(&str, &str, Option<i64>)> = pr
        .checks
        .iter()
        .map(|c| (c.name.as_str(), c.state.as_str(), c.seconds))
        .collect();
    assert_eq!(
        checks,
        [
            ("test", "fail", Some(167)),
            ("build", "run", None),
            ("ci/lint", "ok", None)
        ]
    );
}

#[test]
fn calls_reach_github_and_graphql_errors_count() {
    let address = server(vec![
        (
            "/repos/acme/api/pulls",
            r#"{"number":422,"html_url":"https://github.com/acme/api/pull/422"}"#,
        ),
        (
            "/graphql",
            r#"{"errors":[{"message":"Auto merge is not allowed for this repository"}]}"#,
        ),
    ]);
    let client = Client::new(&address, &address).with_token("t");
    let created = client
        .perform(
            &acme(),
            &Call::Create {
                head: "auth/3-ui".into(),
                base: "auth/2-api".into(),
                title: "UI".into(),
                body: String::new(),
                draft: true,
                gitlab: None,
            },
            None,
        )
        .unwrap();
    assert_eq!(created["number"], 422);
    let err = client
        .perform(
            &acme(),
            &Call::AutoMerge {
                number: 419,
                id: "PR_419".into(),
                method: Some(Method::Squash),
            },
            None,
        )
        .unwrap_err();
    assert!(err.to_string().contains("Auto merge is not allowed"), "{err}");
}

#[test]
fn the_github_remote_is_found() {
    let mut fixture = Fixture::new();
    fixture.commit("a.txt", "a\n", "Root");
    fixture.git(&["remote", "add", "backup", "/srv/backup.git"]);
    fixture.git(&["remote", "add", "origin", "git@github.com:acme/api.git"]);
    let repo = Repo::open(fixture.path()).unwrap();
    assert_eq!(repo.github_repo(), Some(acme()));
}

#[test]
fn code_owners_name_who_reviews_the_changed_files() {
    let mut fixture = Fixture::new();
    fixture.write(".github/CODEOWNERS", "* @old-owner\n");
    fixture.commit("README.md", "hi\n", "Root");
    fixture.git(&["switch", "-q", "-c", "feature"]);
    fixture.commit("src/api/sessions.rs", "fn revoke() {}\n", "Revoke");
    fixture.commit("docs/api.md", "# API\n", "Docs");
    fixture.commit(
        ".github/CODEOWNERS",
        "* @acme/core\n/src/api/ @kirill\ndocs/* @maria\n",
        "Update owners",
    );
    fixture.git(&["tag", "feature", "refs/heads/main"]);
    let repo = Repo::open(fixture.path()).unwrap();
    assert_eq!(
        repo.code_owners("main", "feature", false),
        ["acme/core", "maria", "kirill"]
    );
    fixture.git(&["tag", "main", "HEAD"]);
    assert_eq!(
        repo.code_owners("main", "feature", false),
        ["acme/core", "maria", "kirill"]
    );
}

/// A bare repository standing in for GitHub, and a clone of it with `main` pushed.
fn hosted() -> (tempfile::TempDir, String, Fixture) {
    let remote = tempfile::tempdir().unwrap();
    let url = remote.path().join("acme.git");
    assert!(
        std::process::Command::new("git")
            .args(["init", "-q", "--bare", "-b", "main"])
            .arg(&url)
            .status()
            .unwrap()
            .success()
    );
    let url = url.to_str().unwrap().to_owned();
    let mut me = Fixture::new();
    me.commit("a.txt", "one\n", "Root");
    me.git(&["remote", "add", "origin", &url]);
    me.git(&["push", "-q", "-u", "origin", "main"]);
    (remote, url, me)
}

/// GitHub squash-merges `branch` into main; returns the new main.
fn squash_on_github(url: &str, branch: &str) -> String {
    let mut github = Fixture::new();
    github.git(&["remote", "add", "origin", url]);
    github.git(&["fetch", "-q", "origin"]);
    github.git(&["checkout", "-q", "-B", "main", "origin/main"]);
    github.git(&["merge", "-q", "--squash", &format!("origin/{branch}")]);
    github.git(&["commit", "-q", "-m", "Feature (#1)"]);
    github.git(&["push", "-q", "origin", "refs/heads/main:refs/heads/main"]);
    github.git(&["rev-parse", "HEAD"])
}

fn shown(repo: &Repo, action: &Action) -> Vec<String> {
    repo.plan(action)
        .unwrap()
        .commands
        .iter()
        .map(|c| c.display())
        .collect()
}

/// After GitHub squash-merged `feature`: bring `main` up to date, then delete the branch there
/// and here, each only while it is still at the merged commit.
#[test]
fn a_merged_pull_request_comes_home() {
    let (_remote, url, mut me) = hosted();
    me.git(&["switch", "-q", "-c", "feature"]);
    me.commit("b.txt", "two\n", "Two");
    let tip = me.commit("c.txt", "three\n", "Three");
    me.git(&["push", "-q", "-u", "origin", "feature"]);
    let squashed = squash_on_github(&url, "feature");
    me.git(&["tag", "feature", "main"]);
    me.git(&["push", "-q", "origin", "refs/tags/feature"]);

    let repo = Repo::open(me.path()).unwrap();
    let landed = Action::PullRequestMerged {
        remote: "origin".into(),
        base: "main".into(),
        branch: "feature".into(),
    };
    assert_eq!(
        shown(&repo, &landed),
        [
            "git fetch --prune origin",
            "git fetch origin refs/heads/main:refs/heads/main"
        ]
    );
    let remote = Action::DeleteRemoteBranch {
        remote: "origin".into(),
        branch: "feature".into(),
        expect: Some(tip.clone()),
    };
    assert_eq!(
        shown(&repo, &remote),
        [format!(
            "git push --force-with-lease=refs/heads/feature:{tip} origin --delete refs/heads/feature"
        )]
    );
    let local = Action::DeleteMergedBranch {
        base: "main".into(),
        branch: "feature".into(),
        sha: tip.clone(),
    };
    assert_eq!(
        shown(&repo, &local),
        [
            "git switch --no-guess main".to_owned(),
            "git update-ref --no-deref --stdin -m 'oxbow: delete merged branch'".to_owned(),
            "git config --remove-section branch.feature".to_owned(),
        ]
    );
    repo.perform(&landed).unwrap();
    repo.perform(&remote).unwrap();
    repo.perform(&local).unwrap();
    assert_eq!(me.git(&["rev-parse", "main"]), squashed);
    assert_eq!(me.git(&["branch", "--show-current"]), "main");
    assert_eq!(me.git(&["branch", "--list", "feature"]), "");
    assert!(!me.git(&["config", "--get-regexp", "^branch\\."]).contains("feature"));
    assert_eq!(me.git(&["ls-remote", "--heads", "origin", "feature"]), "");
    assert!(!me.git(&["ls-remote", "--tags", "origin", "feature"]).is_empty());
}

/// A main that is checked out catches up too, with a fast-forward merge, not a fetch into it.
#[test]
fn a_checked_out_base_catches_up() {
    let (_remote, url, mut me) = hosted();
    me.git(&["switch", "-q", "-c", "feature"]);
    me.commit("b.txt", "two\n", "Two");
    me.git(&["push", "-q", "-u", "origin", "feature"]);
    me.git(&["switch", "-q", "main"]);
    me.git(&["tag", "origin/main"]);
    let squashed = squash_on_github(&url, "feature");

    let repo = Repo::open(me.path()).unwrap();
    let landed = Action::PullRequestMerged {
        remote: "origin".into(),
        base: "main".into(),
        branch: "feature".into(),
    };
    assert_eq!(
        shown(&repo, &landed),
        [
            "git fetch --prune origin",
            "git merge --ff-only refs/remotes/origin/main"
        ]
    );
    repo.perform(&landed).unwrap();
    assert_eq!(me.git(&["rev-parse", "HEAD"]), squashed);
    assert!(me.path().join("b.txt").exists());
}

/// A commit made here on main that reached GitHub another way, before the merge: the fetch
/// shows main has nothing of its own any more, so it still catches up.
#[test]
fn a_base_whose_commits_the_fetch_brings_catches_up() {
    let (_remote, url, mut me) = hosted();
    me.git(&["switch", "-q", "-c", "feature"]);
    me.commit("b.txt", "two\n", "Two");
    me.git(&["push", "-q", "-u", "origin", "feature"]);
    me.git(&["switch", "-q", "main"]);
    me.commit("fix.txt", "fix\n", "Fix");
    // Pushed without updating origin/main here, as from another clone.
    me.git(&["push", "-q", &url, "main:main"]);
    me.git(&["tag", "main", "HEAD^"]);
    me.git(&["push", "-q", "origin", "refs/tags/main"]);
    me.git(&["switch", "-q", "feature"]);
    let squashed = squash_on_github(&url, "feature");

    let repo = Repo::open(me.path()).unwrap();
    let landed = Action::PullRequestMerged {
        remote: "origin".into(),
        base: "main".into(),
        branch: "feature".into(),
    };
    repo.perform(&landed).unwrap();
    assert_eq!(me.git(&["rev-parse", "refs/heads/main"]), squashed);
}

/// A base with a commit GitHub doesn't have stays as it is, and the fetch still lands.
#[test]
fn a_base_with_commits_of_its_own_stays() {
    let (_remote, url, mut me) = hosted();
    me.git(&["switch", "-q", "-c", "feature"]);
    me.commit("b.txt", "two\n", "Two");
    me.git(&["push", "-q", "-u", "origin", "feature"]);
    me.git(&["switch", "-q", "main"]);
    let mine = me.commit("mine.txt", "mine\n", "Mine");
    let squashed = squash_on_github(&url, "feature");

    let repo = Repo::open(me.path()).unwrap();
    let landed = Action::PullRequestMerged {
        remote: "origin".into(),
        base: "main".into(),
        branch: "feature".into(),
    };
    repo.perform(&landed).unwrap();
    assert_eq!(me.git(&["rev-parse", "main"]), mine);
    assert_eq!(me.git(&["rev-parse", "origin/main"]), squashed);
}

/// A branch checked out in another worktree is neither deleted nor fast-forwarded from here.
#[test]
fn a_branch_in_another_worktree_stays() {
    let (_remote, url, mut me) = hosted();
    me.git(&["switch", "-q", "-c", "feature"]);
    let tip = me.commit("b.txt", "two\n", "Two");
    me.git(&["push", "-q", "-u", "origin", "feature"]);
    me.git(&["switch", "-q", "--detach"]);
    let squashed = squash_on_github(&url, "feature");
    let place = tempfile::tempdir().unwrap();
    let elsewhere = place.path().join("feature");
    me.git(&["worktree", "add", "-q", elsewhere.to_str().unwrap(), "feature"]);
    let main_place = place.path().join("main");
    me.git(&["worktree", "add", "-q", main_place.to_str().unwrap(), "main"]);

    let repo = Repo::open(me.path()).unwrap();
    let landed = Action::PullRequestMerged {
        remote: "origin".into(),
        base: "main".into(),
        branch: "feature".into(),
    };
    assert_eq!(shown(&repo, &landed), ["git fetch --prune origin"]);
    repo.perform(&landed).unwrap();
    assert_eq!(me.git(&["rev-parse", "origin/main"]), squashed);

    assert_eq!(me.git(&["rev-parse", "feature"]), tip);
}

#[test]
fn deleting_a_merged_branch_rechecks_occupancy_after_preview() {
    let (_remote, _url, mut me) = hosted();
    me.git(&["switch", "-q", "-c", "feature"]);
    let tip = me.commit("b.txt", "two\n", "Two");
    me.git(&["push", "-q", "-u", "origin", "feature"]);
    me.git(&["switch", "-q", "main"]);
    let place = tempfile::tempdir().unwrap();
    let elsewhere = place.path().join("feature");
    let repo = Repo::open(me.path()).unwrap();
    let local = Action::DeleteMergedBranch {
        base: "main".into(),
        branch: "feature".into(),
        sha: tip.clone(),
    };
    repo.plan(&local).unwrap();
    me.git(&["worktree", "add", "-q", elsewhere.to_str().unwrap(), "feature"]);
    let head = me.git(&["rev-parse", "HEAD"]);
    let error = repo.plan(&local).unwrap_err().to_string();
    assert!(error.contains("feature is checked out in"), "{error}");
    assert!(repo.perform(&local).is_err());
    assert_eq!(me.git(&["rev-parse", "feature"]), tip);

    assert_eq!(me.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(me.git(&["-C", elsewhere.to_str().unwrap(), "rev-parse", "HEAD"]), tip);
    assert_eq!(me.git(&["config", "branch.feature.remote"]), "origin");
    // Gone from there, it can go.
    me.git(&["worktree", "remove", elsewhere.to_str().unwrap()]);
    repo.perform(&local).unwrap();
    assert!(me.git(&["branch", "--list", "feature"]).is_empty());
}

#[test]
fn worktree_metadata_files_do_not_block_safe_deletions() {
    let mut fx = Fixture::new();
    let sha = fx.commit("a", "first", "Root");
    fx.git(&["branch", "free"]);
    let linked = fx.path().with_file_name("linked");
    let relative = support::git_at_least(2, 48);
    if relative {
        fx.git(&["config", "worktree.useRelativePaths", "true"]);
    }
    fx.git(&["worktree", "add", "-qb", "taken", linked.to_str().unwrap()]);
    let records = fx.path().join(".git/worktrees");
    let record = records.join("linked");
    if relative {
        let gitdir = std::fs::read_to_string(record.join("gitdir")).unwrap();
        assert!(std::path::Path::new(gitdir.trim()).is_relative(), "{gitdir}");
    }
    std::fs::write(records.join(".DS_Store"), b"noise").unwrap();
    let repo = Repo::open(fx.path()).unwrap();
    let delete = |branch: &str| Action::DeleteMergedBranch {
        branch: branch.into(),
        base: "main".into(),
        sha: sha.clone(),
    };
    let free = delete("free");
    repo.plan(&free).unwrap();
    let side = Repo::open(&linked).unwrap();
    side.plan(&free).unwrap();
    assert!(side.plan(&delete("main")).is_err());
    let error = repo.plan(&delete("taken")).unwrap_err().to_string();
    assert!(error.contains("taken is checked out in"), "{error}");
    let marker = record.join("BISECT_START");
    std::fs::write(&marker, "free\n").unwrap();
    let error = repo.plan(&free).unwrap_err().to_string();
    let folder = linked.canonicalize().unwrap();
    assert!(
        error.contains(&format!("free is being bisected in {}", folder.display())),
        "{error}"
    );
    std::fs::remove_file(&marker).unwrap();
    std::fs::create_dir(&marker).unwrap();
    assert!(repo.plan(&free).is_err());
    std::fs::remove_dir(&marker).unwrap();
    let extra = records.join("unlisted");
    std::fs::create_dir(&extra).unwrap();
    assert!(repo.plan(&free).is_err());
    std::fs::remove_dir(extra).unwrap();
    assert_eq!(fx.git(&["rev-parse", "free"]), sha);
    repo.perform(&free).unwrap();
    assert!(fx.git(&["branch", "--list", "free"]).is_empty());
    assert_eq!(fx.git(&["rev-parse", "taken"]), sha);
    let entry = repo.operation_log().unwrap().remove(0);
    assert!(!entry.failed);
    repo.perform(&Action::Restore {
        id: entry.id,
        after: false,
    })
    .unwrap();
    assert_eq!(fx.git(&["rev-parse", "free"]), sha);
    assert_eq!(fx.git(&["rev-parse", "taken"]), sha);
}

#[cfg(unix)]
#[test]
fn legacy_worktree_paths_with_newlines_cannot_hide_a_checkout() {
    let mut fx = Fixture::new();
    let sha = fx.commit("a", "first", "Root");
    fx.git(&["branch", "free"]);
    let linked = fx.path().with_file_name("linked\nother");
    fx.git(&["worktree", "add", "-qb", "taken", linked.to_str().unwrap()]);
    let repo = Repo::open(fx.path()).unwrap();
    let delete = |branch: &str| Action::DeleteMergedBranch {
        branch: branch.into(),
        base: "main".into(),
        sha: sha.clone(),
    };
    assert!(repo.plan(&delete("taken")).is_err());
    if support::git_at_least(2, 36) {
        repo.plan(&delete("free")).unwrap();
    } else {
        assert!(repo.plan(&delete("free")).is_err());
    }
    assert_eq!(fx.git(&["rev-parse", "taken"]), sha);
}

#[test]
fn merged_branch_checks_preserve_the_immediate_symbolic_target() {
    let mut fx = Fixture::new();
    let sha = fx.commit("a", "first", "Root");
    fx.git(&["symbolic-ref", "refs/heads/alias", "refs/heads/main"]);
    fx.git(&["symbolic-ref", "refs/heads/outer", "refs/heads/alias"]);
    let repo = Repo::open(fx.path()).unwrap();
    let action = Action::DeleteMergedBranch {
        branch: "outer".into(),
        base: "main".into(),
        sha: sha.clone(),
    };
    let error = repo.plan(&action).unwrap_err().to_string();
    assert!(error.contains("now points to refs/heads/alias."), "{error}");
    assert_eq!(fx.git(&["rev-parse", "outer"]), sha);
}

/// Commits pushed or made after the merge keep the branch, here and on the remote.
#[test]
fn a_branch_that_moved_since_the_merge_stays() {
    let (_remote, url, mut me) = hosted();
    me.git(&["switch", "-q", "-c", "feature"]);
    let merged = me.commit("b.txt", "two\n", "Two");
    me.git(&["push", "-q", "-u", "origin", "feature"]);
    squash_on_github(&url, "feature");
    // Someone pushes to the branch after the merge, and a commit is made here.
    let mut other = Fixture::new();
    other.git(&["remote", "add", "origin", &url]);
    other.git(&["fetch", "-q", "origin"]);
    other.git(&["checkout", "-q", "-B", "feature", "origin/feature"]);
    let theirs = other.commit("late.txt", "late\n", "Late");
    other.git(&["push", "-q", "origin", "feature"]);
    let mine = me.commit("mine.txt", "mine\n", "Mine");
    me.git(&["switch", "-q", "main"]);

    let repo = Repo::open(me.path()).unwrap();
    let remote = Action::DeleteRemoteBranch {
        remote: "origin".into(),
        branch: "feature".into(),
        expect: Some(merged.clone()),
    };
    assert!(repo.perform(&remote).is_err());
    assert!(
        me.git(&["ls-remote", "--heads", "origin", "feature"])
            .starts_with(&theirs)
    );
    let local = Action::DeleteMergedBranch {
        base: "main".into(),
        branch: "feature".into(),
        sha: merged,
    };
    assert!(repo.perform(&local).is_err());
    assert_eq!(me.git(&["rev-parse", "feature"]), mine);
    assert_eq!(me.git(&["config", "--get", "branch.feature.remote"]), "origin");
}

/// A stack moves only onto a branch that has the merge: not a local main that doesn't have it yet.
#[test]
fn a_restack_lands_where_the_merge_is() {
    let (_remote, url, mut me) = hosted();
    me.git(&["switch", "-q", "-c", "feature"]);
    me.commit("b.txt", "two\n", "Two");
    me.git(&["push", "-q", "-u", "origin", "feature"]);
    let squashed = squash_on_github(&url, "feature");
    let candidates = ["main".to_owned(), "origin/main".to_owned()];

    let repo = Repo::open(me.path()).unwrap();
    // The merge commit isn't here at all yet.
    assert!(repo.landed_on(&squashed, &candidates).is_none());
    me.git(&["fetch", "-q", "origin"]);
    let landing = repo.landed_on(&squashed, &candidates).unwrap();
    assert_eq!(
        (landing.name.as_str(), landing.tip.id.as_str()),
        ("origin/main", squashed.as_str())
    );
    me.git(&["fetch", "-q", "origin", "main:main"]);
    assert_eq!(repo.landed_on(&squashed, &candidates).unwrap().name, "main");
}

/// Answers a list page by page: `per_page` items on each page until `total`.
fn paged_server(total: usize) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { break };
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            if reader.read_line(&mut line).is_err() {
                continue;
            }
            loop {
                let mut header = String::new();
                reader.read_line(&mut header).unwrap();
                if header.trim().is_empty() {
                    break;
                }
            }
            let path = line.split_whitespace().nth(1).unwrap_or("").to_owned();
            let answer = if path.contains("/commits?") || path.contains("/timeline?") || path.contains("/comments?") {
                let page: usize = path.rsplit("page=").next().and_then(|p| p.parse().ok()).unwrap_or(1);
                let from = (page - 1) * 100;
                let items: Vec<String> = if path.contains("/commits?") {
                    (from..total.min(from + 100))
                        .map(|i| {
                            format!(
                                r#"{{"sha":"c{i}","commit":{{"message":"Commit {i}","author":{{"name":"A"}},"committer":{{"date":"2026-10-08T09:00:00Z"}}}}}}"#
                            )
                        })
                        .collect()
                } else if path.contains("/timeline?") && page == 2 {
                    vec![r#"{"event":"reviewed","user":{"login":"maria","avatar_url":"https://a/2"},"state":"approved","body":"","submitted_at":"2026-10-09T10:00:00Z"}"#.to_owned()]
                } else if path.contains("/timeline?") && page == 1 {
                    (0..100)
                        .map(|_| {
                            r#"{"event":"labeled","actor":{"login":"maria"},"created_at":"2026-10-08T11:01:00Z"}"#
                                .to_owned()
                        })
                        .collect()
                } else {
                    Vec::new()
                };
                format!("[{}]", items.join(","))
            } else if path.starts_with("/repos/acme/api/pulls/419") {
                PULL.replace(r#""commits":2"#, &format!(r#""commits":{total}"#))
            } else if path == "/repos/acme/api" {
                REPO.to_owned()
            } else {
                "{}".to_owned()
            };
            let mut stream = stream;
            let _ = write!(
                stream,
                "HTTP/1.1 200 X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
                answer.len()
            );
        }
    });
    address
}

/// Lists longer than a page are read to the end: the 101st commit and a review on page two.
#[test]
fn every_page_of_a_pull_request_is_read() {
    let address = paged_server(130);
    let client = Client::new(&address, &address).with_token("t");
    let pr = client.pull_request(&acme(), 419).unwrap();
    assert_eq!(pr.commits.len(), 130);
    assert_eq!(pr.commits[129].summary, "Commit 129");
    assert!(pr.commits_complete);
    assert_eq!(pr.reviews.len(), 1);
    assert_eq!(pr.reviews[0].state, "approved");
}

/// GitHub stops at 250 commits: a bigger pull request says its list is not complete.
#[test]
fn more_commits_than_github_lists_are_marked() {
    let address = paged_server(320);
    let client = Client::new(&address, &address).with_token("t");
    let pr = client.pull_request(&acme(), 419).unwrap();
    assert_eq!(pr.commits.len(), 300);
    assert!(!pr.commits_complete);
}

fn leaked(value: String) -> &'static str {
    Box::leak(value.into_boxed_str())
}

#[test]
fn old_open_requests_survive_busy_closed_history_and_open_pages_are_followed() {
    let first = serde_json::to_string(&vec![serde_json::from_str::<serde_json::Value>(PULL).unwrap(); 100]).unwrap();
    let closed = first.replace("\"state\":\"open\"", "\"state\":\"closed\"");
    let old = PULL.replace("419", "1");
    let address = server(vec![
        (
            "/repos/acme/api/pulls?state=open&sort=updated&direction=desc&per_page=100&page=1",
            leaked(first),
        ),
        (
            "/repos/acme/api/pulls?state=open&sort=updated&direction=desc&per_page=100&page=2",
            leaked(format!("[{old}]")),
        ),
        ("/repos/acme/api/pulls?state=closed", leaked(closed)),
    ]);
    let list = Client::new(&address, &address).with_token("t").pulls(&acme()).unwrap();
    assert!(list.items.iter().any(|p| p.number == 1 && p.state == PullState::Open));
    assert_eq!(list.items.iter().filter(|p| p.state == PullState::Open).count(), 101);
    assert_eq!(list.issues.len(), 1);
    assert_eq!(list.issues[0].section, "Closed");
    assert_eq!(list.issues[0].state, "partial");
}

#[test]
fn empty_complete_lists_differ_from_auth_failures_and_failed_later_pages() {
    let first =
        leaked(serde_json::to_string(&vec![serde_json::from_str::<serde_json::Value>(PULL).unwrap(); 100]).unwrap());
    for (open, second, expected, state) in [
        ("[]", "[]", 0, None),
        (first, "[]", 100, None),
        (first, "429 {\"message\":\"rate limit exceeded\"}", 100, Some("partial")),
        ("401 {\"message\":\"Bad credentials\"}", "[]", 0, Some("unavailable")),
    ] {
        let address = support::stand_in(vec![
            (
                "/repos/acme/api/pulls?state=open&sort=updated&direction=desc&per_page=100&page=1",
                open,
            ),
            (
                "/repos/acme/api/pulls?state=open&sort=updated&direction=desc&per_page=100&page=2",
                second,
            ),
            ("/repos/acme/api/pulls?state=closed", "[]"),
        ])
        .0;
        let list = Client::new(&address, &address).with_token("t").pulls(&acme()).unwrap();
        assert_eq!(list.items.len(), expected);
        assert_eq!(list.issues.first().map(|i| i.state.as_str()), state);
        // Retry uses the same algorithm and can complete after the failure.
        let retry = server(vec![("/repos/acme/api/pulls", "[]")]);
        assert!(
            Client::new(&retry, &retry)
                .with_token("t")
                .pulls(&acme())
                .unwrap()
                .issues
                .is_empty()
        );
    }
}

#[test]
fn optional_details_failures_are_visible_and_successful_comments_remain() {
    let address = support::stand_in(vec![
        ("/repos/acme/api/pulls/419/comments", COMMENTS),
        ("/repos/acme/api/pulls/419/commits", COMMITS),
        ("/repos/acme/api/pulls/419", PULL),
        ("/repos/acme/api/issues/419/timeline", TIMELINE),
        (
            "/repos/acme/api/commits/e17a5c9aaaa/check-runs",
            "403 {\"message\":\"Forbidden\"}",
        ),
        ("/repos/acme/api/commits/e17a5c9aaaa/statuses", STATUS),
        ("/repos/acme/api/rules/branches/", RULES),
        (
            "/graphql",
            "{\"errors\":[{\"message\":\"Threads forbidden\"}],\"data\":null}",
        ),
        ("/repos/acme/api", REPO),
    ])
    .0;
    let pr = Client::new(&address, &address)
        .with_token("t")
        .pull_request(&acme(), 419)
        .unwrap();
    assert!(pr.timeline.iter().any(|e| matches!(e, Entry::Thread { .. })));
    assert_eq!(pr.checks.len(), 1, "the successful commit statuses remain");
    assert!(
        pr.load_issues
            .iter()
            .any(|i| i.section == "Threads" && i.state == "unavailable")
    );
    assert!(
        pr.load_issues
            .iter()
            .any(|i| i.section == "Checks" && i.state == "unavailable")
    );
}

#[test]
fn superseded_reads_stop_before_contacting_the_provider() {
    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let client = Client::new("http://127.0.0.1:1", "http://127.0.0.1:1")
        .with_token("t")
        .with_cancel(cancel);
    let list = client.pulls(&acme()).unwrap();
    assert!(list.items.is_empty());
    assert!(list.issues.iter().all(|i| i.message.contains("Loading stopped")));
}

#[test]
fn thread_cursors_are_followed_and_later_failures_keep_earlier_threads() {
    let page = r#"{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":true,"endCursor":"next"},"nodes":[{"id":"T1","isResolved":true,"comments":{"nodes":[{"databaseId":11}]}}]}}}}}"#;
    for second in [THREADS, r#"{"errors":[{"message":"Rate limited"}]}"#] {
        let (address, seen) = support::stand_in(vec![
            ("/repos/acme/api/pulls/419/comments", COMMENTS),
            ("/repos/acme/api/pulls/419/commits", COMMITS),
            ("/repos/acme/api/pulls/419", PULL),
            ("/repos/acme/api/issues/419/timeline", TIMELINE),
            ("/repos/acme/api/commits/e17a5c9aaaa/check-runs", RUNS),
            ("/repos/acme/api/commits/e17a5c9aaaa/statuses", STATUS),
            ("/repos/acme/api/rules/branches/", RULES),
            ("/graphql \"cursor\":null", page),
            ("/graphql \"cursor\":\"next\"", second),
            ("/repos/acme/api", REPO),
        ]);
        let pr = Client::new(&address, &address)
            .with_token("t")
            .pull_request(&acme(), 419)
            .unwrap();
        assert_eq!(seen.lock().unwrap().iter().filter(|(p, _)| p == "/graphql").count(), 2);
        if second == THREADS {
            assert!(!pr.load_issues.iter().any(|i| i.section == "Threads"));
        } else {
            assert!(
                pr.load_issues
                    .iter()
                    .any(|i| i.section == "Threads" && i.state == "partial")
            );
            assert!(pr.timeline.iter().any(|e| matches!(
                e,
                Entry::Thread {
                    resolved: Some(true),
                    ..
                }
            )));
        }
    }
}

#[test]
fn checks_after_first_page_are_visible_and_comment_limits_are_reported() {
    let runs = leaked(serde_json::json!({"check_runs": (0..100).map(|n| serde_json::json!({"name":format!("test{n}"),"status":"completed","conclusion":"success"})).collect::<Vec<_>>()}).to_string());
    let comments = leaked(
        serde_json::json!(
            (0..100)
                .map(|n| serde_json::json!({"id":n,"path":"api.rs","body":"kept","line":1,"user":{"login":"anna"}}))
                .collect::<Vec<_>>()
        )
        .to_string(),
    );
    let (address, seen) = support::stand_in(vec![
        ("/repos/acme/api/pulls/419/comments", comments),
        ("/repos/acme/api/pulls/419/commits", COMMITS),
        ("/repos/acme/api/pulls/419", PULL),
        ("/repos/acme/api/issues/419/timeline", "[]"),
        (
            "/repos/acme/api/commits/e17a5c9aaaa/check-runs?per_page=100&page=1",
            runs,
        ),
        (
            "/repos/acme/api/commits/e17a5c9aaaa/check-runs?per_page=100&page=2",
            r#"{"check_runs":[{"name":"required-security","status":"completed","conclusion":"failure"}]}"#,
        ),
        ("/repos/acme/api/commits/e17a5c9aaaa/statuses", "[]"),
        ("/repos/acme/api/rules/branches/", RULES),
        ("/graphql", THREADS),
        ("/repos/acme/api", REPO),
    ]);
    let pr = Client::new(&address, &address)
        .with_token("t")
        .pull_request(&acme(), 419)
        .unwrap();
    assert_eq!(pr.checks.len(), 101);
    assert!(
        pr.checks
            .iter()
            .any(|c| c.name == "required-security" && c.state == "fail")
    );
    assert!(
        pr.load_issues
            .iter()
            .any(|i| i.section == "Comments" && i.state == "partial")
    );
    assert_eq!(
        seen.lock()
            .unwrap()
            .iter()
            .filter(|(p, _)| p.contains("/comments?"))
            .count(),
        10
    );
}

#[test]
fn deleting_a_merged_branch_never_follows_a_replacement_symref() {
    let mut fx = Fixture::new();
    let tip = fx.commit("a", "base", "Root");
    fx.git(&["branch", "feature"]);
    fx.git(&["config", "branch.feature.remote", "origin"]);
    let repo = Repo::open(fx.path()).unwrap();
    let action = Action::DeleteMergedBranch {
        base: "main".into(),
        branch: "feature".into(),
        sha: tip.clone(),
    };
    repo.plan(&action).unwrap();
    let mut changed = false;
    let result = repo.perform_with(
        &action,
        &mut |event| {
            if let oxbow_core::ActionEvent::Command { display } = event
                && display.contains("update-ref")
            {
                fx.git(&["symbolic-ref", "refs/heads/feature", "refs/heads/main"]);
                changed = true;
            }
        },
        &std::sync::Arc::default(),
    );
    assert!(changed);
    assert!(result.is_err());
    assert_eq!(fx.git(&["symbolic-ref", "refs/heads/feature"]), "refs/heads/main");
    assert_eq!(fx.git(&["rev-parse", "refs/heads/main"]), tip);
    assert_eq!(fx.git(&["config", "branch.feature.remote"]), "origin");
    assert!(repo.plan(&action).is_err());
    assert!(repo.perform(&action).is_err());
}

#[test]
fn deletion_rejects_the_wrong_object_format_before_switching() {
    let mut fx = Fixture::new();
    let tip = fx.commit("a", "base", "Root");
    fx.git(&["switch", "-c", "feature"]);
    let repo = Repo::open(fx.path()).unwrap();
    let wrong = if tip.len() == 40 {
        format!("{tip}{}", "b".repeat(24))
    } else {
        tip[..40].to_owned()
    };
    for sha in [
        wrong,
        "0".repeat(tip.len()),
        "z".repeat(tip.len()),
        "main".into(),
        String::new(),
        tip[..7].to_owned(),
    ] {
        for action in [
            Action::DeleteMergedBranch {
                branch: "feature".into(),
                base: "main".into(),
                sha: sha.clone(),
            },
            Action::DeleteRemoteBranch {
                branch: "feature".into(),
                remote: "origin".into(),
                expect: Some(sha.clone()),
            },
        ] {
            assert!(repo.plan(&action).is_err());
            let mut ran = vec![];
            assert!(
                repo.perform_with(&action, &mut |event| ran.push(event), &Default::default())
                    .is_err()
            );
            assert!(ran.is_empty(), "{ran:?}");
            assert_eq!(fx.git(&["symbolic-ref", "HEAD"]), "refs/heads/feature");
            assert_eq!(fx.git(&["rev-parse", "feature"]), tip);
        }
    }
}

#[cfg(unix)]
#[test]
fn stop_during_a_reference_transaction_respects_the_commit_decision() {
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};

    for phase in ["prepared", "committed"] {
        let mut fx = Fixture::new();
        let tip = fx.commit("a", "base", "Root");
        fx.git(&["branch", "feature"]);
        let repo = Repo::open(fx.path()).unwrap();
        let action = Action::DeleteMergedBranch {
            base: "main".into(),
            branch: "feature".into(),
            sha: tip.clone(),
        };
        // Block inside Git with the lock held, or after the decision. No timer
        // controls the ordering: the hook cannot return until Stop is requested.
        let hook = ".git/hooks/reference-transaction";
        fx.write(
            hook,
            &format!(
                r#"#!/bin/sh
grep -q ' refs/heads/feature$' || exit 0
echo "$1" >> .git/phases
if test "$1" = {phase}; then
  touch .git/ready
  i=0
  while ! test -f .git/resume; do
    i=$((i+1))
    test "$i" -lt 3000 || exit 1
    sleep 0.01
  done
  # A delayed hook can still complete normally after Stop.
  sleep 0.1
fi
"#
            ),
        );
        std::fs::set_permissions(fx.path().join(hook), std::fs::Permissions::from_mode(0o755)).unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let path = fx.path().join(".git");
        let result = thread::scope(|scope| {
            scope.spawn(|| {
                let deadline = Instant::now() + Duration::from_secs(30);
                while !path.join("ready").exists() {
                    assert!(Instant::now() < deadline, "Git never reached {phase}");
                    thread::sleep(Duration::from_millis(5));
                }
                cancel.store(true, Ordering::SeqCst);
                std::fs::write(path.join("resume"), "").unwrap();
            });
            repo.perform_with(&action, &mut |_| {}, &cancel)
        });
        let phases = std::fs::read_to_string(fx.path().join(".git/phases")).unwrap();
        if phase == "prepared" {
            assert!(matches!(result, Err(oxbow_core::Error::Cancelled)), "{result:?}");
            assert!(phases.contains("aborted"), "{phases}");
            assert_eq!(fx.git(&["rev-parse", "refs/heads/feature"]), tip);
            fx.git(&["update-ref", "-d", "refs/heads/feature", &tip]);
        } else {
            result.unwrap();
            assert!(fx.git(&["branch", "--list", "feature"]).is_empty());
            assert!(!repo.operation_log().unwrap()[0].failed);
        }
        fx.git(&["update-ref", "refs/heads/feature", &tip]);
    }
}
