import { workingChange, type WorkingScope } from "./customComparison";
import type { RepoScope } from "./repoScope";
// The history of the window's repository: its first page, reloads (asked for, after an action,
// after a change outside), older pages as the list scrolls on, and the other folders' states.
// The repository itself opens and closes in repoSession.svelte.ts.

import { stopped } from "./api";
import type { History, HistoryRow, OutsideChange, ReadPart } from "./types";
import { reloadNews, retried, settle, stillFailing, withRows, type ReadPhase, type ReadStates } from "./reads";
import { carryStates, failChecking, withState } from "./folders";
import { Reloads } from "./loads";
import type { RepoSession } from "./repoSession.svelte";

/** Commits of the first load. Each load as the list scrolls on doubles what is loaded, up to
 *  `MAX_STEP` more at a time, and brings only the rows that are new. */
export const FIRST_HISTORY_PAGE = 2_000;
const MAX_STEP = 50_000;

type WorkingChanges = Pick<History, "snapshot" | "changes" | "changesStamp">;
type WorktreePhase = "loading" | "checking" | "ready" | "failed";

function worktreeRowMatches(history: History, changes: NonNullable<History["changes"]>): boolean {
  const dirty = changes.staged.length + changes.unstaged.length + changes.conflicted.length > 0;
  return !!history.rows[0]?.worktree === dirty;
}

/** When the index read wins a race with History, its files and counts must stay together. */
function withWorkingChanges(history: History, { snapshot, changes, changesStamp }: WorkingChanges): History {
  const updated = { ...history, snapshot, changes, changesStamp };
  if (!changes) return updated;
  updated.problems = history.problems.filter(({ part }) => part !== "changes");
  const row = history.rows[0];
  if (!row?.worktree) return updated;
  const { staged, unstaged, conflicted } = changes;
  const rows = history.rows.slice();
  rows[0] = {
    ...row,
    worktree: {
      files: new Set([...staged, ...unstaged, ...conflicted].map(({ path }) => path)).size,
      staged: staged.length,
      unstaged: unstaged.length,
      untracked: unstaged.filter(({ status }) => status === "untracked").length,
      conflicted: conflicted.length,
      unknown: false,
    },
  };
  return { ...updated, rows };
}

export class HistoryLoader {
  // Snapshots are replaced as a whole. Avoid creating reactive proxies for thousands of rows.
  history = $state.raw<History | null>(null);
  /** How well each part of `history` besides the commits was read: see reads.ts. */
  reads = $state<ReadStates | null>(null);
  /** A failed reopen leaves the old graph on screen. Its refs cannot establish new links. */
  refsCurrent = $state(false);
  #worktreePhase = $state<WorktreePhase>("loading");
  #worktreeRevision = 0;
  /** Older commits on their way: "more" for the next page, or the commit loaded down to. */
  paging = $state<string | null>(null);
  /** Current Branch Only: History shows the checked-out branch, its upstream and the trunk alone. */
  focusOnly = $state(false);
  /** Goes up on every reload of the history, so the views showing it reload too. */
  version = $state(0);
  /** Full refreshes reread changelists even when History reuses its working files. */
  changesRevision = $state(0);
  // A second save can leave the Git status and history page identical.
  #diskRevision = $state(0);
  #indexRevision = $state(0);

  comparisonRevision(scope: WorkingScope) {
    return this.changesRevision + this.#indexRevision + (scope === "allChanges" ? this.#diskRevision : 0);
  }
  #indexedRows: readonly HistoryRow[] | undefined;
  #rowIndex = new Map<string, HistoryRow>();

  get rowsById(): ReadonlyMap<string, HistoryRow> {
    const rows = this.history?.rows;
    if (rows !== this.#indexedRows) {
      const index = new Map<string, HistoryRow>();
      for (const row of rows ?? []) index.set(row.id, row);
      this.#indexedRows = rows;
      this.#rowIndex = index;
    }
    return this.#rowIndex;
  }

