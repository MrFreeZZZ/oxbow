//! The checkout's comparison base, independent of the graph's production branch.

use crate::cli::GitCommand;
use crate::history::{History, ReadPart};
use crate::repo::{HeadInfo, RefInfo, RefKind, Repo, local_branch_ref};

const REMOTE: &str = "refs/remotes/";

fn config_key(branch: &str) -> String {
    format!("branch.{branch}.vscode-merge-base")
}

fn remote_ref(refs: &[RefInfo], name: &str) -> Option<String> {
    let short = name.strip_prefix(REMOTE).unwrap_or(name);
    refs.iter()
        .find(|r| r.kind == RefKind::Remote && r.name == short)
        .map(|r| format!("{REMOTE}{}", r.name))
}

impl Repo {
    pub(crate) fn comparison_base(
        &self,
        head: &HeadInfo,
        refs: &[RefInfo],
        default_remote: Option<&str>,
        settings: Option<&gix::config::File>,
    ) -> Option<String> {
        let branch = head.branch.as_deref()?;
        if head.commit.is_none() || !refs.iter().any(|r| r.kind == RefKind::Remote) {
            return None;
        }
        let saved = match settings {
            Some(config)
                if config.sections_by_name("includeIf").is_none()
                    && !self.git_dir().join("config.worktree").exists() =>
            {
                config
                    .string_by("branch", branch, "vscode-merge-base")
                    .map(|value| value.to_string().trim().to_owned())
            }
            _ => self.config_value(&config_key(branch)),
        };
        if let Some(saved) = saved
            && let Some(base) = remote_ref(refs, &saved)
        {
            return Some(base);
        }
        if let Some(source) = self.branch_source(branch) {
            let local = source.strip_prefix("refs/heads/").unwrap_or(&source);
            if let Some(parent) = refs.iter().find(|r| r.kind == RefKind::Local && r.name == local) {
                if let Some(t) = &parent.tracking
                    && !t.gone
                    && t.remote != "."
                    && let Some(base) = remote_ref(refs, &format!("{}/{}", t.remote, t.branch))
                {
                    return Some(base);
                }
            } else if let Some(base) = remote_ref(refs, &source) {
                return Some(base);
            }
        }
        let symbolic = format!("{REMOTE}{}/HEAD", default_remote?);
        if self.uses_reftable() {
            let target = self.run(&GitCommand::new(["symbolic-ref", "-q", &symbolic])).ok()?;
            return remote_ref(refs, target.stdout.trim().strip_prefix(REMOTE)?);
        }
        let repo = self.local();
        let mut reference = repo.try_find_reference(symbolic.as_str()).ok()??;
        for _ in 0..5 {
            match reference.target() {
                gix::refs::TargetRef::Object(_) => return None,
                gix::refs::TargetRef::Symbolic(target) => {
                    let name = target.as_bstr().to_string();
                    if let Some(base) = name.strip_prefix(REMOTE).and_then(|name| remote_ref(refs, name)) {
                        return Some(base);
                    }
                    reference = reference.follow()?.ok()?;
                }
            }
        }
        None
    }

    fn branch_source(&self, branch: &str) -> Option<String> {
        let log = self
            .run(&GitCommand::new([
                "reflog",
                "show",
                "--format=%gs",
                "-n2",
                "--grep-reflog=^branch: Created from ",
                &local_branch_ref(branch),
                "--",
            ]))
            .ok()?;
        let mut lines = log.stdout.lines();
        let source = lines.next()?.strip_prefix("branch: Created from ")?;
        if lines.next().is_some() {
            return None;
        }
        if source != "HEAD" {
            return Some(source.to_owned());
        }
        // switch -c records HEAD. Only the earliest checkout into this exact branch names its source.
        let log = self
            .run(&GitCommand::new([
                "reflog",
                "show",
                "--format=%gs",
                "--fixed-strings",
                &format!("--grep-reflog= to {branch}"),
                "HEAD",
                "--",
            ]))
            .ok()?;
        log.stdout.lines().rev().find_map(|line| {
            let (from, to) = line.strip_prefix("checkout: moving from ")?.split_once(" to ")?;
            (to == branch).then(|| from.to_owned())
        })
    }

    /// Only the app persists the inferred remote. Background history reads stay read-only.
    pub fn remember_comparison_base(&self, history: &History) {
        let (Some(branch), Some(base)) = (&history.head.branch, &history.comparison_base) else {
            return;
        };
        let Some(short) = base.strip_prefix(REMOTE) else { return };
        if history.unchanged
            || history.problems.iter().any(|p| p.part == ReadPart::Tracking)
            || crate::trust::is_restricted(self.workdir())
        {
            return;
        }
        let saved = self
            .local()
            .config_snapshot()
            .plumbing()
            .string_by("branch", branch.as_str(), "vscode-merge-base");
        let before = saved.as_ref().map(|value| value.as_slice());
        if before == Some(short.as_bytes()) || before == Some(base.as_bytes()) {
            return;
        }
        let key = config_key(branch);
        // A concurrent edit can name a remote branch absent from the earlier ref list.
        if self.head().is_ok_and(|head| head == history.head)
            && self.config_value(&key).as_deref().map(str::as_bytes) == before
        {
            // A read-only checkout can still compare even when the cache cannot be written.
            let _ = self.set_local_config(&key, Some(short));
        }
    }
}
