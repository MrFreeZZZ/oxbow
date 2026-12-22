mod support;
use oxbow_core::{Action, Error, Fix, Repo};
use support::Fixture;

fn request() -> Action {
    serde_json::from_value(serde_json::json!({"kind":"commit","message":"Review","amend":false,"allowSecrets":true}))
        .unwrap()
}

fn setup(staged: bool) -> (Fixture, Repo, String) {
    let mut fx = Fixture::new();
    let head = fx.commit("base", "base", "First");
    let repo = Repo::open(fx.path()).unwrap();
    fx.write("demo", concat!("DB_PASS", "WORD=", "syntheticHost123\n"));
    if staged {
        fx.git(&["add", "demo"]);
    }
    (fx, repo, head)
}

fn retry(repo: &Repo, mut action: Action, err: Error) -> Action {
    assert!(matches!(err, Error::Secrets(_)), "{err:?}");
    let failure = repo.explain_failure(&action, &err);
    let id = failure.secret_approval.unwrap();
    assert!(!format!("{err:?}").contains(&id));
    match &mut action {
        Action::Commit { secret_approval, .. }
        | Action::AddToCommit { secret_approval, .. }
        | Action::Continue { secret_approval, .. } => *secret_approval = Some(id.clone()),
        Action::Fix {
            fix: Fix::AddToLast { secret_approval, .. },
            expect,
        } => {
            *expect = *failure.retry_fix_expect.unwrap();
            *secret_approval = Some(id.clone());
        }
        _ => panic!(),
    }
    assert!(!serde_json::to_string(&action).unwrap().contains(&id));
    action
}

fn review(repo: &Repo, action: Action) -> Action {
    let err = repo.perform(&action).unwrap_err();
    retry(repo, action, err)
}

#[test]
fn approval_is_bound_to_content_and_operation() {
    let (mut fx, repo, head) = setup(true);
    let approved = review(&repo, request());
    fx.write("demo", concat!("DB_PASS", "WORD=", "syntheticNext123\n"));
    fx.git(&["add", "demo"]);
    assert!(matches!(repo.perform(&approved), Err(Error::Changed(_))));
    assert!(matches!(repo.perform(&request()), Err(Error::Secrets(_))));
    let mut changed = review(&repo, request());
    if let Action::Commit { amend, .. } = &mut changed {
        *amend = true;
    }
    assert!(matches!(repo.perform(&changed), Err(Error::Changed(_))));
    for args in [
        &["switch", "-c", "another"][..],
        &["update-index", "--chmod=+x", "demo"],
    ] {
        let approved = review(&repo, request());
        fx.git(args);
        assert!(matches!(repo.perform(&approved), Err(Error::Changed(_))));
    }
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
}

#[test]
fn approval_is_consumed_once() {
    let (mut fx, repo, _) = setup(true);
    let old = review(&repo, request());
    let latest = review(&repo, request());
    assert!(matches!(repo.perform(&old), Err(Error::Changed(_))));
    repo.plan(&latest).unwrap();
    repo.perform(&latest).unwrap();
    assert!(matches!(repo.perform(&latest), Err(Error::Changed(_))));
    assert_eq!(fx.git(&["rev-list", "--count", "HEAD"]), "2");
}

fn add(repo: &Repo) -> Action {
    Action::Fix {
        expect: repo.fix_state().unwrap().expect,
        fix: Fix::AddToLast {
            paths: vec!["demo".into()],
            secret_approval: None,
            skip_checks: false,
        },
    }
}

#[test]
fn add_anyway_uses_post_stage_expect() {
    let (mut fx, repo, _) = setup(false);
    let first = add(&repo);
    let approved = review(&repo, first);
    repo.perform(&approved).unwrap();
    fx.write("demo", concat!("DB_PASS", "WORD=", "syntheticNext123\n"));
    let next = review(&repo, add(&repo));
    fx.write("demo", "now safe\n");
    assert!(matches!(repo.perform(&next), Err(Error::Changed(_))));
    assert_ne!(fx.git(&["show", ":demo"]), "now safe");
    assert_eq!(fx.git(&["rev-list", "--count", "HEAD"]), "1");
}

