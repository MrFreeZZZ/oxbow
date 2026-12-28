//! Running the system `git` for commands that change a repository.
//!
//! Every write goes through the `git` command line so hooks, credentials, SSH and the user's
//! config behave exactly as in a terminal. A [`GitCommand`] is also what the confirmation sheet
//! shows, so the user sees the very command that will run.

use std::cell::{Cell, RefCell};
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::console;
use crate::error::{Error, Result};
use crate::repo::Repo;

/// A folder only this user can open, made once per run with a random name, for files that git
/// or another app reads. In a temp folder shared with other users, as Linux's `/tmp` is, a
/// fixed name could be made first by someone else, or be a link to a file of yours.
pub fn private_temp_dir() -> std::io::Result<std::path::PathBuf> {
    static DIR: std::sync::Mutex<Option<std::path::PathBuf>> = std::sync::Mutex::new(None);
    let mut dir = DIR.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(made) = dir.as_ref().filter(|d| d.is_dir()) {
        return Ok(made.clone());
    }
    let made = private_temp_folder("oxbow-")?.keep();
    *dir = Some(made.clone());
    Ok(made)
}

/// A new folder with a random name in the temp folder, deleted when dropped. It is made closed
/// to other users, not closed after: a random name alone keeps no one out.
pub fn private_temp_folder(prefix: &str) -> std::io::Result<tempfile::TempDir> {
    let mut builder = tempfile::Builder::new();
    builder.prefix(prefix);
    #[cfg(unix)]
    builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700));
    builder.tempdir()
}

/// The folder at `path`, and the ones it is in, made if missing so that only this user can open
/// them.
pub fn create_private_dir(path: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

/// Write `data` to the file at `path`, which only this user can read when it is new.
pub fn write_private(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)?.write_all(data)
}

/// One `git` invocation, with an optional explanation for the confirmation sheet.
/// It serializes with its `display` form too.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitCommand {
    /// Arguments after `git`.
    pub args: Vec<String>,
    /// What the command does, shown as a `# comment` next to it.
    pub comment: Option<String>,
    /// Ask git for progress output even though it does not write to a terminal. Not shown, since
    /// nobody types it.
    pub progress: bool,
    /// What Oxbow feeds the command on standard input, shown so it can be checked, e.g. the
    /// patch of a few lines for `git apply`.
    pub input: Option<std::sync::Arc<String>>,
    /// Keep raw stdout as a working file, without Git checkout conversions.
    pub(crate) stdout_file: Option<String>,
    /// A step Oxbow does itself before the command, as it would be typed in a shell, e.g.
    /// adding a line to `.gitignore`.
    pub before: Option<String>,
    /// Environment variables for the command, e.g. a scratch `GIT_INDEX_FILE`. Not shown.
    pub env: Vec<(String, String)>,
    /// Native scratch paths, never displayed or persisted with a saved command.
    pub(crate) path_env: std::collections::BTreeMap<&'static str, std::path::PathBuf>,
    /// Settings for passive reads, applied after any Restricted overrides.
    pub(crate) passive_config: Vec<(String, std::ffi::OsString)>,
    /// The todo list Oxbow hands an interactive rebase instead of opening an editor; shown.
    pub todo: Option<String>,
    /// Another program than `git`, e.g. `ssh-add`; the arguments are its own.
    pub program: Option<String>,
    /// Run only when the first commit is an ancestor of the second at the moment the command's
    /// turn comes, after the commands before it ran; otherwise it is left out. For a
    /// fast-forward that depends on what a fetch before it brings.
    pub only_if_ancestor: Option<(String, String)>,
    /// Pull's integration step follows a branch fetch. Check this tracking ref against
    /// FETCH_HEAD and pin the rebase range before allowing Git to move other branches.
    pub(crate) pull_tracking: Option<String>,
    /// Run only when the ref has moved from this commit (`None`: it did not exist) by the time
    /// the command's turn comes, e.g. a `stash pop` after a `stash push` that may save nothing.
    pub only_if_moved: Option<(String, Option<String>)>,
    /// Guard the first write and the cleanup of a stash replacement.
    pub(crate) ref_edits: Vec<crate::ref_transaction::Edit>,
    pub(crate) expected_stashes: Option<Vec<crate::oplog::StashRecord>>,
    /// Before running, stop when the secrets check finds something in the staged lines, as a
    /// commit does; for a commit that stages its files in an earlier command of the same action.
    pub secrets_check: bool,
    /// Original path names used to construct commit --only, before staging.
    pub(crate) only_paths: Vec<String>,
    /// Both pipes must reach EOF for this read to be trusted, even if Git exits successfully.
    require_eof: bool,
    /// A disposable index must not depend on sharedindex files stored beside the real one.
    single_index: bool,
    /// How long it may print nothing before it is taken to hang and stopped; `None` for one
    /// someone waits on, who can Stop it and may have a dialog to answer. Not shown.
    pub quiet_limit: Option<Duration>,
}

impl GitCommand {
    pub fn new<I, S>(args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        GitCommand {
            args: args.into_iter().map(Into::into).collect(),
            comment: None,
            progress: false,
            input: None,
            stdout_file: None,
            before: None,
            env: Vec::new(),
            path_env: Default::default(),
            passive_config: Vec::new(),
            todo: None,
            program: None,
            only_if_ancestor: None,
            pull_tracking: None,
            only_if_moved: None,
            ref_edits: Vec::new(),
            expected_stashes: None,
            secrets_check: false,
            only_paths: Vec::new(),
            require_eof: false,
            single_index: false,
            quiet_limit: Some(QUIET_LIMIT),
        }
    }

    pub fn program(mut self, program: impl Into<String>) -> Self {
        self.program = Some(program.into());
        self
    }

    pub fn comment(mut self, comment: impl Into<String>) -> Self {
        self.comment = Some(comment.into());
        self
    }

    pub fn with_progress(mut self) -> Self {
        self.progress = true;
        self
    }

    pub(crate) fn single_index(mut self) -> Self {
        self.single_index = true;
        self
    }

    pub(crate) fn require_eof(mut self) -> Self {
        self.require_eof = true;
        self
    }

    pub fn input(mut self, input: impl Into<String>) -> Self {
        self.input = Some(std::sync::Arc::new(input.into()));
        self
    }

    pub(crate) fn write_to(mut self, path: &str) -> Self {
        self.stdout_file = Some(path.to_owned());
        self
    }

    pub fn before(mut self, step: impl Into<String>) -> Self {
        self.before = Some(step.into());
        self
    }

    pub fn todo(mut self, todo: impl Into<String>) -> Self {
        self.todo = Some(todo.into());
        self
    }

    pub fn only_if_ancestor(mut self, ancestor: impl Into<String>, of: impl Into<String>) -> Self {
        self.only_if_ancestor = Some((ancestor.into(), of.into()));
        self
    }

    pub fn env(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.push((key.into(), value.into()));
        self
    }

    pub(crate) fn env_path(mut self, key: &'static str, path: impl Into<std::path::PathBuf>) -> Self {
        self.path_env.insert(key, path.into());
        self
    }

    pub(crate) fn subcommand(&self) -> Option<&str> {
        git_subcommand(&self.args).map(|(command, _)| command)
    }

    /// Stop it once it prints nothing for `limit`, sooner than [`QUIET_LIMIT`].
    pub fn quiet_limit(mut self, limit: Duration) -> Self {
        self.quiet_limit = Some(limit);
        self
    }

    /// Someone waits on it and can Stop it: it runs however long it is quiet, e.g. while a
    /// merge tool is open or a passphrase dialog waits.
    pub fn waits_for_user(mut self) -> Self {
        self.quiet_limit = None;
        self
    }

    /// Arguments as they are passed to git, `--progress` included.
    fn run_args(&self) -> Vec<&str> {
        let mut args: Vec<&str> = self.args.iter().map(String::as_str).collect();
        if self.progress
            && let Some((subcommand, following)) = git_subcommand(&self.args)
        {
            // After the subcommand: `git submodule update --progress`, but `git push --progress`.
            let after_subcommand = args.len() - following.len();
            let at = after_subcommand + usize::from(subcommand == "submodule" && !following.is_empty());
            args.insert(at, "--progress");
        }
        if self.single_index && self.program.is_none() {
            args.splice(..0, ["-c", "core.splitIndex=false"]);
        }
        args
    }

    /// Only diagnostics are masked. Successful output used by Git parsers stays intact.
    pub(crate) fn failure(&self, code: Option<i32>, stdout: &[u8], stderr: &[u8]) -> Error {
        let stderr = String::from_utf8_lossy(stderr);
        let output = if stderr.trim().is_empty() {
            String::from_utf8_lossy(stdout)
        } else {
            stderr
        };
        Error::Command {
            command: console::mask(&self.display()),
            code,
            output: console::diagnostic_output(&output),
        }
    }

    /// The command as it would be typed in a shell, with arguments quoted where needed.
    pub fn display(&self) -> String {
        let shown = std::iter::once(self.program.clone().unwrap_or_else(|| "git".to_owned()))
            .chain(self.args.iter().map(|a| shell_quote(a)))
            .collect::<Vec<_>>()
            .join(" ");
        match &self.stdout_file {
            Some(path) => format!("{shown} > {}", shell_quote(path)),
            None => shown,
        }
    }
}

/// Keep the same first hunk and line count as ConfirmSheet. Bound long lines
/// too: a generated file can be a single line as large as the whole patch.
fn patch_preview(input: &str) -> (String, usize) {
    const LINE_BYTES: usize = 4096;
    let start = if input.starts_with("@@") {
        0
    } else {
        input.find("\n@@").map_or(0, |at| at + 1)
    };
    let mut lines = input[start..].split_terminator('\n');
    let mut preview = String::new();
    let mut shown = 0;
    for line in lines.by_ref().take(16) {
        let end = line.floor_char_boundary(LINE_BYTES);
        preview.push_str(&line[..end]);
        if end < line.len() {
            preview.push('…');
        }
        preview.push('\n');
        shown += 1;
    }
    (preview, shown + lines.count())
}

impl Serialize for GitCommand {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        struct Shown<'a> {
            args: &'a [String],
            comment: &'a Option<String>,
            display: String,
            input: Option<&'a str>,
            #[serde(rename = "patchLineCount", skip_serializing_if = "Option::is_none")]
            patch_line_count: Option<usize>,
            before: &'a Option<String>,
            todo: &'a Option<String>,
            #[serde(rename = "pullTracking", skip_serializing_if = "Option::is_none")]
            pull_tracking: Option<&'a str>,
        }
        let input = self.input.as_deref().map(String::as_str);
        let preview = input.filter(|_| self.subcommand() == Some("apply")).map(patch_preview);
        Shown {
            args: &self.args,
            comment: &self.comment,
            display: self.display(),
            input: preview.as_ref().map(|(text, _)| text.as_str()).or(input),
            patch_line_count: preview.as_ref().map(|(_, count)| *count),
            before: &self.before,
            todo: &self.todo,
            pull_tracking: self.pull_tracking.as_deref(),
        }
        .serialize(serializer)
    }
}

/// One line a running command printed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputLine {
    pub text: String,
    /// Printed to standard error, where git writes its messages and progress.
    pub stderr: bool,
    /// Ended with a carriage return: a progress line that the next one replaces.
    pub progress: bool,
}

/// What a finished command printed.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandOutput {
    pub stdout: String,
    pub stderr: String,
}

impl Repo {
    /// Run `command` in the repository's working directory and wait for it.
    pub fn run(&self, command: &GitCommand) -> Result<CommandOutput> {
        self.run_with_input(command, None)
    }

    /// Run `command`, feeding `input` to its standard input (a patch for `git apply`).
    pub fn run_with_input(&self, command: &GitCommand, input: Option<&[u8]>) -> Result<CommandOutput> {
        if !command.ref_edits.is_empty() {
            return self.run_ref_transaction(command, &AtomicBool::new(false));
        }
        run_in(self.workdir(), command, input)
    }

    /// Run `command` and return its raw output whatever its exit code.
    pub(crate) fn spawn(&self, command: &GitCommand, input: Option<&[u8]>) -> Result<std::process::Output> {
        spawn_in(self.workdir(), command, input)
    }

    /// Run `command` and wait for it, unless `cancel` is set first: the command is then stopped
    /// and fails with [`Error::Cancelled`]. For reads whose answer is no longer wanted once a
    /// newer one is asked for, such as a search.
    pub fn run_cancellable(&self, command: &GitCommand, cancel: &AtomicBool) -> Result<CommandOutput> {
        if !command.ref_edits.is_empty() {
            return self.run_ref_transaction(command, cancel);
        }
        run_cancellable_in(self.workdir(), command, cancel)
    }

