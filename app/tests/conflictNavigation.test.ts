import assert from "node:assert/strict";
import { test } from "node:test";
import { changeMarks, columnHit, findColumns, markColor, markLabel, markPositions, stepMark } from "../src/lib/conflictNavigation.ts";
import { columnDoc } from "../src/lib/conflictColumns.ts";
import { partialRows, type ConflictRow } from "../src/lib/conflictRows.ts";
import { conflictSides, type Decision } from "../src/lib/conflicts.ts";

const merge = conflictSides({ yours: "ours", oursLabel: "main", theirsLabel: "feature" });
const rebase = conflictSides({ yours: "theirs", oursLabel: "upstream", theirsLabel: "topic" });
const row = (k: number | null, origin?: "ours" | "theirs"): ConflictRow => ({
  k, origin, first: { ours: 4, theirs: 7 }, base: [], ours: ["a"], result: [], theirs: ["b"],
});

test("navigate from the selected change, skipping resolved and automatic rows unless requested", () => {
  const rows = [row(0), row(null), row(null, "theirs"), row(1), row(2)];
  const marks = changeMarks(rows, [null, "left", null], merge);
  assert.deepEqual(marks.map((m) => m.row), [0, 2, 3, 4]);
  assert.deepEqual(markPositions([10, 20, 10, 20, 40], marks), [5, 35, 50, 80]);
  assert.equal(stepMark(marks, 0, 1, false)?.k, 2);
  assert.equal(stepMark(marks, 0, -1, false)?.k, 2);
  assert.equal(stepMark(marks, 0, 1, true)?.status, "auto");
  assert.equal(stepMark(marks, 2, 1, true)?.k, 1);
  assert.equal(stepMark(marks, 2, -1, false)?.k, 0);
  assert.equal(stepMark(marks, 2, 1, false)?.k, 2);
  const done = changeMarks(rows, ["right", "left", "both"], merge);
  assert.equal(stepMark(done, 2, 1, false), undefined);
  assert.equal(stepMark(done, 4, 1, true)?.k, 0);
  assert.equal(stepMark([], -1, -1, true), undefined);
});

test("map and jump list distinguish open and partial conflicts from all finished choices", () => {
  const choices: Decision[] = [null, { lines: ["a"], sources: ["ours"] }, "left", "right", "base", "both",
    { lines: ["a"] }, { lines: ["b"], merged: true }, { lines: ["ab"], combined: true }];
  const rows = [...choices.map((_, k) => row(k)), row(null, "ours")];
  const colors = changeMarks(rows, choices, merge).map(markColor);
  assert.deepEqual(colors.slice(0, 2), ["var(--orange)", "var(--orange)"]);
  assert.ok(colors.slice(2, -1).every(color => color === "var(--conflict-resolved)"));
  assert.equal(colors.at(-1), "var(--text2)");
});

test("labels use stages, including legacy Both, manual text, simple merges and unknown line numbers", () => {
  const choices: Decision[] = ["left", "right", "both", { lines: ["a","b"], order: "oursThenTheirs" },
    { lines: [] }, { lines: ["b"], merged: true }, null];
  const rows = choices.map((_, k) => row(k));
  assert.deepEqual(changeMarks(rows, choices, merge).map((mark) => markLabel(mark, ["Current", "Incoming"])),
    ["Incoming", "Current", "Both", "Both", "Edited", "Auto-merged", "Unresolved"]);
  assert.deepEqual(changeMarks(rows, choices, rebase).slice(0, 2).map((mark) => markLabel(mark, ["Upstream", "Your commit"])),
    ["Upstream", "Your commit"]);
  const partial = partialRows([{ kind: "conflict", ours: [], theirs: ["x"], base: [] }]);
  assert.equal(changeMarks(partial, [null], merge)[0].line, 0);
});

const doc = (parts: string[][], editing = -1) => columnDoc(parts.map((lines, k) => ({
  lines, first: 1, k, tone: "context" as const,
})), editing);
const docs = {
  ours: doc([["A.", "a."], ["no"]]),
  result: doc([[], ["a.a."]]),
  theirs: doc([["İ😀a."], []]),
};

test("All columns walks aligned lines, then columns, with literal Unicode-safe UTF-16 offsets", () => {
  const matches = findColumns(docs, "a.", false);
  assert.deepEqual(matches.all.map((_, i) => columnHit(matches, "all", i)), [
    { side: "ours", from: 0 }, { side: "theirs", from: 3 }, { side: "ours", from: 3 },
    { side: "result", from: 0 }, { side: "result", from: 2 },
  ]);
  assert.deepEqual(columnHit(matches, "result", 1), { side: "result", from: 2 });
  assert.equal(columnHit(matches, "result", 2), undefined);
  assert.deepEqual(findColumns(docs, "a.", true).ours, [3]);
  assert.equal(findColumns(docs, "", false).all.length, 0);
  assert.equal(findColumns(docs, "a*", false).all.length, 0);
});

test("ignore spacers, account for the temporary caret line, and search the live text in review", () => {
  const result = doc([[], ["a.a."]], 0);
  assert.deepEqual(findColumns({ ...docs, result }, "a.", true).result, [1, 3]);
  assert.deepEqual(findColumns(docs, "a.", true, "external\r\na.").result, [9]);
  assert.deepEqual(findColumns(docs, "a.", true, "").result, []);
  assert.deepEqual(findColumns(docs, "<<<<<<<", true, "<<<<<<< HEAD\na.").result, [0]);
});
