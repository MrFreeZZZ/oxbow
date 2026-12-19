import assert from "node:assert/strict";
import { baseHighlights, baseNumbers, buildConflictRows, deletionRow, partialRows, pristine } from "../src/lib/conflictRows.ts";
import type { Chunk } from "../src/lib/types.ts";

const chunks: Chunk[] = [
  { kind: "same", lines: ["first", "same"] },
  { kind: "conflict", ours: ["A", "a"], theirs: ["B"], base: ["base"] },
  { kind: "same", lines: ["same", "last"] },
];
const ours = { text: "first\nsame\nA\na\nsame\nold\n", lines: [1, 2, 3, 4, 5, 0] };
const theirs = { text: "old\nsame\nB\nsame\nlast\n", lines: [0, 2, 3, 4, 5] };
const rows = buildConflictRows(chunks, ours, theirs)!;
for (const side of ["ours", "theirs"] as const) assert.equal(rows.flatMap((r) => r[side]).join("\n") + "\n", { ours, theirs }[side].text);
assert.deepEqual(
  rows.filter((r) => r.origin).map((r) => r.origin),
  ["ours", "theirs"],
);
assert.deepEqual(rows.find((r) => r.k === 0)?.ours, ["A", "a"]);
assert.equal(buildConflictRows(chunks, ours, { ...theirs, lines: [] }), null);
const working = "first\nsame\n<<<<<<< HEAD\nA\na\n=======\nB\n>>>>>>> topic\nsame\nlast";
assert.ok(pristine(chunks, working, true));
assert.ok(pristine(chunks, working.replaceAll("\n", "\r\n") + "\r\n", false));
assert.ok(!pristine(chunks, working.replace("first", "edit"), true));
assert.ok(!pristine(chunks, "rerere", true));

const deleted = buildConflictRows(chunks, ours, { text: "first\ndrop\nsame\nremove\nB\nsame\nlast\n", lines: [1, 3, 5, 6, 7] })!;
assert.deepEqual(
  deleted.filter((row) => !row.result.length && row.k === null).map((row) => row.theirs),
  [["drop"], ["remove"]],
);
assert.equal(deleted.find((row) => row.result.includes("same"))?.origin, undefined);
assert.deepEqual(deleted.find((row) => row.k === 0)?.theirs, ["B"]);
for (const gone of ["ours", "theirs"] as const) {
  assert.deepEqual(deletionRow(gone, "kept\n", "old\n", "kept\n")?.[gone], []);
  assert.deepEqual(deletionRow(gone, "kept\n", "old\n", "kept\n")?.[gone === "ours" ? "theirs" : "ours"], ["kept"]);
  assert.equal(deletionRow(gone, "kept\n", "old\n", "external"), null);
}

for (const side of ["ours", "theirs"] as const) {
  for (const first of [["A"], []]) {
    const other = side === "ours" ? "theirs" : "ours";
    const source = [...first, "same", "drop"];
    const pair = {
      [side]: { text: source.join("\n") + "\n", lines: first.length ? [1, 2] : [1] },
      [other]: { text: "B\nsame\n", lines: [1, 2] },
    };
    const rows = buildConflictRows(
      [
        { kind: "conflict", ours: ["B"], theirs: ["B"], base: ["X"], [side]: first },
        { kind: "same", lines: ["same"] },
      ],
      pair.ours,
      pair.theirs,
    )!;
    assert.deepEqual(
      rows.flatMap((r) => r[side]),
      source,
    );
    assert.deepEqual(
      rows.flatMap((r) => r[other]),
      ["B", "same"],
    );
    assert.equal(rows.at(-1)?.first[side], source.length);
  }
  assert.equal(deletionRow(side, "original\n", "", "original"), null);
  assert.equal(deletionRow(side, "original\r\n", "", "original\n"), null);
  assert.deepEqual(deletionRow(side, "original", "", "original")?.[side === "ours" ? "theirs" : "ours"], ["original"]);
}

assert.equal(pristine(chunks, null, true), false);
assert.equal(pristine(chunks, undefined, false), false);

const partial = partialRows(chunks);
assert.deepEqual(
  partial.flatMap((r) => r.ours),
  ["A", "a"],
);
assert.deepEqual(
  partial.flatMap((r) => r.theirs),
  ["B"],
);
assert.deepEqual(
  partial.flatMap((r) => r.result),
  ["first", "same", "same", "last"],
);

// An insertion has an anchor in the ancestor but must not tint the next unchanged line.
{
  const parts: Chunk[] = [
    { kind: "same", lines: ["before"] },
    { kind: "conflict", ours: ["one"], theirs: ["two"], base: [] },
    { kind: "same", lines: ["between"] },
    { kind: "conflict", ours: ["three"], theirs: ["four"], base: ["old", "tail"] },
    { kind: "conflict", ours: ["five"], theirs: ["six"], base: [] },
  ];
  const starts = baseNumbers(parts, { text: "before\nbetween\nold\ntail\n", lines: [1, 2, 3, 4] });
  assert.deepEqual(starts, [2, 3, 5]);
  assert.deepEqual([...baseHighlights(partialRows(parts), starts)], [3, 4]);
  assert.equal(baseHighlights(partialRows(parts), [null, null, null]).size, 0);
}
