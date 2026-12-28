// What History knows of each part it reads besides the commits: the uncommitted changes, the
// upstreams, an operation or bisect under way, the worktrees and the submodules. Each can fail
// on its own while the commits still show, and a part that failed must not look like an empty
// one: "0 changed", "no changes" or "not published" are things git said, not what is shown when
// it said nothing. A part that failed after a good reading keeps that reading, marked stale.

import type { FileChange, History, HistoryRow, ReadPart, RefInfo, WireHistory, WireRowLayout } from "./types";

// The IPC payload omits empty fields. Restore them once before publishing the
// immutable snapshot, sharing one frozen array instead of thousands of empty ones.
const empty: never[] = [];
Object.freeze(empty);

function expandGraph(graph: WireRowLayout) {
  graph.forkColors ??= empty;
  graph.mergeColors ??= empty;
  graph.segments ??= empty;
}

export function expandHistory(history: WireHistory): History {
  for (const row of history.rows) {
    row.labels ??= empty;
    row.unpushed ??= false;
    row.noBranch ??= false;
    row.worktree ??= null;
    expandGraph(row.graph);
  }
  if (history.focus) for (const graph of history.focus.graph) expandGraph(graph);
  return history as History;
}

/** loading: being read again (Retry); ready: from the last read; stale: the last read failed,
 *  so this is an earlier one; failed: never read well, so not known at all. */
export type ReadPhase = "loading" | "ready" | "stale" | "failed";

export interface ReadState {
  phase: ReadPhase;
  /** git's words for the last failure; null once a read went well. */
  error: string | null;
  /** When what is shown was read, in ms; null when nothing was. */
  at: number | null;
}

export type ReadStates = Record<ReadPart, ReadState>;

export const READ_PARTS: ReadPart[] = ["changes", "tracking", "operation", "bisect", "worktrees", "submodules"];

/** How each part is called in a sentence. */
export const PART_NAMES: Record<ReadPart, string> = {
  changes: "uncommitted changes",
  tracking: "upstream branches",
  operation: "merge or rebase state",
  bisect: "bisect state",
  worktrees: "worktrees",
  submodules: "submodules",
};

/** Before the first read: nothing known yet. */
export function loadingStates(): ReadStates {
  return Object.fromEntries(READ_PARTS.map((part) => [part, { phase: "loading", error: null, at: null }])) as ReadStates;
}

/** An empty, successfully read worktree with no Git operation in progress. */
export function confirmedClean(history: History, reads: ReadStates | null): boolean {
  const { changes, operation, bisect } = history;
  return !!changes && !changes.staged.length && !changes.unstaged.length && !changes.conflicted.length &&
    !operation && !bisect &&
    reads?.changes.phase === "ready" && reads.operation.phase === "ready" && reads.bisect.phase === "ready";
}

/** The history to show for `next`, the newest read, and the state of each of its parts. A part
 *  that failed keeps `prev`'s reading when that one was good or stale, and is stale; without one
 *  it is failed. The changes are never kept: their row says they aren't known instead, so no
 *  file is staged or committed from an old list. */
export function settle(next: History, prev: History | null, states: ReadStates | null, now: number): { history: History; states: ReadStates } {
  const out: ReadStates = loadingStates();
  let history = next;
  for (const part of READ_PARTS) {
    const problem = next.problems.find((p) => p.part === part);
    if (!problem) {
      out[part] = { phase: "ready", error: null, at: now };
      continue;
    }
    const before = states?.[part];
    const kept = prev && part !== "changes" && before && before.at !== null && before.phase !== "failed";
    if (kept) {
      history = keep(history, prev, part);
      out[part] = { phase: "stale", error: problem.error, at: before.at };
    } else out[part] = { phase: "failed", error: problem.error, at: null };
  }
  return { history, states: out };
}

