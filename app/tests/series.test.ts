import { baseLine, firstPick, interRows, pairLabel, seriesCodeRuns, seriesSyntaxPaths, stepQuery, tally, wordDiff } from "../src/lib/series.ts";
import type { InterLine, OpEntry, Series, SeriesPair } from "../src/lib/types.ts";
import { seriesHighlight } from "../src/lib/seriesHighlight.ts";
import { MAX_CODE_BYTES, MAX_CODE_LINES, SYNTAX_BLOCK_LINES } from "../src/lib/browseCodeSyntax.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const l = (outer: InterLine["outer"], text: string, inner: InterLine["inner"] = "added"): InterLine => ({ outer, inner, text });
const pathsOf = (title: string, beforeTitle?: string) => seriesSyntaxPaths({ title, beforeTitle });

// Unchanged lines face themselves; an old run faces the new run after it.
{
  const both = l("both", "a", "context");
  const rows = interRows([l("both", "fn", "hunk"), both, l("old", "x"), l("old", "y"), l("new", "X"), both, l("new", "z")]);
  assert.deepEqual(
    rows.map((r) => (r.kind === "across" ? `~${r.line.text}` : `${r.left?.text ?? "-"}|${r.right?.text ?? "-"}`)),
    ["~fn", "a|a", "x|X", "y|-", "a|a", "-|z"],
  );
  // A new line before an old one: two rows, not one pair.
  const crossed = interRows([l("new", "n"), l("old", "o")]);
  assert.deepEqual(
    crossed.map((r) => (r.kind === "pair" ? `${r.left?.text ?? "-"}|${r.right?.text ?? "-"}` : "")),
    ["-|n", "o|-"],
  );
}

test("Compare Series isolates versions, patch images and discontinuities", () => {
  const common = l("both", "  const π = 42;", "context");
  const lines = [
    l("both", "function prepare()", "hunk"),
    l("old", "/* before", "added"),
    l("new", "// after", "added"),
    l("both", "const deleted = 10;", "removed"),
    common,
    l("old", "*/", "added"),
    l("old", "another hunk", "hunk"),
    l("both", "const next = true;"),
    l("both", "/* comment closed in omitted lines"),
    l("both", "", "gap"),
    l("both", "const tail = false;"),
    l("both", "No newline at end of file", "text"),
    l("both", "const separate = null;"),
  ];
  const textRuns = (side: "old" | "new") => [...seriesCodeRuns(lines, side)].map((run) => ({
    removed: run.removed, lines: run.lines.map((line) => line.text),
  }));
  assert.deepEqual(textRuns("old"), [
    { removed: false, lines: ["/* before", common.text, "*/"] },
    { removed: false, lines: ["const next = true;", "/* comment closed in omitted lines"] },
    { removed: false, lines: ["const tail = false;"] },
    { removed: false, lines: ["const separate = null;"] },
    { removed: true, lines: ["const deleted = 10;"] },
  ]);
  assert.deepEqual(textRuns("new"), [
    { removed: false, lines: ["// after", common.text, "const next = true;", "/* comment closed in omitted lines"] },
    { removed: false, lines: ["const tail = false;"] },
    { removed: false, lines: ["const separate = null;"] },
    { removed: true, lines: ["const deleted = 10;"] },
  ]);
  assert.equal([...seriesCodeRuns(lines, "old")][0].lines[1], common);
});

test("Series paths expand Git rename headers and strip file status notes", () => {
  for (const [title, old, next] of [
    ["src/{old.rs => new.ts}", "src/old.rs", "src/new.ts"],
    ["{a => b}/file.ts", "a/file.ts", "b/file.ts"],
    ["{ => src}/foo.rs", "foo.rs", "src/foo.rs"],
    ["{src => }/foo.rs", "src/foo.rs", "foo.rs"],
    ["a/{sub => }/foo.rs", "a/sub/foo.rs", "a/foo.rs"],
    ["a/{ => sub}/foo.rs", "a/foo.rs", "a/sub/foo.rs"],
    ["Makefile => GNUmakefile", "Makefile", "GNUmakefile"],
    ["file.rs (new)", "file.rs", "file.rs"],
    ["a/b.ts", "a/b.ts", "a/b.ts"],
  ]) assert.deepEqual(pathsOf(title).new, { parent: old, result: next });
});

