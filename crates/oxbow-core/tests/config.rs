mod support;

use oxbow_core::{Repo, console, trust};
use support::Fixture;

#[test]
fn forge_discovery_reads_current_addresses_without_git() {
    let mut fx = Fixture::new();
    fx.git(&["config", "remote.origin.url", "https://github.com/team/first.git"]);
    let repo = Repo::open(fx.path()).unwrap();
    fx.git(&["config", "remote.origin.pushurl", "https://github.com/team/new.git"]);
    fx.git(&["config", "remote.other.url", "https://gitlab.com/team/second.git"]);
    console::observe(
        |entry| assert!(entry.commands.is_empty(), "{entry:?}"),
        || {
            assert_eq!(repo.github_repo().unwrap().name, "new");
            assert_eq!(repo.gitlab_projects(&[]).len(), 1);
        },
    );
}

#[test]
fn forge_gitdir_reads_included_fetch_and_push_urls_without_reopen_or_git() {
    let dir = tempfile::tempdir().unwrap();
    if !support::in_child(|child| {
        child.env("GIT_TRACE2_EVENT", dir.path().join("events"));
    }) {
        return;
    }
    let trace = std::env::var_os("GIT_TRACE2_EVENT").unwrap();
    let mut fx = Fixture::new();
    let repo = Repo::open(fx.path()).unwrap();
    fx.git(&["config", "includeIf.gitdir:**/repo/.git.path", "included"]);
    for project in ["first", "second"] {
        fx.write(".git/included", &format!(
            "[remote \"origin\"]\n url = https://gitlab.com/team/{project}.git\n pushurl = https://github.com/team/{project}-push.git\n"
        ));
        let before = std::fs::metadata(&trace).unwrap().len();
        assert_eq!(repo.github_repo().unwrap().name, format!("{project}-push"));
        assert_eq!(repo.gitlab_projects(&[])[0].path, format!("team/{project}"));
        assert_eq!(std::fs::metadata(&trace).unwrap().len(), before);
    }
}

#[test]
fn forge_branch_conditions_follow_switches_and_worktree_overrides() {
    let mut fx = Fixture::new();
    fx.commit("a", "initial", "Root");
    let repo = Repo::open(fx.path()).unwrap();
    fx.git(&["config", "includeIf.onbranch:main.path", "on-main"]);
    fx.write(
        ".git/on-main",
        "[remote \"origin\"]\n url = https://github.com/team/main.git\n",
    );
    assert_eq!(repo.github_repo().unwrap().name, "main");
    fx.git(&["switch", "-qc", "other"]);
    assert!(repo.github_repo().is_none());
    fx.git(&["switch", "-q", "main"]);
    assert_eq!(repo.github_repo().unwrap().name, "main");
    fx.git(&["config", "extensions.worktreeConfig", "true"]);
    fx.git(&[
        "config",
        "--worktree",
        "remote.origin.pushurl",
        "https://github.com/team/override.git",
    ]);
    assert_eq!(repo.github_repo().unwrap().name, "override");
}

#[test]
fn forge_uses_git_for_hasconfig() {
    if !support::git_at_least(2, 36) {
        return;
    }
    let mut fx = Fixture::new();
    fx.git(&["config", "remote.origin.url", "https://github.com/team/first.git"]);
    fx.git(&[
        "config",
        "includeIf.hasconfig:remote.*.url:https://github.com/**.path",
        "matched",
    ]);
    fx.write(
        ".git/matched",
        "[remote \"origin\"]\n pushurl = https://github.com/team/matched.git\n",
    );
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.github_repo().unwrap().name, "matched");
}

#[test]
fn clone_match_uses_the_first_address_after_a_worktree_url_reset() {
    let mut fx = Fixture::new();
    fx.commit("file", "one\n", "First commit");
    let old = "https://example.invalid/old";
    let current = "https://example.invalid/current";
    let second = "https://example.invalid/second";
    fx.git(&["config", "remote.origin.url", old]);
    fx.git(&["config", "extensions.worktreeConfig", "true"]);
    fx.git(&["config", "--worktree", "remote.origin.url", ""]);
    fx.git(&["config", "--worktree", "--add", "remote.origin.url", current]);
    fx.git(&["config", "--worktree", "--add", "remote.origin.url", second]);
    let repo = Repo::open(fx.path()).unwrap();
    let cancel = std::sync::atomic::AtomicBool::new(false);
    assert!(!repo.matches_fetch_url(old, &cancel));
    assert!(repo.matches_fetch_url(current, &cancel));
    assert!(!repo.matches_fetch_url(second, &cancel));
    assert_eq!(repo.remotes_info().unwrap()[0].fetch_url, current);
}