/** `next` with `prev`'s reading of `part`. */
function keep(next: History, prev: History, part: ReadPart): History {
  switch (part) {
    case "worktrees":
      return { ...next, worktrees: prev.worktrees };
    case "submodules":
      return { ...next, submodules: prev.submodules };
    case "operation":
      return { ...next, operation: prev.operation };
    case "bisect":
      return { ...next, bisect: prev.bisect };
    case "tracking": {
      const was = new Map(prev.refs.filter((r) => r.kind === "local").map((r) => [r.name, r.tracking]));
      const refs = next.refs.map((r): RefInfo => (r.kind === "local" && !r.tracking && was.get(r.name) ? { ...r, tracking: was.get(r.name)! } : r));
      const tracking = next.tracking ?? (next.head.branch && next.head.branch === prev.head.branch ? prev.tracking : null);
      return { ...next, refs, tracking };
    }
    default:
      return next;
  }
}

/** A part read again on its own (Retry) went well: the history with it, and it is ready. */
export function retried(history: History, states: ReadStates, part: ReadPart, patch: Partial<History>, now: number): { history: History; states: ReadStates } {
  return {
    history: { ...history, ...patch, problems: history.problems.filter((p) => p.part !== part) },
    states: { ...states, [part]: { phase: "ready", error: null, at: now } },
  };
}

/** A part read again on its own (Retry) failed again: it stays as it was, with the new error. */
export function stillFailing(states: ReadStates, part: ReadPart, error: string): ReadStates {
  const was = states[part];
  return { ...states, [part]: { phase: was.at === null ? "failed" : "stale", error, at: was.at } };
}

/** Parts not known now: failed or stale, for the status line. */
export function troubled(states: ReadStates | null): ReadPart[] {
  if (!states) return [];
  return READ_PARTS.filter((part) => states[part].phase === "failed" || states[part].phase === "stale");
}

