use std::io::{Read, Seek, SeekFrom, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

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

    fn exact(&self, id: ObjectId) -> bool {
        self.direct == Some(id) && self.words[0].len() == id.as_bytes().len() * 2
    }

    fn matches(&self, commit: &gix::Commit<'_>, text: &mut String) -> Result<bool> {
        if self.direct.is_some_and(|id| self.exact(id)) {
            return Ok(self.direct == Some(commit.id));
        }
        if self.words.is_empty() || self.direct == Some(commit.id) {
            return Ok(true);
        }
        let author = commit.author().map_err(Error::git)?;
        let name = author.name.to_str_lossy();
        let email = author.email.to_str_lossy();
        let message = commit.message_raw_sloppy().to_str_lossy();
        text.clear();
        text.push_str(&name);
        text.push('\n');
        text.push_str(&email);
        text.push('\n');
        text.push_str(&message);
        if text.is_ascii() {
            text.make_ascii_lowercase();
        } else {
            *text = text.to_lowercase();
        }
        let mut id = None;
        Ok(self.words.iter().all(|word| {
            text.contains(word)
                || (crate::compare::is_commit_hex(word)
                    && id.get_or_insert_with(|| commit.id.to_string()).starts_with(word))
        }))
    }

    fn walk(
        &self,
        local: &gix::Repository,
        refs: &[RefInfo],
        head: &HeadInfo,
        mut visit: impl FnMut(ObjectId, Option<&gix::Commit<'_>>) -> Result<bool>,
    ) -> Result<()> {
        check_stop()?;
        if let Some(id) = self.direct
            && (!visit(id, None)? || self.exact(id))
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
        let mut text = String::new();
        let walk = local
            .rev_walk(tips)
            .sorting(Sorting::ByCommitTime(Default::default()))
            .all()
            .map_err(Error::git)?;
        for info in walk {
            check_stop()?;
            let info = info.map_err(Error::git)?;
            if self.direct == Some(info.id) {
                continue;
            }
            // gix returns the object buffer to this local repository on drop.
            let commit = if self.words.is_empty() {
                None
            } else {
                let commit = info.object().map_err(Error::git)?;
                if !self.matches(&commit, &mut text)? {
                    continue;
                }
                Some(commit)
            };
            if !visit(info.id, commit.as_ref())? {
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
        filter.walk(&local, &self.refs()?, &self.head()?, |id, found| {
            let direct;
            let commit = match found {
                Some(commit) => commit,
                None => {
                    direct = local.find_commit(id).map_err(Error::git)?;
                    &direct
                }
            };
            matches.push(CompareCandidate::from_commit(commit)?);
            Ok(matches.len() < 100)
        })?;
        Ok(matches)
    }

    /// The walker owns its thread-local gix handles. Readers wait only for their range.
    pub fn candidate_search(&self, query: &str, cancel: Arc<AtomicBool>) -> Result<CandidateSearch> {
        check_stop()?;
        let filter = stoppable(&cancel, || {
            check_stop()?;
            let filter = Filter::new(self, query);
            check_stop().map(|()| filter)
        })?;
        let state = Arc::new(Search {
            repo: self.clone(),
            filter,
            refs: self.refs()?,
            head: self.head()?,
            progress: Mutex::new(Progress::default()),
            wanted: AtomicUsize::new(usize::MAX),
            changed: Condvar::new(),
            cancel,
        });
        let worker = state.clone();
        std::thread::Builder::new()
            .name("comparison search".into())
            .spawn(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    stoppable(&worker.cancel, || {
                        let mut batch = Vec::with_capacity(128);
                        let mut count = 0;
                        worker
                            .filter
                            .walk(&worker.repo.local(), &worker.refs, &worker.head, |id, _| {
                                count += 1;
                                batch.push(id);
                                if count == 10 || batch.len() == 128 || count >= worker.wanted.load(Ordering::Relaxed) {
                                    worker.publish(&mut batch, true)?;
                                }
                                Ok(true)
                            })?;
                        worker.publish(&mut batch, false)
                    })
                }))
                .unwrap_or_else(|_| Err(Error::Git("Commit search interrupted.".into())));
                let mut progress = worker.lock();
                if result.is_err() {
                    progress.ids = CandidateIds::default();
                }
                progress.done = Some(result);
                worker.changed.notify_all();
            })
            .map_err(Error::git)?;
        Ok(CandidateSearch(state))
    }
}

