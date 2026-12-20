import assert from "node:assert/strict";
import { test } from "node:test";
import { EditorState } from "@codemirror/state";
import { columnDoc, editResult, alignRows, rowAtHeight, type Segment } from "../src/lib/conflictColumns.ts";

const parts: Segment[] = [["a", "b"], ["c"], [], ["d", "e"]].map((lines, i) => ({
  lines,
  k: [null, 0, 1, null][i],
  tone: "context",
  first: 1,
}));
const doc = columnDoc(parts);
const initial = { choices: ["left" as const, null], edits: {} };
const state = EditorState.create({ doc: doc.text });
test("virtual space between blocks is never text or a line number", () => {
  assert.equal(doc.text, "a\nb\nc\nd\ne");
  assert.deepEqual(doc.owners, [0, 0, 1, 3, 3]);
  const layout = alignRows(
    [true, true, true, false],
    [
      [20, 40, 0, 20],
      [40, 20, 0, 20],
      [20, 20, 30, 30],
    ],
    10,
  );
  assert.deepEqual(layout.heights, [40, 40, 30, 30]);
  assert.deepEqual(layout.gaps[1], [0, 10, 0, 40]);
});
test("partial result actions occupy virtual space below code, including across empty blocks", () => {
  const layout = alignRows(
    [true, true, true, false],
    [
      [80, 20, 20, 20],
      [20, 0, 40, 20],
      [20, 20, 20, 20],
    ],
    20,
    [32, 0, 32, 0],
  );
  assert.deepEqual(layout.measured[1], [52, 0, 72, 20]);
  assert.deepEqual(layout.heights, [80, 20, 72, 20]);
  assert.deepEqual(layout.gaps[1], [14, 0, 66, 32]);
  assert.deepEqual(layout.gaps[0], [0, 0, 26, 26]);
});

test("clearing partial text does not consume the next line or drop the finish action", () => {
  const layout = alignRows([true, false], [[19, 19], [0, 19], [19, 19]], 19, [32, 0]);
  assert.deepEqual(layout.heights, [32, 19]);
  assert.deepEqual(layout.gaps[1], [0, 32]);
});

test("editing across decisions leaves skipped conflicts open and preserves exact text", () => {
  const tr = state.update({ changes: { from: 2, to: 7, insert: "P\nQ" } });
  const result = editResult(doc, initial, tr.startState.doc, tr.newDoc, tr.changes);
  assert.deepEqual(result.choices[0], { lines: [] });
  assert.equal(result.choices[1], null);
  assert.deepEqual(result.edits, { 0: ["a", "P"], 3: ["Q", "e"] });
});
test("typing in a new resolution claims only its own line", () => {
  const opened = columnDoc(parts, 2);
  const tr = EditorState.create({ doc: opened.text }).update({ changes: { from: 6, insert: "ok" } });
  assert.deepEqual(editResult(opened, initial, tr.startState.doc, tr.newDoc, tr.changes), { choices: ["left", { lines: ["ok"] }], edits: {} });
});

test("every replacement across row boundaries round-trips exactly", () => {
  for (let from = 0; from <= state.doc.length; from++) {
    for (let to = from; to <= state.doc.length; to++) {
      for (const insert of ["", "α", "\n", "A\nB\nC", "🚊\n"]) {
        const tr = state.update({ changes: { from, to, insert } });
        const result = editResult(doc, initial, tr.startState.doc, tr.newDoc, tr.changes);
        const actual = parts.flatMap((part, i) => {
          if (part.k === null) return result.edits[i] ?? part.lines;
          const d = result.choices[part.k];
          return d && typeof d === "object" ? d.lines : part.lines;
        });
        assert.equal(actual.join("\n"), tr.newDoc.toString());
        assert.equal(result.choices[1], null);
      }
    }
  }
});

test("pointer selection uses the full aligned row including blank space", () => {
  const heights = [19, 47.5, 19, 1900];
  assert.equal(rowAtHeight(heights, -1), -1);
  assert.equal(rowAtHeight(heights, 19), 1);
  assert.equal(rowAtHeight(heights, 66.4), 1);
  assert.equal(rowAtHeight(heights, 66.5), 2);
  assert.equal(rowAtHeight(heights, 1985), 3);
  assert.equal(rowAtHeight(heights, 1985.5), -1);
});

test("manual edits detach only touched lines, including repeated text on opposite sides", () => {
  const lines = ["A", "A", "B", "C"];
  const model = columnDoc([{ k: 0, lines, first: 1, tone: "added" }]);
  const editor = EditorState.create({ doc: model.text });
  const tr = editor.update({ changes: [{ from: 0, to: 1, insert: "typed" }, { from: 4, insert: "extra\n" }] });
  const before = { choices: [{ lines, sources: ["ours", "theirs", "ours", "theirs"] as ("ours" | "theirs")[] }], edits: {} };
  const next = editResult(model, before, tr.startState.doc, tr.newDoc, tr.changes);
  assert.deepEqual(next.choices[0], { lines: ["typed", "A", "extra", "B", "C"], sources: [null, "theirs", null, "ours", "theirs"] });
});
