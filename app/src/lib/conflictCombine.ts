import type { ConflictRow } from "./conflictRows";
import type { ConflictSide } from "./types";

type Edit = { side: ConflictSide; from: number; to: number; field: string; before: string; after: string };
export type Fragment = { text: string; source?: ConflictSide | "base" };
export type Combination = { edits: Edit[]; lines: Fragment[][]; result: string };

// Preserve whitespace and keep identifiers, numeric literals and operators intact.
// This is a preview of a textual edit, never part of Apply Non-Conflicting Changes.
const tokens = (s: string) => s.match(/[\p{L}\p{M}\p{N}_$]+(?:\.\d+)?|\s+|[=<>!+*/%&|^?:~-]+|./gu) ?? [];

function edit(base: string[], line: string, side: ConflictSide): Edit | null {
  const next = tokens(line);
  let from = 0, tail = 0;
  while (from < base.length && base[from] === next[from]) from++;
  while (tail < base.length && base.at(-tail - 1) === next.at(-tail - 1)) tail++;
  // Repeated tokens can leave an insertion or deletion with more than one anchor.
  if (from + tail > Math.min(base.length, next.length)) return null;
  const to = base.length - tail;
  const before = base.slice(from, to).join("");
  const after = next.slice(from, next.length - tail).join("");
  if (!before.trim() && !after.trim()) return null;
  const prefix = base.slice(0, from).join("");
  const field = prefix.slice(-160).match(/([\p{L}\p{N}_$]+)["']?\s*[:=]\s*$/u)?.[1] ?? "";
  return { side, from, to, field, before, after };
}

function render(base: string[], edits: Edit[], original = false): Fragment[] {
  const parts: Fragment[] = [];
  let at = 0;
  for (const e of edits) {
    parts.push({ text: base.slice(at, e.from).join("") });
    parts.push({ text: original ? e.before : e.after, source: original ? "base" : e.side });
    at = e.to;
  }
  parts.push({ text: base.slice(at).join("") });
  return parts;
}

/** One independently bounded replacement per side. A shared insertion boundary
 * or overlapping spans must be left for manual resolution. */
export function combineLine(row: ConflictRow): Combination | null {
  if ([row.base, row.ours, row.theirs].some(lines => lines.length !== 1 || lines[0].length > 8192)) return null;
  const base = tokens(row.base[0]);
  const ours = edit(base, row.ours[0], "ours");
  const theirs = edit(base, row.theirs[0], "theirs");
  if (!ours || !theirs) return null;
  const ordered = ours.from < theirs.from ? [ours, theirs] : [theirs, ours];
  const [a, b] = ordered;
  if (a.to > b.from || (a.to === b.from && (a.from === a.to || b.from === b.to))) return null;
  const combined = render(base, ordered);
  const result = combined.map(part => part.text).join("");
  // Do not silently form a new identifier or operator at the splice.
  if (tokens(result).length !== tokens(row.ours[0]).length + tokens(row.theirs[0]).length - base.length) return null;
  return { edits: [ours, theirs], lines: [render(base, ordered, true), render(base, [ours]), render(base, [theirs]), combined], result };
}
