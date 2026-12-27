mod support;

use std::process::Command;
use support::Fixture;

#[test]
fn defaults_are_measured_without_init_flags() {
    let dir = tempfile::tempdir().unwrap();
    let mut fx = Fixture::new();
    fx.path = dir.path().to_owned();
    fx.git(&["init", "-q"]);
    fx.check_defaults();
    if std::env::var("GIT_CONFIG_COUNT").is_ok() {
        support::check_config(fx.path());
    }
}

#[test]
fn init_clone_and_linked_worktree_use_the_requested_formats() {
    if !support::git_at_least(2, 45) {
        eprintln!("Git before 2.45 has no reftable init");
        return;
    }
    for hash in ["sha1", "sha256"] {
        for refs in ["files", "reftable"] {
            let mut fx = Fixture::with_formats(hash, refs);
            let dir = tempfile::tempdir().unwrap();
            let copy = dir.path().join("copy");
            let linked = dir.path().join("linked");
            let clone_refs = if refs == "files" { "reftable" } else { "files" };
            for populated in [false, true] {
                let target = copy.with_extension(if populated { "full" } else { "empty" });
                let clone = Command::new("git")
                    .args(["clone", "-q", &support::ref_flag(clone_refs)])
                    .arg(fx.path())
                    .arg(&target)
                    .env("GIT_DEFAULT_HASH", if hash == "sha1" { "sha256" } else { "sha1" })
                    .output()
                    .unwrap();
                assert!(clone.status.success(), "{}", String::from_utf8_lossy(&clone.stderr));
                let source = fx.path.clone();
                fx.path = target;
                fx.check_formats(hash, clone_refs);
                assert_ne!(
                    fx.git(&["rev-parse", "--show-object-format"]),
                    if hash == "sha1" { "sha256" } else { "sha1" }
                );
                if populated {
                    let oid = fx.git(&["rev-parse", "HEAD"]);
                    assert_eq!(oid.len(), if hash == "sha1" { 40 } else { 64 });
                    fx.git(&["worktree", "add", "-q", "--detach", linked.to_str().unwrap()]);
                    fx.path = linked.clone();
                    fx.check_formats(hash, clone_refs);
                    assert_eq!(fx.git(&["rev-parse", "HEAD"]), oid);
                }
                fx.path = source;
                if !populated {
                    fx.commit("a", "sample", "First");
                }
            }
        }
    }
}

#[test]
fn wrong_defaults_and_missing_settings_are_detected() {
    if !support::in_child(|cmd| {
        // Removing GIT_CONFIG_COUNT must leave no inherited default branch.
        cmd.env_remove("GIT_CONFIG")
            .env_remove("GIT_CONFIG_PARAMETERS")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_DEFAULT_HASH", "sha1")
            .env("GIT_CONFIG_COUNT", "1")
            .env("GIT_CONFIG_KEY_0", "init.defaultBranch")
            .env("GIT_CONFIG_VALUE_0", "main");
    }) {
        return;
    }
    let mut fx = Fixture::new();
    fx.git(&["init", "-q", "--object-format=sha256", "other"]);
    fx.path.push("other");
    assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| fx.check_defaults())).is_err());
    let mut cmd = Command::new("git");
    cmd.env_remove("GIT_CONFIG_COUNT");
    assert!(support::verify_setting(&mut cmd, fx.path(), "init.defaultBranch", "main").is_err());
}

#[test]
fn gix_reads_both_object_formats_in_the_same_process() {
    if !support::git_at_least(2, 45) {
        return;
    }
    let mut tabs = Vec::new();
    for hash in ["sha1", "sha256"] {
        for refs in ["files", "reftable"] {
            let mut fx = Fixture::with_formats(hash, refs);
            let empty = gix::discover(fx.path()).unwrap();
            assert_eq!(empty.object_hash().to_string(), hash);
            let id = fx.commit("a", "first", "Root");
            let id = gix::ObjectId::from_hex(id.as_bytes()).unwrap();
            let verify = |path: &std::path::Path| {
                let local = gix::discover(path).unwrap();
                assert_eq!(local.object_hash(), id.kind());
                let tree = local.find_commit(id).unwrap().tree().unwrap();
                let blob = tree.find_entry("a").unwrap().id().detach();
                assert_eq!(local.find_blob(blob).unwrap().data, b"first");
                assert_eq!(local.index().unwrap().entries()[0].id, blob);
            };
            verify(fx.path());
            fx.git(&["repack", "-ad"]);
            verify(fx.path());
            let linked = fx.path().with_file_name("linked");
            fx.git(&["worktree", "add", "--detach", linked.to_str().unwrap()]);
            verify(&linked);
            let clone = fx.path().with_file_name("shallow");
            fx.git(&[
                "clone",
                "-q",
                "--depth=1",
                "--no-local",
                &support::ref_flag(refs),
                ".",
                clone.to_str().unwrap(),
            ]);
            verify(&clone);
            tabs.push((fx, id));
        }
    }
    for (fx, id) in tabs {
        let local = gix::discover(fx.path()).unwrap();
        assert_eq!(local.find_commit(id).unwrap().id, id);
    }
}

