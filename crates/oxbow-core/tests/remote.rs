mod support;

use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use oxbow_core::console::{self, EntryKind};
use oxbow_core::{Action, ActionEvent, FailureKind, PullMode, Repo};
use support::Fixture;

#[test]
fn an_index_lock_identifies_each_worktree_without_changing_its_index_or_lock() {
    let mut fixture = Fixture::new();
    fixture.commit("a.txt", "one", "Init");
    let linked = tempfile::tempdir().unwrap();
    let worktree = linked.path().join("linked");
    fixture.git(&["worktree", "add", "-b", "linked", worktree.to_str().unwrap()]);

    let mut targets = Vec::new();
    for path in [fixture.path(), worktree.as_path(), worktree.as_path()] {
        let repo = Repo::open(path).unwrap();
        let index = repo
            .run(&oxbow_core::GitCommand::new([
                "rev-parse",
                "--path-format=absolute",
                "--git-path",
                "index",
            ]))
            .unwrap()
            .stdout;
        let index = std::path::Path::new(index.trim());
        let lock = index.with_extension("lock");
        std::fs::write(&lock, b"owned by another Git process").unwrap();
        std::fs::write(path.join("a.txt"), b"two").unwrap();
        let original = std::fs::read(index).unwrap();
        let action = Action::Stage {
            paths: vec!["a.txt".into()],
        };
        let (result, target) =
            console::scope_with_reference(Some(path), EntryKind::Action, "Stage File", || repo.perform(&action));
        targets.push(target.unwrap());
        let err = result.unwrap_err();
        let failure = serde_json::to_value(repo.explain_failure(&action, &err)).unwrap();
        assert_eq!(failure["kind"], "indexLock", "{err}");
        assert_eq!(failure["indexLock"], lock.to_str().unwrap());
        assert_eq!(std::fs::read(index).unwrap(), original);
        assert_eq!(std::fs::read(&lock).unwrap(), b"owned by another Git process");
    }
    let log = console::log_key(&console::log_file(fixture.path()).unwrap());
    let saved = console::entries(Some(worktree.as_path()));
    for target in &targets {
        assert_eq!(target.log, log);
        let entry = saved
            .iter()
            .find(|entry| entry.id == target.id && entry.time == target.time)
            .unwrap();
        assert_eq!(entry.title, "Stage File");
        assert!(entry.failed);
    }
    assert_ne!(targets[1].id, targets[2].id);
    console::clear(Some(fixture.path())).unwrap();
    assert!(console::entries(Some(worktree.as_path())).is_empty());
}

#[test]
fn another_git_lock_keeps_its_own_diagnostic() {
    let fixture = Fixture::new();
    let repo = Repo::open(fixture.path()).unwrap();
    let output = "error: could not lock ref 'refs/heads/index': Unable to create '/repo/.git/refs/heads/index.lock': File exists.";
    let action = Action::Stage {
        paths: vec!["a.txt".into()],
    };
    let err = oxbow_core::Error::Command {
        command: "git update-ref".into(),
        code: Some(128),
        output: output.into(),
    };
    let failure = serde_json::to_value(repo.explain_failure(&action, &err)).unwrap();
    assert_eq!(failure["kind"], "other");
    assert!(failure.get("indexLock").is_none());
    assert_eq!(failure["output"], output);
}

#[test]
fn an_index_lock_in_another_directory_gets_no_index_lock_recovery() {
    let fx = Fixture::new();
    let repo = Repo::open(fx.path()).unwrap();
    let err = oxbow_core::Error::Command {
        command: "git add".into(),
        code: Some(128),
        output: "fatal: Unable to create 'unrelated/index.lock': File exists.".into(),
    };
    let failure = repo.explain_failure(
        &Action::Stage {
            paths: vec!["file".into()],
        },
        &err,
    );
    assert_eq!(failure.kind, FailureKind::Other);
    assert!(failure.index_lock.is_none());
}

#[test]
fn fetch_credential_failure_distinguishes_ssh_auth_from_remote_denial() {
    let mut fx = Fixture::new();
    fx.git(&["remote", "add", "origin", "git@example.test:project"]);
    let repo = Repo::open(fx.path()).unwrap();
    let plan = repo.auto_fetch().unwrap();
    let failed = |output: &str| oxbow_core::Error::Command {
        command: "git fetch origin".into(),
        code: Some(128),
        output: output.into(),
    };
    let ssh = failed("git@example.test: Permission denied (publickey).");
    assert_eq!(plan.credential_failure(&ssh).unwrap().name(), "origin");
    assert!(
        plan.credential_failure(&failed("remote: git@example.test: Permission denied (publickey)."))
            .is_none()
    );
}

#[test]
fn timer_auth_failure_is_attributed_only_to_a_single_failed_remote() {
    let address = support::server(vec![
        ("/private/", "401 credentials required"),
        ("/forbidden/", "403 forbidden"),
    ]);
    let mut source = Fixture::new();
    let source_tip = source.commit("a.txt", "one", "Init");
    let mut local = Fixture::new();
    local.git(&["config", "credential.helper", ""]);
    local.git(&["remote", "add", "origin", &format!("{address}/private")]);
    local.git(&["remote", "add", "my-origin", source.path().to_str().unwrap()]);
    let repo = Repo::open(local.path()).unwrap();
    let plan = repo.auto_fetch().unwrap();
    let error = repo.run(&plan.command).unwrap_err();
    assert_eq!(
        plan.credential_failure(&error).map(|target| target.name()),
        Some("origin"),
        "{error}"
    );
    assert_eq!(
        oxbow_core::remote::successful_fetch_targets(&plan.targets, Some(&error))
            .iter()
            .map(|target| target.name())
            .collect::<Vec<_>>(),
        ["my-origin"]
    );

    let filtered = repo.auto_fetch_matching(|target| target.name() != "origin").unwrap();
    assert!(filtered.command.args.ends_with(&["--".into(), "my-origin".into()]));
    assert_eq!(filtered.targets.len(), 1);
    repo.run(&filtered.command).unwrap();
    assert_eq!(local.git(&["rev-parse", "refs/remotes/my-origin/main"]), source_tip);

    local.git(&["remote", "add", "other", &format!("{address}/missing")]);
    let repo = repo.reopen().unwrap();
    let plan = repo.auto_fetch().unwrap();
    let error = repo.run(&plan.command).unwrap_err();
    assert!(plan.credential_failure(&error).is_none(), "{error}");

    local.git(&["remote", "set-url", "origin", &format!("{address}/forbidden")]);
    let repo = repo.reopen().unwrap();
    let plan = repo.auto_fetch_matching(|target| target.name() == "origin").unwrap();
    let error = repo.run(&plan.command).unwrap_err();
    assert!(plan.credential_failure(&error).is_none(), "{error}");
    for output in [
        "Host key verification failed.",
        "Connection timed out",
        "Oxbow stopped it: timed out.",
    ] {
        assert!(
            plan.credential_failure(&oxbow_core::Error::Command {
                command: plan.command.display(),
                code: Some(128),
                output: output.into(),
            })
            .is_none()
        );
    }
}

#[test]
fn timer_fetch_uses_the_selected_remotes_even_if_more_are_added_before_git_runs() {
    let mut source = Fixture::new();
    source.commit("a.txt", "one", "Init");
    let url = source.path().to_str().unwrap();
    let mut fixture = Fixture::new();
    let repo = Repo::open(fixture.path()).unwrap();
    assert!(repo.auto_fetch().is_none());

    fixture.git(&["remote", "add", "origin", url]);
    fixture.git(&["config", "remote.origin.skipFetchAll", "true"]);
    let single = repo.reopen().unwrap().auto_fetch().unwrap();
    assert_eq!(single.remote.as_deref(), Some("origin"));
    assert_eq!(single.command.args.last().unwrap(), "origin");
    assert_eq!(single.targets.len(), 1);

    fixture.git(&["remote", "add", "mirror", url]);
    fixture.git(&["remote", "add", "peer", url]);
    let multiple = repo.reopen().unwrap().auto_fetch().unwrap();
    assert!(multiple.remote.is_none());
    assert_eq!(multiple.targets.len(), 2);
    fixture.git(&["remote", "add", "new", url]);
    repo.run(&multiple.command).unwrap();
    assert_eq!(
        fixture.git(&["for-each-ref", "--format=%(refname)", "refs/remotes/*/main"]),
        "refs/remotes/mirror/main\nrefs/remotes/peer/main"
    );
}

#[test]
fn fetch_targets_follow_the_worktrees_remote_configuration() {
    let mut fixture = Fixture::new();
    fixture.commit("a.txt", "one", "Init");
    fixture.git(&["remote", "add", "origin", "https://example.invalid/one"]);
    fixture.git(&["remote", "add", "mirror", "https://example.invalid/mirror"]);
    fixture.git(&["config", "remote.mirror.skipFetchAll", "true"]);
    fixture.git(&["config", "extensions.worktreeConfig", "true"]);
    let linked = fixture.path().parent().unwrap().join("linked");
    fixture.git(&["worktree", "add", "-qb", "linked", linked.to_str().unwrap()]);
    let repo = Repo::open(fixture.path()).unwrap();
    let linked_repo = Repo::open(&linked).unwrap();
    let all = repo.fetch_targets(None);
    assert!(all == repo.fetch_targets(Some("origin")));
    assert!(all != repo.fetch_targets(Some("mirror")));
    assert!(all == linked_repo.fetch_targets(None));
    let git = |args: &[&str]| {
        linked_repo
            .run(&oxbow_core::cli::GitCommand::new(args.iter().copied()))
            .unwrap()
            .stdout
    };
    let origin_url = || git(&["remote", "get-url", "origin"]).trim().to_owned();
    let origin_targets = || linked_repo.reopen().unwrap().fetch_targets(Some("origin"));
    git(&["config", "--worktree", "remote.mirror.skipDefaultUpdate", "false"]);
    assert!(all != linked_repo.reopen().unwrap().fetch_targets(None));
    git(&[
        "config",
        "--worktree",
        "remote.origin.url",
        "https://example.invalid/two",
    ]);
    assert_eq!(origin_url(), "https://example.invalid/one");
    assert!(all == origin_targets());
    git(&["config", "--worktree", "remote.origin.url", ""]);
    git(&[
        "config",
        "--worktree",
        "--add",
        "remote.origin.url",
        "https://example.invalid/two",
    ]);
    assert_eq!(origin_url(), "https://example.invalid/two");
    assert!(all != origin_targets());
    let main_id = all[0].pause_id();
    let linked_id = origin_targets()[0].pause_id();
    assert_ne!(linked_id, main_id);
    git(&[
        "config",
        "--worktree",
        "--add",
        "remote.origin.fetch",
        "+refs/heads/topic:refs/remotes/origin/special",
    ]);
    assert_ne!(origin_targets()[0].pause_id(), linked_id);
    assert_eq!(
        repo.reopen().unwrap().fetch_targets(Some("origin"))[0].pause_id(),
        main_id
    );
}

