import { advance } from "./conflictSession.ts";
import { browseLiteral } from "./browseTree.ts";
import type { ColumnDoc } from "./conflictColumns";
import type { ConflictRow } from "./conflictRows";
import type { Decision, Sides } from "./conflicts";
import type { ConflictSide } from "./types";

export const columns = ["ours", "result", "theirs"] as const;
export type Column = (typeof columns)[number];
export type SearchArea = Column | "all";

export type ChangeMark = {
  row: number;
  k: number | null;
  line: number;
  status: "unresolved" | "partial" | "combined" | "base" | ConflictSide | "both" | "edited" | "merged" | "auto";
};

function status(d: Decision, sides: Sides): ChangeMark["status"] {
  if (!d) return "unresolved";
  if (d === "base") return "base";
  if (typeof d === "string") return d === "both" ? d : sides[d];
  if (d.sources) return "partial";
  if (d.combined) return "combined";
  return d.order ? "both" : d.merged ? "merged" : "edited";
}

export function changeMarks(rows: ConflictRow[], choices: Decision[], sides: Sides): ChangeMark[] {
  const marks: ChangeMark[] = [];
  rows.forEach(({ k, origin, first }, row) => {
    if (k === null && !origin) return;
    marks.push({ row, k, line: first.ours, status: k === null ? "auto" : status(choices[k], sides) });
  });
  return marks;
}

export function stepMark(marks: ChangeMark[], row: number, by: 1 | -1, all: boolean) {
  const selected = marks.findIndex((m) => m.row === row);
  const start = selected < 0 && by < 0 ? 0 : selected;
  const next = advance(marks, start, by, (m) => all || m.status === "unresolved" || m.status === "partial");
  return marks[next];
}

export function markPositions(heights: number[], marks: ChangeMark[]) {
  let total = 0;
  const centers = heights.map((height) => {
    total += height;
    return total - height / 2;
  });
  return marks.map(({ row }) => (100 * centers[row]) / total);
}

export type ColumnSearch = {
  offsets: readonly number[];
  length: number;
  active?: number;
  reveal?: number;
};

/** Walk aligned lines left to right. Only actual document lines contribute LF offsets.
 * Free-form review has no block alignment, so compare line numbers instead. */
export function findColumns(docs: Record<Column, ColumnDoc>, query: string, matchCase: boolean, review?: string) {
  const offsets: Record<SearchArea, number[]> = { all: [], ours: [], result: [], theirs: [] };
  if (!query) return offsets;
  const matcher = browseLiteral(query, matchCase);
  const starts = { ours: 0, result: 0, theirs: 0 };
  const plain = review !== undefined;
  const parts = (side: Column) => plain
    ? [{ lines: (side === "result" ? review : docs[side].text).split(/\r?\n/) }]
    : docs[side].parts;
  const sources = columns.map(parts);
  for (let i = 0; i < sources[0].length; i++) {
    const lines = sources.map((source) => source[i].lines);
    const length = Math.max(lines[0].length, lines[1].length, lines[2].length);
    // An empty marker opened for typing contributes a real, blank CodeMirror line.
    if (!plain && !lines[1].length && docs.result.starts[i + 1] > docs.result.starts[i]) starts.result++;
    for (let n = 0; n < length; n++) {
      for (let j = 0; j < columns.length; j++) {
        const side = columns[j];
        const line = lines[j][n];
        if (line === undefined) continue;
        for (let m = matcher.exec(line); m; m = matcher.exec(line)) {
          const from = starts[side] + m.index;
          offsets[side].push(from);
          // Keep the combined order as one number per hit, even for single-character searches.
          offsets.all.push(from * columns.length + j);
        }
        starts[side] += line.length + 1;
      }
    }
  }
  return offsets;
}

export function columnHit(matches: ReturnType<typeof findColumns>, area: SearchArea, index: number) {
  const value = matches[area][index];
  if (value === undefined) return;
  return area === "all"
    ? { side: columns[value % columns.length], from: Math.floor(value / columns.length) }
    : { side: area, from: value };
}

export function markLabel({ status }: ChangeMark, roles: [string, string]) {
  return {
    ours: roles[0], theirs: roles[1], unresolved: "Unresolved", partial: "In progress", combined: "Combined", both: "Both",
    base: "Base", edited: "Edited", merged: "Auto-merged", auto: "Auto-merged",
  }[status];
}

export function markColor({ status }: ChangeMark) {
  if (status === "unresolved" || status === "partial") return "var(--orange)";
  if (status === "auto") return "var(--text2)";
  return "var(--conflict-resolved)";
}