  #session: RepoSession;
  /** Commits to load: a page, and more once the list has scrolled on or a commit further down was asked for. */
  #limit = FIRST_HISTORY_PAGE;
  /** Commits loaded down to that no branch reaches, so History never gets them. */
  #unreachable = new Set<string>();
  /** Past the unpushed commits a load walks, the rest are told in the background, and a reload
   *  marks them. */
  #settling = false;
  /** The next reload asks git for everything: something was done here since the last one began. */
  #all = true;
  /** A focus or post-action request wins when it shares a queued read with the watcher. */
  #reopen = false;
  /** Undo is refreshed by History after the fast index read has reached Changes. */
  #indexSinceOplog = false;
  /** A replacement History read needs to publish the graph and working files together. */
  #reconcilingWorktree = false;
  readonly #reloads = new Reloads(
    () => this.#reloadNow(),
    () => (!this.#session.repo || this.#session.loading ? "off" : this.paging ? "paging" : "on"),
  );
  /** The page load under way: one that finishes after another started, or after the repository
   *  changed, leaves `paging` to the newer one. */
  #page: number | null = null;
  /** The page of older commits on its way, if one is. */
  #pageRun: Promise<boolean> | null = null;
  /** Since when an earlier reading of a folder no longer counts (ms): the window came back to
   *  the front or Reload was asked for, and files there may have changed with nothing in git
   *  showing it. */
  #foldersSince: number | null = null;
  /** When the reload under way, or the last one, began reading (ms). */
  #readSince = 0;
  /** Changes outside that came while the window was out of sight: read once it shows again. */
  #unseen: OutsideChange | null = null;
  /** After a reload that read something new: what the window keeps selected. */
  #reloaded: (next: History) => void;

  constructor(private readonly scope: RepoScope, session: RepoSession, reloaded: (next: History) => void) {
    this.#session = session;
    this.#reloaded = reloaded;
  }

  /** A reload is under way. */
  get refreshing(): boolean {
    return !!this.#reloads.running;
  }

  /** The latest status, including a change or an error after the history on screen. */
  get changesPhase(): ReadPhase {
    if (this.#writingWorktree || this.#worktreePhase === "checking") return "loading";
    return this.#worktreePhase === "ready" ? this.reads?.changes.phase ?? "loading" : this.#worktreePhase;
  }

  /** The graph can keep showing the last confirmed status while checking changes or running Pull. */
  get keepingWorktreeStatus(): boolean {
    if (this.scope.confirm.indexUpdate === "running") return false;
    if (this.scope.confirm.running) {
      return this.scope.confirm.request?.action?.kind === "pull" && this.#canKeepWorktreeStatus;
    }
    return this.#worktreePhase === "checking";
  }

  get #canKeepWorktreeStatus(): boolean {
    return this.#worktreePhase === "ready" || this.#worktreePhase === "checking";
  }

