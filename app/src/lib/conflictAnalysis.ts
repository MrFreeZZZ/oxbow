import { rowsOf } from "./diffRows.ts";
import type { ConflictRow } from "./conflictRows";
import type { ConflictDiff, ConflictSide, FileDiff, Hunk } from "./types";

export type Version = "base" | ConflictSide;
export type Inspector = { side: Version; view: "History" | "Blame"; direct?: boolean };
export type LineRange = { start: number; end: number };

export function emptyComparison(diff: ConflictDiff, subject: string, match = "No changes in this range.") {
  if (diff.beforeExists === diff.afterExists) return match;
  return diff.afterExists
    ? subject + " keeps an empty file that is missing on this side."
    : subject + " deletes the empty file.";
}

export function versionRange(row: ConflictRow | undefined, side: Version, numbers: (number | null)[]): LineRange | null {
  if (!row || row.k === null) return null;
  const start = side === "base" ? numbers[row.k] : row.first[side];
  return start ? { start, end: start + row[side].length - 1 } : null;
}

// A whole-file comparison has one hunk. A deletion can have no line on
// the right, and an insertion none on the left. Never highlight its neighbour.
export function comparisonRows(hunk: Hunk, base: LineRange | null, side: LineRange | null) {
  const inside = (n: number | null, r: LineRange | null) => n !== null && r && n >= r.start && n <= r.end;
  const rows = rowsOf(hunk, hunk.lines.length, true);
  let first = -1;
  let last = -1;
  rows.forEach(({ left, right }, i) => {
    if ((left !== null && inside(hunk.lines[left].oldLine, base)) ||
        (right !== null && inside(hunk.lines[right].newLine, side))) {
      if (first < 0) first = i;
      last = i;
    }
  });
  return first < 0 ? null : { first, last };
}

export function analysisDiff(path: string, hunks: Hunk[]): FileDiff {
  let additions = 0, deletions = 0;
  for (const hunk of hunks) for (const line of hunk.lines) {
    if (line.kind === "added") additions++;
    if (line.kind === "removed") deletions++;
  }
  return {
    file: { path, oldPath: null, status: "modified", binary: false, additions, deletions },
    hunks, old: null, new: null, tooLarge: false, limited: false,
  };
}