    /// Run `command` and read at most `max` bytes of what it prints: past that it is stopped, and
    /// the output is cut short. The exit code is not checked. For reads that can print more than
    /// anything shows, such as the patch of a huge file. Setting `cancel` stops it too, failing
    /// with [`Error::Cancelled`].
    pub(crate) fn spawn_cancellable_within(
        &self,
        command: &GitCommand,
        max: usize,
        cancel: &AtomicBool,
    ) -> Result<Limited> {
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        let log = console::started(self.workdir(), &command.display());
        let (mut child, log) = start(command_in(self.workdir(), command), false, log)?;
        let waited = wait_for(&mut child, command, log, None, Some(cancel), Keep::First(max))?;
        Ok(Limited {
            success: waited.status.success() && !waited.cut,
            code: waited.status.code(),
            cut: waited.cut,
            stdout: waited.stdout,
            stderr: waited.stderr,
        })
    }

    /// Handle raw stdout as it arrives, keeping the usual Stop, stderr and process-group rules.
    /// Binary output and long walks must not accumulate in memory or enter the Console.
    pub(crate) fn read_stdout(
        &self,
        command: &GitCommand,
        input: Option<&[u8]>,
        mut consume: impl FnMut(&[u8]) -> Result<()>,
    ) -> Result<()> {
        check_stop()?;
        let dir = self.workdir();
        let log = console::started(dir, &command.display());
        let (mut child, log) = start(command_in(dir, command), input.is_some(), log)?;
        let stop = current_stop();
        let out = wait_for(
            &mut child,
            command,
            log,
            input,
            stop.as_deref(),
            Keep::Stream(&mut consume),
        )?;
        check_stop()?;
        if !out.status.success() {
            return Err(command.failure(out.status.code(), &[], &out.stderr));
        }
        Ok(())
    }

    /// Stream newline-delimited records from a Git plumbing command.
    pub(crate) fn read_records(
        &self,
        command: &GitCommand,
        input: Option<&[u8]>,
        mut consume: impl FnMut(&str),
    ) -> Result<()> {
        self.read_raw_records(command, input, |line| {
            consume(String::from_utf8_lossy(line).trim_end_matches(['\r', '\n']));
            Ok(())
        })
    }

    /// Keep original bytes when a lossy conversion could change the name of a ref.
    pub(crate) fn read_raw_records(
        &self,
        command: &GitCommand,
        input: Option<&[u8]>,
        consume: impl FnMut(&[u8]) -> Result<()>,
    ) -> Result<()> {
        self.read_delimited(command, input, b'\n', consume)
    }

    pub(crate) fn read_delimited(
        &self,
        command: &GitCommand,
        input: Option<&[u8]>,
        separator: u8,
        mut consume: impl FnMut(&[u8]) -> Result<()>,
    ) -> Result<()> {
        let mut line = Vec::new();
        self.read_stdout(command, input, |chunk| {
            for part in chunk.split_inclusive(|&b| b == separator) {
                line.extend_from_slice(part);
                if line.len() > MAX_OUTPUT_BYTES {
                    return Err(Error::Git("Git printed an oversized record.".into()));
                }
                if line.last() == Some(&separator) {
                    consume(&line)?;
                    line.clear();
                }
            }
            Ok(())
        })?;
        if !line.is_empty() {
            consume(&line)?;
        }
        Ok(())
    }

    /// Run `command`, passing each line it prints to `on_line` as it comes. Setting `cancel`
    /// stops the command; it then fails with [`Error::Cancelled`].
    pub fn run_streaming(
        &self,
        command: &GitCommand,
        on_line: &mut dyn FnMut(OutputLine),
        cancel: &AtomicBool,
    ) -> Result<CommandOutput> {
        run_streaming_in(self.workdir(), command, on_line, cancel)
    }
}

/// What [`Repo::spawn_cancellable_within`] read.
pub(crate) struct Limited {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    /// The command exited with 0; never set when it was cut.
    pub success: bool,
    pub code: Option<i32>,
    /// It printed more than was read, and was stopped.
    pub cut: bool,
}

thread_local! {
    /// The commands run on this thread while [`recording`] listens, as typed in a shell.
    static RAN: RefCell<Option<Vec<String>>> = const { RefCell::new(None) };
    static LOCAL_ONLY: Cell<bool> = const { Cell::new(false) };
    /// The Stop of the read running on this thread: see [`stoppable`].
    static STOP: RefCell<Option<Arc<AtomicBool>>> = const { RefCell::new(None) };
}

/// Keep a read on this thread local, including nested commands in a partial clone.
pub fn without_lazy_fetch<T>(read: impl FnOnce() -> T) -> T {
    struct Restore(bool);
    impl Drop for Restore {
        fn drop(&mut self) {
            LOCAL_ONLY.set(self.0);
        }
    }
    let _restore = Restore(LOCAL_ONLY.replace(true));
    read()
}

/// Run `f` so that setting `cancel` stops the git commands it runs on this thread, also those
/// deep inside it that take no Stop of their own: each then fails with [`Error::Cancelled`],
/// and none starts any more. For a read whose answer is no longer wanted, such as the history
/// of a repository the window has left.
pub fn stoppable<T>(cancel: &Arc<AtomicBool>, f: impl FnOnce() -> T) -> T {
    let _reset = PutBack(STOP.with(|stop| stop.borrow_mut().replace(cancel.clone())));
    f()
}

/// Puts the Stop that was set on this thread back when dropped: a panic must not leave another
/// one in place for whatever runs on this thread next.
struct PutBack(Option<Arc<AtomicBool>>);

impl Drop for PutBack {
    fn drop(&mut self) {
        let outer = self.0.take();
        STOP.with(|stop| *stop.borrow_mut() = outer);
    }
}

/// Run `f` so that no Stop set by [`stoppable`] around it reaches the git commands it runs:
/// for work that must finish once begun, such as writing down for Undo what an action did.
pub(crate) fn unstoppable<T>(f: impl FnOnce() -> T) -> T {
    let _reset = PutBack(STOP.with(|stop| stop.borrow_mut().take()));
    f()
}

/// The Stop [`stoppable`] set on this thread, if any.
pub(crate) fn current_stop() -> Option<Arc<AtomicBool>> {
    STOP.with(|stop| stop.borrow().clone())
}

/// [`Error::Cancelled`] once the read running on this thread was stopped: for work between
/// git commands, such as walking the commits.
pub(crate) fn check_stop() -> Result<()> {
    match STOP.with(|stop| stop.borrow().as_ref().is_some_and(|s| s.load(Ordering::Relaxed))) {
        true => Err(Error::Cancelled),
        false => Ok(()),
    }
}

/// Run `f` and list the commands it ran on this thread, as typed in a shell: what a read such
/// as Reload shows it did.
pub(crate) fn recording<T>(f: impl FnOnce() -> T) -> (T, Vec<String>) {
    struct Restore<'a> {
        outer: Option<Vec<String>>,
        mine: &'a mut Vec<String>,
    }
    impl Drop for Restore<'_> {
        fn drop(&mut self) {
            *self.mine = RAN.replace(self.outer.take()).unwrap_or_default();
            // An enclosing recording sees these commands even if the read panicked.
            record_commands(self.mine);
        }
    }
    let mut mine = Vec::new();
    let guard = Restore {
        outer: RAN.replace(Some(Vec::new())),
        mine: &mut mine,
    };
    let value = f();
    drop(guard);
    (value, mine)
}

fn record_commands(commands: &[String]) {
    RAN.with(|ran| {
        if let Some(outer) = ran.borrow_mut().as_mut() {
            outer.extend_from_slice(commands);
        }
    });
}

/// Two independent reads share Stop and a Console entry. Keep the command list
/// in a stable order even when the helper finishes first.
pub(crate) fn parallel_reads<A, B: Send>(here: impl FnOnce() -> A, other: impl FnOnce() -> B + Send) -> (A, B) {
    use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
    let helpers = console::Helpers::here();
    let stop = current_stop();
    let (a, worker) = std::thread::scope(|scope| {
        let worker = scope.spawn(|| {
            helpers.help(|| {
                recording(|| {
                    catch_unwind(AssertUnwindSafe(|| match &stop {
                        Some(stop) => stoppable(stop, other),
                        None => other(),
                    }))
                })
            })
        });
        (catch_unwind(AssertUnwindSafe(here)), worker.join())
    });
    helpers.join();
    let b = worker.and_then(|(result, commands)| {
        record_commands(&commands);
        result
    });
    // Finish both recordings before resuming the original panic on this thread.
    (
        a.unwrap_or_else(|e| resume_unwind(e)),
        b.unwrap_or_else(|e| resume_unwind(e)),
    )
}

/// Commands whose input and output are managed by Oxbow need no Windows console.
pub(crate) fn background_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let command = Command::new(program);
    #[cfg(target_os = "linux")]
    let command = {
        let mut command = command;
        use_system_libraries(&mut command);
        command
    };
    #[cfg(windows)]
    let command = {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut command = command;
        command.creation_flags(CREATE_NO_WINDOW);
        command
    };
    command
}

/// Keep AppImage libraries out of host tools and preserve the user's library search paths.
#[cfg(target_os = "linux")]
pub fn use_system_libraries(command: &mut Command) {
    let (Some(app_dir), Some(library_path)) = (std::env::var_os("APPDIR"), std::env::var_os("LD_LIBRARY_PATH")) else {
        return;
    };
    let app_dir = Path::new(&app_dir);
    if !app_dir.is_absolute() {
        return;
    }
    let system_path = system_library_path(app_dir, &library_path);
    if system_path == library_path {
        return;
    }
    if system_path.is_empty() {
        command.env_remove("LD_LIBRARY_PATH");
    } else {
        command.env("LD_LIBRARY_PATH", system_path);
    }
}

#[cfg(any(target_os = "linux", all(unix, test)))]
fn system_library_path(app_dir: &Path, library_path: &std::ffi::OsStr) -> std::ffi::OsString {
    use std::os::unix::ffi::OsStrExt;
    let paths = library_path
        .as_bytes()
        .split(|&byte| matches!(byte, b':' | b';'))
        .filter(|part| !part.is_empty())
        .map(std::ffi::OsStr::from_bytes)
        .filter(|path| !Path::new(path).starts_with(app_dir));
    std::env::join_paths(paths).expect("paths split from LD_LIBRARY_PATH can be joined")
}

/// `git` set up to run `command` in `dir`.
fn command_in(dir: &Path, command: &GitCommand) -> Command {
    RAN.with(|ran| {
        if let Some(ran) = ran.borrow_mut().as_mut() {
            ran.push(command.display());
        }
    });
    let mut git = match &command.program {
        Some(program) => background_command(program),
        None => crate::config::git(),
    };
    if command.program.is_none()
        && let Some(rest) = remote_args(&command.args)
    {
        crate::config::lend_tokens(&mut git, dir, rest);
    }
    git.args(command.run_args()).current_dir(dir);
    git.envs(command.env.iter().map(|(k, v)| (k, v)));
    git.envs(&command.path_env);
    if LOCAL_ONLY.get() {
        git.env("GIT_NO_LAZY_FETCH", "1");
    }
    crate::trust::apply(&mut git, dir);
    if !command.passive_config.is_empty() {
        // Inherited -c parameters would otherwise take precedence over GIT_CONFIG_COUNT.
        git.env_remove("GIT_CONFIG_PARAMETERS");
        crate::trust::append_config(&mut git, &command.passive_config);
    }
    own_group(&mut git);
    git
}

/// Start the command as the head of a process group of its own, so that stopping it also stops
/// what it started: a hook, ssh, a credential helper.
fn own_group(command: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(not(unix))]
    let _ = command;
}

