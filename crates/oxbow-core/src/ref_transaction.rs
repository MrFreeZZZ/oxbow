//! An update-ref old OID alone does not distinguish a direct ref from a symref to
//! the same object. Prepare first, then inspect the refs while Git holds their locks.

use crate::cli::CommandOutput;
use crate::{Error, GitCommand, Repo, Result};

use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Edit {
    pub name: String,
    pub before: Option<String>,
    pub after: Option<String>,
}

// Reserve room for quoting, Git's own arguments and the executable on Windows.
const REF_ARG_BYTES: usize = 12 * 1024;

fn valid_name(name: &str) -> bool {
    name.starts_with("refs/") && gix::validate::reference::name(name.into()).is_ok()
}

impl Repo {
    pub(crate) fn edit_refs(&self, edits: Vec<Edit>, message: &str) -> Result<GitCommand> {
        let mut input = String::from("start\n");
        for edit in &edits {
            let name = &edit.name;
            if !valid_name(name) || edit.before.iter().chain(&edit.after).any(|id| !self.is_full_oid(id)) {
                return Err(Error::Git("Invalid reference or object ID".into()));
            }
            input.push_str(&match (&edit.before, &edit.after) {
                (Some(old), Some(new)) => format!("update {name} {new} {old}\n"),
                (Some(old), None) => format!("delete {name} {old}\n"),
                (None, Some(new)) => format!("create {name} {new}\n"),
                (None, None) => return Err(Error::Git("Missing reference edit".into())),
            });
        }
        input.push_str("prepare\ncommit\n");
        let mut cmd = GitCommand::new(["update-ref", "--no-deref", "--stdin", "-m", message]).input(input);
        cmd.ref_edits = edits;
        Ok(cmd)
    }

    /// Batch direct refs, then verify all missing names together. for-each-ref omits
    /// dangling symrefs. cat-file warns on them even for an unresolved name.
    /// Require exactly one "missing" reply per input and no diagnostics.
    pub(crate) fn check_ref_edits(&self, edits: &[Edit]) -> Result<()> {
        let invalid = || Error::Changed("Reference state changed or could not be verified.".into());
        let mut names = std::collections::HashSet::new();
        let occupied = if edits.iter().any(|e| e.name.starts_with("refs/heads/")) {
            self.occupied_branches()?
        } else {
            Default::default()
        };
        for edit in edits {
            if let Some(branch) = edit.name.strip_prefix("refs/heads/")
                && let Some(place) = occupied.get(branch)
            {
                return Err(Error::Changed(format!("{branch} {place}")));
            }
            if !valid_name(&edit.name) || !names.insert(&edit.name) {
                return Err(invalid());
            }
        }
        // Keep the positional path for all pre-reftable versions, including
        // builds without --stdin. Never retry a failed or incomplete query.
        if crate::config::git_at_least(2, 45) {
            self.check_ref_batch(edits, true)?;
        } else {
            self.check_ref_args(edits)?;
        }
        let missing = edits.iter().filter(|e| e.before.is_none()).map(|e| e.name.as_str());
        if !self.confirm_missing(missing)? {
            return Err(invalid());
        }
        Ok(())
    }

    fn check_ref_args(&self, edits: &[Edit]) -> Result<()> {
        let mut start = 0;
        let mut size = 0;
        for (i, edit) in edits.iter().enumerate() {
            let bytes = edit.name.len() + 1;
            if bytes > REF_ARG_BYTES {
                return Err(Error::Git("Reference name too long for this version of Git.".into()));
            }
            if size + bytes > REF_ARG_BYTES {
                self.check_ref_batch(&edits[start..i], false)?;
                start = i;
                size = 0;
            }
            size += bytes;
        }
        self.check_ref_batch(&edits[start..], false)
    }

    fn check_ref_batch(&self, edits: &[Edit], stdin: bool) -> Result<()> {
        if edits.is_empty() {
            return Ok(());
        }
        let invalid = || Error::Changed("Reference state changed or could not be verified.".into());
        let mut remaining = std::collections::HashMap::new();
        let mut cmd =
            GitCommand::new(["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)"]).require_eof();
        cmd.args.push(if stdin { "--stdin" } else { "--" }.into());
        let mut input = String::new();
        for edit in edits {
            remaining.insert(edit.name.as_str(), edit.before.as_deref());
            if stdin {
                input.push_str(&edit.name);
                input.push('\n');
            } else {
                cmd.args.push(edit.name.clone());
            }
        }
        let out = self.run_with_input(&cmd, stdin.then_some(input.as_bytes()))?;
        if !out.stderr.is_empty()
            || out.stdout.contains('\u{fffd}')
            || (!out.stdout.is_empty() && !out.stdout.ends_with('\n'))
        {
            return Err(invalid());
        }
        for row in out.stdout.lines() {
            let (name, value) = row.split_once('\0').ok_or_else(invalid)?;
            let (id, symref) = value.split_once('\0').ok_or_else(invalid)?;
            if !symref.is_empty() || !self.is_full_oid(id) || remaining.remove(name) != Some(Some(id)) {
                return Err(invalid());
            }
        }
        if remaining.values().any(Option::is_some) {
            return Err(invalid());
        }
        Ok(())
    }

