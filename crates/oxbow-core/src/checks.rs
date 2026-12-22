//! Checks before a commit: commands of the user's own, such as a linter, a formatter or the
//! tests, that run in the repository's folder after the secrets check and stop the commit when
//! one fails.
//!
//! They are kept in the repository's `.git/config` as `oxbow.check`, one value per command in
//! the order they run, so a terminal sees them too (`git config --get-all oxbow.check`). A value
//! that starts with `#` is a check turned off. A repository from someone else can carry them,
//! as it can hooks, so [`crate::trust`] lists them, and in Restricted none runs.

use std::{fs, io::Write, sync::atomic::AtomicBool};

use serde::{Deserialize, Serialize};

use crate::action::ActionEvent;
use crate::cli::GitCommand;
use crate::error::{Error, Result};
use crate::repo::Repo;

/// The setting that holds the checks.
pub const CHECK_KEY: &str = "oxbow.check";

/// What the Console calls the checks' commands.
pub(crate) const CHECKS_ROLE: &str = "checks before commit";

/// The most lines of a failed check's output kept for the sheet; the Console has them all.
const KEPT_LINES: usize = 200;

/// One check: the command as typed in a shell, and whether it runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitCheck {
    pub command: String,
    pub on: bool,
}

/// A check that stopped a commit: its command, its exit code, and the end of what it printed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckFailure {
    pub command: String,
    pub code: Option<i32>,
    pub output: String,
    pub(crate) retry_fix_expect: Option<Box<crate::fix::FixExpect>>,
}

/// A value of `oxbow.check` as a check; `None` for an empty one.
fn parse_value(value: &str) -> Option<CommitCheck> {
    let value = value.trim();
    let (command, on) = match value.strip_prefix('#') {
        Some(rest) => (rest.trim(), false),
        None => (value, true),
    };
    (!command.is_empty()).then(|| CommitCheck {
        command: command.to_owned(),
        on,
    })
}

/// The value of `oxbow.check` that keeps `check`.
fn value_of(check: &CommitCheck) -> String {
    let command = check.command.trim();
    if check.on {
        command.to_owned()
    } else {
        format!("# {command}")
    }
}

/// Whether `value` of `oxbow.check` is a check that runs.
pub(crate) fn runs(value: &str) -> bool {
    parse_value(value).is_some_and(|check| check.on)
}

/// The same shell for execution and for choosing how to highlight a custom script.
pub fn command_shell() -> String {
    #[cfg(windows)]
    {
        "cmd".to_owned()
    }
    #[cfg(not(windows))]
    {
        std::env::var("SHELL")
            .ok()
            .filter(|s| std::path::Path::new(s).is_absolute() && std::path::Path::new(s).is_file())
            .unwrap_or_else(|| "/bin/sh".to_owned())
    }
}

#[cfg(all(test, unix))]
#[test]
fn checks_fall_back_to_sh_for_an_unusable_shell() {
    const CHILD: &str = "OXBOW_TEST_CHECK_SHELL";
    if std::env::var_os(CHILD).is_some() {
        assert_eq!(command_shell(), "/bin/sh");
        return;
    }
    let result = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "checks::checks_fall_back_to_sh_for_an_unusable_shell"])
        .env(CHILD, "1")
        .env("SHELL", "relative-shell")
        .output()
        .unwrap();
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stdout));
    assert!(String::from_utf8_lossy(&result.stdout).contains("1 passed"));
}

/// Run in the login shell so tools on its PATH are available when the app started from the Dock.
pub(crate) fn shell_command(command: &str) -> GitCommand {
    let args = if cfg!(windows) {
        vec!["/C", command]
    } else {
        vec!["-l", "-c", command]
    };
    // A test run can be quiet for a long while; Stop ends it.
    GitCommand::new(args).program(command_shell()).waits_for_user()
}

impl Repo {
    /// The checks of this repository, in the order they run.
    pub fn commit_checks(&self) -> Result<Vec<CommitCheck>> {
        match self.run(&GitCommand::new([
            "config",
            "--local",
            "--null",
            "--get-all",
            CHECK_KEY,
        ])) {
            Ok(out) => Ok(out.stdout.split('\0').filter_map(parse_value).collect()),
            // 1: none set.
            Err(Error::Command { code: Some(1), .. }) => Ok(Vec::new()),
            Err(err) => Err(err),
        }
    }

