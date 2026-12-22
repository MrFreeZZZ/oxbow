mod support;

use oxbow_core::{Action, Error, MergeMethod, Repo, config};
use support::Fixture;

// Hook policy is process-wide. Other squash tests must see a stable setting too.
static HOOK_POLICY: std::sync::RwLock<()> = std::sync::RwLock::new(());

fn fixture(conflict: bool) -> Fixture {
    let mut fx = Fixture::new();
    fx.commit("base", "base\n", "Root");
    fx.git(&["switch", "-q", "-c", "feature"]);
    fx.commit(
        "settings",
        concat!("DB_PASS", "WORD=", "syntheticSample789\n"),
        "Add settings",
    );
    fx.git(&["switch", "-q", "main"]);
    fx.commit(if conflict { "settings" } else { "other" }, "local\n", "Other work");
    fx
}

fn squash(message: Option<&str>) -> Action {
    Action::Merge {
        branch: "refs/heads/feature".into(),
        method: MergeMethod::Squash,
        message: message.map(String::from),
    }
}

const CONTINUE: Action = Action::Continue {
    message: None,
    secret_approval: None,
};

#[cfg(unix)]
fn hook(fx: &Fixture, name: &str, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    let path = fx.path().join(".git/hooks").join(name);
    std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

#[test]
fn squash_continue_preserves_input_and_hooks() {
    let _policy = HOOK_POLICY.write().unwrap();
    for hooks in [false, true] {
        config::set_run_hooks(hooks);
        for conflict in [true, false] {
            for input in [Some(" #123 demo "), Some("Title\n\n# details"), None] {
                let mut fx = fixture(conflict);
                fx.git(&["config", "commit.cleanup", "strip"]);
                #[cfg(unix)]
                hook(&fx, "pre-commit", "echo run >> .git/hook-runs");
                let repo = Repo::open(fx.path()).unwrap();
                let action = squash(input);
                let initial = &repo.plan(&action).unwrap().commands[1].args;
                assert_eq!(initial.iter().any(|a| a == "--no-verify"), !hooks);
                let expected = input.map(str::trim).unwrap_or("Add settings");
                if input.is_some() {
                    assert_eq!(initial.last().unwrap(), expected);
                } else {
                    assert_eq!(initial.last().unwrap(), "--no-edit");
                }
                let stopped = repo.perform(&action).unwrap_err();
                if conflict {
                    assert!(!fx.git(&["ls-files", "-u"]).is_empty());
                    fx.write("settings", concat!("DB_PASS", "WORD=", "syntheticSample789\n"));
                    fx.git(&["add", "settings"]);
                    assert!(matches!(repo.perform(&CONTINUE), Err(Error::Secrets(_))));
                } else {
                    assert!(matches!(stopped, Error::Secrets(_)), "{stopped:?}");
                }
                let repo = Repo::open(fx.path()).unwrap();
                let op = repo.operation().unwrap().unwrap();
                assert_eq!(op.message.as_deref(), Some(expected));
                assert_eq!(op.squash_source, Some(fx.git(&["rev-parse", "feature"])));
                let args = &repo.plan(&CONTINUE).unwrap().commands[0].args;
                assert_eq!(args.last().unwrap(), expected);
                assert_eq!(args.iter().any(|a| a == "--no-verify"), !hooks);
                fx.write("settings", "region=demo\n");
                fx.git(&["add", "settings"]);
                repo.perform(&CONTINUE).unwrap();
                assert_eq!(fx.git(&["log", "-1", "--format=%B"]), expected);
                #[cfg(unix)]
                assert_eq!(
                    std::fs::read_to_string(fx.path().join(".git/hook-runs")).unwrap_or_default(),
                    if hooks { "run\n" } else { "" }
                );
            }
        }
    }
}

#[test]
fn source_must_still_match_the_squashed_commit() {
    let _policy = HOOK_POLICY.read().unwrap();
    let mut fx = fixture(true);
    let repo = Repo::open(fx.path()).unwrap();
    let head = fx.git(&["rev-parse", "HEAD"]);
    let source = fx.git(&["rev-parse", "feature"]);
    repo.perform(&squash(Some("Title"))).unwrap_err();
    fx.write("settings", "region=demo\n");
    fx.git(&["add", "settings"]);
    fx.git(&["update-ref", "refs/heads/feature", &head, &source]);
    assert!(matches!(repo.perform(&CONTINUE), Err(Error::Changed(_))));
    fx.git(&["update-ref", "refs/heads/feature", &source, &head]);
    let replaced = format!("feature\n{head}\nuser\n");
    for note in [
        "feature\n",
        "feature\n1234567\nuser\n",
        "feature\nfeature\nuser\n",
        &replaced,
        "",
    ] {
        fx.write(".git/OXBOW_SQUASH_SOURCE", note);
        assert!(matches!(repo.perform(&CONTINUE), Err(Error::Git(_))), "{note:?}");
    }
    std::fs::remove_file(fx.path().join(".git/OXBOW_SQUASH_SOURCE")).unwrap();
    assert!(repo.perform(&CONTINUE).is_err());
    // Even an intact legacy label on its own cannot identify the original commit.
    std::fs::remove_file(fx.path().join(".git/OXBOW_SQUASH_START")).unwrap();
    fx.write(".git/OXBOW_SQUASH_SOURCE", "feature\n");
    assert!(matches!(repo.perform(&CONTINUE), Err(Error::Git(_))));
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "settings");
    repo.perform(&Action::Abort).unwrap();
}