// Keep the first pages hot. A total can include millions of matches, so store the
// remaining raw object IDs in an anonymous file that closes with this search.
const KEPT_IDS: usize = 65_536;

#[derive(Default)]
struct CandidateIds {
    first: Vec<ObjectId>,
    tail: Option<std::fs::File>,
    len: usize,
}

impl CandidateIds {
    fn append(&mut self, batch: &[ObjectId]) -> std::io::Result<()> {
        let keep = (KEPT_IDS - self.first.len()).min(batch.len());
        self.first.extend_from_slice(&batch[..keep]);
        if keep < batch.len() {
            if self.tail.is_none() {
                self.tail = Some(tempfile::tempfile()?);
            }
            let file = self.tail.as_mut().expect("tail opened");
            let mut bytes = Vec::with_capacity((batch.len() - keep) * self.first[0].as_bytes().len());
            for id in &batch[keep..] {
                bytes.extend_from_slice(id.as_bytes());
            }
            file.seek(SeekFrom::End(0))?;
            file.write_all(&bytes)?;
        }
        self.len += batch.len();
        Ok(())
    }

    fn page(&mut self, start: usize, end: usize) -> Result<Vec<ObjectId>> {
        let end = end.min(self.len);
        if start >= end {
            return Ok(Vec::new());
        }
        let mut ids = self.first[start.min(KEPT_IDS)..end.min(KEPT_IDS)].to_vec();
        if end > KEPT_IDS {
            let start = start.max(KEPT_IDS);
            let width = self.first[0].as_bytes().len();
            let file = self.tail.as_mut().expect("tail opened");
            let mut bytes = vec![0; (end - start) * width];
            file.seek(SeekFrom::Start((start - KEPT_IDS) as u64 * width as u64))
                .map_err(Error::git)?;
            file.read_exact(&mut bytes).map_err(Error::git)?;
            for bytes in bytes.chunks_exact(width) {
                ids.push(ObjectId::try_from(bytes).map_err(Error::git)?);
            }
        }
        Ok(ids)
    }
}

#[derive(Default)]
struct Progress {
    ids: CandidateIds,
    // More than one viewport may be waiting for this walk. Publish each
    // requested boundary even if the previous reader hasn't woken up yet.
    pending: std::collections::BTreeSet<usize>,
    done: Option<Result<()>>,
}

struct Search {
    repo: Repo,
    filter: Filter,
    refs: Vec<RefInfo>,
    head: HeadInfo,
    progress: Mutex<Progress>,
    wanted: AtomicUsize,
    changed: Condvar,
    cancel: Arc<AtomicBool>,
}

const POLL: Duration = Duration::from_millis(50);

impl Search {
    fn lock(&self) -> MutexGuard<'_, Progress> {
        self.progress.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn sleep<'a>(&self, progress: MutexGuard<'a, Progress>) -> Result<MutexGuard<'a, Progress>> {
        check_stop()?;
        if self.cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        Ok(self
            .changed
            .wait_timeout(progress, POLL)
            .unwrap_or_else(|e| e.into_inner())
            .0)
    }

    fn publish(&self, batch: &mut Vec<ObjectId>, pause: bool) -> Result<()> {
        let mut progress = self.lock();
        progress.ids.append(batch).map_err(Error::git)?;
        batch.clear();
        if progress.ids.len >= self.wanted.load(Ordering::Relaxed) {
            while progress.pending.first().is_some_and(|end| *end <= progress.ids.len) {
                progress.pending.pop_first();
            }
            self.wanted.store(
                progress.pending.first().copied().unwrap_or(usize::MAX),
                Ordering::Relaxed,
            );
            self.changed.notify_all();
        }
        // Keep the walk for paging, but only scan the rest on a count or another page request.
        while pause && progress.pending.is_empty() {
            progress = self.sleep(progress)?;
        }
        Ok(())
    }
}

