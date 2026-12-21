import { addKnown, blockText, canAlignReplacements, changeStarts, changedRow, contextLines, matchesIn, pairRows, pieces, readContextGaps, registerChangeBlock, rowsOf, sideKind, spans, splitFindLine, splitForFile, stepChange, wholeChangeLines, wholeDiffLines } from "../src/lib/diffRows.ts";
import { occurrences, paintWithSyntax, wordRuns } from "../src/lib/syntax.ts";
import type { DiffLine, FileStatus, Hunk } from "../src/lib/types.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

test("omitted diff words paint like an explicit null", () => {
  assert.deepEqual(paintWithSyntax("test", undefined, [], "es", true), paintWithSyntax("test", null, [], "es", true));
});

test("Side by Side can use full width for files that only exist on one side", () => {
  const expected: Record<FileStatus, boolean> = {
    added: false, deleted: false, untracked: false,
    modified: true, renamed: true, copied: true, conflicted: true,
  };
  for (const status of Object.keys(expected) as FileStatus[]) {
    assert.equal(splitForFile(true, true, status), expected[status], status);
    assert.equal(splitForFile(true, false, status), true, status);
    assert.equal(splitForFile(false, true, status), false, status);
    assert.equal(splitForFile(false, false, status), false, status);
  }
});

test("Find groups colored fragments by line and hit", () => {
  const firstLine = {};
  const secondLine = {};
  const fragment = {};
  const span = (line: object, parent: object, hit: string) => ({
    parentElement: parent,
    dataset: { hit },
    closest(selector: string) {
      assert.equal(selector, ".selection-text");
      return line;
    },
  });
  const start = span(firstLine, firstLine, "0");
  const inside = span(firstLine, fragment, "0");
  const next = span(firstLine, fragment, "1");
  const second = span(secondLine, secondLine, "1");
  const block = { querySelectorAll: (selector: string) => {
    assert.equal(selector, ".found");
    return [start, inside, next, second];
  } };
  assert.deepEqual(matchesIn(block as unknown as Element), [[start, inside], [next], [second]]);
});

const line = (kind: DiffLine["kind"], text = ""): DiffLine => ({ kind, oldLine: null, newLine: null, text, words: null });
const c = line("context");
const r = line("removed");
const a = line("added");

{
  const text = "taxis_idin gap config.CURRENT_SERVER";
  const pieces = paintWithSyntax(text, [
    { text: "taxis_id", changed: true }, { text: "in", changed: true },
    { text: " gap ", changed: false }, { text: "config.CURRENT_SERVER", changed: true },
  ], [{ from: 8, to: 10, role: "kw" }, { from: 22, to: 36, role: "type" }], "id", true);
  const runs = wordRuns(pieces);
  assert.deepEqual(runs.map(({ word, parts }) => [word, parts.map(part => part.text).join("")]), [
    [true, "taxis_idin"], [false, " gap "], [true, "config.CURRENT_SERVER"],
  ]);
  assert.deepEqual(runs.flatMap(run => run.parts), pieces, "syntax and Find pieces stay individually addressable");
}

// A change block can be one-sided even with context, and an unequal replacement still has two sides.
{
  const lines = [
    line("added", "new"), line("added"), line("context"), line("removed", "before"),
    line("added", "after"), line("added", "more"), line("context"), line("removed", "old"),
  ];
  assert.deepEqual([...wholeChangeLines(lines, row => row.kind)], [lines[0], lines[1], lines[7]]);
  assert.deepEqual([...wholeDiffLines(lines)], [lines[0], lines[1], lines[7]]);
  assert.equal(wholeDiffLines(lines), wholeDiffLines(lines), "repeated rendering reuses the set for this hunk");
  assert.notEqual(wholeDiffLines(lines.slice()), wholeDiffLines(lines), "replacement hunks have their own set");
}

