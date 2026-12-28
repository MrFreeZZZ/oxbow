//! Git checks for a single Favorites write. Never use comparison search hits as proof of reachability.
use std::collections::HashMap;

use gix::ObjectId;

use crate::cli::{GitCommand, check_stop};
use crate::{Error, RefKind, Repo, Result};

impl Repo {
    /// Any branch, peeled tag or the current worktree's HEAD, including detached HEAD.
    pub fn favorite_commit(&self, oid: &str) -> Result<bool> {
        check_stop()?;
        if !self.is_full_oid(oid) {
            return Ok(false);
        }
        let local = self.local();
        let wanted = ObjectId::from_hex(oid.as_bytes()).map_err(Error::git)?;
        let mut tips = self
            .refs()?
            .into_iter()
            .map(|r| r.target)
            .chain(self.head()?.commit)
            .map(|id| ObjectId::from_hex(id.as_bytes()).map_err(Error::git))
            .collect::<Result<Vec<_>>>()?;
        tips.sort_unstable();
        tips.dedup();
        for entry in local.rev_walk(tips).all().map_err(Error::git)? {
            check_stop()?;
            if entry.map_err(Error::git)?.id == wanted {
                local.find_commit(wanted).map_err(Error::git)?;
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Verify a file in HEAD or an authorized source commit (including deletions).
    /// The caller checks reachability or membership in the current clone's saved commits.
    pub fn favorite_path(&self, path: &str, source: Option<&str>) -> Result<bool> {
        let oid = match source {
            Some(id) if self.is_full_oid(id) => id.to_owned(),
            Some(_) => return Ok(false),
            None => match self.head()?.commit {
                Some(id) => id,
                None => return Ok(false),
            },
        };
        let local = self.local();
        let commit = crate::commit::find_commit(&local, &oid)?;
        let contains = |commit: &gix::Commit<'_>| -> Result<bool> {
            Ok(commit
                .tree()
                .map_err(Error::git)?
                .lookup_entry(path.as_bytes().split(|b| *b == b'/'))
                .map_err(Error::git)?
                .is_some_and(|entry| !entry.mode().is_tree()))
        };
        if contains(&commit)? {
            return Ok(true);
        }
        if source.is_some() {
            for id in commit.parent_ids() {
                if contains(&local.find_commit(id).map_err(Error::git)?)? {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    /// Full branch refs and their current one-to-one partners. A partial read cannot
    /// authorize a second star or erase a recovery hint.
    pub fn favorite_branches(&self, requested: &[&str]) -> Result<HashMap<String, Option<String>>> {
        let mut tips = HashMap::new();
        for r in self.refs()? {
            let name = match r.kind {
                RefKind::Local => format!("refs/heads/{}", r.name),
                RefKind::Remote => format!("refs/remotes/{}", r.name),
                _ => continue,
            };
            tips.insert(name, r.target);
        }
        let tracking = self.branch_tracking()?;
        // refs() omits unreadable tips. Compare the entire set, including possible
        // extra trackers, and verify missing saved names together (dangling symrefs).
        let all = self.run(
            &GitCommand::new([
                "for-each-ref",
                "--format=%(refname)%00%(objectname)%00%(symref)%00%(upstream)",
                "refs/heads",
                "refs/remotes",
            ])
            .env("GIT_NO_LAZY_FETCH", "1")
            .require_eof(),
        )?;
        let incomplete = || Error::Git("Could not verify branch references and tracking.".into());
        let mut branches = HashMap::new();
        let mut by_remote: HashMap<String, Vec<String>> = HashMap::new();
        for line in all.stdout.lines() {
            let mut fields = line.splitn(4, '\0');
            let name = fields.next().ok_or_else(incomplete)?;
            let id = fields.next().ok_or_else(incomplete)?;
            let sym = fields.next().ok_or_else(incomplete)?;
            let upstream = fields.next().ok_or_else(incomplete)?;
            if !sym.is_empty() {
                continue;
            }
            if tips.remove(name).as_deref() != Some(id) {
                return Err(incomplete());
            }
            branches.insert(name.to_owned(), None);
            if let Some(local) = name.strip_prefix("refs/heads/") {
                let configured = tracking.get(local);
                if upstream.starts_with("refs/remotes/") {
                    let t = configured.ok_or_else(incomplete)?;
                    if upstream != format!("refs/remotes/{}/{}", t.remote, t.branch) {
                        return Err(incomplete());
                    }
                    if !t.gone {
                        by_remote.entry(upstream.into()).or_default().push(name.into());
                    }
                } else if configured.is_some_and(|t| t.remote != ".") {
                    return Err(incomplete());
                }
            }
        }
        if !tips.is_empty()
            || !all.stderr.is_empty()
            || !self.confirm_missing(requested.iter().copied().filter(|name| !branches.contains_key(*name)))?
        {
            return Err(incomplete());
        }
        for (remote, locals) in by_remote {
            if let [local] = locals.as_slice()
                && branches.contains_key(&remote)
            {
                branches.insert(local.clone(), Some(remote.clone()));
                branches.insert(remote, Some(local.clone()));
            }
        }
        Ok(branches)
    }
}
