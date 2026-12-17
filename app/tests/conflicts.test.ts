import { isMerged, mergeConflict, mergedDecision, mergeSimple, simpleCount } from "../src/lib/conflicts.ts";
import { clearConflictScans, fileText, joinLines, kindOf, markedText, markerRoles, markerStarts, maskConflictMarkers, openMarkers, resultBlocks, resultStarts, sideBlocks, sideItems, splitLines, stepIndex, strayMarkers, toResolution, type Sides } from "../src/lib/conflicts.ts";
import type { Chunk, ConflictFile } from "../src/lib/types.ts";
import assert from "node:assert/strict";
import { Text } from "@codemirror/state";

// A merge: main brings in feature; on the screen feature is left, main (yours) right.
const sides: Sides = { left: "theirs", right: "ours", leftLabel: "feature", rightLabel: "main" };
const chunks: Chunk[] = [
  { kind: "same", lines: ["one"] },
  { kind: "conflict", ours: ["2 on main"], base: ["two"], theirs: ["TWO on feature"] },
  { kind: "same", lines: ["three"] },
  { kind: "conflict", ours: ["4"], base: ["four"], theirs: [] },
];

{
  const rows = ["=======", "<<<<<<< left", "const value = '😀';", "||||||| base", "old", "=======", "right", ">>>>>>> right", ""];
  const doc = Text.of(rows);
  const expected = rows.map((line, i) => [1, 3, 5, 7].includes(i) ? " ".repeat(line.length) : line);
  const prefix = maskConflictMarkers(doc);
  assert.equal(prefix(doc.length), expected.join("\n"));
  assert.equal(prefix(doc.line(2).from + 4), "=======\n    ");
  const unmarked = "const plain = true;\n";
  const plainDoc = Text.of(unmarked.split("\n"));
  assert.equal(maskConflictMarkers(plainDoc)(plainDoc.length), unmarked);
  const roles = markerRoles(unmarked);
  assert.equal(markerRoles(unmarked), roles);
  clearConflictScans();
  assert.notEqual(markerRoles(unmarked), roles);
}

// Closing markers can change the worker input far before the edited line.
{
  const rows = ["<<<<<<< left", ...Array(256).fill("a"), "=======", "b", ">>>>>>> right"];
  const closed = Text.of(rows);
  const open = Text.of(rows.slice(0, -1));
  assert.equal(maskConflictMarkers(closed)(closed.line(2).to), " ".repeat(rows[0].length) + "\na");
  assert.equal(maskConflictMarkers(open)(open.line(2).to), rows[0] + "\na");
}

// An empty box is no lines; a box with one empty line can't be told from it, and goes too.
{
  assert.deepEqual(splitLines(""), []);
  assert.deepEqual(splitLines("a\n"), ["a", ""]);
  assert.equal(joinLines(splitLines("a\n\nb")), "a\n\nb");
}

// Open conflicts get git's markers, named by branch; decided ones their lines.
{
  const text = markedText(chunks, [null, { lines: ["4, by hand"] }], sides, false);
  assert.equal(text, ["one", "<<<<<<< feature", "TWO on feature", "=======", "2 on main", ">>>>>>> main", "three", "4, by hand"].join("\n"));
  assert.equal(openMarkers(text), 1);
  assert.deepEqual(markerStarts(text), [1]);
  assert.deepEqual(markerRoles(text), [null, "marker", "left", "marker", "right", "marker", null, null]);

  const withBase = markedText(chunks, ["both", null], sides, true);
  assert.equal(withBase.split("\n").slice(0, 4).join("|"), "one|TWO on feature|2 on main|three");
  // feature removed line four, so its part of the block is empty.
  assert.deepEqual(markerRoles(withBase).slice(4), ["marker", "marker", "base", "marker", "right", "marker"]);
  assert.equal(openMarkers(withBase), 1);
}

// A stray `=======` or an opening marker that never closes is just a line.
{
  assert.equal(openMarkers("a\n=======\nb"), 0);
  assert.equal(openMarkers("<<<<<<< x\na\n=======\nb"), 0);
  assert.equal(openMarkers("<<<<<<< x\na\n=======\nb\n>>>>>>> y\n<<<<<<< x\n=======\n>>>>>>> y"), 2);
}

