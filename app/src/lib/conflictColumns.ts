import type { ChangeSet, Text } from "@codemirror/state";
import type { DiffTone } from "./diffInk.svelte";
import { partial, type LineOrigin } from "./conflicts.ts";
import type { Snapshot } from "./conflictSession";

export type Segment = {
  lines: string[];
  first: number;
  k: number | null;
  tone: DiffTone;
  other?: string[];
};

/** A column contains real lines only. Opening a marker for typing temporarily
 * gives that one empty segment a caret line, outside the persisted snapshot. */
export function columnDoc(parts: Segment[], editing = -1) {
  const starts: number[] = [];
  const owners: number[] = [];
  const lines: string[] = [];
  for (const [i, part] of parts.entries()) {
    starts.push(lines.length);
    for (const line of i === editing && !part.lines.length ? [""] : part.lines) {
      owners.push(i);
      lines.push(line);
    }
  }
  starts.push(lines.length);
  return { parts, starts, owners, text: lines.join("\n") };
}
export type ColumnDoc = ReturnType<typeof columnDoc>;

/** Map changed lines back to decisions, even when a selection crosses several
 * source blocks. An unresolved gap has no line and never consumes typed text. */
export function editResult(model: ColumnDoc, state: Snapshot, before: Text, after: Text, changes: ChangeSet, origins?: (k: number) => LineOrigin[]): Snapshot {
  const owners = model.owners;
  const next = new Array<number>(after.lines);
  let old = 0,
    dest = 0;
  changes.iterChanges((from, to, start, end) => {
    const first = before.lineAt(from).number - 1;
    const last = before.lineAt(to).number - 1;
    const a = after.lineAt(start).number - 1;
    const b = after.lineAt(end).number - 1;
    while (dest < a) next[dest++] = owners[old++];
    const owner = owners[first] ?? 0;
    for (let n = a; n <= b; n++) next[n] ??= owner;
    // Keep an untouched suffix with its original block after a multiline paste.
    if (b > a || (from === before.lineAt(from).from && start === end && to === before.lineAt(to).from)) next[b] = owners[last] ?? owner;
    old = last + 1;
    dest = b + 1;
  });
  while (dest < next.length) next[dest++] = owners[old++];
  const values = model.parts.map((): string[] => []);
  if (after.length) {
    for (let i = 0; i < after.lines; i++) values[next[i]].push(after.line(i + 1).text);
  }
  const choices = [...state.choices];
  const edits = { ...state.edits };
  for (const [i, part] of model.parts.entries()) {
    const lines = values[i];
    if (!part.lines.length && lines.length === 1 && lines[0] === "") continue;
    if (part.lines.length === lines.length && lines.every((line, j) => line === part.lines[j])) continue;
    if (part.k === null) edits[i] = lines;
    else {
      const was = choices[part.k];
      const original = partial(was) ? was.sources : origins?.(part.k);
      if (!original?.length) {
        choices[part.k] = partial(was) ? { lines, sources: lines.map(() => null) } : { lines };
        continue;
      }
      // Map unchanged lines by position, never by value alone: identical lines
      // can come from different stages. Edited or newly typed lines are manual.
      const mappedLines = new Map<number, number>();
      const start = next.indexOf(i);
      if (start >= 0) {
        for (let j = 0; j < original.length; j++) {
          const line = before.line(model.starts[i] + j + 1);
          const from = changes.mapPos(line.from, 1);
          const mapped = after.lineAt(from);
          const index = mapped.number - 1 - start;
          if (mapped.from === from && lines[index] === line.text && mapped.to === changes.mapPos(line.to, -1)) mappedLines.set(index, j);
        }
      }
      choices[part.k] = partial(was)
        ? { lines, sources: lines.map((_, n) => was.sources[mappedLines.get(n) ?? -1] ?? null) }
        : { lines, origins: lines.map((_, n) => original[mappedLines.get(n) ?? -1] ?? "manual") };
    }
  }
  return { choices, edits };
}

/** Combine adjacent empty segments into one spacer before the next real line.
 * The overlay supplies trailing space when a column ends early. */
export function alignRows(center: boolean[], sizes: number[][], lineHeight: number, resultActions: number[] = []) {
  // Reserve space under a partial result without adding a line to the document.
  const measured = sizes.map((column, j) => j === 1 ? column.map((h, i) => h + (resultActions[i] ?? 0)) : column);
  const heights = center.map((_, i) => Math.max(lineHeight, ...measured.map((column) => column[i] || 0)));
  const gaps = sizes.map((column, j) => {
    let pending = 0;
    return heights.map((height, i) => {
      const size = column[i] || 0;
      if (!size) {
        pending += height;
        return 0;
      }
      const extra = height - measured[j][i];
      const above = center[i] ? extra / 2 : 0;
      const gap = pending + above;
      pending = height - size - above;
      return gap;
    });
  });
  return { heights, gaps, measured };
}

// CodeMirror has no text line for an unresolved gap. Hit-test against the
// aligned row heights so every column selects the same conflict at this Y.
export function rowAtHeight(heights: number[], y: number) {
  if (y < 0) return -1;
  for (let i = 0; i < heights.length; i++) {
    y -= heights[i];
    if (y < 0) return i;
  }
  return -1;
}
