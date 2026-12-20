import assert from "node:assert/strict";
import { test } from "node:test";
import { analysisDiff, comparisonRows, emptyComparison, versionRange } from "../src/lib/conflictAnalysis.ts";
import { conflictSides, toResolution } from "../src/lib/conflicts.ts";
import { changeMarks, markLabel } from "../src/lib/conflictNavigation.ts";
import { choose, documentText, record, travel } from "../src/lib/conflictSession.ts";
import { makeDraft, takeDraft, readDraft } from "../src/lib/drafts.ts";
import type { Hunk } from "../src/lib/types";

const row = { k: 0, first: { ours: 4, theirs: 7 }, base: ["old"], ours: ["left"], theirs: ["right"], result: [] };

test("Review and Base distinguish an empty file from a missing one even without changed lines", () => {
  const removed = { beforeExists: true, afterExists: false, hunks: [] };
  const kept = { beforeExists: false, afterExists: true, hunks: [] };
  assert.equal(emptyComparison(removed, "Result"), "Result deletes the empty file.");
  assert.equal(emptyComparison(removed, "Incoming"), "Incoming deletes the empty file.");
  assert.equal(emptyComparison(kept, "Result"), "Result keeps an empty file that is missing on this side.");
  for (const exists of [true, false]) {
    const same = { beforeExists: exists, afterExists: exists, hunks: [] };
    assert.equal(emptyComparison(same, "Result", "Result matches Current."), "Result matches Current.");
  }
});
const hunk: Hunk = {
  header: "", oldStart: 2, newStart: 7, oldLines: 2, newLines: 2,
  lines: [
    { kind: "removed", oldLine: 2, newLine: null, text: "gone", words: null },
    { kind: "context", oldLine: 3, newLine: 7, text: "same", words: null },
    { kind: "added", oldLine: null, newLine: 8, text: "new", words: null },
  ],
};

test("comparison uses separate stage offsets and distinguishes empty from unknown ranges", () => {
  assert.deepEqual(versionRange(row, "ours", [2]), { start: 4, end: 4 });
  assert.deepEqual(versionRange(row, "theirs", [2]), { start: 7, end: 7 });
  assert.equal(versionRange(row, "base", [null]), null);
  const empty = versionRange({ ...row, base: [] }, "base", [3]);
  assert.deepEqual(empty, { start: 3, end: 2 });
  assert.equal(comparisonRows(hunk, empty, null), null);
  assert.deepEqual(comparisonRows(hunk, versionRange(row, "base", [2]), null), { first: 0, last: 0 });
  assert.deepEqual(comparisonRows(hunk, empty, { start: 8, end: 8 }), { first: 2, last: 2 });
  const { file } = analysisDiff("a", [hunk]);
  assert.deepEqual([file.additions, file.deletions], [1, 1]);
});

for (const yours of ["ours", "theirs"] as const) {
  test("Base survives drafts and undo without changing other choices or edits, yours = " + yours, () => {
    const sides = conflictSides({ yours, oursLabel: "main", theirsLabel: "topic" });
    const rows = [row, { ...row, k: null }, { ...row, k: 1 }];
    const before = { choices: [{ lines: ["edited"] }, { lines: ["second"] }], edits: { 1: ["context edit"] } };
    const after = { ...before, choices: ["base" as const, before.choices[1]] };
    const session = record({ now: before, past: [], future: [] }, after);
    assert.deepEqual(travel(session, false).now, before);
    assert.deepEqual(travel(travel(session, false), true).now, after);
    assert.equal(documentText(rows, after, sides, false), "old\ncontext edit\nsecond\n");
    assert.equal(toResolution("base", sides), "base");
    assert.equal(choose(row, "base", "theirs", sides), null);
    assert.equal(markLabel(changeMarks(rows, after.choices, sides)[0], ["Current", "Incoming"]), "Base");
    const state = takeDraft(null, "step", ["a"], yours);
    state.stages.set("a", "index");
    state.choices.set("a", after.choices);
    const draft = makeDraft("step", state, ["a"], 1000, yours);
    const loaded = takeDraft(readDraft(JSON.parse(JSON.stringify(draft))), "step", ["a"], yours);
    assert.deepEqual(loaded.choices.get("a"), after.choices);
  });
}
