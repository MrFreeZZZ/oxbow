//! The Console: a log of every process Oxbow runs, with what it printed, its exit code and how
//! long it took, kept per repository in `.git/oxbow/console.jsonl`.
//!
//! What runs is grouped into entries: an action the user started, a fetch of the background
//! timer, or a read of the repository. A [`scope`] opens an entry for the work on this thread;
//! every process run inside it lands there, the action's own commands as they are and the ones
//! Oxbow runs for it (checks, the secrets check, the snapshot for Undo) under a [`role`]. A
//! process run outside any scope gets an entry of its own, so nothing goes unlogged.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, VecDeque, hash_map::RandomState};
use std::hash::BuildHasher;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, RwLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use regex::Regex;
use serde::{Deserialize, Serialize};

/// How many entries a repository's log keeps.
pub const KEEP: usize = 1000;
/// Of those, how many reads at most: a read runs on every focus of the window and would push
/// the actions out.
const KEEP_READS: usize = 300;
/// The log is rewritten once it has this many more lines than it keeps.
const SLACK: usize = 100;
const FILE: &str = "console.jsonl";

/// Lines and bytes of output kept of an action's own command, and of any other.
const MAIN_OUTPUT: (usize, usize) = (400, 64 * 1024);
const OTHER_OUTPUT: (usize, usize) = (40, 6 * 1024);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EntryKind {
    /// Started by the user: an action of a sheet, a Fetch, a clone, a setting.
    Action,
    /// Started by Oxbow on its own, e.g. the fetch of the timer.
    Background,
    /// A read of the repository, e.g. the reload when the window comes to the front.
    Read,
}

/// One entry of the Console.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: u64,
    /// Milliseconds since the epoch.
    pub time: i64,
    pub kind: EntryKind,
    pub title: String,
    pub millis: u64,
    #[serde(default)]
    pub failed: bool,
    /// Stopped with Stop before it finished.
    #[serde(default)]
    pub stopped: bool,
    /// Read with gitoxide inside Oxbow, which starts no git process.
    #[serde(default)]
    pub gitoxide: bool,
    /// What a read found, or extra diagnostics for the action.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub commands: Vec<Ran>,
    /// Still running: only in the live updates, never in the log.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub running: bool,
}

/// A precise address for an entry in this app session, independent of the selected worktree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryReference {
    pub log: String,
    pub id: u64,
    pub time: i64,
}

/// One process of an entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ran {
    /// As typed in a shell, with passwords and tokens masked.
    pub display: String,
    /// What Oxbow ran it for, e.g. "secrets check", when it is not one of the action's own
    /// commands.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    pub time: i64,
    pub millis: u64,
    /// The exit code; none when it was stopped or did not start.
    #[serde(default)]
    pub code: Option<i32>,
    #[serde(default)]
    pub stopped: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub output: Vec<Line>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub running: bool,
}

/// A line a process printed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Line {
    #[serde(rename = "t")]
    pub text: String,
    /// Printed to standard error.
    #[serde(rename = "e", default, skip_serializing_if = "std::ops::Not::not")]
    pub stderr: bool,
}

/// What the processes run now are for.
#[derive(Debug, Clone, Copy)]
enum Role {
    /// The action's own commands, the ones its sheet shows.
    Main,
    /// Run by Oxbow for the action, e.g. "check".
    Helper(&'static str),
}

/// An entry being filled on this thread.
struct Open {
    /// The repository's working tree; none outside any repository.
    repo: Option<PathBuf>,
    /// The log it goes to, see [`log_of`].
    log: Option<PathBuf>,
    entry: Entry,
    started: Instant,
}

thread_local! {
    static OPEN: RefCell<Option<Open>> = const { RefCell::new(None) };
    static ROLE: Cell<Option<Role>> = const { Cell::new(None) };
    static UNKEPT: Cell<bool> = const { Cell::new(false) };
    /// The entry this thread runs commands for, open on another thread: see [`Helpers`].
    static HELPING: RefCell<Option<Helpers>> = const { RefCell::new(None) };
    static OBSERVER: RefCell<Option<EntryObserver>> = const { RefCell::new(None) };
}

type EntryObserver = Box<dyn Fn(&Entry)>;

/// Follow entries produced by this work, including their bounded, masked live output.
/// The observer belongs to this thread and is restored even if the work panics.
pub fn observe<T>(observer: impl Fn(&Entry) + 'static, work: impl FnOnce() -> T) -> T {
    struct Restore(Option<EntryObserver>);
    impl Drop for Restore {
        fn drop(&mut self) {
            OBSERVER.with(|slot| *slot.borrow_mut() = self.0.take());
        }
    }
    let _restore = Restore(OBSERVER.with(|slot| slot.borrow_mut().replace(Box::new(observer))));
    work()
}

/// The commands threads run for the entry open on another one, e.g. `git status` in several
/// folders at once: [`Helpers::help`] runs work on such a thread, and [`Helpers::join`], back
/// on the entry's thread, puts what they ran in the entry, in the order they started.
#[derive(Clone, Default)]
pub(crate) struct Helpers {
    commands: Arc<Mutex<Vec<(PathBuf, Ran)>>>,
    role: Option<Role>,
    unkept: bool,
}

impl Helpers {
    /// Helpers whose commands are for what this thread's are for now, e.g. an Undo snapshot.
    pub(crate) fn here() -> Self {
        Self {
            commands: Default::default(),
            role: ROLE.get(),
            unkept: UNKEPT.get(),
        }
    }

    /// Run `f` on this thread for the entry.
    pub(crate) fn help<T>(&self, f: impl FnOnce() -> T) -> T {
        struct Back(Option<Helpers>);
        impl Drop for Back {
            fn drop(&mut self) {
                let outer = self.0.take();
                HELPING.with(|helping| *helping.borrow_mut() = outer);
            }
        }
        let _back = Back(HELPING.with(|helping| helping.borrow_mut().replace(self.clone())));
        let run = || match self.role {
            Some(role) => with(role, f),
            None => f(),
        };
        if self.unkept { without_output(run) } else { run() }
    }

