mod support;

use oxbow_core::stack::{StackPlan, StackStep, StepAction};
use oxbow_core::{Action, BranchPush, Fix, HistoryOptions, MergeMethod, Repo, ResetMode};
use support::Fixture;

/// A bare repository standing in for GitHub.
struct Remote {
    _dir: tempfile::TempDir,
}

fn with_remote(fx: &mut Fixture) -> Remote {
    let dir = tempfile::tempdir().unwrap();
    let url = dir.path().join("origin.git");
    let status = std::process::Command::new("git")
        .args(["init", "-q", "--bare", "-b", "main"])
        .arg(&url)
        .status()
        .unwrap();
    assert!(status.success());
    fx.git(&["remote", "add", "origin", url.to_str().unwrap()]);
    Remote { _dir: dir }
}

/// `main` with two commits on origin and one not pushed yet.
fn pushed_main() -> (Fixture, Remote, [String; 3]) {
    let mut fx = Fixture::new();
    let remote = with_remote(&mut fx);
    let root = fx.commit("a.txt", "a\n", "Root");
    let pushed = fx.commit("b.txt", "b\n", "Add b");
    fx.git(&["push", "-q", "-u", "origin", "main"]);
    let local = fx.commit("c.txt", "c\n", "Add c");
    (fx, remote, [root, pushed, local])
}

fn force_push(repo: &Repo, branch: &str) -> Action {
    Action::Push {
        expected_head: None,
        remote: "origin".into(),
        branch: branch.into(),
        upstream: branch.into(),
        set_upstream: false,
        force: true,
        lease: repo.head().unwrap().commit,
        no_verify: false,
        submodules: false,
        merge_request: None,
    }
}

fn amend() -> Action {
    Action::Commit {
        message: "Changed".into(),
        amend: true,
        empty: false,
        no_verify: false,
        secret_approval: None,
        skip_checks: false,
        sign_off: false,
        changelist: None,
    }
}

fn refused(repo: &Repo, action: &Action) -> String {
    let err = repo.plan(action).expect_err("refused").to_string();
    assert!(err.contains("protected branch"), "{err}");
    let run = repo.perform(action).expect_err("doesn't run").to_string();
    assert_eq!(run, err);
    err
}

#[test]
fn main_master_and_the_production_branch_are_protected_until_settings_say_otherwise() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "Root");
    fx.git(&["branch", "stable"]);
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.protected_branches(), ["main", "master"]);
    assert_eq!(repo.protected_setting(), None);

    fx.git(&["config", "oxbow.productionBranch", "refs/heads/stable"]);
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.protected_branches(), ["main", "master", "stable"]);

    fx.git(&["config", "oxbow.protectedBranches", "main release/*"]);
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.protected_branches(), ["main", "release/*"]);
    let history = repo.history(&HistoryOptions::default()).unwrap();
    assert_eq!(history.protected, ["main", "release/*"]);

    // Set and empty: none is protected.
    fx.git(&["config", "oxbow.protectedBranches", ""]);
    let repo = Repo::open(fx.path()).unwrap();
    assert!(repo.protected_branches().is_empty());
}

#[test]
fn a_production_branch_on_a_remote_is_protected_by_its_name_there() {
    let (mut fx, _remote, _) = pushed_main();
    fx.git(&["push", "-q", "origin", "main:prod"]);
    fx.git(&["config", "oxbow.productionBranch", "refs/remotes/origin/prod"]);
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.protected_branches(), ["main", "master", "prod"]);
}

#[test]
fn a_protected_branch_is_never_force_pushed() {
    let (mut fx, _remote, _) = pushed_main();
    fx.git(&["branch", "feature"]);
    let repo = Repo::open(fx.path()).unwrap();
    let err = refused(&repo, &force_push(&repo, "main"));
    assert!(
        err.starts_with("main is a protected branch: Oxbow doesn’t force push it"),
        "{err}"
    );
    // Other branches still can be, and main without force.
    assert!(repo.plan(&force_push(&repo, "feature")).is_ok());
    let mut plain = force_push(&repo, "main");
    if let Action::Push { force, .. } = &mut plain {
        *force = false;
    }
    assert!(repo.plan(&plain).is_ok());

    let replay = Action::ReplayAndPush {
        expected_head: None,
        remote: "origin".into(),
        branch: "main".into(),
        upstream: "main".into(),
        base: "HEAD".into(),
        lease: repo.head().unwrap().commit.unwrap(),
        no_verify: false,
    };
    refused(&repo, &replay);
    let several = Action::PushBranches {
        remote: "origin".into(),
        branches: vec![
            BranchPush {
                lease: repo.head().unwrap().commit,
                branch: "feature".into(),
                upstream: "feature".into(),
            },
            BranchPush {
                lease: repo.head().unwrap().commit,
                branch: "main".into(),
                upstream: "main".into(),
            },
        ],
    };
    refused(&repo, &several);
}

