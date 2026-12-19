import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileText, resultOf, toResolution, type Decision, type Sides } from "../src/lib/conflicts.ts";
import { reviewDraft } from "../src/lib/conflictReview.ts";
import { pristine } from "../src/lib/conflictRows.ts";
import { documentText, takeBoth } from "../src/lib/conflictSession.ts";
import { makeDraft, readDraft, takeDraft } from "../src/lib/drafts.ts";
import type { Chunk, ConflictFile } from "../src/lib/types.ts";

const sides: Sides = { left: "ours", right: "theirs", leftLabel: "main", rightLabel: "topic" };

test("Take Both, a partial selection and an open block survive large draft round trips", () => {
  const count = 70_000;
  const ours = Array(count).fill("a"), theirs = Array(count).fill("b");
  const row = { k: 0, first: { ours: 1, theirs: 1 }, base: ["x"], result: [], ours, theirs };
  const both = takeBoth(row, false);
  const chunk = { kind: "conflict" as const, ...row };
  const expected = "a\n".repeat(count) + "b\n".repeat(count);
  assert.equal(documentText([row], { choices: [both], edits: {} }, sides, false), expected);
  const state = takeDraft(null, "merge", ["large.txt"]);
  state.stages.set("large.txt", "s");
  state.choices.set("large.txt", [both]);
  state.results.set("large.txt", expected);
  const draft = makeDraft("merge", state, ["large.txt"], 1);
  const back = takeDraft(readDraft(JSON.parse(JSON.stringify(draft))), "merge", ["large.txt"]);
  const restored = back.choices.get("large.txt")!;
  assert.equal(fileText([chunk], restored, sides, false, false), expected);
  assert.equal(back.results.get("large.txt"), expected);
  assert.equal(toResolution(restored[0]!, sides, chunk), "oursThenTheirs");
  const partial = { lines: both.lines, sources: both.lines.map(() => null) };
  assert.equal(fileText([chunk], [partial], sides, true, false), "<<<<<<< Partial result\n" + expected + "=======\nx\n>>>>>>> Base\n");
});

test("large context and marker bodies never become function arguments", () => {
  const lines = Array(140_000).fill("x");
  const body = "x\n".repeat(lines.length);
  assert.equal(fileText([{ kind: "same", lines }], [], sides, false, false), body);
  const chunk: Chunk = { kind: "conflict", ours: lines, base: lines, theirs: lines };
  assert.equal(fileText([chunk], [null], sides, true, false),
    "<<<<<<< main\n" + body + "||||||| common ancestor\n" + body + "=======\n" + body + ">>>>>>> topic\n");
});

test("Git's closing marker has its own terminator even when both versions end without LF", () => {
  const dir = mkdtempSync(join(tmpdir(), "oxbow-final-marker-"));
  try {
    for (const eol of ["\n", "\r\n"]) for (const diff3 of [false, true]) for (const open of [true, false]) {
      const end = open ? "" : eol;
      const prefix = eol === "\n" ? "" : "header" + eol;
      const files = ["A", "X", "B"].map(s => {
        const name = join(dir, s);
        writeFileSync(name, prefix + s + end);
        return name;
      });
      const merged = spawnSync("git", ["merge-file", "-p", ...(diff3 ? ["--diff3"] : []),
        "-L", "HEAD", "-L", "ancestor", "-L", "topic", ...files], { encoding: "utf8" });
      assert.equal(merged.status, 1, merged.stderr);
      const chunks: Chunk[] = prefix ? [{ kind: "same", lines: ["header"] }] : [];
      chunks.push({ kind: "conflict", ours: ["A"], base: ["X"], theirs: ["B"] });
      const working = merged.stdout;
      assert.equal(pristine(chunks, working, open), true, JSON.stringify(working));
      assert.equal(pristine(chunks, working.replace("\nA", "\nchanged"), open), false);
      assert.equal(pristine(chunks, working + eol, open), false);
      assert.equal(pristine(chunks, working + "outside", open), false);
      if (diff3) assert.equal(pristine(chunks, working.replace("\nX", "\nedited"), open), false);
      assert.equal(fileText(chunks, ["left"], sides, false, open), (prefix + "A" + end).replaceAll("\r\n", "\n"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the last picked version controls EOF in drafts, Edit as Text and context edits", () => {
  const row = { k: 0, first: { ours: 2, theirs: 2 }, base: ["X"], result: [], ours: ["A"], theirs: ["B"] };
  const same = { ...row, k: null, result: ["context"] };
  const file: ConflictFile = {
    path: "a", base: true, ours: true, theirs: true, text: true, binary: false, link: false, renamed: null,
    stages: "s", openEnd: true, openStages: [false, true, false],
    chunks: [{ kind: "same", lines: same.result }, { kind: "conflict", ...row }],
  };
  const swapped: Sides = { ...sides, left: "theirs", right: "ours" };
  const cases: [Sides, Decision, string][] = [
    [sides, "right", "B\n"], [sides, "left", "A"], [sides, "base", "X\n"],
    [swapped, "left", "B\n"], [swapped, "right", "A"],
    [sides, "both", "A\nB\n"], [swapped, "both", "B\nA"],
    [swapped, takeBoth(row, false), "A\nB\n"], [sides, takeBoth(row, true), "B\nA"],
    [sides, { lines: ["edited"] }, "edited"],
  ];
  for (const [by, decision, end] of cases) {
    const choices = [decision];
    assert.equal(resultOf(file, choices, null, by), "context\n" + end);
    assert.equal(fileText(file.chunks, choices, by, true, file), "context\n" + end);
    assert.equal(documentText([same, row], { choices, edits: { 0: ["new"] } }, by, file), "new\n" + end);
    assert.equal(resultOf(file, choices, { text: "manual\n" }, by), "manual\n");
  }
  const two = { ...file, chunks: [file.chunks[1], ...file.chunks] };
  const pending = reviewDraft([row, same, { ...row, k: 1 }], { choices: [null, "right"], edits: {} }, sides, two);
  assert.ok(pending.text?.endsWith("context\nB\n"));
  const empty: ConflictFile = { ...file, chunks: [file.chunks[0], { kind: "conflict", ...row, theirs: [] }] };
  assert.equal(resultOf(empty, ["both"], null, sides), "context\nA");
  assert.equal(resultOf(empty, ["right"], null, sides), "context\n");
  assert.equal(resultOf({ ...file, openStages: undefined }, ["right"], null, sides), "context\nB");
  file.openStages = [true, false, true];
  assert.equal(resultOf(file, ["both"], null, sides), "context\nA\nB");
  assert.equal(resultOf(file, ["both"], null, swapped), "context\nB\nA\n");
  assert.equal(resultOf(file, ["base"], null, sides), "context\nX");
});
