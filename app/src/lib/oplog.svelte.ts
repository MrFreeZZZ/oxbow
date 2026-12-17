// The Operation Log: every step Oxbow ran in this repository, newest first, and the way back to
// the moment before any of them, or right after one.

import { api as windowApi } from "./api";
import type { Icon, Request } from "./confirm.svelte";
import { fileListDefaults } from "./fileListSettings";
import { relativeTime } from "./format";
import { actionIconNames } from "./icons";
import type { LucideName } from "./LucideIcon.svelte";
import { sameTarget, stepTarget } from "./operationLogView";
import { stepDates, type SizeBand, type StepDate } from "./operationLogFilters";
import { errorLine, ReadLane } from "./reads";
import type { HistoryRow, OpEntry, ReflogEntry } from "./types";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function rowState() {
  return {
    selected: null as string | null,
    expanded: null as string | null,
    details: "overview" as "overview" | "changes" | "now" | "saved",
    anchor: null as { key: string; offset: number } | null,
    collapsed: [] as string[],
  };
}

function reflogPage(loading = false) {
  return {
    entries: [] as ReflogEntry[], limit: 80, total: 0, lostTotal: 0, empty: false, loading, loaded: false,
    error: null as string | null,
  };
}

/** The screen and the toolbar can be open at the same time, with different queries. */
class LogView {
  tab = $state<"steps" | "reflog" | "deep">("steps");
  steps = $state({
    ...rowState(),
    date: "Any date" as StepDate,
    filters: { text: "", kind: "", branch: "", risky: false, failed: false },
  });
  filePreview = $state.raw<{ id: string; loading: boolean; text: string | null; error?: string } | null>(null);
  deep = $state({
    ...rowState(),
    category: "commits" as "commits" | "stashes" | "files",
    filters: { text: "", size: "all" as SizeBand },
    limit: fileListDefaults.deepPageSize,
  });
  reflog = $state({
    ...rowState(),
    date: "Any date" as StepDate,
    filters: { source: "", kind: "", text: "", allMoves: false },
    ...reflogPage(),
  });
  asked = 0;
  debounce?: typeof this.reflog.filters;

  clearStepFilters() {
    this.steps.filters = { text: "", kind: "", branch: "", risky: false, failed: false };
    this.steps.date = "Any date";
  }

  filterDeep(filters: Partial<typeof this.deep.filters>, category = this.deep.category) {
    this.deep = { ...rowState(), category, filters: { ...this.deep.filters, ...filters }, limit: fileListDefaults.deepPageSize };
  }

  filter(source = "", kind = "", text = "", allMoves = false, date: StepDate = "Any date") {
    this.asked++;
    this.reflog = {
      ...rowState(), date, filters: { source, kind, text, allMoves },
      ...reflogPage(true),
    };
  }

  updateReflog(change: Partial<typeof this.reflog.filters> & { date?: StepDate }, typing = false) {
    const { source, kind, text, allMoves, date } = { ...this.reflog.filters, date: this.reflog.date, ...change };
    this.filter(source, kind, text, allMoves, date);
    if (typing) this.debounce = this.reflog.filters;
  }
}

export class OplogState {
  constructor(private readonly api: typeof windowApi = windowApi) {}

  entries = $state.raw<OpEntry[]>([]);
  readonly newestFileSnapshot = $derived(this.entries.findIndex(entry => !!entry.before.worktree));

  restoreReason(entry: OpEntry, later: number) {
    if (!entry.after.worktree && this.newestFileSnapshot >= 0 && this.newestFileSnapshot < later)
      return "Can’t restore here. This step saved only the stash list, and a later step saved files.";
    return cannotRestore(entry, later > 0);
  }

