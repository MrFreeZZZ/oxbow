//! Only observe an actual RenameBranch run. A command event marks its start, not success.
use super::*;
use oxbow_core::repo::RefTarget;
use oxbow_core::{Action, ActionEvent};

struct Move {
    old: String,
    new: String,
}

pub(crate) struct Rename {
    prepared: CommandResult<Binding>,
    commands: Vec<String>,
    started: usize,
}

struct Binding {
    file: PathBuf,
    key: String,
    revision: u64,
    tip: RefTarget,
    local: Move,
    remote: Option<Move>,
}

fn target(repo: &Repo, name: &str) -> CommandResult<Option<RefTarget>> {
    repo.read_ref_target(name).map_err(|_| UNAVAILABLE.into())
}

impl Binding {
    fn prepare(file: PathBuf, repo: &Repo, action: &Action) -> CommandResult<Option<Self>> {
        let Action::RenameBranch { from, to, upstream } = action else {
            return Ok(None);
        };
        let key = repository_key(repo)?;
        let saved = read_saved(&file, &key, repo.oid_hex_len())?;
        let local = Move {
            old: format!("refs/heads/{from}"),
            new: format!("refs/heads/{to}"),
        };
        let remote = upstream.as_ref().map(|up| Move {
            old: format!("refs/remotes/{}/{}", up.remote, up.branch),
            new: format!("refs/remotes/{}/{to}", up.remote),
        });
        let saved_on = |m: &Move| saved.entries.iter().any(|e| e.key.branch() == Some(&m.old));
        if !saved_on(&local) && !remote.as_ref().is_some_and(saved_on) {
            return Ok(None);
        }
        let Some(tip @ RefTarget::Direct(_)) = target(repo, &local.old)? else {
            return Err(UNAVAILABLE.into());
        };
        if target(repo, &local.new)?.is_some() {
            return Ok(None);
        }
        let remote = remote.filter(saved_on);
        if let Some(m) = &remote
            && (!matches!(target(repo, &m.old)?, Some(RefTarget::Direct(_))) || target(repo, &m.new)?.is_some())
        {
            return Err(UNAVAILABLE.into());
        }
        Ok(Some(Self {
            file,
            key,
            revision: saved.revision,
            tip,
            local,
            remote,
        }))
    }

    fn apply(
        self,
        repo: &Repo,
        success: bool,
        ensure: impl FnMut() -> CommandResult<()>,
    ) -> CommandResult<Option<Snapshot>> {
        let repo = repo.reopen().map_err(|_| UNAVAILABLE)?;
        let confirmed = |m: &Move| -> CommandResult<bool> {
            Ok(target(&repo, &m.old)?.is_none() && target(&repo, &m.new)?.as_ref() == Some(&self.tip))
        };
        if repository_key(&repo)? != self.key {
            return Err(UNAVAILABLE.into());
        }
        if !confirmed(&self.local)? {
            if target(&repo, &self.local.old)?.as_ref() == Some(&self.tip) && target(&repo, &self.local.new)?.is_none()
            {
                return Ok(None); // rolled back
            }
            return Err(UNAVAILABLE.into());
        }
        let mut moves = vec![self.local];
        if let Some(m) = self.remote
            && success
        {
            if !confirmed(&m)? {
                return Err(UNAVAILABLE.into());
            }
            moves.push(m);
        }
        let branches = repo.favorite_branches(&[]).map_err(|_| UNAVAILABLE)?;
        let (snapshot, changed) = update(
            &self.file,
            self.key,
            repo.oid_hex_len(),
            self.revision,
            ensure,
            |saved| {
                let mut changed = false;
                for m in &moves {
                    if !saved.entries.iter().any(|e| e.key.branch() == Some(&m.old)) {
                        continue;
                    }
                    let key = Key::Branch { r#ref: m.new.clone() };
                    if !branches.contains_key(&m.new)
                        || branches.contains_key(&m.old)
                        || saved.entries.iter().any(|e| e.key == key)
                    {
                        return Err(CONFLICT.into());
                    }
                    let entry = saved
                        .entries
                        .iter_mut()
                        .find(|e| e.key.branch() == Some(&m.old))
                        .expect("saved branch");
                    entry.label = m
                        .new
                        .strip_prefix("refs/heads/")
                        .or_else(|| m.new.strip_prefix("refs/remotes/"))
                        .expect("full branch ref")
                        .into();
                    entry.key = key;
                    entry.refresh(&branches);
                    changed = true;
                }
                Ok(changed)
            },
        )?;
        Ok(changed.then_some(snapshot))
    }
}

impl Rename {
    pub(crate) fn prepare(file: CommandResult<PathBuf>, repo: &Repo, action: &Action) -> Option<Self> {
        // Observe execution even when storage preparation failed. A failed branch -m
        // needs no relink warning, whereas a refused push can leave a renamed branch.
        let prepared = match file.and_then(|path| Binding::prepare(path, repo, action)) {
            Ok(None) => return None,
            Ok(Some(binding)) => Ok(binding),
            Err(error) => Err(error),
        };
        let commands = repo
            .plan(action)
            .map(|p| p.commands.iter().map(|c| c.display()).collect())
            .unwrap_or_default();
        Some(Self {
            prepared,
            commands,
            started: 0,
        })
    }

    pub(crate) fn observe(&mut self, event: &ActionEvent) {
        if let ActionEvent::Command { display } = event
            && self.commands.get(self.started) == Some(display)
        {
            self.started += 1;
        }
    }

    pub(crate) fn finish(
        self,
        repo: &Repo,
        success: bool,
        ensure: impl FnMut() -> CommandResult<()>,
        notify: impl FnOnce(&'static str, ()),
    ) -> Option<Snapshot> {
        if !success && self.started < 2 {
            return None;
        }
        let result = self.prepared.and_then(|binding| {
            if success && (self.started == 0 || self.started != self.commands.len()) {
                return Err(UNAVAILABLE.into());
            }
            binding.apply(repo, success, ensure)
        });
        match result {
            Ok(snapshot) => snapshot,
            Err(_) => {
                notify("favorites-relink-required", ());
                None
            }
        }
    }
}
