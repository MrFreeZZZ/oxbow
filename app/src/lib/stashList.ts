import { fileTree, type FileTreeRow } from "./fileTree.ts";
import { historyFileKey } from "./historyFiles.ts";
import { filesBrief } from "./stashFilter.ts";
import type { StashFilesData } from "./stashView.ts";
import type { FileChange } from "./types.ts";

// Counts belong to immutable metadata. Filtering only changes the three preview names.
function summarize(files: StashFilesData) {
  let add = 0, del = 0;
  const paths: string[] = [];
  for (const group of [files.tracked, files.untracked]) {
    for (const file of group) {
      add += file.additions;
      del += file.deletions;
      paths.push(file.path);
    }
  }
  const totals = { add, del, count: paths.length };
  const brief = (words: string[]) => ({ ...totals, ...filesBrief(paths, words) });
  const initial = brief([]);
  let last: string[] | null = null, result = initial;
  return (words: string[]) => {
    if (!words.length) return initial;
    if (last !== words) {
      last = words;
      result = brief(words);
    }
    return result;
  };
}

const summaries = new WeakMap<StashFilesData, ReturnType<typeof summarize>>();

export function stashSummary(files: StashFilesData | null, words: string[]) {
  if (!files) return null;
  let summary = summaries.get(files);
  if (!summary) summaries.set(files, summary = summarize(files));
  return summary(words);
}

export type StashFileRow = FileTreeRow<FileChange> | {
  kind: "untracked"; key: string; depth: 0; parent: null; name: "Untracked"; open: boolean; files: FileChange[];
};

/** A single virtual window includes the Untracked heading, folders and files. */
export function stashFileRows(id: string, files: StashFilesData, tree: boolean, closed?: ReadonlySet<string>): StashFileRow[] {
  const section = (items: FileChange[], group: string): FileTreeRow<FileChange>[] => tree
    ? fileTree(items, group, closed)
    : items.map((file) => ({ kind: "file", file, key: historyFileKey(group, file.path), parent: null, depth: 0 }));
  const rows: StashFileRow[] = section(files.tracked, historyFileKey(id, "tracked"));
  if (files.untracked.length) {
    const key = historyFileKey(id, "untracked");
    const open = !closed?.has(key);
    rows.push({ kind: "untracked", key, depth: 0, parent: null, name: "Untracked", open, files: files.untracked });
    if (open) {
      for (const row of section(files.untracked, key)) {
        rows.push({ ...row, depth: row.depth + 1, parent: row.parent ?? key });
      }
    }
  }
  return rows;
}

/** An explicit jump (e.g. Show file in the conflict banner) may cross several closed folders. */
export function revealStashPath(id: string, untracked: boolean, closed: ReadonlySet<string>, path: string) {
  const next = new Set(closed);
  const group = historyFileKey(id, untracked ? "untracked" : "tracked");
  if (untracked) next.delete(group);
  for (let slash = path.indexOf("/"); slash >= 0; slash = path.indexOf("/", slash + 1)) {
    next.delete(JSON.stringify([group, "folder", path.slice(0, slash)]));
  }
  return next;
}