#[test]
fn commit_template_uses_effective_config_of_the_active_worktree() {
    let mut fx = Fixture::new();
    fx.commit("file", "one\n", "First commit");
    fx.write("template", "\r\n; for developers\r\nMain subject\r\n\r\nDetails  \r\n");
    fx.git(&["config", "commit.template", "template"]);
    fx.git(&["config", "core.commentChar", ";"]);
    fx.git(&["config", "includeIf.onbranch:topic.path", "included"]);
    fx.write(
        ".git/included",
        "[commit]\n\ttemplate = worktree template\n[core]\n\tcommentChar = !\n",
    );
    let side = fx.path().join("side");
    fx.git(&["worktree", "add", "-qb", "topic", side.to_str().unwrap()]);
    fx.write("side/worktree template", "! Write a summary\n\nSide details\n");

    let main = Repo::open(fx.path()).unwrap();
    let side = Repo::open(side).unwrap();
    assert_eq!(main.commit_template().as_deref(), Some("Main subject\n\nDetails\n"));
    assert_eq!(side.commit_template().as_deref(), Some("\nSide details\n"));
}

#[test]
fn commit_template_keeps_the_blank_summary_after_stripping_comments() {
    let mut fx = Fixture::new();
    fx.git(&["config", "commit.template", "template"]);
    fx.git(&["config", "core.commentChar", ";"]);
    fx.write(
        "template",
        "; Write a summary\r\n\r\nDescribe why.  \r\n\r\nList the checks.\r\n",
    );
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(
        repo.commit_template().as_deref(),
        Some("\nDescribe why.\n\nList the checks.\n")
    );
}

#[test]
fn blanks_between_initial_comment_blocks_do_not_leave_the_summary_empty() {
    let mut fx = Fixture::new();
    fx.git(&["config", "commit.template", "template"]);
    fx.git(&["config", "core.commentChar", "#"]);
    let repo = Repo::open(fx.path()).unwrap();

    for (contents, expected) in [
        (
            "# Header guidelines\n\n# Ticket format\nPROJ-123: fix bug",
            "PROJ-123: fix bug\n",
        ),
        ("# Header guidelines\n\n# Ticket format\n\t \nBody", "\nBody\n"),
    ] {
        fx.write("template", contents);
        assert_eq!(repo.commit_template().as_deref(), Some(expected));
    }
}

#[test]
fn commit_template_uses_one_git_process_for_an_ordinary_path_and_prefix() {
    let mut fx = Fixture::new();
    fx.git(&["config", "commit.template", "template"]);
    fx.git(&["config", "core.commentChar", ";"]);
    fx.write("template", "; Instructions\nSubject\n");
    let repo = Repo::open(fx.path()).unwrap();

    let template = console::scope(
        Some(fx.path()),
        console::EntryKind::Action,
        "Read Commit Template",
        || Ok::<_, oxbow_core::Error>(repo.commit_template()),
    )
    .unwrap();
    assert_eq!(template.as_deref(), Some("Subject\n"));
    let entries = console::entries(Some(fx.path()));
    let entry = entries
        .iter()
        .find(|entry| entry.title == "Read Commit Template")
        .unwrap();
    assert_eq!(entry.commands.len(), 1);
}

#[test]
fn commit_template_rejects_empty_valueless_and_multiline_comment_prefixes() {
    let mut fx = Fixture::new();
    fx.git(&["config", "commit.template", "template"]);
    fx.write("template", "# Instructions\nSubject\n");
    let repo = Repo::open(fx.path()).unwrap();
    let config_file = fx.path().join(".git/config");
    let config = std::fs::read_to_string(&config_file).unwrap();

    for entry in ["\tcommentChar\n", "\tcommentChar =\n", "\tcommentChar = \"#\\n!\"\n"] {
        std::fs::write(&config_file, format!("{config}\n[core]\n{entry}")).unwrap();
        assert_eq!(repo.commit_template(), None);
        fx.git(&["config", "--add", "core.commentChar", "#"]);
        assert_eq!(repo.commit_template(), None);
        fx.git(&["config", "--add", "core.commentChar", "auto"]);
        assert_eq!(repo.commit_template(), None);
    }
}