#[test]
fn pushed_commits_of_a_protected_branch_are_not_rewritten_and_unpushed_ones_are() {
    let (mut fx, _remote, [root, pushed, local]) = pushed_main();
    let repo = Repo::open(fx.path()).unwrap();
    // The last commit isn't pushed: Amend and Edit Message work as anywhere.
    assert!(repo.plan(&amend()).is_ok());
    let reword = Action::Reword {
        message: "Add c, reworded".into(),
        no_verify: false,
    };
    repo.perform(&reword).unwrap();
    // Reset back to what origin has drops only the unpushed commit.
    let back = Action::Reset {
        commit: pushed.clone(),
        mode: ResetMode::Hard,
    };
    assert!(repo.plan(&back).is_ok());
    // Past it, the pushed commit would go.
    let past = Action::Reset {
        commit: root.clone(),
        mode: ResetMode::Soft,
    };
    let err = refused(&repo, &past);
    assert!(err.contains("Revert them instead"), "{err}");

    fx.git(&["reset", "-q", "--hard", &pushed]);
    let repo = Repo::open(fx.path()).unwrap();
    refused(&repo, &amend());
    refused(&repo, &reword);
    refused(
        &repo,
        &Action::Fix {
            fix: Fix::UndoLast { mode: ResetMode::Soft },
            expect: repo.fix_state().unwrap().expect,
        },
    );
    fx.write("a.txt", "a2\n");
    fx.git(&["add", "a.txt"]);
    refused(
        &repo,
        &Action::AddToCommit {
            commit: pushed.clone(),
            secret_approval: None,
            skip_checks: false,
        },
    );
    // Revert undoes it the way that stays: a new commit.
    fx.git(&["reset", "-q", "--hard"]);
    assert!(repo.perform(&Action::Revert { commit: pushed.clone() }).is_ok());
    assert_ne!(fx.git(&["rev-parse", "HEAD"]), local);
}

#[test]
fn a_rebase_of_a_protected_branch_stops_only_when_it_would_rewrite_pushed_commits() {
    let (mut fx, _remote, [root, pushed, _]) = pushed_main();
    fx.git(&["tag", "origin/main", &root]);
    fx.git(&["tag", "other", &pushed]);
    fx.git(&["branch", "other", &root]);
    fx.git(&["checkout", "-q", "other"]);
    fx.commit("d.txt", "d\n", "Add d");
    fx.git(&["checkout", "-q", "main"]);
    let repo = Repo::open(fx.path()).unwrap();
    let rebase = Action::Merge {
        branch: "other".into(),
        method: MergeMethod::Rebase,
        message: None,
    };
    refused(&repo, &rebase);
    // A merge doesn't rewrite anything.
    let merge = Action::Merge {
        branch: "other".into(),
        method: MergeMethod::Merge,
        message: None,
    };
    assert!(repo.plan(&merge).is_ok());
    // Onto origin/main itself only the unpushed commit moves.
    let onto_pushed = Action::Merge {
        branch: "origin/main".into(),
        method: MergeMethod::Rebase,
        message: None,
    };
    assert!(repo.plan(&onto_pushed).is_ok());
}

#[test]
fn nothing_is_protected_once_the_list_is_empty_or_without_a_remote() {
    let (mut fx, _remote, [root, ..]) = pushed_main();
    fx.git(&["config", "oxbow.protectedBranches", ""]);
    let repo = Repo::open(fx.path()).unwrap();
    assert!(repo.plan(&force_push(&repo, "main")).is_ok());
    let past = Action::Reset {
        commit: root.clone(),
        mode: ResetMode::Soft,
    };
    assert!(repo.plan(&past).is_ok());

    // A repository without remotes has nothing pushed to keep.
    let mut fx = Fixture::new();
    let root = fx.commit("a.txt", "a\n", "Root");
    fx.commit("b.txt", "b\n", "Add b");
    let repo = Repo::open(fx.path()).unwrap();
    assert!(repo.plan(&amend()).is_ok());
    assert!(
        repo.plan(&Action::Reset {
            commit: root,
            mode: ResetMode::Hard
        })
        .is_ok()
    );
}