#[test]
fn explicit_bare_and_main_defaults_are_observed() {
    if !support::in_child(|cmd| {
        let n = support::config_count();
        cmd.env("GIT_CONFIG_COUNT", (n + 2).to_string());
        for (index, (key, value)) in [
            (n, ("init.defaultBranch", "main")),
            (n + 1, ("safe.bareRepository", "explicit")),
        ] {
            cmd.env(format!("GIT_CONFIG_KEY_{index}"), key)
                .env(format!("GIT_CONFIG_VALUE_{index}"), value);
        }
    }) {
        return;
    }
    let mut fx = Fixture::new();
    fx.path = fx.path.with_file_name("empty bare");
    std::fs::create_dir(&fx.path).unwrap();
    fx.git(&["init", "--bare", "-q"]);
    assert_eq!(fx.git(&["--git-dir=.", "symbolic-ref", "HEAD"]), "refs/heads/main");
    let implicit = Command::new("git")
        .current_dir(fx.path())
        .args(["rev-parse", "--is-bare-repository"])
        .output()
        .unwrap();
    assert!(!implicit.status.success());
    assert_eq!(fx.git(&["--git-dir=.", "rev-parse", "--is-bare-repository"]), "true");
}

#[test]
fn fetching_and_pushing_a_foreign_object_format_leave_both_tips_alone() {
    if !support::git_at_least(2, 45) {
        return;
    }
    use oxbow_core::{Action, Repo};
    let mut local = Fixture::new();
    let ours = local.commit("a", "here", "Local");
    let other = if ours.len() == 40 { "sha256" } else { "sha1" };
    let mut remote = Fixture::with_formats(other, "files");
    let theirs = remote.commit("b", "there", "Remote");
    local.git(&["remote", "add", "origin", remote.path().to_str().unwrap()]);
    let repo = Repo::open(local.path()).unwrap();
    for action in [
        Action::Fetch {
            remote: Some("origin".into()),
        },
        Action::Push {
            expected_head: None,
            remote: "origin".into(),
            branch: "main".into(),
            upstream: "topic".into(),
            set_upstream: false,
            force: false,
            lease: None,
            no_verify: false,
            submodules: false,
            merge_request: None,
        },
    ] {
        repo.plan(&action).unwrap();
        assert!(repo.perform(&action).is_err());
        assert_eq!(local.git(&["rev-parse", "HEAD"]), ours);
        assert_eq!(remote.git(&["rev-parse", "HEAD"]), theirs);
        assert!(remote.git(&["for-each-ref", "refs/heads/topic"]).is_empty());
        assert!(local.git(&["for-each-ref", "refs/remotes/origin"]).is_empty());
    }
}