#[test]
fn add_anyway_keeps_the_staged_deletion_and_unrelated_index() {
    let (mut fx, repo, _) = setup(false);
    std::fs::remove_file(fx.path().join("base")).unwrap();
    fx.write("other", "unrelated");
    fx.git(&["add", "other"]);
    let mut action = add(&repo);
    if let Action::Fix {
        fix: Fix::AddToLast { paths, .. },
        ..
    } = &mut action
    {
        paths.push("base".into());
    }
    let approved = review(&repo, action);
    let plan = repo.plan(&approved).unwrap();
    assert_eq!(plan.commands.len(), 1);
    assert!(plan.commands[0].display().ends_with("--only -- demo base"));
    repo.perform(&approved).unwrap();
    assert_eq!(fx.git(&["ls-tree", "--name-only", "HEAD"]), "demo");
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "other");
    assert_eq!(fx.git(&["show", ":other"]), "unrelated");
}

#[test]
fn add_anyway_rejects_restaged_other_blob() {
    let (mut fx, repo, head) = setup(false);
    fx.write("base", "first staged version");
    fx.git(&["add", "base"]);
    let next = review(&repo, add(&repo));
    fx.write("base", "second staged version");
    fx.git(&["add", "base"]);
    assert!(matches!(repo.perform(&next), Err(Error::Changed(_))));
    assert_eq!(fx.git(&["show", ":base"]), "second staged version");
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
}

fn without_undo(repo: &Repo, action: &Action) -> Result<String, Error> {
    repo.perform_without_undo(action, &mut |_| {}, &Default::default())
}

#[test]
fn empty_commit_without_undo_verifies_the_plan_and_leaves_the_index_alone() {
    let (mut fx, repo, head) = setup(true);
    std::fs::write(fx.path().join(".git/oxbow"), "blocked").unwrap();
    let mut empty = request();
    if let Action::Commit { empty, .. } = &mut empty {
        *empty = true;
    }
    let retry_empty = || {
        let err = repo.perform(&empty).unwrap_err();
        assert!(matches!(err, Error::NoUndo(..)));
        let mut next = empty.clone();
        if let Action::Commit { secret_approval, .. } = &mut next {
            *secret_approval = repo.explain_failure(&empty, &err).secret_approval;
        }
        next
    };
    let mut changed = retry_empty();
    if let Action::Commit { empty, .. } = &mut changed {
        *empty = false;
    }
    assert!(matches!(without_undo(&repo, &changed), Err(Error::Changed(_))));
    let moved = retry_empty();
    fx.git(&["switch", "-c", "another"]);
    assert!(matches!(without_undo(&repo, &moved), Err(Error::Changed(_))));
    let next = retry_empty();
    without_undo(&repo, &next).unwrap();
    assert!(without_undo(&repo, &next).is_err());
    assert_eq!(fx.git(&["rev-parse", "HEAD^"]), head);
    assert_eq!(fx.git(&["diff", "--name-only", "HEAD^", "HEAD"]), "");
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "demo");
}

#[test]
fn retry_without_undo_finishes_once() {
    let (mut fx, repo, _) = setup(true);
    std::fs::write(fx.path().join(".git/oxbow"), "blocked").unwrap();
    let first = review(&repo, request());
    assert!(matches!(repo.perform(&first), Err(Error::NoUndo(..))));
    let err = without_undo(&repo, &first).unwrap_err();
    let next = retry(&repo, first, err);
    without_undo(&repo, &next).unwrap();
    assert!(without_undo(&repo, &next).is_err());
    assert_eq!(fx.git(&["rev-list", "--count", "HEAD"]), "2");
}

#[test]
fn no_undo_before_secrets_in_fix() {
    let (mut fx, repo, _) = setup(false);
    std::fs::write(fx.path().join(".git/oxbow"), "blocked").unwrap();
    let mut first = add(&repo);
    let err = repo.perform(&first).unwrap_err();
    assert!(matches!(err, Error::NoUndo(..)));
    let id = repo.explain_failure(&first, &err).secret_approval.unwrap();
    if let Action::Fix {
        fix: Fix::AddToLast { secret_approval, .. },
        ..
    } = &mut first
    {
        *secret_approval = Some(id);
    }
    let err = without_undo(&repo, &first).unwrap_err();
    let next = retry(&repo, first, err);
    without_undo(&repo, &next).unwrap();
    assert_eq!(fx.git(&["rev-list", "--count", "HEAD"]), "1");
    assert_eq!(fx.git(&["show", "--format=", "--name-only", "HEAD"]), "base\ndemo");
}

#[test]
fn foreign_staging_during_fix_never_enters_retry_expect() {
    let (mut fx, repo, head) = setup(false);
    let result = repo.perform_with(
        &add(&repo),
        &mut |event| {
            if let oxbow_core::ActionEvent::Command { display } = event
                && display.contains(" add ")
            {
                fx.write("other", "unrelated");
                fx.git(&["add", "other"]);
            }
        },
        &Default::default(),
    );
    assert!(matches!(result, Err(Error::Changed(_))), "{result:?}");
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
}