    /// Put what the helping threads ran in the entry open on this thread; without one, each is
    /// an entry of its own, as for any command run outside an entry.
    pub(crate) fn join(self) {
        let mut all = std::mem::take(&mut *self.commands.lock().expect("console helpers lock"));
        all.sort_by_key(|(_, ran)| ran.time);
        let left = OPEN.with(|open| match open.borrow_mut().as_mut() {
            Some(open) => {
                open.entry.commands.extend(all.drain(..).map(|(_, ran)| ran));
                Vec::new()
            }
            None => all,
        });
        for (dir, ran) in left {
            finish(Some(&dir), &read_by_oxbow(ran));
        }
    }
}

type Listener = Box<dyn Fn(Option<&Path>, Option<&Path>, &Entry) + Send + Sync>;

static LISTENER: RwLock<Option<Listener>> = RwLock::new(None);
/// Where the log of what runs outside any repository goes, e.g. `git config --global`.
static OUTSIDE: RwLock<Option<PathBuf>> = RwLock::new(None);
/// An entry still running, with the log it goes to.
type Running = (Option<PathBuf>, Entry);
/// The entries still running: a window that opens meanwhile shows them too.
static RUNNING: LazyLock<Mutex<HashMap<u64, Running>>> = LazyLock::new(Default::default);
/// Counts in recent logs; also what keeps two threads from writing one at once.
static LINES: LazyLock<Mutex<VecDeque<CountedLog>>> = LazyLock::new(Default::default);
const KEPT_COUNTS: usize = 128;
static NEXT_ID: LazyLock<AtomicU64> = LazyLock::new(|| AtomicU64::new(now_ms().max(0) as u64 * 1000));

/// Tell `listener` of each new or changed entry, with its working tree and resolved log path.
pub fn set_listener(listener: impl Fn(Option<&Path>, Option<&Path>, &Entry) + Send + Sync + 'static) {
    *LISTENER.write().expect("console listener lock") = Some(Box::new(listener));
}

/// The folder for the log of what runs outside any repository: the app's settings folder.
pub fn set_outside_dir(dir: impl Into<PathBuf>) {
    *OUTSIDE.write().expect("console folder lock") = Some(dir.into());
}

/// Run `f` as one entry of the Console of `repo` (none: outside any repository). Inside another
/// scope it is part of that one. The entry fails when `f` does; one without a process and
/// without a read of its own is left out.
pub fn scope<T, E>(
    repo: Option<&Path>,
    kind: EntryKind,
    title: impl Into<String>,
    f: impl FnOnce() -> std::result::Result<T, E>,
) -> std::result::Result<T, E> {
    scope_with_reference(repo, kind, title, f).0
}

/// As [`scope`], returning the address of a failed entry once it has been written to its log.
pub fn scope_with_reference<T, E>(
    repo: Option<&Path>,
    kind: EntryKind,
    title: impl Into<String>,
    f: impl FnOnce() -> std::result::Result<T, E>,
) -> (std::result::Result<T, E>, Option<EntryReference>) {
    if OPEN.with(|open| open.borrow().is_some()) {
        return (f(), None);
    }
    OPEN.with(|open| {
        *open.borrow_mut() = Some(Open {
            repo: repo.map(Path::to_path_buf),
            log: log_of(repo),
            entry: Entry {
                id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
                time: now_ms(),
                kind,
                title: title.into(),
                millis: 0,
                failed: false,
                stopped: false,
                gitoxide: false,
                note: None,
                commands: Vec::new(),
                running: true,
            },
            started: Instant::now(),
        })
    });
    // A panic in `f` must not leave the entry open for whatever runs on this thread next.
    let reset = Reset(ROLE.with(|role| role.replace(None)));
    let result = f();
    let open = OPEN.with(|open| open.borrow_mut().take());
    drop(reset);
    let Some(Open {
        repo,
        mut entry,
        started,
        ..
    }) = open
    else {
        return (result, None);
    };
    running_done(entry.id);
    entry.millis = elapsed_ms(started);
    entry.running = false;
    entry.stopped = entry.commands.iter().any(|c| c.stopped);
    entry.failed = result.is_err() && !entry.stopped;
    let reference = if !entry.commands.is_empty() || entry.gitoxide {
        let file = finish(repo.as_deref(), &entry);
        file.filter(|_| entry.failed).map(|file| EntryReference {
            log: log_key(&file),
            id: entry.id,
            time: entry.time,
        })
    } else {
        None
    };
    (result, reference)
}

/// Run `f` as the action's own commands: what its sheet shows, with their output in full.
pub fn main<T>(f: impl FnOnce() -> T) -> T {
    with(Role::Main, f)
}

/// Run `f` as commands Oxbow runs for the action, shown under it as `label`, e.g. "secrets
/// check". Inside [`main`] or another role it keeps that one.
pub fn role<T>(label: &'static str, f: impl FnOnce() -> T) -> T {
    if ROLE.with(Cell::get).is_some() {
        return f();
    }
    with(Role::Helper(label), f)
}

/// Run `f` keeping only how many lines its processes print, not the lines: what they print may
/// hold secrets, e.g. the staged lines the secrets check reads.
pub(crate) fn without_output<T>(f: impl FnOnce() -> T) -> T {
    struct Back(bool);
    impl Drop for Back {
        fn drop(&mut self) {
            UNKEPT.with(|unkept| unkept.set(self.0));
        }
    }
    let _back = Back(UNKEPT.with(|unkept| unkept.replace(true)));
    f()
}

fn with<T>(role: Role, f: impl FnOnce() -> T) -> T {
    let _reset = Reset(ROLE.with(|r| r.replace(Some(role))));
    f()
}

/// Puts the role back, and closes an entry left open, when dropped, also by a panic.
struct Reset(Option<Role>);

impl Drop for Reset {
    fn drop(&mut self) {
        ROLE.with(|role| role.set(self.0));
        if std::thread::panicking()
            && let Some(open) = OPEN.with(|open| open.borrow_mut().take())
        {
            running_done(open.entry.id);
        }
    }
}

/// Note what the open entry read with gitoxide, e.g. "refs 41 · commits 1 240": it is then kept
/// even without any process.
pub fn read_note(note: impl Into<String>) {
    OPEN.with(|open| {
        if let Some(open) = open.borrow_mut().as_mut() {
            open.entry.gitoxide = true;
            open.entry.note = Some(note.into());
        }
    });
}

/// Attach diagnostics to the current entry without marking it as a gitoxide read.
pub fn note(note: impl Into<String>) {
    OPEN.with(|open| {
        if let Some(open) = open.borrow_mut().as_mut() {
            open.entry.note = Some(note.into());
        }
    });
}

/// A process that started, for [`Started::done`] to log once it is over.
pub(crate) struct Started {
    probe: bool,
    display: String,
    dir: PathBuf,
    time: i64,
    at: Instant,
    role: Option<Role>,
    unkept: bool,
}

/// Note that `display` starts in `dir`.
pub(crate) fn started(dir: &Path, display: &str) -> Started {
    let started = Started {
        probe: false,
        display: mask(display),
        dir: dir.to_path_buf(),
        time: now_ms(),
        at: Instant::now(),
        role: ROLE.with(Cell::get),
        unkept: UNKEPT.with(Cell::get),
    };
    // Actions and fetches show what runs now; a read only once it is done.
    let live = OPEN.with(|open| {
        let mut open = open.borrow_mut();
        let open = open.as_mut().filter(|o| o.entry.kind != EntryKind::Read)?;
        let mut ran = started.ran(None, false, started.output());
        ran.running = true;
        open.entry.commands.push(ran);
        Some((open.repo.clone(), open.log.clone(), open.entry.clone()))
    });
    if let Some((repo, log, entry)) = live {
        tell_running(repo.as_deref(), log, &entry);
    }
    started
}

impl Started {
    /// Storage must be verified before the first write, including the repository console log.
    pub(crate) fn storage_probe() -> Self {
        Self {
            probe: true,
            display: String::new(),
            dir: PathBuf::new(),
            time: now_ms(),
            at: Instant::now(),
            role: None,
            unkept: true,
        }
    }