#[test]
fn edit_stack_leaves_a_protected_branch_with_pushed_commits_alone() {
    let (mut fx, _remote, _) = pushed_main();
    fx.git(&["checkout", "-q", "-b", "release/2"]);
    let one = fx.commit("r.txt", "1\n", "Release fix 1");
    fx.commit("r.txt", "2\n", "Release fix 2");
    fx.git(&["push", "-q", "-u", "origin", "release/2"]);
    fx.git(&["config", "oxbow.protectedBranches", "main release/*"]);
    let repo = Repo::open(fx.path()).unwrap();
    let err = repo.stack(None).expect_err("not editable").to_string();
    assert!(
        err.starts_with("release/2 is a protected branch, and its commits are already pushed"),
        "{err}"
    );
    // A plan made anyway, e.g. before the setting changed, doesn't run either.
    let base = fx.git(&["merge-base", "main", "release/2"]);
    let plan = StackPlan {
        top: "release/2".into(),
        base: base.clone(),
        onto: base,
        onto_name: None,
        head: None,
        steps: vec![StackStep::Commit {
            id: one,
            action: StepAction::Drop,
            message: None,
        }],
        splits: Vec::new(),
    };
    refused(&repo, &Action::EditStack { plan });

    // Not protected, the same stack loads.
    fx.git(&["config", "oxbow.protectedBranches", "main"]);
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.stack(None).unwrap().commits.len(), 2);
}

#[test]
fn even_an_unprotected_branch_needs_a_lease_for_a_force_push() {
    let (mut fx, _remote, _) = pushed_main();
    fx.git(&["branch", "feature"]);
    let repo = Repo::open(fx.path()).unwrap();
    let mut action = force_push(&repo, "feature");
    if let Action::Push { lease, .. } = &mut action {
        *lease = None;
    }
    assert!(repo.plan(&action).is_err());
}

#[test]
fn backup_names_are_checked_before_reference_lookup() {
    let mut fx = Fixture::new();
    let commit = fx.commit("a", "base", "Base");
    let repo = Repo::open(fx.path()).unwrap();
    let action = Action::Reset {
        commit: commit.clone(),
        mode: ResetMode::Hard,
    };
    for name in [
        "backup/a..b-before-reset",
        "backup/a@{1}-before-reset",
        "backup/a-before-reset-0",
        "backup/a-before-reset-1",
        "backup/a-before-reset-2",
    ] {
        let backup = oxbow_core::plan::BackupBranch {
            name: name.into(),
            source: Some("main".into()),
            commit: commit.clone(),
        };
        let plan = repo.plan_with_backup(&action, Some(&backup));
        if name.ends_with("-2") {
            assert_eq!(plan.unwrap().commands[0].args[2], name);
        } else {
            assert!(
                plan.err()
                    .unwrap()
                    .to_string()
                    .contains(&format!("Cannot create {name}."))
            );
        }
    }
}

#[test]
fn stash_store_only_accepts_object_ids() {
    let mut fx = Fixture::new();
    fx.commit("a", "base", "Root");
    fx.write("a", "edit");
    fx.git(&["stash", "push"]);
    let id = fx.git(&["rev-parse", "refs/stash"]);
    let repo = Repo::open(fx.path()).unwrap();
    let plan = |id: &str| {
        repo.plan(&Action::StashStore {
            drop_id: None,
            id: id.into(),
            message: "restore".into(),
            recovery: false,
        })
    };
    for id in ["--quiet", "HEAD", "1234"] {
        assert!(plan(id).is_err());
    }
    // Even a well-formed ID needs evidence of the Drop.
    assert!(plan(&id).is_err());
}

#[test]
fn host_include_is_rechecked_before_force_push() {
    if !support::git_at_least(2, 98) {
        eprintln!("hostname condition requires Git 2.98");
        return;
    }
    let mut fx = Fixture::new();
    let _remote = with_remote(&mut fx);
    let tip = fx.commit("a", "one", "Root");
    fx.git(&["branch", "audit-release"]);
    fx.git(&["push", "origin", "audit-release"]);
    let host = fx.git(&["var", "GIT_HOSTNAME"]);
    let file = fx.path().join(".git/host");
    fx.git(&[
        "config",
        &format!("includeIf.hostname:{host}.path"),
        file.to_str().unwrap(),
    ]);
    let repo = Repo::open(fx.path()).unwrap();
    let mut action = force_push(&repo, "audit-release");
    if let Action::Push { lease, .. } = &mut action {
        *lease = Some(tip.clone());
    }
    repo.plan(&action).unwrap();
    std::fs::write(&file, "[oxbow]\n protectedBranches = audit-release\n").unwrap();
    assert_eq!(fx.git(&["config", "--get", "oxbow.protectedBranches"]), "audit-release");
    refused(&repo, &action);
    assert_eq!(
        fx.git(&["ls-remote", "origin", "refs/heads/audit-release"]),
        format!("{tip}\trefs/heads/audit-release")
    );
    fx.git(&["config", "oxbow.protectedBranches", ""]);
    repo.plan(&action).unwrap();
}

