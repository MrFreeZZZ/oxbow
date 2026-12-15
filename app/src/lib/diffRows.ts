// Side by Side: the lines of a hunk as rows of old and new, the unchanged lines between hunks
// opened a few at a time, and stepping from change to change in whatever diff is on screen,
// drawn or not.

import { cancelDiffEndAnchor } from "./diffScroll.ts";
import { wordDiff } from "./series.ts";
import type { DiffLine, FileStatus, HistoryRow, Hunk, SourceLine, SourceLines, WordPart } from "./types";

/** A modified file can contain only insertions or deletions and still have two sides. */
export function splitForFile(split: boolean, fullWidthOneSided: boolean, status: FileStatus): boolean {
  return split && !(fullWidthOneSided && (status === "added" || status === "deleted" || status === "untracked"));
}

/** A row of Side by Side: the line on the old side and the line on the new side, by index in
 *  the hunk. An unchanged line is on both sides; null leaves that side empty. */
export type Row = {
  left: number | null;
  right: number | null;
  /** Omitted uses the original words. Null clears them on a line left unpaired. */
  leftWords?: WordPart[] | null;
  rightWords?: WordPart[] | null;
};

/** Stashes also appear as graph commits. Historical versions beyond the loaded
 *  graph may have no row, but active stashes are always included in history. */
export function canAlignReplacements(...rows: (Pick<HistoryRow, "worktree" | "labels"> | undefined)[]): boolean {
  return !rows.some(row => row?.worktree || row?.labels.some(label => label.kind === "stash"));
}

const MAX_SIDE = 32;
const MAX_TEXT = 8192;

function similarity(left: Set<string>, right: Set<string>): number {
  let shared = 0;
  for (const token of left) if (right.has(token)) shared++;
  const total = left.size + right.size;
  return shared >= 2 && 3 * shared >= total ? 2 * shared / total : 0;
}

type Match = { i: number; j: number; score: number; shift: number; next?: Match };

/** Maximize total similarity, then minimize total displacement. Keep the first
 *  choice on a tie, allowing for rounding when summing fractional scores. */
function better(a: Match | undefined, b: Match | undefined) {
  if (!a || !b) return a ?? b;
  if (Math.abs(a.score - b.score) < 1e-12) return a.shift <= b.shift ? a : b;
  return a.score > b.score ? a : b;
}

/** Find and Copy need only the indices. Share one word diff between the two
 *  halves when a visible row first needs highlighting. */
class MatchedRow implements Row {
  readonly left: number;
  readonly right: number;
  #lines: DiffLine[];
  #words?: [WordPart[], WordPart[]];

  constructor(lines: DiffLine[], left: number, right: number) {
    this.#lines = lines;
    this.left = left;
    this.right = right;
  }

