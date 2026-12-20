import { test } from "node:test";
import assert from "node:assert/strict";
import { syncTabFilters, filterChoices, ignoreSpaces, showMarks, builtIns, canFilter, filtersProblem, projected, ruleId, textOptions } from "../src/lib/textFilters.ts";
import type { FileDiff } from "../src/lib/types.ts";

const a = { name: "Build", pattern: "build=\\d+", replacement: "" };
const b = { name: "Status", pattern: "pending", replacement: "…" };

test("tab choices never reorder rules and Original suspends every filter", () => {
  const selected = [ruleId(b), builtIns[3], ruleId(a), builtIns[0]];
  assert.deepEqual(textOptions(selected, [a, b], true, false), {
    ignore_whitespace: false, rules: [a, b], whole: true, original: false, json: true, embedded: false, expect_json: false, timestamps: false, uuids: true,
  });
  assert.deepEqual(textOptions(selected, [a, b], false, true), {
    ignore_whitespace: false, rules: [], whole: false, original: true, json: false, embedded: false, expect_json: false, timestamps: false, uuids: false,
  });
  assert.equal(filtersProblem([a, b]), null);
  for (const bad of [null, a, { ...b, name: builtIns[1] }, { ...b, pattern: "" }, { ...b, replacement: "a\nb" }])
    assert.ok(filtersProblem([a, bad]));
});

test("filtered lines have no address in Git and leave original statistics and sources intact", () => {
  const source: FileDiff = {
    file: { path: "data.json", oldPath: null, status: "modified", additions: 1, deletions: 1, binary: false },
    hunks: [{ header: "@@ -1 +1 @@", oldStart: 1, newStart: 1, oldLines: 1, newLines: 1, lines: [
      { oldLine: 1, newLine: null, kind: "removed", text: "{}", words: null },
      { oldLine: null, newLine: 1, kind: "added", text: "{ }", words: null },
    ] }],
    tooLarge: false, limited: false, old: { kind: "blob", id: "a" }, new: { kind: "blob", id: "b" },
  };
  const saved = structuredClone(source);
  assert.ok(canFilter(source));
  assert.ok(!canFilter({ ...source, new: { kind: "worktree", path: "data.json" } }));
  assert.ok(!canFilter({ ...source, old: null }));
  assert.ok(!canFilter({ ...source, limited: true }));
  const shown = projected(source, []);
  assert.equal(shown.old, null);
  assert.equal(shown.new, null);
  assert.deepEqual(shown.hunks, []);
  assert.deepEqual(shown.file, saved.file);
  assert.deepEqual(source, saved);
});

test("embedded and full JSON choices are independent and custom rules keep their identity on rename", () => {
  const rule = { ...a, id: "build-id" };
  const chosen = [builtIns[1], ruleId(rule)];
  const edited = { ...rule, name: "Build ID" };
  const options = textOptions(chosen, [edited], false, false, "data.jsonl");
  assert.equal(options.embedded, true);
  assert.equal(options.json, false);
  assert.equal(options.expect_json, true);
  assert.deepEqual(options.rules, [edited]);
  assert.deepEqual(textOptions(chosen, [{ ...rule, id: "new" }], false, false).rules, []);
  assert.ok(filtersProblem([rule, edited]));
  assert.equal(textOptions([...chosen, builtIns[0]], [], true, false).json, true);
  assert.equal(textOptions(chosen, [edited], false, true).embedded, false);
});

test("whitespace choices are local, included in defaults, and only Ignore affects comparison", () => {
  const first = new Set<string>();
  const other = new Set<string>();
  const rules = [a];
  const saved: string[] = [];
  syncTabFilters(first, rules, saved);
  syncTabFilters(other, rules, saved);
  first.add(showMarks);
  const options = (ids: Set<string>, original = false) => textOptions([...ids], rules, false, original);
  assert.deepEqual(options(first), options(other));
  first.add(ignoreSpaces);
  assert.ok(options(first).ignore_whitespace);
  assert.ok(!options(first, true).ignore_whitespace);
  assert.ok(!options(other).ignore_whitespace);
  const active = filterChoices(rules).filter(c => first.has(c.id));
  assert.deepEqual(active.map(c => c.label), [ignoreSpaces, showMarks]);
  saved.push(...active.map(c => c.id));
  const reopened = new Set<string>();
  syncTabFilters(reopened, rules, saved);
  assert.deepEqual(reopened, first);
  first.clear();
  syncTabFilters(other, rules);
  assert.equal(other.size, 0);
  assert.equal(reopened.size, 2);
  syncTabFilters(first, rules, saved);
  assert.deepEqual(first, reopened);
  for (const name of saved) assert.ok(filtersProblem([{ ...a, name }]));
});