/// Trace2 sees storage probes and Git's own children as well as visible commands.
#[test]
fn unchanged_storage_and_history_avoid_redundant_git_processes() {
    use oxbow_core::{Action, HistoryCache, HistoryOptions, Repo};
    let temp = tempfile::tempdir().unwrap();
    if !support::in_child(|child| {
        child.env("GIT_TRACE2_EVENT", temp.path().join("events"));
    }) {
        return;
    }
    let trace = std::env::var_os("GIT_TRACE2_EVENT").unwrap();
    let mut offset = 0;
    let mut commands = |label: &str| {
        let data = std::fs::read_to_string(&trace).unwrap();
        let start = std::mem::replace(&mut offset, data.len());
        let commands: Vec<_> = data[start..]
            .lines()
            .filter_map(|line| {
                let item: serde_json::Value = serde_json::from_str(line).unwrap();
                (item["event"] == "start").then(|| {
                    item["argv"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .skip(1)
                        .map(|s| s.as_str().unwrap())
                        .collect::<Vec<_>>()
                        .join(" ")
                })
            })
            .collect();
        if !label.is_empty() {
            eprintln!("{label} {} {commands:?}", commands.len());
        }
        commands
    };
    let mut fx = Fixture::new();
    fx.commit("a", "initial", "Root");
    let table = fx.path().join(".git/reftable").is_dir();
    fx.git(&["config", "includeIf.gitdir:**/repo/.git.path", "included"]);
    fx.write(
        ".git/included",
        "[remote \"local\"]\n url = ../unused\n[oxbow]\n protectedBranches = topic\n",
    );
    Repo::open(fx.path()).unwrap();
    commands("");
    let repo = Repo::open(fx.path()).unwrap();
    let opening = commands("open");
    let repo = repo.reopen().unwrap();
    let reopening = commands("reopen");
    fx.git(&["switch", "-c", "another"]);
    commands("");
    let repo = repo.reopen().unwrap();
    assert!(commands("switch-reopen").is_empty());
    fx.git(&["switch", "main"]);
    let repo = repo.reopen().unwrap();
    let mut cache = HistoryCache::default();
    let mut opts = HistoryOptions {
        seen: Some(1),
        ..Default::default()
    };
    let first = repo.history_with(&opts, &mut cache, None).unwrap();
    opts.quiet = true;
    commands("");
    repo.reopen()
        .unwrap()
        .history_with(&opts, &mut cache, Some(&first.key))
        .unwrap();
    let quiet = commands("quiet");
    let targets = repo.all_fetch_targets();
    let protected = repo.protected_branches();
    let names = repo.remotes();
    let config = commands("include");
    oxbow_core::overview::read(fx.path(), &false.into()).unwrap();
    let card = commands("overview");
    let bare = temp.path().join("remote.git");
    fx.git(&["init", "--bare", "-q", bare.to_str().unwrap()]);
    fx.git(&["remote", "add", "origin", bare.to_str().unwrap()]);
    let repo = repo.reopen().unwrap();
    commands("");
    let push = Action::Push {
        expected_head: None,
        remote: "origin".into(),
        branch: "main".into(),
        upstream: "main".into(),
        set_upstream: false,
        force: false,
        lease: None,
        no_verify: false,
        submodules: false,
        merge_request: None,
    };
    repo.unpushed_submodules().unwrap();
    let preview = commands("unpushed");
    repo.plan(&push).unwrap();
    let plan = commands("plan");
    repo.perform(&push).unwrap();
    let perform = commands("perform");
    assert_eq!(names, ["local"]);
    assert_eq!(protected, ["topic"]);
    assert_eq!(targets.iter().map(|t| t.name()).collect::<Vec<_>>(), ["local"]);
    assert_eq!(opening.len(), 1);
    assert!(reopening.is_empty());
    assert!(config.is_empty());
    assert_eq!(quiet.len(), 2 * usize::from(table));
    assert!(card.len() <= if table { 6 } else { 4 });
    for step in [preview, plan, perform] {
        assert!(!step.iter().any(|c| c.contains("ls-tree")), "{step:?}");
    }
}

#[test]
fn command_parameters_override_display_settings() {
    if !support::in_child(|child| {
        child.env(
            "GIT_CONFIG_PARAMETERS",
            "'oxbow.productionBranch'='refs/heads/override' 'remote.extra.url'='../other'",
        );
    }) {
        return;
    }
    let fx = Fixture::new();
    let repo = oxbow_core::Repo::open(fx.path()).unwrap();
    assert_eq!(repo.production_setting().as_deref(), Some("refs/heads/override"));
    assert_eq!(repo.all_fetch_targets()[0].name(), "extra");
}

#[test]
fn reopen_rejects_reftable_placeholder_in_a_files_checkout() {
    let fx = Fixture::files();
    let repo = oxbow_core::Repo::open(fx.path()).unwrap();
    std::fs::write(fx.path().join(".git/HEAD"), "ref: refs/heads/.invalid\n").unwrap();
    assert!(oxbow_core::Repo::open(fx.path()).is_err());
    assert!(repo.reopen().is_err());
}

#[test]
fn reopen_rejects_a_directory_in_place_of_the_table_list() {
    if !support::git_at_least(2, 45) {
        return;
    }
    let fx = Fixture::with_formats(&std::env::var("GIT_DEFAULT_HASH").unwrap_or("sha1".into()), "reftable");
    let repo = oxbow_core::Repo::open(fx.path()).unwrap();
    let list = fx.path().join(".git/reftable/tables.list");
    std::fs::rename(&list, list.with_extension("old")).unwrap();
    std::fs::create_dir(&list).unwrap();
    assert!(oxbow_core::Repo::open(fx.path()).is_err());
    assert!(repo.reopen().is_err());
}