/// Stop `child` and every process it started. On Unix that is its process group (see
/// [`own_group`]), on Windows the tree of processes under it.
fn kill_tree(child: &mut Child) {
    #[cfg(unix)]
    if let Ok(pid) = i32::try_from(child.id()) {
        // SAFETY: kill(2) only takes two integers. The group is the child's own, and its id
        // can't be reused before the child is waited for.
        unsafe { libc::kill(-pid, libc::SIGKILL) };
    }
    #[cfg(windows)]
    {
        let _ = background_command("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
}

/// The arguments after the subcommand of a git command that may need a password, one that
/// fetches from or pushes to a remote; `None` for any other command.
fn git_subcommand(args: &[String]) -> Option<(&str, &[String])> {
    let mut i = 0;
    while let Some(arg) = args.get(i) {
        match arg.as_str() {
            // Options of git itself that take a value.
            "-c" | "-C" => i += 2,
            option if option.starts_with('-') => i += 1,
            command => return Some((command, &args[i + 1..])),
        }
    }
    None
}

#[cfg(test)]
#[test]
fn progress_follows_the_subcommand_after_global_options() {
    let command = GitCommand::new(["-C", "folder", "-c", "maintenance.auto=false", "fetch", "origin"]).with_progress();
    assert_eq!(command.subcommand(), Some("fetch"));
    assert_eq!(
        command.run_args(),
        [
            "-C",
            "folder",
            "-c",
            "maintenance.auto=false",
            "fetch",
            "--progress",
            "origin"
        ]
    );
    assert_eq!(remote_args(&command.args).unwrap(), ["origin"]);
}

fn remote_args(args: &[String]) -> Option<&[String]> {
    let (command, rest) = git_subcommand(args)?;
    let remote = matches!(
        command,
        "push" | "pull" | "fetch" | "clone" | "ls-remote" | "remote" | "submodule" | "lfs"
    );
    // `git lfs version` only asks git-lfs which version it is.
    let probe = command == "lfs" && rest.first().is_some_and(|a| a == "version");
    (remote && !probe).then_some(rest)
}

// Git 2.34 and the 2.33.1 backport flush update-ref's replies to a pipe.
fn buffered_update_ref(version: &str) -> bool {
    !crate::config::version_at_least(version, 2, 34)
        && !version.strip_prefix("2.33.").is_some_and(|tail| {
            tail.split(['.', ' ', '-'])
                .next()
                .and_then(|s| s.parse::<u32>().ok())
                .is_some_and(|n| n >= 1)
        })
}

#[test]
fn legacy_update_ref_buffering_stops_at_the_backport() {
    for version in ["2.29.3", "2.32.0", "2.33.0.windows.1", "2.33.0-rc2"] {
        assert!(buffered_update_ref(version));
    }
    for version in ["2.33.1", "2.33.2.windows.1", "2.34.0", "2.98.0", "3.0.0"] {
        assert!(!buffered_update_ref(version));
    }
}

// Older Linux Git line-buffers stdout only on a terminal. Give it a private
// raw PTY for replies alone: no shell, controlling terminal or LD_PRELOAD.
#[cfg(target_os = "linux")]
fn legacy_transaction_pty() -> std::io::Result<(impl Read + Send + 'static, Stdio)> {
    use rustix::pty::{self, OpenptFlags};
    use rustix::termios::{self, OptionalActions};

    struct Replies(std::fs::File);
    impl Read for Replies {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            match self.0.read(buf) {
                // Linux signals the last close of the PTY peer with EIO.
                // The caller still requires the exact protocol reply and exit status.
                Err(e) if e.raw_os_error() == Some(libc::EIO) => Ok(0),
                result => result,
            }
        }
    }

    let flags = OpenptFlags::RDWR | OpenptFlags::NOCTTY | OpenptFlags::CLOEXEC;
    let master = pty::openpt(flags)?;
    pty::unlockpt(&master)?;
    let peer = pty::ioctl_tiocgptpeer(&master, flags)?;
    let mut settings = termios::tcgetattr(&peer)?;
    settings.make_raw();
    termios::tcsetattr(&peer, OptionalActions::Now, &settings)?;
    Ok((Replies(master.into()), peer.into()))
}

#[cfg(target_os = "linux")]
#[test]
fn legacy_transaction_pty_preserves_reply_bytes_and_reports_eof() {
    let (reader, output) = legacy_transaction_pty().unwrap();
    let status = Command::new("sh")
        .args(["-c", r"test -t 1 && ! test -t 0 && printf 'start: ok\nprepare: ok\n'"])
        .stdin(Stdio::piped())
        .stdout(output)
        .status()
        .unwrap();
    assert!(status.success());
    assert_eq!(std::io::read_to_string(reader).unwrap(), "start: ok\nprepare: ok\n");
}

fn start_transaction(
    dir: &Path,
    command: &GitCommand,
    legacy: bool,
) -> Result<(Child, console::Started, mpsc::Receiver<Piece>)> {
    let program = command_in(dir, command);
    let log = console::started(dir, &command.display());
    #[cfg(target_os = "linux")]
    if legacy {
        let (reader, output) = legacy_transaction_pty().map_err(Error::git)?;
        let (mut child, log) = start_with_output(program, true, log, output)?;
        let (send, receive) = mpsc::sync_channel(16);
        pump(Some(reader), false, send.clone());
        pump(child.stderr.take(), true, send);
        return Ok((child, log, receive));
    }
    #[cfg(target_os = "macos")]
    let program = {
        let mut program = program;
        if legacy {
            program.env("STDBUF1", "L");
        }
        program
    };
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let _ = legacy;
    let (mut child, log) = start(program, true, log)?;
    let output = output_pipes(&mut child);
    Ok((child, log, output))
}

/// Keep stdin open until the caller has verified the prepared transaction.
/// Once Git starts, let it commit or abort cleanly rather than killing it while locked.
pub(crate) fn transaction(
    dir: &Path,
    command: &GitCommand,
    request: &str,
    cancel: &AtomicBool,
    mut reply: impl FnMut(&[u8], bool) -> Result<Option<&'static [u8]>>,
) -> Result<()> {
    let legacy = command.program.is_none() && buffered_update_ref(&crate::config::git_version()?);
    // A vendor build might still buffer output. Bound that wait without
    // sending commit or killing a process that may already hold locks.
    let limited;
    let command = if legacy && command.quiet_limit.is_none_or(|limit| limit > Duration::from_secs(10)) {
        limited = command.clone().quiet_limit(Duration::from_secs(10));
        &limited
    } else {
        command
    };
    let (mut child, log, output) = start_transaction(dir, command, legacy)?;
    let mut pipe = child.stdin.take().expect("piped stdin");
    let request = request.as_bytes().to_vec();
    let (send, receive) = mpsc::channel::<&'static [u8]>();
    let (written, writer) = mpsc::channel();
    std::thread::spawn(move || {
        let result = pipe
            .write_all(&request)
            .and_then(|_| pipe.write_all(receive.recv().unwrap_or(b"abort\n")));
        drop(pipe);
        let _ = written.send(result);
    });
    let mut failure = None;
    let mut decision = Some(send);
    let mut committing = false;
    let mut read = |event: Dialogue<'_>| {
        // Queue abort immediately. Still parse a delayed prepare and its abort
        // acknowledgement, so only a confirmed abort becomes Cancelled.
        if matches!(event, Dialogue::Stop) {
            decision.take();
            return !committing;
        }
        let Dialogue::Output(chunk) = event else {
            // A truncated handshake or a quiet timeout must release the writer.
            if decision.take().is_some() {
                failure = Some(Error::Git("Incomplete response from git update-ref".into()));
            }
            return failure.is_some();
        };
        if failure.is_none() {
            match reply(chunk, decision.is_none()) {
                Ok(None) => {}
                Ok(Some(bytes)) => {
                    if let Some(send) = decision.take() {
                        committing = bytes == b"commit\n";
                        let _ = send.send(bytes);
                    }
                }
                Err(err) => {
                    failure = Some(err);
                    decision.take();
                }
            }
        }
        failure.is_some()
    };
    let waited = receive_output(
        &mut child,
        command,
        log,
        &output,
        Some(cancel),
        Keep::Dialogue(&mut read),
    );
    // No decision yet means abort, even if the request is still blocked in write_all.
    drop(decision);
    let waited = match waited {
        Ok(waited) => waited,
        Err(err) => {
            // Keep both pipes draining until Git can release its locks. Dropping
            // stdout early could cause SIGPIPE while the transaction is prepared.
            std::thread::spawn(move || {
                while let Ok(None) = child.try_wait() {
                    if let Err(mpsc::RecvTimeoutError::Disconnected) = output.recv_timeout(Duration::from_millis(100)) {
                        let _ = child.wait();
                        break;
                    }
                }
            });
            return Err(err);
        }
    };
    if !waited.status.success() {
        return Err(command.failure(waited.status.code(), &[], &waited.stderr));
    }
    if let Some(err) = failure {
        return Err(err);
    }
    writer
        .recv_timeout(AFTER_EXIT)
        .map_err(|_| Error::Git("Reference transaction input was not confirmed".into()))?
        .map_err(Error::git)
}

/// Run `command` in `dir`, which need not be a repository (`clone`, `init`), and wait for it.
pub fn run_in(dir: &Path, command: &GitCommand, input: Option<&[u8]>) -> Result<CommandOutput> {
    let output = spawn_in(dir, command, input)?;
    if output.status.success() {
        let stderr = decode(output.stderr);
        if let Some(path) = &command.stdout_file {
            save_stdout(dir, path, &output.stdout, current_stop().as_deref())?;
            return Ok(CommandOutput {
                stdout: String::new(),
                stderr,
            });
        }
        Ok(CommandOutput {
            stdout: decode(output.stdout),
            stderr,
        })
    } else {
        Err(command.failure(output.status.code(), &output.stdout, &output.stderr))
    }
}

fn decode(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes).unwrap_or_else(|err| String::from_utf8_lossy(err.as_bytes()).into_owned())
}

/// Write beside the target first: failure or Stop leaves the previous file intact. No
/// checkout filters, encoding conversions, or following links outside the working copy.
fn save_stdout(dir: &Path, path: &str, bytes: &[u8], cancel: Option<&AtomicBool>) -> Result<()> {
    let relative = Path::new(path);
    if relative.as_os_str().is_empty() || relative.components().any(|part| {
        !matches!(part, std::path::Component::Normal(name) if !name.as_encoded_bytes().eq_ignore_ascii_case(b".git"))
    }) {
        return Err(Error::Git("The destination must be a file inside the working copy".into()));
    }
    let io = |err: std::io::Error| Error::Git(format!("Couldn’t restore {path}: {err}"));
    let mut folder = dir.to_path_buf();
    if let Some(parent) = relative.parent() {
        for part in parent.components() {
            folder.push(part);
            match folder.symlink_metadata() {
                Ok(meta) if meta.is_dir() && !meta.is_symlink() => {}
                Ok(_) => return Err(Error::Git(format!("{path} is in a linked or non-directory folder"))),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => std::fs::create_dir(&folder).map_err(io)?,
                Err(err) => return Err(io(err)),
            }
        }
    }
    let target = dir.join(relative);
    let metadata = match target.symlink_metadata() {
        Ok(meta) if meta.is_file() => Some(meta),
        Ok(_) => return Err(Error::Git(format!("{path} is not a plain file"))),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => return Err(io(err)),
    };
    let mut builder = tempfile::Builder::new();
    builder.prefix(".oxbow-restore-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(
            metadata.as_ref().map_or(0o666, |m| m.permissions().mode() & 0o7777),
        ));
    }
    #[cfg(not(unix))]
    let _ = metadata;
    let mut temp = builder.tempfile_in(&folder).map_err(io)?;
    temp.write_all(bytes).map_err(io)?;
    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
        return Err(Error::Cancelled);
    }
    temp.persist(&target).map_err(|err| io(err.error))?;
    Ok(())
}

pub(crate) fn storage_probe(dir: &Path, command: &GitCommand, remove: &[&str]) -> Result<String> {
    let out = spawn_with_env(dir, command, None, remove, console::Started::storage_probe)?;
    if !out.status.success() {
        return Err(command.failure(out.status.code(), &out.stdout, &out.stderr));
    }
    String::from_utf8(out.stdout).map_err(Error::git)
}

fn spawn_in(dir: &Path, command: &GitCommand, input: Option<&[u8]>) -> Result<std::process::Output> {
    spawn_with_env(dir, command, input, &[], || console::started(dir, &command.display()))
}

fn spawn_with_env(
    dir: &Path,
    command: &GitCommand,
    input: Option<&[u8]>,
    remove: &[&str],
    log: impl FnOnce() -> console::Started,
) -> Result<std::process::Output> {
    let stop = current_stop();
    if stop.as_ref().is_some_and(|s| s.load(Ordering::Relaxed)) {
        return Err(Error::Cancelled);
    }
    let log = log();
    let mut process = command_in(dir, command);
    for key in remove {
        process.env_remove(key);
    }
    let (mut child, log) = start(process, input.is_some() || command.input.is_some(), log)?;
    let keep = Keep::All(MAX_OUTPUT_BYTES);
    let waited = wait_for(&mut child, command, log, input, stop.as_deref(), keep)?;
    Ok(std::process::Output {
        status: waited.status,
        stdout: waited.stdout,
        stderr: waited.stderr,
    })
}

/// Run `program`, set up by the caller, the way a [`GitCommand`] runs: in the Console as
/// `shown`, stopped after [`QUIET_LIMIT`] without output or past [`MAX_OUTPUT_BYTES`]. For git
/// outside any repository and for ssh, which need no repository's settings.
pub(crate) fn output_of(mut program: Command, dir: &Path, shown: &GitCommand) -> Result<std::process::Output> {
    own_group(&mut program);
    let log = console::started(dir, &shown.display());
    let (mut child, log) = start(program, false, log)?;
    let waited = wait_for(&mut child, shown, log, None, None, Keep::All(MAX_OUTPUT_BYTES))?;
    Ok(std::process::Output {
        status: waited.status,
        stdout: waited.stdout,
        stderr: waited.stderr,
    })
}