// A block missing any one of its markers is no conflict, but what is left of it is stray, so
// the file isn't ready; a `=======` the file itself has is not.
{
  const whole = markedText(chunks, [null, "right"], sides, false).split("\n");
  assert.equal(strayMarkers(whole.join("\n"), chunks), 0);
  for (const gone of ["<<<<<<< feature", "=======", ">>>>>>> main"]) {
    const text = whole.filter((l) => l !== gone).join("\n");
    assert.equal(openMarkers(text), 0, gone);
    assert.equal(strayMarkers(text, chunks), 2, gone);
  }
  const own: Chunk[] = [{ kind: "same", lines: ["Title", "======="] }, ...chunks];
  assert.equal(strayMarkers("Title\n=======\none\n2 on main\nthree\n4", own), 0);
  assert.equal(strayMarkers("Title\n=======\none\n=======\nthree\n4", own), 1);
}

// Text to edit ends with the file's own last line break, so it is written as it is.
{
  const decided = markedText(chunks, ["left", "right"], sides, false);
  assert.equal(fileText(chunks, ["left", "right"], sides, false, false), `${decided}\n`);
  assert.equal(fileText(chunks, ["left", "right"], sides, false, true), decided);
  assert.equal(fileText([{ kind: "same", lines: [""] }], [], sides, false, false), "\n");
  assert.equal(fileText([], [], sides, false, false), "");

  // Lines are counted after the decisions: all deleted is an empty file, not one empty line.
  const only: Chunk[] = [{ kind: "conflict", ours: ["main"], base: ["base"], theirs: ["incoming"] }];
  assert.equal(fileText(only, [{ lines: [] }], sides, false, false), "");
  assert.equal(fileText([...only, ...only], [{ lines: [] }, { lines: [] }], sides, false, false), "");
  assert.equal(fileText(only, [{ lines: [""] }], sides, false, false), "\n");
  assert.equal(fileText([{ kind: "same", lines: ["header"] }, ...only], [{ lines: [] }], sides, false, false), "header\n");
  assert.equal(fileText(only, [{ lines: ["merged"] }], sides, false, false), "merged\n");
  assert.equal(fileText(only, [{ lines: ["merged"] }], sides, false, true), "merged");
  assert.equal(fileText(only, [null], sides, false, false), "<<<<<<< feature\nincoming\n=======\nmain\n>>>>>>> main\n");
}

// Both, as it reads on screen: the left side first.
{
  assert.equal(toResolution("both", sides), "theirsThenOurs");
  assert.equal(toResolution("left", sides), "theirs");
  assert.deepEqual(toResolution({ lines: [] }, sides), { lines: [] });
  const rebase: Sides = { left: "ours", right: "theirs", leftLabel: "main", rightLabel: "auth" };
  assert.equal(toResolution("both", rebase), "oursThenTheirs");
}

// Stepping goes round the ends.
{
  assert.equal(stepIndex(2, 1, 3), 0);
  assert.equal(stepIndex(0, -1, 3), 2);
  assert.equal(stepIndex(0, 1, 0), 0);
}

// The kind of conflict, by branch.
{
  const file = (over: Partial<ConflictFile>): ConflictFile => ({ path: "a", base: true, ours: true, theirs: true, binary: false, link: false, text: true, renamed: null, chunks: [], ...over });
  const label = (side: "ours" | "theirs") => (side === "ours" ? "main" : "feature");
  assert.equal(kindOf(file({}), label).short, "Text");
  assert.equal(kindOf(file({ base: false }), label).short, "Added on both sides");
  assert.equal(kindOf(file({ theirs: false }), label).long, "feature deleted this file, while main changed it.");
  assert.equal(kindOf(file({ renamed: { from: "old.rs", side: "theirs" } }), label).short, "Renamed on feature");
  assert.equal(kindOf(file({ ours: false, renamed: { from: "old.rs", side: "theirs" } }), label).short, "Renamed on feature, deleted on main");
  assert.equal(kindOf(file({ binary: true }), label).short, "Binary file");
}

// Each chunk's first line in the result: open conflicts take none, decided ones their lines.
{
  assert.deepEqual(resultStarts(chunks, [null, null], sides), [1, 2, 2, 3]);
  assert.deepEqual(resultStarts(chunks, ["both", { lines: [] }], sides), [1, 2, 4, 5]);
}