#[cfg(unix)]
#[test]
fn incomplete_notes_leave_the_index_for_recovery() {
    let _policy = HOOK_POLICY.read().unwrap();
    for file in ["SQUASH_MSG", "OXBOW_SQUASH_SOURCE"] {
        let mut fx = fixture(false);
        let head = fx.git(&["rev-parse", "HEAD"]);
        hook(
            &fx,
            "post-merge",
            &format!("if test -f .git/{file}; then mv .git/{file} .git/saved; fi\nmkdir .git/{file}"),
        );
        let repo = Repo::open(fx.path()).unwrap();
        let err = repo.perform(&squash(Some("#123 demo"))).unwrap_err();
        assert!(err.to_string().contains(file), "{err:?}");
        std::fs::remove_dir(fx.path().join(".git").join(file)).unwrap();
        fx.write(".git/SQUASH_MSG", "fallback\n");
        fx.write("settings", "region=demo\n");
        fx.git(&["add", "settings"]);
        assert!(repo.perform(&CONTINUE).is_err());
        assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
        assert_eq!(fx.git(&["diff", "--cached", "--name-only"]), "settings");
        repo.perform(&Action::Abort).unwrap();
    }
}

#[test]
fn external_and_legacy_squashes_can_be_finished_manually() {
    let _policy = HOOK_POLICY.read().unwrap();
    for legacy in [false, true] {
        let mut fx = fixture(false);
        fx.git(&["merge", "--squash", "feature"]);
        if legacy {
            let source = fx.git(&["rev-parse", "feature"]);
            fx.write(".git/OXBOW_SQUASH_SOURCE", &format!("feature\n{source}\n"));
        }
        fx.write("settings", "region=demo\n");
        fx.git(&["add", "settings"]);
        let repo = Repo::open(fx.path()).unwrap();
        repo.perform(&CONTINUE).unwrap();
        assert_eq!(fx.git(&["log", "-1", "--format=%B"]), "Add settings");
    }
}

#[test]
fn no_undo_squash_cannot_lend_its_consent_to_continue() {
    let _policy = HOOK_POLICY.read().unwrap();
    let mut fx = fixture(false);
    let repo = Repo::open(fx.path()).unwrap();
    let head = fx.git(&["rev-parse", "HEAD"]);
    fx.write(".git/oxbow", "blocked");
    let merge = squash(Some("Original"));
    assert!(matches!(repo.perform(&merge), Err(Error::NoUndo(_, None))));
    let mut commands = Vec::new();
    let stopped = repo
        .perform_without_undo(
            &merge,
            &mut |event| {
                if let oxbow_core::ActionEvent::Command { display } = event {
                    commands.push(display);
                }
            },
            &Default::default(),
        )
        .unwrap_err();
    assert!(matches!(stopped, Error::Secrets(_)));
    assert!(repo.explain_failure(&merge, &stopped).secret_approval.is_none());
    let warning = repo.perform(&CONTINUE).unwrap_err();
    assert!(matches!(warning, Error::Secrets(_)));
    let approved = Action::Continue {
        message: None,
        secret_approval: Some(repo.explain_failure(&CONTINUE, &warning).secret_approval.unwrap()),
    };
    assert!(matches!(repo.perform(&approved), Err(Error::NoUndo(_, Some(_)))));
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
    let warning = repo
        .perform_without_undo(&approved, &mut |_| {}, &Default::default())
        .unwrap_err();
    assert!(matches!(warning, Error::Secrets(_)));
    let next = Action::Continue {
        message: None,
        secret_approval: Some(repo.explain_failure(&approved, &warning).secret_approval.unwrap()),
    };
    assert_ne!(approved, next);
    repo.perform_without_undo(
        &next,
        &mut |event| {
            if let oxbow_core::ActionEvent::Command { display } = event {
                commands.push(display);
            }
        },
        &Default::default(),
    )
    .unwrap();
    assert_eq!(commands.iter().filter(|cmd| cmd.contains(" merge ")).count(), 1);
    assert_eq!(commands.iter().filter(|cmd| cmd.contains(" commit ")).count(), 1);
    assert_eq!(fx.git(&["log", "-1", "--format=%s"]), "Original");
    assert_eq!(fx.git(&["rev-parse", "HEAD^"]), head);
}

#[cfg(unix)]
#[test]
fn squash_approval_is_spent_even_when_a_hook_refuses_the_commit() {
    let _policy = HOOK_POLICY.read().unwrap();
    let mut fx = fixture(false);
    let repo = Repo::open(fx.path()).unwrap();
    let head = fx.git(&["rev-parse", "HEAD"]);
    hook(&fx, "pre-commit", "echo run >> .git/hook-runs; exit 1");
    assert!(matches!(
        repo.perform(&squash(Some("Original"))),
        Err(Error::Secrets(_))
    ));
    let before = repo.operation_log().unwrap()[0].id.clone();
    let warning = repo.perform(&CONTINUE).unwrap_err();
    let approved = Action::Continue {
        message: None,
        secret_approval: Some(repo.explain_failure(&CONTINUE, &warning).secret_approval.unwrap()),
    };
    repo.perform(&approved).unwrap_err();
    assert_eq!(
        std::fs::read_to_string(fx.path().join(".git/hook-runs")).unwrap(),
        "run\n"
    );
    assert!(matches!(repo.perform(&approved), Err(Error::Changed(_))));
    assert_eq!(repo.operation().unwrap().unwrap().message.as_deref(), Some("Original"));
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
    repo.perform(&Action::Abort).unwrap();
    assert!(repo.operation().unwrap().is_none());
    assert_eq!(fx.git(&["status", "--porcelain"]), "");
    repo.perform(&Action::Restore {
        id: before,
        after: false,
    })
    .unwrap();
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(fx.git(&["status", "--porcelain"]), "");
}
