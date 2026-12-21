// What the diff column of Changes shows, and how it follows the files as they are staged,
// unstaged and committed.

import type { FileChange, Side, WorktreeSummary } from "./types";

/** Give each section a fair share and redistribute anything a short section doesn't need. */
export function shareDiffBudget(total: number, demands: readonly number[]): number[] {
  const sections = demands.map((demand, index) => ({ demand, index })).sort((a, b) => a.demand - b.demand);
  const budgets = Array<number>(sections.length);
  let left = total;
  for (const [i, { demand, index }] of sections.entries()) {
    const share = Math.min(demand, Math.floor(left / (sections.length - i)));
    budgets[index] = share;
    left -= share;
  }
  return budgets;
}

export type WorktreeCounts = Omit<WorktreeSummary, "unknown"> & { listed?: number; lists?: number };

export function worktreeCountParts({ files, staged, unstaged, untracked, conflicted, listed, lists }: WorktreeCounts): { text: string; warn?: boolean }[] {
  if (!files) return [{ text: "No changes" }];
  const parts: { text: string; warn?: boolean }[] = [{ text: `${files} ${files === 1 ? "file" : "files"}` }];
  if (conflicted) parts.push({ text: `${conflicted} conflicted`, warn: true });
  parts.push({ text: `${staged} staged` }, { text: `${unstaged} unstaged` });
  if (listed) parts.push({ text: `${listed} in ${lists === 1 ? "a changelist" : `${lists} changelists`}` });
  if (untracked) parts.push({ text: `${untracked} untracked` });
  return parts;
}

/** One staging action can take files from both ordinary groups, or the share
 *  belonging to one named list. Never fall back to unrelated files on a mixed pick. */
export function commitStageOffer(
  tracked: FileChange[], untracked: FileChange[], picked: FileChange[], fresh: FileChange[], filtering: boolean,
  lists: { group: `cl:${string}`; files: FileChange[] }[] = [],
) {
  const selected = picked.length + fresh.length;
  if (lists.length) {
    if (lists.length > 1 || selected) return "multiple";
    return { ...lists[0], label: "Stage Selected" };
  }
  const files = selected ? [...picked, ...fresh] : (tracked.length ? tracked : untracked);
  if (!files.length) return null;
  const group = files[0].status === "untracked" ? "untracked" : "unstaged";
  const label = selected ? "Stage Selected" : filtering ? "Stage Shown"
    : files.length === 1 ? "Stage 1 File" : `Stage All ${files.length} Files`;
  return { group, files, label } as const;
}

export const NO_COMMIT_FILES = "No files will be committed";

export interface CommitFooterState {
  staged: number;
  amend: boolean;
  amendedCount: number;
  changelist: { name: string; files: number } | null;
  empty?: boolean;
  conflicted?: number;
  summary?: string;
}

export function conflictStatus(files: number): string {
  return `${files.toLocaleString()} ${files === 1 ? "file has" : "files have"} conflicts`;
}

export function commitFooterText({ staged, amend, amendedCount, changelist, empty, conflicted, summary }: CommitFooterState): string {
  if (conflicted) return conflictStatus(conflicted);
  const count = (n: number) => `${n.toLocaleString()} ${n === 1 ? "file" : "files"}`;
  let status: string;
  if (empty) {
    status = NO_COMMIT_FILES;
  } else if (amend) {
    if (changelist) status = `Amending · ${changelist.name} (${count(changelist.files)})`;
    else status = staged ? `Amending · ${count(amendedCount)}` : "Amending · Message only";
  } else if (changelist) {
    status = changelist.files ? `${changelist.name} · ${count(changelist.files)}` : `“${changelist.name}” has no changes`;
  } else {
    status = staged ? `${staged.toLocaleString()} staged ${staged === 1 ? "file" : "files"}` : "Nothing staged yet";
  }
  const draft = summary?.trim();
  return draft ? `${status} · “${draft}”` : status;
}

export function commitFilePaths(staged: readonly { path: string }[], last: readonly { path: string }[]) {
  const paths = staged.map(file => file.path);
  if (!paths.length || !last.length) return paths;
  const unique = new Set(paths);
  for (const file of last) unique.add(file.path);
  return [...unique];
}

/** Short single-line preview of filenames that go into the commit. */
export function commitFilePreview(paths: readonly string[], max = 3): string {
  if (!paths.length) return "";
  const names = paths.slice(0, max).map((path) => path.slice(path.lastIndexOf("/") + 1));
  if (paths.length <= max) return names.join(", ");
  return `${names.join(", ")} +${paths.length - max} more`;
}