/// Run `command` in `dir` and wait for it, unless `cancel` is set first: the command is then
/// stopped and fails with [`Error::Cancelled`].
pub fn run_cancellable_in(dir: &Path, command: &GitCommand, cancel: &AtomicBool) -> Result<CommandOutput> {
    if cancel.load(Ordering::Relaxed) {
        return Err(Error::Cancelled);
    }
    let log = console::started(dir, &command.display());
    let (mut child, log) = start(command_in(dir, command), command.input.is_some(), log)?;
    let waited = wait_for(
        &mut child,
        command,
        log,
        None,
        Some(cancel),
        Keep::All(MAX_OUTPUT_BYTES),
    )?;
    if waited.status.success() {
        Ok(CommandOutput {
            stdout: decode(waited.stdout),
            stderr: decode(waited.stderr),
        })
    } else {
        Err(command.failure(waited.status.code(), &waited.stdout, &waited.stderr))
    }
}

/// How long a command may print nothing before it is taken to hang and stopped, with all it
/// started. Whatever it prints starts the wait over, so a slow command that shows progress runs
/// on. Commands someone waits on and can Stop have none: see [`GitCommand::waits_for_user`].
pub const QUIET_LIMIT: Duration = Duration::from_secs(10 * 60);

/// The most of a command's standard output read whole: past it the command is stopped and
/// fails rather than fill memory. The status of a million files is a small part of it.
const MAX_OUTPUT_BYTES: usize = 256 * 1024 * 1024;

/// How long to wait for a command's output to end once it has exited: something it started and
/// left running, such as a hook's job in the background, may hold the pipes open.
const AFTER_EXIT: Duration = Duration::from_millis(500);

/// Start `program` with its output piped, and `input` piped in when there is one. `log` is
/// told when it can't start.
fn start(program: Command, input: bool, log: console::Started) -> Result<(Child, console::Started)> {
    start_with_output(program, input, log, Stdio::piped())
}

fn start_with_output(
    mut program: Command,
    input: bool,
    log: console::Started,
    output: Stdio,
) -> Result<(Child, console::Started)> {
    match program
        .stdin(if input { Stdio::piped() } else { Stdio::null() })
        .stdout(output)
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => Ok((child, log)),
        Err(err) => {
            log.not_started(&err.to_string());
            Err(Error::GitNotFound(err.to_string()))
        }
    }
}

enum Dialogue<'a> {
    Output(&'a [u8]),
    Stop,
    End,
}

/// What to keep of a command's standard output.
enum Keep<'a> {
    /// All of it: past this many bytes the command is stopped and fails.
    All(usize),
    /// This many bytes from the start: past them the command is stopped and its output cut.
    First(usize),
    /// Consume every chunk without buffering.
    Stream(&'a mut dyn FnMut(&[u8]) -> Result<()>),
    /// True if Stop queued an abort or the protocol failed.
    Dialogue(&'a mut dyn FnMut(Dialogue<'_>) -> bool),
}

/// Checking before extend avoids doubling a full buffer for a single extra
/// byte. Enforce the limit even when draining the pipes after Git exits.
fn append_output(stdout: &mut Vec<u8>, bytes: &[u8], keep: &Keep<'_>) -> bool {
    if let Keep::First(max) = keep
        && bytes.len() > max - stdout.len()
    {
        stdout.extend_from_slice(&bytes[..max - stdout.len()]);
        return true;
    }
    stdout.extend_from_slice(bytes);
    false
}

/// How a command ended, and what it printed.
struct Waited {
    status: std::process::ExitStatus,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    /// It printed more than [`Keep::First`] keeps, and was stopped.
    cut: bool,
}

/// Some of what a command printed, as it came.
enum Piece {
    Out(Vec<u8>),
    Err(Vec<u8>),
    /// One of the two pipes ended.
    Closed {
        stderr: bool,
    },
    ReadFailed {
        stderr: bool,
        kind: std::io::ErrorKind,
    },
}

fn output_pipes(child: &mut Child) -> mpsc::Receiver<Piece> {
    let (send, receive) = mpsc::sync_channel(16);
    pump(child.stdout.take(), false, send.clone());
    pump(child.stderr.take(), true, send);
    receive
}

/// Feed `input` to `child`, read what it prints and wait for it. It is stopped with all it
/// started when `cancel` is set, when it prints nothing for the command's quiet limit, and when
/// it prints more than `keep` allows. `log` is told how it ended.
fn wait_for(
    child: &mut Child,
    command: &GitCommand,
    log: console::Started,
    input: Option<&[u8]>,
    cancel: Option<&AtomicBool>,
    keep: Keep<'_>,
) -> Result<Waited> {
    let receive = output_pipes(child);
    if let Some(mut stdin) = child.stdin.take() {
        let borrowed = input.map(<[u8]>::to_vec);
        let shared = command.input.clone();
        // A command that exits early closes its end; its exit status tells what went wrong.
        std::thread::spawn(move || {
            if let Some(bytes) = borrowed
                .as_deref()
                .or_else(|| shared.as_deref().map(|text| text.as_bytes()))
            {
                let _ = stdin.write_all(bytes);
            }
        });
    }
    receive_output(child, command, log, &receive, cancel, keep)
}

fn receive_output(
    child: &mut Child,
    command: &GitCommand,
    log: console::Started,
    receive: &mpsc::Receiver<Piece>,
    cancel: Option<&AtomicBool>,
    mut keep: Keep<'_>,
) -> Result<Waited> {
    let mut stdout = Vec::new();
    let mut stderr = Tail::new(MAX_KEPT_BYTES);
    let mut open = 2;
    let mut cut = false;
    let mut heard = Instant::now();
    let mut exited: Option<(std::process::ExitStatus, Instant)> = None;
    let mut finishing = None;
    let mut grace = Duration::from_secs(5);
    let gave_up = loop {
        let stop = cancel.is_some_and(|c| c.load(Ordering::Relaxed));
        if let Keep::Dialogue(consume) = &mut keep {
            // Queue an abort before commit. Allow a short delay in a hook either
            // side of that decision, but never renew this deadline on output.
            let limit = command.quiet_limit.unwrap_or(QUIET_LIMIT);
            let quiet = heard.elapsed() >= limit;
            if finishing.is_none() && (stop || quiet) {
                if stop {
                    if consume(Dialogue::Stop) {
                        grace = AFTER_EXIT;
                    }
                } else {
                    consume(Dialogue::End);
                }
                finishing = Some(Instant::now());
            }
            if finishing.is_some_and(|at| at.elapsed() >= limit.min(grace)) {
                break Err(Error::Git(
                    "Reference transaction was not confirmed. Git may still be running. Check the references before retrying.".into()
                ));
            }
        } else if stop {
            break Err(Error::Cancelled);
        }
        if exited.is_none() {
            match child.try_wait() {
                Ok(status) => exited = status.map(|status| (status, Instant::now())),
                Err(err) => {
                    log.not_started(&err.to_string());
                    return Err(Error::GitNotFound(err.to_string()));
                }
            }
        }
        match exited {
            Some(_) if open == 0 => break Ok(None),
            None if !matches!(keep, Keep::Dialogue(_))
                && command.quiet_limit.is_some_and(|limit| heard.elapsed() >= limit) =>
            {
                break Ok(Some(quiet_note(command.quiet_limit.unwrap_or_default())));
            }
            _ => {}
        }
        // Both pipes closed a moment before it exits.
        if open == 0 {
            std::thread::sleep(Duration::from_millis(1));
            continue;
        }
        // After exit a hook's background job may hold a pipe open. Drain queued messages
        // before deciding it is idle, including errors and EOF already waiting for us.
        let past_exit = exited.is_some_and(|(_, at)| at.elapsed() >= AFTER_EXIT);
        let need_end = command.require_eof || matches!(keep, Keep::Stream(_) | Keep::Dialogue(_));
        let wait = if past_exit && (!need_end || heard.elapsed() >= AFTER_EXIT) {
            Duration::ZERO
        } else {
            Duration::from_millis(20)
        };
        match receive.recv_timeout(wait) {
            Ok(Piece::Out(bytes)) => {
                if let Keep::Dialogue(consume) = &mut keep {
                    if consume(Dialogue::Output(&bytes)) {
                        finishing.get_or_insert_with(Instant::now);
                    }
                    heard = Instant::now();
                    continue;
                }
                if let Keep::Stream(consume) = &mut keep {
                    if let Err(error) = consume(&bytes) {
                        break Err(error);
                    }
                    heard = Instant::now();
                    continue;
                }
                heard = Instant::now();
                if append_output(&mut stdout, &bytes, &keep) {
                    cut = true;
                    break Ok(None);
                }
                if let Keep::All(max) = keep
                    && stdout.len() > max
                {
                    stdout.clear();
                    break Ok(Some(format!("it printed more than {} MB", max.div_ceil(1024 * 1024))));
                }
            }
            Ok(Piece::Err(bytes)) => {
                // A noisy hook is not progress in the update-ref protocol.
                if !matches!(keep, Keep::Dialogue(_)) {
                    heard = Instant::now();
                }
                stderr.push(&bytes);
            }
            Ok(Piece::ReadFailed { stderr, kind }) if command.require_eof => {
                let pipe = if stderr { "stderr" } else { "stdout" };
                break Err(Error::Git(format!("could not read Git {pipe} ({kind:?})")));
            }
            Ok(Piece::Closed { stderr } | Piece::ReadFailed { stderr, .. }) => {
                if !stderr && let Keep::Dialogue(consume) = &mut keep {
                    consume(Dialogue::End);
                    finishing.get_or_insert_with(Instant::now);
                }
                open -= 1;
            }
            Err(mpsc::RecvTimeoutError::Timeout) if wait.is_zero() => {
                break Ok(need_end.then(|| "its output did not close".into()));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) if command.require_eof => {
                break Err(Error::Git("Git output channel disconnected".into()));
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => open = 0,
        }
    };
    let gave_up = match gave_up {
        Ok(why) => why,
        Err(error) => {
            if matches!(keep, Keep::Dialogue(_)) {
                log.done(None, &stdout, error.to_string().as_bytes());
                return Err(error);
            }
            if exited.is_none() {
                kill_tree(child);
                let _ = child.wait();
            }
            if matches!(error, Error::Cancelled) {
                let output = log.output();
                log.stopped(output);
            } else {
                log.done(None, &stdout, &stderr.finish());
            }
            return Err(error);
        }
    };
    let stderr = stderr.finish();
    // Once waited for, its id may go to another process: only a running command is stopped.
    let status = match exited {
        Some((status, _)) => status,
        None => {
            if gave_up.is_some() || cut {
                kill_tree(child);
            }
            match child.wait() {
                Ok(status) => status,
                Err(err) => {
                    log.not_started(&err.to_string());
                    return Err(Error::GitNotFound(err.to_string()));
                }
            }
        }
    };
    if let Some(why) = gave_up {
        return Err(gave_up_on(command, log, status.code(), &stdout, stderr, &why));
    }
    // Only bounded reads can still be stopped after Git exits. A write may have committed.
    if let (Keep::First(_), Some(cancel)) = (keep, cancel) {
        log.done_cancellable(status.code(), &stdout, &stderr, || cancel.load(Ordering::Relaxed))?;
    } else {
        log.done(status.code(), &stdout, &stderr);
    }
    Ok(Waited {
        status,
        stdout,
        stderr,
        cut,
    })
}

/// A pipe sends exactly one terminal message unless the receiver has stopped.
fn pump(pipe: Option<impl Read + Send + 'static>, stderr: bool, send: mpsc::SyncSender<Piece>) {
    std::thread::spawn(move || {
        if let Some(mut pipe) = pipe {
            let mut buffer = vec![0u8; 64 * 1024];
            loop {
                let n = match pipe.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(n) => n,
                    Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(err) => {
                        let _ = send.send(Piece::ReadFailed {
                            stderr,
                            kind: err.kind(),
                        });
                        return;
                    }
                };
                let bytes = buffer[..n].to_vec();
                // Nobody reads any more: the command was stopped, or left this pipe open.
                if send
                    .send(if stderr { Piece::Err(bytes) } else { Piece::Out(bytes) })
                    .is_err()
                {
                    return;
                }
            }
            let _ = send.send(Piece::Closed { stderr });
        } else {
            let _ = send.send(Piece::ReadFailed {
                stderr,
                kind: std::io::ErrorKind::NotConnected,
            });
        }
    });
}