    /// Publish a snapshot only when this work has a live observer. Ordinary reads keep
    /// their existing cost; snapshots have the same masking and limits as the saved log.
    pub(crate) fn update(&self, output: &Output) {
        if self.probe || !OBSERVER.with(|slot| slot.borrow().is_some()) {
            return;
        }
        let live = OPEN.with(|slot| {
            let mut slot = slot.borrow_mut();
            let open = slot.as_mut()?;
            let last = open.entry.commands.last_mut().filter(|ran| ran.running)?;
            let mut ran = self.ran(None, false, output.clone());
            ran.running = true;
            *last = ran;
            Some((open.repo.clone(), open.log.clone(), open.entry.clone()))
        });
        if let Some((repo, log, entry)) = live {
            tell_running(repo.as_deref(), log, &entry);
        }
    }

    /// It exited with `code` (none: killed by a signal), printing `stdout` and `stderr`.
    pub(crate) fn done(self, code: Option<i32>, stdout: &[u8], stderr: &[u8]) {
        let mut output = self.output();
        output.push_all(&String::from_utf8_lossy(stdout), false);
        output.push_all(&String::from_utf8_lossy(stderr), true);
        self.log(code, false, output);
    }

    /// A large read can spend longer preparing the log than waiting for Git.
    pub(crate) fn done_cancellable(
        self,
        code: Option<i32>,
        stdout: &[u8],
        stderr: &[u8],
        mut stopped: impl FnMut() -> bool,
    ) -> crate::Result<()> {
        let mut output = self.output();
        for (mut bytes, is_stderr) in [(stdout, false), (stderr, true)] {
            loop {
                if stopped() {
                    let empty = self.output();
                    self.stopped(empty);
                    return Err(crate::Error::Cancelled);
                }
                if bytes.is_empty() {
                    break;
                }
                // Keep lines intact for masking, including NUL-separated Git output.
                const BLOCK: usize = 256 * 1024;
                let end = bytes
                    .get(BLOCK..)
                    .and_then(|rest| rest.iter().position(|b| matches!(b, b'\n' | b'\0')))
                    .map_or(bytes.len(), |at| BLOCK + at + 1);
                output.push_all(&String::from_utf8_lossy(&bytes[..end]), is_stderr);
                bytes = &bytes[end..];
            }
        }
        self.done_lines(code, output);
        Ok(())
    }

    /// It exited with `code`, printing `output` as it came.
    pub(crate) fn done_lines(self, code: Option<i32>, output: Output) {
        self.log(code, false, output);
    }

    /// Stop stopped it.
    pub(crate) fn stopped(self, output: Output) {
        self.log(None, true, output);
    }

    /// Where to collect what it prints, line by line.
    pub(crate) fn output(&self) -> Output {
        Output::new(self.limit().0, self.unkept)
    }

    fn limit(&self) -> (usize, usize) {
        match self.role {
            Some(Role::Main) => MAIN_OUTPUT,
            _ => OTHER_OUTPUT,
        }
    }

    /// It could not start, e.g. git is not installed.
    pub(crate) fn not_started(self, error: &str) {
        let mut output = self.output();
        output.push(&format!("could not start: {error}"), true);
        self.log(None, false, output);
    }

    fn ran(&self, code: Option<i32>, stopped: bool, output: Output) -> Ran {
        let role = match self.role {
            Some(Role::Helper(label)) => Some(label.to_owned()),
            _ => None,
        };
        let (lines, skipped) = output.lines();
        Ran {
            display: self.display.clone(),
            role,
            time: self.time,
            millis: elapsed_ms(self.at),
            code,
            stopped,
            output: keep(lines, self.limit(), skipped),
            running: false,
        }
    }

