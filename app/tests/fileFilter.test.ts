import assert from "node:assert/strict";
import { test } from "node:test";
import { compileFileFilter, showFileFilter, fileFilterCount, fileFilterCounts, filterFileGroups, toggleFilter, optionCount, fileFilterActive } from "../src/lib/fileFilter.ts";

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

test("modified Svelte files in a mixed changeset, including a disappearing choice", () => {
  const files = Array.from({ length: 141 }, (_, i) => ({
    path: i < 30 ? `src/${i}.svelte` : `lib/${i}.ts`, status: i < 18 || i >= 30 ? "modified" : "added",
  }));
  const status = toggleFilter({ text: "" }, "status", "modified");
  const state = toggleFilter(status, "type", ".svelte");
  assert.equal(optionCount(state), 2);
  assert.equal(fileFilterActive(state), true);
  assert.equal(showFileFilter(1, state, false), true);
  assert.deepEqual(files.filter(compileFileFilter(state)), files.slice(0, 18));
  const remaining = files.slice(30);
  assert.equal(fileFilterCounts(remaining).type.get(".svelte") ?? 0, 0);
  assert.deepEqual(remaining.filter(compileFileFilter(state)), []);
  assert.deepEqual(remaining.filter(compileFileFilter(toggleFilter(state, "type", ".svelte"))), remaining);
  assert.equal(optionCount(status), 1);
});

test("OR within groups, AND across groups, isolation, exclusions and renamed paths", () => {
  const files = [
    { path: "src/a.TS", status: "added" },
    { path: "dst/b.js", oldPath: "src/b.rs", status: "renamed" },
    { path: "src/c.min.js", status: "added" },
    { path: "src/d.ts", status: "deleted" },
    { path: "src/e.rs", status: "added" },
    { path: "dst/f.js", status: "added" },
  ];
  const state = { text: " SRC/", type: [".ts", ".js"], status: ["added", "renamed"], show: ["code"], exclude: ["generated"] };
  assert.deepEqual(files.filter(compileFileFilter(state)), files.slice(0, 2));
  assert.deepEqual(files.filter(compileFileFilter(toggleFilter(state, "status", "renamed", true))), [files[1]]);
  assert.deepEqual(files.filter(compileFileFilter({ ...state, text: "" })), [files[0], files[1], files[5]]);
});

test("count distinct paths per option while filtering staged and unstaged rows independently", () => {
  const staged = { path: "f.ts", status: "added" };
  const working = { path: "f.ts", status: "modified" };
  const counts = fileFilterCounts([staged, working, working, ".env", "dir.x/file", "file.", "Makefile", ".env.local"]);
  assert.deepEqual([...counts.status], [["added", 1], ["modified", 1]]);
  assert.deepEqual([...counts.type], [[".ts", 1], ["", 4], [".local", 1]]);
  assert.equal(counts.show.get("code"), 2);
  const groups = [{ label: "Staged", files: [staged] }, { label: "Unstaged", files: [working] }];
  assert.deepEqual(filterFileGroups(groups, { text: "", status: ["added"] }), [groups[0]]);
  assert.equal(groups[1].files[0], working);
});

test("binary requires metadata, images can overlap, lock and generated exclusions are independent", () => {
  const files = [{ path: "a.png", binary: true }, { path: "a.svg" }, { path: "b.png" },
    { path: "x.ts", binary: true }, { path: "sub/Cargo.lock" }, { path: "a.js.map" }, { path: "a.snap" }];
  const counts = fileFilterCounts(files);
  assert.equal(counts.status.size, 0);
  assert.equal(counts.show.get("binary"), 2);
  assert.equal(counts.show.get("images"), 3);
  assert.equal(counts.show.has("code"), false);
  assert.deepEqual(files.filter(compileFileFilter({ text: "", show: ["binary"] })), [files[0], files[3]]);
  assert.deepEqual(files.filter(compileFileFilter({ text: "", show: ["images", "binary"] })), files.slice(0, 4));
  assert.deepEqual(files.filter(compileFileFilter({ text: "", exclude: ["generated"] })), files.slice(0, 5));
  assert.deepEqual(files.filter(compileFileFilter({ text: "", exclude: ["lock", "generated"] })), files.slice(0, 4));
});