test("Series marks complete common fragments and keeps only the context preceding removals", () => {
  const context = l("both", "/* opening", "context");
  const removed = l("both", "removed", "removed");
  const tail = l("both", "*/", "context");
  const newLine = l("new", "new only");
  assert.deepEqual([...seriesCodeRuns([context, removed, tail, newLine], "old")], [
    { lines: [context, tail], removed: false, shared: true },
    { lines: [context, removed], removed: true, shared: true },
  ]);
  assert.deepEqual([...seriesCodeRuns([context, tail, newLine], "new")], [
    { lines: [context, tail, newLine], removed: false, shared: false },
  ]);
});

test("a rename inside both patches uses the source language only for removed lines", async () => {
  const removed = l("both", "let old = 1;", "removed");
  const before = l("old", "let before = /ab+c/i;");
  const after = l("new", "let after = /ab+c/i;");
  const requests: [string, string][] = [];
  const color = seriesHighlight([removed, before, after], pathsOf("src/a.rs => src/a.ts"), undefined, {
    read: async (path, [text]) => { requests.push([path, text]); return true; },
  });
  await color.load(new AbortController().signal);
  assert.deepEqual(requests, [
    ["src/a.ts", after.text], ["src/a.rs", removed.text], ["src/a.ts", before.text],
  ]);
});

test("After and Before get separate budgets and reuse only identical fragments of the same language", async () => {
  const common = l("both", "const common = 1;");
  const old = l("old", "const before = 1;");
  const next = l("new", "const after = 1;");
  const lines = [common, l("both", "", "gap"), old, next];
  const calls: [string, string, number][] = [];
  let time = 0;
  const color = seriesHighlight(lines, pathsOf("src/b.ts", "src/a.ts"), undefined, {
    now: () => time,
    read: async (path, [text], _signal, budget, accept) => {
      calls.push([path, text, budget]);
      if (text !== common.text) time += 1500;
      accept(0, () => [{ from: 0, to: 5, role: "kw" }]);
      return true;
    },
  });
  assert.deepEqual(color.ranges(old, "old"), []);
  await color.load(new AbortController().signal);
  assert.deepEqual(calls, [
    ["src/b.ts", common.text, 2000],
    ["src/b.ts", next.text, 2000],
    ["src/a.ts", old.text, 2000],
  ]);
  assert.deepEqual(color.ranges(common, "old"), color.ranges(common, "new"));
  assert.ok(color.ranges(old, "old").length);

  const paths: string[] = [];
  const different = seriesHighlight([common], pathsOf("src/a.rs => src/b.ts", "src/a.rs => src/a.js"), undefined, {
    read: async (path) => { paths.push(path); return true; },
  });
  await different.load(new AbortController().signal);
  assert.deepEqual(paths, ["src/b.ts", "src/a.js"]);
});

test("Series abandons a cancelled side without publishing its late blocks", async () => {
  const request = new AbortController();
  const common = l("both", "const common = 1;");
  let calls = 0;
  const color = seriesHighlight([common], pathsOf("a.ts"), undefined, {
    read: async (_path, _lines, _signal, _budget, accept) => {
      calls++;
      request.abort();
      assert.equal(accept(0, () => [{ from: 0, to: 5, role: "kw" }]), false);
      return false;
    },
  });
  await color.load(request.signal);
  assert.equal(calls, 1);
  assert.deepEqual(color.ranges(common, "old"), []);
  assert.deepEqual(color.ranges(common, "new"), []);
});

test("a Series worker block updates only its slot, including when both columns share it", async () => {
  const lines = Array.from({ length: SYNTAX_BLOCK_LINES + 1 }, () => l("both", "let x"));
  const written: number[] = [];
  let slotCount = 0;
  function slot<T>() {
    const index = slotCount++;
    let value: T | undefined;
    return {
      get value() { return value; },
      set value(next: T | undefined) { value = next; written.push(index); },
    };
  }
  const section = seriesHighlight(lines, pathsOf("a.ts"), slot, {
    read: async (_path, _lines, _signal, _budget, accept) => {
      accept(1, () => [{ from: 0, to: 3, role: "kw" }]);
      return true;
    },
  });
  const other = seriesHighlight([l("both", "let y")], pathsOf("b.ts"), slot);
  await section.load(new AbortController().signal);
  assert.deepEqual(written, [1]);
  assert.equal(slotCount, 3);
  assert.deepEqual(section.ranges(lines[0], "new"), []);
  assert.deepEqual(section.ranges(lines.at(-1)!, "old"), [{ from: 0, to: 3, role: "kw" }]);
  assert.deepEqual(other.ranges(lines[0], "new"), []);
});