  /** The popover under the toolbar button. */
  open = $state(false);
  /** Compare with Now: the step, and which side of it (`after` for Restore to Here), shown in
   *  the details panel of History. */
  compare = $state<{ entry: OpEntry; after: boolean } | null>(null);
  screen = $state(new LogView());
  menu = $state(new LogView());
  /** The moves from which History opened the lost commit, for navigating its parents. */
  reflog = $state<ReflogEntry[]>([]);
  /** A commit from the reflog that History doesn't have, shown in its details panel. */
  lost = $state<ReflogEntry | null>(null);
  /** Why the steps couldn't be read the last time, null when they could. `entries` is then the
   *  last list read, if any, and nothing is undone from it. */
  entriesError = $state<string | null>(null);
  loading = $state(false);
  recovery = $state.raw<Awaited<ReturnType<typeof windowApi.recoveryScan>> | null>(null);
  scanning = $state("");
  scanError = $state("");
  scanCompleted = $state<number | null>(null);
  scanStopped = $state(false);
  #scan: { owner: LogView } | null = null;

  readonly snapshotRead = new ReadLane(() => this.api.stopReads(["compareSnapshot"]));
  readonly changesRead = new ReadLane(() => this.api.stopReads(["operationChanges"]));
  #menuPreviewRead = new ReadLane(() => this.api.stopReads(["menuLostFileText"]));
  #previewRead = new ReadLane(() => this.api.stopReads(["lostFileText"]));

  clearFilePreview(view: LogView) {
    (view === this.menu ? this.#menuPreviewRead : this.#previewRead).cancel(view);
    view.filePreview = null;
  }

  previewFile(id: string, view: LogView) {
    const menu = view === this.menu;
    const mine = { id, loading: true, text: null };
    view.filePreview = mine;
    return (menu ? this.#menuPreviewRead : this.#previewRead).run(
      () => this.api.lostFileText(id, menu),
      text => { view.filePreview = { id, loading: false, text }; },
      error => { view.filePreview = { ...mine, loading: false, error: String(error) }; },
      view,
    );
  }

  #clearPreviews() {
    this.clearFilePreview(this.screen);
    this.clearFilePreview(this.menu);
  }