/// A bare repository standing in for GitHub, and two clones of it: ours and a teammate's.
struct Team {
    _remote: tempfile::TempDir,
    me: Fixture,
    kirill: Fixture,
}

impl Team {
    fn new() -> Self {
        Self::with_local(Fixture::new())
    }

    fn with_local(mut me: Fixture) -> Self {
        let remote = tempfile::tempdir().unwrap();
        let url = remote.path().join("acme.git");
        let status = std::process::Command::new("git")
            .args(["init", "-q", "--bare", "-b", "main"])
            .arg(&url)
            .status()
            .unwrap();
        assert!(status.success());
        let url = url.to_str().unwrap();

        me.commit("a.txt", "one\n", "Root");
        me.git(&["remote", "add", "origin", url]);
        me.git(&["push", "-q", "-u", "origin", "main"]);
        // These rewrite and force push main itself, which is protected by default.
        me.git(&["config", "oxbow.protectedBranches", ""]);

        let mut kirill = Fixture::new();
        kirill.git(&["remote", "add", "origin", url]);
        kirill.git(&["fetch", "-q", "origin"]);
        kirill.git(&["checkout", "-q", "-B", "main", "origin/main"]);
        kirill.git(&["config", "oxbow.protectedBranches", ""]);
        Team {
            _remote: remote,
            me,
            kirill,
        }
    }
}

fn push(set_upstream: bool) -> Action {
    Action::Push {
        expected_head: None,
        remote: "origin".into(),
        branch: "main".into(),
        upstream: "main".into(),
        set_upstream,
        force: false,
        lease: None,
        no_verify: false,
        submodules: false,
        merge_request: None,
    }
}

#[cfg(unix)]
#[test]
fn pull_logs_fetch_head_when_git_refuses_two_rebase_targets() {
    use std::os::unix::fs::PermissionsExt;
    use std::process::Command;

    const CHILD: &str = "OXBOW_TEST_PULL_MULTIPLE_TARGETS";
    if let Some(wrapper) = std::env::var_os(CHILD) {
        let mut team = Team::new();
        team.kirill.commit("theirs", "remote\n", "Remote update");
        team.kirill.git(&["push", "origin", "main"]);
        team.kirill.git(&["checkout", "-qb", "peer"]);
        team.kirill.commit("peer", "other\n", "Other branch");
        team.kirill.git(&["push", "origin", "peer"]);
        team.me.git(&["config", "pull.rebase", "true"]);
        team.me.git(&["fetch", "origin", "main"]);
        team.me.git(&["checkout", "-qb", "linked-base"]);
        let linked = team.me.path().parent().unwrap().join("linked");
        team.me
            .git(&["worktree", "add", "-qb", "linked", linked.to_str().unwrap(), "main"]);
        let marker = linked.join(".extra-target");
        oxbow_core::config::set_git_program(Some(wrapper.into()));
        let repo = Repo::open(&linked).unwrap();
        let base = repo.head().unwrap().commit;
        let pull = Action::Pull {
            remote: "origin".into(),
            branch: "main".into(),
            fetch_first: false,
            submodules: false,
            mode: Some(PullMode::Rebase),
        };
        let pull_and_push = Action::PullAndPush {
            expected_head: None,
            remote: "origin".into(),
            branch: "linked".into(),
            upstream: "main".into(),
            no_verify: false,
        };
        for action in [&pull, &pull_and_push] {
            std::fs::write(&marker, "").unwrap();
            let failure = oxbow_core::console::scope(
                Some(&linked),
                oxbow_core::console::EntryKind::Action,
                "Pull fixture",
                || {
                    repo.perform(action)
                        .map_err(|error| Box::new(repo.explain_failure(action, &error)))
                },
            )
            .unwrap_err();
            assert_eq!(serde_json::to_value(failure.kind).unwrap(), "pullMultipleBranches");
            assert!(failure.output.contains("Cannot rebase onto multiple branches."));
            assert_eq!(repo.head().unwrap().commit, base);
            let entries = oxbow_core::console::entries(Some(&linked));
            let entry = entries.iter().find(|entry| entry.title == "Pull fixture").unwrap();
            let note = entry.note.as_deref().unwrap();
            assert!(!entry.gitoxide);
            assert!(note.starts_with("FETCH_HEAD before:"), "{note}");
            assert!(
                note.contains("FETCH_HEAD after:") && note.contains("2 merge targets"),
                "{note}"
            );
            assert!(!note.contains("acme.git") && !note.contains("refs/heads"), "{note}");
            let own: Vec<_> = entry.commands.iter().filter(|command| command.role.is_none()).collect();
            assert_eq!(own.len(), 1);
            assert!(own[0].display.starts_with("git pull --rebase "));
        }
        std::fs::remove_file(marker).unwrap();
        repo.perform(&pull).unwrap();
        assert_ne!(repo.head().unwrap().commit, base);
        let id = repo.operation_log().unwrap()[0].id.clone();
        repo.perform(&Action::Restore { id, after: false }).unwrap();
        assert_eq!(repo.head().unwrap().commit, base);
        repo.perform(&pull_and_push).unwrap();
        assert_ne!(repo.head().unwrap().commit, base);
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    let wrapper = dir.path().join("git");
    let real = oxbow_core::config::find_on_path("git").unwrap();
    std::fs::write(
        &wrapper,
        r#"#!/bin/sh
shift 2
if [ "$1" = pull ] && [ -f .extra-target ]; then
    exec "$OXBOW_TEST_REAL_GIT" "$@" refs/heads/peer
fi
exec "$OXBOW_TEST_REAL_GIT" "$@"
"#,
    )
    .unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).unwrap();
    let out = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "pull_logs_fetch_head_when_git_refuses_two_rebase_targets"])
        .env(CHILD, wrapper)
        .env("OXBOW_TEST_REAL_GIT", real)
        .env("LC_ALL", "C")
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stdout));
}

#[test]
fn tracking_counts_commits_both_ways() {
    let mut team = Team::new();
    let repo = Repo::open(team.me.path()).unwrap();
    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!((tracking.remote.as_str(), tracking.branch.as_str()), ("origin", "main"));
    assert_eq!((tracking.ahead, tracking.behind), (0, 0));

    team.me.commit("b.txt", "mine\n", "Mine");
    team.kirill.commit("c.txt", "his\n", "His");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    repo.perform(&Action::Fetch {
        remote: Some("origin".into()),
    })
    .unwrap();
    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!((tracking.ahead, tracking.behind), (1, 1));
    // A fetch only moves origin/main, which an undo can't take back: it stays out of the log.
    assert!(repo.operation_log().unwrap().is_empty());

    // The history carries the same counts for the toolbar.
    let history = repo.history(&Default::default()).unwrap();
    assert_eq!(history.tracking.unwrap().behind, 1);
    assert_eq!(history.default_remote.as_deref(), Some("origin"));
}