#[test]
fn retry_without_undo_cannot_inherit_a_formatter_edit() {
    let (mut fx, repo, head) = setup(false);
    fx.write("base", "changed");
    fx.git(&["add", "base"]);
    fx.git(&[
        "config",
        "oxbow.check",
        "if test -f .git/ran; then echo later > base && git add base; else touch .git/ran; fi",
    ]);
    std::fs::write(fx.path().join(".git/oxbow"), "blocked").unwrap();
    let mut action = request();
    let err = repo.perform(&action).unwrap_err();
    let id = repo.explain_failure(&action, &err).secret_approval.unwrap();
    if let Action::Commit { secret_approval, .. } = &mut action {
        *secret_approval = Some(id);
    }
    assert!(matches!(without_undo(&repo, &action), Err(Error::Changed(_))));
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
}

#[test]
fn merge_and_squash_consume_only_their_own_continue_approval() {
    use oxbow_core::MergeMethod;
    for method in [MergeMethod::Merge, MergeMethod::Squash] {
        let mut fx = Fixture::new();
        fx.commit("a", "base", "Root");
        fx.git(&["switch", "-c", "feature"]);
        fx.commit("a", "branch", "Feature");
        fx.git(&["switch", "main"]);
        let head = fx.commit("a", "main", "Work");
        let repo = Repo::open(fx.path()).unwrap();
        repo.perform(&Action::Merge {
            branch: "feature".into(),
            method,
            message: Some("#123 demo".into()),
        })
        .unwrap_err();
        fx.write("a", concat!("DB_PASS", "WORD=", "syntheticSample789\n"));
        fx.git(&["add", "a"]);
        let message_file = if method == MergeMethod::Merge {
            ".git/MERGE_MSG"
        } else {
            ".git/SQUASH_MSG"
        };
        let automatic = Action::Continue {
            message: None,
            secret_approval: None,
        };
        let approved = review(&repo, automatic);
        fx.write(message_file, "Changed after confirmation\n");
        assert!(matches!(repo.perform(&approved), Err(Error::Changed(_))));
        assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
        let action = Action::Continue {
            message: Some("Keep this message".into()),
            secret_approval: None,
        };
        let approved = review(&repo, action.clone());
        assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
        if method == MergeMethod::Merge {
            let file = fx.path().join(".git/MERGE_HEAD");
            let saved = std::fs::read_to_string(&file).unwrap();
            std::fs::write(&file, format!("{saved}{head}\n")).unwrap();
            assert!(matches!(repo.perform(&approved), Err(Error::Changed(_))));
            std::fs::write(file, saved).unwrap();
        }
        let approved = review(&repo, action);
        repo.perform(&approved).unwrap();
        assert_eq!(fx.git(&["log", "-1", "--format=%s"]), "Keep this message");
        assert!(repo.perform(&approved).is_err());
    }
}

#[test]
fn failed_fix_preflight_spends_the_id_even_if_files_are_restored() {
    let (mut fx, repo, head) = setup(false);
    let next = review(&repo, add(&repo));
    fx.write("base", "different");
    assert!(matches!(repo.perform(&next), Err(Error::Changed(_))));
    fx.write("base", "base");
    assert!(matches!(repo.perform(&next), Err(Error::Changed(_))));
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
}

#[test]
fn closing_stale_sheet_does_not_cancel_newer_approval() {
    let (_fx, repo, _) = setup(true);
    let first = review(&repo, request());
    let Action::Commit {
        secret_approval: Some(old),
        ..
    } = first
    else {
        panic!()
    };
    let second = review(&repo, request());
    oxbow_core::perform::dismiss_secret_approval(&old);
    let Action::Commit {
        secret_approval: Some(current),
        ..
    } = &second
    else {
        panic!()
    };
    oxbow_core::perform::dismiss_secret_approval(current);
    assert!(matches!(repo.perform(&second), Err(Error::Changed(_))));
    let third = review(&repo, request());
    oxbow_core::perform::dismiss_secret_approval(current);
    repo.perform(&third).unwrap();
}

