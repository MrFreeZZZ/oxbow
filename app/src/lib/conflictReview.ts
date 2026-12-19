import { editsOf, linesOf, markedText, mergeConflict, partial, resultOpenEnd, toResolution, unresolved,
  type Decision, type FileEnd, type LineOrigin, type Sides } from "./conflicts.ts";
import { changedRow, changeStarts, rowsOf } from "./diffRows.ts";
import type { Snapshot } from "./conflictSession";
import type { ConflictRow } from "./conflictRows";
import type { Hunk, Resolution } from "./types";

export type Origin = LineOrigin | "pending";
export type ReviewDraft = { text: string | null; picks: Resolution[]; origins: (Origin | null)[] };

// Decisions can contain identical lines from different stages. Use the actual
// selection and order, including v1 Both, never a lookup by line content.
export function decisionOrigins(row: ConflictRow, d: Decision, sides: Sides): LineOrigin[] {
  if (!d) return [];
  if (d === "base") return row.base.map(() => "base");
  if (d === "left" || d === "right") return row[sides[d]].map(() => sides[d]);
  if (partial(d)) return d.sources.map(s => s ?? "manual");
  if (d === "both" || d.order) {
    const first = d === "both" ? sides.left : d.order === "oursThenTheirs" ? "ours" : "theirs";
    const second = first === "ours" ? "theirs" : "ours";
    return [...row[first].map(() => first), ...row[second].map(() => second)];
  }
  if (d.origins) return d.origins;
  if (d.merged) {
    const merged = mergeConflict({ kind: "conflict", ...row });
    if (merged && merged.length === d.lines.length && merged.every((l, i) => l.text === d.lines[i])) return merged.map(l => l.from);
  }
  return d.lines.map(() => d.combined ? "both" : "manual");
}

// Match unchanged runs around free-form edits with the same bounded diff used
// for automatic merges. Leave ambiguous lines unlabelled if it hits the limit.
function edited(before: string[], after: string[], origins: (Origin | null)[]) {
  const changes = editsOf(before, after);
  const next: (Origin | null)[] = [];
  if (!changes) return after.map(() => null);
  let at = 0;
  for (const change of changes) {
    for (; at < change.from; at++) next.push(origins[at]);
    for (let i = 0; i < change.lines.length; i++) next.push("manual");
    at = change.to;
  }
  for (; at < before.length; at++) next.push(origins[at]);
  return next;
}

export function reviewDraft(rows: ConflictRow[], state: Snapshot, sides: Sides, file: FileEnd, text?: string, plain = false): ReviewDraft {
  const origins: (Origin | null)[] = [];
  const lines: string[] = [];
  const picks: Resolution[] = [];
  const pending = state.choices.some(unresolved);
  // Large conflicts can exceed WebKit's argument limit for push(...lines).
  function append(content: string[], source: (Origin | null)[]) {
    for (let i = 0; i < content.length; i++) {
      if (pending || plain) lines.push(content[i]);
      origins.push(source[i] ?? null);
    }
  }
  for (const [i, row] of rows.entries()) {
    if (row.k === null) {
      const content = state.edits[i] ?? row.result;
      const source = row.result.map(() => row.origin ?? null);
      append(content, content === row.result ? source : edited(row.result, content, source));
      continue;
    }
    const d = state.choices[row.k] ?? null;
    const chunk = { kind: "conflict" as const, ...row };
    if (!d) {
      const markers = markedText([chunk], [null], sides, false).split("\n");
      for (const line of markers) {
        lines.push(line);
        origins.push("pending");
      }
    } else {
      const content = linesOf(chunk, d, sides)!;
      append(content, decisionOrigins(row, d, sides));
      if (!pending && text === undefined) picks.push(toResolution(d, sides, chunk));
    }
  }
  if (plain && text !== undefined) {
    const actual = text ? text.replaceAll("\r\n", "\n").replace(/\n$/, "").split("\n") : [];
    return { text, picks: [], origins: edited(lines, actual, origins) };
  }
  // An unfinished line selection shows the live lines, without the extra
  // Partial result / Base markers used only by Edit as Text.
  const value = pending ? lines.join("\n") + (!resultOpenEnd(file, state.choices, sides) && lines.length ? "\n" : "") : text ?? null;
  return { text: value, picks, origins };
}

export function changeRanges(hunk?: Hunk) {
  if (!hunk) return [];
  const rows = rowsOf(hunk, hunk.lines.length, true);
  return changeStarts(i => changedRow(rows[i]), 0, rows.length).map(first => {
    let last = first;
    while (last + 1 < rows.length && changedRow(rows[last + 1])) last++;
    return { first, last };
  });
}