/// Why Oxbow stopped a command that printed nothing for `limit`, in its words.
fn quiet_note(limit: Duration) -> String {
    match limit.as_secs() {
        secs if secs >= 120 => format!("nothing came from it for {} minutes", secs / 60),
        secs => format!("nothing came from it for {secs} seconds"),
    }
}

/// The failure of `command`, stopped by Oxbow for `why`; `log` is told so.
fn gave_up_on(
    command: &GitCommand,
    log: console::Started,
    code: Option<i32>,
    stdout: &[u8],
    stderr: Vec<u8>,
    why: &str,
) -> Error {
    let mut said = decode(stderr);
    if said.trim().is_empty() {
        said = String::from_utf8_lossy(stdout).into_owned();
    }
    if !said.is_empty() && !said.ends_with('\n') {
        said.push('\n');
    }
    said.push_str(&format!("Oxbow stopped it: {why}."));
    log.done(code, stdout, said.as_bytes());
    command.failure(code, &[], said.as_bytes())
}

/// The end of what a command printed to standard error, at most `max` bytes from a line
/// start: what a remote prints there has no end of its own.
struct Tail {
    all: Vec<u8>,
    max: usize,
    cut: bool,
    in_key: bool,
}

impl Tail {
    fn new(max: usize) -> Self {
        Tail {
            all: Vec::new(),
            max,
            cut: false,
            in_key: false,
        }
    }

    fn push(&mut self, bytes: &[u8]) {
        self.all.extend_from_slice(bytes);
        // Dropped in large steps, so a long output isn't moved for every piece.
        if self.all.len() > 2 * self.max {
            // Keep the key state even if the opening delimiter leaves the buffer.
            // If one line fills the whole tail, its delimiter may be split by the cut.
            let from = self.all.len() - self.max;
            let end = self.all[from..].iter().position(|&b| b == b'\n').map(|i| from + i + 1);
            self.in_key =
                end.is_none_or(|n| console::ends_in_key(&String::from_utf8_lossy(&self.all[..n]), self.in_key));
            self.all.drain(..end.unwrap_or(from));
            self.cut = true;
        }
    }

    /// All of it, or its last `max` bytes from a line start, saying so.
    fn finish(self) -> Vec<u8> {
        let Tail { all, max, cut, in_key } = self;
        if !cut && all.len() <= max {
            return all;
        }
        let from = all.len().saturating_sub(max);
        let start = if from == 0 {
            0
        } else {
            all[from..]
                .iter()
                .position(|&c| c == b'\n')
                .map_or(all.len(), |i| from + i + 1)
        };
        let mut kept = b"\xe2\x80\xa6 (earlier output cut)\n".to_vec();
        let mut rest = &all[start..];
        if console::ends_in_key(&String::from_utf8_lossy(&all[..start]), in_key) {
            kept.extend_from_slice(console::MASK.as_bytes());
            kept.push(b'\n');
            while !rest.is_empty() {
                let end = rest.iter().position(|&c| c == b'\n').map_or(rest.len(), |i| i + 1);
                let open = console::key_state(&String::from_utf8_lossy(&rest[..end]), true);
                rest = &rest[end..];
                if !open {
                    break;
                }
            }
        }
        kept.extend_from_slice(rest);
        kept
    }
}

/// A line of a command's output longer than this is cut; the rest of it is dropped.
const MAX_LINE_BYTES: usize = 16 * 1024;

/// Lines read but not yet handled, per command: a command that prints faster than its lines
/// are handled waits for them instead of filling memory.
const QUEUED_LINES: usize = 1024;

// Git writes progress to stderr. A CR at the end of a read might still be
// followed by LF, so offer a masked preview only while the next read blocks.
type ProgressPreview = Arc<std::sync::Mutex<Option<OutputLine>>>;

/// The output kept of a streamed command, per stream: past it, the oldest lines go.
const MAX_KEPT_BYTES: usize = 4 * 1024 * 1024;

/// Run `command` in `dir`, passing each line it prints to `on_line` as it comes. Setting
/// `cancel` stops the command; it then fails with [`Error::Cancelled`].
pub fn run_streaming_in(
    dir: &Path,
    command: &GitCommand,
    on_line: &mut dyn FnMut(OutputLine),
    cancel: &AtomicBool,
) -> Result<CommandOutput> {
    if cancel.load(Ordering::Relaxed) {
        return Err(Error::Cancelled);
    }
    if let Some(path) = &command.stdout_file {
        let log = console::started(dir, &command.display());
        let (mut child, log) = start(command_in(dir, command), false, log)?;
        let out = wait_for(
            &mut child,
            command,
            log,
            None,
            Some(cancel),
            Keep::All(MAX_OUTPUT_BYTES),
        )?;
        if !out.status.success() {
            return Err(command.failure(out.status.code(), &[], &out.stderr));
        }
        save_stdout(dir, path, &out.stdout, Some(cancel))?;
        return Ok(CommandOutput::default());
    }
    let log = console::started(dir, &command.display());
    let (mut child, log) = start(command_in(dir, command), false, log)?;
    let (send, receive) = mpsc::sync_channel(QUEUED_LINES);
    // What the Console shows: the lines in the order they came, without progress.
    let mut logged = log.output();
    let mut published = Instant::now() - Duration::from_millis(100);
    let mut dirty = false;
    let preview = command.progress.then(ProgressPreview::default);
    read_lines(child.stdout.take().expect("stdout is piped"), false, send.clone(), None);
    read_lines(
        child.stderr.take().expect("stderr is piped"),
        true,
        send,
        preview.clone(),
    );
    let mut output = CommandOutput::default();
    let mut heard = Instant::now();
    let mut exited: Option<(std::process::ExitStatus, Instant)> = None;
    // When both pipes closed. That doesn't mean it is done: it may have sent its output
    // elsewhere and go on, and Stop still stops it.
    let mut closed: Option<Instant> = None;
    let status = loop {
        // Before each line: a command that prints without a pause still stops at once.
        if cancel.load(Ordering::Relaxed) {
            if exited.is_none() {
                // Commit --only holds index.lock during hooks. Give Git a chance to
                // remove its own lock before forcibly stopping the whole group.
                #[cfg(unix)]
                if command.program.is_none()
                    && command.subcommand() == Some("commit")
                    && let Ok(pid) = i32::try_from(child.id())
                {
                    // SAFETY: the child owns the process group and has not been reaped.
                    unsafe { libc::kill(-pid, libc::SIGTERM) };
                    std::thread::sleep(Duration::from_millis(100));
                }
                kill_tree(&mut child);
                let _ = child.wait();
            }
            log.stopped(logged);
            return Err(Error::Cancelled);
        }
        let next = if let Some(at) = closed {
            // Most often it exits a moment after closing them: look often at first, so each
            // git command doesn't take 20 ms more; one that went on working, less often.
            let pause = if at.elapsed() < Duration::from_millis(50) {
                1
            } else {
                20
            };
            std::thread::sleep(Duration::from_millis(pause));
            Err(mpsc::RecvTimeoutError::Timeout)
        } else {
            receive.recv_timeout(Duration::from_millis(50))
        };
        if matches!(next, Err(mpsc::RecvTimeoutError::Timeout))
            && let Some(line) = preview.as_ref().and_then(|p| p.lock().unwrap().take())
        {
            heard = Instant::now();
            on_line(line);
        }
        match next {
            Ok((mut line, cut)) => {
                heard = Instant::now();
                // A prefix can be too short to match the secret that straddled the limit.
                if cut {
                    line.text = console::MASK.to_owned();
                }
                if !line.progress {
                    let all = if line.stderr {
                        &mut output.stderr
                    } else {
                        &mut output.stdout
                    };
                    all.push_str(&line.text);
                    all.push('\n');
                    keep_tail(all, MAX_KEPT_BYTES);
                    logged.push_diagnostic(console::Line {
                        text: line.text.clone(),
                        stderr: line.stderr,
                    });
                    dirty = true;
                }
                on_line(line);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => match exited {
                // Exited, but something it left running holds its output: what came is all.
                Some((status, at)) if closed.is_some() || at.elapsed() >= AFTER_EXIT => break status,
                Some(_) => {}
                None => match child.try_wait() {
                    Ok(Some(status)) if closed.is_some() => break status,
                    Ok(Some(status)) => exited = Some((status, Instant::now())),
                    Ok(None) if command.quiet_limit.is_some_and(|limit| heard.elapsed() >= limit) => {
                        kill_tree(&mut child);
                        let code = child.wait().ok().and_then(|status| status.code());
                        let why = quiet_note(command.quiet_limit.unwrap_or_default());
                        let said = if output.stderr.trim().is_empty() {
                            output.stdout
                        } else {
                            output.stderr
                        };
                        let note = format!("Oxbow stopped it: {why}.");
                        logged.push(&note, true);
                        log.done_lines(code, logged);
                        return Err(Error::Command {
                            command: console::mask(&command.display()),
                            code,
                            output: format!("{said}{note}"),
                        });
                    }
                    Ok(None) => {}
                    Err(err) => {
                        log.not_started(&err.to_string());
                        return Err(Error::GitNotFound(err.to_string()));
                    }
                },
            },
            Err(mpsc::RecvTimeoutError::Disconnected) => match exited {
                Some((status, _)) => break status,
                None => closed = Some(Instant::now()),
            },
        }
        if dirty && published.elapsed() >= Duration::from_millis(100) {
            log.update(&logged);
            published = Instant::now();
            dirty = false;
        }
    };
    log.done_lines(status.code(), logged);
    if status.success() {
        Ok(output)
    } else {
        Err(Error::Command {
            command: console::mask(&command.display()),
            code: status.code(),
            output: if output.stderr.trim().is_empty() {
                output.stdout
            } else {
                output.stderr
            },
        })
    }
}

/// Drop whole lines from the start of `text` until it is at most `max` bytes, saying so once.
fn keep_tail(text: &mut String, max: usize) {
    const CUT: &str = "… (earlier output cut)\n";
    if text.len() <= max {
        return;
    }
    let mut from = (text.len() + CUT.len()).saturating_sub(max).min(text.len());
    while !text.is_char_boundary(from) {
        from += 1;
    }
    let start = text[from..].find('\n').map_or(text.len(), |i| from + i + 1);
    text.replace_range(..start, CUT);
}

/// Each pipe tracks its own private keys. Only complete lines can be masked reliably.
fn read_lines(
    mut pipe: impl Read + Send + 'static,
    stderr: bool,
    send: mpsc::SyncSender<(OutputLine, bool)>,
    preview: Option<ProgressPreview>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut pending: Vec<u8> = Vec::new();
        let mut cut = false;
        let mut in_key = false;
        let mut cr = false;
        let mut buffer = [0u8; 4096];
        let emit = |bytes: &[u8], cut: bool, progress: bool, in_key: &mut bool, defer: bool| {
            let raw = String::from_utf8_lossy(bytes);
            let text = if cut {
                *in_key = console::key_state(&raw, *in_key);
                String::new()
            } else {
                let raw = raw.trim_end();
                if raw.is_empty() {
                    return None;
                }
                console::diagnostic_line(raw, stderr, in_key).text
            };
            if cut || !text.is_empty() {
                let line = OutputLine { text, stderr, progress };
                if defer && let Some(slot) = &preview {
                    *slot.lock().unwrap() = Some(line.clone());
                    return Some(line);
                }
                let _ = send.send((line, cut));
            }
            None
        };
        let mut waiting: Option<OutputLine> = None;
        loop {
            let read = pipe.read(&mut buffer);
            if matches!(&read, Err(e) if e.kind() == std::io::ErrorKind::Interrupted) {
                continue;
            }
            let mut start = 0;
            if let Some(mut line) = waiting.take() {
                let unseen = preview.as_ref().unwrap().lock().unwrap().take().is_some();
                if matches!(read, Ok(n) if n > 0) && buffer[0] == b'\n' {
                    line.progress = false;
                    start = 1;
                }
                if unseen || !line.progress {
                    let _ = send.send((line, false));
                }
            }
            let n = match read {
                Ok(0) => break,
                Err(_) => {
                    cut = true;
                    break;
                }
                Ok(n) => n,
            };
            for &byte in &buffer[start..n] {
                // A CR can be the last byte in a read. Wait for LF before deciding
                // whether this is a Windows newline or a progress update.
                if cr || byte == b'\n' {
                    emit(&pending, cut, byte != b'\n', &mut in_key, false);
                    pending.clear();
                    cut = false;
                }
                cr = byte == b'\r';
                if !cr && byte != b'\n' {
                    if pending.len() == MAX_LINE_BYTES {
                        cut = true;
                        in_key = console::key_state(&String::from_utf8_lossy(&pending), in_key);
                        // Keep enough overlap for a PEM delimiter crossing the boundary.
                        pending.drain(..MAX_LINE_BYTES - 128);
                    }
                    pending.push(byte);
                }
            }
            if cr && !cut && preview.is_some() {
                waiting = emit(&pending, false, true, &mut in_key, true);
                pending.clear();
                cr = false;
            }
        }
        emit(&pending, cut, cr, &mut in_key, false);
    })
}