/** Full tooltip listing commit target paths and the jump hint. */
export function commitFileTooltip(paths: readonly string[], heading: string, maxListed = 20): string {
  const listed = paths.slice(0, maxListed);
  const extra = paths.length > maxListed ? `\n…and ${paths.length - maxListed} more` : "";
  return `${heading}\n${listed.join("\n")}${extra}\n\nClick to review in diff`;
}

export interface PostStageContext {
  kind: "stage" | "stageHunk" | "stageChangelist";
  group: "unstaged" | "untracked" | "changelist";
  listId: string | null;
  stagedPaths: ReadonlySet<string>;
  stillUnstaged: boolean;
  bulk: boolean;
  fromBanner: boolean;
  formOpen: boolean;
  overview: boolean;
  graphHidden: boolean;
  shown: Shown | null;
  nextUnstaged: Shown | null;
  remaining: {
    staged: number;
    /** Includes edits assigned to named changelists. */
    unstaged: readonly FileChange[];
    conflicted: number;
    groupCount: number;
  };
}

export type PostStageDecision =
  | { action: "stay"; foldAllStaged: boolean }
  | { action: "show"; next: Shown; foldAllStaged: boolean };

/** Choose where the diff column lands and whether existing staged files collapse after staging. */
export function postStageTransition(ctx: PostStageContext): PostStageDecision {
  if (ctx.remaining.staged === 0) return { action: "stay", foldAllStaged: false };
  if (ctx.kind === "stageHunk" && ctx.stillUnstaged) return { action: "stay", foldAllStaged: false };

  const { unstaged, conflicted } = ctx.remaining;
  const stagedLastEverything = conflicted === 0 && unstaged.length === 0;
  const stagedLastTracked =
    ctx.group === "unstaged" && conflicted === 0 && unstaged.every((file) => file.status === "untracked");

  if (ctx.bulk || stagedLastTracked || stagedLastEverything) {
    if (ctx.overview && (stagedLastEverything || ctx.graphHidden)) {
      return { action: "stay", foldAllStaged: true };
    }
    return { action: "show", next: { kind: "all", side: "staged" }, foldAllStaged: true };
  }

  const stagedCurrentOpenFile =
    !ctx.overview &&
    ctx.shown?.kind === "file" &&
    ctx.shown.side === "unstaged" &&
    ctx.stagedPaths.has(ctx.shown.path);

  if (stagedCurrentOpenFile) {
    if (ctx.formOpen || ctx.fromBanner) {
      return { action: "show", next: { kind: "all", side: "staged" }, foldAllStaged: false };
    }
    if (ctx.nextUnstaged) {
      return { action: "show", next: ctx.nextUnstaged, foldAllStaged: false };
    }
    return { action: "show", next: { kind: "all", side: "staged" }, foldAllStaged: false };
  }

  const stagedOpenGroup =
    !ctx.overview &&
    ctx.shown?.kind === "all" &&
    ctx.shown.side === "unstaged" &&
    (ctx.group === "untracked"
      ? !!ctx.shown.untracked
      : ctx.group === "unstaged"
        ? !ctx.shown.untracked && !ctx.shown.list
        : ctx.shown.list === ctx.listId);

  if (stagedOpenGroup && ctx.remaining.groupCount === 0) {
    return { action: "show", next: { kind: "all", side: "staged" }, foldAllStaged: false };
  }

  return { action: "stay", foldAllStaged: false };
}

/** One file on one side of the staging area, several files of one list selected together, or
 *  every file of a side: the unstaged edits, the new files git does not track yet (`untracked`),
 *  or the next commit. `list`: of the unstaged ones, the changelist they are in. */
export type Shown =
  | { kind: "file"; path: string; side: Side; list?: string | null }
  | { kind: "files"; paths: string[]; side: Side; untracked?: boolean; list?: string | null }
  | { kind: "all"; side: Side; untracked?: boolean; list?: string | null };

export interface Lists {
  unstaged: FileChange[];
  staged: FileChange[];
  conflicted: FileChange[];
}

export function sameShown(a: Shown | null, b: Shown | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind || a.side !== b.side || (a.list ?? null) !== (b.list ?? null)) return false;
  if (a.kind === "file") return a.path === (b as typeof a).path;
  if (a.kind === "files") return a.paths.join("\0") === (b as typeof a).paths.join("\0");
  return !!a.untracked === !!(b as typeof a).untracked;
}