/// One cancellable walk shared by the page and count requests of a picker.
pub struct CandidateSearch(Arc<Search>);

impl Drop for CandidateSearch {
    fn drop(&mut self) {
        // Preserve the actual error of a finished walk when dropping a failed first page.
        if self.0.lock().done.is_none() {
            self.0.cancel.store(true, Ordering::Relaxed);
            self.0.changed.notify_all();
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
        check_stop()?;
        let mut progress = state.lock();
        if progress.done.is_none() && progress.ids.len < end && progress.pending.insert(end) {
            state.wanted.fetch_min(end, Ordering::Relaxed);
            state.changed.notify_all();
        }
        while progress.done.is_none() && progress.ids.len < end {
            progress = state.sleep(progress)?;
        }
        check_stop()?;
        if state.cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        if let Some(Err(error)) = &progress.done {
            return Err(Error::git(error));
        }
        Ok(progress)
    }

    pub fn total(&self) -> Result<usize> {
        Ok(self.wait(usize::MAX)?.ids.len)
    }

    pub fn page(&self, start: usize, limit: usize, selected: Option<&str>) -> Result<CandidatePage> {
        let end = start.saturating_add(limit.min(25));
        let mut progress = self.wait(end)?;
        let total = progress.done.as_ref().map(|_| progress.ids.len);
        let ids = progress.ids.page(start, end)?;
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
            && !items.iter().any(|row| row.id.eq_ignore_ascii_case(id))
            && let Ok(commit) = crate::commit::find_commit(&repo, id)
            && self.0.filter.matches(&commit, &mut String::new())?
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publishing_one_page_keeps_the_next_readers_boundary() {
        let dir = tempfile::tempdir().unwrap();
        crate::cli::run_in(dir.path(), &crate::cli::GitCommand::new(["init", "-q"]), None).unwrap();
        let repo = Repo::open(dir.path()).unwrap();
        let search = Search {
            filter: Filter::new(&repo, ""),
            refs: vec![],
            head: repo.head().unwrap(),
            repo,
            progress: Mutex::new(Progress::default()),
            wanted: AtomicUsize::new(10),
            changed: Condvar::new(),
            cancel: Arc::new(AtomicBool::new(false)),
        };
        // Both readers are asleep. The walker can run past the second match
        // before any of the readers reacquires the lock.
        search.lock().pending.extend([10, 11, 25, usize::MAX]);
        let id = ObjectId::from_hex(&[b'a'; 40]).unwrap();
        search.publish(&mut vec![id; 10], false).unwrap();
        assert_eq!(search.wanted.load(Ordering::Relaxed), 11);
        search.publish(&mut vec![id; 1], false).unwrap();
        assert_eq!(search.wanted.load(Ordering::Relaxed), 25);
        search.publish(&mut vec![id; 14], false).unwrap();
        assert_eq!(search.wanted.load(Ordering::Relaxed), usize::MAX);
        assert!(search.lock().pending.contains(&usize::MAX));
    }

    #[test]
    fn large_result_pages_span_memory_and_disk_while_the_walk_continues() {
        let mut ids = CandidateIds::default();
        let a = ObjectId::from_hex(&[b'a'; 40]).unwrap();
        let b = ObjectId::from_hex(&[b'b'; 40]).unwrap();
        ids.append(&vec![a; KEPT_IDS - 1]).unwrap();
        ids.append(&[b, a, b]).unwrap();
        assert_eq!(ids.first.len(), KEPT_IDS);
        assert_eq!(ids.page(KEPT_IDS - 2, KEPT_IDS + 1).unwrap(), [a, b, a]);
        ids.append(&[b, a]).unwrap();
        assert_eq!(ids.page(KEPT_IDS, usize::MAX).unwrap(), [a, b, b, a]);
        assert!(ids.page(usize::MAX, usize::MAX).unwrap().is_empty());
    }
}
