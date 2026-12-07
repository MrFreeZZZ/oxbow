mod support;

use oxbow_core::{Repo, trust};
use support::Fixture;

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
