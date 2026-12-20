import { test } from "node:test";
import assert from "node:assert/strict";
import { combineLine } from "../src/lib/conflictCombine.ts";
import { mergeSimple } from "../src/lib/conflicts.ts";

function row(base: string, ours: string, theirs: string) {
  return { k: 0, first: { ours: 4, theirs: 7 }, base: [base], ours: [ours], theirs: [theirs], result: [] };
}

test("Combine previews only the changed tokens and preserves indentation and punctuation", () => {
  const block = row("\t{ timeout: 30, retries: 3 } ", "\t{ timeout: 60, retries: 3 } ", "\t{ timeout: 30, retries: 5 } ");
  const preview = combineLine(block)!;
  assert.equal(preview.result, "\t{ timeout: 60, retries: 5 } ");
  assert.deepEqual(preview.edits.map(e => [e.field, e.before, e.after]), [["timeout", "30", "60"], ["retries", "3", "5"]]);
  assert.deepEqual(preview.lines.map(parts => parts.map(p => p.text).join("")), [block.base[0], block.ours[0], block.theirs[0], preview.result]);
  assert.deepEqual(mergeSimple([{ kind: "conflict", ...block }], [null]), { decisions: [null], merged: 0 });
});

test("source attribution follows stages even if incoming edits come first in the line", () => {
  const value = combineLine(row("fetch(адрес, 30)", "fetch(адрес, 600)", "load(адрес, 30)"))!;
  assert.equal(value.result, "load(адрес, 600)");
  assert.deepEqual(value.lines[3].filter(p => p.source).map(p => p.source), ["theirs", "ours"]);
  assert.equal(combineLine(row("f(x, y)", "f(x, z)", "await f(x, y)"))?.result, "await f(x, z)");
});

test("overlap, ambiguous placement, missing ancestry and multiple lines are not proposed", () => {
  const valid = row("abc = 1", "xyz = 1", "abc = 2");
  for (const block of [
    row("size = 25", "size = 50", "size = 100"),
    row("timeout", "time_out", "timeouts"),
    row("f()", "f(a)", "f(b)"),
    row("a + b", "a + a + b", "x + b"),
    row("a + b", "a + b", "c + b"),
    { ...valid, base: [] }, { ...valid, theirs: [] }, { ...valid, ours: ["a", "b"] },
    { ...valid, base: ["z".repeat(9000)] },
  ]) assert.equal(combineLine(block), null);
});