// Counted highlights follow the rows, left before right, with identical context counted once.
{
  const lines = [
    { ...line("context", "  return value"), oldText: "    return value" },
    line("context", "return value"),
    { ...line("removed", "return before"), words: [{ text: "ret", changed: false }, { text: "urn before", changed: true }] },
    line("added", "return after return"),
    { ...line("context"), oldText: " " },
  ];
  const sides = ["left", "right"] as const;
  for (const [find, expected, twins] of [
    ["    return", ["0:left:0"], []],
    ["return", ["0:left:0", "0:right:0", "1:right:0", "2:left:0", "2:right:0", "2:right:1"], ["1:left:0"]],
    [" ", ["0:left:0", "0:left:1", "0:left:2", "0:left:3", "0:left:4", "0:right:0", "0:right:1", "0:right:2",
      "1:right:0", "2:left:0", "2:right:0", "2:right:1", "3:left:0"], ["1:left:0"]],
  ] as const) {
    const counted: string[] = [];
    const highlighted: string[] = [];
    const uncounted: string[] = [];
    for (const [index, row] of pairRows(lines).entries()) {
      for (const side of sides) {
        const at = row[side];
        if (at === null) continue;
        const { text, counted: primary } = splitFindLine(lines[at], side);
        const key = (hit: number) => `${index}:${side}:${hit}`;
        if (primary) counted.push(...occurrences(text, find).map((_, hit) => key(hit)));
        const hits = new Set(paintWithSyntax(text, lines[at].words, [], find, true).flatMap((piece) => piece.hit === undefined ? [] : [key(piece.hit)]));
        (primary ? highlighted : uncounted).push(...hits);
      }
    }
    assert.deepEqual(counted, expected);
    assert.deepEqual(highlighted, counted);
    assert.deepEqual(uncounted, twins);
  }
}

// Removed lines face the added lines after them; the longer run leaves the other side empty.
{
  const lines = [c, r, r, a, c, a, c, r];
  assert.deepEqual(pairRows(lines), [
    { left: 0, right: 0 },
    { left: 1, right: 3 },
    { left: 2, right: null },
    { left: 4, right: 4 },
    { left: null, right: 5 },
    { left: 6, right: 6 },
    { left: 7, right: null },
  ]);
  // A hunk cut short pairs only the lines drawn.
  assert.deepEqual(pairRows(lines, 2), [
    { left: 0, right: 0 },
    { left: 1, right: null },
  ]);
  // More added lines than removed ones.
  assert.deepEqual(pairRows([r, a, a]), [
    { left: 0, right: 1 },
    { left: null, right: 2 },
  ]);
}

test("stashes keep positional pairs even when picked in the graph with a commit", () => {
  const commit = { labels: [], worktree: null };
  const stash = { labels: [{ name: "stash@{0}", kind: "stash" as const, color: 0, head: false }], worktree: null };
  assert.equal(canAlignReplacements(commit), true);
  assert.equal(canAlignReplacements(undefined, commit), true, "historical versions may be outside the loaded graph");
  assert.equal(canAlignReplacements(stash), false);
  assert.equal(canAlignReplacements(stash, commit), false);
  assert.equal(canAlignReplacements(commit, stash), false);
});

const before = "  return total + tax;";
const after = "  return total + fees;";
const validate = "  validate(total);";
const replacement = (old: string[], newer: string[]) => [
  ...old.map(text => line("removed", text)), ...newer.map(text => line("added", text)),
];
const calc = (): Hunk => ({
  header: "", oldStart: 1, oldLines: 3, newStart: 1, newLines: 4,
  lines: [line("context", "function calc() {"), ...replacement([before], [validate, after]), line("context", "}")],
});
const indices = (rows: ReturnType<typeof pairRows>) => rows.map(({ left, right }) => [left, right]);

test("Side by Side pairs the changed return across the insertion without changing the hunk", () => {
  for (const first of [false, true]) {
    const hunk = calc();
    const original = structuredClone(hunk);
    const cached = rowsOf(hunk, 5, first);
    assert.deepEqual(indices(rowsOf(hunk)), [[0, 0], [1, 2], [null, 3], [4, 4]]);
    const rows = rowsOf(hunk, 5, true);
    assert.deepEqual(indices(rows), [[0, 0], [null, 2], [1, 3], [4, 4]]);
    assert.equal(rows[1].rightWords, null);
    for (const [parts, text, changed] of [[rows[2].leftWords, before, "tax"], [rows[2].rightWords, after, "fees"]] as const) {
      assert.ok(parts);
      assert.equal(parts.map(p => p.text).join(""), text);
      assert.equal(parts.filter(p => p.changed).map(p => p.text).join(""), changed);
    }
    assert.equal(rowsOf(hunk, 5, first), cached);
    assert.deepEqual(hunk, original);
  }
});