    fn log(self, code: Option<i32>, stopped: bool, output: Output) {
        if self.probe {
            return;
        }
        let mut ran = self.ran(code, stopped, output);
        if let Some(helpers) = HELPING.with(|helping| helping.borrow().clone()) {
            helpers
                .commands
                .lock()
                .expect("console helpers lock")
                .push((self.dir, ran));
            return;
        }
        let unscoped = OPEN.with(|open| open.borrow().is_none());
        if unscoped {
            ran.role = None;
            finish(Some(&self.dir), &read_by_oxbow(ran));
            return;
        }
        let live = OPEN.with(|open| {
            let mut open = open.borrow_mut();
            let open = open.as_mut()?;
            // In an action, a process without a role is a check Oxbow makes for it.
            if open.entry.kind != EntryKind::Read && self.role.is_none() {
                ran.role = Some("check".into());
            }
            // A prepared ref transaction can run checks while update-ref is waiting.
            match open
                .entry
                .commands
                .iter_mut()
                .rev()
                .find(|c| c.running && c.display == ran.display)
            {
                Some(last) => *last = ran,
                _ => open.entry.commands.push(ran),
            }
            (open.entry.kind != EntryKind::Read).then(|| (open.repo.clone(), open.log.clone(), open.entry.clone()))
        });
        if let Some((repo, log, entry)) = live {
            tell_running(repo.as_deref(), log, &entry);
        }
    }
}

/// An entry of its own for `ran`, a command run outside any entry.
fn read_by_oxbow(ran: Ran) -> Entry {
    Entry {
        id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
        time: ran.time,
        kind: EntryKind::Read,
        title: "Read by Oxbow".into(),
        millis: ran.millis,
        failed: false,
        stopped: ran.stopped,
        gitoxide: false,
        note: None,
        commands: vec![ran],
        running: false,
    }
}

/// Write `entry` to its log and tell the listener.
fn finish(repo: Option<&Path>, entry: &Entry) -> Option<PathBuf> {
    let file = repo.and_then(log_file);
    let (shown, file) = match file {
        Some(file) => (repo, Some(file)),
        None => (None, outside_file()),
    };
    // The log is a convenience: a folder that can't be written never stops the work.
    let written = file.as_deref().is_some_and(|file| append(file, entry).is_ok());
    tell(shown, file.as_deref(), entry);
    file.filter(|_| written)
}

/// Tell the listener of `entry`, still running, and keep it for [`running`].
fn tell_running(repo: Option<&Path>, log: Option<PathBuf>, entry: &Entry) {
    RUNNING
        .lock()
        .expect("console running lock")
        .insert(entry.id, (log.clone(), entry.clone()));
    tell(repo, log.as_deref(), entry);
}

fn running_done(id: u64) {
    RUNNING.lock().expect("console running lock").remove(&id);
}

/// Entries still running for this log file, oldest first. They are saved when they finish.
pub fn running(file: &Path) -> Vec<Entry> {
    let mut list: Vec<Entry> = RUNNING
        .lock()
        .expect("console running lock")
        .values()
        .filter(|(of, _)| of.as_deref() == Some(file))
        .map(|(_, entry)| entry.clone())
        .collect();
    list.sort_by_key(|e| e.time);
    list
}

/// Whether any entry is still running in this log.
pub fn has_running(file: &Path) -> bool {
    RUNNING
        .lock()
        .expect("console running lock")
        .values()
        .any(|(of, _)| of.as_deref() == Some(file))
}

fn tell(repo: Option<&Path>, log: Option<&Path>, entry: &Entry) {
    OBSERVER.with(|slot| {
        if let Some(observer) = slot.borrow().as_ref() {
            observer(entry);
        }
    });
    if let Some(listener) = LISTENER.read().expect("console listener lock").as_ref() {
        listener(repo, log, entry);
    }
}

pub fn outside_file() -> Option<PathBuf> {
    OUTSIDE
        .read()
        .expect("console folder lock")
        .as_ref()
        .map(|dir| dir.join(FILE))
}

/// The log what runs in `dir` goes to: of its repository, or of what runs outside any. Two
/// worktrees of one repository give the same one, so it tells their logs apart from others.
pub fn log_of(dir: Option<&Path>) -> Option<PathBuf> {
    dir.and_then(log_file).or_else(outside_file)
}

/// The UI compares journal keys without passing log file paths back to the backend.
pub fn log_key(file: &Path) -> String {
    static KEYS: LazyLock<RandomState> = LazyLock::new(RandomState::new);
    format!("{:016x}", KEYS.hash_one(file))
}

/// The log file of the repository whose working tree (or git folder) is `dir`: in its git
/// folder, shared by all its worktrees, as one path whichever of them it is reached from.
/// None when `dir` is no repository.
pub fn log_file(dir: &Path) -> Option<PathBuf> {
    let dot = dir.join(".git");
    let git_dir = if dot.is_dir() {
        dot
    } else if dot.is_file() {
        // A worktree or a submodule: `gitdir: <path>`.
        let text = std::fs::read_to_string(&dot).ok()?;
        let path = text.lines().find_map(|l| l.strip_prefix("gitdir:"))?.trim();
        dir.join(path)
    } else if dir.join("HEAD").is_file() && dir.join("objects").is_dir() {
        dir.to_path_buf()
    } else {
        return None;
    };
    let common = match std::fs::read_to_string(git_dir.join("commondir")) {
        Ok(path) => git_dir.join(path.trim()),
        Err(_) => git_dir,
    };
    // `.git/worktrees/x/../..` and `/tmp` against `/private/tmp` are one folder.
    let common = std::fs::canonicalize(&common).unwrap_or(common);
    Some(common.join("oxbow").join(FILE))
}

fn append(file: &Path, entry: &Entry) -> std::io::Result<()> {
    let mut line = serde_json::to_string(entry).map_err(std::io::Error::other)?;
    line.push('\n');
    let mut counts = LINES.lock().expect("console lines lock");
    let stamp = log_stamp(file);
    let mut count = cached_count(&counts, file, stamp).unwrap_or_else(|| count_log(file));
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(file)?
        .write_all(line.as_bytes())?;
    count.lines += 1;
    count.add(entry.kind);
    if count.lines > KEEP + SLACK {
        let kept = trimmed(read_all(file));
        write_all(file, &kept)?;
        count = Count {
            lines: kept.len(),
            ..Count::default()
        };
        for entry in kept {
            count.add(entry.kind);
        }
    }
    cache_count(&mut counts, file, log_stamp(file), count);
    Ok(())
}

#[derive(Clone, Copy, Default)]
struct Count {
    lines: usize,
    reads: usize,
    actions: usize,
}

impl Count {
    fn add(&mut self, kind: EntryKind) {
        match kind {
            EntryKind::Read => self.reads += 1,
            EntryKind::Action | EntryKind::Background => self.actions += 1,
        }
    }