#[test]
fn commit_template_strips_ascii_whitespace_with_a_whitespace_comment_prefix() {
    let mut fx = Fixture::new();
    fx.git(&["config", "commit.template", "template"]);
    fx.git(&["config", "core.commentChar", " "]);
    let repo = Repo::open(fx.path()).unwrap();

    fx.write(
        "template",
        " \r\n\t \r\nSubject\u{a0}\t\r\n Keep out\r\nDetail \t\r\n\r\n",
    );
    assert_eq!(repo.commit_template().as_deref(), Some("Subject\u{a0}\nDetail\n"));
    fx.write("template", " Instructions\r\n\t\r\n \r\nBody");
    assert_eq!(repo.commit_template().as_deref(), Some("\nBody\n"));
}

#[cfg(unix)]
#[test]
fn commit_template_reads_paths_with_line_breaks_and_raw_bytes() {
    use std::ffi::OsStr;
    #[cfg(target_os = "linux")]
    use std::os::unix::ffi::OsStrExt;

    let mut fx = Fixture::new();
    fx.git(&["config", "core.commentChar", "#"]);
    #[cfg(target_os = "linux")]
    let file_name = OsStr::from_bytes(b"commit-template-\xff\nsecond");
    #[cfg(not(target_os = "linux"))]
    let file_name = OsStr::new("commit-template\nsecond");
    std::fs::write(fx.path().join(file_name), "Subject\n").unwrap();
    let output = std::process::Command::new("git")
        .args(["config", "commit.template"])
        .arg(file_name)
        .current_dir(fx.path())
        .output()
        .unwrap();
    assert!(output.status.success());
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.commit_template().as_deref(), Some("Subject\n"));
}

#[cfg(unix)]
#[test]
fn commit_template_uses_git_for_named_home_and_installation_paths() {
    let account = std::process::Command::new("id").arg("-un").output().unwrap();
    assert!(account.status.success());
    let account = std::str::from_utf8(&account.stdout).unwrap().trim();
    let named_home = format!("~{account}/");
    let mut fx = Fixture::new();
    fx.git(&["config", "core.commentChar", "#"]);
    fx.write("template", "Subject\n");
    let repo = Repo::open(fx.path()).unwrap();

    for token in [named_home.as_str(), "%(prefix)/"] {
        let value = format!("commit.template={token}");
        let expanded = fx.git(&["-c", &value, "config", "--type=path", "--get", "commit.template"]);
        let base = std::path::Path::new(&expanded);
        let path = if base.is_absolute() {
            let back_to_root = "../".repeat(base.canonicalize().unwrap().components().count() - 1);
            let target = fx.path().join("template");
            format!("{token}{back_to_root}{}", target.strip_prefix("/").unwrap().display())
        } else {
            let path = format!("{token}template");
            fx.write(&path, "Subject\n");
            path
        };
        fx.git(&["config", "commit.template", &path]);
        assert_eq!(repo.commit_template().as_deref(), Some("Subject\n"), "{path}");
    }
}

#[test]
fn commit_template_skips_unusable_files_and_restricted_reads() {
    let mut fx = Fixture::new();
    fx.git(&["config", "core.commentChar", "#"]);
    fx.git(&["config", "commit.template", "template"]);
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.commit_template(), None);

    for contents in [
        b"# only an instruction\n".to_vec(),
        b"\n# Write a summary\n\n# Nothing else yet\n".to_vec(),
        b"\x00binary".to_vec(),
        b"\x07bell".to_vec(),
        b"\x1b[31mcolor".to_vec(),
        vec![b'x'; 65_537],
    ] {
        std::fs::write(fx.path().join("template"), contents).unwrap();
        assert_eq!(repo.commit_template(), None);
    }
    fx.git(&["config", "commit.template", ".git"]);
    assert_eq!(repo.commit_template(), None);

    let outside = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(outside.path(), "Outside template\n").unwrap();
    fx.git(&["config", "commit.template", outside.path().to_str().unwrap()]);
    assert_eq!(repo.commit_template().as_deref(), Some("Outside template\n"));
    trust::restrict(fx.path(), &[]).unwrap();
    assert_eq!(repo.commit_template(), None);
    trust::lift(fx.path());
}

#[test]
fn commit_template_reads_global_config_and_expands_home() {
    const CHILD: &str = "OXBOW_TEST_COMMIT_TEMPLATE_GLOBAL";
    let dir = std::env::var_os(CHILD);
    if dir.is_none() {
        let config = tempfile::tempdir().unwrap();
        let gitconfig = config.path().join("gitconfig");
        std::fs::write(&gitconfig, "[commit]\n\ttemplate = ~/global-template\n").unwrap();
        std::fs::write(config.path().join("global-template"), "\n# comment\nGlobal subject\n").unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "commit_template_reads_global_config_and_expands_home"])
            .env(CHILD, config.path())
            .env("HOME", config.path())
            .env("GIT_CONFIG_GLOBAL", gitconfig)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env_remove("GIT_CONFIG_PARAMETERS")
            .env_remove("GIT_CONFIG_COUNT")
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stdout));
        return;
    }

    let mut fx = Fixture::new();
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.commit_template().as_deref(), Some("Global subject\n"));
    fx.git(&["config", "commit.template", "~//global-template"]);
    assert_eq!(repo.commit_template().as_deref(), Some("Global subject\n"));
    fx.write("local-template", "Local subject\n");
    fx.git(&["config", "commit.template", "local-template"]);
    assert_eq!(repo.commit_template().as_deref(), Some("Local subject\n"));
}

