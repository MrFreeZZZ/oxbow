import type { Chunk, ConflictSource, ConflictSide } from "./types";

// Only discard the marker labels. Any deviation in the body belongs to the user.
export function pristine(chunks: Chunk[], working: string | null | undefined, openEnd: boolean) {
  if (working == null) return false;
  const lines = working.replaceAll("\r\n", "\n").split("\n");
  // Git terminates the closing marker independently of the files it encloses.
  // Never strip a blank line after the marker or a newline from real context.
  if (!openEnd || (chunks.at(-1)?.kind === "conflict" && lines.at(-1) === "")) {
    if (lines.pop() !== "") return false;
  }
  let i = 0;
  const match = (part: string[]) => part.every((line) => lines[i++] === line);
  for (const chunk of chunks) {
    if (chunk.kind === "same") {
      if (!match(chunk.lines)) return false;
    } else {
      if (!lines[i++]?.startsWith("<<<<<<< ") || !match(chunk.ours)) return false;
      if (lines[i]?.startsWith("||||||| ")) {
        i++;
        if (!match(chunk.base)) return false;
      }
      if (lines[i++] !== "=======" || !match(chunk.theirs) || !lines[i++]?.startsWith(">>>>>>> ")) return false;
    }
  }
  return i === lines.length;
}

export interface ConflictRow {
  k: number | null;
  ours: string[];
  theirs: string[];
  base: string[];
  result: string[];
  first: Record<ConflictSide, number>;
  origin?: ConflictSide;
}

// Map boundaries between merged lines to actual stage offsets. A replacement's
// unmatched source lines stay with that replacement, never inside a conflict.
function ranges(chunks: Chunk[], side: ConflictSide | "base", source: ConflictSource) {
  const lines = source.text ? source.text.slice(0, -1).split("\n") : [];
  let pos = 0,
    offset = 0;
  const cuts = [0];
  const gaps = new Map<number, string[]>();
  const anchors = source.lines;
  let next = 0;
  for (const chunk of chunks) {
    const part = chunk.kind === "same" ? chunk.lines : chunk[side];
    for (const [j, line] of part.entries()) {
      const n = anchors[offset++];
      if (n === undefined || (n && (n <= pos || lines[n - 1] !== line))) return null;
      if (chunk.kind === "conflict" && !n) return null;
      if (n) {
        if (n > pos + 1) {
          if (chunk.kind === "conflict" && j > 0) return null;
          gaps.set(offset - 1, lines.slice(pos, n - 1));
          cuts[offset - 1] = n - 1;
        }
        pos = n;
      } else {
        next = Math.max(next, offset);
        while (next < anchors.length && !anchors[next]) next++;
        const end = (anchors[next] || lines.length + 1) - 1;
        pos = next === offset ? end : Math.min(end, pos + 1);
      }
      cuts.push(pos);
    }
  }
  if (offset !== anchors.length) return null;
  if (pos !== lines.length) {
    gaps.set(offset, lines.slice(pos));
    cuts[offset] = lines.length;
  }
  return { lines, cuts, gaps };
}

export function baseNumbers(chunks: Chunk[], source: ConflictSource) {
  const mapped = ranges(chunks, "base", source);
  let i = 0;
  return chunks.flatMap((chunk) => {
    const from = mapped?.cuts[i];
    i += chunk.kind === "same" ? chunk.lines.length : chunk.base.length;
    return chunk.kind === "same" ? [] : [from === undefined ? null : from + 1];
  });
}

/** Only original lines are highlighted. Empty sides still have a navigation anchor. */
export function baseHighlights(rows: ConflictRow[], starts: (number | null)[]) {
  const lines = new Set<number>();
  for (const row of rows) {
    if (row.k === null) continue;
    const start = starts[row.k];
    if (start == null) continue;
    for (let i = 0; i < row.base.length; i++) lines.add(start + i);
  }
  return lines;
}

