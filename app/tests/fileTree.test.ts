import assert from "node:assert/strict";
import { test } from "node:test";
import { fileTree } from "../src/lib/fileTree.ts";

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
