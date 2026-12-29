// The graph's straight lines come as runs over many rows (see `Run`), apart from each row's own
// segments. This puts a row's lines back together for drawing.

import type { History, Label, Run, Segment } from "./types";

export const GRAPH_FIRST_LANE_X = 20;

export type HistoryLabel = Label & { pairedRemote?: string };

function remoteBranch(name: string, remotes: string[]): string {
  const remote = remotes.find((r) => name.startsWith(r + "/"));
  return name.slice((remote?.length ?? name.indexOf("/")) + 1);
}

/** Fit a local tip and its matching remote together. Other remotes keep their own labels. */
export function historyLabels(labels: Label[], remotes: string[]): HistoryLabel[] {
  if (!labels.some((l) => l.kind === "local") || !labels.some((l) => l.kind === "remote")) return labels;
  const pairs = new Map<string, Label>();
  for (const label of labels) {
    if (label.kind !== "remote") continue;
    const branch = remoteBranch(label.name, remotes);
    if (!pairs.has(branch)) pairs.set(branch, label);
  }
  const paired = new Set<Label>();
  return labels.map((label) => {
    const remote = label.kind === "local" && pairs.get(label.name);
    if (!remote) return label;
    paired.add(remote);
    return { ...label, pairedRemote: remote.name };
  }).filter((label) => !paired.has(label));
}

/** A lane can keep its name below the tip. Only refs on this row get tip badges. */
export function commitBranch(labels: Label[], branch: string | null, remotes: string[]): HistoryLabel | undefined {
  const tips = historyLabels(labels, remotes);
  return tips.find((l) => l.kind === "local" && l.head)
    ?? tips.find((l) => l.kind === "local" && l.name === branch)
    ?? tips.find((l) => l.kind === "remote" && (l.name === branch || remoteBranch(l.name, remotes) === branch));
}

/** Rows per bucket of the run index. */
const BLOCK = 64;

/** The runs over each block of rows, to find the ones over a row without going through them all. */
export class RunIndex {
  #blocks: Run[][] = [];

  constructor(runs: Run[]) {
    for (const run of runs) {
      for (let b = Math.floor(run.first / BLOCK); b <= Math.floor(run.last / BLOCK); b++) (this.#blocks[b] ??= []).push(run);
    }
  }

  /** The runs over `row`, in their order. */
  at(row: number): Run[] {
    return (this.#blocks[Math.floor(row / BLOCK)] ?? []).filter((run) => run.first <= row && row <= run.last);
  }
}

const indexes = new WeakMap<History, RunIndex>();

/** Every line of row `row` of `history`: the runs over it, then its own segments. */
export function segmentsAt(history: History, row: number): Segment[] {
  let index = indexes.get(history);
  if (!index) indexes.set(history, (index = new RunIndex(history.runs)));
  const own = history.rows[row]?.graph.segments ?? [];
  const runs = index.at(row);
  if (!runs.length) return own;
  return [...runs.map((r) => ({ from: r.column, to: r.column, color: r.color, dashed: r.dashed, thick: r.thick })), ...own];
}

type GraphRow = {
  column: number;
  y: number;
  outgoingY: number;
  nextY: number;
  segments: (Segment & { opacity: number })[];
};
type GraphPath = Segment & { opacity: number; d: string };

/** Separate SVG end caps can leave seams. Continue solid strokes past other lanes' nodes. */
export function graphPaths(rows: GraphRow[], x: (column: number) => number): GraphPath[][] {
  let incoming = new Map<number, GraphPath>();
  return rows.map(({ column, y, outgoingY, nextY, segments }) => {
    const paths: GraphPath[] = [];
    const next = new Map<number, GraphPath>();
    for (const seg of segments) {
      const passing = seg.from !== column && !seg.dashed;
      const start = x(seg.from);
      let path = passing ? incoming.get(seg.from) : undefined;
      if (!path || path.color !== seg.color || path.thick !== seg.thick || path.opacity !== seg.opacity) {
        path = { ...seg, d: `M${start} ${passing ? y : outgoingY}` };
        paths.push(path);
      }
      if (passing && outgoingY !== y) path.d += `V${outgoingY}`;
      if (seg.from === seg.to) {
        path.d += `V${nextY}`;
      } else {
        const mid = (outgoingY + nextY) / 2;
        const end = x(seg.to);
        path.d += `C${start} ${mid} ${end} ${mid} ${end} ${nextY}`;
      }
      incoming.delete(seg.from);
      if (!seg.dashed) next.set(seg.to, path);
    }
    incoming = next;
    return paths;
  });
}

/** Rightmost lane column passing vertically alongside row `row` (for inline file list inset). */
export function maxPassingColumn(history: History, row: number, column: number): number {
  let maxCol = column;
  for (const seg of segmentsAt(history, row)) {
    if (seg.from > maxCol) maxCol = seg.from;
  }
  return maxCol;
}

const focusedViews = new WeakMap<History, History>();

/** `history` as Current Branch Only shows it: only the rows of its `focus`, with their own graph.
 *  Labels take the color of the line they sit on there. The whole history when it has no focus. */
export function focusedView(history: History): History {
  const focus = history.focus;
  if (!focus) return history;
  let view = focusedViews.get(history);
  if (!view) {
    const rows = focus.rows.map((index, k) => {
      const row = history.rows[index];
      const graph = focus.graph[k];
      const labels = row.labels.some((l) => l.color !== graph.color) ? row.labels.map((l) => ({ ...l, color: graph.color })) : row.labels;
      return { ...row, graph, labels };
    });
    view = { ...history, rows, runs: focus.runs, leadIns: focus.leadIns };
    focusedViews.set(history, view);
  }
  return view;
}