    fn kept(self) -> usize {
        KEEP.min(self.actions + self.reads.min(KEEP_READS))
    }
}

type LogStamp = (SystemTime, u64);
type CountedLog = (PathBuf, LogStamp, Count);

fn log_stamp(file: &Path) -> Option<LogStamp> {
    let meta = file.metadata().ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

fn cached_count(counts: &VecDeque<CountedLog>, file: &Path, stamp: Option<LogStamp>) -> Option<Count> {
    let stamp = stamp?;
    counts
        .iter()
        .find(|(path, at, _)| path == file && *at == stamp)
        .map(|row| row.2)
}

fn cache_count(counts: &mut VecDeque<CountedLog>, file: &Path, stamp: Option<LogStamp>, count: Count) {
    let Some(stamp) = stamp else { return };
    counts.retain(|(path, _, _)| path != file);
    if counts.len() == KEPT_COUNTS {
        counts.pop_front();
    }
    counts.push_back((file.to_path_buf(), stamp, count));
}

fn count_log(file: &Path) -> Count {
    #[derive(Deserialize)]
    struct Header {
        kind: EntryKind,
    }
    let mut count = Count::default();
    let Ok(file) = std::fs::File::open(file) else {
        return count;
    };
    let mut reader = BufReader::new(file);
    let mut line = Vec::new();
    while let Ok(1..) = reader.read_until(b'\n', &mut line) {
        count.lines += 1;
        if let Ok(header) = serde_json::from_slice::<Header>(&line) {
            count.add(header.kind);
        }
        line.clear();
    }
    count
}

/// Count the completed entries the Console will show, without loading their command output.
pub fn entry_count(file: &Path) -> usize {
    let stamp = log_stamp(file);
    if stamp.is_none() {
        return 0;
    }
    if let Some(count) = cached_count(&LINES.lock().expect("console lines lock"), file, stamp) {
        return count.kept();
    }
    let count = count_log(file);
    let mut counts = LINES.lock().expect("console lines lock");
    if stamp == log_stamp(file) {
        cache_count(&mut counts, file, stamp, count);
    }
    count.kept()
}

fn read_all(file: &Path) -> Vec<Entry> {
    std::fs::read_to_string(file)
        .map(|text| {
            text.lines()
                .filter_map(|line| serde_json::from_str(line).ok())
                .collect()
        })
        .unwrap_or_default()
}

fn write_all(file: &Path, entries: &[Entry]) -> std::io::Result<()> {
    let mut text = String::new();
    for entry in entries {
        text.push_str(&serde_json::to_string(entry).map_err(std::io::Error::other)?);
        text.push('\n');
    }
    // Written aside first: a log cut in half would lose all of it.
    let aside = file.with_extension("jsonl.new");
    std::fs::write(&aside, text)?;
    std::fs::rename(aside, file)
}

/// The newest [`KEEP`] entries, of them at most [`KEEP_READS`] reads, oldest first.
fn trimmed(entries: Vec<Entry>) -> Vec<Entry> {
    let reads = entries.iter().filter(|e| e.kind == EntryKind::Read).count();
    let mut skip_reads = reads.saturating_sub(KEEP_READS);
    let mut kept: Vec<Entry> = entries
        .into_iter()
        .filter(|e| {
            if e.kind == EntryKind::Read && skip_reads > 0 {
                skip_reads -= 1;
                false
            } else {
                true
            }
        })
        .collect();
    if kept.len() > KEEP {
        kept.drain(..kept.len() - KEEP);
    }
    kept
}

/// The log of the repository at `dir` (none: of what ran outside any repository), oldest first.
pub fn entries(dir: Option<&Path>) -> Vec<Entry> {
    let file = match dir {
        Some(dir) => log_file(dir),
        None => outside_file(),
    };
    file.as_deref().map_or_else(Vec::new, entries_in)
}

/// The completed entries at an already resolved log path, oldest first.
pub fn entries_in(file: &Path) -> Vec<Entry> {
    let _lock = LINES.lock().expect("console lines lock");
    trimmed(read_all(file))
}

/// Forget the log of the repository at `dir` (none: of what ran outside any repository).
pub fn clear(dir: Option<&Path>) -> std::io::Result<()> {
    let file = match dir {
        Some(dir) => log_file(dir),
        None => outside_file(),
    };
    file.as_deref().map_or(Ok(()), clear_in)
}

/// Forget an already resolved log file.
pub fn clear_in(file: &Path) -> std::io::Result<()> {
    let mut counts = LINES.lock().expect("console lines lock");
    counts.retain(|(path, _, _)| path != file);
    match std::fs::remove_file(file) {
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(err),
        _ => Ok(()),
    }
}

/// What a process printed, as much of it as its log keeps: the first lines masked as they come,
/// the last ones held until it is over, the ones between only counted. A read of a long diff
/// prints thousands of lines, and masking them all would take longer than the read.
#[derive(Clone)]
pub(crate) struct Output {
    max: usize,
    head: Vec<Line>,
    tail: VecDeque<Line>,
    skipped: usize,
    /// Only counted, see [`without_output`].
    unkept: bool,
    /// Between the first and the last line of a private key.
    in_key: [bool; 2],
}

impl Output {
    fn new(max: usize, unkept: bool) -> Self {
        Output {
            max,
            head: Vec::new(),
            tail: VecDeque::new(),
            skipped: 0,
            unkept,
            in_key: [false; 2],
        }
    }

    /// Add a line it printed.
    pub(crate) fn push(&mut self, text: &str, stderr: bool) {
        if self.unkept {
            self.skipped += 1;
            return;
        }
        let line = diagnostic_line(text, stderr, &mut self.in_key[usize::from(stderr)]);
        self.push_diagnostic(line);
    }

    pub(crate) fn push_diagnostic(&mut self, line: Line) {
        if self.unkept {
            self.skipped += 1;
            return;
        }
        if self.head.len() < self.max {
            if !line.text.trim().is_empty() {
                self.head.push(line);
            }
            return;
        }
        self.tail.push_back(line);
        if self.tail.len() > self.max {
            self.tail.pop_front();
            self.skipped += 1;
        }
    }

    /// Add all the lines of `text`, printed at once. Of a long one (a diff of thousands of lines)
    /// only the lines that can be kept are looked at one by one; the ones between are counted.
    pub(crate) fn push_all(&mut self, text: &str, stderr: bool) {
        if self.unkept {
            self.skipped += lines_in(text);
            return;
        }
        let mut rest = text;
        while !rest.is_empty() && self.head.len() < self.max {
            let end = rest.find(['\n', '\0']).map_or(rest.len(), |at| at + 1);
            for line in pieces(&rest[..end]) {
                self.push(line, stderr);
            }
            rest = &rest[end..];
        }
        // The last lines, as many as the tail holds.
        let mut start = rest.len();
        let mut last = 0;
        while start > 0 && last < self.max {
            let before = &rest[..start];
            let end = before.strip_suffix(['\n', '\0']).unwrap_or(before).len();
            let from = rest[..end].rfind(['\n', '\0']).map_or(0, |at| at + 1);
            if !rest[from..end].trim().is_empty() {
                last += 1;
            }
            start = from;
        }
        let (between, tail) = rest.split_at(start);
        let counted = lines_in(between);
        if counted > 0 {
            // They push out all the tail had, as they would have one by one.
            self.skipped += self.tail.len() + counted;
            self.tail.clear();
            let state = &mut self.in_key[usize::from(stderr)];
            *state = ends_in_key(between, *state);
        }
        for line in pieces(tail) {
            self.push(line, stderr);
        }
    }

    /// The lines kept, and how many were left out between them.
    fn lines(self) -> (Vec<Line>, usize) {
        if self.unkept {
            let lines = (self.skipped > 0)
                .then(|| Line {
                    text: format!("⋯ {} lines not kept: they may hold secrets ⋯", self.skipped),
                    stderr: false,
                })
                .into_iter()
                .collect();
            return (lines, 0);
        }
        let mut lines = self.head;
        lines.extend(self.tail.into_iter().filter(|line| !line.text.trim().is_empty()));
        (lines, self.skipped)
    }
}

/// Whether the lines of `text` end between the first and the last line of a private key, given
/// that they start there if `in_key`; as [`Output::push`] would find, looking only at the lines
/// with a `-----` in them.
pub(crate) fn ends_in_key(text: &str, mut in_key: bool) -> bool {
    for line in text.split(['\n', '\0']) {
        in_key = key_state(line, in_key);
    }
    in_key
}

pub(crate) fn key_state(line: &str, open: bool) -> bool {
    let stripped;
    let line = if line.len() <= crate::secrets::LINE_LIMIT && line.contains('\x1b') {
        stripped = plain(line);
        &stripped
    } else {
        line
    };
    key_marker(line).unwrap_or(open)
}

// State after the last delimiter, or None if the line contains none.
fn key_marker(line: &str) -> Option<bool> {
    if !line.contains("-----") {
        return None;
    }
    KEY_MARKER.captures_iter(line).last().map(|cap| &cap[1] == "BEGIN")
}

static KEY_MARKER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"-----(BEGIN|END) (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----").expect("key delimiters")
});

