import assert from "node:assert/strict";
import { test } from "node:test";
import { choose, advance, record, travel, documentText, addLines, removeLines, checkLine, takeBoth } from "../src/lib/conflictSession.ts";
import { toResolution, conflictSides, mergeSimple, openMarkers, unresolved } from "../src/lib/conflicts.ts";
import { changeMarks, markLabel, stepMark } from "../src/lib/conflictNavigation.ts";

const row = { k: 0, ours: ["A"], theirs: ["B"], base: [], result: [], first: { ours: 1, theirs: 1 } };
const sides = conflictSides({ oursLabel: "a", theirsLabel: "b", yours: "ours" });
const both = choose(row, choose(row, null, "theirs"), "ours");
assert.equal(toResolution(both!, sides, { kind: "conflict", ...row }), "theirsThenOurs");
assert.equal(choose(row, both, "ours"), "left");
assert.equal(choose(row, "left", "theirs"), null);
assert.equal(advance([null, "both", null], 0, -1), 2);
assert.equal(advance([null, "both", null, null], 2, -1), 0);
assert.equal(advance([null, "both", null, null], 2, 1), 3);
assert.equal(advance([null, "left"], 0, 1), 0);
assert.equal(advance(["left"], 0, 1), -1);
const start = { choices: [null], edits: {} };
const state = record({ now: start, past: [], future: [] }, { choices: [both], edits: {} });
assert.deepEqual(travel(travel(state, false), true), state);
assert.equal(documentText([row], state.now, sides, false), "B\nA\n");
assert.equal(documentText([row], { choices: [{ lines: [] }], edits: {} }, sides, false), "");
assert.equal(documentText([row], { choices: ["both"], edits: {} }, sides, true), "B\nA");

const rebase = conflictSides({ oursLabel: "upstream", theirsLabel: "topic", yours: "theirs" });
assert.equal(toResolution(choose(row, null, "ours", rebase)!, rebase), "ours");
assert.equal(toResolution(choose(row, null, "theirs", rebase)!, rebase), "theirs");
assert.equal(documentText([row], { choices: [choose(row, null, "both", rebase)], edits: {} }, rebase, true), "A\nB");

test("local Both follows click order, group Both stays stage 2 first, swapping changes the IPC pick", () => {
  for (const by of [sides, rebase]) {
    const chunk = { kind: "conflict" as const, ...row };
    for (const first of ["ours", "theirs"] as const) {
      const second = first === "ours" ? "theirs" : "ours";
      const choice = choose(row, choose(row, null, first, by), second, by)!;
      const swapped = takeBoth(row, first === "ours");
      assert.deepEqual(choice, takeBoth(row, first === "theirs"));
      assert.equal(toResolution(choice, by, chunk), first === "ours" ? "oursThenTheirs" : "theirsThenOurs");
      assert.equal(toResolution(swapped, by, chunk), first === "ours" ? "theirsThenOurs" : "oursThenTheirs");
      assert.equal(choose(row, choice, second, by), choose(row, null, first, by));
    }
    assert.equal(toResolution(choose(row, null, "both", by)!, by, chunk), "oursThenTheirs");
    assert.deepEqual(toResolution({ ...takeBoth(row, true), lines: ["edited"] }, by, chunk), { lines: ["edited"] });
  }
});

test("non-adjacent checks, shift ranges and insertion preserve source order and manual lines", () => {
  const block = { ...row, ours: ["one", "two", "three", "four"], theirs: ["five", "six"] };
  const checks = checkLine(checkLine([], 3), 0);
  assert.deepEqual(checks, [0, 3]);
  assert.deepEqual(checkLine(checks, 2, 0), [0, 1, 2, 3]);
  assert.deepEqual(checkLine(checks, 3), [0]);
  const ours = addLines(block, null, sides, "ours", checks);
  const draft = addLines(block, ours, sides, "theirs", [1], 1);
  assert.deepEqual(draft.lines, ["one", "six", "four"]);
  assert.deepEqual(removeLines(draft, "theirs"), ours);
  assert.equal(removeLines(ours, "ours"), null);
  const mixed = addLines(block, { lines: ["typed"] }, sides, "theirs", [], 0);
  assert.deepEqual(removeLines(mixed, "theirs"), { lines: ["typed"], sources: [null] });
  assert.equal(unresolved(draft), true);
  assert.equal(unresolved({ lines: draft.lines }), false);
  assert.equal(openMarkers(documentText([block], { ...start, choices: [draft] }, sides, false)), 1);
  assert.equal(mergeSimple([{ kind: "conflict", ...block }], [draft]).decisions[0], draft);
  const marks = changeMarks([block, { ...row, k: 1 }], [draft, "base"], sides);
  assert.equal(stepMark(marks, 1, 1, false), marks[0]);
  assert.equal(markLabel(marks[0], ["Current", "Incoming"]), "In progress");
});