    pub(crate) fn run_ref_transaction(&self, cmd: &GitCommand, cancel: &AtomicBool) -> Result<CommandOutput> {
        let check = || {
            if cancel.load(Ordering::Relaxed) {
                return Err(Error::Cancelled);
            }
            self.check_ref_edits(&cmd.ref_edits)
        };
        check()?;
        let request = cmd
            .input
            .as_deref()
            .and_then(|s| s.strip_suffix("commit\n"))
            .ok_or_else(|| Error::Git("Incomplete reference transaction".into()))?;
        let mut reply = Reply::default();
        crate::cli::transaction(self.workdir(), cmd, request, cancel, |chunk, sent| {
            reply.receive(chunk, sent, || {
                let result = check();
                if cancel.load(Ordering::Acquire) {
                    Err(Error::Cancelled)
                } else {
                    result
                }
            })
        })?;
        reply.finish()?;
        Ok(CommandOutput::default())
    }
}

const PREPARED: &[u8] = b"start: ok\nprepare: ok\n";
const ABORTED: &[u8] = b"start: ok\nprepare: ok\nabort: ok\n";
const COMMITTED: &[u8] = b"start: ok\nprepare: ok\ncommit: ok\n";

#[derive(Default)]
struct Reply {
    bytes: Vec<u8>,
    decision: Option<Result<()>>,
}

impl Reply {
    fn receive(
        &mut self,
        chunk: &[u8],
        sent: bool,
        check: impl FnOnce() -> Result<()>,
    ) -> Result<Option<&'static [u8]>> {
        // Stop can send abort without waiting for prepare. Both replies
        // can then arrive together, or split at any byte boundary.
        if sent && self.decision.is_none() {
            self.decision = Some(Err(Error::Cancelled));
        }
        let expected = match self.decision {
            None => PREPARED,
            Some(Ok(())) => COMMITTED,
            Some(Err(_)) => ABORTED,
        };
        if !expected[self.bytes.len()..].starts_with(chunk) {
            return Err(Error::Git("Unexpected response from git update-ref".into()));
        }
        self.bytes.extend_from_slice(chunk);
        if self.decision.is_none() && self.bytes == PREPARED {
            let result = check();
            let commit = result.is_ok();
            self.decision = Some(result);
            return Ok(Some(if commit { b"commit\n" } else { b"abort\n" }));
        }
        Ok(None)
    }

    fn finish(self) -> Result<()> {
        match self.decision {
            Some(Ok(())) if self.bytes == COMMITTED => Ok(()),
            Some(Err(err)) if self.bytes == ABORTED => Err(err),
            _ => Err(Error::Git("Git did not confirm the reference transaction".into())),
        }
    }
}

#[test]
fn early_abort_must_be_confirmed_regardless_of_pipe_boundaries() {
    for size in 1..=ABORTED.len() {
        let mut reply = Reply::default();
        for bytes in ABORTED.chunks(size) {
            assert!(
                reply
                    .receive(bytes, true, || panic!("abort already sent"))
                    .unwrap()
                    .is_none()
            );
        }
        assert!(matches!(reply.finish(), Err(Error::Cancelled)));
    }
    for bytes in [COMMITTED, b"start: ok\nprepare: ok\nabort: ok\nextra", b"garbage"] {
        assert!(Reply::default().receive(bytes, true, || Ok(())).is_err());
    }
    let mut reply = Reply::default();
    reply.receive(PREPARED, true, || Ok(())).unwrap();
    assert!(matches!(reply.finish(), Err(Error::Git(_))));
    assert!(Reply::default().receive(ABORTED, false, || Ok(())).is_err());
}

#[cfg(test)]
#[test]
fn reference_checks_do_not_spawn_per_branch() {
    use crate::cli::{recording, run_in};
    let dir = tempfile::tempdir().unwrap();
    let git = |args: &[&str]| {
        run_in(dir.path(), &GitCommand::new(args.iter().copied()), None)
            .unwrap()
            .stdout
            .trim()
            .to_owned()
    };
    git(&["init", "-b", "main"]);
    git(&[
        "-c",
        "user.name=Tester",
        "-c",
        "user.email=t@example.org",
        "commit",
        "--allow-empty",
        "-m",
        "root",
    ]);
    let id = git(&["rev-parse", "HEAD"]);
    let repo = Repo::open(dir.path()).unwrap();
    let mut counts = Vec::new();
    for n in [1, 12] {
        for create in [true, false] {
            let edits: Vec<_> = (0..n)
                .map(|i| Edit {
                    name: format!("refs/heads/topic-{i}"),
                    before: (!create).then(|| id.clone()),
                    after: create.then(|| id.clone()),
                })
                .collect();
            let (result, reads) = recording(|| {
                repo.check_ref_edits(&edits)?;
                let command = repo.edit_refs(edits, "check")?;
                repo.run(&command)
            });
            result.unwrap();
            eprintln!("{n} create={create}: {}", reads.len());
            counts.push(reads.len());
        }
    }
    assert_eq!(counts[..2], counts[2..]);
}

