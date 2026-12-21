import { compileFileFilter, type FileFilterState } from "./fileFilter.ts";
import type { CompareCommit, CompareFile, Comparison, FileChange, FileDiff, FileStatus } from "./types";

export type CompareSelection = { id: string; path: string | null };
export const summarySelection: CompareSelection = { id: "", path: null };

type SnapshotIds = Pick<Comparison, "baseId" | "targetId">;

// Excluded conflicts can change without altering the staged tree.
export function workingSnapshotChanged(shown: SnapshotIds, excluded: string[], next: SnapshotIds, unmerged: string[]) {
  return shown.baseId !== next.baseId || shown.targetId !== next.targetId ||
    excluded.length !== unmerged.length || excluded.some((path, i) => path !== unmerged[i]);
}

export const showCommitSearch = (count: number) => count >= 5;

// The comparison runs Base → Compare. A rename undone in this direction
// belongs to the path on Base, even if several renames were combined.
export function compareOrigin(file: CompareFile) {
  const path = file.onlyBase && file.status === "renamed" ? file.oldPath ?? file.path : file.path;
  return { path, commit: file.last };
}

export function compareGroups(c: Comparison, search: string) {
  const needle = search.trim().toLowerCase();
  const matches = (row: CompareCommit) => !needle ||
    [row.summary, row.authorName, row.id].some(value => value.toLowerCase().includes(needle));
  return [
    { side: "target", rows: c.ahead.filter(matches), total: c.aheadCount, loaded: c.ahead.length },
    { side: "base", rows: c.behind.filter(matches), total: c.behindCount, loaded: c.behind.length },
  ].filter(g => g.total && (!needle || g.rows.length));
}

const order: FileStatus[] = ["modified", "added", "deleted", "renamed", "copied", "untracked", "conflicted"];

// Keep Git's order within each section. Page offsets always refer to the unfiltered Git list.
export function compareFiles(files: readonly FileChange[], query: FileFilterState) {
  const visible = files.filter(compileFileFilter(query));
  return visible.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
}

export function lineTotals(files: FileChange[]) {
  return files.reduce((total, f) => ({ add: total.add + f.additions, del: total.del + f.deletions }), { add: 0, del: 0 });
}

/** Keep eight recent pages plus any additional ones still displayed by DiffView. */
export function comparisonPages(cache: Map<string, FileDiff>) {
  const pages = new Set<Set<string>>();
  const owner = new Map<string, Set<string>>();

  function trim(showing: readonly FileChange[]) {
    if (showing.length === 1) {
      const current = owner.get(showing[0].path);
      if (current) {
        pages.delete(current);
        pages.add(current);
      }
    }
    if (pages.size <= 8) return;
    const displayed = new Set(showing.map(file => owner.get(file.path)));
    for (const page of pages) {
      if (pages.size <= 8) break;
      if (displayed.has(page)) continue;
      pages.delete(page);
      for (const path of page) {
        owner.delete(path);
        cache.delete(path);
      }
    }
  }

  return {
    add(diffs: FileDiff[], showing: readonly FileChange[]) {
      const page = new Set<string>();
      for (const diff of diffs) {
        // Filtered ranges may overlap earlier pages. Transfer the path to its newest page.
        const { path } = diff.file;
        const previous = owner.get(path);
        if (previous?.delete(path) && !previous.size) pages.delete(previous);
        page.add(path);
        owner.set(path, page);
        cache.set(path, diff);
      }
      if (page.size) pages.add(page);
      trim(showing);
    },
    trim,
    clear() {
      owner.clear();
      cache.clear();
      pages.clear();
    },
  };
}

export function compareSections(files: FileChange[], loaded: ReadonlyMap<string, FileDiff>) {
  const groups = new Map<FileStatus, { status: FileStatus; paths: string[]; diffs: FileDiff[]; next: string | null }>();
  for (const { status, path } of files) {
    let group = groups.get(status);
    if (!group) {
      group = { status, paths: [], diffs: [], next: null };
      groups.set(status, group);
    }
    group.paths.push(path);
    const diff = loaded.get(path);
    if (diff) group.diffs.push(diff);
    else group.next ??= path;
  }
  return [...groups.values()];
}

// A comparison can undo a base-side change, combine many edits, or show a different
// rename. A commit action must use that commit's own status and paths.
export function originalChange(files: FileChange[], path: string) {
  const exact = files.find(f => f.path === path);
  if (exact) return exact;
  const renamed = files.filter(f => f.status === "renamed" && f.oldPath === path);
  return renamed.length === 1 ? renamed[0] : undefined;
}

/** Prepare replacement pages before switching a live working comparison to a new tree. */
export type PreparedDiff = { counts: FileChange[]; diffs: Map<string, FileDiff>; settings: string };

export function workingFileOrigin(file: FileChange, base: string) {
  return file.status === "added" || file.status === "untracked" ? null : { path: file.oldPath ?? file.path, commit: base };
}