/** "4 min ago" for a stale part: how old what it shows is. */
export function age(state: ReadState, now: number): string {
  if (state.at === null) return "never";
  const minutes = Math.round((now - state.at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
}

/** "Read 4 min ago" for a stale part. */
export function readAgo(state: ReadState, now: number): string {
  return state.at === null ? "Never read" : `Read ${age(state, now)}`;
}

/** git's error in one line, for a tooltip or a note: its first line that says something. */
export function errorLine(error: string | null): string {
  if (!error) return "";
  const lines = error.split("\n").map((l) => l.trim()).filter(Boolean);
  const said = lines.find((l) => /^(fatal|error):/.test(l)) ?? lines[0] ?? "";
  return said.replace(/^`[^`]*` failed: /, "");
}

/** What a reload found: "Nothing new", or "3 new commits · origin/main moved · 2 uncommitted
 *  files". A part it couldn't read is said so, never taken for an empty one; `partial` then. */
export function reloadNews(before: History, after: History): { text: string; partial: boolean } {
  const parts: string[] = [];
  const known = new Set(before.rows.map((r) => r.id));
  // A stash shows in the graph as a row of its own, but it is said as a stash.
  const stashes = new Set(after.stashes.map((s) => s.id));
  const fresh = after.rows.filter((r) => !r.worktree && !known.has(r.id) && !stashes.has(r.id)).length;
  if (fresh) parts.push(`${fresh} new ${fresh === 1 ? "commit" : "commits"}`);
  const key = (r: RefInfo) => `${r.kind} ${r.name}`;
  const was = new Map(before.refs.map((r) => [key(r), r.target]));
  const now = new Set(after.refs.map(key));
  const refs = [
    ...after.refs.filter((r) => was.get(key(r)) !== r.target).map((r) => `${r.name} ${was.has(key(r)) ? "moved" : "is new"}`),
    ...before.refs.filter((r) => !now.has(key(r))).map((r) => `${r.name} is gone`),
  ];
  if (refs.length === 1) parts.push(refs[0]);
  else if (refs.length) parts.push(`${refs.length} branches and tags changed`);
  const failed = (h: History) => READ_PARTS.filter((part) => h.problems.some((p) => p.part === part));
  const files = (h: History) => h.rows[0]?.worktree?.files ?? 0;
  const count = (n: number) => (n ? `${n} uncommitted ${n === 1 ? "file" : "files"}` : "No uncommitted changes");
  // Not read now: the 0 files of `after` are not known (said below). Not read before: whatever
  // is read now is news.
  if (!failed(after).includes("changes")) {
    if (failed(before).includes("changes") || files(after) !== files(before)) parts.push(count(files(after)));
    // The same number of files can still be other files, or other edits in them.
    else if ((!after.snapshot || after.snapshot !== before.snapshot) &&
      (after.changesStamp !== before.changesStamp || !sameChanges(after.changes, before.changes))) parts.push("Uncommitted changes updated");
  }
  if (after.stashes.length !== before.stashes.length) parts.push(`${after.stashes.length} ${after.stashes.length === 1 ? "stash" : "stashes"}`);
  else if (after.stashes.map((s) => s.id).join() !== before.stashes.map((s) => s.id).join()) parts.push("Stashes changed");
  const unread = failed(after).map((part) => PART_NAMES[part]);
  if (unread.length) parts.push(`Couldn’t read the ${unread.length > 1 ? `${unread.slice(0, -1).join(", ")} and ${unread.at(-1)}` : unread[0]}`);
  return { text: parts.length ? parts.join(" · ") : "Nothing new", partial: unread.length > 0 };
}

/** Which files are changed, staged or not. Staging part of a file changes no file and no list:
 *  `changesStamp` has what is staged. Not the line counts, which come after the list. */
function sameChanges(a: History["changes"], b: History["changes"]): boolean {
  if (a === b) return true;
  if (!a || !b) {
    const files = a ?? b;
    return !files || !files.staged.length && !files.unstaged.length && !files.conflicted.length;
  }
  const sameFiles = (left: FileChange[], right: FileChange[]) => left.length === right.length &&
    left.every((file, i) => file.path === right[i].path && file.oldPath === right[i].oldPath && file.status === right[i].status);
  return sameFiles(a.staged, b.staged) && sameFiles(a.unstaged, b.unstaged) && sameFiles(a.conflicted, b.conflicted);
}

/** `next` with the commit rows it left out because `shown`, the history it was asked with, has
 *  them. The same key, the same rows: only the row of uncommitted changes comes anew.
 *  Otherwise `pieces` say which of `shown`'s rows stand where, between the new ones. */
export function withRows(next: History, shown: History | null): History {
  if (!shown) return next;
  // The backend can omit files the caller already has, while sending fresh refs and rows.
  if (!next.changes && next.snapshot && next.snapshot === shown.snapshot &&
    !next.problems.some(({ part }) => part === "changes")) next = { ...next, changes: shown.changes };
  if (next.same) {
    const commits = shown.rows[0]?.worktree ? shown.rows.slice(1) : shown.rows;
    return { ...next, rows: next.rows.length ? [...next.rows, ...commits] : commits, runs: shown.runs, leadIns: shown.leadIns };
  }
  if (!next.pieces.length) return next;
  const rows: HistoryRow[] = [];
  let fresh = 0;
  for (const piece of next.pieces) {
    for (let k = 0; k < piece.len; k++) rows.push(piece.known === null ? next.rows[fresh++] : shown.rows[piece.known + k]);
  }
  return { ...next, rows, pieces: [] };
}

// Tauri replaces the previous read in a lane. Stop only when no replacement
// follows in this flush, and never let a delayed Stop reach the next request.
export class ReadLane {
  #current?: { owner: object };
  #stopping?: Promise<void>;
  readonly #stop: () => Promise<void>;
  constructor(stop: () => Promise<void>) { this.#stop = stop; }

  async run<T>(start: () => Promise<T>, done: (value: T) => void, failed: (error: unknown) => void, owner: object = this) {
    const mine = this.#current = { owner };
    if (this.#stopping) await this.#stopping;
    if (this.#current !== mine) return;
    try {
      const result = await start();
      if (this.#current === mine) done(result);
    } catch (error) {
      if (this.#current === mine) failed(error);
    } finally {
      if (this.#current === mine) this.#current = undefined;
    }
  }

  cancel(owner: object = this) {
    if (this.#current?.owner !== owner) return;
    this.release();
  }

  /** A finished page can still own a backend cursor in this lane. */
  release() {
    this.#current = undefined;
    if (this.#stopping) return;
    queueMicrotask(() => {
      if (!this.#current && !this.#stopping) {
        this.#stopping = this.#stop().catch(() => {}).finally(() => { this.#stopping = undefined; });
      }
    });
  }
}
