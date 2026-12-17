import assert from "node:assert/strict";
import { test } from "node:test";
import { appendDiffRanges, blobSyntaxKey, codeAt, codeLimits, codePath, codeRun, decodeCode, diffPartial, matchesCodeRun, MAX_CODE_BYTES, packDiffRanges, patchCodeRuns } from "../src/lib/diffSyntax.ts";
import { syntaxRoles } from "../src/lib/browseCodeSyntax.ts";
import { paintWithSyntax } from "../src/lib/syntax.ts";
import type { DiffLine, FileDiff, Hunk } from "../src/lib/types.ts";

const line = (kind: DiffLine["kind"], oldLine: number | null, newLine: number | null, text: string, oldText?: string): DiffLine =>
  ({ kind, oldLine, newLine, text, oldText, words: null });
const hunk = (...lines: DiffLine[]): Hunk =>
  ({ header: "", oldStart: 0, oldLines: 0, newStart: 0, newLines: 0, lines });
const diff: FileDiff = {
  file: { path: "example.ts", oldPath: "example.rs", status: "renamed", additions: 1, deletions: 1, binary: false },
  hunks: [
    hunk(line("context", 4, 5, "  /* π", "\t/* π"), line("removed", 5, null, "\told"), line("added", null, 6, "  new")),
    hunk(line("context", 12, 14, "const n = 2")),
  ],
  old: null, new: null, limited: false, tooLarge: false,
};

test("patch-only syntax keeps old and new sides and restarts after a gap", () => {
  assert.equal(codePath(diff, "left"), "example.rs");
  assert.equal(codePath(diff, "right"), "example.ts");
  assert.deepEqual(patchCodeRuns(diff, "left"), [
    { start: 4, text: "\t/* π\n\told\n" },
    { start: 12, text: "const n = 2\n" },
  ]);
  assert.deepEqual(patchCodeRuns(diff, "right"), [
    { start: 5, text: "  /* π\n  new\n" },
    { start: 14, text: "const n = 2\n" },
  ]);
  const added = { ...diff, hunks: [hunk(line("added", null, 1, "new"))] };
  const deleted = { ...diff, hunks: [hunk(line("removed", 1, null, "old"))] };
  assert.deepEqual(patchCodeRuns(added, "left"), []);
  assert.deepEqual(patchCodeRuns(deleted, "right"), []);
});

test("syntax is applied only to the exact side text, using UTF-16 offsets", () => {
  const part = codeRun({ start: 4, text: "// note\n\t😀 π" })!;
  const comment = syntaxRoles.indexOf("com");
  part.blocks[0].value = packDiffRanges(Uint32Array.of(0, 7, comment, 9, 11, comment));
  assert.deepEqual(codeAt([part], 5, "\t😀 π"), [{ from: 1, to: 3, role: "com" }]);
  assert.deepEqual(codeAt([part], 5, "  😀 π"), []);
  Object.defineProperty(part.blocks[0], "value", {
    get: () => assert.fail("A patch gap must not subscribe to the preceding block"),
  });
  assert.deepEqual(codeAt([part], 6, "\t😀 π"), []);
});

test("the diff cache uses two words per range without dropping font or comment flags", () => {
  const run = codeRun({ start: 1, text: "😀 abc\nnext" })!;
  const style = (1 << 20) | 16 | 9;
  const block = packDiffRanges(Uint32Array.of(0, 2, 0, 3, 6, style, 7, 11, 1));
  assert.equal(block.ranges.length, 6);
  run.blocks[0].value = block;
  assert.deepEqual(codeAt([run], 1, "😀 abc"), [
    { from: 0, to: 2, role: "kw" }, { from: 3, to: 6, style },
  ]);
  assert.deepEqual(codeAt([run], 2, "next"), [{ from: 0, to: 4, role: "str" }]);
});

test("partial block coverage is measured from the run, independent of patch line numbers", () => {
  const part = codeRun({ start: 99, text: "let\n".repeat(258) })!;
  const block = packDiffRanges(Uint32Array.of(1024, 1027, 0, 1028, 1031, 0));
  part.blocks[1].value = { ...block, throughLine: 257 };
  assert.deepEqual(codeAt([part], 355, "let"), [{ from: 0, to: 3, role: "kw" }]);
  assert.deepEqual(codeAt([part], 356, "let"), []);
  part.blocks[1].value = block;
  assert.deepEqual(codeAt([part], 356, "let"), [{ from: 0, to: 3, role: "kw" }]);
});

test("all 21 token bits round-trip and larger styles retain their original triples", () => {
  const run = codeRun({ start: 1, text: "abc" })!;
  for (const style of [65_536 * 16 + 15, (1 << 21) - 1, 1 << 21]) {
    const ranges = Uint32Array.of(0, 3, style);
    const block = packDiffRanges(ranges);
    assert.equal(block.packed, style < 1 << 21);
    if (!block.packed) assert.equal(block.ranges, ranges);
    run.blocks[0].value = block;
    assert.deepEqual(codeAt([run], 1, "abc"), [{ from: 0, to: 3, style }]);
  }
});