#[test]
fn protection_is_rechecked_after_the_push_is_announced() {
    let (mut fx, _remote, [_, pushed, local]) = pushed_main();
    fx.git(&["config", "oxbow.protectedBranches", ""]);
    let repo = Repo::open(fx.path()).unwrap();
    let mut action = force_push(&repo, "main");
    if let Action::Push { lease, .. } = &mut action {
        *lease = Some(pushed.clone());
    }
    repo.plan(&action).unwrap();
    let err = repo
        .perform_with(
            &action,
            &mut |event| {
                if matches!(event, oxbow_core::ActionEvent::Command { .. }) {
                    fx.git(&["config", "oxbow.protectedBranches", "main"]);
                }
            },
            &Default::default(),
        )
        .unwrap_err();
    assert!(err.to_string().contains("protected branch"));
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), local);
    assert_eq!(
        fx.git(&["ls-remote", "origin", "refs/heads/main"]),
        format!("{pushed}\trefs/heads/main")
    );
}

#[test]
fn a_bad_group_lease_stops_all_branches() {
    let (mut fx, _remote, [_, pushed, local]) = pushed_main();
    for branch in ["alpha", "beta"] {
        fx.git(&["branch", branch, &local]);
        fx.git(&["push", "origin", &format!("{pushed}:refs/heads/{branch}")]);
    }
    let repo = Repo::open(fx.path()).unwrap();
    let group = |lease: String| Action::PushBranches {
        remote: "origin".into(),
        branches: vec![
            BranchPush {
                branch: "alpha".into(),
                upstream: "alpha".into(),
                lease: Some(pushed.clone()),
            },
            BranchPush {
                branch: "beta".into(),
                upstream: "beta".into(),
                lease: Some(lease),
            },
        ],
    };
    repo.plan(&group(pushed.clone())).unwrap();
    let refs = fx.git(&["ls-remote", "--heads", "origin"]);
    for len in [39, 40, 41, 63, 64, 65] {
        if len == pushed.len() {
            continue;
        }
        let wrong = format!("{pushed}{}", "a".repeat(26))[..len].to_owned();
        assert!(repo.perform(&group(wrong)).is_err());
        assert_eq!(fx.git(&["ls-remote", "--heads", "origin"]), refs);
        assert_eq!(fx.git(&["rev-parse", "HEAD"]), local);
    }
}

#[test]
fn a_remote_only_in_a_matching_host_include_protects_published_commits() {
    if !support::git_at_least(2, 98) {
        return;
    }
    let mut fx = Fixture::new();
    let bare = fx.path().with_file_name("remote.git");
    fx.git(&["init", "-q", "--bare", bare.to_str().unwrap()]);
    let root = fx.commit("a", "base", "Root");
    let pushed = fx.commit("a", "next", "Published");
    let file = fx.path().join(".git/host");
    let host = fx.git(&["var", "GIT_HOSTNAME"]);
    fx.git(&["config", "oxbow.protectedBranches", "main"]);
    fx.git(&[
        "config",
        &format!("includeIf.hostname:{host}.path"),
        file.to_str().unwrap(),
    ]);
    std::fs::write(
        &file,
        format!(
            "[remote \"company\"]\n url = {}\n fetch = +refs/heads/*:refs/remotes/company/*\n",
            bare.display()
        ),
    )
    .unwrap();
    fx.git(&["push", "company", "main"]);
    assert_eq!(fx.git(&["rev-parse", "company/main"]), pushed);
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.remotes(), ["company"]);
    assert_eq!(repo.auto_fetch().unwrap().remote.as_deref(), Some("company"));
    refused(&repo, &amend());
    refused(
        &repo,
        &Action::Reset {
            commit: root,
            mode: ResetMode::Hard,
        },
    );
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), pushed);
    fx.commit("a", "new", "Local");
    repo.reopen().unwrap().plan(&amend()).unwrap();
    std::fs::write(&file, "[broken").unwrap();
    assert!(repo.perform(&amend()).is_err());
    std::fs::write(&file, "").unwrap();
    assert!(repo.remotes().is_empty());
}
