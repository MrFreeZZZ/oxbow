import assert from "node:assert/strict";
import { test } from "node:test";
import { EditorState } from "@codemirror/state";
import { columnDoc, editResult } from "../src/lib/conflictColumns.ts";
import { changeRanges, decisionOrigins, reviewDraft } from "../src/lib/conflictReview.ts";
import { readDraft } from "../src/lib/drafts.ts";
import { conflictSides, unresolved, type Decision } from "../src/lib/conflicts.ts";
import { takeBoth } from "../src/lib/conflictSession.ts";
import type { Hunk } from "../src/lib/types";

const merge = conflictSides({ yours: "ours", oursLabel: "main", theirsLabel: "branch" });
const rebase = conflictSides({ yours: "theirs", oursLabel: "main", theirsLabel: "branch" });
const row = { k: 0, first: { ours: 1, theirs: 1 }, ours: ["same", "a"], theirs: ["same", "b"], base: ["old"], result: [] };
const context = { ...row, k: null, result: ["first", "last"] };
const review = (d: Decision) => reviewDraft([row], { choices: [d], edits: {} }, merge, false);

test("review uses stage order for rebase, v1, local Both and the same picks as staging", () => {
  assert.deepEqual(review("base"), { text: null, origins: ["base"], picks: ["base"] });
  assert.deepEqual(review("left").picks, ["theirs"]);
  assert.deepEqual(review("both").origins, ["theirs", "theirs", "ours", "ours"]);
  assert.deepEqual(decisionOrigins(row, "left", rebase), ["ours", "ours"]);
  assert.deepEqual(review(takeBoth(row, false)), {
    text: null, picks: ["oursThenTheirs"], origins: ["ours", "ours", "theirs", "theirs"],
  });
  assert.deepEqual(review({ lines: ["ab"], combined: true }).origins, ["both"]);
});

test("review preserves live partial selections, open markers, context edits and final LF", () => {
  assert.deepEqual(review({ lines: ["same", "typed"], sources: ["theirs", null] }), {
    text: "same\ntyped\n", origins: ["theirs", "manual"], picks: [],
  });
  const state = { choices: [null], edits: { 0: ["first", "middle", "last"] } };
  const draft = reviewDraft([context, row], state, merge, true);
  assert.equal(draft.text, "first\nmiddle\nlast\n<<<<<<< branch\nsame\nb\n=======\nsame\na\n>>>>>>> main");
  assert.deepEqual(draft.origins, [null, "manual", null, ...Array(7).fill("pending")]);
  const plain = reviewDraft([context, row], state, merge, true, "first\r\nnew\r\nlast", true);
  assert.equal(plain.text, "first\r\nnew\r\nlast");
  assert.deepEqual(plain.origins, [null, "manual", null]);
  assert.equal(reviewDraft([row], state, merge, false, "", true).text, "");
});

test("confirmed picks keep provenance across edits and draft restore without reopening a conflict", () => {
  const d: Decision = { lines: ["same", "same"], origins: ["ours", "theirs"] };
  const model = columnDoc([{ k: 0, first: 1, lines: d.lines, tone: "added" }]);
  const editor = EditorState.create({ doc: model.text });
  const tr = editor.update({ changes: { from: 0, to: 4, insert: "typed" } });
  const next = editResult(model, { choices: [d], edits: {} }, editor.doc, tr.newDoc, tr.changes, () => decisionOrigins(row, d, merge));
  const read = (choices: Decision[]) => readDraft({
    version: 2, order: "theirsThenOurs", step: "merge", savedAt: 1, seen: ["x"], old: [],
    files: [{ path: "x", stages: "s", choices, text: null, result: "typed\nsame" }],
  })!.files;
  const restored = read(next.choices)[0].choices[0];
  assert.equal(unresolved(restored), false);
  assert.deepEqual(review(restored).origins, ["manual", "theirs"]);
  assert.deepEqual(read([{ lines: ["x"], origins: [] }]), []);
});

test("navigation counts adjacent replacements once and includes first and last changes", () => {
  const lines = [
    { kind: "removed", oldLine: 1, newLine: null, text: "a", words: null },
    { kind: "added", oldLine: null, newLine: 1, text: "b", words: null },
    { kind: "context", oldLine: 2, newLine: 2, text: "keep", words: null },
    { kind: "added", oldLine: null, newLine: 3, text: "c", words: null },
  ] satisfies Hunk["lines"];
  const ranges = changeRanges({ lines, header: "", oldStart: 1, newStart: 1, oldLines: 2, newLines: 3 });
  assert.equal(ranges.length, 2);
  assert.equal(ranges[0].first, 0);
  assert.equal(ranges[0].last + 2, ranges[1].first);
  assert.deepEqual(changeRanges(), []);
});