export function buildConflictRows(chunks: Chunk[], ours: ConflictSource, theirs: ConflictSource) {
  const a = ranges(chunks, "ours", ours),
    b = ranges(chunks, "theirs", theirs);
  if (!a || !b) return null;
  const rows: ConflictRow[] = [];
  let i = 0,
    j = 0,
    k = 0;
  function gap() {
    if (!a || !b) return;
    const left = a.gaps.get(i) ?? [],
      right = b.gaps.get(j) ?? [];
    if (!left.length && !right.length) return;
    const first = { ours: a.cuts[i] + 1 - left.length, theirs: b.cuts[j] + 1 - right.length };
    rows.push({
      k: null,
      first,
      ours: left,
      theirs: right,
      base: [],
      result: [],
      origin: left.length && right.length ? undefined : left.length ? "theirs" : "ours",
    });
    a.gaps.delete(i);
    b.gaps.delete(j);
  }
  for (const chunk of chunks) {
    const conflict = chunk.kind === "conflict";
    const count = conflict ? 1 : chunk.lines.length;
    for (let l = 0; l < count; l++) {
      gap();
      const first = { ours: a.cuts[i] + 1, theirs: b.cuts[j] + 1 };
      const left = a.lines.slice(a.cuts[i], a.cuts[(i += conflict ? chunk.ours.length : 1)]);
      const right = b.lines.slice(b.cuts[j], b.cuts[(j += conflict ? chunk.theirs.length : 1)]);
      const gapA = a.gaps.get(i)?.length ?? 0,
        gapB = b.gaps.get(j)?.length ?? 0;
      if (gapA) left.splice(-gapA);
      if (gapB) right.splice(-gapB);
      const result = conflict ? [] : [chunk.lines[l]];
      const matchesA = left.length === 1 && left[0] === result[0];
      const matchesB = right.length === 1 && right[0] === result[0];
      const origin = matchesA === matchesB ? undefined : matchesA ? "ours" : "theirs";
      const prev = rows.at(-1);
      if (
        !conflict &&
        prev?.k === null &&
        !origin &&
        !prev.origin &&
        matchesA &&
        matchesB &&
        prev.result.length < 80 &&
        prev.ours.length === prev.result.length &&
        prev.theirs.length === prev.result.length
      ) {
        prev.ours.push(left[0]);
        prev.theirs.push(right[0]);
        prev.result.push(result[0]);
      } else {
        rows.push({ k: conflict ? k++ : null, first, ours: left, theirs: right, result, base: conflict ? chunk.base : [], origin });
      }
    }
  }
  gap();
  return rows;
}

// A missing stage means deletion. An empty blob on the other side is still a file.
export function deletionRow(deleted: ConflictSide, kept: string, base: string, working?: string | null): ConflictRow | null {
  if (working !== kept) return null;
  const lines = (text: string) => (text ? text.replaceAll("\r\n", "\n").replace(/\n$/, "").split("\n") : []);
  return {
    k: 0,
    first: { ours: 1, theirs: 1 },
    base: lines(base),
    result: [],
    ours: deleted === "ours" ? [] : lines(kept),
    theirs: deleted === "theirs" ? [] : lines(kept),
  };
}

// When a source exceeds the syntax limit, only the conflict bodies are known
// for that side. Keep merged context exclusively in Result.
export function partialRows(chunks: Chunk[]): ConflictRow[] {
  let k = 0;
  return chunks.flatMap((chunk): ConflictRow[] => {
    const first = { ours: 0, theirs: 0 };
    if (chunk.kind === "conflict") return [{ ...chunk, first, result: [], k: k++ }];
    const rows: ConflictRow[] = [];
    for (let i = 0; i < chunk.lines.length; i += 80) {
      rows.push({ k: null, first, ours: [], theirs: [], base: [], result: chunk.lines.slice(i, i + 80) });
    }
    return rows;
  });
}