#[test]
fn resolved_sequencer_steps_stop_before_continuing() {
    for command in ["cherry-pick", "revert", "rebase", "am"] {
        let mut fx = Fixture::new();
        fx.commit("a", "base\n", "Root");
        fx.git(&["switch", "-c", "feature"]);
        fx.commit("a", "branch\n", "Feature");
        if command == "am" {
            fx.git(&["format-patch", "-1", "--output-directory", ".git", "--numbered-files"]);
        }
        fx.git(&["switch", "main"]);
        if command == "revert" {
            fx.git(&["merge", "--ff-only", "feature"]);
        }
        fx.commit("a", "main\n", "Work");
        let args = match command {
            "am" => vec!["am", "--3way", ".git/1"],
            "revert" => vec!["revert", "--no-edit", "feature"],
            _ => vec![command, "feature"],
        };
        let result = std::process::Command::new("git")
            .args(args)
            .current_dir(fx.path())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        assert!(!result.status.success());
        let repo = Repo::open(fx.path()).unwrap();
        let head = fx.git(&["rev-parse", "HEAD"]);
        fx.write("a", concat!("DB_PASS", "WORD=", "syntheticSample789\n"));
        fx.git(&["add", "a"]);
        let action = Action::Continue {
            message: None,
            secret_approval: None,
        };
        let blocked = repo.perform(&action);
        assert!(matches!(blocked, Err(Error::Secrets(_))), "{command}: {blocked:?}");
        assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
        assert!(repo.operation().unwrap().is_some());
        fx.write("a", "resolved\n");
        fx.git(&["add", "a"]);
        repo.perform(&action).unwrap();
        assert_eq!(fx.git(&["show", "HEAD:a"]), "resolved");
        assert!(repo.operation().unwrap().is_none());
    }
}

#[test]
fn worktrees_lists_and_fixup_targets_cannot_share_an_exception() {
    let (mut fx, repo, head) = setup(true);
    let sibling = fx.path().parent().unwrap().join("sibling");
    fx.git(&["worktree", "add", "--detach", sibling.to_str().unwrap(), "HEAD"]);
    let other = Repo::open(&sibling).unwrap();
    let first = review(&repo, request());
    assert!(matches!(other.perform(&first), Err(Error::Changed(_))));
    let mut list = review(&repo, request());
    if let Action::Commit { changelist, .. } = &mut list {
        *changelist = Some("other".into());
    }
    assert!(matches!(repo.perform(&list), Err(Error::Changed(_))));
    let mut target = review(
        &repo,
        Action::AddToCommit {
            commit: head.clone(),
            secret_approval: None,
            skip_checks: false,
        },
    );
    if let Action::AddToCommit { commit, .. } = &mut target {
        *commit = "f".repeat(40);
    }
    assert!(matches!(repo.perform(&target), Err(Error::Changed(_))));
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
}

#[test]
fn add_anyway_rejects_an_upstream_change() {
    let (mut fx, repo, head) = setup(false);
    let approved = review(&repo, add(&repo));
    fx.git(&["branch", "upstream"]);
    fx.git(&["branch", "--set-upstream-to=upstream", "main"]);
    assert!(matches!(repo.perform(&approved), Err(Error::Changed(_))));
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
}

#[test]
fn checking_again_replaces_the_handle_and_never_commits() {
    let (mut fx, repo, head) = setup(true);
    let cancel = Default::default();
    let first = review(&repo, request());
    let error = repo.recheck_secrets(&first, None, &cancel).unwrap_err();
    let second = retry(&repo, request(), error);
    assert_ne!(first, second);
    assert!(matches!(repo.perform(&first), Err(Error::Changed(_))));
    fx.write("demo", "safe\n");
    fx.git(&["add", "demo"]);
    let index = fx.git(&["write-tree"]);
    repo.recheck_secrets(&second, None, &cancel).unwrap();
    assert!(matches!(repo.perform(&second), Err(Error::Changed(_))));
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(fx.git(&["write-tree"]), index);
}

