mod support;

use oxbow_core::{Action, Error, FailureKind, Repo, Side};
use support::Fixture;

fn commit(secret_approval: Option<String>) -> Action {
    Action::Commit {
        message: "Add deploy settings".into(),
        amend: false,
        empty: false,
        no_verify: false,
        secret_approval,
        skip_checks: false,
        sign_off: false,
        changelist: None,
    }
}

#[test]
fn a_commit_with_a_secret_stops_until_allowed() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "First");
    fx.write(
        "deploy.env",
        // A fake key, split so that secret scanners don't take this file for a leak.
        concat!("REGION=eu-central-1\nAWS_ACCESS_KEY_ID=AKIA", "Q7XKZ3M4P2LJ6WVB\n"),
    );
    fx.git(&["add", "deploy.env"]);
    let repo = Repo::open(fx.path()).unwrap();

    // The staged diff marks the line too.
    let diff = repo.working_diff("deploy.env", Side::Staged, false).unwrap();
    let marked: Vec<_> = diff.hunks[0].lines.iter().filter_map(|l| l.secret.clone()).collect();
    assert_eq!(marked, ["AWS access key"]);

    let err = repo.perform(&commit(None)).unwrap_err();
    let Error::Secrets(found) = &err else { panic!("{err}") };
    let found = &found.findings;
    assert_eq!(found.len(), 1);
    assert_eq!((found[0].path.as_str(), found[0].line), ("deploy.env", 2));
    assert!(!found[0].masked.contains("Q7XKZ3M4P2LJ6"), "{}", found[0].masked);
    let failure = repo.explain_failure(&commit(None), &err);
    assert_eq!(failure.kind, FailureKind::Secrets);
    assert_eq!(failure.secrets.as_deref().map(Vec::len), Some(1));
    assert_eq!(fx.git(&["log", "-1", "--format=%s"]), "First", "nothing was committed");

    repo.perform(&commit(failure.secret_approval.clone())).unwrap();
    assert_eq!(fx.git(&["log", "-1", "--format=%s"]), "Add deploy settings");
}

#[test]
fn git_index_wins_over_the_gitoxide_override_in_both_worktrees() {
    let mut fx = Fixture::new();
    fx.commit("a", "safe\n", "First");
    let clean = fx.path().join(".git/clean");
    std::fs::copy(fx.path().join(".git/index"), &clean).unwrap();
    fx.git(&["config", "gitoxide.core.indexFile", clean.to_str().unwrap()]);
    fx.git(&["worktree", "add", "-q", "--detach", "linked", "HEAD"]);
    for path in ["linked", "."] {
        std::fs::write(fx.path().join(path).join("a"), concat!("DB_PASSWORD", "=h1ddenValue\n")).unwrap();
        fx.git(&["-C", path, "add", "a"]);
        std::fs::write(fx.path().join(path).join("a"), "unstaged\n").unwrap();
        let repo = Repo::open(fx.path().join(path)).unwrap();
        assert_eq!(repo.staged_secrets().unwrap().len(), 1);
        assert!(matches!(repo.perform(&commit(None)), Err(Error::Secrets(_))));
        assert_eq!(fx.git(&["-C", path, "log", "-1", "--format=%s"]), "First");
    }
}

#[test]
fn replace_refs_cannot_hide_staged_content_or_change_the_diff_base() {
    for replace_base in [false, true] {
        let mut fx = Fixture::new();
        let head = fx.commit("a", "safe\n", "First");
        fx.write("a", concat!("DB_PASSWORD", "=h1ddenValue\n"));
        fx.git(&["add", "a"]);
        fx.write("a", "unstaged\n");
        if replace_base {
            let tree = fx.git(&["write-tree"]);
            let replacement = fx.git(&["commit-tree", &tree, "-m", "replacement"]);
            fx.git(&["replace", &head, &replacement]);
        } else {
            let staged = fx.git(&["rev-parse", ":a"]);
            let safe = fx.git(&["rev-parse", "HEAD:a"]);
            fx.git(&["replace", &staged, &safe]);
        }
        let repo = Repo::open(fx.path()).unwrap();
        assert_eq!(repo.staged_secrets().unwrap().len(), 1);
        assert!(matches!(repo.perform(&commit(None)), Err(Error::Secrets(_))));
        assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
    }
}

