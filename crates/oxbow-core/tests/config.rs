mod support;

use oxbow_core::{Repo, console, trust};
use support::Fixture;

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
    fx.write(".git/included", "[commit]\n\ttemplate = worktree template\n");
    let side = fx.path().join("side");
    fx.git(&["worktree", "add", "-qb", "topic", side.to_str().unwrap()]);
    fx.write("side/worktree template", "; comment\nSide subject\n\nSide details\n");

    let main = Repo::open(fx.path()).unwrap();
    let side = Repo::open(side).unwrap();
    assert_eq!(main.commit_template().as_deref(), Some("Main subject\n\nDetails\n"));
    assert_eq!(
        side.commit_template().as_deref(),
        Some("Side subject\n\nSide details\n")
    );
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
    fx.write("local-template", "Local subject\n");
    fx.git(&["config", "commit.template", "local-template"]);
    assert_eq!(repo.commit_template().as_deref(), Some("Local subject\n"));
}

#[test]
fn auto_comment_character_preserves_lines_already_in_the_template() {
    let mut fx = Fixture::new();
    fx.write("template", "\n# Literal heading\n\nBody\n");
    fx.git(&["config", "commit.template", "template"]);
    fx.git(&["config", "core.commentChar", "auto"]);
    assert_eq!(
        Repo::open(fx.path()).unwrap().commit_template().as_deref(),
        Some("# Literal heading\n\nBody\n")
    );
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
        "Body\n"
    };
    assert_eq!(repo.commit_template().as_deref(), Some(expected));
    fx.git(&["config", "--add", "core.commentChar", "#"]);
    assert_eq!(repo.commit_template().as_deref(), Some("Body\n"));
}

#[test]
fn a_named_core_subsection_does_not_change_commit_template_comments() {
    let mut fx = Fixture::new();
    fx.write("template", "# Instructions\n\nBody\n");
    fx.git(&["config", "commit.template", "template"]);
    fx.git(&["config", "core.commentChar", "#"]);
    fx.git(&["config", "core.custom.commentChar", "auto"]);
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.commit_template().as_deref(), Some("Body\n"));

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