#[test]
fn fix_uses_live_index_attributes_for_new_and_tracked_files() {
    for tracked in [false, true] {
        for deleted in [false, true] {
            let mut fx = Fixture::new();
            fx.commit("base", "base", "Root");
            if tracked {
                fx.commit("demo", "before\n", "Track demo");
            }
            if deleted {
                fx.commit(".gitattributes", "demo ident\n", "Set attributes");
                fx.git(&["rm", ".gitattributes"]);
            } else {
                fx.write(".gitattributes", "demo ident\n");
                fx.git(&["add", ".gitattributes"]);
                std::fs::remove_file(fx.path().join(".gitattributes")).unwrap();
            }
            fx.write("unrelated", concat!("DB_PASS", "WORD=", "syntheticHost123\n"));
            fx.write("demo", concat!("$Id: DB_PASS", "WORD=", "syntheticSample789 $\n"));
            fx.git(&["add", "demo", "unrelated"]);
            let expected = fx.git(&["rev-parse", ":demo"]);
            let unrelated = fx.git(&["rev-parse", ":unrelated"]);
            let parent = fx.git(&["rev-parse", "HEAD"]);
            let repo = Repo::open(fx.path()).unwrap();
            let result = repo.perform(&add(&repo));
            assert!(matches!(result, Err(Error::Changed(_))), "{result:?}");
            assert_eq!(fx.git(&["rev-parse", "HEAD"]), parent);
            assert_eq!(fx.git(&["rev-parse", ":demo"]), expected);
            // Once the working copy supplies unambiguous attributes, both
            // directions should commit exactly what was staged.
            fx.write(".gitattributes", if deleted { "" } else { "demo ident\n" });
            let action = add(&repo);
            let final_action = if deleted {
                let report = repo.perform(&action).unwrap_err();
                let failure = repo.explain_failure(&action, &report);
                let findings = failure.secrets.unwrap();
                assert_eq!(findings.len(), 1);
                assert_eq!(findings[0].path, "demo");
                assert_eq!(fx.git(&["rev-parse", "HEAD"]), parent);
                retry(&repo, action, report)
            } else {
                action
            };
            repo.perform(&final_action).unwrap();
            assert_eq!(fx.git(&["rev-parse", "HEAD:demo"]), expected);
            assert_eq!(fx.git(&["diff", "--name-only", &parent, "HEAD"]), "demo");
            assert_eq!(
                fx.git(&["diff", "--cached", "--name-only"]),
                ".gitattributes\nunrelated"
            );
            assert_eq!(fx.git(&["rev-parse", ":unrelated"]), unrelated);
        }
    }
}

#[test]
fn incomplete_fix_rechecks_the_staged_snapshot_without_writing() {
    let (mut fx, repo, head) = setup(false);
    fx.write("demo", &"x".repeat(8 * 1024 * 1024 + 1));
    let mut action = add(&repo);
    let error = repo.perform(&action).unwrap_err();
    assert!(matches!(error, Error::SecretScan { .. }), "{error:?}");
    let failure = repo.explain_failure(&action, &error);
    assert!(failure.secret_approval.is_none());
    if let Action::Fix { expect, .. } = &mut action {
        *expect = *failure.retry_fix_expect.unwrap();
    }
    let tree = fx.git(&["write-tree"]);
    let cancel = Default::default();
    let repeated = repo.recheck_secrets(&action, None, &cancel).unwrap_err();
    assert_eq!(repeated.to_string(), error.to_string());
    fx.write("demo", "edited\n");
    assert!(matches!(
        repo.recheck_secrets(&action, None, &cancel),
        Err(Error::Changed(_))
    ));
    assert_eq!(fx.git(&["write-tree"]), tree);
    fx.git(&["add", "demo"]);
    let restaged = fx.git(&["write-tree"]);
    assert_ne!(restaged, tree);
    assert!(matches!(
        repo.recheck_secrets(&action, None, &cancel),
        Err(Error::Changed(_))
    ));
    assert_eq!(fx.git(&["write-tree"]), restaged);
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
}

#[test]
fn no_undo_fix_retry_is_cancelled_by_dismissal_or_edits() {
    for cancel in [false, true] {
        let (mut fx, repo, head) = setup(false);
        std::fs::write(fx.path().join(".git/oxbow"), "blocked").unwrap();
        let mut action = add(&repo);
        let error = repo.perform(&action).unwrap_err();
        let approval = repo.explain_failure(&action, &error).secret_approval.unwrap();
        if let Action::Fix {
            fix: Fix::AddToLast { secret_approval, .. },
            ..
        } = &mut action
        {
            *secret_approval = Some(approval.clone());
        }
        if cancel {
            oxbow_core::perform::dismiss_secret_approval(&approval);
        } else {
            fx.write("demo", "edited before the retry\n");
        }
        assert!(matches!(without_undo(&repo, &action), Err(Error::Changed(_))));
        assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "");
        assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
    }
}