/// Create Merge Request on GitLab: the push carries the options GitLab reads, and the server
/// gets them. The bare repository stands in for GitLab and prints what it got, as GitLab
/// prints the merge request's link.
#[test]
fn a_push_asks_gitlab_for_a_merge_request() {
    let mut team = Team::new();
    let remote = team.me.git(&["remote", "get-url", "origin"]);
    let status = std::process::Command::new("git")
        .args(["-C", &remote, "config", "receive.advertisePushOptions", "true"])
        .status()
        .unwrap();
    assert!(status.success());
    let hook = std::path::Path::new(&remote).join("hooks/post-receive");
    std::fs::write(
        &hook,
        "#!/bin/sh\ni=0\nwhile [ $i -lt \"$GIT_PUSH_OPTION_COUNT\" ]; do eval echo \"got \\$GIT_PUSH_OPTION_$i\"; i=$((i+1)); done\n",
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    team.me.git(&["checkout", "-q", "-b", "csv"]);
    team.me.commit("b.txt", "csv\n", "Export CSV");
    let repo = Repo::open(team.me.path()).unwrap();
    let action = Action::Push {
        expected_head: None,
        remote: "origin".into(),
        branch: "csv".into(),
        upstream: "csv".into(),
        set_upstream: true,
        force: false,
        lease: None,
        no_verify: false,
        submodules: false,
        merge_request: Some(oxbow_core::MergeRequest {
            target: "main".into(),
            title: "Export CSV".into(),
            draft: true,
            remove_source: true,
        }),
    };
    let plan = repo.plan(&action).unwrap();
    assert_eq!(
        plan.commands[0].display(),
        "git push -u -o merge_request.create -o merge_request.target=main -o 'merge_request.title=Draft: Export CSV' \
         -o merge_request.remove_source_branch origin refs/heads/csv:refs/heads/csv"
    );
    assert!(
        plan.commands[0]
            .comment
            .as_deref()
            .unwrap()
            .contains("GitLab opens a merge request into main")
    );

    let said = repo.perform(&action).unwrap();
    for option in [
        "merge_request.create",
        "merge_request.target=main",
        "merge_request.title=Draft: Export CSV",
        "merge_request.remove_source_branch",
    ] {
        assert!(said.contains(&format!("remote: got {option}")), "{option} in {said}");
    }
    assert_eq!(repo.tracking().unwrap().unwrap().branch, "csv");
}

/// A GitLab server of any name counts once the repository has GitLab's pipeline file; GitHub
/// never does, even for a mirror that keeps the file.
#[test]
fn a_gitlab_server_of_another_name_is_known_by_its_pipeline_file() {
    let mut me = Fixture::new();
    me.commit("a.txt", "one\n", "Root");
    me.git(&["remote", "add", "origin", "git@git.fintaxi.ru:team/auth.git"]);
    me.git(&["remote", "add", "mirror", "https://github.com/acme/auth.git"]);
    me.git(&["remote", "add", "lab", "http://code.local:8080/team/auth.git"]);
    let repo = Repo::open(me.path()).unwrap();
    assert!(repo.gitlab_projects(&[]).is_empty());

    // The pipeline is on another branch than the one checked out.
    me.git(&["checkout", "-q", "-b", "ci"]);
    me.commit(".gitlab-ci.yml", "test:\n  script: make\n", "Add the pipeline");
    me.git(&["checkout", "-q", "-"]);
    assert!(!me.path().join(".gitlab-ci.yml").exists());
    let projects = repo.gitlab_projects(&[]);
    let pages: Vec<(&str, &str)> = projects
        .iter()
        .map(|p| (p.remote.as_str(), p.web_url.as_str()))
        .collect();
    assert_eq!(
        pages,
        [
            ("origin", "https://git.fintaxi.ru/team/auth"),
            ("lab", "http://code.local:8080/team/auth")
        ]
    );
}

#[test]
fn an_edited_pushed_commit_is_pushed_with_a_lease() {
    let mut team = Team::new();
    team.me.commit("b.txt", "mine\n", "Yonder spider");
    team.me.git(&["push", "-q", "origin", "main"]);
    let pushed = team.me.git(&["rev-parse", "HEAD"]);
    let repo = Repo::open(team.me.path()).unwrap();
    assert_eq!(repo.tracking().unwrap().unwrap().rewritten, None);

    repo.perform(&Action::Reword {
        message: "Yandex spider".into(),
        no_verify: false,
    })
    .unwrap();
    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!((tracking.ahead, tracking.behind), (1, 1));
    assert_eq!(tracking.rewritten.as_deref(), Some(pushed.as_str()));

    let mut action = push(false);
    if let Action::Push { force, lease, .. } = &mut action {
        *force = true;
        *lease = tracking.rewritten.clone();
    }
    repo.perform(&action).unwrap();
    assert_eq!(
        team.me.git(&["log", "-1", "--format=%s", "origin/main"]),
        "Yandex spider"
    );
    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!((tracking.ahead, tracking.behind, tracking.rewritten), (0, 0, None));

    // A teammate's commit was never on this branch: that is something to pull, not to replace.
    team.kirill.git(&["pull", "-q", "--rebase", "origin", "main"]);
    team.kirill.commit("c.txt", "his\n", "His");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    team.me.commit("d.txt", "more\n", "More");
    repo.perform(&Action::Fetch {
        remote: Some("origin".into()),
    })
    .unwrap();
    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!((tracking.ahead, tracking.behind, tracking.rewritten), (1, 1, None));
}

#[test]
fn an_undone_pull_does_not_make_a_teammates_commit_look_rewritten() {
    let mut team = Team::new();
    team.kirill.commit("c.txt", "his\n", "His");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    let repo = Repo::open(team.me.path()).unwrap();
    team.me.git(&["pull", "-q", "--ff-only", "origin", "main"]);
    // Undo of the pull: the branch goes back, but its reflog still has Kirill's commit.
    team.me.git(&["reset", "-q", "--hard", "HEAD@{1}"]);
    team.me.commit("b.txt", "mine\n", "Mine");
    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!((tracking.ahead, tracking.behind), (1, 1));
    assert_eq!(tracking.rewritten, None);
}

#[test]
fn a_dropped_pushed_commit_is_pushed_away_with_a_lease() {
    let mut team = Team::new();
    team.me.commit("b.txt", "mine\n", "Oops");
    team.me.git(&["push", "-q", "origin", "main"]);
    let pushed = team.me.git(&["rev-parse", "HEAD"]);
    let repo = Repo::open(team.me.path()).unwrap();
    // Undo Commit: the branch goes back, nothing new on top.
    team.me.git(&["reset", "-q", "--soft", "HEAD~1"]);
    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!((tracking.ahead, tracking.behind), (0, 1));
    assert_eq!(tracking.rewritten.as_deref(), Some(pushed.as_str()));
    assert_eq!(tracking.replay, None);

    let mut action = push(false);
    if let Action::Push { force, lease, .. } = &mut action {
        *force = true;
        *lease = tracking.rewritten.clone();
    }
    repo.perform(&action).unwrap();
    assert_eq!(team.me.git(&["log", "-1", "--format=%s", "origin/main"]), "Root");
    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!((tracking.ahead, tracking.behind, tracking.rewritten), (0, 0, None));
}

/// Edit Message on a pushed commit, while Kirill pushes on top of its old version.
fn edited_under_a_teammate() -> (Team, Repo, String) {
    let mut team = Team::new();
    team.me.commit("b.txt", "mine\n", "Old message");
    team.me.git(&["push", "-q", "origin", "main"]);
    let old = team.me.git(&["rev-parse", "HEAD"]);
    let repo = Repo::open(team.me.path()).unwrap();
    repo.perform(&Action::Reword {
        message: "New message".into(),
        no_verify: false,
    })
    .unwrap();
    team.kirill.git(&["pull", "-q", "--rebase", "origin", "main"]);
    team.kirill.commit("c.txt", "his\n", "Peer change");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    (team, repo, old)
}

fn messages(team: &mut Team, rev: &str) -> String {
    team.me.git(&["log", "--format=%s", rev])
}

#[test]
fn commits_pushed_on_an_edited_one_are_copied_over_before_the_push() {
    let (mut team, repo, old) = edited_under_a_teammate();
    repo.perform(&Action::Fetch {
        remote: Some("origin".into()),
    })
    .unwrap();
    let tip = team.me.git(&["rev-parse", "origin/main"]);
    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!((tracking.ahead, tracking.behind), (1, 2));
    assert_eq!(tracking.rewritten.as_deref(), Some(tip.as_str()));
    let replay = tracking.replay.unwrap();
    assert_eq!(replay.base, old);
    assert_eq!(
        replay.commits.iter().map(|c| c.summary.as_str()).collect::<Vec<_>>(),
        ["Peer change"]
    );

    let action = Action::ReplayAndPush {
        expected_head: None,
        remote: "origin".into(),
        branch: "main".into(),
        upstream: "main".into(),
        base: replay.base,
        lease: tip,
        no_verify: false,
    };
    let plan = repo.plan(&action).unwrap();
    assert_eq!(plan.commands.len(), 2);
    assert!(
        plan.commands[0].display().starts_with("git cherry-pick "),
        "{}",
        plan.commands[0].display()
    );
    repo.perform(&action).unwrap();
    assert_eq!(messages(&mut team, "origin/main"), "Peer change\nNew message\nRoot");
    assert!(team.me.path().join("c.txt").exists());
    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!((tracking.ahead, tracking.behind, tracking.rewritten), (0, 0, None));
}

#[test]
fn a_stale_lease_after_an_edit_says_what_to_copy_over() {
    let (mut team, repo, old) = edited_under_a_teammate();
    // The last fetch was before Kirill's push: the lease is the old version.
    let mut action = push(false);
    if let Action::Push { force, lease, .. } = &mut action {
        *force = true;
        *lease = Some(old.clone());
    }
    let err = repo.perform(&action).unwrap_err();
    let failure = repo.explain_failure(&action, &err);
    assert_eq!(failure.kind, FailureKind::StaleLease);
    let tip = team.me.git(&["rev-parse", "origin/main"]);
    assert_eq!(failure.remote_tip.as_deref(), Some(tip.as_str()));
    let tracking = failure.tracking.unwrap();
    assert_eq!(tracking.rewritten.as_deref(), Some(tip.as_str()));
    assert_eq!(tracking.replay.unwrap().base, old);
    // The edited message is still the branch's, not lost to a rebase.
    assert_eq!(messages(&mut team, "main"), "New message\nRoot");
}

#[test]
fn a_copied_commit_resolved_by_hand_is_not_copied_again() {
    let mut team = Team::new();
    team.me.commit("b.txt", "mine\n", "Mine");
    team.me.git(&["push", "-q", "origin", "main"]);
    let old = team.me.git(&["rev-parse", "HEAD"]);
    team.kirill.git(&["pull", "-q", "--rebase", "origin", "main"]);
    team.kirill.commit("b.txt", "his\n", "His");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    // Amend with other contents: Kirill's change no longer applies cleanly.
    team.me.write("b.txt", "mine, better\n");
    team.me.git(&["commit", "-q", "-a", "--amend", "--no-edit"]);
    team.me.git(&["fetch", "-q", "origin"]);
    let tip = team.me.git(&["rev-parse", "origin/main"]);
    let repo = Repo::open(team.me.path()).unwrap();
    assert_eq!(repo.tracking().unwrap().unwrap().replay.unwrap().base, old);

    let action = Action::ReplayAndPush {
        expected_head: None,
        remote: "origin".into(),
        branch: "main".into(),
        upstream: "main".into(),
        base: old,
        lease: tip.clone(),
        no_verify: false,
    };
    let err = repo.perform(&action).unwrap_err();
    assert_eq!(repo.explain_failure(&action, &err).kind, FailureKind::Conflict);
    team.me.write("b.txt", "his, better\n");
    team.me.git(&["add", "b.txt"]);
    repo.perform(&Action::Continue {
        secret_approval: None,
        message: None,
    })
    .unwrap();

    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!(tracking.rewritten.as_deref(), Some(tip.as_str()));
    assert_eq!(tracking.replay, None);

    // Undo Commit takes the copy back: Kirill's change has to be copied again.
    team.me.git(&["reset", "-q", "--hard", "HEAD~1"]);
    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!(tracking.replay.unwrap().commits[0].id, tip);

    // The copy taken off may be gone from the repository too: still nothing copied.
    let copy = team.me.git(&["rev-parse", "HEAD@{1}"]);
    let object = team.me.path().join(".git/objects").join(&copy[..2]).join(&copy[2..]);
    std::fs::remove_file(object).unwrap();
    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!(tracking.replay.unwrap().commits[0].id, tip);
}

#[test]
fn an_aborted_copy_leaves_nothing_counted_as_copied() {
    let mut team = Team::new();
    team.me.commit("shared.txt", "original\n", "Original");
    team.me.git(&["push", "-q", "origin", "main"]);
    let old = team.me.git(&["rev-parse", "HEAD"]);
    team.kirill.git(&["pull", "-q", "--ff-only", "origin", "main"]);
    team.kirill.commit("shared.txt", "peer content\n", "Peer content");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    team.me.write("shared.txt", "my rewritten content\n");
    team.me.git(&["commit", "-q", "-a", "--amend", "-m", "Rewritten"]);
    team.me.git(&["fetch", "-q", "origin"]);
    let tip = team.me.git(&["rev-parse", "origin/main"]);
    let peer = team.me.git(&["log", "-1", "--format=%ae %ad", "--date=raw", &tip]);
    let repo = Repo::open(team.me.path()).unwrap();

    let action = replay(old.clone(), tip.clone());
    let err = repo.perform(&action).unwrap_err();
    assert_eq!(repo.explain_failure(&action, &err).kind, FailureKind::Conflict);
    repo.perform(&Action::Abort).unwrap();

    // Another commit, with the author email and time of Kirill's, proves nothing.
    let (email, date) = peer.split_once(' ').unwrap();
    team.me.write("unrelated.txt", "unrelated\n");
    team.me.git(&["add", "unrelated.txt"]);
    let author = format!("Kirill <{email}>");
    let date = format!("--date={date}");
    team.me
        .git(&["commit", "-q", "-m", "Unrelated work", "--author", &author, &date]);
    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!(
        tracking
            .replay
            .unwrap()
            .commits
            .iter()
            .map(|c| c.id.as_str())
            .collect::<Vec<_>>(),
        [tip.as_str()]
    );

    // Copy and Push copies it again (and stops on the same conflict): nothing is pushed.
    assert!(repo.perform(&replay(old, tip.clone())).is_err());
    assert_eq!(team.me.git(&["show", "origin/main:shared.txt"]), "peer content");
}

/// Kirill pushed three commits on top of a commit we then edited: the first two conflict with
/// our edit, the third applies cleanly.
fn two_conflicts_ahead() -> (Team, Repo, String, String, Vec<String>) {
    let mut team = Team::new();
    team.me.write("one.txt", "original\n");
    team.me.commit("two.txt", "original\n", "Original");
    team.me.git(&["push", "-q", "origin", "main"]);
    let old = team.me.git(&["rev-parse", "HEAD"]);
    team.kirill.git(&["pull", "-q", "--ff-only", "origin", "main"]);
    team.kirill.commit("one.txt", "peer one\n", "Peer one");
    team.kirill.commit("two.txt", "peer two\n", "Peer two");
    team.kirill.commit("three.txt", "peer three\n", "Peer three");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    team.me.write("one.txt", "my rewritten content\n");
    team.me.write("two.txt", "my rewritten content\n");
    team.me.git(&["commit", "-q", "-a", "--amend", "-m", "Rewritten"]);
    team.me.git(&["fetch", "-q", "origin"]);
    let tip = team.me.git(&["rev-parse", "origin/main"]);
    let peers = team.me.git(&["rev-list", "--reverse", &format!("{old}..{tip}")]);
    let peers = peers.lines().map(str::to_owned).collect();
    let repo = Repo::open(team.me.path()).unwrap();
    (team, repo, old, tip, peers)
}

fn still_to_copy(repo: &Repo) -> Vec<String> {
    let tracking = repo.tracking().unwrap().unwrap();
    tracking
        .replay
        .map(|replay| replay.commits.into_iter().map(|c| c.id).collect())
        .unwrap_or_default()
}

#[test]
fn a_copy_made_before_the_next_conflict_is_still_counted() {
    let (mut team, repo, old, tip, peers) = two_conflicts_ahead();
    let action = replay(old, tip.clone());
    let err = repo.perform(&action).unwrap_err();
    assert_eq!(repo.explain_failure(&action, &err).kind, FailureKind::Conflict);

    // Continue makes the copy of Peer one, then stops on Peer two's conflict.
    team.me.write("one.txt", "peer one, improved\n");
    team.me.git(&["add", "one.txt"]);
    let err = repo
        .perform(&Action::Continue {
            secret_approval: None,
            message: None,
        })
        .unwrap_err();
    let failure = repo.explain_failure(
        &Action::Continue {
            secret_approval: None,
            message: None,
        },
        &err,
    );
    assert_eq!(failure.kind, FailureKind::Conflict);
    assert_eq!(team.me.git(&["log", "-1", "--format=%s"]), "Peer one");
    assert_eq!(
        team.me.git(&["rev-parse", "CHERRY_PICK_HEAD"]),
        peers[1],
        "the second pick is still in progress"
    );
    assert_eq!(still_to_copy(&repo), peers[1..]);

    team.me.write("two.txt", "peer two, improved\n");
    team.me.git(&["add", "two.txt"]);
    repo.perform(&Action::Continue {
        secret_approval: None,
        message: None,
    })
    .unwrap();
    assert_eq!(still_to_copy(&repo), Vec::<String>::new());

    // Undo of the last two copies: only their sources have to be copied again.
    team.me.git(&["reset", "-q", "--hard", "HEAD~2"]);
    assert_eq!(team.me.git(&["log", "-1", "--format=%s"]), "Peer one");
    assert_eq!(still_to_copy(&repo), peers[1..]);
}

#[test]
fn a_continue_stopped_before_its_commit_counts_nothing_as_copied() {
    let (mut team, repo, old, tip, peers) = two_conflicts_ahead();
    assert!(repo.perform(&replay(old, tip)).is_err());
    let hook = team.me.path().join(".git/hooks/pre-commit");
    std::fs::write(&hook, "#!/bin/sh\necho 'lint failed' >&2\nexit 1\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    team.me.write("one.txt", "peer one, improved\n");
    team.me.git(&["add", "one.txt"]);
    let head = team.me.git(&["rev-parse", "HEAD"]);
    assert!(
        repo.perform(&Action::Continue {
            secret_approval: None,
            message: None
        })
        .is_err()
    );
    assert_eq!(team.me.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(still_to_copy(&repo), peers);

    // The conflict back in the file: Continue refuses, still nothing copied.
    std::fs::remove_file(&hook).unwrap();
    team.me.git(&["checkout", "-q", "-m", "--", "one.txt"]);
    assert!(
        repo.perform(&Action::Continue {
            secret_approval: None,
            message: None
        })
        .is_err()
    );
    assert_eq!(team.me.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(still_to_copy(&repo), peers);
}

fn replay(base: String, lease: String) -> Action {
    Action::ReplayAndPush {
        expected_head: None,
        remote: "origin".into(),
        branch: "main".into(),
        upstream: "main".into(),
        base,
        lease,
        no_verify: false,
    }
}

/// Copy and Push stopped on the conflict with Kirill's commit, its record of copies made
/// read-only: what comes next can't be noted in it.
#[cfg(unix)]
fn a_copy_whose_record_cant_be_written() -> (Team, Repo, std::path::PathBuf) {
    use std::os::unix::fs::PermissionsExt;
    let mut team = Team::new();
    team.me.commit("b.txt", "mine\n", "Mine");
    team.me.git(&["push", "-q", "origin", "main"]);
    let old = team.me.git(&["rev-parse", "HEAD"]);
    team.kirill.git(&["pull", "-q", "--rebase", "origin", "main"]);
    team.kirill.commit("b.txt", "his\n", "His");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    team.me.write("b.txt", "mine, better\n");
    team.me.git(&["commit", "-q", "-a", "--amend", "--no-edit"]);
    team.me.git(&["fetch", "-q", "origin"]);
    let tip = team.me.git(&["rev-parse", "origin/main"]);
    let repo = Repo::open(team.me.path()).unwrap();
    let action = replay(old, tip);
    let err = repo.perform(&action).unwrap_err();
    assert_eq!(repo.explain_failure(&action, &err).kind, FailureKind::Conflict);
    let record = team.me.path().join(".git/oxbow/replay");
    std::fs::set_permissions(&record, std::fs::Permissions::from_mode(0o444)).unwrap();
    (team, repo, record)
}

#[cfg(unix)]
fn writable(record: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(record, std::fs::Permissions::from_mode(0o644)).unwrap();
}

#[cfg(unix)]
#[test]
fn a_continue_whose_copy_cant_be_noted_is_still_in_the_operation_log() {
    let (mut team, repo, record) = a_copy_whose_record_cant_be_written();
    let logged = repo.operation_log().unwrap().len();
    let head = team.me.git(&["rev-parse", "HEAD"]);
    team.me.write("b.txt", "his, better\n");
    team.me.git(&["add", "b.txt"]);

    let err = repo
        .perform(&Action::Continue {
            secret_approval: None,
            message: None,
        })
        .unwrap_err();
    writable(&record);
    assert!(err.to_string().contains("replay"), "{err}");
    assert_ne!(team.me.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(repo.operation_log().unwrap().len(), logged + 1);
}

#[cfg(unix)]
#[test]
fn an_abort_whose_record_cant_be_tidied_is_still_in_the_operation_log() {
    let (team, repo, record) = a_copy_whose_record_cant_be_written();
    let logged = repo.operation_log().unwrap().len();

    assert!(repo.read_ref_target("CHERRY_PICK_HEAD").unwrap().is_some());
    let err = repo.perform(&Action::Abort).unwrap_err();
    writable(&record);
    assert!(err.to_string().contains("replay"), "{err}");
    assert_eq!(
        Repo::open(team.me.path())
            .unwrap()
            .read_ref_target("CHERRY_PICK_HEAD")
            .unwrap(),
        None
    );
    assert_eq!(repo.operation_log().unwrap().len(), logged + 1);
}

#[test]
fn a_teammates_commit_with_the_same_author_time_and_subject_is_still_copied() {
    let mut team = Team::new();
    team.me.commit("feature.txt", "feature\n", "Old message");
    team.me.git(&["push", "-q", "origin", "main"]);
    let old = team.me.git(&["rev-parse", "HEAD"]);
    team.kirill.git(&["pull", "-q", "--ff-only", "origin", "main"]);
    // Same author, same second, same subject, other changes.
    let when = "--date=@1700099999 +0000";
    team.me.git(&["commit", "-q", "--amend", "--only", "-m", "Fix", when]);
    team.kirill.write("peer.txt", "peer\n");
    team.kirill.git(&["add", "peer.txt"]);
    team.kirill.git(&["commit", "-q", "-m", "Fix", when]);
    team.kirill.git(&["push", "-q", "origin", "main"]);
    team.me.git(&["fetch", "-q", "origin"]);
    let tip = team.me.git(&["rev-parse", "origin/main"]);
    let repo = Repo::open(team.me.path()).unwrap();

    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!(tracking.rewritten.as_deref(), Some(tip.as_str()));
    let commits = tracking.replay.unwrap().commits;
    assert_eq!(
        commits.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
        [tip.as_str()]
    );

    repo.perform(&replay(old, tip)).unwrap();
    assert_eq!(
        team.me.git(&["ls-tree", "--name-only", "origin/main", "peer.txt"]),
        "peer.txt"
    );
    assert_eq!(team.me.git(&["log", "--format=%s", "origin/main"]), "Fix\nFix\nRoot");
}

#[test]
fn an_edited_message_on_a_pulled_commit_survives_a_teammates_push() {
    let mut team = Team::new();
    team.me.commit("b.txt", "mine\n", "Old message");
    team.me.git(&["push", "-q", "origin", "main"]);
    let old = team.me.git(&["rev-parse", "HEAD"]);
    // Kirill never pushed from his clone: the commit only came in with a pull.
    team.kirill.git(&["pull", "-q", "--ff-only", "origin", "main"]);
    let repo = Repo::open(team.kirill.path()).unwrap();
    repo.perform(&Action::Reword {
        message: "New message".into(),
        no_verify: false,
    })
    .unwrap();
    team.me.commit("c.txt", "peer\n", "Peer change");
    team.me.git(&["push", "-q", "origin", "main"]);
    team.kirill.git(&["fetch", "-q", "origin"]);
    let tip = team.kirill.git(&["rev-parse", "origin/main"]);

    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!(tracking.rewritten.as_deref(), Some(tip.as_str()));
    let replay_of = tracking.replay.unwrap();
    assert_eq!(replay_of.base, old);
    assert_eq!(
        replay_of.commits.iter().map(|c| c.summary.as_str()).collect::<Vec<_>>(),
        ["Peer change"]
    );

    repo.perform(&replay(old, tip)).unwrap();
    assert_eq!(
        team.kirill.git(&["log", "--format=%s", "origin/main"]),
        "Peer change\nNew message\nRoot"
    );
}

#[test]
fn a_teammates_push_on_unchanged_commits_is_still_a_plain_pull() {
    let mut team = Team::new();
    team.me.commit("b.txt", "mine\n", "Mine");
    team.me.git(&["push", "-q", "origin", "main"]);
    team.kirill.git(&["pull", "-q", "--rebase", "origin", "main"]);
    team.kirill.commit("c.txt", "his\n", "His");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    let repo = Repo::open(team.me.path()).unwrap();
    team.me.git(&["fetch", "-q", "origin"]);
    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!((tracking.ahead, tracking.behind, tracking.rewritten), (0, 1, None));
}

#[test]
fn push_streams_its_output() {
    let mut team = Team::new();
    team.me.commit("b.txt", "mine\n", "Mine");
    let repo = Repo::open(team.me.path()).unwrap();
    let mut events = Vec::new();
    repo.perform_with(&push(false), &mut |e| events.push(e), &Arc::new(AtomicBool::new(false)))
        .unwrap();
    assert_eq!(
        events[0],
        ActionEvent::Command {
            display: "git push origin refs/heads/main:refs/heads/main".into()
        }
    );
    assert!(
        events
            .iter()
            .any(|e| matches!(e, ActionEvent::Line(l) if l.text.contains("main -> main")))
    );
    assert_eq!(repo.tracking().unwrap().unwrap().ahead, 0);
}

#[test]
fn rejected_push_names_the_commits_in_the_way_and_pull_and_push_fixes_it() {
    let mut team = Team::new();
    team.me.commit("b.txt", "mine\n", "Mine");
    let his = team.kirill.commit("c.txt", "his\n", "His change");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    team.kirill.git(&["tag", "main", "HEAD^"]);
    team.kirill.git(&["push", "-q", "origin", "refs/tags/main"]);

    let repo = Repo::open(team.me.path()).unwrap();
    let error = repo.perform(&push(false)).unwrap_err();
    let failure = repo.explain_failure(&push(false), &error);
    assert_eq!(failure.kind, FailureKind::Rejected);
    assert_eq!(failure.incoming.len(), 1);
    assert_eq!(failure.incoming[0].summary, "His change");
    assert_eq!(failure.remote_tip.as_deref(), Some(his.as_str()));

    let both = Action::PullAndPush {
        expected_head: None,
        remote: "origin".into(),
        branch: "main".into(),
        upstream: "main".into(),
        no_verify: false,
    };
    let commands: Vec<String> = repo.plan(&both).unwrap().commands.iter().map(|c| c.display()).collect();
    assert_eq!(
        commands,
        [
            "git pull --rebase --autostash origin refs/heads/main",
            "git push origin refs/heads/main:refs/heads/main"
        ]
    );
    repo.perform(&both).unwrap();
    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!((tracking.ahead, tracking.behind), (0, 0));
    assert_eq!(team.me.git(&["log", "-1", "--format=%s", "HEAD~1"]), "His change");
}

#[test]
fn force_push_with_lease_refuses_when_the_remote_moved_again() {
    let mut team = Team::new();
    team.me.commit("b.txt", "mine\n", "Mine");
    let his = team.kirill.commit("c.txt", "his\n", "His change");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    let repo = Repo::open(team.me.path()).unwrap();
    let rejected = repo.perform(&push(false)).unwrap_err();
    let tip = repo.explain_failure(&push(false), &rejected).remote_tip.unwrap();
    assert_eq!(tip, his);

    // Kirill pushes once more before we force push: the lease must protect his new commit.
    team.kirill.commit("d.txt", "again\n", "His second change");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    let force = Action::Push {
        expected_head: None,
        remote: "origin".into(),
        branch: "main".into(),
        upstream: "main".into(),
        set_upstream: false,
        force: true,
        lease: Some(tip.clone()),
        no_verify: false,
        submodules: false,
        merge_request: None,
    };
    assert_eq!(
        repo.plan(&force).unwrap().commands[0].display(),
        format!("git push --force-with-lease=refs/heads/main:{tip} origin refs/heads/main:refs/heads/main")
    );
    let error = repo.perform(&force).unwrap_err();
    assert_eq!(repo.explain_failure(&force, &error).kind, FailureKind::StaleLease);

    // With the lease at the remote's real tip the push goes through and replaces his commits.
    let tip = repo.remote_tip("origin", "main").unwrap();
    let force = Action::Push {
        expected_head: None,
        remote: "origin".into(),
        branch: "main".into(),
        upstream: "main".into(),
        set_upstream: false,
        force: true,
        lease: Some(tip),
        no_verify: false,
        submodules: false,
        merge_request: None,
    };
    repo.perform(&force).unwrap();
    assert_eq!(
        team.kirill.git(&["ls-remote", "origin", "main"]).split('\t').next(),
        Some(team.me.git(&["rev-parse", "HEAD"]).as_str())
    );
}

#[test]
fn pushing_a_branch_ignores_tags_with_the_source_or_destination_name() {
    for upstream in ["preview", "deployment"] {
        let mut team = Team::new();
        team.me.git(&["tag", "preview"]);
        team.me.git(&["tag", "deployment"]);
        team.me
            .git(&["push", "origin", "refs/tags/preview", "refs/tags/deployment"]);
        let tag = team.me.git(&["rev-parse", "refs/tags/preview"]);
        team.me.git(&["switch", "-q", "-c", "preview"]);
        team.me.commit("new.txt", "new\n", "New work");
        let tip = team.me.git(&["rev-parse", "HEAD"]);
        let repo = Repo::open(team.me.path()).unwrap();
        let mut action = push(true);
        if let Action::Push {
            branch,
            upstream: target,
            ..
        } = &mut action
        {
            *branch = "preview".into();
            *target = upstream.into();
        }
        repo.perform(&action).unwrap();
        assert_eq!(repo.tracking().unwrap().unwrap().branch, upstream);
        assert_eq!(
            team.kirill
                .git(&["ls-remote", "--heads", "origin", upstream])
                .split_whitespace()
                .next(),
            Some(tip.as_str())
        );
        for name in ["preview", "deployment"] {
            assert_eq!(
                team.kirill
                    .git(&["ls-remote", "--tags", "origin", name])
                    .split_whitespace()
                    .next(),
                Some(tag.as_str())
            );
        }
    }
}

#[test]
fn history_keeps_tracking_after_terminal_push_when_a_tag_shares_the_branch_name() {
    let mut team = Team::new();
    team.me.git(&["switch", "-q", "-c", "preview"]);
    team.me.git(&["tag", "preview"]);
    team.me.git(&["push", "-q", "origin", "refs/tags/preview"]);
    let repo = Repo::open(team.me.path()).unwrap();
    assert!(repo.history(&Default::default()).unwrap().tracking.is_none());

    team.me
        .git(&["push", "-q", "-u", "origin", "refs/heads/preview:refs/heads/preview"]);
    let history = repo.history(&Default::default()).unwrap();
    let tracking = history.tracking.unwrap();
    assert_eq!(
        (tracking.remote.as_str(), tracking.branch.as_str()),
        ("origin", "preview")
    );
    assert_eq!((tracking.ahead, tracking.behind), (0, 0));
    let branch = history
        .refs
        .iter()
        .find(|r| r.name == "preview" && r.kind == oxbow_core::RefKind::Local)
        .unwrap();
    assert_eq!(branch.tracking.as_ref(), Some(&tracking));
    assert!(repo.branch_tracking().unwrap().contains_key("preview"));

    team.me.commit("new.txt", "new\n", "Local work");
    assert_eq!(repo.history(&Default::default()).unwrap().tracking.unwrap().ahead, 1);
    team.me
        .git(&["push", "-q", "origin", "refs/heads/preview:refs/heads/preview"]);
    assert_eq!(repo.history(&Default::default()).unwrap().tracking.unwrap().ahead, 0);

    team.kirill.git(&["fetch", "-q", "origin"]);
    team.kirill.git(&["switch", "-q", "-c", "preview", "origin/preview"]);
    team.kirill.commit("remote.txt", "remote\n", "Remote work");
    team.kirill
        .git(&["push", "-q", "origin", "refs/heads/preview:refs/heads/preview"]);
    team.me.git(&["fetch", "-q", "origin"]);
    assert_eq!(repo.history(&Default::default()).unwrap().tracking.unwrap().behind, 1);
    repo.perform(&Action::Pull {
        remote: "origin".into(),
        branch: "preview".into(),
        fetch_first: false,
        submodules: false,
        mode: Some(PullMode::Merge),
    })
    .unwrap();
    let tracking = repo.history(&Default::default()).unwrap().tracking.unwrap();
    assert_eq!((tracking.ahead, tracking.behind), (0, 0));
    assert_eq!(
        std::fs::read_to_string(team.me.path().join("remote.txt")).unwrap(),
        "remote\n"
    );
}

#[test]
fn commit_and_push_checks_the_reviewed_tip_checkout_and_destination_again() {
    let mut team = Team::new();
    let repo = Repo::open(team.me.path()).unwrap();
    let original = team.me.git(&["rev-parse", "origin/main"]);
    team.me.commit("reviewed.txt", "one", "Reviewed");
    let reviewed = team.me.git(&["rev-parse", "HEAD"]);
    let mut action = push(false);
    if let Action::Push { expected_head, .. } = &mut action {
        *expected_head = Some(reviewed.clone());
    }
    let plan = repo.plan(&action).unwrap();
    assert_eq!(
        plan.commands[0].display(),
        format!("git push origin {reviewed}:refs/heads/main")
    );
    team.me.git(&["switch", "-q", "-c", "elsewhere"]);
    assert!(matches!(
        repo.perform(&action),
        Err(oxbow_core::error::Error::Changed(_))
    ));
    team.me.git(&["switch", "-q", "main"]);
    team.me.git(&["config", "branch.main.merge", "refs/heads/another"]);
    assert!(matches!(
        repo.perform(&action),
        Err(oxbow_core::error::Error::Changed(_))
    ));
    team.me.git(&["config", "branch.main.merge", "refs/heads/main"]);
    team.me.commit("other.txt", "two", "External commit");
    assert!(matches!(
        repo.perform(&action),
        Err(oxbow_core::error::Error::Changed(_))
    ));
    assert!(repo.operation_log().unwrap().is_empty());
    team.kirill.git(&["fetch", "-q", "origin"]);
    assert_eq!(team.kirill.git(&["rev-parse", "origin/main"]), original);
    // Even if the branch moves after the final check, the command sends only the reviewed tip.
    repo.run(&plan.commands[0]).unwrap();
    team.kirill.git(&["fetch", "-q", "origin"]);
    assert_eq!(team.kirill.git(&["rev-parse", "origin/main"]), reviewed);
}

#[test]
fn publishing_a_branch_sets_its_upstream() {
    let mut team = Team::new();
    team.me.git(&["switch", "-q", "-c", "feature/csv"]);
    team.me.commit("csv.rs", "fn csv() {}\n", "CSV export");
    let repo = Repo::open(team.me.path()).unwrap();
    assert!(repo.tracking().unwrap().is_none());
    let publish = Action::Push {
        expected_head: repo.head().unwrap().commit,
        remote: "origin".into(),
        branch: "feature/csv".into(),
        upstream: "feature/csv".into(),
        set_upstream: true,
        force: false,
        lease: None,
        no_verify: false,
        submodules: false,
        merge_request: None,
    };
    assert_eq!(
        repo.plan(&publish).unwrap().commands[0].display(),
        "git push -u origin refs/heads/feature/csv:refs/heads/feature/csv"
    );
    repo.perform(&publish).unwrap();
    let tracking = repo.tracking().unwrap().unwrap();
    assert_eq!(tracking.branch, "feature/csv");
}

#[test]
fn pull_fetches_every_branch_first_when_asked() {
    let mut team = Team::new();
    team.kirill.git(&["checkout", "-q", "-b", "feature/csv"]);
    team.kirill.commit("csv.txt", "csv\n", "CSV");
    team.kirill.git(&["push", "-q", "origin", "feature/csv"]);
    team.kirill.git(&["checkout", "-q", "main"]);
    team.kirill.commit("c.txt", "his\n", "His");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    let repo = Repo::open(team.me.path()).unwrap();
    let pull = |fetch_first| Action::Pull {
        remote: "origin".into(),
        branch: "main".into(),
        fetch_first,
        submodules: false,
        mode: None,
    };

    // git pull alone only brings origin/main up to date.
    let plain = repo.plan(&pull(false)).unwrap().commands;
    assert_eq!(plain.len(), 1);
    repo.perform(&pull(false)).unwrap();
    assert_eq!(team.me.git(&["log", "-1", "--format=%s"]), "His");
    assert!(
        team.me
            .git(&["branch", "-r"])
            .lines()
            .all(|b| b.trim() != "origin/feature/csv")
    );

    let first = repo.plan(&pull(true)).unwrap().commands;
    assert_eq!(first[0].args, ["fetch", "--prune", "origin"]);
    assert_eq!(first[1].args[0], "pull");
    repo.perform(&pull(true)).unwrap();
    assert!(
        team.me
            .git(&["branch", "-r"])
            .lines()
            .any(|b| b.trim() == "origin/feature/csv")
    );
}

fn rebase_pull(fetch_first: bool) -> Action {
    Action::Pull {
        remote: "origin".into(),
        branch: "main".into(),
        fetch_first,
        submodules: false,
        mode: Some(PullMode::Rebase),
    }
}

#[test]
fn pull_rebase_updates_local_branches_when_the_backup_is_already_upstream() {
    let mut team = Team::new();
    let base = team.me.git(&["rev-parse", "HEAD"]);
    team.me.git(&["branch", "backup/main-before-rebase"]);
    team.me.git(&["config", "rebase.updateRefs", "true"]);
    let first = team.me.commit("b.txt", "mine\n", "First");
    team.me.git(&["branch", "topic"]);
    team.me.commit("b.txt", "more\n", "Second");
    team.kirill.commit("c.txt", "new\n", "Upstream");
    team.kirill.git(&["push", "-q", "origin", "main"]);

    let repo = Repo::open(team.me.path()).unwrap();
    let pull = rebase_pull(false);
    let plan = repo.plan(&pull).unwrap();
    let shown = serde_json::to_value(&plan.commands).unwrap();
    assert_eq!(shown[0]["args"][0], "fetch");
    assert_eq!(shown[1]["pullTracking"], "refs/remotes/origin/main");
    assert!(plan.commands.iter().all(|command| {
        !command
            .args
            .iter()
            .any(|arg| arg == "--no-update-refs" || arg == "rebase.updateRefs=false")
            && !command
                .comment
                .as_deref()
                .unwrap_or_default()
                .contains("Only the current branch moves")
    }));
    repo.perform(&pull).unwrap();
    assert_eq!(team.me.git(&["rev-parse", "backup/main-before-rebase"]), base);
    let topic = team.me.git(&["rev-parse", "topic"]);
    assert_ne!(topic, first);
    assert_eq!(topic, team.me.git(&["rev-parse", "HEAD^"]));
}

#[test]
fn pull_rebase_keeps_a_backup_when_the_remote_rewrites_the_shared_history() {
    for fetch_first in [false, true] {
        let mut team = Team::new();
        let saved = team.me.commit("shared", "shared\n", "Shared");
        team.me.git(&["branch", "backup/main-before-rebase"]);
        team.me.git(&["switch", "-qc", "upstream"]);
        team.me.commit("old", "old\n", "Old upstream");
        team.me.git(&["push", "-q", "origin", "HEAD:main"]);
        team.me.git(&["switch", "-q", "main"]);
        team.me.commit("local", "local\n", "Local");
        team.me.git(&["config", "rebase.updateRefs", "true"]);

        // The backup was shared, but never a remote tip Git could use as a fork point.
        let replacement = team.kirill.commit("new", "new\n", "Rewritten upstream");
        team.kirill.git(&["push", "-qf", "origin", "main"]);
        let repo = Repo::open(team.me.path()).unwrap();
        repo.perform(&rebase_pull(fetch_first)).unwrap();
        assert_eq!(team.me.git(&["rev-parse", "HEAD~2"]), replacement);
        assert_eq!(team.me.git(&["show", "HEAD:local"]), "local");
        assert_eq!(team.me.git(&["show", "HEAD:shared"]), "shared");
        assert_eq!(
            team.me.git(&["rev-parse", "backup/main-before-rebase"]),
            saved,
            "fetch_first={fetch_first}"
        );
    }
}

#[test]
fn pull_rebase_keeps_a_backup_with_a_valueless_update_refs_setting() {
    let mut team = Team::new();
    let mine = team.me.commit("b.txt", "mine\n", "Mine");
    team.me.git(&["branch", "backup/main-before-rebase"]);
    let path = team.me.path().join(".git/config");
    let config = std::fs::read_to_string(&path).unwrap();
    std::fs::write(&path, format!("{config}\n[rebase]\n\tupdateRefs\n")).unwrap();
    team.kirill.commit("c.txt", "new\n", "Upstream");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    let repo = Repo::open(team.me.path()).unwrap();
    assert!(repo.plan(&rebase_pull(false)).unwrap().commands.iter().any(|command| {
        command
            .args
            .iter()
            .any(|arg| arg == "--no-update-refs" || arg == "rebase.updateRefs=false")
    }));
    repo.perform(&rebase_pull(false)).unwrap();
    assert_ne!(team.me.git(&["rev-parse", "HEAD"]), mine);
    assert_eq!(team.me.git(&["rev-parse", "backup/main-before-rebase"]), mine);
}

#[test]
fn pull_rebase_does_not_resurrect_a_replaced_upstream_tip() {
    let mut team = Team::new();
    let old = team.me.commit("old", "old\n", "Former upstream");
    team.me.git(&["push", "-q", "origin", "main"]);
    team.me.git(&["branch", "backup/main-before-rebase"]);
    team.me.git(&["config", "rebase.updateRefs", "true"]);
    let local = team.me.commit("local", "local\n", "Local");
    team.me.git(&["branch", "topic"]);
    let new = team.kirill.commit("new", "new\n", "Replacement");
    team.kirill.git(&["push", "-qf", "origin", "main"]);

    let repo = Repo::open(team.me.path()).unwrap();
    repo.perform(&rebase_pull(false)).unwrap();
    assert_eq!(team.me.git(&["rev-parse", "HEAD^"]), new);
    assert!(!team.me.path().join("old").exists());
    assert_eq!(team.me.git(&["rev-parse", "backup/main-before-rebase"]), old);
    assert_ne!(team.me.git(&["rev-parse", "topic"]), local);
    assert_eq!(
        team.me.git(&["rev-parse", "topic"]),
        team.me.git(&["rev-parse", "HEAD"])
    );
}

#[test]
fn pull_and_push_uses_the_checked_commit_even_if_another_fetch_replaces_fetch_head() {
    let mut team = Team::new();
    team.me.git(&["branch", "backup/main-before-rebase"]);
    team.me.git(&["config", "rebase.updateRefs", "true"]);
    let saved = team.me.git(&["rev-parse", "HEAD"]);
    team.me.commit("local", "local\n", "Local");
    let incoming = team.kirill.commit("new", "new\n", "New upstream");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    team.kirill.git(&["push", "-q", "origin", "HEAD^:refs/heads/other"]);
    let repo = Repo::open(team.me.path()).unwrap();
    let mut changed = false;
    let mut on_event = |event| {
        if let ActionEvent::Command { display } = event
            && display.starts_with("git rebase ")
        {
            assert!(display.contains(&incoming));
            team.me.git(&["fetch", "-q", "origin", "refs/heads/other"]);
            assert_eq!(team.me.git(&["rev-parse", "FETCH_HEAD"]), saved);
            changed = true;
        }
    };
    let action = Action::PullAndPush {
        expected_head: None,
        remote: "origin".into(),
        branch: "main".into(),
        upstream: "main".into(),
        no_verify: false,
    };
    repo.perform_with(&action, &mut on_event, &Default::default()).unwrap();
    assert!(changed);
    assert_eq!(team.me.git(&["rev-parse", "HEAD^"]), incoming);
    assert_eq!(
        team.me.git(&["rev-parse", "origin/main"]),
        team.me.git(&["rev-parse", "HEAD"])
    );
    assert_eq!(team.me.git(&["rev-parse", "backup/main-before-rebase"]), saved);
}

#[test]
fn pull_rebase_without_autostash_refuses_tracked_changes_before_fast_forward() {
    for (staged, overlap) in [(false, false), (true, false), (false, true)] {
        let mut team = Team::new();
        let head = team.me.git(&["rev-parse", "HEAD"]);
        team.me.git(&["branch", "backup/main-before-rebase"]);
        team.me.git(&["config", "rebase.updateRefs", "true"]);
        team.me.git(&["config", "rebase.autoStash", "false"]);
        team.me
            .git(&["config", "merge.autoStash", if overlap { "true" } else { "false" }]);
        team.me.write("a.txt", "local\n");
        if staged {
            team.me.git(&["add", "a.txt"]);
        }
        let index = team.me.git(&["ls-files", "--stage"]);
        team.kirill
            .commit(if overlap { "a.txt" } else { "b.txt" }, "remote\n", "Upstream");
        team.kirill.git(&["push", "-q", "origin", "main"]);

        let repo = Repo::open(team.me.path()).unwrap();
        let error = repo.perform(&rebase_pull(true)).unwrap_err();
        assert!(error.to_string().contains("Commit or stash"), "{error}");
        assert_eq!(team.me.git(&["rev-parse", "HEAD"]), head);
        assert_eq!(team.me.git(&["rev-parse", "backup/main-before-rebase"]), head);
        assert_eq!(team.me.git(&["ls-files", "--stage"]), index);
        assert_eq!(std::fs::read(team.me.path().join("a.txt")).unwrap(), b"local\n");
        assert!(!team.me.path().join("b.txt").exists());
        assert!(team.me.git(&["stash", "list"]).is_empty());
    }
}

#[test]
fn pull_and_push_without_autostash_stops_if_a_file_changes_during_fetch() {
    let mut team = Team::new();
    let head = team.me.git(&["rev-parse", "HEAD"]);
    team.me.git(&["branch", "backup/main-before-rebase"]);
    team.me.git(&["config", "rebase.updateRefs", "true"]);
    team.me.git(&["config", "rebase.autoStash", "false"]);
    team.kirill.commit("b.txt", "remote\n", "Upstream");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    let repo = Repo::open(team.me.path()).unwrap();
    let action = Action::PullAndPush {
        expected_head: None,
        remote: "origin".into(),
        branch: "main".into(),
        upstream: "main".into(),
        no_verify: false,
    };
    let mut on_event = |event| {
        if let ActionEvent::Command { display } = event {
            assert!(display.starts_with("git fetch "), "{display}");
            team.me.write("a.txt", "edited during fetch\n");
        }
    };
    let error = repo
        .perform_with(&action, &mut on_event, &Default::default())
        .unwrap_err();
    assert!(error.to_string().contains("Commit or stash"), "{error}");
    assert_eq!(team.me.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(
        std::fs::read(team.me.path().join("a.txt")).unwrap(),
        b"edited during fetch\n"
    );
}

#[test]
fn pull_rebase_without_autostash_allows_unrelated_untracked_files() {
    let mut team = Team::new();
    team.me.git(&["branch", "backup/main-before-rebase"]);
    team.me.git(&["config", "rebase.updateRefs", "true"]);
    team.me.git(&["config", "rebase.autoStash", "false"]);
    team.me.git(&["config", "merge.autoStash", "true"]);
    team.me.write("notes", "draft\n");
    let new = team.kirill.commit("a.txt", "remote\n", "Upstream");
    team.kirill.git(&["push", "-q", "origin", "main"]);

    let repo = Repo::open(team.me.path()).unwrap();
    repo.perform(&rebase_pull(false)).unwrap();
    assert_eq!(team.me.git(&["rev-parse", "HEAD"]), new);
    assert_eq!(std::fs::read(team.me.path().join("notes")).unwrap(), b"draft\n");
    assert!(team.me.git(&["stash", "list"]).is_empty());
}

#[test]
fn pull_rebase_with_a_backup_fast_forwards_and_keeps_uncommitted_work() {
    let mut team = Team::new();
    let saved = team.me.git(&["rev-parse", "HEAD"]);
    team.me.git(&["branch", "backup/main-before-rebase"]);
    team.me.git(&["config", "rebase.updateRefs", "true"]);
    team.me.write("a.txt", "unfinished\n");
    let new = team.kirill.commit("new", "new\n", "New upstream");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    let repo = Repo::open(team.me.path()).unwrap();
    repo.perform(&rebase_pull(true)).unwrap();
    assert_eq!(team.me.git(&["rev-parse", "HEAD"]), new);
    assert_eq!(team.me.git(&["rev-parse", "backup/main-before-rebase"]), saved);
    assert_eq!(
        std::fs::read_to_string(team.me.path().join("a.txt")).unwrap(),
        "unfinished\n"
    );
}

#[test]
fn merge_or_rebase_picked_for_one_pull_wins_over_the_setting() {
    let mut team = Team::new();
    let mine = team.me.commit("b.txt", "mine\n", "Mine");
    team.kirill.commit("c.txt", "his\n", "His");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    let pull = |mode| Action::Pull {
        remote: "origin".into(),
        branch: "main".into(),
        fetch_first: false,
        submodules: false,
        mode,
    };

    // Rebase is the setting, Merge… asked for this one: the sheet and the run both merge.
    team.me.git(&["config", "pull.rebase", "true"]);
    let repo = Repo::open(team.me.path()).unwrap();
    assert!(
        repo.plan(&pull(None)).unwrap().commands[0]
            .args
            .contains(&"--rebase".to_owned())
    );
    let merge = repo.plan(&pull(Some(PullMode::Merge))).unwrap().commands;
    assert!(merge[0].args.contains(&"--no-rebase".to_owned()));
    repo.perform(&pull(Some(PullMode::Merge))).unwrap();
    assert_eq!(
        team.me
            .git(&["rev-list", "--parents", "-n1", "HEAD"])
            .split(' ')
            .count(),
        3
    );
    team.me.git(&["merge-base", "--is-ancestor", &mine, "HEAD"]);

    // And the other way round.
    team.me.git(&["config", "pull.rebase", "false"]);
    let repo = Repo::open(team.me.path()).unwrap();
    let rebase = repo.plan(&pull(Some(PullMode::Rebase))).unwrap().commands;
    assert!(rebase[0].args.contains(&"--rebase".to_owned()));
}

#[test]
fn pull_conflict_is_recognized_and_can_be_aborted() {
    let mut team = Team::new();
    team.me.commit("a.txt", "mine\n", "Mine");
    team.kirill.commit("a.txt", "his\n", "His");
    team.kirill.git(&["push", "-q", "origin", "main"]);
    let repo = Repo::open(team.me.path()).unwrap();
    let pull = Action::Pull {
        remote: "origin".into(),
        branch: "main".into(),
        fetch_first: false,
        submodules: false,
        mode: None,
    };
    let error = repo.perform(&pull).unwrap_err();
    assert_eq!(repo.explain_failure(&pull, &error).kind, FailureKind::Conflict);
    repo.perform(&Action::AbortRebase).unwrap();
    assert_eq!(team.me.git(&["log", "-1", "--format=%s"]), "Mine");
}

#[cfg(unix)]
#[test]
fn a_failing_pre_push_hook_is_recognized_and_can_be_skipped() {
    use std::os::unix::fs::PermissionsExt;
    let mut team = Team::new();
    team.me.commit("b.txt", "mine\n", "Mine");
    let hook = team.me.path().join(".git/hooks/pre-push");
    std::fs::write(&hook, "#!/bin/sh\necho 'tests failed' >&2\nexit 1\n").unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    let repo = Repo::open(team.me.path()).unwrap();
    let error = repo.perform(&push(false)).unwrap_err();
    let failure = repo.explain_failure(&push(false), &error);
    assert_eq!(failure.kind, FailureKind::Hook);
    assert!(failure.output.contains("tests failed"));

    let skip = Action::Push {
        expected_head: None,
        remote: "origin".into(),
        branch: "main".into(),
        upstream: "main".into(),
        set_upstream: false,
        force: false,
        lease: None,
        no_verify: true,
        submodules: false,
        merge_request: None,
    };
    repo.perform(&skip).unwrap();
    assert_eq!(repo.tracking().unwrap().unwrap().ahead, 0);
}

#[test]
fn a_tag_named_like_an_option_is_pushed_as_a_tag() {
    let mut team = Team::new();
    // A valid tag name that git push would read as `--receive-pack=touch` after `tag`.
    team.me.git(&["update-ref", "refs/tags/--receive-pack=touch", "HEAD"]);
    team.me.git(&["tag", "tag"]);
    team.me.git(&["tag", "v1"]);
    let repo = Repo::open(team.me.path()).unwrap();
    repo.perform(&Action::PushTags {
        remote: "origin".into(),
        names: vec!["--receive-pack=touch".into(), "v1".into()],
    })
    .unwrap();
    let tags = team.kirill.git(&["ls-remote", "--tags", "origin"]);
    assert!(tags.contains("refs/tags/--receive-pack=touch"), "{tags}");
    assert!(tags.contains("refs/tags/v1"), "{tags}");
    repo.perform(&Action::DeleteTag {
        name: "--receive-pack=touch".into(),
        remote: Some("origin".into()),
    })
    .unwrap();
    assert!(
        !team
            .kirill
            .git(&["ls-remote", "--tags", "origin"])
            .contains("receive-pack")
    );
}

#[test]
fn protected_pull_pins_the_tracking_tip_even_outside_the_fetch_mapping() {
    for narrow in [true, false] {
        let mut team = Team::new();
        let base = team.kirill.git(&["rev-parse", "HEAD"]);
        team.kirill.commit("old", "old", "Old upstream");
        team.kirill.git(&["push", "origin", "main"]);
        team.kirill.git(&["push", "origin", "HEAD:refs/heads/other"]);
        let url = team.me.git(&["remote", "get-url", "origin"]);
        let mut clone = Fixture::new();
        clone.git(&[
            "clone",
            "-q",
            "--single-branch",
            "-b",
            if narrow { "other" } else { "main" },
            &url,
            "single",
        ]);
        clone.path = clone.path.join("single");
        clone.git(&["config", "user.name", "Alexander"]);
        clone.git(&["config", "user.email", "alexander@example.com"]);
        clone.git(&["config", "rebase.updateRefs", "true"]);
        if narrow {
            clone.git(&["fetch", "origin", "refs/heads/main:refs/remotes/origin/main"]);
        } else {
            clone.git(&[
                "config",
                "remote.origin.fetch",
                "refs/heads/main:refs/remotes/origin/main",
            ]);
        }
        let mine = clone.commit("mine", "mine", "Mine");
        clone.git(&["branch", "backup/main-before-rebase"]);
        clone.git(&["pack-refs", "--all"]);
        team.kirill.git(&["switch", "-c", "replacement", &base]);
        let new = team.kirill.commit("new", "new", "New upstream");
        team.kirill.git(&["push", "origin", "+HEAD:main"]);
        let repo = Repo::open(clone.path()).unwrap();
        let action = rebase_pull(false);
        assert!(
            repo.plan(&action).unwrap().commands[0]
                .args
                .contains(&"+refs/heads/main:refs/remotes/origin/main".to_owned())
        );
        repo.perform(&action).unwrap();
        assert_eq!(clone.git(&["rev-parse", "HEAD^"]), new);
        assert_eq!(clone.git(&["rev-parse", "origin/main"]), new);
        assert_eq!(clone.git(&["rev-parse", "backup/main-before-rebase"]), mine);
    }
}

#[test]
fn push_requires_a_complete_nonzero_lease_and_an_unambiguous_destination() {
    let team = Team::new();
    let repo = Repo::open(team.me.path()).unwrap();
    let plan = |branch: &str, lease: String| {
        repo.plan(&Action::Push {
            expected_head: None,
            remote: "origin".into(),
            branch: "main".into(),
            upstream: branch.into(),
            set_upstream: false,
            force: true,
            lease: Some(lease),
            no_verify: false,
            submodules: false,
            merge_request: None,
        })
    };
    let sha = repo.head().unwrap().commit.unwrap();
    let wrong = if sha.len() == 40 {
        format!("{sha}{}", "a".repeat(24))
    } else {
        sha[..40].to_string()
    };
    assert!(plan("main", wrong).is_err());
    assert!(
        plan("main", sha.clone()).unwrap().commands[0]
            .args
            .contains(&format!("--force-with-lease=refs/heads/main:{sha}"))
    );
    assert!(plan("main:other", sha).is_err());
    for id in ["0".repeat(64), "0".repeat(40), "a".repeat(7), "z".repeat(64)] {
        assert!(plan("main", id).is_err());
    }
}

#[test]
fn reftable_pull_keeps_automatic_updates_off_for_a_backup_in_range() {
    let mut team = Team::with_local(Fixture::files());
    team.me.commit("local", "first", "Local");
    team.me.git(&["branch", "backup/main-before-rebase"]);
    team.me.git(&["config", "rebase.updateRefs", "true"]);
    if !team.me.migrate_to_reftable() {
        return;
    }
    let repo = Repo::open(team.me.path()).unwrap();
    assert_eq!(repo.head().unwrap().branch.as_deref(), Some("main"));
    for action in [
        rebase_pull(false),
        Action::Merge {
            branch: "origin/main".into(),
            method: oxbow_core::MergeMethod::Rebase,
            message: None,
        },
    ] {
        let plan = repo.plan(&action).unwrap();
        assert!(
            plan.commands
                .iter()
                .flat_map(|cmd| &cmd.args)
                .any(|arg| arg == "--no-update-refs")
        );
    }
    let backup = team.me.git(&["rev-parse", "backup/main-before-rebase"]);
    let remote = team.kirill.commit("remote", "second", "Remote");
    team.kirill.git(&["push", "origin", "main"]);
    repo.perform(&rebase_pull(false)).unwrap();
    assert_eq!(team.me.git(&["rev-parse", "origin/main"]), remote);
    assert_eq!(team.me.git(&["rev-parse", "HEAD^"]), remote);
    assert_eq!(team.me.git(&["rev-parse", "backup/main-before-rebase"]), backup);
    assert_ne!(team.me.git(&["rev-parse", "HEAD"]), backup);
}

#[test]
fn reviewed_push_can_publish_and_recreate_a_differently_named_upstream() {
    let mut team = Team::new();
    team.me.git(&["switch", "-q", "-c", "local"]);
    let repo = Repo::open(team.me.path()).unwrap();
    let mut action = Action::Push {
        expected_head: repo.head().unwrap().commit,
        remote: "origin".into(),
        branch: "local".into(),
        upstream: "published".into(),
        set_upstream: true,
        force: false,
        lease: None,
        no_verify: false,
        submodules: false,
        merge_request: None,
    };
    repo.perform(&action).unwrap();
    assert_eq!(repo.tracking().unwrap().unwrap().branch, "published");
    team.me.git(&["update-ref", "-d", "refs/remotes/origin/published"]);
    assert!(repo.tracking().unwrap().unwrap().gone);
    repo.plan(&action).unwrap();
    if let Action::Push { set_upstream, .. } = &mut action {
        *set_upstream = false;
    }
    repo.plan(&action).unwrap();
    team.me.git(&["config", "branch.local.merge", "refs/heads/another"]);
    assert!(matches!(repo.plan(&action), Err(oxbow_core::Error::Changed(_))));
}

#[test]
fn both_combined_pushes_recheck_the_reviewed_head() {
    let mut team = Team::new();
    let repo = Repo::open(team.me.path()).unwrap();
    let head = repo.head().unwrap().commit.unwrap();
    let mut copy = replay(head.clone(), head.clone());
    if let Action::ReplayAndPush { expected_head, .. } = &mut copy {
        *expected_head = Some(head.clone());
    }
    let pull = Action::PullAndPush {
        expected_head: Some(head),
        remote: "origin".into(),
        branch: "main".into(),
        upstream: "main".into(),
        no_verify: false,
    };
    team.me.commit("later", "new", "New local commit");
    for action in [copy, pull] {
        assert!(matches!(repo.perform(&action), Err(oxbow_core::Error::Changed(_))));
    }
    assert!(repo.operation_log().unwrap().is_empty());
}

#[test]
fn worktree_remotes_without_urls_do_not_hide_normal_fetch_targets() {
    let mut fx = Fixture::new();
    fx.commit("a", "root", "Root");
    fx.git(&["config", "extensions.worktreeConfig", "true"]);
    fx.git(&["config", "--worktree", "remote.origin.url", "../normal"]);
    let repo = Repo::open(fx.path()).unwrap();
    let before = repo.all_fetch_targets();
    assert_eq!(before.len(), 1);
    fx.git(&["config", "remote.only.fetch", "+refs/heads/*:refs/remotes/only/*"]);
    fx.git(&["config", "remote.extra.pushurl", "../push"]);
    fx.git(&["config", "remote.other.url", "../gone"]);
    fx.git(&["config", "--worktree", "remote.other.url", ""]);
    fx.git(&["config", "includeIf.gitdir:**/repo/.git.path", "included"]);
    fx.write(".git/included", "[remote \"nested.name\"]\n pushurl = ../two\n");
    let all = repo.reopen().unwrap().all_fetch_targets();
    assert_eq!(
        all.iter().map(|t| t.name()).collect::<Vec<_>>(),
        ["extra", "nested.name", "only", "origin", "other"]
    );
    assert_eq!(all[3].pause_id(), before[0].pause_id());
    for name in ["only", "extra", "other", "nested.name"] {
        assert_eq!(fx.git(&["remote", "get-url", "--", name]), name);
    }
    fx.git(&["config", "url.../real.insteadOf", "../normal"]);
    let rewritten = repo.reopen().unwrap().all_fetch_targets();
    assert_eq!(rewritten.len(), 5);
    assert_ne!(rewritten[3].pause_id(), before[0].pause_id());
}