/// `path` as a pathspec that names just that file. git reads `*`, `?`, `[` and a leading `:`
/// in a pathspec as a pattern, so `a*.txt` alone would also pick `another.txt`; such paths get
/// the `:(literal)` prefix. Paths without them stay as they are, to keep the shown commands plain.
pub fn literal(path: &str) -> String {
    if path.starts_with(':') || path.contains(['*', '?', '[', '\\']) {
        format!(":(literal){path}")
    } else {
        path.to_owned()
    }
}

/// Whether `text` is a full object id (SHA-1 or SHA-256), as git prints it: an id read back
/// from git's output that is anything else came from a commit message, not from git.
pub(crate) fn is_oid(text: &str) -> bool {
    matches!(text.len(), 40 | 64) && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Quote an argument for display the way a POSIX shell would need it.
pub(crate) fn shell_quote(arg: &str) -> String {
    let plain = !arg.is_empty() && arg.chars().all(|c| c.is_alphanumeric() || "-_./:=@+,%^~{}".contains(c));
    if plain { arg.to_owned() } else { shell_literal(arg) }
}

/// Quote a literal word for use in a POSIX shell script.
pub(crate) fn shell_literal(arg: &str) -> String {
    format!("'{}'", arg.replace('\'', r"'\''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn appimage_paths_are_removed_without_losing_user_library_paths() {
        use std::ffi::OsStr;

        let app_dir = Path::new("/tmp/.mount_Oxbow");
        let bundled = "/tmp/.mount_Oxbow/usr/lib/:/tmp/.mount_Oxbow/lib/x86_64-linux-gnu/";
        let user = "/opt/custom libs:/tmp/.mount_Oxbow-other/lib";
        assert_eq!(
            system_library_path(app_dir, OsStr::new(&format!(":{bundled}::{user}:"))),
            user
        );
        for value in [format!("{bundled}::"), format!(":{bundled}:")] {
            assert!(system_library_path(app_dir, OsStr::new(&value)).is_empty());
        }
        assert_eq!(
            system_library_path(
                app_dir,
                OsStr::new(";/opt/custom libs;:/tmp/.mount_Oxbow/usr/lib;;/usr/local/lib:")
            ),
            "/opt/custom libs:/usr/local/lib"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn appimage_commands_use_the_sanitized_library_environment() {
        const CHILD: &str = "OXBOW_TEST_APPIMAGE_ENV";
        const USER_LIB: &str = "/opt/oxbow-user-test";
        if let Ok(case) = std::env::var(CHILD) {
            let mut command = Command::new("git");
            use_system_libraries(&mut command);
            let (_, path) = command.get_envs().find(|(key, _)| *key == "LD_LIBRARY_PATH").unwrap();
            let expected = (case == "keep").then(|| std::ffi::OsStr::new(USER_LIB));
            assert_eq!(path, expected);
            return;
        }

        for (case, path) in [
            ("keep", format!("/tmp/.mount_Oxbow/usr/lib;:{USER_LIB};")),
            ("remove", ";/tmp/.mount_Oxbow/usr/lib::".to_owned()),
        ] {
            let output = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "cli::tests::appimage_commands_use_the_sanitized_library_environment",
                ])
                .env(CHILD, case)
                .env("APPDIR", "/tmp/.mount_Oxbow")
                .env("LD_LIBRARY_PATH", path)
                .output()
                .unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stdout));
        }
    }

    #[test]
    fn parallel_reads_share_cancellation_and_record_both_commands_once() {
        let cancel = Arc::new(AtomicBool::new(false));
        let barrier = std::sync::Barrier::new(2);
        let read = |name| {
            let _command = command_in(Path::new("."), &GitCommand::new([name]));
            barrier.wait();
            check_stop()
        };
        let ((left, right), commands) = recording(|| {
            stoppable(&cancel, || {
                parallel_reads(
                    || {
                        cancel.store(true, Ordering::Relaxed);
                        read("for-each-ref")
                    },
                    || read("status"),
                )
            })
        });
        assert!(matches!(left, Err(Error::Cancelled)));
        assert!(matches!(right, Err(Error::Cancelled)));
        assert_eq!(commands, ["git for-each-ref", "git status"]);
        assert!(current_stop().is_none());
    }

    #[test]
    fn panicking_reads_restore_recordings_and_keep_private_helper_commands() {
        use std::panic::{catch_unwind, panic_any};
        let dir = private_temp_folder("oxbow-parallel-").unwrap();
        for worker_panics in [false, true] {
            let seen = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
            let output = seen.clone();
            let cancel = Arc::new(AtomicBool::new(false));
            let here = || {
                if !worker_panics {
                    panic_any(17u32)
                }
            };
            let other = || {
                let result = run_in(dir.path(), &GitCommand::new(["--version"]), None).unwrap();
                assert!(!result.stdout.is_empty());
                if worker_panics {
                    panic_any(23u32)
                }
            };
            let read = || stoppable(&cancel, || recording(|| parallel_reads(here, other)));
            let (panic, commands) = console::observe(
                move |entry| output.borrow_mut().extend(entry.commands.clone()),
                || console::without_output(|| recording(|| catch_unwind(read))),
            );
            assert_eq!(
                panic.unwrap_err().downcast_ref::<u32>(),
                Some(if worker_panics { &23 } else { &17 })
            );
            assert_eq!(commands, ["git --version"]);
            let seen = seen.borrow();
            assert_eq!(seen.len(), 1);
            assert_eq!(seen[0].output.len(), 1);
            assert!(seen[0].output[0].text.contains("lines not kept"));
            assert!(RAN.with(|ran| ran.borrow().is_none()));
            assert!(current_stop().is_none());
        }
    }

    #[test]
    fn shell_literals_quote_even_words_without_spaces() {
        assert_eq!(shell_literal("/repo/{a,b}/hooks"), "'/repo/{a,b}/hooks'");
        assert_eq!(shell_literal("~owner"), "'~owner'");
        assert_eq!(shell_literal("owner's"), r#"'owner'\''s'"#);
    }

    #[test]
    fn streaming_records_only_trim_line_endings() {
        let dir = private_temp_folder("oxbow-records-").unwrap();
        run_in(dir.path(), &GitCommand::new(["init", "-q"]), None).unwrap();
        let id = run_in(
            dir.path(),
            &GitCommand::new(["hash-object", "-w", "--stdin"]),
            Some(b"first   \r\nsecond\t\nlast \r"),
        )
        .unwrap()
        .stdout;
        let mut lines = Vec::new();
        Repo::open(dir.path())
            .unwrap()
            .read_records(&GitCommand::new(["cat-file", "blob", id.trim()]), None, |line| {
                lines.push(line.to_owned())
            })
            .unwrap();
        assert_eq!(lines, ["first   ", "second\t", "last "]);
    }

    #[test]
    fn raw_output_keeps_binary_bytes_and_never_replaces_a_file_on_failure_or_stop() {
        let dir = private_temp_folder("oxbow-raw-output-").unwrap();
        run_in(dir.path(), &GitCommand::new(["init", "-q"]), None).unwrap();
        let bytes = b"\xff\0\r\n$Id$\nno final newline";
        let id = run_in(
            dir.path(),
            &GitCommand::new(["hash-object", "-w", "--stdin"]),
            Some(bytes),
        )
        .unwrap()
        .stdout;
        let path = "file's bytes.bin";
        let cmd = GitCommand::new(["cat-file", "blob", id.trim()]).write_to(path);
        assert!(cmd.display().contains(" > 'file"));
        run_in(dir.path(), &cmd, None).unwrap();
        assert_eq!(std::fs::read(dir.path().join(path)).unwrap(), bytes);
        std::fs::write(dir.path().join(path), "keep").unwrap();
        assert!(run_streaming_in(dir.path(), &cmd, &mut |_| {}, &AtomicBool::new(true)).is_err());
        assert_eq!(std::fs::read(dir.path().join(path)).unwrap(), b"keep");
        let bad = GitCommand::new(["cat-file", "blob", "missing"]).write_to(path);
        assert!(run_in(dir.path(), &bad, None).is_err());
        assert_eq!(std::fs::read(dir.path().join(path)).unwrap(), b"keep");
        std::fs::create_dir(dir.path().join("folder")).unwrap();
        assert!(run_in(dir.path(), &cmd.clone().write_to("folder"), None).is_err());
        assert!(dir.path().join("folder").is_dir());
        assert_eq!(
            std::fs::read_dir(dir.path())
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with(".oxbow-restore-"))
                .count(),
            0
        );
    }

    #[test]
    fn kept_output_loses_its_oldest_lines() {
        let mut text = "one\ntwo\nthree\nfour\n".to_owned();
        keep_tail(&mut text, 100);
        assert_eq!(text, "one\ntwo\nthree\nfour\n");
        let mut text = format!("{}\nlast line\n", "x".repeat(200));
        keep_tail(&mut text, 60);
        assert_eq!(text, "… (earlier output cut)\nlast line\n");
        assert!(text.len() <= 60);
    }

    #[test]
    fn endless_stderr_keeps_its_end() {
        let tail = |pieces: Vec<Vec<u8>>| {
            let mut tail = Tail::new(1000);
            for piece in pieces {
                tail.push(&piece);
            }
            tail.finish()
        };
        let key = format!(
            "-----BEGIN {} PRIVATE KEY-----\n{}-----END RSA PRIVATE KEY-----\nsafe\n",
            "RSA",
            "body-data\n".repeat(300)
        );
        let kept = String::from_utf8(tail(key.as_bytes().chunks(300).map(<[u8]>::to_vec).collect())).unwrap();
        assert!(!kept.contains("body-data") && kept.ends_with("safe\n"));
        let small = b"one\ntwo\n".to_vec();
        assert_eq!(tail(vec![small.clone()]), small);
        let lines = (0..10_000)
            .map(|i| format!("remote: line {i}\n").into_bytes())
            .collect();
        let kept = String::from_utf8(tail(lines)).unwrap();
        assert!(kept.starts_with("… (earlier output cut)\nremote: line "));
        assert!(kept.ends_with("remote: line 9999\n"));
        assert!(kept.len() <= 1000 + "… (earlier output cut)\n".len());
    }

    #[test]
    fn crlf_across_reads_is_not_progress() {
        for preview in [None, Some(ProgressPreview::default())] {
            let (send, receive) = mpsc::sync_channel(4);
            let data = format!("{}\r\nnext\rthird\r\nlast\r", "y".repeat(4095));
            read_lines(std::io::Cursor::new(data.into_bytes()), true, send, preview)
                .join()
                .unwrap();
            let lines: Vec<_> = receive.iter().map(|(line, _)| line.progress).collect();
            assert_eq!(lines, [false, true, false, true]);
        }
    }

    #[test]
    fn a_very_long_line_is_cut() {
        let (send, receive) = mpsc::sync_channel(4);
        let data = format!("{}\nnext\n", "y".repeat(MAX_LINE_BYTES * 3));
        read_lines(std::io::Cursor::new(data.into_bytes()), false, send, None)
            .join()
            .unwrap();
        let lines: Vec<_> = receive.iter().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].1 && !lines[1].1);
        assert!(lines[0].0.text.is_empty());
        assert_eq!(lines[1].0.text, "next");
    }

    #[cfg(unix)]
    #[test]
    fn git_progress_reaches_the_listener_while_the_writer_waits() {
        let dir = tempfile::tempdir().unwrap();
        let script = r#"
            printf 'receiving 40%%\r' >&2
            for i in $(seq 1 100); do
                if test -f seen; then printf 'done\r\n' >&2; exit 0; fi
                sleep 0.02
            done
            exit 1
        "#;
        let command = GitCommand::new(["-c", script]).program("sh").with_progress();
        let mut lines = Vec::new();
        let output = run_streaming_in(
            dir.path(),
            &command,
            &mut |line| {
                if line.progress && line.text == "receiving 40%" {
                    std::fs::write(dir.path().join("seen"), "").unwrap();
                }
                lines.push((line.text, line.progress));
            },
            &AtomicBool::new(false),
        )
        .unwrap();
        assert_eq!(lines, [("receiving 40%".to_owned(), true), ("done".to_owned(), false)]);
        assert_eq!(output.stderr, "done\n");
    }

    #[cfg(unix)]
    #[test]
    fn streaming_masks_cut_lines_before_events() {
        let token = concat!("ghp_", "0123456789abcdefABCDEF");
        let pem = concat!(
            "-----BEGIN ",
            "PRIVATE KEY-----\nbody-data\n-----END PRIVATE KEY-----\nsafe …\n"
        );
        let cut = format!("{}{token}", "x".repeat(MAX_LINE_BYTES - 11));
        let mut text = format!("{cut}\n{cut}\r{token}\r{token}\n{pem}");
        for offset in [MAX_LINE_BYTES - 11, MAX_LINE_BYTES * 3] {
            text.push_str(&"x".repeat(offset));
            text.push_str(pem);
        }
        for stderr in [false, true] {
            for main in [false, true] {
                for code in [0, 3] {
                    let dir = tempfile::tempdir().unwrap();
                    std::fs::create_dir(dir.path().join(".git")).unwrap();
                    std::fs::write(dir.path().join("input"), &text).unwrap();
                    let redirect = if stderr { " >&2" } else { "" };
                    let script = format!("cat input{redirect}; exit {code}");
                    let command = GitCommand::new(["-c", &script]).program("sh");
                    let mut lines = Vec::new();
                    let live = std::rc::Rc::new(std::cell::Cell::new(false));
                    let seen = live.clone();
                    let safe = |s: &str| !s.contains("ghp_012") && !s.contains("body-data");
                    let result = console::observe(
                        move |entry| {
                            for ran in &entry.commands {
                                assert!(ran.output.iter().all(|l| safe(&l.text)));
                                if ran.running && !ran.output.is_empty() {
                                    seen.set(true);
                                }
                            }
                        },
                        || {
                            console::scope(Some(dir.path()), console::EntryKind::Action, "Test", || {
                                let run = || {
                                    run_streaming_in(
                                        dir.path(),
                                        &command,
                                        &mut |line| lines.push(line),
                                        &AtomicBool::new(false),
                                    )
                                };
                                if main {
                                    console::main(run)
                                } else {
                                    console::role("check", run)
                                }
                            })
                        },
                    );
                    assert!(live.get());
                    assert!(lines.iter().all(|l| safe(&l.text) && l.stderr == stderr));
                    assert_eq!(lines[0].text, "••••••");
                    assert!(lines[1].progress && lines[2].progress);
                    assert_eq!(lines.last().unwrap().text, "safe …");
                    let log = std::fs::read_to_string(console::log_file(dir.path()).unwrap()).unwrap();
                    assert!(safe(&log) && log.contains("safe …"));
                    match result {
                        Ok(out) if code == 0 => assert!(safe(&out.stdout) && safe(&out.stderr)),
                        Err(Error::Command { output, .. }) if code != 0 => assert!(safe(&output)),
                        _ => panic!("unexpected command result"),
                    }
                }
            }
        }
    }

    // Both channels are supplied by the test. Wait for a successful exit before processing
    // them so the result cannot depend on which thread first noticed the child exiting.
    fn after_exit(receive: mpsc::Receiver<Piece>, strict: bool, stop: bool, keep: Keep<'_>) -> Result<Waited> {
        let dir = tempfile::tempdir().unwrap();
        let mut command = GitCommand::new(["--version"]);
        if strict {
            command = command.require_eof();
        }
        let log = console::started(dir.path(), &command.display());
        let (mut child, log) = start(command_in(dir.path(), &command), false, log).unwrap();
        assert!(child.wait().unwrap().success());
        receive_output(&mut child, &command, log, &receive, Some(&AtomicBool::new(stop)), keep)
    }

    #[test]
    fn read_and_consumer_errors_are_failures_not_stops() {
        for piece in [
            Piece::ReadFailed {
                stderr: false,
                kind: std::io::ErrorKind::BrokenPipe,
            },
            Piece::Out(vec![0]),
        ] {
            let dir = tempfile::tempdir().unwrap();
            std::fs::create_dir(dir.path().join(".git")).unwrap();
            let (send, receive) = mpsc::sync_channel(4);
            send.send(piece).unwrap();
            drop(send);
            let (result, reference) =
                console::scope_with_reference(Some(dir.path()), console::EntryKind::Action, "Read", || {
                    after_exit(
                        receive,
                        true,
                        false,
                        Keep::Stream(&mut |_| Err(Error::Git("consumer".into()))),
                    )
                });
            assert!(result.is_err());
            let entry = console::entries(Some(dir.path())).pop().unwrap();
            assert!(entry.failed && !entry.stopped);
            assert_eq!(reference.unwrap().id, entry.id);
        }
    }

    #[cfg(unix)]
    #[test]
    fn non_streaming_failures_hide_private_key_bodies_and_arguments() {
        let dir = tempfile::tempdir().unwrap();
        let key = concat!(
            "-----BEGIN ",
            "SSH2 PRIVATE KEY-----\r\nbody-data\r\n-----END SSH2 PRIVATE KEY-----\r\nsafe\n"
        );
        std::fs::write(dir.path().join("input"), key).unwrap();
        let token = concat!("ghp_", "0123456789abcdefABCDEF");
        let command = GitCommand::new(["-c", "cat input >&2; exit 1", token]).program("sh");
        for err in [
            run_in(dir.path(), &command, None).unwrap_err(),
            run_cancellable_in(dir.path(), &command, &AtomicBool::new(false)).unwrap_err(),
            run_streaming_in(
                dir.path(),
                &command.clone().write_to("out"),
                &mut |_| {},
                &AtomicBool::new(false),
            )
            .unwrap_err(),
        ] {
            let Error::Command { command, output, .. } = err else {
                panic!("{err}")
            };
            assert!(!command.contains(token));
            assert!(!output.contains("body-data") && output.contains("safe"));
        }
    }

    #[test]
    fn scan_requires_clean_eof() {
        struct Pipe {
            bytes: std::io::Cursor<Vec<u8>>,
            interrupt: bool,
            fail: bool,
        }
        impl Read for Pipe {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if std::mem::take(&mut self.interrupt) {
                    return Err(std::io::ErrorKind::Interrupted.into());
                }
                let n = self.bytes.read(buf)?;
                if n == 0 && self.fail {
                    return Err(std::io::Error::other("sensitive diagnostic"));
                }
                Ok(n)
            }
        }
        let pumps = |patch: &str, fail: Option<bool>| {
            let (send, receive) = mpsc::sync_channel(16);
            for stderr in [false, true] {
                let data = if stderr { "ordinary stderr" } else { patch };
                let pipe = Pipe {
                    bytes: std::io::Cursor::new(data.as_bytes().to_vec()),
                    interrupt: true,
                    fail: Some(stderr) == fail,
                };
                // In the stderr failure case, the entire patch must already be in the queue.
                let (writer, pieces) = mpsc::sync_channel(4);
                pump(Some(pipe), stderr, writer);
                for piece in pieces {
                    send.send(piece).unwrap();
                }
            }
            receive
        };
        let changes = |count| {
            format!(
                "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -0,0 +1,{count} @@\n{}",
                "+password=testing123\n".repeat(count)
            )
        };
        for patch in ["diff --gi".to_string(), changes(1), changes(51)] {
            for stderr in [false, true] {
                for stream in [false, true] {
                    let mut consume = |_: &[u8]| Ok(());
                    let keep = if stream {
                        Keep::Stream(&mut consume)
                    } else {
                        Keep::All(MAX_OUTPUT_BYTES)
                    };
                    let Err(Error::Git(reason)) = after_exit(pumps(&patch, Some(stderr)), true, false, keep) else {
                        panic!("exit 0 with a broken pipe must fail");
                    };
                    assert!(reason.contains(if stderr { "stderr" } else { "stdout" }));
                    assert!(!reason.contains("sensitive"));
                }
            }
        }
        for (strict, failure) in [(true, None), (false, Some(false)), (false, Some(true))] {
            let out = after_exit(
                pumps("no final LF", failure),
                strict,
                false,
                Keep::All(MAX_OUTPUT_BYTES),
            )
            .unwrap();
            assert_eq!(out.stdout, b"no final LF");
            assert_eq!(out.stderr, b"ordinary stderr");
        }
        for stop in [false, true] {
            let (send, receive) = mpsc::sync_channel(16);
            send.send(Piece::Closed { stderr: false }).unwrap();
            drop(send);
            let result = after_exit(receive, true, stop, Keep::All(MAX_OUTPUT_BYTES));
            if stop {
                assert!(matches!(result, Err(Error::Cancelled)));
            } else {
                assert!(matches!(result, Err(Error::Git(_))));
            }
        }

        #[cfg(unix)]
        {
            let dir = tempfile::tempdir().unwrap();
            let command = GitCommand::new(["30"]).program("sleep").require_eof();
            let log = console::started(dir.path(), &command.display());
            let (mut child, log) = start(command_in(dir.path(), &command), false, log).unwrap();
            let result = receive_output(
                &mut child,
                &command,
                log,
                &pumps("patch", Some(false)),
                None,
                Keep::All(MAX_OUTPUT_BYTES),
            );
            assert!(matches!(result, Err(Error::Git(_))));
            assert!(child.try_wait().unwrap().is_some_and(|s| !s.success()));
        }
    }

    #[test]
    fn slow_consumer_does_not_time_out() {
        for (more, fail) in [(false, false), (true, false), (true, true)] {
            let (send, receive) = mpsc::sync_channel(16);
            send.send(Piece::Out(b"patch".to_vec())).unwrap();
            if more {
                send.send(Piece::Out(b" end".to_vec())).unwrap();
            }
            send.send(Piece::Closed { stderr: false }).unwrap();
            send.send(if fail {
                Piece::ReadFailed {
                    stderr: true,
                    kind: std::io::ErrorKind::Other,
                }
            } else {
                Piece::Closed { stderr: true }
            })
            .unwrap();
            let mut bytes = Vec::new();
            let mut consume = |chunk: &[u8]| {
                if bytes.is_empty() {
                    std::thread::sleep(AFTER_EXIT + Duration::from_millis(20));
                }
                bytes.extend_from_slice(chunk);
                Ok(())
            };
            let result = after_exit(receive, true, false, Keep::Stream(&mut consume));
            if fail {
                assert!(matches!(result, Err(Error::Git(_))));
            } else {
                result.unwrap();
            }
            assert_eq!(bytes, if more { b"patch end".as_slice() } else { b"patch" });
        }
        for stream in [false, true] {
            let (_send, receive) = mpsc::sync_channel(16);
            let mut consume = |_: &[u8]| Ok(());
            let keep = if stream {
                Keep::Stream(&mut consume)
            } else {
                Keep::All(MAX_OUTPUT_BYTES)
            };
            let result = after_exit(receive, true, false, keep);
            assert!(
                matches!(result, Err(Error::Command { output, .. }) if output.contains("its output did not close"))
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn stop_stops_a_command_that_prints_without_a_pause() {
        let dir = tempfile::tempdir().unwrap();
        let cancel = AtomicBool::new(false);
        let mut lines = 0;
        let started = std::time::Instant::now();
        // `yes` prints for ever, faster than the lines are taken: there is always one waiting.
        let result = run_streaming_in(
            dir.path(),
            &GitCommand::new(["y"]).program("yes"),
            &mut |_| {
                lines += 1;
                if lines == 200 {
                    cancel.store(true, Ordering::Relaxed);
                }
                std::thread::sleep(Duration::from_micros(200));
            },
            &cancel,
        );
        assert!(matches!(result, Err(Error::Cancelled)), "{result:?}");
        assert!(lines < 300, "{lines} lines after Stop");
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[cfg(unix)]
    #[test]
    fn stop_stops_what_the_command_started_too() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        // Like a hook or ssh that git starts: a process of its own under the command.
        let script = format!("sleep 30 & echo $! > '{}'; wait", pid_file.display());
        let cancel = std::sync::Arc::new(AtomicBool::new(false));
        let stop = cancel.clone();
        let file = pid_file.clone();
        let later = std::thread::spawn(move || {
            while !file.exists() {
                std::thread::sleep(Duration::from_millis(10));
            }
            stop.store(true, Ordering::Relaxed);
        });
        let result = run_cancellable_in(dir.path(), &GitCommand::new(["-c", &script]).program("sh"), &cancel);
        later.join().unwrap();
        assert!(matches!(result, Err(Error::Cancelled)), "{result:?}");
        let pid = std::fs::read_to_string(&pid_file).unwrap();
        let alive = || {
            std::process::Command::new("kill")
                .args(["-0", pid.trim()])
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
        };
        let started = std::time::Instant::now();
        while alive() && started.elapsed() < Duration::from_secs(5) {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!alive(), "sleep {} still runs", pid.trim());
    }

    #[cfg(unix)]
    #[test]
    fn output_past_the_limit_is_cut_and_the_command_stopped() {
        let dir = tempfile::tempdir().unwrap();
        std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(dir.path())
            .status()
            .unwrap();
        let repo = Repo::open(dir.path()).unwrap();
        // `yes` would print for ever.
        let never = AtomicBool::new(false);
        let out = repo
            .spawn_cancellable_within(&GitCommand::new(["y"]).program("yes"), 1000, &never)
            .unwrap();
        assert!(out.cut && !out.success);
        assert_eq!(out.stdout.len(), 1000);
        let out = repo
            .spawn_cancellable_within(&GitCommand::new(["--version"]), 1000, &never)
            .unwrap();
        assert!(!out.cut && out.success);
        assert!(out.stdout.starts_with(b"git version"));
    }

    #[cfg(unix)]
    #[test]
    fn stop_queues_abort_before_prepare_without_waiting_for_git() {
        let dir = tempfile::tempdir().unwrap();
        let cmd = GitCommand::new([
            "-c",
            "read request; read decision; echo $decision > received; sleep 1.2",
        ])
        .program("sh")
        .quiet_limit(Duration::from_secs(10));
        let now = Instant::now();
        let result = transaction(dir.path(), &cmd, "start\n", &AtomicBool::new(true), |_, _| {
            panic!("unexpected reply")
        });
        let elapsed = now.elapsed();
        assert!(elapsed < Duration::from_secs(1), "{elapsed:?}");
        assert_eq!(std::fs::read_to_string(dir.path().join("received")).unwrap(), "abort\n");
        assert!(matches!(result,Err(Error::Git(message)) if message.contains("not confirmed")));
    }

    #[cfg(unix)]
    #[test]
    fn silent_reference_transaction_returns_before_the_child_or_writer_finishes() {
        for (phase, stop) in [
            ("prepare", false),
            ("commit", false),
            ("blocked input", false),
            ("prepare", true),
            ("commit", true),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let script = r#"
wait_for_release() {
    i=0
    while ! test -f resume && test $i -lt 100; do sleep 0.02; i=$((i+1)); done
    test -f resume || touch expired
}
if test "$0" = 'blocked input'; then wait_for_release; fi
read request
if test "$0" = prepare; then wait_for_release; fi
echo prepared
read decision
if test "$0" = commit; then wait_for_release; fi
echo "$decision" > received
echo ok
touch done
"#;
            let cmd = GitCommand::new(["-c", script, phase])
                .program("sh")
                .quiet_limit(Duration::from_millis(300));
            let request = if phase == "blocked input" {
                "x".repeat(512 * 1024) + "\n"
            } else {
                "start\n".into()
            };
            let now = Instant::now();
            let cancel = AtomicBool::new(stop && phase == "prepare");
            let result = transaction(dir.path(), &cmd, &request, &cancel, |_, _| {
                cancel.store(stop, Ordering::Release);
                Ok(Some(b"commit\n"))
            });
            std::fs::write(dir.path().join("resume"), "").unwrap();
            assert!(
                now.elapsed() < Duration::from_secs(2),
                "{phase}, stop={stop}: {result:?}"
            );
            assert!(
                matches!(&result, Err(Error::Git(message)) if message.contains("not confirmed")),
                "{phase}: {result:?}"
            );
            while !dir.path().join("done").exists() {
                assert!(now.elapsed() < Duration::from_secs(5), "child never finished {phase}");
                std::thread::sleep(Duration::from_millis(10));
            }
            assert!(!dir.path().join("expired").exists());
            let expected = if phase == "commit" { "commit\n" } else { "abort\n" };
            assert_eq!(std::fs::read_to_string(dir.path().join("received")).unwrap(), expected);
        }
    }

    #[cfg(unix)]
    #[test]
    fn malformed_or_truncated_transaction_replies_close_stdin_with_abort() {
        for response in ["printf malformed", "exec 1>&-"] {
            let dir = tempfile::tempdir().unwrap();
            let script = format!("read request; {response}; read decision; echo $decision > received; cat >/dev/null");
            let cmd = GitCommand::new(["-c", &script]).program("sh");
            let result = transaction(dir.path(), &cmd, "start\n", &AtomicBool::new(false), |_, _| {
                Err(Error::Git("Bad reply".into()))
            });
            assert_eq!(std::fs::read_to_string(dir.path().join("received")).unwrap(), "abort\n");
            assert!(result.is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_bounded_read_waits_for_a_command_that_closes_its_output_early() {
        let dir = tempfile::tempdir().unwrap();
        std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(dir.path())
            .status()
            .unwrap();
        let repo = Repo::open(dir.path()).unwrap();
        let never = AtomicBool::new(false);
        let sh = |script: &str| GitCommand::new(["-c", script]).program("sh");
        // Prints its output, closes it, and exits a moment later.
        let early = sh("printf 0123456789abcdef; exec 1>&-; sleep 0.2; exit 0");
        for max in [100, 16] {
            let out = repo.spawn_cancellable_within(&early, max, &never).unwrap();
            assert!(out.success && !out.cut, "max {max}");
            assert_eq!(out.stdout, b"0123456789abcdef");
        }
        let out = repo.spawn_cancellable_within(&early, 15, &never).unwrap();
        assert!(out.cut && !out.success);
        assert_eq!(out.stdout, b"0123456789abcde");
        // A command that fails is not taken for one cut short.
        let out = repo
            .spawn_cancellable_within(&sh("printf x; exit 3"), 100, &never)
            .unwrap();
        assert!(!out.success && !out.cut && out.code == Some(3));
        // Stopped while it still prints.
        let cancel = std::sync::Arc::new(AtomicBool::new(false));
        let stop = cancel.clone();
        let later = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            stop.store(true, Ordering::Relaxed);
        });
        let started = std::time::Instant::now();
        let out = repo.spawn_cancellable_within(&sh("printf x; sleep 5"), 100, &cancel);
        later.join().unwrap();
        assert!(matches!(out, Err(Error::Cancelled)));
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[cfg(unix)]
    #[test]
    fn a_command_quiet_for_too_long_is_stopped() {
        let dir = tempfile::tempdir().unwrap();
        let sh = |script: &str| {
            GitCommand::new(["-c", script])
                .program("sh")
                .quiet_limit(Duration::from_millis(400))
        };
        let started = Instant::now();
        let result = run_in(dir.path(), &sh("echo working >&2; sleep 30"), None);
        let Err(Error::Command { output, .. }) = result else {
            panic!("{result:?}");
        };
        assert_eq!(output, "working\nOxbow stopped it: nothing came from it for 0 seconds.");
        assert!(started.elapsed() < Duration::from_secs(5));
        let never = AtomicBool::new(false);
        let result = run_streaming_in(dir.path(), &sh("sleep 30"), &mut |_| {}, &never);
        assert!(matches!(result, Err(Error::Command { code: None, .. })), "{result:?}");
        assert!(started.elapsed() < Duration::from_secs(10));
        // Slow, but printing all along.
        let busy = sh("for i in 1 2 3 4 5 6; do echo $i; sleep 0.2; done");
        assert_eq!(run_in(dir.path(), &busy, None).unwrap().stdout, "1\n2\n3\n4\n5\n6\n");
        assert!(run_streaming_in(dir.path(), &busy, &mut |_| {}, &never).is_ok());
        // Someone waits on it: no limit.
        let waiting = sh("sleep 1; echo done").waits_for_user();
        assert_eq!(run_in(dir.path(), &waiting, None).unwrap().stdout, "done\n");
    }

    #[cfg(unix)]
    #[test]
    fn output_past_what_is_read_whole_fails() {
        let dir = tempfile::tempdir().unwrap();
        let command = GitCommand::new(["y"]).program("yes");
        let log = console::started(dir.path(), &command.display());
        let (mut child, log) = start(command_in(dir.path(), &command), false, log).unwrap();
        let result = wait_for(&mut child, &command, log, None, None, Keep::All(100_000));
        let Err(Error::Command { output, .. }) = result else {
            panic!("expected a failure");
        };
        assert_eq!(output, "Oxbow stopped it: it printed more than 1 MB.");
    }

    #[cfg(unix)]
    #[test]
    fn a_command_is_done_when_it_exits_even_if_what_it_started_runs_on() {
        let dir = tempfile::tempdir().unwrap();
        // Like a hook that starts a job in the background, which keeps the output open.
        let command = GitCommand::new(["-c", "sleep 30 & echo $!"]).program("sh");
        let kill = |pid: &str| {
            let _ = std::process::Command::new("kill").arg(pid.trim()).status();
        };
        let started = Instant::now();
        let out = run_in(dir.path(), &command, None).unwrap();
        kill(&out.stdout);
        assert!(out.stdout.trim().parse::<u32>().is_ok(), "{out:?}");
        let never = AtomicBool::new(false);
        let mut lines = Vec::new();
        run_streaming_in(dir.path(), &command, &mut |line| lines.push(line.text), &never).unwrap();
        kill(&lines.concat());
        assert_eq!(lines.len(), 1);
        assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
    }

    #[cfg(unix)]
    #[test]
    fn stop_ends_a_streamed_command_that_closed_its_output() {
        let dir = tempfile::tempdir().unwrap();
        // Like a hook that sends its output elsewhere and goes on working.
        let late = dir.path().join("late");
        let script = format!("exec >/dev/null 2>&1; sleep 2; touch '{}'", late.display());
        let command = GitCommand::new(["-c", &script]).program("sh");
        let cancel = std::sync::Arc::new(AtomicBool::new(false));
        let stop = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            stop.store(true, Ordering::Relaxed);
        });
        let started = Instant::now();
        let result = run_streaming_in(dir.path(), &command, &mut |_| {}, &cancel);
        assert!(matches!(result, Err(Error::Cancelled)), "{result:?}");
        assert!(started.elapsed() < Duration::from_secs(1), "{:?}", started.elapsed());
        std::thread::sleep(Duration::from_millis(2500));
        assert!(!late.exists(), "it went on after Stop");
        // Not stopped, it is waited for to the end.
        let never = AtomicBool::new(false);
        run_streaming_in(dir.path(), &command, &mut |_| {}, &never).unwrap();
        assert!(late.exists());
    }

    #[test]
    fn a_cancelled_command_never_starts_or_appears_in_console() {
        let folder = tempfile::tempdir().unwrap();
        let dir = folder.path();
        run_in(dir, &GitCommand::new(["init", "-q"]), None).unwrap();
        let command = GitCommand::new(["version"]).input("unused");
        let cancel = AtomicBool::new(true);
        let repo = Repo::open(dir).unwrap();
        let (result, commands) = recording(|| {
            console::scope(Some(dir), console::EntryKind::Action, "Stopped before launch", || {
                Ok::<_, Error>((
                    run_cancellable_in(dir, &command, &cancel),
                    run_streaming_in(dir, &command, &mut |_| {}, &cancel),
                    repo.spawn_cancellable_within(&command, 1024, &cancel),
                ))
            })
        });
        let (cancellable, streaming, limited) = result.unwrap();
        assert!(matches!(cancellable, Err(Error::Cancelled)));
        assert!(matches!(streaming, Err(Error::Cancelled)));
        assert!(matches!(limited, Err(Error::Cancelled)));
        assert!(commands.is_empty(), "{commands:?}");
        let display = command.display();
        assert!(
            console::entries(Some(dir))
                .into_iter()
                .flat_map(|entry| entry.commands)
                .all(|ran| ran.display != display)
        );
    }

    #[test]
    fn commands_that_reach_a_remote_are_told_apart() {
        let talks = |args: &[&str]| remote_args(&args.iter().map(|a| (*a).to_owned()).collect::<Vec<_>>()).is_some();
        assert!(talks(&["push", "-u", "origin", "main"]));
        assert!(talks(&["-c", "core.hooksPath=x", "fetch", "--prune"]));
        assert!(talks(&["-C", "/tmp/a", "clone", "https://github.com/a/b"]));
        assert!(!talks(&["commit", "-m", "push the button"]));
        assert!(!talks(&["-c", "push.default=simple", "status"]));
        assert!(!talks(&["lfs", "version"]));
    }

    #[test]
    fn display_quotes_only_what_a_shell_needs() {
        let cmd = GitCommand::new(["commit", "-m", "Fix the user's login", "--", "src/a b.rs"]);
        assert_eq!(
            cmd.display(),
            r"git commit -m 'Fix the user'\''s login' -- 'src/a b.rs'"
        );
        assert_eq!(
            GitCommand::new(["switch", "auth/3-ui"]).display(),
            "git switch auth/3-ui"
        );
        assert_eq!(GitCommand::new(["reset", "HEAD~1"]).display(), "git reset HEAD~1");
        assert_eq!(
            GitCommand::new(["stash", "apply", "stash@{0}"]).display(),
            "git stash apply stash@{0}"
        );
    }
}
