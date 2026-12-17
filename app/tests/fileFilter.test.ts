import assert from "node:assert/strict";
import { test } from "node:test";
import { compileFileFilter, showFileFilter, fileFilterCount } from "../src/lib/fileFilter.ts";

test("file filter matches both rename paths and keeps metacharacters literal", () => {
  const file = { path: "src/new.ts", oldPath: "src/old.ts" };
  assert.equal(compileFileFilter({ text: "  OLD.TS " })(file), true);
  assert.equal(compileFileFilter({ text: "SRC/NEW" })(file), true);
  const literal = compileFileFilter({ text: "[a]*" });
  assert.equal(literal({ path: "src/[a]*.ts" }), true);
  assert.equal(literal({ path: "src/aaaa.ts", oldPath: null }), false);
  assert.equal(compileFileFilter({ text: "СТАТЬЯ" })({ path: "docs/Статья.md" }), true);
});

test("Deep Recovery filters by a case-insensitive substring of the object ID", () => {
  const matches = compileFileFilter({ text: " AB12 " });
  assert.equal(matches({ objectId: "00ab12ef" }), true);
  assert.equal(matches({ objectId: "ab21ef" }), false);
});

test("empty and whitespace filters accept every target", () => {
  for (const text of ["", "  "]) {
    const matches = compileFileFilter({ text });
    assert.equal(matches({ path: "src/file.ts" }), true);
    assert.equal(matches({ objectId: "abc" }), true);
  }
});

test("compiled queries preserve the order, values and identity of loaded rows", () => {
  const files = Object.freeze([
    Object.freeze({ path: "z.ts" }),
    Object.freeze({ path: "b.md" }),
    Object.freeze({ path: "a.js", oldPath: "a.ts" }),
  ]);
  const state = { text: ".ts" };
  const matches = compileFileFilter(state);
  state.text = ".md";
  const result = files.filter(matches);
  assert.equal(result.length, 2);
  assert.equal(result[0], files[0]);
  assert.equal(result[1], files[2]);
  assert.deepEqual(files.filter(compileFileFilter(state)), [files[1]]);
});

test("every list shows the filter automatically starting at five source files", () => {
  const empty = { text: "" };
  for (const total of [0, 1, 4, NaN, -1]) assert.equal(showFileFilter(total, empty, false), false);
  for (const total of [5, 6, 100]) assert.equal(showFileFilter(total, empty, false), true);
  assert.equal(showFileFilter(4, { text: "src" }, false), true);
  assert.equal(showFileFilter(0, { text: " " }, false), true);
  assert.equal(showFileFilter(4, empty, true), true);
  assert.equal(showFileFilter(NaN, { text: "src" }, false), true);
});

test("repeated hits and versions of a path count as one file for the threshold", () => {
  const rows = ["a", "b", "c", "dir/a", "a", "a"].map(path => ({ path }));
  assert.equal(fileFilterCount(rows), 4);
  assert.equal(fileFilterCount([...rows, { path: "A" }]), 5);
});