#[test]
fn empty_files_and_mode_only_changes_need_no_hunks() {
    let mut fx = Fixture::new();
    fx.commit("old", "", "First");
    fx.commit("other", "safe", "Second");
    fx.git(&["config", "core.abbrev", "4"]);
    fx.git(&["rm", "old"]);
    fx.write("new", "");
    fx.git(&["add", "new"]);
    fx.git(&["update-index", "--chmod=+x", "other"]);
    let repo = Repo::open(fx.path()).unwrap();
    assert!(repo.staged_secrets().unwrap().is_empty());
}

#[test]
fn an_allowed_line_commits() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "First");
    fx.write("test.py", "API_KEY = \"a8f3k29dk3m1\"  # oxbow:allow\n");
    fx.git(&["add", "test.py"]);
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&commit(None)).unwrap();
    assert_eq!(fx.git(&["log", "-1", "--format=%s"]), "Add deploy settings");
}

#[test]
fn every_staged_file_is_checked_whatever_its_name() {
    // Git quotes names with a tab, a line break, a quote or letters outside ASCII, and puts a
    // tab after one with a space.
    let names = [
        "tab\there.env",
        "line\nbreak.env",
        "quote\"d.env",
        "back\\slash.env",
        "ключи.env",
        "my keys.env",
    ];
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "First");
    // An added line `++ x` must not end the file early, and diff.noprefix must not hide paths.
    fx.git(&["config", "diff.noprefix", "true"]);
    for name in names {
        fx.write(name, concat!("++ notes\nAWS_ACCESS_KEY_ID=AKIA", "Q7XKZ3M4P2LJ6WVB\n"));
    }
    fx.git(&["add", "."]);
    let repo = Repo::open(fx.path()).unwrap();

    let found = repo.staged_secrets().unwrap();
    let mut paths: Vec<_> = found.iter().map(|f| (f.path.as_str(), f.line)).collect();
    paths.sort();
    let mut expected: Vec<_> = names.iter().map(|n| (*n, 2)).collect();
    expected.sort();
    assert_eq!(paths, expected);
}

#[test]
fn report_never_contains_unmasked_neighbors() {
    let mut fx = Fixture::new();
    fx.commit("base", "base", "First");
    let values = [
        concat!(
            r#"{"password"#,
            r#"":"n0PrintThisOne","token"#,
            r#"":"n0PrintThisTwo"}"#
        ),
        concat!("https://name", ":n0PrintThisThree@example.test n0PrintThisFour"),
        concat!(
            r#"{"pem":"-----BEGIN "#,
            r#"PRIVATE KEY-----\nn0PrintThisFive\n-----END PRIVATE KEY-----"}"#
        ),
    ];
    fx.write(
        "demo",
        &format!(
            "{}\n{}{}=n0PrintThisSix\n",
            values.join("\n"),
            " ".repeat(128),
            "PASSWORD"
        ),
    );
    fx.git(&["add", "demo"]);
    let repo = Repo::open(fx.path()).unwrap();
    let action = commit(None);
    let error = repo.perform(&action).unwrap_err();
    let failure = repo.explain_failure(&action, &error);
    assert_eq!(failure.secrets.as_ref().unwrap().len(), 4);
    let json = serde_json::to_string(&failure).unwrap();
    assert!(!json.contains("n0Print") && !json.contains("PRIVATE KEY") && !json.contains("example.test"));
}

#[test]
fn report_indicates_hidden_lines() {
    let mut fx = Fixture::new();
    fx.commit("base", "base", "First");
    let repo = Repo::open(fx.path()).unwrap();
    for count in [0, 1, 49, 50, 51, 55, 50] {
        fx.write("demo", &concat!("PASSWORD", "=n0PrintThisOne\n").repeat(count));
        fx.git(&["add", "demo"]);
        assert_eq!(repo.staged_secrets().unwrap().len(), count.min(50));
        if count > 0 {
            let action = commit(None);
            let failure = repo.explain_failure(&action, &repo.perform(&action).unwrap_err());
            let json = serde_json::to_value(failure).unwrap();
            assert_eq!(json["secretsTruncated"], count > 50);
            assert_eq!(json["secrets"].as_array().unwrap().len(), count.min(50));
        }
    }
}