  get #writingWorktree(): boolean {
    return this.scope.confirm.running || this.scope.confirm.indexUpdate === "running";
  }

  /** Commits loaded down to that no branch reaches, so History never gets them. */
  get unreachable(): ReadonlySet<string> {
    return this.#unreachable;
  }

  /** Changes outside wait for the window to show again. */
  get unseen(): boolean {
    return !!this.#unseen;
  }

  /** Another repository opens: it starts on a page, with every branch. */
  reset() {
    this.#limit = FIRST_HISTORY_PAGE;
    this.#unreachable = new Set();
    this.focusOnly = false;
  }

  /** The first page of the repository being opened, read before it shows. */
  first(): Promise<History> {
    return this.scope.api.history(this.#limit);
  }

  /** The repository opened with `next`: publish the first page before background reads. */
  opened(next: History) {
    this.#all = false;
    this.#reopen = false;
    this.#take(next, null, this.#worktreeRevision);
    this.version++;
    this.#indexSinceOplog = false;
  }

  /** No repository: nothing to show. */
  clear() {
    this.refsCurrent = false;
    this.history = null;
    this.reads = null;
    this.#invalidateWorktree();
  }

  #invalidateWorktree(phase: Exclude<WorktreePhase, "ready"> = "loading") {
    this.#worktreePhase = phase;
    this.#worktreeRevision++;
  }

  #beginWorktreeRead(): number {
    if (this.#worktreePhase === "failed" || this.reads?.changes.phase !== "ready") this.#worktreePhase = "loading";
    return this.#worktreeRevision;
  }

  /** Reload after the repository changed, here or outside the app, keeping the selection when it
   *  still exists. */
  refresh(): Promise<void> {
    return this.#refresh(false, false);
  }

  #refresh(keepWorktreeStatus: boolean, waitForPage: boolean): Promise<void> {
    this.#invalidateWorktree(keepWorktreeStatus && this.#canKeepWorktreeStatus ? "checking" : "loading");
    this.#all = true;
    return this.#reloads.ask(waitForPage);
  }

  /** After an index write, make the fresh files available without waiting for commit history. */
  async refreshIndex(): Promise<number | null> {
    if (this.#reconcilingWorktree) return null;
    const opened = this.#session.repo;
    this.#invalidateWorktree();
    this.#readSince = Date.now();
    const revision = this.#worktreeRevision;
    try {
      const next = await this.scope.api.workingSnapshot();
      if (this.#reconcilingWorktree || !opened || this.#session.repo !== opened || this.#session.loading || !this.history ||
          revision !== this.#worktreeRevision || next.snapshot < this.history.snapshot ||
          !next.changes || !worktreeRowMatches(this.history, next.changes)) return null;
      this.history = withWorkingChanges(this.history, next);
      if (this.reads) this.reads = { ...this.reads, changes: { phase: "ready", error: null, at: Date.now() } };
      this.#indexSinceOplog = true;
      this.#indexRevision++;
      this.#worktreePhase = "ready";
      return next.snapshot;
    } catch {
      // The usual History reload can still reconcile a failed fast read.
      return null;
    }
  }

  /** Sync needs the reloaded refs even when an older page delays the reload. */
  refreshForSync(keepWorktreeStatus = false): Promise<void> {
    return this.#refresh(keepWorktreeStatus, true);
  }

  /** Reload for nothing done here that the watch wouldn't see: the window came back to the
   *  front, something changed outside, a fetch, which leaves the files alone. What the watch
   *  noticed no change in isn't asked of git again; when nothing changed, nothing is read again. */
  refreshQuietly(): Promise<void> {
    this.refsCurrent = false;
    this.#reopen = true;
    return this.#reloads.ask();
  }

  /** Reload, asked for: Activity gets what changed and the git commands it ran, and unless
   *  Activity is open to show it, so does a toast. */
  async reload() {
    this.scope.favorites.git.invalidateObjects();
    this.#foldersSince = Date.now();
    const before = this.history;
    await this.refresh();
    const after = this.history;
    if (!before || !after || after === before) return;
    const news = reloadNews(before, after);
    this.scope.activity.reloaded(news.text, after.reads);
    if (!this.scope.activity.open) this.scope.confirm.say(`Reloaded. ${news.text}.`, news.partial ? "warn" : "done");
  }

  async #reloadNow() {
    this.refsCurrent = false;
    const session = this.#session;
    const mine = session.tickets.take();
    let quiet = false;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const shown = this.history;
        const revision = this.#beginWorktreeRead();
        quiet = !this.#all && !!shown;
        const reuse = quiet && !this.#reopen ? "watch" : undefined;
        this.#all = false;
        this.#reopen = false;
        this.#readSince = Date.now();
        const next = withRows(await this.scope.api.history(this.#limit, null, shown?.key ?? null, this.focusOnly, quiet, shown?.snapshot, reuse), shown);
        // Another repository was opened meanwhile: this answer may come from the old one.
        if (!session.tickets.current(mine) || session.loading) return;
        if (!this.#take(next, shown, revision)) {
          // Give the full read one turn without fast index updates. Changes falls back to
          // its usual History refresh if an index update arrives during this read.
          this.#all = true;
          this.#reconcilingWorktree = true;
          continue;
        }
        if (!quiet) this.changesRevision++;
        if (!next.unchanged || this.#indexSinceOplog || (shown && next.snapshot > shown.snapshot)) {
          this.#indexSinceOplog = false;
          this.scope.oplog.load();
        }
        if (!next.unchanged) {
          this.version++;
          this.scope.lfs.load();
        }
        this.#reloaded(next);
        return;
      }
    } catch (err) {
      if (session.tickets.current(mine)) {
        // What was done here is still to be read.
        if (!quiet) this.#all = true;
        this.#invalidateWorktree("failed");
        if (session.repo) await session.failed(session.repo.path, err, mine);
        else session.error = String(err);
      }
    } finally {
      this.#reconcilingWorktree = false;
    }
  }

  /** Show `next`, read after `shown`: a part it couldn't read keeps `shown`'s reading, marked
   *  stale, or is not known (see reads.ts). What the other folders have comes after it. */
  #take(next: History, shown: History | null, revision: number) {
    const current = this.history;
    if (shown && current && next.snapshot < current.snapshot) {
      // The row changes graph offsets. Keep the current graph until History reads both together.
      if (current.changes && !worktreeRowMatches(next, current.changes)) return false;
      next = withWorkingChanges(next, current);
    }
    const settled = settle(carryStates(next, shown), shown, shown ? this.reads : null, Date.now());
    this.history = settled.history;
    this.reads = settled.states;
    this.refsCurrent = !this.#unseen;
    if (revision === this.#worktreeRevision) this.#worktreePhase = "ready";
    this.#loadFolders();
    return true;
  }

  /** Read what the other worktrees and the submodules' folders have, after the history: each
   *  row fills in as its folder is read. A newer call stops this one. */
  async #loadFolders() {
    const history = this.history;
    if (!history || (!history.worktrees.some((t) => t.pending) && !history.submodules.some((s) => s.pending))) return;
    const tickets = this.#session.tickets;
    const mine = tickets.take();
    try {
      await this.scope.api.folderStates(this.#foldersSince, (state) => {
        if (tickets.current(mine) && this.history) this.history = withState(this.history, state);
      });
    } catch (err) {
      if (tickets.current(mine) && this.history && !stopped(err)) this.history = failChecking(this.history, String(err));
    }
  }

  /** Past the unpushed commits a load walks, the rest are told in the background; a reload
   *  marks them. */
  settleUnpushed() {
    const h = this.history;
    if (!h?.unpushedPending || this.#settling) return;
    const tickets = this.#session.tickets;
    const mine = tickets.take();
    this.#settling = true;
    const ids = h.rows.filter((r) => !r.unpushed && !r.worktree).map((r) => r.id);
    this.scope.api.settleUnpushed(ids, "history-unpushed").then(
      (found) => {
        this.#settling = false;
        if (found && tickets.current(mine)) this.refreshQuietly();
      },
      () => (this.#settling = false),
    );
  }

  /** The window came back to the front: what changed meanwhile, also in the other folders. */
  cameBack() {
    this.#foldersSince = Date.now();
    this.showsAgain();
  }

  /** Something changed in the repository outside this window: a terminal, an editor, another
   *  window. Read it now, also while the window is behind others; branches, HEAD, the stashes
   *  or what is staged moving goes to Activity. The selection and the scrolled-to commit stay. */
  async outsideChanged(change: OutsideChange, returning = false) {
    if (!this.#session.repo || !this.history) return;
    if (change.git && this.#readSince <= change.at) this.refsCurrent = false;
    if (!change.refsOnly && this.#readSince <= change.at) {
      this.#invalidateWorktree(this.#canKeepWorktreeStatus ? "checking" : "loading");
    }
    // This window's own action and the reload after it go first: what they changed is no news.
    while (this.scope.confirm.running || this.#reloads.running) await (this.#reloads.running ?? new Promise((done) => setTimeout(done, 200)));
    if (document.visibilityState === "hidden") {
      const unseen = this.#unseen;
      this.#unseen = unseen ? {
        git: unseen.git || change.git,
        files: unseen.files || change.files,
        refsOnly: Boolean(unseen.refsOnly && change.refsOnly),
        at: Math.max(unseen.at, change.at),
        window: change.window ?? unseen.window,
      } : change;
      return;
    }
    if (workingChange("stagedOnly", change)) this.#indexRevision++;
    else if (workingChange("allChanges", change)) this.#diskRevision++;
    // A quiet History read can cover the event without refreshing a working comparison.
    if (!returning && this.#readSince > change.at) return;
    const before = this.history;
    const tickets = this.#session.tickets;
    const mine = tickets.take();
    if (returning) await this.refreshQuietly();
    else await this.#reloads.ask();
    const after = this.history;
    if (!change.git || !after || after === before || !tickets.current(mine)) return;
    const news = reloadNews(before, after);
    if (news.text !== "Nothing new") this.scope.activity.outside(news.text, after.reads, change.window);
  }

  /** The window shows again: minimized, hidden or covered by other windows before, which needn't
   *  bring it to the front. What changed meanwhile is read as it would have been. */
  showsAgain() {
    const change = this.#unseen;
    this.#unseen = null;
    if (change) this.outsideChanged(change, true);
    else this.refreshQuietly();
  }

  /** Read one part again after it failed. The worktrees and submodules are read alone; the
   *  rest come with the history. */
  async retryRead(part: ReadPart) {
    if (!this.reads || !this.history) return;
    const tickets = this.#session.tickets;
    const mine = tickets.take();
    this.reads = { ...this.reads, [part]: { ...this.reads[part], phase: "loading" } };
    if (part !== "worktrees" && part !== "submodules") {
      const error = this.reads[part].error ?? "";
      await this.refresh();
      // No new reading came (the reload failed, or waits for older commits): as it was.
      if (tickets.current(mine) && this.reads?.[part].phase === "loading") this.reads = stillFailing(this.reads, part, error);
      return;
    }
    try {
      const patch = part === "worktrees" ? { worktrees: await this.scope.api.worktrees() } : { submodules: await this.scope.api.submodules() };
      if (!tickets.current(mine) || !this.history || !this.reads) return;
      const done = retried(this.history, this.reads, part, patch, Date.now());
      this.history = done.history;
      this.reads = done.states;
    } catch (err) {
      if (tickets.current(mine) && this.reads) this.reads = stillFailing(this.reads, part, String(err));
    }
  }

  /** Load the next page of older commits, or with `until` the history down to that commit.
   *  Whether `until` is in History now. */
  loadOlder(until: string | null = null): Promise<boolean> {
    if (this.paging) return Promise.resolve(false);
    const run = this.#loadPage(until);
    if (this.paging) {
      this.#pageRun = run;
      run.finally(() => this.#pageRun === run && (this.#pageRun = null));
    }
    return run;
  }

  async #loadPage(until: string | null): Promise<boolean> {
    const session = this.#session;
    if (!session.repo || session.loading || !this.history?.truncated) return false;
    const mine = session.tickets.take();
    this.#page = mine.requestId;
    this.paging = until ?? "more";
    let replacement: Promise<void>;
    try {
      // A reload already on its way would land after this one, with fewer commits.
      while (this.#reloads.running) await this.#reloads.running;
      if (!session.tickets.current(mine) || session.loading) return false;
      const shown = this.history;
      const limit = this.#limit;
      const revision = this.#worktreeRevision;
      const next = withRows(await this.scope.api.history(until ? limit : limit + Math.min(limit, MAX_STEP), until, shown?.key ?? null, this.focusOnly, false, undefined, "page"), shown);
      if (!session.tickets.current(mine) || session.loading) return false;
      this.#limit = Math.max(this.#limit, next.loaded);
      if (this.#take(next, shown, revision)) {
        const found = !!until && next.rows.some((r) => r.id === until);
        if (until && !found) this.#unreachable.add(until);
        return found;
      }
      this.#all = true;
      replacement = this.#reloads.ask(true);
    } catch (err) {
      if (session.tickets.current(mine)) {
        this.refsCurrent = false;
        session.error = String(err);
      }
      return false;
    } finally {
      if (this.#page === mine.requestId) {
        this.#page = null;
        this.paging = null;
        this.#reloads.paged();
      }
    }
    // The page conflicted with a newer worktree. Check its target after the replacement reload.
    await replacement;
    return !!until && session.tickets.current(mine) && !!this.history?.rows.some((row) => row.id === until);
  }

  /** Make sure History has the commit, loading older commits down to it when it is further down
   *  than what is loaded. Whether History has it. */
  async ensureLoaded(id: string): Promise<boolean> {
    if (this.rowsById.has(id)) return true;
    // A page on its way may bring it, and the next one can start only after it.
    if (this.#pageRun) await this.#pageRun;
    if (this.rowsById.has(id)) return true;
    if (!this.history?.truncated || this.#unreachable.has(id)) return false;
    return this.loadOlder(id);
  }

  /** Another repository, or none: older commits on their way belong to the old one. */
  stopPaging() {
    this.#page = null;
    this.#pageRun = null;
    this.paging = null;
    this.#reloads.forgetPending();
    this.#settling = false;
    this.#reconcilingWorktree = false;
    this.scope.api.stopReads(["history-unpushed"]).catch(() => {});
  }
}