test("aligned capsules highlight whole graphemes without changing the source text", () => {
  for (const [a, b] of [
    ["😀", "😁"], ["🇺🇸", "🇺🇦"], ["👩‍💻", "👩‍🔬"], ["👍🏻", "👍🏽"],
    ["е\u0301", "е\u0300"], ["e\u0301", "e\u0300"], ["1️⃣", "2️⃣"], ["❤", "❤️"],
  ]) {
    const text = (value: string) => `  return total + "${value}";`;
    const lines = replacement([text(a)], [validate, text(b)]);
    const pair = pairRows(lines, 3, true)[1];
    const { leftWords, rightWords } = pair;
    for (const [parts, glyph] of [[leftWords, a], [rightWords, b]] as const) {
      assert.ok(parts);
      assert.equal(parts.map(p => p.text).join(""), text(glyph));
      const runs = wordRuns(paintWithSyntax(text(glyph), parts, [], null, true));
      assert.deepEqual(runs.filter(r => r.word).map(r => r.parts.map(p => p.text).join("")), [glyph]);
    }
    assert.equal(pair.leftWords, leftWords);
    assert.equal(pair.rightWords, rightWords);
  }
});

test("changing the visible prefix evicts old row arrays independently for each layout", () => {
  const hunk = calc();
  for (const align of [true, false]) {
    const other = rowsOf(hunk, 5, !align);
    const first = rowsOf(hunk, 3, align);
    const complete = rowsOf(hunk, 5, align);
    assert.equal(rowsOf(hunk, 5, align), complete);
    assert.equal(rowsOf(hunk, 5, !align), other);
    const clipped = rowsOf(hunk, 3, align);
    assert.notEqual(clipped, first);
    assert.deepEqual(indices(clipped), [[0, 0], [1, 2]]);
    assert.deepEqual(indices(complete), align
      ? [[0, 0], [null, 2], [1, 3], [4, 4]] : [[0, 0], [1, 2], [null, 3], [4, 4]]);
  }
});

test("alignment preserves both orders, picks the nearest repeat and supports Unicode identifiers and numbers", () => {
  for (const [old, newer, expected] of [
    [[validate, after], [before], [[0, null], [1, 2]]],
    [[before], [after, ""], [[0, 1], [null, 2]]],
    [[before, "end"], [validate, after], [[null, 2], [0, 3], [1, null]]],
    [[before, before], [after], [[0, 2], [1, null]]],
    [["цена_дня + 42 + налог"], ["", "цена_дня + 42 + сбор"], [[null, 1], [0, 2]]],
    [["a b c", "a b d"], ["a b x", "a b c", ""], [[0, 2], [1, 3], [null, 4]]],
  ] as [string[], string[], (number | null)[][]][]) {
    const lines = replacement(old, newer);
    const rows = pairRows(lines, lines.length, true);
    assert.deepEqual(indices(rows), expected);
    for (const side of ["left", "right"] as const) {
      const expectedIndices = lines.flatMap((l, i) => l.kind === (side === "left" ? "removed" : "added") ? [i] : []);
      assert.deepEqual(rows.flatMap(row => row[side] ?? []), expectedIndices);
    }
  }
});

test("incomplete blocks stay positional until loaded, including CRLF and final text without LF", () => {
  const hunk = calc();
  hunk.lines[1].cr = true;
  hunk.lines.push(...replacement([before], [validate, after, ""]));
  for (let count = 0; count <= hunk.lines.length; count++) {
    const rows = rowsOf(hunk, count, true);
    assert.ok(rows.every(row => (row.left ?? -1) < count && (row.right ?? -1) < count));
    if (count < 4) assert.deepEqual(rows, pairRows(hunk.lines, count));
    else assert.deepEqual(indices(rows).slice(0, 3), [[0, 0], [null, 2], [1, 3]]);
    if (count === 8) assert.deepEqual(indices(rows).slice(-2), [[5, 6], [null, 7]]);
    if (count === 9) assert.deepEqual(indices(rows).slice(-3), [[null, 6], [5, 7], [null, 8]]);
  }
});