// Changed words are marked on each side, and spaces between changed words join them.
{
  const [a, b] = wordDiff("let total = count + 1;", "let total = count * 2;");
  assert.deepEqual(
    a.filter((p) => p.changed).map((p) => p.text),
    ["+ 1"],
  );
  assert.deepEqual(
    b.filter((p) => p.changed).map((p) => p.text),
    ["* 2"],
  );
  assert.equal(a.map((p) => p.text).join(""), "let total = count + 1;");
  const [same] = wordDiff("same", "same");
  assert.deepEqual(same, [{ text: "same", changed: false }]);
  const long = "x ".repeat(500);
  assert.equal(wordDiff(long, "y")[0][0].changed, true);
}

const pair = (kind: SeriesPair["kind"], flags: Partial<SeriesPair> = {}): SeriesPair => ({
  kind,
  old: null,
  new: null,
  oldIndex: null,
  newIndex: null,
  message: false,
  code: false,
  author: false,
  sections: [],
  ...flags,
});

{
  assert.equal(pairLabel(pair("same")), "Same");
  assert.equal(pairLabel(pair("changed", { message: true })), "Message changed");
  assert.equal(pairLabel(pair("changed", { message: true, code: true })), "Message and code changed");
  assert.equal(pairLabel(pair("changed", { message: true, code: true, author: true })), "Message, code and author changed");
  assert.equal(pairLabel(pair("dropped")), "Dropped");
}

{
  const series: Series = {
    oldTip: "a",
    newTip: "b",
    oldBase: "1111111",
    newBase: "2222222",
    baseName: "main",
    baseCommits: 3,
    oldCount: 2,
    newCount: 3,
    pairs: [pair("same"), pair("added"), pair("changed", { code: true })],
    command: "git range-diff",
  };
  assert.equal(firstPick(series), 2);
  assert.equal(firstPick({ ...series, pairs: [pair("same"), pair("dropped")] }), 1);
  assert.equal(baseLine(series), "Moved onto main: 3 newer commits under the series.");
  assert.deepEqual(
    tally(series).map((t) => t.text),
    ["1 changed", "1 new", "1 the same"],
  );
  assert.equal(baseLine({ ...series, newBase: "1111111", baseCommits: 0 }), "Same base: only the commits themselves were rewritten.");
  assert.equal(firstPick({ ...series, pairs: [pair("same")] }), 0);
}

// A step of the Operation Log: its rewritten branches, the checked-out one first.
{
  const entry = {
    rewrites: ["refs/heads/lower", "refs/heads/upper"],
    refs: [
      { name: "refs/heads/lower", before: "l1", after: "l2" },
      { name: "refs/heads/upper", before: "u1", after: "u2" },
      { name: "refs/heads/other", before: "o1", after: "o2" },
    ],
    headBefore: { branch: "upper", commit: "u1" },
    headAfter: { branch: "upper", commit: "u2" },
  } as unknown as OpEntry;
  const q = stepQuery(entry, "Edit stack")!;
  assert.equal(q.branch, "upper");
  assert.deepEqual([q.old, q.new], ["u1", "u2"]);
  assert.equal(q.branches.length, 2);
  assert.deepEqual(q.rewritten, ["refs/heads/lower", "refs/heads/upper", "refs/heads/other"]);
  assert.equal(stepQuery(entry, "x", "lower")!.old, "l1");
  assert.equal(stepQuery({ ...entry, rewrites: [] }, "x"), null);
  assert.equal(stepQuery({ ...entry, rewrites: null }, "x"), null);
}

test("Series leaves sections above the syntax byte or line limit uncolored", async () => {
  const oversized = l("both", "x".repeat(MAX_CODE_BYTES));
  const tooMany = Array<InterLine>(MAX_CODE_LINES + 1).fill(l("both", "x"));
  for (const lines of [[oversized], tooMany]) {
    const view = seriesHighlight(lines, pathsOf("a.ts"), undefined, {
      read: async () => { throw Error("oversized section reached the syntax worker"); },
    });
    await view.load(new AbortController().signal);
    assert.deepEqual(view.ranges(lines[0], "new"), []);
    assert.deepEqual(view.ranges(lines[0], "old"), []);
  }
});