// A side: a line of context around each conflict, the rest folded; a conflict's last line knows it.
{
  const long: Chunk[] = [
    { kind: "same", lines: ["    a", "    b", "    c"] },
    { kind: "conflict", ours: ["    x", "    y"], base: [], theirs: [] },
    { kind: "same", lines: ["    d", "    e", "    f", "    g"] },
    { kind: "conflict", ours: ["    z"], base: [], theirs: [] },
  ];
  const items = sideItems(long, "ours");
  assert.deepEqual(
    items.map((i) => (i.kind === "line" ? `${i.no}:${i.text}${i.end ? "." : ""}` : i.kind === "fold" ? `fold ${i.count}` : `${i.kind} ${i.k}`)),
    ["fold 2", "3:c", "head 0", "4:x", "5:y.", "6:d", "fold 2", "9:g", "head 1", "10:z."],
  );
  assert.deepEqual(
    sideItems(long, "theirs").filter((i) => i.kind === "empty").map((i) => i.kind === "empty" && i.k),
    [0, 1],
  );
  // Blocks know the conflicts whose heads they hold.
  const parts = sideBlocks(items, 4);
  assert.deepEqual(parts.map((b) => [b.start, b.end, b.first, b.last]), [[0, 4, 0, 0], [4, 8, Infinity, -1], [8, 10, 1, 1]]);
  assert.equal(parts[0].rows, 1.6 + 1 + 1.6 + 1);
}

// A side of a file added on both sides, 200,000 lines long, is read without running out of stack.
{
  const big = Array.from({ length: 200000 }, (_, i) => `  line ${i}`);
  const items = sideItems([{ kind: "conflict", ours: big, base: [], theirs: ["x"] }], "ours");
  assert.equal(items.length, 200001);
  assert.equal(items[1].kind === "line" && items[1].text, "line 0");
}

// The result in blocks: agreed lines split where a block is full, a conflict's head always in one.
{
  const parts = resultBlocks(chunks, 2);
  assert.deepEqual(
    parts.map((b) => b.pieces.map((p) => `${p.ci}:${p.from}-${p.to}${p.head ? "h" : ""}`).join(" ")),
    ["0:0-1 1:0-1h", "1:1-2 2:0-1", "3:0-1h"],
  );
  assert.deepEqual(parts.map((b) => [b.first, b.last]), [[0, 0], [Infinity, -1], [1, 1]]);
  const long: Chunk[] = [{ kind: "same", lines: Array.from({ length: 150 }, (_, i) => `${i}`) }];
  assert.deepEqual(resultBlocks(long, 64).map((b) => b.pieces.map((p) => [p.from, p.to])), [[[0, 64]], [[64, 128]], [[128, 150]]]);
}

