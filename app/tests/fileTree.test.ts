import assert from "node:assert/strict";
import { test } from "node:test";
import { fileTree, openFileAncestors } from "../src/lib/fileTree.ts";

test("changed files form a folder-first tree with compact single-child paths", () => {
  const files = [
    { path: "README.md" },
    { path: "app/src/commands/nested/run.ts" },
    { path: "app/src/lib/10.ts" },
    { path: "app/src/lib/2.ts" },
    { path: "app/src/main.ts" },
    { path: "docs/readme.md" },
  ];
  assert.deepEqual(fileTree(files, "commit").map((row) =>
    row.kind === "folder" ? [row.name, row.depth] : [row.file.path, row.depth]), [
    ["app", 0], ["src", 1], ["commands / nested", 2], ["app/src/commands/nested/run.ts", 3],
    ["lib", 2], ["app/src/lib/2.ts", 3], ["app/src/lib/10.ts", 3], ["app/src/main.ts", 2],
    ["docs", 0], ["docs/readme.md", 1], ["README.md", 0],
  ]);
});

test("a folder fold is local to its group and remembers the files it contains", () => {
  const files = [{ path: "app/src/lib/index.ts" }, { path: "root.ts" }];
  const staged = fileTree(files, "staged");
  const folder = staged.find((row) => row.kind === "folder" && row.path === "app/src/lib");
  assert.ok(folder && folder.kind === "folder");
  assert.deepEqual(folder.files, [files[0]]);
  const folds = new Set([folder.key]);
  assert.equal(fileTree(files, "staged", folds).some((row) => row.kind === "file" && row.file === files[0]), false);
  assert.ok(fileTree(files, "unstaged", folds).some((row) => row.kind === "file" && row.file === files[0]));
});

test("leaves accept an owner's List key even for repeated paths", () => {
  const files = [1, 2].map(line => ({ path: "src/a.ts", line }));
  const key = (file: typeof files[number]) => JSON.stringify(["result", file.path, file.line]);
  const rows = fileTree(files, "matches", undefined, key);
  assert.deepEqual(rows.slice(1).map(row => row.key), files.map(key));
  assert.deepEqual(rows.slice(1).map(row => row.kind === "file" && row.file), files);
  assert.equal(fileTree(files.slice(0, 1), "commit")[1].key, JSON.stringify(["commit", files[0].path]));
});

test("returning to Tree opens only the selected leaf's ancestors including compact paths", () => {
  const files = [{ path: "src/a/b/c.ts" }, { path: "src/other/x.ts" }];
  const folders = fileTree(files, "a").filter(row => row.kind === "folder");
  const closed = new Set(folders.map(row => row.key));
  closed.add(fileTree(files, "b")[0].key);
  openFileAncestors(closed, "a", files[0].path);
  assert.deepEqual(fileTree(files, "a", closed).filter(row => row.kind === "file").map(row => row.file), files.slice(0, 1));
  assert.equal(closed.size, 2);
});

test("ranked trees order siblings by their first match, including files beside folders", () => {
  const files = ["win.txt", "z/z.txt", "a/a.txt", "z/b.txt", "a.txt"].map(path => ({ path }));
  const rows = fileTree(files, "quick", undefined, f => f.path, "source");
  assert.deepEqual(rows.map(row => row.kind === "folder" ? row.name : row.key),
    ["win.txt", "z", "z/z.txt", "z/b.txt", "a", "a/a.txt", "a.txt"]);
});
