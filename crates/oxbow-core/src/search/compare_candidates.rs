use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

use gix::ObjectId;
use gix::bstr::ByteSlice;
use gix::revision::walk::Sorting;

use super::CompareCandidate;
use crate::cli::{check_stop, stoppable};
use crate::error::{Error, Result};
use crate::repo::{HeadInfo, RefInfo, Repo};

struct Filter {
    words: Vec<String>,
    direct: Option<ObjectId>,
}

impl Filter {
    fn new(repo: &Repo, query: &str) -> Self {
        let lower = query.trim().to_lowercase();
        let direct = if crate::compare::is_commit_hex(&lower) {
            repo.commit_from_hex_prefix(&lower, true)
                .and_then(|id| ObjectId::from_hex(id.as_bytes()).ok())
        } else {
            None
        };
        Self {
            words: lower.split_whitespace().map(str::to_owned).collect(),
            direct,
        }
    }

    fn matches(&self, commit: &gix::Commit<'_>) -> Result<bool> {
        if self.words.is_empty() || self.direct == Some(commit.id) {
            return Ok(true);
        }
        let author = commit.author().map_err(Error::git)?;
        let name = author.name.to_str_lossy();
        let email = author.email.to_str_lossy();
        let message = commit.message_raw_sloppy().to_str_lossy();
        let text = format!("{name}\n{email}\n{message}").to_lowercase();
        let id = commit.id.to_string();
        Ok(self
            .words
            .iter()
            .all(|word| text.contains(word) || (word.len() >= 4 && id.starts_with(word))))
    }

    fn walk(
        &self,
        repo: &Repo,
        refs: &[RefInfo],
        head: &HeadInfo,
        mut visit: impl FnMut(ObjectId) -> Result<bool>,
    ) -> Result<()> {
        check_stop()?;
        if let Some(id) = self.direct
            && (!visit(id)? || self.words[0].len() == id.to_string().len())
        {
            return Ok(());
        }
        let mut tips: Vec<_> = refs
            .iter()
            .map(|r| &r.target)
            .chain(&head.commit)
            .filter_map(|id| ObjectId::from_hex(id.as_bytes()).ok())
            .collect();
        tips.sort_unstable();
        tips.dedup();
        if tips.is_empty() {
            return Ok(());
        }
        let local = repo.local();
        let walk = local
            .rev_walk(tips)
            .sorting(Sorting::ByCommitTime(Default::default()))
            .all()
            .map_err(Error::git)?;
        for info in walk {
            check_stop()?;
            let info = info.map_err(Error::git)?;
            if self.direct != Some(info.id)
                && (self.words.is_empty() || self.matches(&info.object().map_err(Error::git)?)?)
                && !visit(info.id)?
            {
                break;
            }
        }
        Ok(())
    }
}

impl Repo {
    /// Legacy pickers request up to 100 matches and show their own recent commits.
    pub fn compare_candidates(&self, query: &str) -> Result<Vec<CompareCandidate>> {
        let mut matches = Vec::new();
        if query.trim().is_empty() {
            return Ok(matches);
        }
        let filter = Filter::new(self, query);
        let local = self.local();
        filter.walk(self, &self.refs()?, &self.head()?, |id| {
            let commit = local.find_commit(id).map_err(Error::git)?;
            matches.push(CompareCandidate::from_commit(&commit)?);
            Ok(matches.len() < 100)
        })?;
        Ok(matches)
    }