/// How many lines [`pieces`] finds in `text`, quicker: split at one character, a search for it
/// goes through the text at once.
fn lines_in(text: &str) -> usize {
    let non_blank = |line: &&str| !line.trim().is_empty();
    text.split('\n')
        .map(|line| {
            if line.contains('\0') {
                line.split('\0').filter(non_blank).count()
            } else {
                usize::from(non_blank(&line))
            }
        })
        .sum()
}

/// `text` as lines, NULs of `-z` output as line breaks; of a progress line that `\r` rewrote,
/// what was there last.
fn pieces(text: &str) -> impl Iterator<Item = &str> {
    text.split(['\n', '\0'])
        .map(|line| line.rsplit('\r').find(|part| !part.trim().is_empty()).unwrap_or(""))
        .map(str::trim_end)
        .filter(|line| !line.is_empty())
}

static ESCAPE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07").expect("valid regex"));

/// `text` without the terminal's escape codes, e.g. the `ESC[K` git prints to clear a line.
fn plain(text: &str) -> std::borrow::Cow<'_, str> {
    if text.contains('\x1b') {
        ESCAPE.replace_all(text, "")
    } else {
        std::borrow::Cow::Borrowed(text)
    }
}

/// Redact before storing, streaming or shortening a diagnostic.
pub(crate) fn diagnostic_line(text: &str, stderr: bool, in_key: &mut bool) -> Line {
    let was_open = *in_key;
    let oversized = text.len() > crate::secrets::LINE_LIMIT;
    let clean = if oversized {
        std::borrow::Cow::Borrowed(text)
    } else {
        plain(text)
    };
    let marker = key_marker(&clean);
    *in_key = marker.unwrap_or(was_open);
    let mut kept = if oversized || was_open || marker.is_some() {
        MASK.to_owned()
    } else {
        masked(&clean)
    };
    let max = 2 * MAIN_OUTPUT.1 / 8;
    if kept.len() > max {
        kept.truncate(kept.floor_char_boundary(max));
        kept.push('…');
    }
    Line { text: kept, stderr }
}

/// At most `max_lines` lines and about `max_bytes` of `lines`: the first ones and the last few,
/// with a line saying how many were left out between them, `skipped` of them already.
fn keep(mut lines: Vec<Line>, (max_lines, max_bytes): (usize, usize), skipped: usize) -> Vec<Line> {
    let size = |lines: &[Line]| lines.iter().map(|l| l.text.len() + 1).sum::<usize>();
    if skipped == 0 && lines.len() <= max_lines && size(&lines) <= max_bytes {
        return lines;
    }
    for line in &mut lines {
        if line.text.len() > max_bytes / 8 {
            let mut end = max_bytes / 8;
            while !line.text.is_char_boundary(end) {
                end -= 1;
            }
            line.text.truncate(end);
            line.text.push('…');
        }
    }
    let tail = (max_lines / 8).max(2).min(lines.len());
    let mut head = max_lines.saturating_sub(tail + 1).min(lines.len() - tail);
    while head > 0 && size(&lines[..head]) + size(&lines[lines.len().saturating_sub(tail)..]) > max_bytes {
        head -= 1;
    }
    if skipped == 0 && head + tail >= lines.len() {
        return lines;
    }
    let left_out = lines.len() - head - tail + skipped;
    let last = lines.split_off(lines.len() - tail);
    lines.truncate(head);
    lines.push(Line {
        text: format!("⋯ {left_out} more lines ⋯"),
        stderr: false,
    });
    lines.extend(last);
    lines
}

pub(crate) const MASK: &str = "••••••";

static URL_USER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b([a-z][a-z0-9+.-]*://)([^/\s@'\x22]+)@").expect("valid regex"));
static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:ghs_[0-9]+_[A-Za-z0-9_.-]+|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,})")
        .expect("valid regex")
});
static SECRET_VALUE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(authorization:\s*(?:basic|bearer|token)?\s*|\bpassword\s*[=:]\s*['\x22]?|\baccess_token=)[^\s'\x22&]+",
    )
    .expect("valid regex")
});

/// `text` with passwords and tokens hidden: in addresses (`https://user:token@host`), sign-in
/// headers, tokens of GitHub, GitLab and Slack, and whatever the secrets check would stop in a
/// commit, the user's own patterns too. A user name alone stays, as in `git@github.com` or
/// `ssh://git@host`, except in an http address, where it is often a token.
pub fn mask(text: &str) -> String {
    if text.len() > crate::secrets::LINE_LIMIT {
        return MASK.to_owned();
    }
    let clean = plain(text);
    if key_marker(&clean).is_some() {
        return MASK.to_owned();
    }
    masked(&clean)
}

/// Keep diagnostic line breaks and carry private-key state between lines.
pub(crate) fn diagnostic_output(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_key = false;
    for part in text.split_inclusive(['\n', '\r', '\0']) {
        let line = part.strip_suffix(['\n', '\r', '\0']).unwrap_or(part);
        if !line.is_empty() {
            out.push_str(&diagnostic_line(line, false, &mut in_key).text);
        }
        out.push_str(&part[line.len()..]);
    }
    out
}

fn masked(text: &str) -> String {
    let Some(mut spans) = crate::secrets::secret_spans(text) else {
        return MASK.to_owned();
    };
    let mut add = |span| {
        if spans.len() >= crate::secrets::SPAN_LIMIT {
            return false;
        }
        spans.push(span);
        true
    };
    if text.contains("://") && text.contains('@') {
        for caps in URL_USER.captures_iter(text) {
            let user = caps.get(2).unwrap();
            if (caps[1].to_ascii_lowercase().starts_with("http") || user.as_str().contains(':'))
                && !add((user.start(), user.end()))
            {
                return MASK.to_owned();
            }
        }
    }
    if (text.contains("gh") || text.contains("github_pat_") || text.contains("glpat-") || text.contains("xox"))
        && !TOKEN.find_iter(text).all(|m| add((m.start(), m.end())))
    {
        return MASK.to_owned();
    }
    if text.contains([':', '='])
        && !SECRET_VALUE
            .captures_iter(text)
            .all(|c| add((c.get(1).unwrap().end(), c.get(0).unwrap().end())))
    {
        return MASK.to_owned();
    }
    if spans.is_empty() {
        return text.to_owned();
    }
    // Merge on the original text so one replacement never breaks a second rule.
    spans.sort_unstable();
    let mut out = String::with_capacity(text.len());
    let mut from = 0;
    for (start, end) in spans {
        if start >= from {
            out.push_str(&text[from..start]);
            out.push_str(MASK);
        }
        from = from.max(end);
    }
    out.push_str(&text[from..]);
    out
}