#[test]
fn auto_comment_character_preserves_lines_already_in_the_template() {
    let mut fx = Fixture::new();
    fx.write("template", "\n# Literal heading\n\nBody\n");
    fx.git(&["config", "commit.template", "template"]);
    let repo = Repo::open(fx.path()).unwrap();
    for auto in ["auto", "AUTO"] {
        fx.git(&["config", "core.commentChar", auto]);
        assert_eq!(repo.commit_template().as_deref(), Some("# Literal heading\n\nBody\n"));
    }
}

#[test]
fn comment_string_overrides_comment_char_and_keeps_config_order() {
    let mut fx = Fixture::new();
    fx.write("template", "# Literal heading\n\nBody\n");
    fx.git(&["config", "commit.template", "template"]);
    fx.git(&["config", "core.commentChar", "#"]);
    fx.git(&["config", "core.commentString", "auto"]);
    let versions = std::process::Command::new("git").arg("--version").output().unwrap();
    let supports_alias = String::from_utf8_lossy(&versions.stdout)
        .trim_start_matches("git version ")
        .split('.')
        .take(2)
        .filter_map(|part| part.parse::<u32>().ok())
        .collect::<Vec<_>>()
        .as_slice()
        >= [2, 45].as_slice();
    let repo = Repo::open(fx.path()).unwrap();
    let expected = if supports_alias {
        "# Literal heading\n\nBody\n"
    } else {
        "\nBody\n"
    };
    assert_eq!(repo.commit_template().as_deref(), Some(expected));
    fx.git(&["config", "--add", "core.commentChar", "#"]);
    assert_eq!(repo.commit_template().as_deref(), Some("\nBody\n"));
    if supports_alias {
        fx.git(&["config", "--add", "core.commentString", "//"]);
        fx.write("template", "\n// Write a summary\n\n/Body\n");
        assert_eq!(repo.commit_template().as_deref(), Some("\n/Body\n"));
        fx.git(&["config", "--add", "core.commentString", ""]);
        assert_eq!(repo.commit_template(), None);
    }
}

#[test]
fn a_named_core_subsection_does_not_change_commit_template_comments() {
    let mut fx = Fixture::new();
    fx.write("template", "# Instructions\n\nBody\n");
    fx.git(&["config", "commit.template", "template"]);
    fx.git(&["config", "core.commentChar", "#"]);
    fx.git(&["config", "core.custom.commentChar", "auto"]);
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.commit_template().as_deref(), Some("\nBody\n"));

    fx.git(&["config", "core.commentChar", "auto"]);
    fx.git(&["config", "core.custom.commentChar", "#"]);
    assert_eq!(repo.commit_template().as_deref(), Some("# Instructions\n\nBody\n"));
}

#[test]
fn matching_fetch_urls_uses_git_for_conditional_includes() {
    use std::sync::atomic::AtomicBool;

    let mut fx = Fixture::new();
    fx.commit("file", "first\n", "First");
    fx.git(&["config", "includeIf.onbranch:main.path", "branch-remotes"]);
    fx.write(
        ".git/branch-remotes",
        "[remote \"origin\"]\nurl = https://example.test/only-main\n",
    );
    let cancel = AtomicBool::new(false);
    let repo = Repo::open(fx.path()).unwrap();
    let matched = console::scope(Some(fx.path()), console::EntryKind::Action, "Match Remote URL", || {
        Ok::<_, oxbow_core::Error>(repo.matches_fetch_url("https://example.test/only-main", &cancel))
    })
    .unwrap();
    assert!(matched);
    let entries = console::entries(Some(fx.path()));
    let entry = entries.iter().find(|entry| entry.title == "Match Remote URL").unwrap();
    assert_eq!(entry.commands.len(), 1);
    assert!(entry.commands[0].display.starts_with("git config --null --get-regexp"));
    fx.git(&["switch", "-qc", "other"]);
    assert!(
        !repo
            .reopen()
            .unwrap()
            .matches_fetch_url("https://example.test/only-main", &cancel)
    );
}