test("a partial Diff boundary requires a live prefix in the exact theme and palette generation", () => {
  const run = codeRun({ start: 17, text: "😀\nπ\nend" })!;
  const prefix = { ...packDiffRanges(new Uint32Array()), throughLine: 1, theme: "user/p/a/r1/dark" };
  run.blocks[0].value = prefix;
  assert.deepEqual(diffPartial(run, 0, prefix.theme), { block: 0, throughLine: 1, offset: 3 });
  assert.equal(diffPartial(run, 0, "user/p/a/r2/dark"), undefined);
  for (const changed of [{ generation: -1 }, { stalled: true }, { throughLine: 3 }, { throughLine: undefined }]) {
    run.blocks[0].value = { ...prefix, ...changed };
    assert.equal(diffPartial(run, 0, prefix.theme), undefined);
  }
});

test("joining mixed Diff triples keeps absolute offsets, styles and the original packed prefix", () => {
  for (const [first, second] of [[16, 25], [1 << 21, 25], [16, 1 << 21]]) {
    const prefix = packDiffRanges(Uint32Array.of(10, 12, first));
    const before = prefix.ranges.slice();
    const tail = Uint32Array.of(13, 14, second);
    const merged = appendDiffRanges(prefix, tail, 13, 14);
    assert.deepEqual(merged, packDiffRanges(Uint32Array.of(10, 12, first, 13, 14, second)));
    assert.deepEqual(appendDiffRanges(prefix, new Uint32Array(), 13, 14), prefix);
    for (const bad of [[12, 14, 16], [13, 15, 16], [13, 14], [13, 14, 16, 13, 14, 16]]) {
      assert.equal(appendDiffRanges(prefix, Uint32Array.from(bad), 13, 14), undefined);
    }
    assert.deepEqual(prefix.ranges, before);
  }
});

test("only immutable source versions reuse syntax across separate diff loads", () => {
  const historical: FileDiff = { ...diff, old: { kind: "blob", id: "before" }, new: { kind: "blob", id: "after" } };
  assert.equal(blobSyntaxKey(historical, "left"), blobSyntaxKey({ ...historical }, "left"));
  assert.notEqual(blobSyntaxKey(historical, "right"), blobSyntaxKey({ ...historical, new: { kind: "blob", id: "later" } }, "right"));
  assert.notEqual(blobSyntaxKey(historical, "left"), blobSyntaxKey({ ...historical, file: { ...historical.file, oldPath: "example.py" } }, "left"));
  const working: FileDiff = { ...historical, new: { kind: "worktree", path: diff.file.path } };
  assert.equal(blobSyntaxKey(working, "left"), blobSyntaxKey(historical, "left"));
  assert.equal(blobSyntaxKey(working, "right"), undefined);
  assert.equal(blobSyntaxKey(diff, "left"), undefined);
});

test("worktree runs match the text and line boundaries, including an unterminated line", () => {
  const run = codeRun({ start: 1, text: "// π\nlet" })!;
  assert.equal(matchesCodeRun(run, "// π\nlet"), true);
  assert.equal(matchesCodeRun(run, "/* π\nlet"), false);
  assert.equal(matchesCodeRun(run, "//\nπ let"), false);
  assert.equal(matchesCodeRun(run, "// π\nlet\n"), false);
});

test("syntax, changed words and Find share the same displayed characters", () => {
  const pieces = paintWithSyntax('const n = "π😀";', [
    { text: 'const n = "', changed: false },
    { text: "π😀", changed: true },
    { text: '";', changed: false },
  ], [{ from: 0, to: 5, role: "kw" }, { from: 10, to: 15, role: "str" }], "😀", true);
  assert.equal(pieces.map(({ text }) => text).join(""), 'const n = "π😀";');
  assert.ok(pieces.every(piece => Object.hasOwn(piece, "style")));
  assert.deepEqual(pieces.filter(({ changed }) => changed).map(({ text, role, hit }) => [text, role, hit]), [
    ["π", "str", undefined],
    ["😀", "str", 0],
  ]);
});


test("source indexing bounds allocations and patch gaps preserve the first supported runs", () => {
  assert.equal(decodeCode(Uint8Array.of(0, 65)), "");
  assert.equal(decodeCode(new Uint8Array(MAX_CODE_BYTES + 1)), "");
  assert.equal(decodeCode(new TextEncoder().encode("a\r\nπ\r")), "a\nπ");
  const ctx = line("context", 100, 103, "old");
  assert.deepEqual(codeLimits([ctx], false), { right: [103, 103] });
  assert.deepEqual(codeLimits([ctx], true), { left: [100, 100], right: [103, 103] });
  assert.deepEqual(codeLimits([ctx, line("removed", 104, null, "removed")], false, 1, 2), { left: [104, 104] });
  const sparse = {
    ...diff,
    hunks: Array.from({ length: 270 }, (_, i) => hunk(line("added", null, 2 * i + 1, "let a = 1"))),
  };
  const runs = patchCodeRuns(sparse, "right");
  assert.equal(runs.length, 256);
  assert.equal(runs.at(-1)?.start, 511);
});