test("weak, unshifted equal, one-sided and oversized blocks preserve positional words", () => {
  for (const lines of [
    replacement([before], [after]), replacement([before, ""], [after, "other"]),
    replacement([before], []), replacement([], [after]),
    replacement(["return return"], ["", "return return"]), replacement(["}"], ["", "}"]),
    replacement(["a b c d"], ["", "a b x"]), replacement([before], [...Array(32).fill(""), after]),
    replacement([before], [" ".repeat(8193 - before.length - after.length), after]),
  ]) assert.deepEqual(pairRows(lines, lines.length, true), pairRows(lines));
  const exact = replacement([before], [" ".repeat(8192 - before.length - after.length), ...Array(30).fill(""), after]);
  assert.deepEqual(indices(pairRows(exact, exact.length, true)).at(-1), [0, 32]);
});

test("virtual Copy follows aligned slices and leaves Unified in hunk order", () => {
  const hunk = calc();
  assert.deepEqual(blockText(hunk, 5, 1, 1, "left", true), []);
  assert.deepEqual(blockText(hunk, 5, 1, 1, "right", true), [validate]);
  assert.deepEqual(blockText(hunk, 5, 2, 1, "left", true), [before]);
  assert.deepEqual(blockText(hunk, 5, 2, 1, "right", true), [after]);
  assert.deepEqual(blockText(hunk, 5, 1, 3, undefined, true), [before, validate, after]);
  assert.deepEqual(blockText(hunk, 5, 1, 1, "left"), [before]);
});

test("Find counts aligned rows in visual order, including distinct old context", () => {
  const hunk = calc();
  hunk.lines[0] = { ...line("context", "total"), oldText: "  total" };
  hunk.lines[4] = line("context", "total");
  const hits: string[] = [];
  for (const [index, row] of rowsOf(hunk, 5, true).entries()) {
    for (const side of ["left", "right"] as const) {
      const at = row[side];
      if (at === null) continue;
      const { counted, text } = splitFindLine(hunk.lines[at], side);
      if (counted) for (const [hit] of occurrences(text, "total")) hits.push(`${index}:${side}:${hit}`);
    }
  }
  assert.deepEqual(hits, ["0:left:2", "0:right:0", "1:right:11", "2:left:9", "2:right:9", "3:right:0"]);
});

// An unchanged line is the same line on both sides; the sides say what they show.
{
  const lines = [c, r, a];
  const rows = pairRows([c, r, r, a]);
  assert.equal(changedRow(rows[0]), false);
  assert.equal(changedRow(rows[1]), true);
  assert.equal(changedRow(rows[2]), true);
  assert.equal(sideKind(lines, { left: 1, right: null }, "right"), "empty");
  assert.equal(sideKind(lines, { left: 1, right: 2 }, "left"), "removed");
  assert.equal(sideKind(lines, undefined, "left"), null);
}

// Changes start after an unchanged line or first in the hunk, counted from the block's start.
{
  const kinds = [true, true, false, true, false, false, true, true];
  const changed = (i: number) => kinds[i];
  assert.deepEqual(changeStarts(changed, 0, kinds.length), [0, 3, 6]);
  // A run that started in the block before is no new change.
  assert.deepEqual(changeStarts(changed, 1, 4), [2]);
  assert.deepEqual(changeStarts(changed, 7, 8), []);
}