#[cfg(unix)]
#[test]
fn ambiguous_paths_never_unstage_another_file() {
    use std::{ffi::OsStr, os::unix::ffi::OsStrExt, process::Command};
    let mut fx = Fixture::new();
    fx.commit("base", "base", "First");
    fx.git(&["config", "core.quotePath", "false"]);
    let repo = Repo::open(fx.path()).unwrap();
    let valid = "m\u{fffd}.env";
    let secret = concat!("DB_PASSWORD", "=hunter2\nPASSWORD", "=n0PrintThisOne");
    for (a, b) in [("plain", secret), (secret, "plain"), (secret, secret)] {
        fx.write(valid, a);
        fx.git(&["add", valid]);
        fx.write("source", b);
        let id = fx.git(&["hash-object", "-w", "source"]);
        let raw = OsStr::from_bytes(b"m\xff.env");
        assert!(
            Command::new("git")
                .current_dir(fx.path())
                .args(["update-index", "--add", "--cacheinfo", "100644", &id])
                .arg(raw)
                .status()
                .unwrap()
                .success()
        );
        let index = || {
            Command::new("git")
                .current_dir(fx.path())
                .args(["ls-files", "--stage", "-z"])
                .output()
                .unwrap()
                .stdout
        };
        let before = index();
        let hits = repo.staged_secrets().unwrap();
        assert_eq!(hits.len(), 2 * (usize::from(a == secret) + usize::from(b == secret)));
        for hit in &hits {
            let can = serde_json::to_value(hit).unwrap()["canUnstage"].clone();
            assert_eq!(can, hit.path == valid);
        }
        assert_eq!(hits.iter().any(|h| h.path == valid), a == secret);
        assert_eq!(index(), before);
        if let Some(hit) = hits.iter().find(|h| h.can_unstage) {
            repo.perform(&Action::Unstage {
                paths: vec![hit.path.clone()],
            })
            .unwrap();
            let after = index();
            let entries: Vec<_> = after.split(|&b| b == 0).collect();
            assert!(!entries.iter().any(|e| e.ends_with(valid.as_bytes())));
            assert!(entries.iter().any(|e| e.ends_with(b"m\xff.env")));
        }
    }
}

#[test]
fn console_masks_before_truncating() {
    let mut fx = Fixture::new();
    fx.commit("base", "base", "First");
    let repo = Repo::open(fx.path()).unwrap();
    let jwt = format!(
        "{}123_{}.{}.{}",
        concat!("gh", "s_"),
        "a".repeat(18),
        "b".repeat(18),
        "c".repeat(18)
    );
    let long = format!("{}{}{}", " ".repeat(16374), "AKIA", "Q7XKZ3M4P2LJ6WVB");
    fx.write("demo",&format!("DB_PASSWORD=weak12\nPASSWORD='a short phrase' # oxbow:allow\n{jwt}\n{long}\n-----BEGIN PRIVATE KEY-----opaque-----END PRIVATE KEY-----\nplain following\n"));
    fx.git(&["add", "demo"]);
    repo.run(&oxbow_core::GitCommand::new(["show", ":demo"])).unwrap();
    let log = std::fs::read_to_string(fx.path().join(".git/oxbow/console.jsonl")).unwrap();
    assert!(log.contains("plain following"));
    for part in ["weak12", "short phrase", "cccccc", "Q7XK", "opaque"] {
        assert!(!log.contains(part), "diagnostic contains part of a secret");
    }
}

#[test]
fn unmerged_index_entries_leave_other_staged_lines_scannable() {
    let mut fx = Fixture::new();
    let base = fx.commit("a", "base\n", "Base");
    let theirs = fx.commit("a", "theirs\n", "Theirs");
    let ours = fx.commit("a", "ours\n", "Ours");
    fx.git(&["read-tree", "-m", &base, &ours, &theirs]);
    assert!(!fx.git(&["ls-files", "-u"]).is_empty());
    fx.write("b.env", concat!("DB_PASSWORD", "=#secret123\n"));
    fx.git(&["add", "b.env"]);
    let found = Repo::open(fx.path()).unwrap().staged_secrets().unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].path, "b.env");
}

#[test]
fn symlink_type_changes_scan_the_staged_blob() {
    let mut fx = Fixture::new();
    fx.commit("entry.env", "empty", "Base");
    fx.write("other", concat!("DB_PASSWORD", "=#secret123"));
    let id = fx.git(&["hash-object", "-w", "other"]);
    fx.git(&["update-index", "--cacheinfo", "120000", &id, "entry.env"]);
    let found = Repo::open(fx.path()).unwrap().staged_secrets().unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].path, "entry.env");
}