/** What Changes opens on: the edits not staged yet, else the next commit, else the first new file. */
export function firstShown(lists: Lists): Shown | null {
  if (lists.conflicted.length || lists.unstaged.some((f) => f.status !== "untracked")) return { kind: "all", side: "unstaged" };
  if (lists.staged.length) return { kind: "all", side: "staged" };
  const fresh = lists.unstaged[0];
  return fresh ? { kind: "file", path: fresh.path, side: "unstaged" } : null;
}

/** What stays shown after the files were read again. A file stays on its side while it has
 *  changes there; staged or unstaged whole, it is shown where it went. A file with no changes
 *  left gives way to what Changes opens on. Every file of a side stays, even with none left:
 *  the column then says so. */
export function keepShown(shown: Shown | null, lists: Lists): Shown | null {
  if (!shown) return firstShown(lists);
  if (shown.kind === "all") return shown;
  if (shown.kind === "files") {
    // Files of a selection that left its side drop out of it; once none is left, the list they
    // were in is shown.
    const there = new Set((shown.side === "staged" ? lists.staged : lists.unstaged).map((f) => f.path));
    const paths = shown.paths.filter((p) => there.has(p));
    if (paths.length > 1) return paths.length === shown.paths.length ? shown : { ...shown, paths };
    if (paths.length) return { kind: "file", path: paths[0], side: shown.side };
    return shown.untracked ? { kind: "all", side: shown.side, untracked: true } : { kind: "all", side: shown.side };
  }
  const has = (side: Side) => (side === "staged" ? lists.staged : [...lists.conflicted, ...lists.unstaged]).some((f) => f.path === shown.path);
  if (has(shown.side)) return shown;
  const other: Side = shown.side === "staged" ? "unstaged" : "staged";
  if (has(other)) return { kind: "file", path: shown.path, side: other };
  return firstShown(lists);
}

/** The one `by` away from `shown` in `seq`, round from the last to the first when `wrap` is on;
 *  undefined past either end, or when `seq` is empty. */
export function stepShown(seq: Shown[], shown: Shown | null, by: 1 | -1, wrap: boolean): Shown | undefined {
  if (!seq.length) return undefined;
  const at = seq.findIndex((s) => sameShown(s, shown));
  const to = at < 0 ? (by > 0 ? 0 : seq.length - 1) : at + by;
  if (to < 0 || to >= seq.length) return wrap ? seq[(to + seq.length) % seq.length] : undefined;
  return seq[to];
}

/** The files picked after a Shift-click on `path`: every file from `anchor` to it is added. When
 *  either is not in `order` (folded away, filtered out), only `path` is. */
export function pickRange(order: string[], picked: string[], anchor: string | null, path: string): string[] {
  const from = anchor === null ? -1 : order.indexOf(anchor);
  const to = order.indexOf(path);
  const span = from >= 0 && to >= 0 ? order.slice(Math.min(from, to), Math.max(from, to) + 1) : [path];
  const have = new Set(picked);
  return [...picked, ...span.filter((p) => !have.has(p))];
}

/** The file Stage & Next File opens after staging `path`: the one below it in `order`, else the
 *  one above; null when `path` was the only one. */
export function nextAfter(order: string[], path: string): string | null {
  const at = order.indexOf(path);
  if (at < 0) return order[0] ?? null;
  return order[at + 1] ?? order[at - 1] ?? null;
}

/** `file` as its row shows its changed lines. The history lists the files before their lines are
 *  counted (`counted` false): then the file's diff on screen, by "side:path" in `shown`, has
 *  them, and a file without one gives null until the counts come. A conflicted file or a
 *  submodule has no counts to wait for. */
export function countedFile(file: FileChange, counted: boolean, shown: Map<string, FileChange>, side: Side): FileChange | null {
  if (counted || file.status === "conflicted" || file.submodule) return file;
  return shown.get(`${side}:${file.path}`) ?? null;
}

/** Changed lines, "+12 −3", or what the change is when it has none; "…" while not counted
 *  (null), never "no lines". */
export function lineCounts(file: FileChange | null): string {
  if (!file) return "…";
  if (file.binary) return "binary";
  if (file.uncounted) return "new";
  const parts = [file.additions ? `+${file.additions}` : "", file.deletions ? `−${file.deletions}` : ""].filter(Boolean);
  return parts.length ? parts.join(" ") : "no lines";
}