// Next Change goes round from the last change to the first even when the last one can't scroll
// up to where steps put it, and Previous from the first to the last.
{
  // A list 400 high over 1000 of diff, changes at 100, 500 and 990: it scrolls at most to 600.
  const frames: (() => void)[] = [];
  const g = globalThis as Record<string, unknown>;
  let queries = 0;
  let blocks: HTMLElement[];
  const scroller = {
    top: 0,
    get scrollTop() {
      return this.top;
    },
    set scrollTop(to: number) {
      this.top = Math.max(0, Math.min(600, to));
    },
    getBoundingClientRect: () => ({ top: 0 }),
    getClientRects: () => [{}],
    compareDocumentPosition: () => 4,
    querySelectorAll: () => { queries++; return blocks; },
    contains: () => false,
  };
  const block = (start: number, end: number, rows: number[]) => ({
    children: rows.map((y) => ({ getBoundingClientRect: () => ({ top: y - scroller.top }) })),
    getBoundingClientRect: () => ({ top: start - scroller.top, bottom: end - scroller.top }),
  }) as unknown as HTMLElement;
  const first = block(100, 520, [100, 500]);
  // Its rows are still virtual when the step is chosen.
  const last = block(990, 1000, []);
  blocks = [first, last];
  const root = scroller as unknown as HTMLElement;
  const releaseFirst = registerChangeBlock(root, first, [0, 1]);
  const releaseLast = registerChangeBlock(root, last, [0]);
  g.document = { activeElement: null };
  g.getComputedStyle = () => ({ lineHeight: "18px" });
  g.requestAnimationFrame = (f: () => void) => frames.push(f);
  const step = (by: 1 | -1) => {
    assert.equal(stepChange(by), true);
    while (frames.length) frames.shift()!();
    return scroller.scrollTop;
  };
  assert.equal(step(1), 36);
  assert.equal(step(1), 436);
  assert.equal(queries, 1, "another mark in the same block needs no DOM scan");
  assert.deepEqual([step(1), step(1), step(1)], [600, 36, 436]);
  assert.deepEqual([step(-1), step(-1), step(-1)], [36, 600, 436]);
  // Scrolled by hand, the next step goes by what is on screen again.
  scroller.scrollTop = 0;
  assert.equal(step(1), 36);
  scroller.scrollTop = 450;
  assert.equal(step(1), 600);
  scroller.scrollTop = 300;
  assert.equal(step(-1), 36);
  scroller.scrollTop = 0;
  assert.equal(step(-1), 600);
  releaseLast();
  blocks = [first];
  assert.equal(step(1), 36);

  const focus = {};
  const otherBlock = {
    children: [],
    getBoundingClientRect: () => ({ top: 100, bottom: 450 }),
  } as unknown as HTMLElement;
  const other = {
    scrollTop: 0,
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({ top: 0 }),
    contains: (node: unknown) => node === focus,
    querySelectorAll: () => [otherBlock],
  } as unknown as HTMLElement;
  const releaseOther = registerChangeBlock(other, otherBlock, [1]);
  g.Node = { DOCUMENT_POSITION_PRECEDING: 2 };
  g.document = { activeElement: focus };
  const firstQueries = queries;
  const firstTop = scroller.top;
  assert.equal(stepChange(1), true);
  assert.equal(other.scrollTop, 54, "focus selects the other diff and its virtual mark");
  assert.equal(queries, firstQueries);
  assert.equal(scroller.top, firstTop);
  const row = { getBoundingClientRect: () => ({ top: 140 - other.scrollTop }) };
  Object.defineProperty(otherBlock, "children", { value: [row, row] });
  while (frames.length) frames.shift()!();
  assert.equal(other.scrollTop, 76, "the rendered row corrects the placeholder estimate");
  releaseOther();
  releaseFirst();
  assert.equal(stepChange(1), false);
  delete g.Node;
  delete g.document;
  delete g.getComputedStyle;
  delete g.requestAnimationFrame;
}