#[cfg(test)]
#[test]
fn batch_check_rejects_dangling_and_same_oid_symrefs() {
    let dir = tempfile::tempdir().unwrap();
    let git = |args: &[&str]| {
        crate::cli::run_in(dir.path(), &GitCommand::new(args.iter().copied()), None)
            .unwrap()
            .stdout
            .trim()
            .to_owned()
    };
    git(&["init", "-b", "main"]);
    git(&[
        "-c",
        "user.name=Tester",
        "-c",
        "user.email=t@example.org",
        "commit",
        "--allow-empty",
        "-m",
        "root",
    ]);
    let id = git(&["rev-parse", "HEAD"]);
    let repo = Repo::open(dir.path()).unwrap();
    let name = "refs/heads/topic";
    let edit = Edit {
        name: name.into(),
        before: None,
        after: Some(id.clone()),
    };
    let create = repo.edit_refs(vec![edit.clone()], "Create topic").unwrap();
    git(&["symbolic-ref", name, "refs/heads/missing"]);
    assert!(repo.check_ref_edits(&[edit]).is_err());
    assert!(repo.run(&create).is_err());
    assert_eq!(git(&["symbolic-ref", name]), "refs/heads/missing");
    git(&["symbolic-ref", name, "refs/heads/main"]);
    assert!(
        repo.check_ref_edits(&[Edit {
            name: name.into(),
            before: Some(id),
            after: None
        }])
        .is_err()
    );
}

#[cfg(test)]
#[test]
fn legacy_ref_batches_respect_byte_boundaries_and_validate_every_reply() {
    use crate::cli::{recording, run_in};
    let dir = tempfile::tempdir().unwrap();
    let git = |args: &[&str]| {
        run_in(dir.path(), &GitCommand::new(args.iter().copied()), None)
            .unwrap()
            .stdout
            .trim()
            .to_owned()
    };
    git(&["init", "-b", "main"]);
    git(&[
        "-c",
        "user.name=Tester",
        "-c",
        "user.email=t@example.org",
        "commit",
        "--allow-empty",
        "-m",
        "root",
    ]);
    let id = git(&["rev-parse", "HEAD"]);
    let repo = Repo::open(dir.path()).unwrap();
    let limit = REF_ARG_BYTES / 128;
    let mut edits = Vec::new();
    for i in 0..=limit {
        let mut name = format!("refs/tags/élève-{i}-");
        name.push_str(&"a".repeat(127 - name.len()));
        edits.push(Edit {
            name,
            before: None,
            after: Some(id.clone()),
        });
    }
    for (n, batches) in [(limit, 1), (limit + 1, 2)] {
        let (result, reads) = recording(|| repo.check_ref_args(&edits[..n]));
        result.unwrap();
        assert_eq!(reads.len(), batches);
        assert!(
            reads
                .iter()
                .all(|r| r.contains("for-each-ref") && r.contains(" -- ") && !r.contains("--stdin"))
        );
    }
    let command = repo.edit_refs(edits.clone(), "Create tags").unwrap();
    let (result, reads) = recording(|| repo.run(&command));
    result.unwrap();
    let stdin = crate::config::git_at_least(2, 45);
    let lookups: Vec<_> = reads.iter().filter(|r| r.contains("for-each-ref")).collect();
    assert_eq!(lookups.len(), if stdin { 2 } else { 4 });
    assert!(lookups.iter().all(|r| r.contains("--stdin") == stdin));
    assert_eq!(reads.iter().filter(|r| r.contains("cat-file")).count(), 2);
    for edit in &mut edits {
        std::mem::swap(&mut edit.before, &mut edit.after);
    }
    repo.check_ref_args(&edits).unwrap();
    let last = edits[limit].name.clone();
    git(&["update-ref", "-d", &last]);
    assert!(repo.check_ref_args(&edits).is_err());
    git(&["symbolic-ref", &last, "refs/heads/main"]);
    assert!(repo.check_ref_args(&edits).is_err());
    edits[limit] = edits[0].clone();
    assert!(repo.check_ref_edits(&edits).is_err());
    for name in [
        "refs/tags/*",
        "refs/tags/a\nrefs/tags/b",
        "--stdin",
        "refs/tags/../main",
    ] {
        edits[limit].name = name.into();
        assert!(repo.check_ref_edits(&edits).is_err());
    }
    edits[limit].name = format!("refs/tags/{}", "a".repeat(REF_ARG_BYTES));
    assert!(repo.check_ref_args(&edits[limit..]).is_err());
}