  get #parts() {
    return this.#words ??= wordDiff(this.#lines[this.left].text, this.#lines[this.right].text, true);
  }

  get leftWords() { return this.#parts[0]; }
  get rightWords() { return this.#parts[1]; }
}

/** Each cell holds the best chain of pairs for the suffixes starting at i and j.
 *  Skipping on either side keeps the chain ordered without forcing a weak match. */
function alignBlock(lines: DiffLine[], removed: number[], added: number[], rows: Row[]): boolean {
  const n = removed.length;
  const m = added.length;
  if (!n || !m || (n === 1 && m === 1) || n > MAX_SIDE || m > MAX_SIDE) return false;
  let length = 0;
  for (const side of [removed, added]) {
    for (const at of side) length += lines[at].text.length;
  }
  if (length > MAX_TEXT) return false;

  const tokens = (at: number) => new Set(lines[at].text.match(/[\p{L}\p{M}\p{N}_$]+/gu));
  const left = removed.map(tokens);
  const right = added.map(tokens);
  const best = Array.from({ length: n + 1 }, () => new Array<Match | undefined>(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const score = similarity(left[i], right[j]);
      const skip = better(best[i + 1][j], best[i][j + 1]);
      const next = best[i + 1][j + 1];
      best[i][j] = score ? better({
        i, j, score: score + (next?.score ?? 0), shift: Math.abs(i - j) + (next?.shift ?? 0), next,
      }, skip) : skip;
    }
  }

  let pair = best[0][0];
  if (!pair || (n === m && !pair.shift)) return false;
  let i = 0;
  let j = 0;
  for (;;) {
    while (i < (pair?.i ?? n)) rows.push({ left: removed[i++], right: null, leftWords: null });
    while (j < (pair?.j ?? m)) rows.push({ left: null, right: added[j++], rightWords: null });
    if (!pair) return true;
    rows.push(new MatchedRow(lines, removed[i++], added[j++]));
    pair = pair.next;
  }
}

/** Only realign complete change blocks. A cut through a block keeps positional
 *  pairing until Show More reveals the rest. */
export function pairRows(lines: DiffLine[], count = lines.length, alignReplacements = false): Row[] {
  const rows: Row[] = [];
  let i = 0;
  while (i < count) {
    if (lines[i].kind === "context") {
      rows.push({ left: i, right: i });
      i++;
      continue;
    }
    const removed: number[] = [];
    const added: number[] = [];
    while (i < count && lines[i].kind === "removed") removed.push(i++);
    while (i < count && lines[i].kind === "added") added.push(i++);
    if (alignReplacements && (i < count || i === lines.length || lines[i].kind === "context")
      && alignBlock(lines, removed, added, rows)) continue;
    for (let k = 0; k < Math.max(removed.length, added.length); k++) rows.push({ left: removed[k] ?? null, right: added[k] ?? null });
  }
  return rows;
}

type CachedRows = { count: number; rows: Row[] };
const positional = new WeakMap<DiffLine[], CachedRows>();
const aligned = new WeakMap<DiffLine[], CachedRows>();

/** Keep only the current prefix per layout. Folding other files or showing more
 *  lines changes the budget without replacing the hunk. */
export function rowsOf(hunk: Hunk, count = hunk.lines.length, alignReplacements = false): Row[] {
  const cache = alignReplacements ? aligned : positional;
  const cached = cache.get(hunk.lines);
  if (cached?.count === count) return cached.rows;
  const rows = pairRows(hunk.lines, count, alignReplacements);
  cache.set(hunk.lines, { count, rows });
  return rows;
}

/** Text of a virtual block in visual order, omitting missing halves but keeping blank lines. */
export function blockText(hunk: Hunk, count: number, start: number, size: number, side?: "left" | "right", alignReplacements = false): string[] {
  if (!side) return hunk.lines.slice(start, Math.min(count, start + size)).map((line) => line.text);
  const lines: string[] = [];
  for (const row of rowsOf(hunk, count, alignReplacements).slice(start, start + size)) {
    const at = row[side];
    if (at !== null) lines.push(lineText(hunk.lines[at], side));
  }
  return lines;
}

/** Text of a line in its column. Unified shows the newer context. */
export const lineText = (line: DiffLine, side: "left" | "right") => side === "left" ? (line.oldText ?? line.text) : line.text;

/** Identical context is highlighted on both sides but contributes matches only on the right. */
export function splitFindLine(line: DiffLine, side: "left" | "right"): { text: string; counted: boolean } {
  const text = lineText(line, side);
  return { text, counted: side === "right" || line.kind !== "context" || text !== line.text };
}

/** The matches drawn in `el`, in order, each the spans it was cut into by the colors. */
export function matchesIn(el: Element): HTMLElement[][] {
  const out: HTMLElement[][] = [];
  let line: Element | null = null;
  let hit: string | null = null;
  for (const span of el.querySelectorAll<HTMLElement>(".found")) {
    const owner = span.closest(".selection-text") ?? span.parentElement;
    if (owner === line && span.dataset.hit === hit) out[out.length - 1].push(span);
    else out.push([span]);
    line = owner;
    hit = span.dataset.hit ?? null;
  }
  return out;
}

/** Context lines share an index even when their whitespace differs. */
export const changedRow = (row: Row) => row.left !== row.right;

/** VS Code paints the fragment layer across one-sided change blocks, including blank lines. */
export function wholeChangeLines<T>(lines: readonly T[], kindOf: (line: T) => string): ReadonlySet<T> {
  const whole = new Set<T>();
  const changed = (kind: string) => kind === "added" || kind === "removed";
  for (let i = 0; i < lines.length;) {
    const kind = kindOf(lines[i]);
    const start = i++;
    if (!changed(kind)) continue;
    let mixed = false;
    while (i < lines.length && changed(kindOf(lines[i]))) {
      if (kindOf(lines[i++]) !== kind) mixed = true;
    }
    if (!mixed) for (let at = start; at < i; at++) whole.add(lines[at]);
  }
  return whole;
}

const wholeByLines = new WeakMap<readonly DiffLine[], ReadonlySet<DiffLine>>();

export function wholeDiffLines(lines: readonly DiffLine[]): ReadonlySet<DiffLine> {
  let whole = wholeByLines.get(lines);
  if (!whole) wholeByLines.set(lines, (whole = wholeChangeLines(lines, line => line.kind)));
  return whole;
}

/** Where changes start among items `start` to `end`, counted from `start`: an item that changes
 *  right after one that doesn't, or first in its hunk. */
export function changeStarts(changed: (i: number) => boolean, start: number, end: number): number[] {
  const out: number[] = [];
  for (let i = start; i < end; i++) if (changed(i) && (i === 0 || !changed(i - 1))) out.push(i - start);
  return out;
}

/** What the old side of a row shows, and the new side: a kind of line, or nothing. */
export function sideKind(lines: DiffLine[], row: Row | undefined, side: "left" | "right"): DiffLine["kind"] | "empty" | null {
  if (!row) return null;
  const at = side === "left" ? row.left : row.right;
  return at === null ? "empty" : lines[at].kind;
}

/** Where a hunk sits on each side: how many lines come before it, and the number of its last. */
export type Span = { oldLo: number; oldHi: number; newLo: number; newHi: number };

/** Where each hunk sits, from its lines' numbers. A side a hunk has no lines on (a pure
 *  addition with no context) sits where the lines between hunks put it. */
export function spans(hunks: Hunk[]): Span[] {
  const out: Span[] = [];
  // New line numbers minus old ones, the same all through the lines between two hunks.
  let shift = 0;
  for (const hunk of hunks) {
    let firstOld: number | null = null;
    let lastOld: number | null = null;
    let firstNew: number | null = null;
    let lastNew: number | null = null;
    for (const line of hunk.lines) {
      if (line.oldLine !== null) {
        firstOld ??= line.oldLine;
        lastOld = line.oldLine;
      }
      if (line.newLine !== null) {
        firstNew ??= line.newLine;
        lastNew = line.newLine;
      }
    }
    let oldLo = firstOld !== null ? firstOld - 1 : null;
    let newLo = firstNew !== null ? firstNew - 1 : null;
    oldLo ??= (newLo ?? 0) - shift;
    newLo ??= oldLo + shift;
    const span = { oldLo, oldHi: lastOld ?? oldLo, newLo, newHi: lastNew ?? newLo };
    shift = span.newHi - span.oldHi;
    out.push(span);
  }
  return out;
}

/** Unchanged lines read so far, from the old side: runs in order, none touching another, each
 *  from its first line's number. */
export type Known = { start: number; lines: DiffLine[] }[];

export function contextLines(from: number, shift: number, before: SourceLine[], after?: SourceLine[]): DiffLine[] {
  return before.map((old, i) => {
    const newer = after?.[i];
    const line = newer ?? old;
    const oldLine = from + i;
    return {
      ...line, kind: "context", oldLine, newLine: oldLine + shift, words: null,
      oldText: newer && newer.text !== old.text ? old.text : undefined,
    };
  });
}

/** `known` with `lines` from line `start` added. */
export function addKnown(known: Known, start: number, lines: DiffLine[]): Known {
  return lines.length ? mergeKnown(known, [{ start, lines }]) : known;
}

export function mergeKnown(known: Known, more: Known): Known {
  if (!more.length) return known;
  const runs = [...known, ...more].sort((a, b) => a.start - b.start);
  const out: Known = [];
  for (const run of runs) {
    const last = out[out.length - 1];
    const end = last ? last.start + last.lines.length : -1;
    if (last && run.start <= end) {
      // The same file, so where runs overlap their lines are the same.
      const tail = run.lines.slice(end - run.start);
      if (tail.length) out[out.length - 1] = { start: last.start, lines: [...last.lines, ...tail] };
    } else out.push(run);
  }
  return out;
}

/** What a file's diff draws in order: its hunks, the unchanged lines opened between them, and
 *  the unchanged lines still folded. `from` and `to` are old line numbers; `shift` turns them
 *  into new ones. A folded run opens from its top when something is drawn above it, and from its
 *  bottom when something is below. */
export type Piece =
  | { kind: "hunk"; h: number }
  | { kind: "shown"; gap: number; from: number; hunk: Hunk }
  | { kind: "folded"; gap: number; from: number; to: number; shift: number; above: boolean; below: boolean };

const shownHunks = new WeakMap<DiffLine[], Map<string, Hunk>>();

/** Lines `from` to `to` of a run read, as a hunk of unchanged lines, made once for each. */
function shownHunk(run: Known[number], from: number, to: number, shift: number): Hunk {
  let byRange = shownHunks.get(run.lines);
  if (!byRange) shownHunks.set(run.lines, (byRange = new Map()));
  const key = `${from}:${to}:${shift}`;
  let hunk = byRange.get(key);
  if (!hunk) {
    let lines = from === run.start && to - from + 1 === run.lines.length
      ? run.lines : run.lines.slice(from - run.start, to - run.start + 1);
    // A refreshed diff can merge runs opened with different new-side offsets.
    if (lines.some((line, i) => line.newLine !== from + shift + i)) {
      lines = lines.map((line, i) => line.newLine === from + shift + i ? line : { ...line, newLine: from + shift + i });
    }
    hunk = { header: "", oldStart: from, oldLines: to - from + 1, newStart: from + shift, newLines: to - from + 1, lines };
    byRange.set(key, hunk);
  }
  return hunk;
}

/** The pieces of a diff with these hunks, as much of the old side as is `known`, and its
 *  `total` lines: unknown leaves out the lines after the last hunk. */
const hunkSpans = new WeakMap<Hunk[], Span[]>();

export function pieces(hunks: Hunk[], known: Known, total: number | null, count = hunks.length, includeFolded = true): Piece[] {
  if (!count) return [];
  let at = hunkSpans.get(hunks);
  if (!at) hunkSpans.set(hunks, (at = spans(hunks)));
  const out: Piece[] = [];
  let firstRun = 0;
  for (let g = 0; g <= count; g++) {
    const last = g === count;
    const from = g === 0 ? 1 : at[g - 1].oldHi + 1;
    const to = last ? total : at[g].oldLo;
    if (to !== null && to >= from) {
      const shift = last ? at[g - 1].newHi - at[g - 1].oldHi : at[g].newLo - at[g].oldLo;
      let n = from;
      const fold = (end: number) => {
        if (includeFolded && end >= n) out.push({ kind: "folded", gap: from, from: n, to: end, shift, above: n > 1, below: !last || end < to });
      };
      for (let i = firstRun; i < known.length; i++) {
        const run = known[i];
        const runEnd = run.start + run.lines.length - 1;
        if (runEnd < n) {
          firstRun = i + 1;
          continue;
        }
        if (run.start > to) break;
        fold(Math.min(to, run.start - 1));
        const end = Math.min(to, runEnd);
        const start = Math.max(n, run.start);
        out.push({ kind: "shown", gap: from, from: start, hunk: shownHunk(run, start, end, shift) });
        n = end + 1;
      }
      fold(to);
    }
    if (!last) out.push({ kind: "hunk", h: g });
  }
  return out;
}

/** Retain only the lines between hunks, using each gap's offset on the new side. */
export function readContextGaps(hunks: Hunk[], count: number, before: SourceLines, after: SourceLines | null, cut: boolean): Known {
  const known: Known = [];
  for (const gap of pieces(hunks, [], cut ? null : before.total, count)) {
    if (gap.kind !== "folded") continue;
    const old = before.lines.slice(gap.from - 1, gap.to);
    if (!old.length) continue;
    const newer = after?.lines.slice(gap.from - 1 + gap.shift, gap.to + gap.shift);
    known.push({ start: gap.from, lines: contextLines(gap.from, gap.shift, old, newer) });
  }
  return known;
}

/** How far below the top of its list the change stepped to sits: clear of a file's sticky bar. */
const BELOW_TOP = 64;

type ChangeBlock = { root: HTMLElement; node: HTMLElement; marks: readonly number[] };
type ChangeStep = { node: HTMLElement; at: number; scrollTop: number };
const changeBlocks = new WeakMap<HTMLElement, ChangeBlock>();
const changeRoots = new Map<HTMLElement, number>();
const lastStep = new WeakMap<HTMLElement, ChangeStep>();

/** Lazy keeps these numeric offsets even when the block's rows are outside the viewport. */
export function registerChangeBlock(root: HTMLElement, node: HTMLElement, marks: readonly number[]) {
  changeBlocks.set(node, { root, node, marks });
  changeRoots.set(root, (changeRoots.get(root) ?? 0) + 1);
  return () => {
    changeBlocks.delete(node);
    const remaining = changeRoots.get(root)! - 1;
    if (remaining) changeRoots.set(root, remaining);
    else {
      changeRoots.delete(root);
      lastStep.delete(root);
    }
  };
}

export function scrollerOf(el: Element): HTMLElement | null {
  const diff = el.parentElement?.closest<HTMLElement>(".diff-scroll");
  if (diff) return diff;
  for (let up = el.parentElement; up; up = up.parentElement) {
    const overflow = getComputedStyle(up).overflowY;
    if (overflow === "auto" || overflow === "scroll") return up;
  }
  return null;
}

function activeChangeRoot(): HTMLElement | undefined {
  const active = document.activeElement;
  let first: HTMLElement | undefined;
  let focused: HTMLElement | undefined;
  for (const root of changeRoots.keys()) {
    if (!root.getClientRects().length) continue;
    if (!first || first.compareDocumentPosition(root) & Node.DOCUMENT_POSITION_PRECEDING) first = root;
    if (active && root.contains(active) && (!focused || focused.contains(root))) focused = root;
  }
  return focused ?? first;
}

/** Use the actual row when drawn. A lazy placeholder estimates where its row will be. */
function changeTop(node: HTMLElement, at: number): number {
  const row = node.children[at];
  if (row) return row.getBoundingClientRect().top;
  const line = parseFloat(getComputedStyle(node).lineHeight);
  return node.getBoundingClientRect().top + at * (Number.isFinite(line) && line > 0 ? line : 18);
}

function changeNear(blocks: ChangeBlock[], by: 1 | -1, line: number): { block: ChangeBlock; at: number } {
  const edge = line + by * 4;
  // The blocks are in vertical layout order. Skip the blocks wholly before or after the line.
  let lo = 0;
  let hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const rect = blocks[mid].node.getBoundingClientRect();
    if (by > 0 ? rect.bottom <= edge : rect.top < edge) lo = mid + 1;
    else hi = mid;
  }
  for (let i = by > 0 ? lo : lo - 1; i >= 0 && i < blocks.length; i += by) {
    const block = blocks[i];
    for (let j = by > 0 ? 0 : block.marks.length - 1; j >= 0 && j < block.marks.length; j += by) {
      const at = block.marks[j];
      if (by * (changeTop(block.node, at) - edge) > 0) return { block, at };
    }
  }
  const block = blocks[by > 0 ? 0 : blocks.length - 1];
  return { block, at: block.marks[by > 0 ? 0 : block.marks.length - 1] };
}

