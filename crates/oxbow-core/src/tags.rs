//! Tags: making, pushing and deleting them, and which ones the remote has.
//!
//! `git push` never sends tags, so a tag is easily left on one computer. Git keeps no record of
//! the remote's tags either, so Oxbow asks the remote (`git ls-remote --tags`) after fetching and
//! keeps the answer in `.git/OXBOW_REMOTE_TAGS`; tags missing from it are drawn as local.

use std::collections::BTreeMap;
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::action::{Action, ActionEvent};
use crate::cli::GitCommand;
use crate::error::{Error, Result};
use crate::remote::FetchTarget;
use crate::repo::Repo;

const REMOTE_TAGS: &str = "OXBOW_REMOTE_TAGS";

/// Tag commands of [`crate::worktree::Action`].
pub(crate) fn plan_create(name: &str, commit: &str, message: Option<&str>, push: Option<&str>) -> Vec<GitCommand> {
    let mut commands = Vec::new();
    match message.map(str::trim).filter(|m| !m.is_empty()) {
        Some(message) => {
            let mut args = vec!["tag".to_owned(), "-a".to_owned(), name.to_owned()];
            for paragraph in crate::plan::paragraphs(message) {
                args.push("-m".to_owned());
                args.push(paragraph);
            }
            args.push(commit.to_owned());
            commands.push(GitCommand::new(args).comment("-a: an annotated tag, with its own message, author and date"));
        }
        None => commands
            .push(GitCommand::new(["tag", name, commit]).comment("a lightweight tag: just a name for the commit")),
    }
    if let Some(remote) = push {
        commands.push(push_command(remote, &[name.to_owned()]));
    }
    commands
}

pub(crate) fn push_command(remote: &str, names: &[String]) -> GitCommand {
    // A tag may be named `--receive-pack=…`: given in full after --end-of-options, a name is only
    // ever a name.
    let mut args = vec!["push".to_owned(), "--end-of-options".to_owned(), remote.to_owned()];
    args.extend(names.iter().map(|name| format!("refs/tags/{name}")));
    GitCommand::new(args)
        .comment("git push never sends tags on its own; refs/tags/<name> sends that one")
        .with_progress()
}

pub(crate) fn plan_delete(name: &str, remote: Option<&str>) -> Vec<GitCommand> {
    let mut commands = Vec::new();
    // The remote first: if it can't be reached, the tag is still here to try again.
    if let Some(remote) = remote {
        commands.push(
            GitCommand::new([
                "push",
                remote,
                "--delete",
                "--end-of-options",
                &format!("refs/tags/{name}"),
            ])
            .comment(format!("--delete: remove the tag on {remote}"))
            .with_progress(),
        );
    }
    commands.push(
        GitCommand::new(["tag", "-d", "--end-of-options", name]).comment("-d: delete the tag here; the commit stays"),
    );
    commands
}