    /// Keep `checks` as this repository's, in this order; empty ones are left out.
    pub fn set_commit_checks(&self, checks: &[CommitCheck]) -> Result<()> {
        // Hold Git's lock from the first read until the whole replacement is ready.
        let config = self.common_dir().join("config");
        let io_error = |err| Error::Git(format!("could not update {}: {err}", config.display()));
        let mut lock = gix::lock::File::acquire(
            &config,
            gix::lock::acquire::Fail::Immediately,
            None,
            gix::fs::SharedPermissions::Umask,
            Some(&gix::lock::acquire::resolve_symlink),
        )
        .map_err(Error::git)?;
        let source = lock.resource_path();
        let metadata = match fs::symlink_metadata(&source) {
            Ok(meta) if meta.is_file() => Some(meta),
            Ok(_) => return Err(Error::Git(format!("{} is not a regular file", source.display()))),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(err) => return Err(io_error(err)),
        };
        let scratch = crate::cli::private_temp_folder("oxbow-checks-").map_err(io_error)?;
        let draft = scratch.path().join("config");
        if metadata.is_some() {
            fs::write(&draft, fs::read(&source).map_err(io_error)?).map_err(io_error)?;
        } else {
            fs::write(&draft, []).map_err(io_error)?;
        }
        let draft_path = draft
            .to_str()
            .ok_or_else(|| Error::Git("temporary Git config path is not UTF-8".into()))?;
        match self.run(&GitCommand::new([
            "config",
            "--file",
            draft_path,
            "--unset-all",
            CHECK_KEY,
        ])) {
            // 5: there were none.
            Ok(_) | Err(Error::Command { code: Some(5), .. }) => {}
            Err(err) => return Err(err),
        }
        for check in checks.iter().filter(|c| !c.command.trim().is_empty()) {
            self.run(&GitCommand::new([
                "config",
                "--file",
                draft_path,
                "--add",
                CHECK_KEY,
                &value_of(check),
            ]))?;
        }
        let data = fs::read(draft).map_err(io_error)?;
        lock.with_mut(|file| {
            if let Some(metadata) = metadata {
                file.set_permissions(metadata.permissions())?;
            }
            file.write_all(&data)
        })
        .map_err(io_error)?;
        lock.commit().map_err(Error::git)?;
        Ok(())
    }

    /// The checks that will run before a commit, as the sheets show them before its command:
    /// `ruff check . && npm test`. `None` when none is on, or in Restricted.
    pub(crate) fn checks_before(&self) -> Option<String> {
        let on = self.enabled_commit_checks().ok()?;
        (!on.is_empty()).then(|| on.join(" && "))
    }

    pub(crate) fn enabled_commit_checks(&self) -> Result<Vec<String>> {
        if crate::trust::is_restricted(self.workdir()) {
            return Ok(Vec::new());
        }
        Ok(self
            .commit_checks()?
            .into_iter()
            .filter(|c| c.on)
            .map(|c| c.command)
            .collect())
    }

    /// Stop at the first failure. Only commands that inspect the index see a
    /// changelist's staged content. Tools reading files still see the working copy.
    pub(crate) fn run_commit_checks(
        &self,
        checks: Vec<String>,
        index: Option<&crate::changelists::CheckIndex>,
        on_event: &mut dyn FnMut(ActionEvent),
        cancel: &AtomicBool,
    ) -> Result<()> {
        for check in checks {
            if crate::trust::is_restricted(self.workdir()) {
                return Ok(());
            }
            let mut command = shell_command(&check);
            if let Some(index) = index {
                command = index.command(command);
            }
            on_event(ActionEvent::Command {
                display: command.display(),
            });
            let mut lines: std::collections::VecDeque<String> = std::collections::VecDeque::new();
            let ran = crate::console::role(CHECKS_ROLE, || {
                self.run_streaming(
                    &command,
                    &mut |line| {
                        if !line.progress {
                            if lines.len() == KEPT_LINES {
                                lines.pop_front();
                            }
                            lines.push_back(line.text.clone());
                        }
                        on_event(ActionEvent::Line(line));
                    },
                    cancel,
                )
            });
            match ran {
                Ok(_) => {}
                Err(Error::Command { code, .. }) => {
                    return Err(Error::Check(Box::new(CheckFailure {
                        command: check,
                        code,
                        retry_fix_expect: None,
                        output: Vec::from(lines).join("\n").trim_end().to_owned(),
                    })));
                }
                Err(err) => return Err(err),
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_value_with_a_hash_is_a_check_turned_off() {
        assert_eq!(
            parse_value("ruff check ."),
            Some(CommitCheck {
                command: "ruff check .".into(),
                on: true
            })
        );
        assert_eq!(
            parse_value("#  npm test "),
            Some(CommitCheck {
                command: "npm test".into(),
                on: false
            })
        );
        assert_eq!(parse_value("  "), None);
        assert_eq!(parse_value("#"), None);
        assert!(runs("cargo fmt --check"));
        assert!(!runs("# cargo fmt --check"));
    }

    #[test]
    fn a_check_keeps_its_value_back() {
        for check in [
            CommitCheck {
                command: "npm test".into(),
                on: true,
            },
            CommitCheck {
                command: "npm test".into(),
                on: false,
            },
        ] {
            assert_eq!(parse_value(&value_of(&check)), Some(check));
        }
    }
}