/** Scroll to the next or previous change, wrapping at either end. */
export function stepChange(by: 1 | -1): boolean {
  const root = activeChangeRoot();
  if (!root) return false;
  const line = root.getBoundingClientRect().top + BELOW_TOP;
  // At a scroll limit, several successive steps can leave scrollTop at the same value.
  const last = lastStep.get(root);
  const previous = last && Math.abs(root.scrollTop - last.scrollTop) <= 1 ? changeBlocks.get(last.node) : undefined;
  const from = previous && last ? previous.marks.indexOf(last.at) : -1;
  let target = previous && from >= 0 ? previous : undefined;
  let at = target?.marks[from + by];
  if (at === undefined) {
    const blocks: ChangeBlock[] = [];
    // At a block boundary or after manual scrolling, read the current order in this diff only.
    for (const node of root.querySelectorAll<HTMLElement>("[data-change-block]")) {
      const block = changeBlocks.get(node);
      if (block?.root === root) blocks.push(block);
    }
    if (!blocks.length) return false;
    const index = target ? blocks.indexOf(target) : -1;
    if (index >= 0) {
      target = blocks[(index + by + blocks.length) % blocks.length];
      at = target.marks[by > 0 ? 0 : target.marks.length - 1];
    } else {
      const near = changeNear(blocks, by, line);
      target = near.block;
      at = near.at;
    }
  }
  if (!target) return false;
  const node = target.node;
  cancelDiffEndAnchor(root);
  root.scrollTop += changeTop(node, at) - line;
  const step = { node, at, scrollTop: root.scrollTop };
  lastStep.set(root, step);
  // A block far away is drawn once it is near, and those above it may change height as they
  // are: once they have, the change is put in its place again.
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (lastStep.get(root) !== step || !changeBlocks.get(node)?.marks.includes(at) || !root.getClientRects().length) return;
      const off = changeTop(node, at) - (root.getBoundingClientRect().top + BELOW_TOP);
      if (Math.abs(off) > 1) {
        cancelDiffEndAnchor(root);
        root.scrollTop += off;
      }
      step.scrollTop = root.scrollTop;
    }),
  );
  return true;
}