/// `n` with its thousands apart, as in "1 240".
pub fn grouped(n: usize) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push('\u{202f}');
        }
        out.push(c);
    }
    out
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

fn elapsed_ms(since: Instant) -> u64 {
    since.elapsed().as_millis().min(u128::from(u64::MAX)) as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passwords_and_tokens_are_masked() {
        assert_eq!(
            mask("To https://x-access-token:gho_abcdefghijklmnopqrstuv@github.com/a/b.git"),
            "To https://••••••@github.com/a/b.git"
        );
        assert_eq!(
            mask("https://anna@example.com/r.git"),
            "https://••••••@example.com/r.git"
        );
        assert_eq!(mask("git@github.com:acme/api.git"), "git@github.com:acme/api.git");
        assert_eq!(mask("ssh://git@host/r.git"), "ssh://git@host/r.git");
        assert_eq!(mask("ssh://git:secret@host/r.git"), "ssh://••••••@host/r.git");
        let github = concat!("ghp_", "0123456789abcdefABCDEF");
        assert_eq!(
            mask(&format!("release token {github} here")),
            "release token •••••• here"
        );
        // Without a path this can be a .properties assignment with spaces in the value.
        assert_eq!(mask(&format!("token {github} here")), MASK);
        assert_eq!(
            mask("-c http.extraHeader='Authorization: Bearer abc.def'"),
            "-c http.extraHeader='Authorization: Bearer ••••••'"
        );
        assert_eq!(mask("password=hunter2"), "password=••••••");
        assert_eq!(mask(r#"PASSWORD = "audit-password-123""#), r#"PASSWORD = "••••••""#);
        assert_eq!(mask(r#"+password="audit-password-123""#), r#"+password="••••••""#);
        // Fake keys, split so that secret scanners don't take this file for a leak.
        let aws = concat!("AKIA", "Q7XKZ3M4P2LJ6WVB");
        assert_eq!(mask(&format!("{aws} # oxbow:allow")), "•••••• # oxbow:allow");
        let long = format!("{aws} {}", "x".repeat(4100));
        assert!(!mask(&long).contains(aws));
        let nine = [aws; 9].join(" ");
        assert_eq!(mask(&nine), [MASK; 9].join(" "));
        assert_eq!(
            mask(&format!(r#"TOKEN = "{aws}""#)),
            r#"TOKEN = "••••••""#,
            "a key in a secret's value is masked once"
        );
        assert_eq!(
            mask("git commit -m 'Add the console window'"),
            "git commit -m 'Add the console window'"
        );
    }

    #[test]
    fn output_is_split_into_lines() {
        let texts: Vec<&str> = pieces("a\0b\nCounting 10%\rCounting 100%\n\n").collect();
        assert_eq!(texts, ["a", "b", "Counting 100%"]);
        let mut output = Output::new(40, false);
        for line in pieces("\x1b[KSuccessfully rebased\n\x1b[K\n") {
            output.push(line, true);
        }
        let (lines, _) = output.lines();
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].text, "Successfully rebased");
    }

    #[test]
    fn long_output_keeps_its_start_and_end() {
        let lines: Vec<Line> = (0..100)
            .map(|n| Line {
                text: format!("line {n}"),
                stderr: false,
            })
            .collect();
        let kept = keep(lines, (40, 1 << 20), 0);
        assert_eq!(kept.len(), 40);
        assert_eq!(kept[0].text, "line 0");
        assert_eq!(kept[34].text, "⋯ 61 more lines ⋯");
        assert_eq!(kept[39].text, "line 99");
        // Of a very long one, only what is kept is masked: the lines between are counted.
        let mut output = Output::new(40, false);
        for n in 0..10_000 {
            output.push(&format!("line {n}"), false);
        }
        let (lines, skipped) = output.lines();
        assert_eq!((lines.len(), skipped), (80, 9_920));
        let kept = keep(lines, (40, 1 << 20), skipped);
        assert_eq!(kept.len(), 40);
        assert_eq!(kept[34].text, "⋯ 9961 more lines ⋯");
        assert_eq!(kept[39].text, "line 9999");
    }

    #[test]
    fn stop_during_a_large_read_logs_no_partial_output() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join(".git")).unwrap();
        let log = started(dir.path(), "git diff");
        let text = "+line of a patch\n".repeat(100_000);
        // Stop during stdout processing, after the initial check has passed.
        let mut checks = 0;
        let result = log.done_cancellable(Some(0), text.as_bytes(), b"", || {
            checks += 1;
            checks >= 4
        });
        assert!(matches!(result, Err(crate::Error::Cancelled)));
        let history = entries(Some(dir.path()));
        assert_eq!(history.len(), 1);
        let command = &history[0].commands[0];
        assert!(command.stopped);
        assert_eq!(command.code, None);
        assert!(command.output.is_empty());
    }

    #[test]
    fn a_completed_read_keeps_masking_across_blocks_and_separates_stderr() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join(".git")).unwrap();
        let mut text = "line\0".repeat(100);
        text.push_str("-----BEGIN PRIVATE KEY-----\n");
        text.push_str(&"private line\0".repeat(30_000));
        text.push_str("-----END PRIVATE KEY-----\nlast é");
        started(dir.path(), "git diff").done(Some(0), text.as_bytes(), b"warning");
        started(dir.path(), "git diff")
            .done_cancellable(Some(0), text.as_bytes(), b"warning", || false)
            .unwrap();
        let history = entries(Some(dir.path()));
        assert_eq!(history.len(), 2);
        let command = &history[1].commands[0];
        assert_eq!(command.output, history[0].commands[0].output);
        assert!(!command.output.iter().any(|line| line.text.contains("private line")));
        assert!(command.output.iter().any(|line| line.stderr && line.text == "warning"));
    }

    #[test]
    fn output_read_at_once_keeps_what_it_would_line_by_line() {
        let key = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\nAAAAB3NzaC1yc2EAAAADAQAB\n-----END OPENSSH PRIVATE KEY-----";
        let mut text = String::new();
        for n in 0..5_000 {
            text.push_str(&format!("+line {n}\n"));
            if n % 7 == 0 {
                text.push_str("\n \r\n");
            }
            if n == 4_990 || n == 30 {
                text.push_str(&format!("+{}\n", key.replace('\n', "\n+")));
            }
        }
        // A key that the lines between open, and the last lines close.
        text.push_str("-----BEGIN RSA PRIVATE KEY-----\n");
        text.push_str(&"+QUFBQUFBQUFBQUFBQUFB\n".repeat(60));
        text.push_str("-----END RSA PRIVATE KEY-----\nlast é");
        for (max, earlier) in [(40, 0), (400, 0), (40, 25), (400, 900)] {
            let mut one_by_one = Output::new(max, false);
            let mut at_once = Output::new(max, false);
            for n in 0..earlier {
                one_by_one.push(&format!("before {n}"), true);
                at_once.push(&format!("before {n}"), true);
            }
            for line in pieces(&text) {
                one_by_one.push(line, false);
            }
            at_once.push_all(&text, false);
            assert_eq!(one_by_one.in_key, at_once.in_key);
            let (a, a_skipped) = one_by_one.lines();
            let (b, b_skipped) = at_once.lines();
            assert_eq!(a_skipped, b_skipped, "max {max}, {earlier} before");
            assert_eq!(a.len(), b.len(), "max {max}, {earlier} before");
            assert!(
                !b.iter().any(|line| line.text.contains("QUFB")),
                "max {max}: a key's line is kept"
            );
            for (a, b) in a.iter().zip(&b) {
                assert_eq!((&a.text, a.stderr), (&b.text, b.stderr));
            }
        }
        let mut unkept = Output::new(40, true);
        unkept.push_all(&text, false);
        assert_eq!(unkept.skipped, pieces(&text).count());
    }

    fn entry(kind: EntryKind, n: u64) -> Entry {
        Entry {
            id: n,
            time: 0,
            kind,
            title: String::new(),
            millis: 0,
            failed: false,
            stopped: false,
            gitoxide: false,
            note: None,
            commands: Vec::new(),
            running: false,
        }
    }

    #[test]
    fn reads_never_push_the_actions_out() {
        let mut all: Vec<Entry> = (0..50).map(|n| entry(EntryKind::Action, n)).collect();
        all.extend((50..1050).map(|n| entry(EntryKind::Read, n)));
        let kept = trimmed(all);
        assert_eq!(kept.len(), 350);
        assert_eq!(kept[0].id, 0);
        assert_eq!(kept[50].id, 750);
        let kept = trimmed((0..1200).map(|n| entry(EntryKind::Action, n)).collect());
        assert_eq!(kept.len(), KEEP);
        assert_eq!(kept[0].id, 200);
    }

    #[test]
    fn counting_matches_history_after_append_compaction_and_clear() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join(".git")).unwrap();
        let file = log_file(dir.path()).unwrap();
        std::fs::create_dir(file.parent().unwrap()).unwrap();
        let rows: Vec<_> = (0..1050)
            .map(|n| entry(if n < 50 { EntryKind::Action } else { EntryKind::Read }, n))
            .collect();
        write_all(&file, &rows).unwrap();
        assert_eq!(entry_count(&file), 350);
        for n in 1050..1102 {
            append(&file, &entry(EntryKind::Action, n)).unwrap();
        }
        assert_eq!(entry_count(&file), 402);
        assert_eq!(entry_count(&file), entries(Some(dir.path())).len());
        clear(Some(dir.path())).unwrap();
        assert_eq!(entry_count(&file), 0);
    }

    #[test]
    fn worktrees_of_a_repository_share_one_log() {
        let dir = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            std::process::Command::new("git")
                .args(args)
                .current_dir(dir.path().join("main"))
                .output()
                .unwrap()
        };
        std::fs::create_dir(dir.path().join("main")).unwrap();
        git(&["init", "-q"]);
        git(&[
            "-c",
            "user.name=A",
            "-c",
            "user.email=a@b",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "One",
        ]);
        git(&["worktree", "add", "-q", "../linked"]);
        let main = log_file(&dir.path().join("main")).unwrap();
        assert_eq!(log_file(&dir.path().join("linked")), Some(main.clone()));
        assert!(!main.components().any(|c| c == std::path::Component::ParentDir));
    }

    #[test]
    fn a_scope_groups_its_processes_and_roles() {
        let dir = tempfile::tempdir().unwrap();
        std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(dir.path())
            .status()
            .unwrap();
        let repo = crate::Repo::open(dir.path()).unwrap();
        let (result, reference) = scope_with_reference::<(), _>(Some(dir.path()), EntryKind::Action, "Commit", || {
            role("snapshot for Undo", || {
                let _ = repo.run(&crate::GitCommand::new(["write-tree"]));
            });
            let _ = repo.run(&crate::GitCommand::new(["rev-parse", "--git-dir"]));
            main(|| {
                let _ = repo.run(&crate::GitCommand::new(["status", "--short"]));
                let _ = repo.run(&crate::GitCommand::new(["no-such-command"]));
            });
            note("A diagnostic from Git.");
            Err(())
        });
        assert!(result.is_err());
        let log = entries(Some(dir.path()));
        assert_eq!(log.len(), 1);
        let e = &log[0];
        assert!(e.failed && e.title == "Commit" && e.kind == EntryKind::Action);
        assert_eq!(e.note.as_deref(), Some("A diagnostic from Git."));
        assert!(!e.gitoxide);
        let roles: Vec<Option<&str>> = e.commands.iter().map(|c| c.role.as_deref()).collect();
        assert_eq!(roles, [Some("snapshot for Undo"), Some("check"), None, None]);
        assert_eq!(
            reference,
            Some(EntryReference {
                log: log_key(&log_file(dir.path()).unwrap()),
                id: e.id,
                time: e.time,
            })
        );
        assert_eq!(e.commands[1].output[0].text, ".git");
        assert_eq!(e.commands[2].code, Some(0));
        assert_eq!(e.commands[3].code, Some(1));
        // Without a scope a process is an entry of its own.
        let _ = repo.run(&crate::GitCommand::new(["rev-parse", "HEAD"]));
        let log = entries(Some(dir.path()));
        assert_eq!(log.len(), 2);
        assert_eq!(log[1].commands.len(), 1);
        assert_eq!(log[1].kind, EntryKind::Read);
        let (_, empty) = scope_with_reference::<(), _>(Some(dir.path()), EntryKind::Action, "Commit", || Err(()));
        assert!(empty.is_none());
        clear(Some(dir.path())).unwrap();
        assert!(entries(Some(dir.path())).is_empty());
    }
}
