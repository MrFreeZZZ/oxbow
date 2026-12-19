import { fileText, partial, type Decision, type FileEnd, type PartialResult, type Sides, type Written } from "./conflicts.ts";
import type { ConflictRow } from "./conflictRows";
import type { ConflictSide, Chunk } from "./types";

export type Snapshot = { choices: Decision[]; edits: Record<number, string[]> };
export type Session = { now: Snapshot; past: Snapshot[]; future: Snapshot[] };

export function record(session: Session, now: Snapshot): Session {
  return { now, past: [...session.past.slice(-99), session.now], future: [] };
}

export function travel(session: Session, redo: boolean): Session {
  const { past, future, now } = session;
  const next = (redo ? future : past).at(-1);
  if (!next) return session;
  return redo ? { now: next, past: [...past, now], future: future.slice(0, -1) } : { now: next, past: past.slice(0, -1), future: [...future, now] };
}

export function advance<T>(choices: readonly T[], active: number, by: number, visit = (item: T) => item === null) {
  for (let n = 1; n <= choices.length; n++) {
    const k = (active + n * by + choices.length) % choices.length;
    if (visit(choices[k])) return k;
  }
  return -1;
}

export const hasBoth = (d: Decision) => d === "both" || (typeof d === "object" && !!d?.order);

// v1 left is incoming in a merge, upstream in a rebase. Grid positions always follow Git stages.
export function choose(row: ConflictRow, d: Decision, side: ConflictSide | "both", sides: Pick<Sides, "left"> = { left: "theirs" }): Decision {
  const single = side === sides.left ? "left" : "right";
  if (side !== "both") {
    if (!d) return single;
    if (d === "base") return null;
    if (hasBoth(d)) return single === "left" ? "right" : "left";
    if (d === single || typeof d === "object") return null;
  }
  // A second click adds to the first side. Bulk Both always starts with stage 2.
  return takeBoth(row, side === "ours");
}

export function takeBoth(row: ConflictRow, reverse: boolean): Written {
  return reverse
    ? { lines: [...row.theirs, ...row.ours], order: "theirsThenOurs" }
    : { lines: [...row.ours, ...row.theirs], order: "oursThenTheirs" };
}

export function checkLine(selection: number[], index: number, anchor?: number): number[] {
  const values = new Set(selection);
  if (anchor !== undefined) {
    for (let i = Math.min(anchor, index); i <= Math.max(anchor, index); i++) values.add(i);
  } else if (values.has(index)) values.delete(index);
  else values.add(index);
  return [...values].sort((a, b) => a - b);
}

/** A checked arrow appends to the live result, even if the other side was already taken whole. */
export function addLines(row: ConflictRow, d: Decision, sides: Sides, side: ConflictSide, checked: number[], at?: number): PartialResult {
  const existing = d === "left" || d === "right" ? sides[d] : null;
  const lines = existing ? row[existing] : typeof d === "object" && d ? d.lines : [];
  const sources = partial(d) ? d.sources : lines.map(() => existing);
  const added = checked.length ? checked.map(n => row[side][n]) : row[side];
  const index = at ?? lines.length;
  return {
    lines: [...lines.slice(0, index), ...added, ...lines.slice(index)],
    sources: [...sources.slice(0, index), ...added.map(() => side), ...sources.slice(index)],
  };
}

export function removeLines(d: PartialResult, side: ConflictSide): PartialResult | null {
  const lines = d.lines.filter((_, i) => d.sources[i] !== side);
  return lines.length ? { lines, sources: d.sources.filter(s => s !== side) } : null;
}

export function documentText(rows: ConflictRow[], state: Snapshot, sides: Sides, file: FileEnd) {
  const chunks: Chunk[] = rows.map((r, i) =>
    r.k === null ? { kind: "same", lines: state.edits[i] ?? r.result } : { kind: "conflict", ours: r.ours, theirs: r.theirs, base: r.base },
  );
  return fileText(chunks, state.choices, sides, false, file);
}