#[test]
fn fixup_without_undo_still_needs_a_fresh_secrets_confirmation() {
    let mut fx = Fixture::new();
    fx.commit("root", "root", "Root");
    let head = fx.commit("base", "base", "Target");
    fx.commit("tip", "tip", "Tip");
    fx.write("demo", concat!("DB_PASS", "WORD=", "syntheticHost123\n"));
    fx.git(&["add", "demo"]);
    let repo = Repo::open(fx.path()).unwrap();
    std::fs::write(fx.path().join(".git/oxbow"), "blocked").unwrap();
    let action = Action::AddToCommit {
        commit: head,
        secret_approval: None,
        skip_checks: false,
    };
    let approved = review(&repo, action);
    assert!(matches!(repo.perform(&approved), Err(Error::NoUndo(..))));
    let error = without_undo(&repo, &approved).unwrap_err();
    let confirmed = retry(&repo, approved, error);
    without_undo(&repo, &confirmed).unwrap();
    assert!(without_undo(&repo, &confirmed).is_err());
    assert_eq!(fx.git(&["rev-list", "--count", "HEAD"]), "3");
    assert_eq!(fx.git(&["show", "--format=", "--name-only", "HEAD^"]), "base\ndemo");
}

#[test]
fn no_undo_retry_for_clean_commit_and_fixup_does_not_require_an_override() {
    for fixup in [false, true] {
        let mut fx = Fixture::new();
        fx.commit("root", "root", "Root");
        let head = fx.commit("base", "base", "Target");
        fx.write("demo", "safe\n");
        fx.git(&["add", "demo"]);
        let repo = Repo::open(fx.path()).unwrap();
        fx.write(".git/oxbow", "blocked");
        let mut action = if fixup {
            Action::AddToCommit {
                commit: head,
                secret_approval: None,
                skip_checks: false,
            }
        } else {
            request()
        };
        let error = repo.perform(&action).unwrap_err();
        assert!(matches!(error, Error::NoUndo(..)));
        let id = repo.explain_failure(&action, &error).secret_approval.unwrap();
        match &mut action {
            Action::Commit { secret_approval, .. } | Action::AddToCommit { secret_approval, .. } => {
                *secret_approval = Some(id)
            }
            _ => unreachable!(),
        }
        without_undo(&repo, &action).unwrap();
        assert!(without_undo(&repo, &action).is_err());
        assert_eq!(fx.git(&["rev-list", "--count", "HEAD"]), if fixup { "2" } else { "3" });
        assert_eq!(fx.git(&["show", "HEAD:demo"]), "safe");
    }
}

#[cfg(unix)]
#[test]
fn fix_refuses_an_ambiguous_clean_filter_and_keeps_staging() {
    for removed in [false, true] {
        let (mut fx, repo, _) = setup(false);
        fx.git(&["config", "filter.hide.clean", "sed 's/.*/clean/'"]);
        fx.git(&["config", "filter.hide.required", "true"]);
        fx.write(".gitattributes", "demo filter=hide\n");
        fx.git(&["add", ".gitattributes"]);
        if removed {
            fx.git(&["commit", "-qm", "Rules"]);
            fx.git(&["rm", ".gitattributes"]);
        } else {
            std::fs::remove_file(fx.path().join(".gitattributes")).unwrap();
        }
        let head = fx.git(&["rev-parse", "HEAD"]);
        let error = repo.perform(&add(&repo)).unwrap_err();
        assert!(matches!(error, Error::Changed(_)), "{error:?}");
        assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
        assert_eq!(fx.git(&["show", ":demo"]) != "clean", removed);
        assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), ".gitattributes\ndemo");
    }
}

#[test]
fn fix_refuses_an_index_mode_that_only_would_drop() {
    let (mut fx, repo, head) = setup(true);
    fx.git(&["config", "core.filemode", "false"]);
    fx.git(&["update-index", "--chmod=+x", "demo"]);
    let staged = fx.git(&["write-tree"]);
    let err = repo.perform(&add(&repo)).unwrap_err();
    assert!(matches!(err, Error::Changed(_)), "{err:?}");
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(fx.git(&["write-tree"]), staged);
}

#[test]
fn fix_refuses_a_selected_deletion_that_also_names_a_directory() {
    let mut fx = Fixture::new();
    let head = fx.commit("demo", "old\n", "Base");
    fx.git(&["rm", "demo"]);
    fx.write("demo/sub", concat!("DB_PASSWORD", "=syntheticNested639\n"));
    fx.git(&["add", "demo/sub"]);
    let repo = Repo::open(fx.path()).unwrap();
    let index = fx.git(&["write-tree"]);
    assert!(matches!(repo.perform(&add(&repo)), Err(Error::Changed(_))));
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(fx.git(&["write-tree"]), index);
}
