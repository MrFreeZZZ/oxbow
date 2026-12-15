//! A stash's title belongs to the reflog, not to the stored commit. Append
//! replacement records before removing the originals. A failed or interrupted
//! rename can leave extra entries, but the list never needs to be cleared.

use crate::cli::GitCommand;
use crate::error::{Error, Result};
use crate::oplog::StashRecord;
use crate::repo::{Repo, split_stash_message};

impl Repo {
    pub(crate) fn plan_rename_stash(&self, index: usize, id: &str, title: &str) -> Result<Vec<GitCommand>> {
        let title = title.trim();
        if title.is_empty() || title.contains(['\n', '\r', '\0']) {
            return Err(Error::Git("Enter a stash name on one line.".into()));
        }
        // Git normalizes runs of whitespace when it writes a reflog message.
        let title = title.split_ascii_whitespace().collect::<Vec<_>>().join(" ");
        let current = self.stash_records()?;
        let Some(record) = current.get(index).filter(|record| record.id == id) else {
            return Err(Error::Changed("The stash list changed. Reload and try again.".into()));
        };
        let branch = split_stash_message(&record.message).0;
        let message = format!("On {}: {title}", branch.as_deref().unwrap_or("(no branch)"));
        let mut copies = current[..=index].to_vec();
        copies[index].message = message;
        self.replace_stash_entries(&current, &copies)
    }

    pub(crate) fn replace_stash_entries(
        &self,
        current: &[StashRecord],
        copies: &[StashRecord],
    ) -> Result<Vec<GitCommand>> {
        let mut commands = Vec::new();
        let mut checked_write = false;
        let mut tip = &current[0].id;
        let store = |record: &StashRecord| GitCommand::new(["stash", "store", "-m", &record.message, "--", &record.id]);
        for record in copies.iter().rev() {
            let command = if tip == &record.id {
                // stash store skips a no-op ref update. Only reflog write
                // can add another record pointing at the very same commit.
                if !checked_write {
                    let help = self.spawn(&GitCommand::new(["reflog", "-h"]), None)?;
                    if ![help.stdout, help.stderr]
                        .iter()
                        .any(|out| String::from_utf8_lossy(out).contains("reflog write"))
                    {
                        return Err(Error::Git(
                            "Update Git to a version with git reflog write to update this stash.".into(),
                        ));
                    }
                    checked_write = true;
                }
                GitCommand::new(["reflog", "write", "refs/stash", tip, tip, &record.message])
            } else {
                store(record)
            };
            commands.push(command.comment("store the replacement entries in their original order"));
            tip = &record.id;
        }
        commands[0].expected_stashes = Some(current.to_vec());
        // Oldest first: removing one doesn't renumber any still to be removed.
        let mut cleanup = GitCommand::new(["reflog", "delete", "--rewrite", "--updateref"])
            .comment("remove only the old entries after checking their replacements");
        cleanup.args.extend(
            (copies.len()..copies.len() * 2)
                .rev()
                .map(|n| format!("refs/stash@{{{n}}}")),
        );
        cleanup.expected_stashes = Some([copies, current].concat());
        commands.push(cleanup);
        Ok(commands)
    }
}