pub(crate) fn plan_fetch(remote: &str) -> Vec<GitCommand> {
    vec![
        GitCommand::new(["fetch", remote, "--tags"])
            .comment("--tags: every tag, also ones on commits no branch has")
            .with_progress(),
    ]
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagDifference {
    pub name: String,
    pub local_id: String,
    pub remote_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagComparison {
    pub remote: String,
    pub target: Option<String>,
    pub checked_at: Option<u64>,
    pub stale: bool,
    pub differences: Vec<TagDifference>,
    pub unknown: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize)]
struct RemoteTags {
    version: u8,
    remote: String,
    target: Option<String>,
    checked_at: Option<u64>,
    stale: bool,
    tags: BTreeMap<String, Option<String>>,
}

type TagCacheStamp = (SystemTime, u64);
type CachedRemoteTags = (TagCacheStamp, Arc<RemoteTags>);

#[derive(Clone, Default)]
pub(crate) struct RemoteTagsCache(Arc<Mutex<Option<CachedRemoteTags>>>);

impl Repo {
    fn tag_target(&self, remote: &str) -> Option<String> {
        self.fetch_targets(Some(remote)).first()?.tag_target(self.workdir())
    }

    /// Ask `remote` which tag objects it has. A failed refresh keeps the last comparison.
    pub fn refresh_remote_tags(&self, remote: &str) -> Result<bool> {
        let fresh = self.reopen()?;
        let Some(target) = fresh.tag_target(remote) else {
            return Ok(false);
        };
        let previous = fresh.saved_remote_tags(remote, Some(&target));
        let command = crate::ssh::noninteractive(GitCommand::new(["ls-remote", "--tags", "--refs", "--", remote]));
        let result = fresh.run(&command);
        if fresh.reopen()?.tag_target(remote).as_ref() != Some(&target) {
            return Ok(false);
        }
        let out = match result {
            Ok(out) => out,
            Err(err) => {
                if let Some(previous) = previous.as_deref()
                    && !previous.stale
                {
                    let mut previous = previous.clone();
                    previous.stale = true;
                    fresh.save_remote_tags(&previous)?;
                }
                return Err(err);
            }
        };
        let tags = parse_ls_remote(&out.stdout);
        let changed = previous
            .as_ref()
            .is_none_or(|old| old.target.as_ref() != Some(&target) || old.stale || old.tags != tags);
        fresh.save_remote_tags(&RemoteTags {
            version: 2,
            remote: remote.to_owned(),
            target: Some(target),
            checked_at: SystemTime::now().duration_since(UNIX_EPOCH).ok().map(|d| d.as_secs()),
            stale: false,
            tags,
        })?;
        Ok(changed)
    }

    fn saved_remote_tags(&self, remote: &str, target: Option<&str>) -> Option<Arc<RemoteTags>> {
        let path = self.git_dir().join(REMOTE_TAGS);
        let stamp = || {
            let meta = path.metadata().ok()?;
            Some((meta.modified().ok()?, meta.len()))
        };
        let mut cache = self.remote_tags.0.lock().expect("remote tags lock");
        let before = stamp()?;
        let saved = match cache.as_ref() {
            Some((cached, saved)) if *cached == before => saved.clone(),
            _ => {
                let text = std::fs::read_to_string(&path).ok()?;
                let saved = Arc::new(parse_remote_tags(&text)?);
                if stamp() == Some(before) {
                    *cache = Some((before, saved.clone()));
                }
                saved
            }
        };
        let legacy = saved.version == 1 && saved.target.is_none();
        (saved.remote == remote
            && (legacy || (saved.version == 2 && target.is_some() && saved.target.as_deref() == target)))
            .then_some(saved)
    }

    fn save_remote_tags(&self, tags: &RemoteTags) -> Result<()> {
        let repo = self.local();
        let dir = repo.git_dir();
        let mut file = tempfile::NamedTempFile::new_in(dir).map_err(Error::git)?;
        serde_json::to_writer(&mut file, tags).map_err(Error::git)?;
        file.flush().map_err(Error::git)?;
        file.persist(dir.join(REMOTE_TAGS)).map_err(Error::git)?;
        *self.remote_tags.0.lock().expect("remote tags lock") = None;
        Ok(())
    }

    fn tag_ref_id(&self, reference: &str) -> Option<String> {
        let repo = self.local();
        let reference = repo.try_find_reference(reference).ok()??;
        match reference.target() {
            gix::refs::TargetRef::Object(id) => Some(id.to_string()),
            gix::refs::TargetRef::Symbolic(_) => None,
        }
    }

    pub(crate) fn compare_tags(
        &self,
        tag_objects: &BTreeMap<String, gix::ObjectId>,
        remote: Option<&FetchTarget>,
    ) -> (Vec<String>, Option<TagComparison>) {
        let Some(remote) = remote else {
            return (Vec::new(), None);
        };
        let target = remote.tag_target(self.workdir());
        let cache = self.saved_remote_tags(remote.name(), target.as_deref());
        let mut comparison = TagComparison {
            remote: remote.name().to_owned(),
            target,
            checked_at: cache.as_ref().and_then(|cache| cache.checked_at),
            stale: cache.as_ref().is_some_and(|cache| cache.stale),
            differences: Vec::new(),
            unknown: Vec::new(),
        };
        let mut local = Vec::new();
        for (name, object) in tag_objects {
            let known = cache.as_ref().map(|cache| cache.tags.get(name));
            match known {
                Some(None) => local.push(name.clone()),
                Some(Some(Some(remote_id))) => {
                    if gix::ObjectId::from_hex(remote_id.as_bytes()).as_ref().ok() != Some(object) {
                        comparison.differences.push(TagDifference {
                            name: name.clone(),
                            local_id: object.to_string(),
                            remote_id: remote_id.clone(),
                        });
                    }
                }
                _ => comparison.unknown.push(name.clone()),
            }
        }
        (local, Some(comparison))
    }

    pub(crate) fn plan_remote_tag(&self, action: &Action) -> Result<Vec<GitCommand>> {
        let Action::UseRemoteTag {
            name,
            remote,
            local_id,
            remote_id,
            temporary,
            ..
        } = action
        else {
            unreachable!("only a remote tag replacement has this plan");
        };
        let reference = format!("refs/tags/{name}");
        if name.is_empty()
            || gix::validate::reference::name(reference.as_str().into()).is_err()
            || !is_tag_id(local_id)
            || !is_tag_id(remote_id)
            || local_id == remote_id
            || temporary.len() != 36
            || !temporary.bytes().enumerate().all(|(index, byte)| {
                if matches!(index, 8 | 13 | 18 | 23) {
                    byte == b'-'
                } else {
                    byte.is_ascii_hexdigit()
                }
            })
        {
            return Err(Error::Git("Invalid tag comparison.".into()));
        }
        if !crate::config::git_at_least(2, 29) {
            return Err(Error::Git("Using a remote tag requires Git 2.29 or later.".into()));
        }
        let temporary = temporary_tag(temporary);
        Ok(vec![
            GitCommand::new([
                "-c",
                "maintenance.auto=false",
                "-c",
                "gc.auto=0",
                "fetch",
                "--no-tags",
                "--no-prune",
                "--no-prune-tags",
                "--no-write-fetch-head",
                "--no-recurse-submodules",
                "--refmap=",
                "--",
                remote,
                &format!("{reference}:{temporary}"),
            ])
            .with_progress()
            .comment("download only the checked tag into a temporary ref"),
            GitCommand::new(["update-ref", "--no-deref", &reference, remote_id, local_id])
                .comment("replace the tag only while the local object ID still matches"),
            GitCommand::new(["update-ref", "--no-deref", "-d", &temporary]).comment("remove the temporary ref"),
        ])
    }

    pub(crate) fn use_remote_tag(
        &self,
        action: &Action,
        on_event: &mut dyn FnMut(ActionEvent),
        cancel: &AtomicBool,
    ) -> Result<String> {
        let Action::UseRemoteTag {
            name,
            remote,
            target,
            local_id,
            remote_id,
            temporary,
        } = action
        else {
            unreachable!("only a remote tag replacement runs here");
        };
        let commands = self.plan_remote_tag(action)?;
        let reference = format!("refs/tags/{name}");
        let temporary = temporary_tag(temporary);
        let check_target = |repo: &Repo| {
            repo.default_remote().as_deref() == Some(remote)
                && repo.tag_target(remote).as_ref() == Some(target)
                && repo.tag_ref_id(&reference).as_ref() == Some(local_id)
        };
        let fresh = self.reopen()?;
        if !check_target(&fresh)
            || !fresh
                .saved_remote_tags(remote, Some(target))
                .is_some_and(|cache| !cache.stale && cache.tags.get(name).and_then(Option::as_ref) == Some(remote_id))
        {
            return Err(tag_changed());
        }
        if self
            .local()
            .try_find_reference(temporary.as_str())
            .map_err(Error::git)?
            .is_some()
        {
            return Err(Error::Git("That temporary tag ref is already in use.".into()));
        }
        let result = (|| {
            let fetch = crate::ssh::interactive(commands[0].clone()).env("LC_ALL", "C");
            on_event(ActionEvent::Command {
                display: fetch.display(),
            });
            let fetched = crate::console::main(|| {
                self.run_streaming(&fetch, &mut |line| on_event(ActionEvent::Line(line)), cancel)
            });
            if let Err(Error::Command { output, .. }) = &fetched
                && output.contains("couldn't find remote ref")
            {
                return Err(tag_changed());
            }
            fetched?;
            if !check_target(&self.reopen()?) || self.tag_ref_id(&temporary).as_ref() != Some(remote_id) {
                return Err(tag_changed());
            }
            if cancel.load(Ordering::Relaxed) {
                return Err(Error::Cancelled);
            }
            let update = &commands[1];
            on_event(ActionEvent::Command {
                display: update.display(),
            });
            // Once the CAS starts, finish it and record Undo even if Stop arrives.
            crate::console::main(|| crate::cli::unstoppable(|| self.run(update))).map_err(|err| {
                if self.tag_ref_id(&reference).as_ref() != Some(local_id) {
                    tag_changed()
                } else {
                    err
                }
            })?;
            Ok(format!("Updated {name} from {remote}."))
        })();
        let cleanup = match self.local().try_find_reference(temporary.as_str()) {
            Ok(Some(_)) => {
                let cleanup = &commands[2];
                on_event(ActionEvent::Command {
                    display: cleanup.display(),
                });
                crate::console::main(|| crate::cli::unstoppable(|| self.run(cleanup))).map(|_| ())
            }
            Ok(None) => Ok(()),
            Err(err) => Err(Error::git(err)),
        };
        if let Err(err) = cleanup {
            crate::console::note(format!("Couldn’t remove the temporary tag ref: {err}"));
        }
        result
    }

    pub(crate) fn tag_mutation_target(&self, action: &Action) -> Option<String> {
        let remote = match action {
            Action::CreateTag { push: Some(remote), .. }
            | Action::PushTags { remote, .. }
            | Action::DeleteTag {
                remote: Some(remote), ..
            } => remote,
            _ => return None,
        };
        let fresh = self.reopen().ok()?;
        let repo = fresh.local();
        let found = repo.find_remote(remote.as_str()).ok()?;
        if found.url(gix::remote::Direction::Fetch) != found.url(gix::remote::Direction::Push) {
            return None;
        }
        fresh.tag_target(remote)
    }

    /// A push confirms only the names at the fetch endpoint. The next refresh reads their IDs.
    pub(crate) fn after_tags(&self, action: &Action, before: Option<&str>) {
        let Some(before) = before else { return };
        if self.tag_mutation_target(action).as_deref() != Some(before) {
            return;
        }
        let (remote, added, removed) = match action {
            Action::CreateTag {
                name,
                push: Some(remote),
                ..
            } => (remote, std::slice::from_ref(name), &[][..]),
            Action::PushTags { remote, names } => (remote, names.as_slice(), &[][..]),
            Action::DeleteTag {
                name,
                remote: Some(remote),
            } => (remote, &[][..], std::slice::from_ref(name)),
            _ => return,
        };
        let Some(known) = self.saved_remote_tags(remote, Some(before)) else {
            return;
        };
        let mut known = (*known).clone();
        for name in added {
            known.tags.insert(name.clone(), None);
        }
        for name in removed {
            known.tags.remove(name);
        }
        if let Err(err) = self.save_remote_tags(&known) {
            crate::console::note(format!("Couldn’t save the remote tag comparison: {err}"));
        }
    }
}

fn parse_remote_tags(text: &str) -> Option<RemoteTags> {
    if let Ok(tags) = serde_json::from_str(text) {
        return Some(tags);
    }
    let mut lines = text.lines();
    Some(RemoteTags {
        version: 1,
        remote: lines.next()?.to_owned(),
        target: None,
        checked_at: None,
        stale: false,
        tags: lines.map(|name| (name.to_owned(), None)).collect(),
    })
}

pub(crate) fn tag_changed() -> Error {
    Error::Changed("The tag or its remote changed since you previewed it.".into())
}

fn temporary_tag(id: &str) -> String {
    format!("refs/oxbow/tag-fetch/{id}")
}

fn is_tag_id(id: &str) -> bool {
    id.len() == 40 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn parse_ls_remote(out: &str) -> BTreeMap<String, Option<String>> {
    out.lines()
        .filter_map(|line| line.split_once('\t'))
        .filter_map(|(id, name)| {
            let name = name.strip_prefix("refs/tags/")?;
            is_tag_id(id).then(|| (name.to_owned(), Some(id.to_owned())))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ls_remote_names() {
        let out = format!(
            "{}\trefs/tags/v1.0.0\n{}\trefs/tags/release/2\n",
            "a".repeat(40),
            "b".repeat(40)
        );
        let names: Vec<_> = parse_ls_remote(&out).into_keys().collect();
        assert_eq!(names, ["release/2", "v1.0.0"]);
    }

    #[test]
    fn annotated_tag_carries_its_message() {
        let commands = plan_create("v1.0.0", "abc123", Some("First release"), Some("origin"));
        assert_eq!(commands[0].display(), "git tag -a v1.0.0 -m 'First release' abc123");
        assert_eq!(
            commands[1].display(),
            "git push --end-of-options origin refs/tags/v1.0.0"
        );
        let light = plan_create("v1.0.0", "abc123", Some("  "), None);
        assert_eq!(light.len(), 1);
        assert_eq!(light[0].display(), "git tag v1.0.0 abc123");
    }
}