    /// The walker owns its thread-local gix handles. Readers wait only for their range.
    pub fn candidate_search(&self, query: &str, cancel: Arc<AtomicBool>) -> Result<CandidateSearch> {
        let state = Arc::new(Search {
            repo: self.clone(),
            filter: Filter::new(self, query),
            refs: self.refs()?,
            head: self.head()?,
            progress: Mutex::new(Progress {
                wanted: usize::MAX,
                ..Progress::default()
            }),
            changed: Condvar::new(),
            cancel,
        });
        let worker = state.clone();
        std::thread::Builder::new()
            .name("comparison search".into())
            .spawn(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    stoppable(&worker.cancel, || {
                        worker.filter.walk(&worker.repo, &worker.refs, &worker.head, |id| {
                            let mut progress = worker.progress.lock().unwrap();
                            progress.ids.push(id);
                            if progress.ids.len() >= progress.wanted {
                                progress.wanted = usize::MAX;
                                worker.changed.notify_all();
                            }
                            Ok(true)
                        })
                    })
                }))
                .unwrap_or_else(|_| Err(Error::Git("Commit search interrupted.".into())));
                let mut progress = worker.progress.lock().unwrap();
                if result.is_err() {
                    progress.ids = Vec::new();
                }
                progress.done = Some(result);
                worker.changed.notify_all();
            })
            .map_err(Error::git)?;
        Ok(CandidateSearch(state))
    }
}

#[derive(Default)]
struct Progress {
    ids: Vec<ObjectId>,
    wanted: usize,
    done: Option<Result<()>>,
}

struct Search {
    repo: Repo,
    filter: Filter,
    refs: Vec<RefInfo>,
    head: HeadInfo,
    progress: Mutex<Progress>,
    changed: Condvar,
    cancel: Arc<AtomicBool>,
}

/// One cancellable walk shared by the page and count requests of a picker.
pub struct CandidateSearch(Arc<Search>);

impl Drop for CandidateSearch {
    fn drop(&mut self) {
        // Preserve the actual error of a finished walk when dropping a failed first page.
        if self.0.progress.lock().unwrap().done.is_none() {
            self.0.cancel.store(true, Ordering::Relaxed);
        }
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidatePage {
    pub items: Vec<CompareCandidate>,
    pub total: Option<usize>,
    pub selected: Option<CompareCandidate>,
    pub direct_id: Option<String>,
}

impl CandidateSearch {
    pub fn is_current(&self, repo: &Repo) -> Result<bool> {
        Ok(self.0.head == repo.head()? && self.0.refs == repo.refs()?)
    }

    fn wait(&self, end: usize) -> Result<MutexGuard<'_, Progress>> {
        let state = &self.0;
        let mut progress = state.progress.lock().unwrap();
        while progress.done.is_none() && progress.ids.len() < end {
            progress.wanted = progress.wanted.min(end);
            progress = state.changed.wait(progress).unwrap();
        }
        if state.cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        if let Some(Err(error)) = &progress.done {
            return Err(Error::git(error));
        }
        Ok(progress)
    }

    pub fn total(&self) -> Result<usize> {
        Ok(self.wait(usize::MAX)?.ids.len())
    }

    pub fn page(&self, start: usize, limit: usize, selected: Option<&str>) -> Result<CandidatePage> {
        let end = start.saturating_add(limit.min(25));
        let progress = self.wait(end)?;
        let total = progress.done.as_ref().map(|_| progress.ids.len());
        let ids = progress
            .ids
            .get(start..end.min(progress.ids.len()))
            .unwrap_or_default()
            .to_vec();
        drop(progress);
        let repo = self.0.repo.local();
        let mut items = Vec::with_capacity(ids.len());
        for id in ids {
            check_stop()?;
            let commit = repo.find_commit(id).map_err(Error::git)?;
            items.push(CompareCandidate::from_commit(&commit)?);
        }
        check_stop()?;
        let selected = if let Some(id) = selected
            && !items.iter().any(|row| row.id == id)
            && let Ok(commit) = crate::commit::find_commit(&repo, id)
            && self.0.filter.matches(&commit)?
        {
            Some(CompareCandidate::from_commit(&commit)?)
        } else {
            None
        };
        Ok(CandidatePage {
            items,
            total,
            selected,
            direct_id: self.0.filter.direct.map(|id| id.to_string()),
        })
    }
}