// Simple conflicts: the sides changed different lines of what they started from.
{
  type C = Extract<Chunk, { kind: "conflict" }>;
  const c = (base: string[], ours: string[], theirs: string[]): C => ({ kind: "conflict", base, ours, theirs });
  const text = (chunk: C) => mergeConflict(chunk)?.map((l) => `${l.from}:${l.text}`) ?? null;

  // Next to each other: git conflicts, the lines merge, each from its side.
  assert.deepEqual(text(c(["a", "b"], ["A", "b"], ["a", "B"])), ["ours:A", "theirs:B"]);
  // Apart, with an untouched line in between, and lines added on one side.
  assert.deepEqual(text(c(["a", "b", "c", "d"], ["A", "b", "c", "d", "e"], ["a", "b", "C", "d"])), ["ours:A", "base:b", "theirs:C", "base:d", "ours:e"]);
  // A line removed on one side and another changed on the other.
  assert.deepEqual(text(c(["a", "b"], ["b"], ["a", "B"])), ["theirs:B"]);
  // The same change on both sides goes in once, beside a change of one side.
  assert.deepEqual(text(c(["a", "b", "c"], ["A", "b", "c"], ["A", "b", "C"])), ["ours:A", "base:b", "theirs:C"]);

  // The same line changed on both sides: a real conflict.
  assert.equal(mergeConflict(c(["a"], ["A"], ["á"])), null);
  // Both add lines in the same place: their order isn't clear.
  assert.equal(mergeConflict(c(["a"], ["a", "x"], ["a", "y"])), null);
  // One adds right next to a line the other changed.
  assert.equal(mergeConflict(c(["a", "b"], ["A", "b"], ["a", "x", "b"])), null);
  // No common version, as when both sides add the file.
  assert.equal(mergeConflict(c([], ["x"], ["y"])), null);
  // A side that changed nothing is no conflict to merge here.
  assert.equal(mergeConflict(c(["a", "b"], ["a", "b"], ["a", "B"])), null);

  // The decision holds the lines, marked as Oxbow's merge.
  const merged = mergedDecision(c(["a", "b"], ["A", "b"], ["a", "B"]));
  assert.deepEqual(merged, { lines: ["A", "B"], merged: true });
  assert.equal(isMerged(merged), true);
  assert.equal(isMerged({ lines: ["A"] }), false);
  assert.equal(isMerged("left"), false);
  assert.equal(isMerged(null), false);
  assert.equal(mergedDecision({ kind: "same", lines: ["a"] }), null);
  // What it writes is a resolution of lines, as one typed by hand.
  assert.deepEqual(toResolution(merged!, sides), { lines: ["A", "B"] });

  // Apply Non-Conflicting Changes: open simple conflicts merge, decided and real ones stay.
  const file: Chunk[] = [
    { kind: "same", lines: ["top"] },
    c(["a", "b"], ["A", "b"], ["a", "B"]),
    { kind: "same", lines: ["middle"] },
    c(["x"], ["X"], ["ẋ"]),
    c(["p", "q"], ["P", "q"], ["p", "Q"]),
  ];
  assert.equal(simpleCount(file, [null, null, null]), 2);
  const { decisions, merged: count } = mergeSimple(file, [null, null, "right"]);
  assert.equal(count, 1);
  assert.deepEqual(decisions, [{ lines: ["A", "B"], merged: true }, null, "right"]);
  assert.equal(markedText(file, decisions, sides, false).split("\n").slice(0, 4).join(","), "top,A,B,middle");
}

// A conflict too long to line up stays for the user.
{
  const long = Array.from({ length: 2100 }, (_, i) => `line ${i}`);
  const ours = long.map((l, i) => (i % 2 ? l : `${l} ours`));
  const theirs = long.map((l, i) => (i % 2 ? `${l} theirs` : l));
  assert.equal(mergeConflict({ kind: "conflict", base: long, ours, theirs }), null);
}

// Real Git worktree markers may use diff3/zdiff3, CRLF and an attribute-defined width.
{
  const { workingText } = await import("../src/lib/conflicts.ts");
  for (const width of [7, 12]) for (const eol of ["\n", "\r\n"]) {
    const working = ["partial manual change", `${"<".repeat(width)} HEAD`, "ours", `${"|".repeat(width)} base`, "ancestor", "=".repeat(width), "theirs", `${">".repeat(width)} topic`, ""].join(eol);
    assert.equal(openMarkers(working), 1);
    assert.equal(strayMarkers(working, []), 0);
    const imported = workingText({ chunks: [], worktree: working } as unknown as ConflictFile)!;
    assert.equal(imported.text, working);
    assert.equal(imported.start, working);
    const partial = working.replace(`${">".repeat(width)} topic`, "finished manually");
    assert.equal(openMarkers(partial), 0);
    assert.equal(strayMarkers(partial, []), 3);
  }
}

// Filtering cannot promote staged paths to editable conflicts, even after a rename.
{
  const { conflictGroups } = await import("../src/lib/conflicts.ts");
  const { filterFileGroups } = await import("../src/lib/fileFilter.ts");
  const groups = conflictGroups([{ path: "src/live" }], ["src/live", "done"], [
    { path: "done", oldPath: "src/old" }, { path: "src/auto" }, { path: "elsewhere" },
  ]);
  const matches = filterFileGroups(groups, { text: "src/" });
  assert.deepEqual(matches.map(g => [g.label, g.files.map(f => f.path), g.disabled]), [
    ["Conflicts", ["src/live"], false], ["Resolved", ["done"], true], ["Merged automatically", ["src/auto"], true],
  ]);
  assert.equal(groups[2].files.length, 2);
  assert.deepEqual(filterFileGroups(groups, { text: "missing" }), []);
}