// Unchanged lines between hunks: where each hunk sits, and what is folded or opened around it.
{
  const at = (kind: DiffLine["kind"], oldLine: number | null, newLine: number | null): DiffLine => ({ kind, oldLine, newLine, text: "", words: null });
  const hunk = (...lines: DiffLine[]): Hunk => ({ header: "", oldStart: 0, oldLines: 0, newStart: 0, newLines: 0, lines });
  // Lines 4-6 with line 5 replaced by two, then lines 20-22 with 21 removed.
  const hunks = [
    hunk(at("context", 4, 4), at("removed", 5, null), at("added", null, 5), at("added", null, 6), at("context", 6, 7)),
    hunk(at("context", 20, 21), at("removed", 21, null), at("context", 22, 22)),
  ];
  assert.deepEqual(spans(hunks), [
    { oldLo: 3, oldHi: 6, newLo: 3, newHi: 7 },
    { oldLo: 19, oldHi: 22, newLo: 20, newHi: 22 },
  ]);
  // A pure addition without context sits where the lines before it put it, on the old side.
  assert.deepEqual(spans([hunk(at("added", null, 11), at("added", null, 12))]), [{ oldLo: 10, oldHi: 10, newLo: 10, newHi: 12 }]);

  const kinds = (ps: ReturnType<typeof pieces>) =>
    ps.map((p) => (p.kind === "hunk" ? `h${p.h}` : p.kind === "shown" ? `shown ${p.from}-${p.from + p.hunk.lines.length - 1}` : `folded ${p.from}-${p.to}${p.above ? " above" : ""}${p.below ? " below" : ""}`));
  // Nothing read yet, the file's length unknown: no run after the last hunk.
  assert.deepEqual(kinds(pieces(hunks, [], null)), ["folded 1-3 below", "h0", "folded 7-19 above below", "h1"]);
  assert.deepEqual(kinds(pieces(hunks, [], 30)), ["folded 1-3 below", "h0", "folded 7-19 above below", "h1", "folded 23-30 above"]);

  const lines = (n: number) => Array.from({ length: n }, (_, i) => ({ text: `l${i}` }));
  const source = { lines: lines(24), total: 30 };
  const all = readContextGaps(hunks, hunks.length, source, { lines: lines(30), total: 30 }, false);
  assert.deepEqual(all.map((run) => [run.start, run.lines.length]), [[1, 3], [7, 13], [23, 2]]);
  assert.deepEqual([all[1].lines[0].text, all[1].lines[0].oldText], ["l7", "l6"]);
  const opened = pieces(hunks, all, source.total)[2];
  assert.ok(opened.kind === "shown" && opened.hunk.lines === all[1].lines, "rendering reuses the cached gap rows");
  assert.deepEqual(readContextGaps(hunks, 1, source, null, true).map((run) => run.start), [1]);
  // Opened under the first hunk and over the second; the rest of the run stays folded.
  let known = addKnown([], 7, contextLines(7, 1, lines(3)));
  known = addKnown(known, 17, contextLines(17, 1, lines(3)));
  const ps = pieces(hunks, known, 30);
  assert.deepEqual(kinds(ps), ["folded 1-3 below", "h0", "shown 7-9", "folded 10-16 above below", "shown 17-19", "h1", "folded 23-30 above"]);
  // All pieces of the same gap point back to its original fold when it closes.
  assert.deepEqual(ps.slice(2, 5).map((part) => part.kind === "hunk" ? null : part.gap), [7, 7, 7]);
  // Opened lines carry both numbers: one more line on the new side after the first hunk.
  const shown = ps[2].kind === "shown" ? ps[2].hunk.lines[0] : null;
  assert.deepEqual([shown?.oldLine, shown?.newLine, shown?.kind], [7, 8, "context"]);
  // The same lines give the same hunk, so its rows are paired once.
  const again = pieces(hunks, known, 30)[2];
  assert.equal(again.kind === "shown" && ps[2].kind === "shown" && again.hunk === ps[2].hunk, true);
  // Runs that meet become one; overlapping ones keep each line once.
  known = addKnown(known, 9, contextLines(9, 1, lines(10)));
  assert.deepEqual(known.map((r) => [r.start, r.lines.length]), [[7, 13]]);
  assert.deepEqual(kinds(pieces(hunks, known, 30)), ["folded 1-3 below", "h0", "shown 7-19", "h1", "folded 23-30 above"]);
  const mixed = addKnown(addKnown([], 7, contextLines(7, 1, lines(2))), 9, contextLines(9, 2, lines(2)));
  const shifted = pieces(hunks, mixed, 30)[2];
  assert.ok(shifted.kind === "shown");
  assert.deepEqual(shifted.hunk.lines.map((line) => line.newLine), [8, 9, 10, 11]);
  // A run read under the last hunk, with the file ending after it.
  assert.deepEqual(kinds(pieces(hunks, addKnown(known, 23, contextLines(23, 0, lines(8))), 30)).slice(-2), ["h1", "shown 23-30"]);
  assert.deepEqual(pieces([], [], 10), []);
}

// Unmounted blocks copy only the displayed rows, preserving blank lines and omitting missing halves.
{
  const lines = [line("removed", "old"), line("added", "new"), line("added", "extra"), line("context"), line("context", "cut")];
  const hunk = { header: "", oldStart: 1, oldLines: 3, newStart: 1, newLines: 4, lines };
  assert.deepEqual(blockText(hunk, 4, 1, 2), ["new", "extra"]);
  assert.deepEqual(blockText(hunk, 4, 0, 3, "left"), ["old", ""]);
  assert.deepEqual(blockText(hunk, 4, 1, 3, "right"), ["extra", ""]);
}

// Copying a virtualized context row follows the displayed side, including hidden indentation.
{
  const hunk = { header: "", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [
    { ...line("context", "    finish()"), oldText: "finish()" },
  ] };
  assert.deepEqual(blockText(hunk, 1, 0, 1), ["    finish()"]);
  assert.deepEqual(blockText(hunk, 1, 0, 1, "left"), ["finish()"]);
  assert.deepEqual(blockText(hunk, 1, 0, 1, "right"), ["    finish()"]);
}