  async scan(owner: LogView) {
    if (this.#scan) return;
    const mine = { owner };
    this.#scan = mine;
    this.scanning = "Reading local logs…";
    this.scanError = "";
    this.scanStopped = false;
    this.scanCompleted = null;
    this.#clearPreviews();
    this.screen.filterDeep({});
    this.menu.filterDeep({});
    this.recovery = null;
    try {
      const result = await this.api.recoveryScan((stage) => {
        if (mine === this.#scan && this.scanning) this.scanning = stage;
      });
      if (mine === this.#scan) {
        this.recovery = result;
        this.scanCompleted = Date.now();
      }
    } catch (error) {
      if (mine === this.#scan) this.scanError = String(error);
    } finally {
      if (mine === this.#scan) {
        this.#scan = null;
        this.scanning = "";
      }
    }
  }

  /** Only the owner stops a scan on leaving Deep Recovery. Explicit Stop works anywhere. */
  stopScan(owner?: LogView) {
    if (!this.#scan || (owner && this.#scan.owner !== owner)) return;
    this.#scan = null;
    this.scanning = "";
    this.scanStopped = true;
    void this.api.stopReads(["deepRecovery"]).catch(() => {});
  }

  #asked = 0;

  /** History may already have started the read for this repository. */
  loadOnOpen() {
    if (!this.loading) void this.load();
  }

  #latest?: Promise<void>;
  load() {
    return this.#latest = this.#load(++this.#asked);
  }

  async #load(mine: number) {
    this.loading = true;
    try {
      const entries = await this.api.operationLog();
      if (mine === this.#asked) {
        // A reused array must still invalidate the guard against restoring
        // a stash-only step across a newer snapshot of the files.
        this.entries = entries === this.entries ? entries.slice() : entries;
        this.entriesError = null;
      }
    } catch (err) {
      if (mine === this.#asked) this.entriesError = String(err);
    }
    if (mine === this.#asked) this.loading = false;
  }

  /** A menu captures the original log. Never turn its Undo into Restore or change the
   *  steps covered by the confirmation. A null id asks to clear the entire log. */
  async prepareWrite(captured: readonly OpEntry[], id: string | null): Promise<Request | null> {
    if (!captured.length || this.entriesError || this.loading) return null;
    const mine = this.#asked + 1;
    await this.load();
    if (mine !== this.#asked || this.entriesError) return null;
    const all = this.entries;
    if (all.length !== captured.length || all.some((entry, i) => entry.id !== captured[i].id)) return null;
    let request: Request;
    if (id === null) request = clearRequest(all.length);
    else {
      const expected = stepTarget(captured, id);
      const current = stepTarget(all, id);
      if (!current || !expected || !sameTarget(expected, current)) return null;
      const entry = all[current.later];
      if (this.restoreReason(entry, current.later)) return null;
      request = current.after ? restoreRequest(entry, current.later) : undoRequest(entry);
    }
    return { ...request, action: { ...request.action!, expectedLogTip: all[0].id } };
  }

  // Tauri cancels the previous reflog read in this session when another starts.
  #reading: Promise<void> | null = null;
  #reader: LogView | null = null;
  #menuReads = $derived(this.open && this.menu.tab === "reflog");

  watchReflog(view: LogView) {
    if (view === this.menu ? !this.#menuReads : view.tab !== "reflog") return;
    const delay = view.reflog.filters === view.debounce ? 200 : 0;
    view.debounce = undefined;
    const pending = setTimeout(() => this.loadReflog(view), delay);
    return () => {
      clearTimeout(pending);
      view.asked++;
      if (this.#reader === view) void this.api.stopReads(["reflog"]).catch(() => {});
    };
  }

  async loadReflog(view: LogView) {
    const mine = ++view.asked;
    view.reflog.loading = true;
    while (this.#reading) {
      await this.#reading;
      if (mine !== view.asked) return;
    }
    this.#reader = view;
    const reading = this.#readReflog(view, mine);
    this.#reading = reading;
    await reading;
    if (this.#reading === reading) {
      this.#reading = null;
      this.#reader = null;
    }
  }

  async #readReflog(view: LogView, mine: number) {
    const log = view.reflog;
    try {
      const bounds = stepDates(log.date, new Date());
      if (!bounds) throw new Error("Choose a valid date range.");
      const { entries, total, lostTotal, empty } = await this.api.reflogEntries({ ...log.filters, ...bounds, limit: log.limit });
      if (mine === view.asked) {
        log.entries = entries;
        log.loaded = true;
        log.total = total;
        log.lostTotal = lostTotal;
        log.empty = empty;
        log.error = null;
      }
    } catch (err) {
      if (mine === view.asked) log.error = String(err);
    }
    if (mine === view.asked) log.loading = false;
  }

  /** The newest step, read again: null when there is none, an error when the log can't be read. */
  async newest(): Promise<OpEntry | null | Error> {
    const screen = this.screen;
    let pending = this.load();
    while (true) {
      await pending;
      if (this.screen !== screen || !this.#latest) return null;
      if (pending === this.#latest) break;
      pending = this.#latest;
    }
    return this.entriesError === null ? (this.entries[0] ?? null) : new Error(unreadable(this.entriesError));
  }

  deactivate() {
    this.open = false;
    this.stopScan();
    this.recovery = null;
    this.scanCompleted = null;
    this.#clearPreviews();
    if (!this.lost) this.reflog = [];
    for (const view of [this.screen, this.menu]) {
      view.asked++;
      Object.assign(view.reflog, reflogPage(), { limit: view.reflog.limit });
    }
  }

  forget() {
    this.#asked++;
    this.#latest = undefined;
    if (this.#reader) void this.api.stopReads(["reflog"]).catch(() => {});
    this.stopScan();
    this.recovery = null;
    this.scanError = "";
    this.scanStopped = false;
    this.scanCompleted = null;
    this.#clearPreviews();
    this.screen.asked++;
    this.menu.asked++;
    this.#reading = null;
    this.#reader = null;
    this.screen = new LogView();
    this.menu = new LogView();
    this.entries = [];
    this.reflog = [];
    this.entriesError = null;
    this.loading = false;
    this.open = false;
    this.compare = null;
    this.lost = null;
  }
}

export const oplog = new OplogState();

/** "Can’t read the Operation Log: …" with git's or the file's words in one line. */
export function unreadable(error: string): string {
  const line = errorLine(error);
  return `Can’t read the Operation Log${line ? `: ${line.replace(/\.$/, "")}` : ""}.`;
}

/** The icon of a step; an unknown kind gets the undo arrow. */
export function entryIcon(entry: OpEntry): LucideName {
  return Object.hasOwn(actionIconNames, entry.kind) ? actionIconNames[entry.kind as Icon] : actionIconNames.undo;
}

/** Each time Restore runs with after=false, the core wraps the previous title in Undo “…”,
 *  including when we called the action Redo. Only an odd number of undos needs a redo. */
function undoTarget(entry: OpEntry) {
  let title = entry.title;
  let redo = false;
  while (entry.kind === "undo" && title.startsWith("Undo “") && title.endsWith("”")) {
    title = title.slice("Undo “".length, -1);
    redo = !redo;
  }
  return { title, redo };
}

export function isRedo(entry: OpEntry): boolean {
  return undoTarget(entry).redo;
}

/** "2 min ago", "just now", "yesterday 17:05", "on 12 Mar". */
function when(time: number): string {
  const text = relativeTime(time);
  if (/^(Just|Yesterday)/.test(text)) return text[0].toLowerCase() + text.slice(1);
  return /ago$/.test(text) ? text : `on ${text}`;
}

/** Undo and Redo must still target the newest step when the repository queue reaches them. */
export function undoRequest(entry: OpEntry, later = 0): Request {
  const { title: what, redo } = undoTarget(entry);
  const action = { kind: "restore", id: entry.id, after: false, expectedLogTip: entry.id } as const;
  if (redo)
    return {
      title: `Redo “${what}”?`,
      body: [entry.before.worktree
        ? `Takes back the undo from ${when(entry.time)}, so “${what}” is done again: branches, tags, stashes and files go back to how it left them.`
        : "Redo changes only the stash list. Your files and staging area stay as they are."],
      icon: "undo",
      button: "Redo",
      status: "Redoing…",
      done: `Redid “${what}”.`,
      action,
    };
  return {
    title: `Undo “${what}”?`,
    body: [
      entry.before.worktree
        ? `Puts the repository back as it was before this step, ${when(entry.time)}: branches, tags, stashes and every file, staged or not.`
        : "Undo changes only the stash list. Your files and staging area stay as they are.",
      later ? ` The ${plural(later, "later step")} ${later === 1 ? "is" : "are"} undone too.` : "",
      " The undo is a step of the log itself, so it can be taken back.",
    ],
    icon: "undo",
    button: "Undo",
    status: "Undoing…",
    done: `Undid “${what}”.`,
    action,
  };
}

/** Restore to Here: the repository as it was right after `entry`, which is `later` steps back. */
export function restoreRequest(entry: OpEntry, later: number): Request {
  return {
    title: `Restore to after “${entry.title}”?`,
    body: [
      entry.after.worktree
        ? `Puts the repository back as it was right after this step, ${when(entry.time)}: branches, tags, stashes and every file, staged or not. `
        : "Restores only the stash list. Your files and staging area stay as they are. ",
      later === 1 ? "The step after it is undone." : `The ${plural(later, "step")} after it are undone.`,
      entry.after.worktree ? " Changes you made since are kept in the log, so this can be undone too." : " This can be undone too.",
    ],
    icon: "undo",
    tone: "warn",
    button: "Restore",
    status: "Restoring…",
    done: `Restored to after “${entry.title}”.`,
    action: { kind: "restore", id: entry.id, after: true },
  };
}

/** Revert, offered on the Undo of a commit the remote already has: a new commit that takes it
 *  back for everyone, where Undo only changes this copy. */
export function revertInsteadRequest(id: string, summary: string, branch: string): Request {
  const sha = id.slice(0, 7);
  return {
    title: `Revert ${sha} instead?`,
    body: [
      "Adds a new commit on top of ",
      { code: branch },
      " that undoes ",
      { code: sha },
      " ",
      { quote: summary },
      ". The original commit stays in history, so this is safe on a branch that is already pushed.",
    ],
    icon: "revert",
    button: "Revert",
    note: "Nothing is pushed.",
    status: `Reverting ${sha}…`,
    done: `Reverted ${sha} on ${branch}.`,
    resolveConflicts: true,
    action: { kind: "revert", commit: id },
  };
}

/** "until 14 Nov": the last day a step can be gone back to. */
export function keptUntil(entry: Pick<OpEntry, "expires">): string {
  const date = new Date(entry.expires * 1000);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return `until ${date.toLocaleDateString(undefined, sameYear ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" })}`;
}

export function clearRequest(count: number): Request {
  return {
    title: "Clear the Operation Log?",
    body: [`Removes ${count === 1 ? "the only step" : `all ${count} steps`} from the log, so Undo can't go back past this point. Your branches and files do not change.`],
    icon: "discard",
    button: "Clear Log",
    danger: true,
    note: "Git may remove the snapshots during cleanup.",
    done: "Cleared the Operation Log.",
    action: { kind: "clearOperationLog" },
  };
}

/** Why a step can't be gone back to, or null when it can. */
export function cannotRestore(entry: OpEntry, after: boolean): string | null {
  const trees = after ? entry.after : entry.before;
  if (!trees.worktree && (trees.operation || !trees.index))
    return "Can’t restore this stash list because a Git operation or index conflict was in progress.";
  if (trees.operation) return "Can’t restore a snapshot taken during a Git operation: its metadata and rerere records are not restored. Use Browse Saved Files to recover file copies.";
  return trees.index ? null : `Can’t ${after ? "restore" : "undo"}: the index had conflict stages ${after ? "right after" : "before"} this step. Use Compare with Now → Browse Saved Files → Save As to recover a file copy; conflict stages and rerere records cannot be restored.`;
}

/** What git wrote for the move, without the commit's subject it repeats: "commit (amend)",
 *  "reset: moving to HEAD~2". */
export function moveText(entry: ReflogEntry): string {
  const tail = `: ${entry.summary}`;
  return entry.summary && entry.message.endsWith(tail) ? entry.message.slice(0, -tail.length) : entry.message;
}

export function moveIcon(entry: ReflogEntry): LucideName {
  if (entry.kind === "amend") return actionIconNames.commit;
  if (entry.kind === "forcePush") return "arrow-up-from-line";
  return Object.hasOwn(actionIconNames, entry.kind) ? actionIconNames[entry.kind as Icon] : "move-right";
}

/** "until 14 Nov" for a lost commit; "may go soon" once git's expiry passed but no clean-up ran. */
export function lostUntil(entry: ReflogEntry): string {
  if (entry.expires === null) return "";
  if (entry.expires * 1000 < Date.now()) return "may go soon";
  return keptUntil({ expires: entry.expires }).replace("until ", "est. ");
}

/** A History row for a commit History doesn't show, so the commit panel can show it. */
export function lostRow(entry: ReflogEntry, color: number): HistoryRow {
  return {
    id: entry.id,
    summary: entry.summary,
    authorName: entry.authorName,
    authorEmail: entry.authorEmail,
    time: entry.time,
    parents: entry.parents,
    labels: [],
    unpushed: false,
    noBranch: true,
    graph: { column: 0, color, forkColors: [], mergeColors: [], segments: [], width: 0, branch: null },
    worktree: null,
  };
}
